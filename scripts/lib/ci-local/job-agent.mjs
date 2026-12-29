#!/usr/bin/env node
// Runs one CI job of the local run (docs/qa/local-ci.md): inside the Linux container, or directly on
// this Mac for a macOS job. It reads the job as JSON from stdin, executes the workflow's own steps in
// order and writes the result as JSON. Node builtins only: it runs before `npm ci`.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { text } from "node:stream/consumers";
import { clearTimeout, setTimeout } from "node:timers";
import { pathToFileURL } from "node:url";

import { localAction, matchesPreparedTree, showPreparedTree } from "./actions.mjs";
import { inOrder } from "./in-order.mjs";
import { measureUsage } from "./usage.mjs";
import {
  evaluateCondition,
  expressionScope,
  interpolate,
  interpolateAll,
  toText,
  UnavailableHereError,
  withoutToken,
} from "./expressions.mjs";

const SHELLS = {
  default: { command: "bash", flags: ["-e"] },
  bash: { command: "bash", flags: ["--noprofile", "--norc", "-e", "-o", "pipefail"] },
  sh: { command: "sh", flags: ["-e"] },
};
const MINUTE = 60_000;

/** Parses the `NAME=value` and heredoc forms of $GITHUB_OUTPUT and $GITHUB_ENV, and nothing else. */
export function parseCommandFile(content) {
  const values = {};
  const rows = content.split("\n");
  while (rows.length > 0) {
    const row = rows.shift();
    const heredoc = /^(?<name>[^=<]+)<<(?<end>.+)$/u.exec(row);
    const separator = row.indexOf("=");
    if (row === "") continue;
    if (heredoc !== null) {
      const end = rows.indexOf(heredoc.groups.end);
      if (end === -1) throw new Error("Unterminated multi-line value in a command file");
      values[heredoc.groups.name] = rows
        .splice(0, end + 1)
        .slice(0, -1)
        .join("\n");
    } else if (separator > 0) {
      values[row.slice(0, separator)] = row.slice(separator + 1);
    } else {
      throw new Error("A line of a command file is neither NAME=value nor a multi-line value");
    }
  }
  return values;
}

/** GitHub's hashFiles(): the hash over the hashes of every matching file, or "" for no match. */
export function hashFiles(workspace, ...patterns) {
  const files = globSync(patterns, { cwd: workspace }).toSorted((a, b) => a.localeCompare(b, "en"));
  if (files.length === 0) return "";
  const total = createHash("sha256");
  for (const file of files) {
    total.update(
      createHash("sha256")
        .update(readFileSync(join(workspace, file)))
        .digest(),
    );
  }
  return total.digest("hex");
}

function killGroup(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    // ESRCH: the whole group has already ended, which is the state this asks for.
    if (error.code !== "ESRCH") throw error;
  }
}

/** The variables a step's condition reads. One that is unknown here counts only when it is read. */
function lazyVariables(known, own, scope) {
  const all = { ...known };
  for (const [key, value] of Object.entries(own ?? {})) {
    const get = () => toText(interpolate(value, scope));
    Object.defineProperty(all, key, { enumerable: true, configurable: true, get });
  }
  return all;
}

class Job {
  steps = {};
  results = [];
  env = {};
  path = [];
  groups = new Set();
  posts = [];
  failed = false;
  unchecked = false;
  uncheckedIds = new Set();
  counter = 0;

  constructor(spec) {
    this.spec = spec;
    this.deadline = Date.now() + spec.timeoutMinutes * MINUTE;
  }

  scope(extra = {}) {
    const { contexts } = this.spec;
    const github = { ...contexts.github, event_path: join(this.spec.paths.temp, "event.json") };
    return expressionScope(
      {
        ...contexts,
        github: withoutToken(github),
        env: this.env,
        steps: this.steps,
        job: { status: this.failed ? "failure" : "success" },
        ...extra,
      },
      {
        success: () => !this.failed,
        failure: () => this.failed,
        always: () => true,
        cancelled: () => false,
        hashfiles: (...patterns) => hashFiles(this.spec.paths.workspace, ...patterns),
      },
    );
  }

  record(step, outcome, details = {}) {
    const { unchecked, seconds, standIn, outputs = {}, tolerated = false } = details;
    const conclusion = outcome === "failure" && tolerated ? "success" : outcome;
    if (conclusion === "failure") this.failed = true;
    if (unchecked !== undefined) this.unchecked = true;
    if (step.id !== undefined) {
      if (unchecked !== undefined) this.uncheckedIds.add(step.id);
      this.steps[step.id] = { outcome, conclusion, outputs };
    }
    const command = !this.onlyPrepares(step);
    const { label: name } = step;
    this.results.push({ name, outcome: conclusion, command, unchecked, seconds, standIn });
  }

  /** A checkout, a download, the installation and a setup action answer nothing about the change. */
  onlyPrepares(step) {
    const isAction = step.uses !== undefined || step.action !== undefined || this.inAction === true;
    return isAction || step.run?.trim() === this.spec.installCommand;
  }

  /** Why nothing about this step can be known here, not even whether it would run. */
  unavailableReason(step) {
    if (this.unanswerable !== undefined) return this.unanswerable;
    const text = JSON.stringify(step).replaceAll(/\['([\w-]+)'\]/gu, ".$1");
    // A part that is not spelled out, as in toJSON(steps), reads the answers of all steps.
    const read = new Set(
      [...text.matchAll(/\bsteps(?:\.([\w-]+)|(?=\s*[),[}]|\.\*))/gu)].map(([, id]) => id),
    );
    const source = [...this.uncheckedIds].find((id) => read.has(id) || read.has(undefined));
    return source === undefined ? undefined : `the answer of the unchecked step ${source}`;
  }

  async runStep(step, extra) {
    const declared = this.spec.declared?.[step.id];
    if (declared !== undefined) {
      this.record(step, "success", { outputs: declared.outputs });
      return;
    }
    const started = Date.now();
    try {
      const unavailable = this.unavailableReason(step);
      if (this.unanswerable !== undefined) throw new UnavailableHereError("", this.unanswerable);
      if (unavailable !== undefined) throw new UnavailableHereError(unavailable);
      const variables = lazyVariables(this.env, step.env, this.scope(extra));
      if (!evaluateCondition(step.if, this.scope({ ...extra, env: variables }))) {
        this.record(step, "skipped");
        return;
      }
      if (step.unavailable !== undefined) throw new UnavailableHereError(step.unavailable);
      console.log(`\n▶ ${step.label}`);
      const result = await this.execute(step, extra);
      this.record(step, result.ok ? "success" : "failure", {
        outputs: result.outputs,
        seconds: Math.round((Date.now() - started) / 1000),
        tolerated: step["continue-on-error"] === true,
      });
    } catch (error) {
      if (error instanceof UnavailableHereError) await this.leaveOpen(step, error);
      else this.breakStep(step, error);
    }
  }

  async leaveOpen(step, { message: reason, forWholeJob = false }) {
    if (forWholeJob) this.unanswerable = reason;
    console.log(`\n– ${step.label}: not checked here (${reason})`);
    this.record(step, "skipped", { unchecked: reason });
    await this.runStandIn(step);
  }

  /** A step that cannot be carried out fails like any other, and the steps for that case still run. */
  breakStep(step, error) {
    console.error(`${step.label}: ${error.message}`);
    this.record(step, "failure", { tolerated: step["continue-on-error"] === true });
  }

  async runStandIn(step) {
    const standIn = step.standIn ?? this.spec.standIns?.[step.id];
    // Without the job's variables or its Node.js version, the stand-in would answer nothing either.
    if (standIn === undefined || this.unanswerable !== undefined) return;
    // A commit from before the stand-in existed does not have it. The step stays open either way.
    const { script } = standIn;
    if (script !== undefined && !existsSync(join(this.spec.paths.workspace, script))) return;
    const label = `${standIn.name} (stands in for "${step.label}")`;
    const env = { KEIKO_NEW_CODE_BASE_REF: this.spec.contexts.github.event.pull_request.base.sha };
    console.log(`\n▶ ${label}`);
    const started = Date.now();
    const result = await this.shell({ run: standIn.run, env });
    this.record({ label }, result.ok ? "success" : "failure", {
      seconds: Math.round((Date.now() - started) / 1000),
      standIn: true,
    });
  }

  async execute(step, extra) {
    const env = interpolateAll(step.env, this.scope(extra));
    const scope = this.scope({ ...extra, env: { ...this.env, ...env } });
    if (step.steps !== undefined) return this.composite(step, interpolateAll(step.with, scope));
    if (step.uses !== undefined) return this.action(step, interpolateAll(step.with, scope));
    const keys = ["shell", "working-directory", "timeout-minutes"].filter((key) => key in step);
    const settings = Object.fromEntries(keys.map((key) => [key, interpolate(step[key], scope)]));
    return this.shell({ ...settings, run: toText(interpolate(step.run, scope)), env });
  }

  async composite(step, inputs) {
    const outer = this.steps;
    const failedBefore = this.failed;
    const nested = this.inAction;
    this.steps = {};
    this.inAction = true;
    // Inside the action only its own steps decide success(), whatever happened before it.
    this.failed = false;
    await inOrder(step.steps, (inner) => this.runStep(inner, { inputs }));
    const ok = !this.failed;
    this.failed = failedBefore;
    this.inAction = nested;
    this.steps = outer;
    return { ok, outputs: {} };
  }

  action(step, inputs) {
    const implementation = localAction(step.uses);
    const result = implementation.run(inputs, this.spec);
    if (implementation.post !== undefined) {
      this.posts.push(() => implementation.post(inputs, this.spec));
    }
    if (!result.ok && result.missing === true && this.unchecked) {
      throw new UnavailableHereError("a file an earlier unchecked step writes");
    }
    return result;
  }

  /** The job's outputs. One that reads what nobody answered here is named as open. */
  readOutputs() {
    const outputs = {};
    const openOutputs = [];
    for (const [name, value] of Object.entries(this.spec.job.outputs ?? {})) {
      try {
        outputs[name] = toText(interpolate(value, this.scope()));
        if (this.unavailableReason({ value }) !== undefined) openOutputs.push(name);
      } catch (error) {
        if (!(error instanceof UnavailableHereError)) throw error;
        outputs[name] = "";
        openOutputs.push(name);
      }
    }
    return { outputs, openOutputs };
  }

  shell(step) {
    if (this.installsPreparedTree(step)) return { ok: true, outputs: {} };
    const shell = SHELLS[step.shell ?? "default"];
    if (shell === undefined) throw new UnavailableHereError(`the shell ${step.shell}`);
    this.counter += 1;
    const files = this.commandFiles();
    writeFileSync(files.script, step.run);
    const { workspace } = this.spec.paths;
    const child = spawn(shell.command, [...shell.flags, files.script], {
      cwd: resolve(workspace, step["working-directory"] ?? "."),
      detached: true,
      env: this.childEnvironment(step.env, files),
      stdio: ["ignore", "inherit", "inherit"],
    });
    // A program that could not be started has no process group; its error event says why.
    if (child.pid !== undefined) this.groups.add(child.pid);
    return this.settle(child, step, files);
  }

  /** The image was built by this same command on this same lockfile, so it is not repeated. */
  installsPreparedTree(step) {
    if (!this.spec.prepared || step.run.trim() !== this.spec.installCommand) return false;
    showPreparedTree(this.spec, true);
    // A job can check out another commit than the candidate, whose install would differ.
    if (this.installed === true || !matchesPreparedTree(this.spec)) return false;
    this.installed = true;
    console.log("Dependencies come from the image this run installed once with this command.");
    return true;
  }

  commandFiles() {
    const name = (kind) => join(this.spec.paths.temp, `${kind}-${String(this.counter)}`);
    const files = {
      script: `${name("step")}.sh`,
      GITHUB_OUTPUT: name("output"),
      GITHUB_ENV: name("env"),
      GITHUB_PATH: name("path"),
      GITHUB_STEP_SUMMARY: name("summary"),
    };
    for (const path of Object.values(files)) writeFileSync(path, "");
    return files;
  }

  childEnvironment(stepEnv, files) {
    const commandFiles = Object.fromEntries(
      Object.entries(files).filter(([name]) => name !== "script"),
    );
    return {
      ...process.env,
      ...this.spec.environment,
      ...this.env,
      ...stepEnv,
      ...commandFiles,
      GITHUB_EVENT_PATH: join(this.spec.paths.temp, "event.json"),
      PATH: [...this.path, stepEnv?.PATH ?? this.env.PATH ?? process.env.PATH].join(delimiter),
    };
  }

  /** The time a step may take: its own limit, or what is left of the job's. */
  timeLimit(step) {
    const own = Number(step["timeout-minutes"] ?? Number.POSITIVE_INFINITY) * MINUTE;
    return Math.max(0, Math.min(own, this.deadline - Date.now()));
  }

  settle(child, step, files) {
    const limit = this.timeLimit(step);
    return new Promise((resolveStep, reject) => {
      const timer = setTimeout(() => {
        console.error(`Stopped after ${(limit / MINUTE).toFixed(1)} min: the step or job limit.`);
        // Once the deadline has stopped this process group, the numeric id
        // can be reassigned before job cleanup. Retain every other group.
        if (child.pid !== undefined) {
          killGroup(child.pid);
          this.groups.delete(child.pid);
        }
      }, limit);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        try {
          resolveStep({ ok: code === 0, outputs: this.collect(files) });
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  collect(files) {
    Object.assign(this.env, parseCommandFile(readFileSync(files.GITHUB_ENV, "utf8")));
    const added = readFileSync(files.GITHUB_PATH, "utf8").split("\n").filter(Boolean);
    this.path.unshift(...added.toReversed());
    return parseCommandFile(readFileSync(files.GITHUB_OUTPUT, "utf8"));
  }

  /** Every step sees the job's variables, so one that is unknown here leaves them all unanswered. */
  readJobEnvironment() {
    try {
      Object.assign(this.env, interpolateAll(this.spec.env, this.scope()));
      return undefined;
    } catch (error) {
      if (!(error instanceof UnavailableHereError)) throw error;
      return error.message;
    }
  }

  async run() {
    const { paths, contexts, job } = this.spec;
    for (const path of [paths.workspace, paths.temp]) mkdirSync(path, { recursive: true });
    writeFileSync(join(paths.temp, "event.json"), JSON.stringify(contexts.github.event));
    this.unanswerable = this.readJobEnvironment();
    try {
      await inOrder(job.steps, (step) => this.runStep(step, {}));
    } finally {
      // Also when a step cannot be carried out: what earlier steps left running would outlive the job.
      for (const group of this.groups) killGroup(group);
    }
    if (!this.failed) for (const post of this.posts) post();
    const result = this.failed ? "failure" : "success";
    return { result, ...this.readOutputs(), steps: this.results };
  }
}

/** Runs the job a spec describes and returns `{ result, outputs, steps }`. */
export async function runJob(spec) {
  return new Job(spec).run();
}

async function main() {
  const spec = JSON.parse(await text(process.stdin));
  const job = new Job(spec);
  // Every step leads its own process group, so ending the agent alone would leave them running.
  // Ctrl-C reaches this process directly, together with the command that started it.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      for (const group of job.groups) killGroup(group);
      process.exit(1);
    });
  }
  const usage = measureUsage();
  const result = { ...(await job.run()), ...usage.stop() };
  if (!existsSync(dirname(spec.paths.result))) mkdirSync(dirname(spec.paths.result));
  writeFileSync(spec.paths.result, JSON.stringify(result));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
