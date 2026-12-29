// The pull request's workflow scan (zizmor, in workflow-hygiene.yml) for the quick check before a
// push: the version and configuration that step pins. The step is an action, so the list of npm and
// node commands read from the workflows never holds it.

import { spawnSync } from "node:child_process";

import { parse } from "yaml";

import { resolveHostExecutable } from "./host-executable.mjs";

const ACTION = "zizmorcore/zizmor-action@";

/** The version and configuration the workflows give the action, or undefined when none uses it. */
export function workflowScanPins(workflows) {
  const step = workflows
    .flatMap((source) => Object.values(parse(source).jobs ?? {}))
    .flatMap((job) => job.steps ?? [])
    .find(({ uses }) => uses?.startsWith(ACTION));
  if (step === undefined) return undefined;
  const { version, config } = step.with ?? {};
  if (version === undefined || config === undefined) {
    throw new Error("The zizmor step pins no version or names no configuration.");
  }
  return { version: String(version), config: String(config) };
}

function found(name, find, cwd) {
  try {
    return find(name, { workspaceRoot: cwd });
  } catch {
    return undefined;
  }
}

/** The program and leading arguments that run exactly this version, or undefined. */
function scanner(version, { cwd, find, run }) {
  const uvx = found("uvx", find, cwd);
  if (uvx !== undefined) return { program: uvx, lead: [`zizmor@${version}`] };
  const installed = found("zizmor", find, cwd);
  if (installed === undefined) return undefined;
  const { stdout } = run(installed, ["--version"], { cwd, encoding: "utf8" });
  return stdout?.trim() === `zizmor ${version}` ? { program: installed, lead: [] } : undefined;
}

/** One scan; its exit code and what it printed. */
function scan({ program, lead }, config, { cwd, run }) {
  const args = [...lead, "--config", config, "--offline", "--no-progress", "."];
  const options = { cwd, encoding: "utf8", maxBuffer: 2 ** 26 };
  const { status, stdout, stderr, error } = run(program, args, options);
  const output = `${stdout ?? ""}${stderr ?? ""}` || (error?.message ?? "");
  return { code: status === 0 ? 0 : 1, output };
}

/**
 * Runs the scan on the checkout, without the audits that ask GitHub. Returns `{ unavailable }` when
 * this machine cannot run the pinned version, and undefined when no workflow runs zizmor.
 */
export function workflowScan({ workflows, cwd, run = spawnSync, find = resolveHostExecutable }) {
  const started = Date.now();
  try {
    const pins = workflowScanPins(workflows);
    if (pins === undefined) return undefined;
    const tool = scanner(pins.version, { cwd, find, run });
    if (tool === undefined) {
      return { unavailable: `install uv (uvx) or zizmor ${pins.version}` };
    }
    return { ...scan(tool, pins.config, { cwd, run }), ms: Date.now() - started };
  } catch (error) {
    return { code: 1, output: error.message, ms: Date.now() - started };
  }
}
