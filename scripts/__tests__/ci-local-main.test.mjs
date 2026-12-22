import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { main } from "../ci-local.mjs";
import { gitIn } from "../lib/ci-local/candidate.mjs";

const LIBRARY = resolve(import.meta.dirname, "..", "lib", "ci-local");
const WORKFLOW = `
on: { pull_request: {} }
jobs:
  unit:
    name: Unit tests
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  windows:
    name: Windows smoke
    runs-on: windows-latest
    steps: [{ run: "true" }]
  after:
    name: After Windows
    needs: [unit, windows]
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
  hotfix:
    name: Hotfix lane
    if: startsWith(github.head_ref, 'hotfix/')
    runs-on: ubuntu-latest
    steps: [{ run: "true" }]
`;

let root;
let written;
let docker;
let handlers;

const SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"];

/** A stand-in for docker that has every image and answers each job with `state/result.json`. */
function fakeDocker(memory = 64 * 1024 ** 3) {
  const path = join(root, "docker");
  const body = `#!/bin/sh
state="${join(root, "state")}"
printf '%s\\n' "$*" >> "$state/calls"
case "$1" in
  info) [ ! -f "$state/down" ] || exit 1; echo "12 ${String(memory)} aarch64" ;;
  run) case "$*" in *job-agent.mjs*) cat > /dev/null ;; esac ;;
  volume) [ ! -f "$state/in-use" ] ;;
  cp) case "$2" in *result.json) cp "$state/result.json" "$3" ;; esac ;;
esac
`;
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

function repository() {
  const directory = join(root, "repository");
  mkdirSync(join(directory, ".github", "workflows"), { recursive: true });
  const git = gitIn(directory);
  git("init", "--quiet", "--initial-branch=dev");
  writeFileSync(join(directory, ".github", "workflows", "ci.yml"), WORKFLOW);
  writeFileSync(join(directory, "package.json"), "{}");
  git("add", ".");
  git("commit", "--quiet", "-m", "base");
  git("checkout", "--quiet", "-b", "topic");
  git("commit", "--quiet", "--allow-empty", "-m", "change");
  return directory;
}

function answer(result, steps = [{ name: "a step", outcome: result }]) {
  writeFileSync(
    join(root, "state", "result.json"),
    JSON.stringify({ result, outputs: {}, openOutputs: [], steps }),
  );
}

function runMain(...options) {
  const work = ["--base", "dev", "--work-directory", join(root, "work"), ...options];
  return main(work, { docker, repository: join(root, "repository") });
}

const runs = () => readdirSync(join(root, "work")).filter((name) => name.startsWith("run-"));

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ci-local-main-")));
  mkdirSync(join(root, "state"));
  docker = fakeDocker();
  repository();
  answer("success");
  written = "";
  vi.spyOn(process.stdout, "write").mockImplementation((text) => {
    written += text;
    return true;
  });
  handlers = SIGNALS.map((signal) => [signal, new Set(process.listeners(signal))]);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const [signal, before] of handlers) {
    for (const listener of process.listeners(signal)) {
      if (!before.has(listener)) process.off(signal, listener);
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("npm run ci:local", () => {
  it("runs the jobs, reports every one and removes what it created", async () => {
    expect(await runMain()).toBe(0);
    expect(written).toContain("PASSED HERE, BUT NOT COMPLETE");
    expect(written).toContain("Windows smoke: whole job (needs Windows)");
    expect(written).toMatch(/PASSED\n {2}Unit tests/u);
    expect(written).toMatch(/SKIPPED .*\n {2}Hotfix lane/u);
    const [run] = runs();
    const record = JSON.parse(readFileSync(join(root, "work", run, "result.json"), "utf8"));
    expect(record.jobs.map(({ name, result }) => [name, result])).toEqual([
      ["Unit tests", "success"],
      ["Windows smoke", "not-checked"],
      ["Hotfix lane", "skipped"],
      ["After Windows", "not-checked"],
    ]);
    expect(existsSync(join(root, "work", run, "origin.git"))).toBe(false);
    expect(readFileSync(join(root, "state", "calls"), "utf8")).toMatch(/volume rm .*\n$/u);
  });

  it("fails with a failed job and records a partly checked one as partial", async () => {
    answer("failure");
    expect(await runMain()).toBe(1);
    expect(written).toContain("RED: 1 job(s) failed.");
    answer("success", [
      { name: "scan", outcome: "skipped", unchecked: "the action x" },
      { name: "lint", outcome: "success", command: true },
    ]);
    expect(await runMain()).toBe(0);
    const results = runs().map(
      (run) => JSON.parse(readFileSync(join(root, "work", run, "result.json"), "utf8")).jobs[0],
    );
    expect(results.map(({ result }) => result).toSorted()).toEqual(["failure", "partial"]);
  });

  it("lists the plan without starting a job or keeping a directory", async () => {
    expect(await runMain("--list")).toBe(0);
    expect(written).toMatch(
      /linux +Unit tests\nnot here Windows smoke: needs Windows\nskipped +Hotfix lane\nnot here After Windows/u,
    );
    expect(readFileSync(join(root, "state", "calls"), "utf8")).not.toMatch(/^run/mu);
    expect(runs()).toEqual([]);
  });

  it("does not call a run passed in which nothing ran", async () => {
    expect(await runMain("--job", "windows")).toBe(2);
    expect(written).toContain("NOTHING CHECKED");
  });

  it("refuses to start with a clear reason and leaves nothing behind", async () => {
    await expect(runMain("--list", "--job", "no such")).rejects.toThrow('"no such"');
    await expect(runMain("--unknown")).rejects.toThrow("--unknown");
    docker = fakeDocker(8 * 1024 ** 3);
    await expect(runMain()).rejects.toThrow("less than 16 GB");
    writeFileSync(join(root, "state", "down"), "");
    await expect(runMain()).rejects.toThrow("Docker is not running");
    expect(runs()).toEqual([]);
  });

  it("finishes the clean-up although nobody reads its output any more", async () => {
    const ended = join(root, "ended");
    const library = JSON.stringify(pathToFileURL(join(LIBRARY, "shutdown.mjs")).href);
    const script = `
      import { writeFileSync } from "node:fs";
      import { setImmediate as turn } from "node:timers/promises";
      import { createShutdown, surviveClosedOutput } from ${library};
      surviveClosedOutput();
      createShutdown(async () => {
        for (let count = 0; count < 50; count += 1) await turn(console.log("ending"));
        writeFileSync(${JSON.stringify(ended)}, "");
      }, console.log);
      setInterval(() => undefined, 1000);
      console.log("ready");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
    const exit = once(child, "exit");
    await once(child.stdout, "data");
    child.stdout.destroy();
    child.kill("SIGINT");
    expect(await exit).toEqual([130, null]);
    expect(existsSync(ended)).toBe(true);
  });

  it("keeps the report although the volumes could not be removed", async () => {
    writeFileSync(join(root, "state", "in-use"), "");
    expect(await runMain()).toBe(0);
    expect(written).toContain("Warning: could not remove");
    expect(written).toContain("PASSED HERE");
  }, 20_000);

  it("does not call a narrowed run passed because of the jobs it only needed", async () => {
    expect(await runMain("--job", "after windows")).toBe(2);
    expect(written).toContain("NOTHING CHECKED");
  });

  it("finishes the clean-up although Ctrl-C is pressed again", async () => {
    const ended = join(root, "ended");
    const script = `
      import { writeFileSync } from "node:fs";
      import { createShutdown } from ${JSON.stringify(pathToFileURL(join(LIBRARY, "shutdown.mjs")).href)};
      createShutdown(async () => {
        console.log("ending");
        await new Promise((again) => process.once("SIGUSR2", again));
        writeFileSync(${JSON.stringify(ended)}, "");
      }, console.log);
      setInterval(() => undefined, 1000);
      console.log("ready");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const exit = once(child, "exit");
    await vi.waitUntil(() => output.includes("ready"));
    child.kill("SIGINT");
    await vi.waitUntil(() => output.includes("ending"));
    child.kill("SIGINT");
    child.kill("SIGTERM");
    child.kill("SIGUSR2");
    expect(await exit).toEqual([130, null]);
    expect(existsSync(ended)).toBe(true);
    expect(output.match(/Stopping/gu)).toHaveLength(1);
  });
});
