// Drives a local CI run (docs/qa/local-ci.md): plans each workflow job by job as its needs finish,
// and starts the next one only while the machine has room.

import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { finished as streamFinished } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import { UnavailableHereError } from "./expressions.mjs";
import { combineLegs, NOT_SELECTED, planJob, readyJobs, skippedJob } from "./plan.mjs";
import { isPartial, logTail } from "./report.mjs";
import { neededMemory } from "./resources.mjs";

const POLL_MS = 5_000;

function progressLine(job) {
  if (job.result === "failure") return `✘ ${job.name}`;
  if (job.result === undefined) return `– ${job.name}: not checked here (${job.reason})`;
  return isPartial(job) ? `◐ ${job.name} (partly checked)` : `✔ ${job.name}`;
}

/** One workflow's progress: which jobs are planned and what each finished job answered. */
class WorkflowProgress {
  finished = new Map();
  planned = new Set();
  open = new Map();

  constructor(workflow) {
    this.workflow = workflow;
  }

  /** Plans every job whose needs are done and returns their legs, a skipped job included. */
  advance(environment) {
    const legs = [];
    for (;;) {
      const ready = readyJobs(this.workflow, this.finished, this.planned);
      if (ready.length === 0) return legs;
      for (const id of ready) legs.push(...this.plan(id, environment));
    }
  }

  plan(id, environment) {
    const legs = planJob(this.workflow, id, this.finished, environment);
    this.planned.add(id);
    this.open.set(id, legs);
    this.settle(id);
    return legs.length === 0 ? [skippedJob(this.workflow, id)] : legs;
  }

  /** Closes a job once none of its legs is still waiting or running. */
  settle(id) {
    const legs = this.open.get(id);
    const done = legs.every((leg) => leg.reason !== undefined || leg.result !== undefined);
    if (done) this.finished.set(id, combineLegs(legs));
  }
}

/** Longest known job first, so a long one never starts last; unknown ones count as long. */
function byDuration(timings) {
  const known = (job) => timings[job.key]?.elapsed ?? Number.POSITIVE_INFINITY;
  return (left, right) => {
    const [a, b] = [known(left), known(right)];
    return a === b ? 0 : b - a;
  };
}

export class LocalRun {
  jobs = [];
  queue = [];
  running = new Map();
  /** What has been running since the load was last sampled. */
  ran = [];
  stopped = false;

  /** `lanes` maps a lane name to `{ execute(job, log) }`; `selects` narrows by job name. */
  constructor({
    workflows,
    environment,
    lanes,
    monitor,
    limits,
    directory,
    timings,
    selects,
    print,
  }) {
    this.progress = workflows.map((workflow) => new WorkflowProgress(workflow));
    this.environment = environment;
    this.lanes = lanes;
    this.monitor = monitor;
    this.limits = limits;
    this.directory = directory;
    this.timings = timings;
    this.selects = selects;
    this.print = print;
  }

  /** Starts nothing more. The lanes end what is running. */
  stop() {
    this.stopped = true;
  }

  enqueue() {
    for (const progress of this.progress) {
      // Leaving a job out settles it, and that can make the jobs behind it ready.
      for (let legs = progress.advance(this.environment); legs.length > 0;) {
        for (const leg of legs) this.accept(leg, progress);
        legs = progress.advance(this.environment);
      }
    }
    this.queue.sort(byDuration(this.timings));
  }

  accept(leg, progress) {
    this.jobs.push(leg);
    if (leg.result === "failure") this.print(`${progressLine(leg)}: ${leg.crashed}`);
    if (leg.result !== undefined) return;
    if (leg.reason === undefined && !this.selects(leg)) {
      leg.reason = NOT_SELECTED;
      progress.settle(leg.id);
    }
    if (leg.reason === undefined) this.queue.push(Object.assign(leg, { progress }));
  }

  start(job) {
    const number = String(this.jobs.indexOf(job) + 1).padStart(2, "0");
    job.log = join(this.directory, `${number}-${job.id}.log`);
    this.monitor.started();
    this.print(`▶ ${job.name}`);
    this.running.set(job, this.execute(job));
  }

  /** A lane that broke fails its own job; the other jobs still get their answer. */
  async answer(job, log) {
    try {
      return await this.lanes[job.lane].execute(job, log);
    } catch (error) {
      if (this.stopped) throw error;
      if (error instanceof UnavailableHereError) return { reason: error.message };
      return { result: "failure", outputs: {}, steps: [], crashed: error.message };
    }
  }

  async execute(job) {
    const log = createWriteStream(job.log);
    // Watched from the start: a full disk ends the run with its reason, not this process.
    const written = streamFinished(log);
    written.catch(() => undefined);
    const started = Date.now();
    const outcome = await this.answer(job, log);
    log.end();
    await written;
    Object.assign(job, outcome, { elapsed: Date.now() - started });
    this.remember(job);
    // After a stop the job was ended from outside; what it answered says nothing.
    if (!this.stopped) {
      this.print(progressLine(job));
      if (job.result === "failure") this.print(logTail(job.log).join("\n"));
    }
    job.progress.settle(job.id);
    return job;
  }

  /**
   * What the next run plans with. A job that failed early, or whose conditions left out its heavy steps,
   * would make it plan too little: only a green job counts, with the highest use seen. A job that ended
   * without an answer may have run out of memory, so what is known about it is not to be trusted.
   */
  remember(job) {
    if (this.stopped) return;
    if (job.crashed !== undefined) this.timings[job.key] = undefined;
    if (job.result !== "success") return;
    const { elapsed, memory } = job;
    const highest = Math.max(memory ?? 0, this.timings[job.key]?.memory ?? 0);
    this.timings[job.key] = { elapsed, memory: highest === 0 ? undefined : highest };
  }

  /** The longest waiting job the machine has room for now, or nothing. */
  next() {
    if (this.stopped) return undefined;
    const need = (job) => neededMemory(this.timings[job.key]);
    const containers = [...this.running.keys()].filter(({ lane }) => lane === "linux");
    const reserved = containers.reduce((sum, job) => sum + need(job), 0);
    const { parallel, containerMemory } = this.limits;
    const index = this.queue.findIndex(
      (job) =>
        this.running.size === 0 ||
        ((job.lane !== "linux" || reserved + need(job) <= containerMemory) &&
          this.monitor.admits(this.running.size, parallel, need(job))),
    );
    return index === -1 ? undefined : this.queue.splice(index, 1)[0];
  }

  fill() {
    for (let job = this.next(); job !== undefined; job = this.next()) this.start(job);
  }

  /** The next job that ends, or nothing after a while. The timer must not outlive a finished run. */
  async nextEnd() {
    const timer = new globalThis.AbortController();
    const pause = delay(POLL_MS, undefined, { signal: timer.signal }).catch(() => undefined);
    try {
      return await Promise.race([...this.running.values(), pause]);
    } finally {
      timer.abort();
    }
  }

  async run() {
    this.enqueue();
    this.monitor.sample(this.ran);
    this.fill();
    this.ran = [...this.running.keys()].map(({ name }) => name);
    if (this.running.size === 0) return this.jobs;
    const ended = await this.nextEnd();
    if (ended !== undefined) this.running.delete(ended);
    return this.run();
  }
}
