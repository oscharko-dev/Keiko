import { throws } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { containerLimits, main } from "../ci-local.mjs";
import { CandidateError, gitIn, quietGit } from "../lib/ci-local/candidate.mjs";
import { stubGitFixtureEnv } from "../../tests/support/git-fixture-env.ts";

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
  volume) case "$*" in *"$(cat "$state/in-use" 2>/dev/null || echo none)"*) exit 1 ;; esac ;;
  cp) case "$2" in
    *result.json) cp "$state/result.json" "$3" ;;
    keiko-ci-copy-*) [ ! -f "$state/lost" ] ;;
    *) [ ! -f "$state/broken" ] ;;
  esac ;;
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

function leaveKilledRun() {
  const left = join(root, "work", "run-AbC");
  for (const folder of ["macos", "origin.git"]) mkdirSync(join(left, folder), { recursive: true });
  writeFileSync(join(left, "1.log"), "");
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const lock = JSON.stringify({ pid, runId: "run-AbC", leftovers: [] });
  writeFileSync(join(root, "work", "run.lock"), lock);
}

function runMain(...options) {
  const work = ["--base", "dev", "--work-directory", join(root, "work"), ...options];
  return main(work, { docker, repository: join(root, "repository") });
}

const runs = () => readdirSync(join(root, "work")).filter((name) => name.startsWith("run-"));

beforeEach(() => {
  stubGitFixtureEnv(vi.stubEnv);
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
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const [signal, before] of handlers) {
    for (const listener of process.listeners(signal)) {
      if (!before.has(listener)) process.off(signal, listener);
    }
  }
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("npm run ci:local", () => {
  it("refuses a work directory outside the working, home and temporary folder", async () => {
    await expect(runMain("--work-directory", "/keiko-ci-local")).rejects.toThrow("must lie");
    expect(existsSync("/keiko-ci-local")).toBe(false);
  });

  it("starts no job unless the merge is the tree given as expected", async () => {
    const other = runMain("--expect-tree", "0".repeat(40));
    await expect(other).rejects.toThrow("not the tree given as expected");
    const calls = join(root, "state", "calls");
    expect(existsSync(calls) ? readFileSync(calls, "utf8") : "").not.toMatch(/^run /mu);
    const git = gitIn(join(root, "repository"));
    const tree = git("merge-tree", "--write-tree", "dev", "HEAD");
    expect(await runMain("--expect-tree", tree)).toBe(0);
  });

  it("gives the containers fewer processors when a selected job runs beside them", () => {
    const machine = { cpuCount: 16, memoryBytes: 128 * 2 ** 30, arch: "arm64" };
    const plan = [
      { name: "in a container", lane: "linux" },
      { name: "on this machine", lane: "macos" },
    ];
    const all = () => true;
    const containers = ({ lane }) => lane === "linux";
    expect(containerLimits(plan, all, machine)).toMatchObject({ processors: 10, arch: "arm64" });
    expect(containerLimits(plan, containers, machine)).toMatchObject({ processors: 12 });
  });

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
    expect(record.limits).toMatchObject({ cpus: 4, processors: 9, parallel: 4 });
    expect(existsSync(join(root, "work", "run.lock"))).toBe(false);
    const timings = JSON.parse(readFileSync(join(root, "work", "timings.json"), "utf8"));
    expect(Object.keys(timings)).toEqual(["ci.yml/unit"]);
  });

  it("says so and ends with 2 when the uploads cannot be copied, and keeps the answers", async () => {
    writeFileSync(join(root, "state", "lost"), "");
    expect(await runMain("--keep-artifacts")).toBe(2);
    expect(written).toContain("The uploads could not be kept: ");
    const [run] = runs();
    const record = JSON.parse(readFileSync(join(root, "work", run, "result.json"), "utf8"));
    // The Mac coverage runner signs nothing from a record that names lost uploads.
    expect(record.lost).toContain("The uploads could not be kept: ");
    expect(record.jobs.find(({ name }) => name === "Unit tests").result).toBe("success");
  });

  it("keeps the uploads only when asked, and records outputs, log and image of the run", async () => {
    const copies = () =>
      readFileSync(join(root, "state", "calls"), "utf8")
        .split("\n")
        .filter((call) => call.startsWith("cp keiko-ci-copy-"));
    expect(await runMain()).toBe(0);
    expect(copies()).toEqual([]);
    expect(await runMain("--keep-artifacts")).toBe(0);
    expect(copies()).toHaveLength(1);
    const kept = runs().find((name) => existsSync(join(root, "work", name, "artifacts")));
    const record = JSON.parse(readFileSync(join(root, "work", kept, "result.json"), "utf8"));
    const unit = record.jobs.find(({ name }) => name === "Unit tests");
    expect(unit).toMatchObject({ outputs: {}, log: expect.stringMatching(/-unit\.log$/u) });
    expect(existsSync(join(root, "work", kept, unit.log))).toBe(true);
    expect(record.image).toMatch(/^keiko-ci-deps:/u);
  });

  it("starts no hook of a checkout it reads, wherever the hooks path points", async () => {
    const directory = join(root, "repository");
    const git = gitIn(directory);
    const marker = join(root, "hook-ran");
    mkdirSync(join(directory, ".githooks"));
    const hook = join(directory, ".githooks", "post-index-change");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    git("add", ".");
    git("commit", "--quiet", "-m", "hooks");
    git("config", "core.hooksPath", ".githooks");
    // A newer time makes `git status` write the index again, which is what calls the hook.
    utimesSync(join(directory, "package.json"), new Date(), new Date(Date.now() + 60_000));
    expect(await runMain("--list")).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("starts no filter the account has configured on a file of the checkout", async () => {
    const directory = join(root, "repository");
    const git = gitIn(directory);
    const marker = join(root, "filter-ran");
    writeFileSync(join(directory, ".gitattributes"), "package.json filter=marker\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "attributes");
    git("config", "filter.marker.clean", `touch '${marker}'; cat`);
    git("config", "filter.marker.required", "true");
    utimesSync(join(directory, "package.json"), new Date(), new Date(Date.now() + 60_000));
    expect(await runMain("--list")).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("starts no configured filter process and no file monitor on the checkout", async () => {
    const directory = join(root, "repository");
    const git = gitIn(directory);
    const [filtered, watched] = [join(root, "process-ran"), join(root, "monitor-ran")];
    writeFileSync(join(directory, ".gitattributes"), "package.json filter=marker\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "attributes");
    const monitor = join(root, "monitor.sh");
    writeFileSync(monitor, `#!/bin/sh\ntouch '${watched}'\n`);
    chmodSync(monitor, 0o755);
    git("config", "filter.marker.process", `touch '${filtered}'`);
    git("config", "core.fsmonitor", monitor);
    utimesSync(join(directory, "package.json"), new Date(), new Date(Date.now() + 60_000));
    expect(await runMain("--list")).toBe(0);
    expect(existsSync(filtered)).toBe(false);
    expect(existsSync(watched)).toBe(false);
  });

  it.each([
    [1, "keeps hooks and the file monitor off"],
    [128, "runs no git command"],
  ])("when git's filter lookup ends with %i it %s", (code) => {
    const git = join(root, "git-stub.sh");
    writeFileSync(git, `#!/bin/sh\nexit ${String(code)}\n`);
    chmodSync(git, 0o755);
    const options = () => quietGit(git, root, process.env);
    if (code === 1) {
      expect(options()).toEqual(["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]);
    } else {
      expect(options).toThrow();
    }
  });

  it("runs nothing on this machine itself and reads no other workflow when told so", async () => {
    const directory = join(root, "repository");
    const git = gitIn(directory);
    const workflows = join(directory, ".github", "workflows");
    const mac = `on: { pull_request: {} }
jobs:
  mac: { name: On the Mac, runs-on: macos-latest, steps: [{ run: "true" }] }
`;
    writeFileSync(
      join(workflows, "ci.yml"),
      `${WORKFLOW}  mac: { name: Mac smoke, runs-on: macos-latest, steps: [{ run: "true" }] }\n`,
    );
    writeFileSync(join(workflows, "other.yml"), mac);
    writeFileSync(join(workflows, "broken.yml"), "on: [");
    git("add", ".");
    git("commit", "--quiet", "-m", "workflows");
    const host = { platform: process.platform, arch: process.arch };
    Object.defineProperty(process, "platform", { value: "darwin" });
    Object.defineProperty(process, "arch", { value: "arm64" });
    try {
      expect(await runMain("--containers-only", "--workflow", "ci.yml", "--list")).toBe(0);
    } finally {
      for (const [name, value] of Object.entries(host)) {
        Object.defineProperty(process, name, { value });
      }
    }
    expect(written).toContain("Mac smoke");
    expect(written).toContain("not here");
    expect(written).not.toContain("On the Mac");
    expect(written).not.toMatch(/^macos\s/mu);
  });

  it("does not start next to another run", async () => {
    mkdirSync(join(root, "work"));
    const lock = join(root, "work", "run.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, runId: "other", leftovers: [] }));
    await expect(runMain()).rejects.toThrow(CandidateError);
    await expect(runMain()).rejects.toThrow("still going");
    expect(runs()).toEqual([]);
    expect(existsSync(lock)).toBe(true);
    expect(await runMain("--list")).toBe(0);
  });

  it("removes what a killed run left behind", async () => {
    leaveKilledRun();
    expect(await runMain()).toBe(0);
    expect(written).toContain("Removing what the run run-AbC left behind");
    expect(readFileSync(join(root, "state", "calls"), "utf8")).toContain(
      "volume rm -f keiko-ci-artifacts-abc keiko-ci-shared-abc",
    );
    expect(readdirSync(join(root, "work", "run-AbC"))).toEqual(["1.log"]);
    expect(existsSync(join(root, "work", "run.lock"))).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("starts although a killed run's folder stays", async () => {
    leaveKilledRun();
    const blocked = join(root, "work", "run-AbC", "macos");
    const file = join(blocked, "file");
    writeFileSync(file, "");
    chmodSync(blocked, 0o500);
    try {
      let removalError;
      throws(
        () => rmSync(blocked, { recursive: true, force: true }),
        (error) => {
          removalError = error;
          return true;
        },
      );
      expect(removalError).toMatchObject({
        path: expect.any(String),
        code: expect.stringMatching(/^E[A-Z]+$/u),
      });

      expect(await runMain()).toBe(0);
      expect(existsSync(file)).toBe(true);
      expect(written).toContain(`Could not remove ${removalError.path}: ${removalError.code}.`);
    } finally {
      if (existsSync(blocked)) chmodSync(blocked, 0o700);
    }
  });

  it("remembers what it could not remove for the next run", async () => {
    leaveKilledRun();
    // Only the killed run's volume cannot go; this run removes its own.
    writeFileSync(join(root, "state", "in-use"), "shared-abc");
    await expect(runMain()).rejects.toThrow("could not remove");
    const lock = JSON.parse(readFileSync(join(root, "work", "run.lock"), "utf8"));
    expect(lock.leftovers).toEqual(["run-AbC"]);
    expect(lock.runId).toMatch(/^run-/u);
  }, 30_000);

  it("shows in the plan which job cannot be planned, and why", async () => {
    const git = gitIn(join(root, "repository"));
    const matrix = { os: "${{ fromJSON('{') }}" };
    const broken = { "runs-on": "ubuntu-latest", strategy: { matrix }, steps: [{ run: "true" }] };
    const file = join(root, "repository", ".github", "workflows", "extra.yml");
    writeFileSync(file, JSON.stringify({ on: { pull_request: {} }, jobs: { broken } }));
    git("add", ".");
    git("commit", "--quiet", "-m", "extra");
    expect(await runMain("--list")).toBe(0);
    expect(written).toMatch(/^fails +broken: .*JSON/mu);
  });

  it("does not start on Windows", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    await expect(runMain()).rejects.toThrow("Windows is not supported");
  });

  it("keeps the logs of a run that broke off", async () => {
    writeFileSync(join(root, "state", "broken"), "");
    await expect(runMain()).rejects.toThrow("docker cp failed");
    expect(readdirSync(join(root, "work", runs()[0]))).toContain("prepare.log");
    expect(existsSync(join(root, "work", "run.lock"))).toBe(false);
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

  it("reads a whole name as one job, honours the limit and answers for every name", async () => {
    const git = gitIn(join(root, "repository"));
    const job = (name, condition) => ({
      name,
      "runs-on": "ubuntu-latest",
      ...(condition === undefined ? {} : { if: condition }),
      steps: [{ run: "true" }],
    });
    const jobs = { gate: job("gate"), suite: job("gate suite"), docs: job("docs", "false") };
    const file = join(root, "repository", ".github", "workflows", "extra.yml");
    writeFileSync(file, JSON.stringify({ on: { pull_request: {} }, jobs }));
    git("add", ".");
    git("commit", "--quiet", "-m", "extra");
    expect(await runMain("--job", "gate", "--job", "docs", "--max-parallel", "1")).toBe(0);
    expect(written).toMatch(/PASSED\n {2}gate \([^\n]*\n/u);
    expect(written).not.toContain("gate suite");
    const record = JSON.parse(readFileSync(join(root, "work", runs()[0], "result.json"), "utf8"));
    expect(record.limits.parallel).toBe(1);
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

  it.each([
    ["SIGHUP", 129],
    ["SIGTERM", 143],
  ])("cleans up once on %s and says when it could not", async (signal, code) => {
    const library = JSON.stringify(pathToFileURL(join(LIBRARY, "shutdown.mjs")).href);
    const script = `
      import { createShutdown } from ${library};
      const dispose = createShutdown(() => {
        console.log("ending");
        return Promise.reject(new Error("left something"));
      }, console.log);
      process.on(${JSON.stringify(signal)}, () => void dispose().catch(() => undefined));
      setInterval(() => undefined, 1000);
      console.log("ready");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    const exit = once(child, "close");
    await vi.waitUntil(() => output.includes("ready"), { timeout: 5000 });
    child.kill(signal);
    expect(await exit).toEqual([code, null]);
    expect(output.match(/ending/gu)).toHaveLength(1);
    expect(output).toContain("left something");
  });

  it("ends on an output error that is not a closed output", async () => {
    const library = JSON.stringify(pathToFileURL(join(LIBRARY, "shutdown.mjs")).href);
    const script = `
      import { surviveClosedOutput } from ${library};
      surviveClosedOutput();
      process.stdout.emit("error", Object.assign(new Error("disk full"), { code: "ENOSPC" }));
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script]);
    expect((await once(child, "exit"))[0]).toBe(1);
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
    expect(existsSync(join(root, "work", "run.lock"))).toBe(true);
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
