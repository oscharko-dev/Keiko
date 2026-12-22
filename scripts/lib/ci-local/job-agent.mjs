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

import { localAction } from "./actions.mjs";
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

/** Parses the `NAME=value` and heredoc forms of $GITHUB_OUTPUT and $GITHUB_ENV. */
export function parseCommandFile(content) {
  const values = {};
  const rows = content.split("\n");
  for (let index = 0; index < rows.length; index += 1) {
    const heredoc = /^(?<name>[^=<]+)<<(?<end>.+)$/u.exec(rows[index]);
    const separator = rows[index].indexOf("=");
    if (heredoc !== null) {
      const end = rows.indexOf(heredoc.groups.end, index + 1);
      if (end === -1) throw new Error("Unterminated multi-line value in a command file");
      values[heredoc.groups.name] = rows.slice(index + 1, end).join("\n");
      index = end;
    } else if (separator > 0) {
      values[rows[index].slice(0, separator)] = rows[index].slice(separator + 1);
    }
  }
  return values;
}

/** GitHub's hashFiles(): the hash over the hashes of every matching file, or "" for no match. */
export function hashFiles(workspace, ...patterns) {
  const files = globSync(patterns, { cwd: workspace }).toSorted();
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

class Job {
  constructor(spec) {
    this.spec = spec;
    this.steps = {};
    this.results = [];
    this.env = {};
    this.path = [];
    this.groups = [];
    this.posts = [];
    this.failed = false;
    this.unchecked = false;
    this.counter = 0;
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
    const tolerated = outcome === "failure" && details.tolerated === true;
    const conclusion = tolerated ? "success" : outcome;
    if (conclusion === "failure") this.failed = true;
    if (details.unchecked !== undefined) this.unchecked = true;
    if (step.id !== undefined) {
      this.steps[step.id] = { outcome, conclusion, outputs: details.outputs ?? {} };
    }
    const { unchecked, seconds, standIn } = details;
    this.results.push({ name: step.label, outcome: conclusion, unchecked, seconds, standIn });
  }

  async runStep(step, extra) {
    const declared = this.spec.declared?.[step.id];
    if (declared !== undefined) {
      this.record(step, "success", { outputs: declared.outputs });
      return;
    }
    const started = Date.now();
    try {
      if (!evaluateCondition(step.if, this.scope(extra))) {
        this.record(step, "skipped");
        return;
      }
      console.log(`\n▶ ${step.label}`);
      const result = await this.execute(step, extra);
      this.record(step, result.ok ? "success" : "failure", {
        outputs: result.outputs,
        seconds: Math.round((Date.now() - started) / 1000),
        tolerated: step["continue-on-error"] === true,
      });
    } catch (error) {
      if (!(error instanceof UnavailableHereError)) throw error;
      console.log(`\n– ${step.label}: not checked here (${error.message})`);
      this.record(step, "skipped", { unchecked: error.message });
      await this.runStandIn(step);
    }
  }

  async runStandIn(step) {
    const standIn = this.spec.standIns?.[step.id];
    if (standIn === undefined) return;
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
    return this.shell({ ...step, run: toText(interpolate(step.run, scope)), env });
  }

  async composite(step, inputs) {
    const outer = this.steps;
    const failedBefore = this.failed;
    this.steps = {};
    for (const inner of step.steps) await this.runStep(inner, { inputs });
    this.steps = outer;
    return { ok: failedBefore || !this.failed, outputs: {} };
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
    this.groups.push(child.pid);
    return this.settle(child, step, files);
  }

  /** The image was built by this same command on this same lockfile, so it is not repeated. */
  installsPreparedTree(step) {
    if (!this.spec.prepared || step.run.trim() !== this.spec.installCommand) return false;
    if (this.installed === true) return false;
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
    const { script: _script, ...commandFiles } = files;
    return {
      ...process.env,
      ...this.spec.environment,
      ...this.env,
      ...stepEnv,
      ...commandFiles,
      GITHUB_EVENT_PATH: join(this.spec.paths.temp, "event.json"),
      PATH: [...this.path, process.env.PATH].join(delimiter),
    };
  }

  settle(child, step, files) {
    const minutes = Number(step["timeout-minutes"] ?? this.spec.timeoutMinutes);
    return new Promise((resolveStep, reject) => {
      const timer = setTimeout(() => {
        console.error(`The step exceeded its ${String(minutes)} minute limit.`);
        killGroup(child.pid);
      }, minutes * MINUTE);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolveStep({ ok: code === 0, outputs: this.collect(files) });
      });
    });
  }

  collect(files) {
    Object.assign(this.env, parseCommandFile(readFileSync(files.GITHUB_ENV, "utf8")));
    const added = readFileSync(files.GITHUB_PATH, "utf8").split("\n").filter(Boolean);
    this.path.unshift(...added.toReversed());
    return parseCommandFile(readFileSync(files.GITHUB_OUTPUT, "utf8"));
  }

  async run() {
    const { paths, contexts, job } = this.spec;
    for (const path of [paths.workspace, paths.temp]) mkdirSync(path, { recursive: true });
    writeFileSync(join(paths.temp, "event.json"), JSON.stringify(contexts.github.event));
    Object.assign(this.env, interpolateAll(this.spec.env, this.scope()));
    for (const step of job.steps) await this.runStep(step, {});
    if (!this.failed) for (const post of this.posts) post();
    const outputs = interpolateAll(job.outputs, this.scope());
    for (const group of this.groups) killGroup(group);
    return { result: this.failed ? "failure" : "success", outputs, steps: this.results };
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
  process.once("SIGTERM", () => {
    for (const group of job.groups) killGroup(group);
    process.exit(143);
  });
  const result = await job.run();
  if (!existsSync(dirname(spec.paths.result))) mkdirSync(dirname(spec.paths.result));
  writeFileSync(spec.paths.result, JSON.stringify(result));
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
