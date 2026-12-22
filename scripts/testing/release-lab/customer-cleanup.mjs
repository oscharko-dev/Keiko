// How long an installed Workbench needs to clean up after a run (#4931): from the event until no
// process of the run is left and the window accepts the next message. Published releases are only
// measured; a candidate must pass. Needs the disposable standard account of customer-applocker.ps1 on
// Windows and of the macos-standard-account action on macOS.
//
//   node customer-cleanup.mjs CASE REPETITIONS OUTPUT npm VERSION
//   node customer-cleanup.mjs CASE REPETITIONS OUTPUT tarball PATH SHA256
//
// CASE: finished | stopped | killed (the helper, or without one the runtime, ends during an answer)
// | lost-at-start (Windows only: the runtime ends as soon as Windows lists it). With "-under-load"
// behind it every processor of the machine is busy meanwhile.
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { startCustomerShapeLiteLlmTwin } from "../../lib/customer-shape-litellm-twin.mjs";
import { TERMINAL_STATES } from "../coding-workbench-lab/lab-common.mjs";
import { cleanupDefects, cleanupSummary } from "./cleanup-summary.mjs";
import { assertBusy, onBusyMachine } from "./customer-load.mjs";
import { assertMacHost } from "./customer-mac-host.mjs";
import { installRequestedPackage } from "./customer-package.mjs";
import { livedMs, RunProcesses, watchProcesses } from "./customer-processes.mjs";
import { reportTimeline, setupProduct } from "./customer-product.mjs";
import { archiveVersion } from "./customer-receipts.mjs";
import {
  observeRun,
  pairCustomerProduct,
  prepareWorkbench,
  requestSimpleRun,
  RUNS,
  until,
} from "./customer-workbench.mjs";

const HELPER = "keiko-runtime-supervisor.exe";
const MAC = process.platform === "darwin";
const RUNTIME = MAC ? "opencode" : "opencode.exe";
const CASES = new Set(["finished", "stopped", "killed", ...(MAC ? [] : ["lost-at-start"])]);
const UNDER_LOAD = /-under-load$/u;
const CLEANUP_BUDGET_MS = 120_000;
const LONG_ANSWER_MS = 30_000;

/** Resolves with the elapsed time, or undefined when the budget ends first. */
async function elapsedUntil(from, observe) {
  while (Date.now() - from < CLEANUP_BUDGET_MS) {
    const at = await observe();
    if (at !== undefined) return Math.max(0, at - from);
    await sleep(100);
  }
  return undefined;
}

function snapshotOf(result) {
  return result.json.snapshot ?? result.json;
}

/** One paired window whose runs are followed through the live process table. */
class CleanupLab {
  constructor(context, session, name, fail) {
    this.fail = fail;
    this.context = context;
    this.session = session;
    this.name = name;
    this.table = [];
    this.tableAt = 0;
    this.readPid();
  }

  readPid() {
    const file = join(this.context.stateDir, "ui.pid");
    this.pid = Number(readFileSync(file, "utf8").split(/\r?\n/u)[0]);
    this.tableAt = 0;
  }

  /** A reading without the server itself is a failed query, never an empty machine. */
  read(table, at) {
    if (!table.some(({ pid }) => pid === this.pid)) return;
    this.table = table;
    this.tableAt = at;
    // From its last answer on, a finishing run starts nothing; the server's own tools are not its.
    if (this.name === "finished" && this.answers().length > 0) this.processes?.freeze();
    this.processes?.observe(table, at);
    if (this.name === "lost-at-start" && this.lost === undefined) this.loseRuntime();
  }

  /**
   * Ends the runtime in the reading that first shows it. Whether the product had already listed it
   * is not visible from here, so the row says how long the runtime lived.
   */
  loseRuntime() {
    const victim = this.processes?.named(this.table, RUNTIME);
    if (victim === undefined) return;
    const at = Date.now();
    this.lost = { at, killed: victim.name, runtimeLivedMs: livedMs(victim, at) };
    this.processes.freeze(); // From here on the product starts its own cleanup tools.
    try {
      process.kill(victim.pid, "SIGKILL");
    } catch (error) {
      if (error.code === "ESRCH") this.lost.killed = "ended-by-itself";
      else this.fail(error);
    }
  }

  /** When the model finished each delayed answer of the current run. */
  answers() {
    return this.context.twin.requests
      .slice(this.from)
      .filter(({ delayed, answeredAt }) => delayed && answeredAt !== undefined)
      .map(({ answeredAt }) => answeredAt);
  }

  async repetition() {
    const { twin } = this.context;
    twin.delayAcceptedStreamingBy(this.name === "finished" ? 1_500 : LONG_ANSWER_MS);
    this.from = twin.requests.length;
    this.runId = undefined;
    this.lost = undefined;
    this.processes = new RunProcesses(this.pid, this.table);
    const started = await requestSimpleRun(this.session, this.context.repository);
    if (started.status >= 300) throw new Error(`a repetition was refused (${started.status})`);
    const { runId } = snapshotOf(started);
    this.runId = runId;
    const reachedEvent = await this.activeTurn(runId);
    const helperSeen = this.processes.named(this.table, HELPER) !== undefined;
    const event = reachedEvent ? await this.event(runId) : { at: Date.now() };
    this.processes.freeze();
    const runtimeStartedMs = this.processes.startedAfterMs(HELPER, RUNTIME);
    const seen = { runId, reachedEvent, helperSeen, runtimeStartedMs };
    return { ...seen, ...(await this.cleanup(runId, event)) };
  }

  /** The model is answering and the run's own processes were seen; false when the run ended first. */
  async activeTurn(runId) {
    let ended = false;
    await until(
      async () => {
        const { state } = await observeRun(this.session, runId);
        ended = TERMINAL_STATES.includes(state);
        if (this.name === "lost-at-start") return ended || this.lost !== undefined;
        const answering = this.context.twin.requests
          .slice(this.from)
          .some(({ delayed }) => delayed);
        return ended || (answering && this.eventIsPossible());
      },
      90_000,
      "the run neither ended nor reached its model",
    );
    return this.lost !== undefined || !ended;
  }

  /** On a busy machine the process list shows the runtime later than the model hears from it. */
  eventIsPossible() {
    if (this.name === "killed") return this.victim() !== undefined;
    return this.processes.live(this.table).length > 0;
  }

  /** Without the helper the runtime itself is the process whose loss the product has to notice. */
  victim() {
    return this.processes.named(this.table, HELPER) ?? this.processes.named(this.table, RUNTIME);
  }

  async event(runId) {
    if (this.name === "finished") return this.finished(runId);
    if (this.name === "lost-at-start") return this.lost;
    if (this.name === "stopped") {
      const at = Date.now();
      const answer = this.session.request("POST", `${RUNS}/${runId}/stop`, { requestId: runId });
      return { at, answer };
    }
    const victim = this.victim();
    if (victim === undefined) throw new Error("the run has no process to end");
    const at = Date.now();
    process.kill(victim.pid, "SIGKILL");
    return { at, killed: victim.name };
  }

  async finished(runId) {
    await until(
      async () => TERMINAL_STATES.includes((await observeRun(this.session, runId)).state),
      CLEANUP_BUDGET_MS,
      "the run did not end after its last answer",
    );
    const answers = this.answers();
    if (answers.length === 0) throw new Error("the run ended without its model's answer");
    return { at: Math.max(...answers) };
  }

  async cleanup(runId, { at, answer, killed, runtimeLivedMs }) {
    const { processes } = this;
    const gone = elapsedUntil(at, () => processes.goneAt).then((processesGoneMs) => ({
      processesGoneMs,
      left: processes.live(this.table).map(({ name }) => name),
    }));
    const [ended, next, stop] = await Promise.all([gone, this.accepted(runId, at), answer]);
    if (stop !== undefined && stop.status >= 300) throw new Error(`Stop answered ${stop.status}`);
    if (next.probe !== undefined) await this.settle(next.probe);
    const restart =
      next.probe === undefined
        ? { afterRestart: await this.restart().catch(() => "restart-failed") }
        : {};
    return { killed, runtimeLivedMs, ...ended, ...next, ...restart, probe: undefined };
  }

  /** What a person tries when the window stays closed; also lets the next repetition begin. */
  async restart() {
    this.context.stop();
    this.context.start();
    this.readPid();
    this.session = await pairCustomerProduct(this.context);
    await until(() => this.tableAt > 0, 30_000, "the restarted server was not observed");
    const next = await requestSimpleRun(this.session, this.context.repository);
    if (next.status >= 300) return next.json.error?.code ?? String(next.status);
    await this.settle(snapshotOf(next).runId);
    return "accepted";
  }

  /** A person can send again once the run has ended; an unproven end first has to be confirmed. */
  async accepted(runId, at) {
    let state;
    let failureCode;
    let unproven = false;
    let acknowledged;
    let refusal;
    let probe;
    this.context.twin.delayAcceptedStreamingBy(0);
    const acceptsMessageMs = await elapsedUntil(at, async () => {
      if (!TERMINAL_STATES.includes(state)) {
        ({ state, failureCode } = await observeRun(this.session, runId));
        if (!TERMINAL_STATES.includes(state)) return undefined;
      }
      if (state === "recovery-required" && !unproven) {
        unproven = true;
        acknowledged = (await this.acknowledge(runId)).status;
      }
      const next = await requestSimpleRun(this.session, this.context.repository);
      refusal = next.json.error?.code;
      if (next.status >= 300) return undefined;
      probe = snapshotOf(next).runId;
      return Date.now();
    });
    return { state, failureCode, unproven, acknowledged, refusal, acceptsMessageMs, probe };
  }

  acknowledge(runId) {
    const body = { requestId: runId, acknowledged: true };
    return this.session.request("POST", `${RUNS}/${runId}/recovery-ack`, body);
  }

  /** After a broken repetition: no run of it may still hold the window. */
  async release() {
    if (this.runId === undefined) return;
    const { state } = await observeRun(this.session, this.runId);
    if (!TERMINAL_STATES.includes(state)) {
      await this.session.request("POST", `${RUNS}/${this.runId}/stop`, { requestId: this.runId });
    }
    await this.settle(this.runId);
  }

  /** The message that proved the window free is a run of its own; it must be over before the next. */
  async settle(runId) {
    await until(
      async () => {
        const { state } = await observeRun(this.session, runId);
        if (state === "recovery-required") await this.acknowledge(runId);
        return TERMINAL_STATES.includes(state);
      },
      CLEANUP_BUDGET_MS,
      "the message after the cleanup never ended",
    );
    await sleep(2_000);
  }
}

const PROOF_OPS = new Set([
  "runtime.confinement.spawned",
  "runtime.confinement.failed",
  "runtime.confinement.tree-reaped",
  "runtime.process-guard.unavailable",
  "runtime.process-guard.unguarded-reap",
  "coding-runtime.run.recovery-pending",
  "coding-runtime.run.recovery-acknowledged",
  "coding-runtime.operation.refused",
]);

/** What the product itself recorded about the run's processes: operation names and closed words. */
function recorded(lines, runId) {
  return lines
    .filter(({ op, correlationId }) => correlationId === runId && PROOF_OPS.has(op))
    .map((line) => [line.op, line.outcome ?? line.extra?.outcome].filter(Boolean).join("="));
}

function installation(root, [kind, source, sha256]) {
  const out = join(root, "consumer");
  if (kind === "npm") return installRequestedPackage(out, { version: source });
  if (kind !== "tarball") throw new Error("the package comes from npm or a tarball");
  const buildCommit = process.env.KEIKO_CUSTOMER_BUILD_COMMIT;
  const stage = { archive: source, sha256, buildCommit };
  return installRequestedPackage(out, { version: archiveVersion(source) }, stage);
}

/** Every repetition is written at once, so a later failure costs no result. */
async function repeat(lab, repetitions, record) {
  for (let index = 0; index < repetitions; index += 1) {
    try {
      record(await lab.repetition());
    } catch (error) {
      record({ runId: lab.runId, error: error.message.slice(0, 200) });
      await lab.release().catch(() => undefined); // The next repetition reports a held window.
    }
  }
}

function recorder(output, context, artifact, name) {
  const rows = [];
  return (row) => {
    rows.push(row);
    process.stdout.write(`${JSON.stringify(row)}\n`);
    const lines = activityLogLines(context.stateDir);
    const complete = rows.map((entry) => ({ ...entry, recorded: recorded(lines, entry.runId) }));
    const { productVersion: version, tarballSha256 } = artifact;
    const summary = cleanupSummary(complete);
    const result = { case: name, version, tarballSha256, summary, rows: complete };
    writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
    return summary;
  };
}

/** The share belongs to the measured times: a machine that was not busy measured something else. */
function qualifyLoad(output) {
  return (processorsBusy) => {
    const result = { ...JSON.parse(readFileSync(output, "utf8")), processorsBusy };
    writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
    assertBusy(processorsBusy);
  };
}

async function measure(name, repetitions, output, source) {
  const root = mkdtempSync(join(realpathSync(homedir()), "keiko-cleanup-lab-"));
  let context;
  let watcher;
  const twin = await startCustomerShapeLiteLlmTwin();
  try {
    const artifact = installation(root, source);
    const profile = MAC ? "macos-seatbelt" : "windows-application-control";
    context = await setupProduct(root, profile, artifact, twin);
    context.start();
    const watched = Promise.withResolvers();
    watched.promise.catch(() => undefined); // Reported by the race below, if it is reached.
    const event = name.replace(UNDER_LOAD, "");
    const lab = new CleanupLab(context, await prepareWorkbench(context), event, watched.reject);
    watcher = watchProcesses(
      (table, at) => lab.read(table, at),
      () => watched.reject(new Error("the process watcher ended")),
    );
    await until(() => lab.tableAt > 0, 30_000, "the process table stayed unreadable");
    let summary;
    const record = recorder(output, context, artifact, name);
    const exercise = () => {
      const all = repeat(lab, repetitions, (row) => {
        summary = record(row);
      });
      return Promise.race([all, watched.promise]);
    };
    await (UNDER_LOAD.test(name) ? onBusyMachine(exercise, qualifyLoad(output)) : exercise());
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (summary.broken > 0) throw new Error(`${summary.broken} repetitions broke`);
    const defects = source[0] === "tarball" ? cleanupDefects(summary) : [];
    if (defects.length > 0) throw new Error(`the candidate fails: ${defects.join(", ")}`);
  } finally {
    watcher?.close();
    try {
      context?.stop();
    } finally {
      await twin.close();
      reportTimeline(join(root, "state"));
      rmSync(root, { force: true, recursive: true, maxRetries: 3 });
    }
  }
}

const [name, repetitions, output, ...source] = process.argv.slice(2);
if (MAC) assertMacHost();
if (
  !["win32", "darwin"].includes(process.platform) ||
  !CASES.has(name?.replace(UNDER_LOAD, "")) ||
  !/^[1-9]\d?$/u.test(repetitions)
) {
  throw new Error("usage: customer-cleanup.mjs CASE REPETITIONS OUTPUT SOURCE");
}
await measure(name, Number(repetitions), output, source);
