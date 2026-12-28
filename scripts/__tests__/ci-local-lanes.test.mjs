import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UnavailableHereError } from "../lib/ci-local/expressions.mjs";
import { LinuxLane, MacLane, readResult } from "../lib/ci-local/lanes.mjs";
import { approvedRelease, nodeRelease } from "../lib/ci-local/node-release.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { gitFixtureEnv } from "../../tests/support/git-fixture-env.ts";

const CONTEXTS = {
  github: {
    sha: "c".repeat(40),
    base_ref: "dev",
    event: { number: 7, pull_request: { number: 7, base: { sha: "a" } } },
  },
  inputs: {},
  vars: {},
};
const LIMITS = { cpus: 4, processors: 14, memory: 1024, parallel: 2, arch: "arm64" };

let root;
let logs;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ci-local-lanes-")));
  mkdirSync(join(root, "state"));
  logs = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  // A stream opens its file later; the folder must not be gone by then.
  await Promise.all(logs.map((log) => finished(log.end())));
  rmSync(root, { recursive: true, force: true });
});

function jobOf(steps, overrides = {}) {
  return {
    id: "suite",
    workflow: "ci.yml",
    key: "ci.yml/suite",
    definition: {},
    needs: {},
    matrix: null,
    declared: {},
    standIns: {},
    env: {},
    timeoutMinutes: 1,
    prepared: false,
    steps: steps.map((step) => ({ label: "step", ...step })),
    ...overrides,
  };
}

/**
 * A stand-in for the docker client: it records each call, answers `image inspect` from the files in
 * `state`, and hands out `state/result.json` when a job's result is copied out.
 */
function fakeDocker() {
  const path = join(root, "docker");
  const body = `#!/bin/sh
state="${join(root, "state")}"
printf '%s\\n' "$*" >> "$state/calls"
case "$1" in ps|rm|volume) /bin/ps -o pgid= -p $$ >> "$state/groups" ;; esac
case "$1" in
  info) [ -f "$state/down" ] && exit 1; echo "\${FAKE_INFO:-12 100 aarch64}" ;;
  image)
    if [ -f "$state/hang-inspect" ]; then touch "$state/hanging"; exec sleep 60; fi
    if [ -f "$state/stubborn" ]; then
      trap '' TERM
      touch "$state/hanging"
      while :; do sleep 0.05; done
    fi
    case "$2" in
      ls) cat "$state/images" 2>/dev/null; exit 0 ;;
      rm) exit 0 ;;
    esac
    [ -f "$state/$(echo "$3" | cut -d: -f1)" ] ;;
  build)
    if [ -f "$state/hang" ]; then touch "$state/hanging"; exec sleep 60; fi
    [ ! -f "$state/build-fails" ] || exit 1
    touch "$state/keiko-ci-runner" ;;
  commit) touch "$state/keiko-ci-deps" ;;
  exec) case "$*" in *" bash "*) cat > "$state/install"; [ ! -f "$state/install-fails" ] ;; esac ;;
  run)
    case "$*" in
      *job-agent.mjs*)
        cat > "$state/spec"
        [ ! -f "$state/flood" ] || exec yes
        [ ! -f "$state/refused" ] || exit 125
        [ ! -f "$state/crash" ] || exit 137
        [ ! -f "$state/killed" ] || exit 137 ;;
    esac ;;
  cp) case "$2" in *result.json) [ -f "$state/crash" ] || [ -f "$state/refused" ] || cp "$state/result.json" "$3" ;; esac ;;
  ps)
    case "$*" in *State*) [ ! -f "$state/lost" ] || exit 1; cat "$state/refused"; exit 0 ;; esac
    if [ -f "$state/hang-ps" ]; then exec sleep 60; fi
    [ -f "$state/leftover" ] && echo abc
    exit 0 ;;
  volume) if [ -f "$state/in-use" ]; then rm "$state/in-use"; exit 1; fi ;;
esac
`;
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

const state = (name, content = "") => writeFileSync(join(root, "state", name), content);
const calls = () =>
  readFileSync(join(root, "state", "calls"), "utf8")
    .trimEnd()
    .split("\n");
const PREPARE = { origin: "/origin.git", manifests: "manifests", sha: "f".repeat(40) };

function linuxLane(overrides = {}) {
  return new LinuxLane({
    runId: "r1",
    directory: root,
    contexts: CONTEXTS,
    limits: LIMITS,
    docker: fakeDocker(),
    retryMs: 1,
    ...overrides,
  });
}

function logFile() {
  const log = createWriteStream(join(root, "job.log"));
  logs.push(log);
  return log;
}

describe.skipIf(process.platform === "win32")("the Linux lane", () => {
  it("reads the size of the Docker machine, or answers nothing when Docker is down", async () => {
    const docker = fakeDocker();
    expect(await LinuxLane.machine(docker)).toEqual({
      cpuCount: 12,
      memoryBytes: 100,
      arch: "arm64",
    });
    state("down");
    expect(await LinuxLane.machine(docker)).toBeUndefined();
  });

  // The sandbox jobs have sudo there: a folder of this machine or Docker's socket would be theirs.
  it.each([true, false])("gives a job no folder of this machine and no socket (%s)", (sandbox) => {
    const args = linuxLane().containerArguments("job", sandbox);
    const volumes = args.filter((_, index) => args[index - 1] === "--volume");
    expect(volumes).toHaveLength(3);
    for (const volume of volumes) expect(volume).toMatch(/^keiko-ci-[\w-]+:\//u);
    const other =
      /(^| )(-v|--volume=|--volumes-from|--mount|--privileged|--pid|--device|--network|--ipc|--cap-add)|docker\.sock/u;
    expect(args.join(" ")).not.toMatch(other);
  });

  it("installs the dependencies once and keeps them for the next run", async () => {
    const first = linuxLane();
    await first.prepare(PREPARE);
    expect(first.image).toMatch(/^keiko-ci-deps:/u);
    expect(readFileSync(join(root, "state", "install"), "utf8")).toContain(
      "npm ci --ignore-scripts",
    );
    const second = linuxLane();
    rmSync(join(root, "state", "calls"));
    await second.prepare(PREPARE);
    expect(second.image).toBe(first.image);
    expect(calls().filter((call) => /^(?:build|commit)/u.test(call))).toEqual([]);
  });

  it("uses other dependencies for other manifests", async () => {
    const [first, second] = [linuxLane(), linuxLane()];
    await first.prepare(PREPARE);
    await second.prepare({ ...PREPARE, manifests: "changed" });
    expect(second.image).not.toBe(first.image);
  });

  it("removes old images and keeps the newest", async () => {
    const images = ["e", "d", "c", "b", "a"].map((tag) => `keiko-ci-deps:${tag}`);
    state("images", images.join("\n"));
    await linuxLane().prepare(PREPARE);
    const removed = calls().filter((call) => call.startsWith("image rm"));
    expect([...new Set(removed)]).toEqual(["image rm keiko-ci-deps:b", "image rm keiko-ci-deps:a"]);
  });

  it("lets the jobs install themselves when the shared install fails", async () => {
    state("install-fails");
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    expect(lane.image).toMatch(/^keiko-ci-runner:/u);
    expect(calls().some((call) => call.startsWith("commit"))).toBe(false);
    state("result.json", JSON.stringify({ result: "success", outputs: {}, steps: [] }));
    await lane.execute(jobOf([], { prepared: true }), logFile());
    expect(JSON.parse(readFileSync(join(root, "state", "spec"), "utf8")).prepared).toBe(false);
  });

  it("runs a job in a limited container without a mount from this machine", async () => {
    const answer = { result: "success", outputs: { a: "1" }, steps: [] };
    state("result.json", JSON.stringify(answer));
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    expect(await lane.execute(jobOf([]), logFile())).toEqual(answer);
    const start = calls().find((call) => call.includes("job-agent.mjs") && call.startsWith("run"));
    expect(start).not.toContain("unconfined");
    expect(start).toContain("run -i --init --pull=never ");
    expect(start).toContain("--cpus=4 --cpuset-cpus=0-13 --memory=1024 --memory-swap=1024");
    const volumes = start.match(/--volume \S+/gu);
    expect(volumes).toHaveLength(3);
    for (const volume of volumes) expect(volume).toMatch(/^--volume keiko-ci-/u);
    expect(volumes[0]).toMatch(/:ro$/u);
    const name = / --name (\S+)/u.exec(start)[1];
    expect(calls().at(-1)).toBe(`rm -f ${name}`);
    const spec = JSON.parse(readFileSync(join(root, "state", "spec"), "utf8"));
    expect(spec.environment).toMatchObject({
      GITHUB_BASE_REF: "dev",
      GITHUB_JOB: "suite",
      RUNNER_ARCH: "ARM64",
      RUNNER_OS: "Linux",
      KEIKO_LOCAL_GATE_CONTAINER: "1",
    });
    expect(spec.paths.artifacts).toBe("/home/runner/artifacts/ci.yml");
  });

  it("hands the prepared install to a job that installs, with its manifests", async () => {
    state("result.json", JSON.stringify({ result: "success", outputs: {}, steps: [] }));
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    const copied = calls().filter((call) => call.startsWith("cp "));
    for (const file of ["job-agent.mjs", "actions.mjs", "expressions.mjs"]) {
      expect(copied.some((call) => call.includes(`/${file} `))).toBe(true);
    }
    expect(calls()).toContain("rm -f keiko-ci-prepare-r1");
    await lane.execute(jobOf([], { prepared: true }), logFile());
    const spec = JSON.parse(readFileSync(join(root, "state", "spec"), "utf8"));
    expect(spec).toMatchObject({ prepared: true, manifests: "manifests" });
  });

  it("keeps the installed folders and nothing else in the prepared image", async () => {
    await linuxLane().prepare(PREPARE);
    const [source, work, bin] = ["source", "work", "bin"].map((name) => join(root, name));
    mkdirSync(join(source, "packages", "a"), { recursive: true });
    writeFileSync(join(source, "packages", "a", "index.ts"), "");
    writeFileSync(join(source, "package.json"), "{}");
    const git = resolveHostExecutable("git");
    const run = (...args) =>
      execFileSync(git, args, { env: gitFixtureEnv(), cwd: source, encoding: "utf8" });
    run("init", "--quiet");
    run("add", ".");
    const identity = ["-c", "user.name=a", "-c", "user.email=a@b.invalid"];
    run(...identity, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "a");
    mkdirSync(bin);
    const npm = "#!/bin/sh\nmkdir -p node_modules/x packages/a/node_modules/y\n";
    writeFileSync(join(bin, "npm"), npm, { mode: 0o755 });
    mkdirSync(work);
    const script = readFileSync(join(root, "state", "install"), "utf8")
      .replace(/file:\S+/u, `file://${source}`)
      .replace(PREPARE.sha, run("rev-parse", "HEAD").trim());
    const env = { ...gitFixtureEnv(), PATH: `${bin}:${process.env.PATH}` };
    execFileSync("/bin/bash", ["-eo", "pipefail"], { cwd: work, env, input: script });
    expect(readdirSync(work).toSorted()).toEqual(["node_modules", "packages"]);
    expect(readdirSync(join(work, "packages", "a"))).toEqual(["node_modules"]);
  });

  it("lifts Docker's restrictions for a job that prepares the sandbox", async () => {
    state("result.json", JSON.stringify({ result: "success", outputs: {}, steps: [] }));
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    await lane.execute(jobOf([], { sandbox: true }), logFile());
    expect(calls().findLast((call) => call.startsWith("run -i"))).toContain(
      "--security-opt systempaths=unconfined",
    );
  });

  it("fails a job that ended without a result", async () => {
    state("crash");
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    expect(await lane.execute(jobOf([]), logFile())).toMatchObject({
      result: "failure",
      crashed: "ended with exit code 137",
    });
  });

  it("fails a job that was killed, whatever result it left behind", async () => {
    state("killed");
    state("result.json", JSON.stringify({ result: "success", outputs: {}, steps: [] }));
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    expect(await lane.execute(jobOf([]), logFile())).toMatchObject({
      result: "failure",
      crashed: "ended with exit code 137",
    });
  });

  it.each(["", "created"])("does not call a job failed that never started (%j)", async (now) => {
    state("refused", now);
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    await expect(lane.execute(jobOf([]), logFile())).rejects.toThrow(UnavailableHereError);
  });

  it.each(["running", "exited", "no answer"])(
    "calls a job failed that Docker lost after its start (%s)",
    async (now) => {
      state("refused", now);
      if (now === "no answer") state("lost");
      const lane = linuxLane();
      await lane.prepare(PREPARE);
      expect(await lane.execute(jobOf([]), logFile())).toMatchObject({
        result: "failure",
        crashed: "ended with exit code 125",
      });
    },
  );

  it("fails the preparation when a docker command fails", async () => {
    state("build-fails");
    await expect(linuxLane().prepare(PREPARE)).rejects.toThrow("docker build failed (exit 1)");
  });

  it("never removes the image it is about to use", async () => {
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    const images = ["e", "d", "c"].map((tag) => `keiko-ci-deps:${tag}`);
    state("images", [...images, lane.image].join("\n"));
    await lane.prepare(PREPARE);
    expect(calls()).not.toContain(`image rm ${lane.image}`);
  });

  it("gives up the clean-up when Docker does not answer, and says who finishes it", async () => {
    state("hang-ps");
    const ended = linuxLane({ limitMs: 50 }).dispose();
    await expect(ended).rejects.toThrow("The next run removes what keiko-ci-run=r1 left");
  });

  it("ends a docker command that ignores the request to end", async () => {
    state("stubborn");
    const lane = linuxLane({ limitMs: 200 });
    const refused = expect(lane.prepare(PREPARE)).rejects.toThrow("the run was stopped");
    await vi.waitUntil(() => existsSync(join(root, "state", "hanging")));
    // The clean-up itself answers at once; only the inspection has to be killed.
    await lane.dispose();
    await refused;
  });

  it("leaves no timer behind that keeps the finished run alive", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout");
    const before = timers().length;
    await linuxLane({ limitMs: 60_000 }).dispose();
    expect(timers().length).toBeLessThanOrEqual(before);
  });

  it("ends a job whose log can no longer be written, and says why", async () => {
    state("flood");
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    const full = new Writable({
      write: (_chunk, _encoding, done) => done(new Error("no space left")),
    });
    await expect(lane.execute(jobOf([]), full)).rejects.toThrow("no space left");
    await lane.dispose();
  });

  it.each(["stdout", "stderr"])("ends a job whose %s can no longer be read", async (name) => {
    state("flood");
    const lane = linuxLane();
    await lane.prepare(PREPARE);
    const log = new Writable({ write: (_chunk, _encoding, done) => done() });
    const running = lane.execute(jobOf([]), log);
    const [client] = [...lane.clients.keys()];
    client[name].destroy(new Error("read failed"));
    await expect(running).rejects.toThrow("read failed");
    // The other stream still flows. Nothing of it may reach the log once the caller ends it.
    await expect(finished(log.end())).resolves.toBeUndefined();
    expect(client[name === "stdout" ? "stderr" : "stdout"].listenerCount("data")).toBe(0);
    await lane.dispose();
  });

  it("reports a docker answer that can no longer be read", async () => {
    state("hang-inspect");
    const lane = linuxLane();
    const answer = lane.capture(["image", "inspect", "x"]);
    const [client] = [...lane.clients.keys()];
    client.stdout.destroy(new Error("read failed"));
    await expect(answer).rejects.toThrow("read failed");
    expect(client.killed).toBe(true);
    await lane.dispose();
  });

  it("fails the preparation when its log cannot be written", async () => {
    mkdirSync(join(root, "prepare.log"));
    await expect(linuxLane().prepare(PREPARE)).rejects.toThrow("EISDIR");
  });

  it("cleans up out of reach of a second Ctrl-C", async () => {
    await linuxLane().dispose();
    const own = execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(process.pid)]).toString();
    const groups = readFileSync(join(root, "state", "groups"), "utf8")
      .trim()
      .split(/\s+/u);
    expect(groups).not.toContain(own.trim());
  });

  it("ends a docker command that is still running, such as the first install", async () => {
    state("hang");
    const lane = linuxLane();
    const refused = expect(lane.prepare(PREPARE)).rejects.toThrow("the run was stopped");
    await vi.waitUntil(() => existsSync(join(root, "state", "hanging")));
    await lane.dispose();
    await refused;
  });

  it("starts nothing more once it was stopped, whatever the ended command answered", async () => {
    state("hang-inspect");
    const lane = linuxLane();
    const refused = expect(lane.prepare(PREPARE)).rejects.toThrow("the run was stopped");
    await vi.waitUntil(() => existsSync(join(root, "state", "hanging")));
    await lane.dispose();
    await refused;
    await expect(lane.execute(jobOf([]))).rejects.toThrow("the run was stopped");
    expect(calls().filter((call) => /^(?:build|run)/u.test(call))).toEqual([]);
  });

  it("tries again while Docker still finishes a start", async () => {
    state("in-use");
    await linuxLane().dispose();
    expect(calls().filter((call) => call.startsWith("ps"))).toHaveLength(2);
  });

  it("copies what the jobs uploaded out of the volume, without starting a container", async () => {
    const lane = linuxLane();
    lane.image = "keiko-ci-deps:x";
    await lane.copyArtifacts(join(root, "kept"));
    expect(existsSync(join(root, "kept"))).toBe(true);
    expect(calls()).toEqual([
      "create --name keiko-ci-copy-r1 --label keiko-ci-run=r1 --pull=never " +
        "--volume keiko-ci-artifacts-r1:/home/runner/artifacts:ro keiko-ci-deps:x true",
      `cp keiko-ci-copy-r1:/home/runner/artifacts/. ${join(root, "kept")}`,
      "rm -f keiko-ci-copy-r1",
    ]);
  });

  it("removes only its own containers and volumes", async () => {
    state("leftover");
    await linuxLane().dispose();
    expect(calls()).toEqual([
      "ps -aq --filter label=keiko-ci-run=r1",
      "rm -f abc",
      "volume rm -f keiko-ci-artifacts-r1 keiko-ci-shared-r1",
    ]);
  });
});

describe.skipIf(process.platform === "win32")("the macOS lane", () => {
  /** A Node.js release as the archive lays it out: links to npm stay relative. */
  function release() {
    const folder = join(root, "release");
    const bin = join(root, "release", "bin");
    mkdirSync(join(folder, "lib"), { recursive: true });
    mkdirSync(bin);
    const start = `#!/bin/sh\nexec "${process.execPath}" "$@"\n`;
    writeFileSync(join(bin, "node"), start, { mode: 0o755 });
    for (const name of ["npm", "npx"]) {
      writeFileSync(join(folder, "lib", `${name}.js`), "#!/usr/bin/env node\n", { mode: 0o755 });
      symlinkSync(join("..", "lib", `${name}.js`), join(bin, name));
    }
    return folder;
  }

  const macLane = (overrides = {}) =>
    new MacLane({
      directory: root,
      origin: join(root, "origin.git"),
      contexts: CONTEXTS,
      cache: join(root, "cache"),
      release,
      ...overrides,
    });

  it("gives a job its own home and nothing of the developer's environment", async () => {
    vi.stubEnv("KEIKO_TEST_DEVELOPER_VALUE", "private");
    const run = [
      `test "$HOME" != "${process.env.HOME ?? ""}"`,
      'test -z "$KEIKO_TEST_DEVELOPER_VALUE"',
      'test "$RUNNER_OS" = macOS',
      'test "${#TMPDIR}" -lt 80',
      'test -d "$TMPDIR"',
      'test "$KEIKO_OS_KEYCHAIN" = off',
      'test "$KEIKO_LOCAL_GATE_CONTAINER" = 1',
      `test "$PLAYWRIGHT_BROWSERS_PATH" = "${join(root, "cache", "ms-playwright")}"`,
      `test "$npm_config_cache" = "${join(root, "cache", "npm")}"`,
    ].join("\n");
    expect(await macLane().execute(jobOf([{ run }]), logFile())).toMatchObject({
      result: "success",
    });
    expect(readdirSync(join(root, "macos"))).toEqual(["artifacts"]);
  });

  it("gives a job its own copy of the release, because jobs write into that folder", async () => {
    const own = join(root, "macos");
    const run = ["node", "npm", "npx"]
      .map(
        (name) =>
          `[[ "$(node -p 'fs.realpathSync(process.argv[1])' "$(command -v ${name})")" == "${own}"/* ]]`,
      )
      .join("\n");
    expect(await macLane().execute(jobOf([{ run, shell: "bash" }]), logFile())).toMatchObject({
      result: "success",
    });
  });

  it.skipIf(process.getuid?.() === 0)("keeps a job's answer when a folder cannot go", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const locked = join(root, "locked");
    const run = `mkdir -p "$HOME/a/b" && chmod 500 "$HOME/a" && echo "$HOME/a" > "${locked}"`;
    const result = await macLane().execute(jobOf([{ run }]), logFile());
    chmodSync(readFileSync(locked, "utf8").trim(), 0o700);
    expect(result.result).toBe("success");
    expect(warn.mock.calls.flat()).toEqual([expect.stringContaining("Could not remove")]);
  });

  it("passes on why there is no release, and leaves nothing behind", async () => {
    vi.stubEnv("TMPDIR", root);
    const broken = () => Promise.reject(new Error("no such release"));
    const lane = macLane({ release: broken });
    const pending = lane.execute(jobOf([{ run: "true" }]), logFile());
    await expect(pending).rejects.toThrow(UnavailableHereError);
    await expect(pending).rejects.toThrow("release is missing: no such release");
    expect(readdirSync(join(root, "macos"))).toEqual(["artifacts"]);
    expect(readdirSync(root).filter((name) => name.startsWith("kci-"))).toEqual([]);
  });

  it("does not start a job whose Node.js arrives after the run was stopped", async () => {
    const started = join(root, "started");
    const arrival = Promise.withResolvers();
    const lane = macLane({ release: () => arrival.promise });
    const pending = lane.execute(jobOf([{ run: `touch "${started}"` }]), logFile());
    const refused = expect(pending).rejects.toThrow("the run was stopped");
    const ended = lane.dispose();
    arrival.resolve(release());
    await Promise.all([refused, ended]);
    expect(existsSync(started)).toBe(false);
  });

  it("carries the failure of a step", async () => {
    const result = await macLane().execute(jobOf([{ run: "exit 3" }]), logFile());
    expect(result.steps).toMatchObject([{ outcome: "failure" }]);
  });

  /** A step that leaves a program running in its own session, which holds the job's output. */
  function leavesProgram(left) {
    const script = `require("node:fs").writeFileSync("${left}", String(process.pid)); setTimeout(() => {}, 60000)`;
    writeFileSync(join(root, "left.cjs"), script);
    const start = `require("node:child_process").spawn(process.execPath, ["${join(root, "left.cjs")}"], { detached: true, stdio: "inherit" }).unref()`;
    writeFileSync(join(root, "start.cjs"), start);
    return `"${process.execPath}" "${join(root, "start.cjs")}"; while [ ! -s "${left}" ]; do sleep 0.05; done`;
  }

  it("does not wait for a program a step left running in its own session", async () => {
    const left = join(root, "left");
    const result = await macLane().execute(jobOf([{ run: leavesProgram(left) }]), logFile());
    process.kill(Number(readFileSync(left, "utf8")));
    expect(result.result).toBe("success");
  });

  it("has removed the job's folder when it says it is stopped", async () => {
    const [left, started] = [join(root, "left"), join(root, "started")];
    const run = `${leavesProgram(left)}; touch "${started}"; sleep 60`;
    const lane = macLane();
    const pending = lane.execute(jobOf([{ run }]), logFile());
    await vi.waitUntil(() => existsSync(started), { timeout: 5000 });
    await lane.dispose();
    process.kill(Number(readFileSync(left, "utf8")));
    expect(readdirSync(join(root, "macos"))).toEqual(["artifacts"]);
    await pending;
    await expect(lane.execute(jobOf([]), logFile())).rejects.toThrow("the run was stopped");
  });

  it.each(["dispose", "Ctrl-C"])("ends the processes of a running job on %s", async (how) => {
    const lane = macLane();
    const started = join(root, "started");
    const run = `echo $$ > "${started}.new"; mv "${started}.new" "${started}"; while :; do sleep 0.05; done`;
    const pending = lane.execute(jobOf([{ run }]), logFile());
    await vi.waitUntil(() => existsSync(started), { timeout: 5000 });
    const step = Number(readFileSync(started, "utf8"));
    if (how === "Ctrl-C") for (const agent of lane.agents) agent.kill("SIGINT");
    else await lane.dispose();
    expect(await pending).toMatchObject({ result: "failure" });
    await vi.waitFor(() => expect(() => process.kill(step, 0)).toThrow("ESRCH"), { timeout: 5000 });
  });
});

describe.skipIf(process.platform === "win32")("the Node.js release", () => {
  const url = "https://nodejs.org/dist/v1.2.3/node-v1.2.3-darwin-arm64.tar.gz";

  /** An archive like the published one, and a download that hands it out. */
  function published() {
    const source = join(root, "published");
    const name = "node-v1.2.3-darwin-arm64";
    mkdirSync(join(source, name, "bin"), { recursive: true });
    writeFileSync(join(source, name, "bin", "node"), "program");
    const archive = join(root, "archive.tar.gz");
    execFileSync(resolveHostExecutable("tar"), ["-czf", archive, "-C", source, name]);
    const fetchFile = vi.fn((_url, target) => copyFileSync(archive, target));
    return { fetchFile, sha256: createHash("sha256").update(readFileSync(archive)).digest("hex") };
  }

  it("is downloaded once and kept", async () => {
    const { fetchFile, sha256 } = published();
    const cache = join(root, "cache");
    const folder = await nodeRelease(cache, { url, sha256 }, fetchFile);
    expect(readFileSync(join(folder, "bin", "node"), "utf8")).toBe("program");
    expect(await nodeRelease(cache, { url, sha256 }, fetchFile)).toBe(folder);
    expect(fetchFile.mock.calls.map(([asked]) => asked)).toEqual([url]);
    expect(readdirSync(cache)).toEqual(["node-v1.2.3-darwin-arm64"]);
  });

  it("is refused with another digest, and nothing of it stays", async () => {
    const { fetchFile } = published();
    const cache = join(root, "cache");
    const refused = nodeRelease(cache, { url, sha256: "0".repeat(64) }, fetchFile);
    await expect(refused).rejects.toThrow("does not have the digest");
    expect(readdirSync(cache)).toEqual([]);
  });

  it("is the version both local images carry", () => {
    const [, version] = /node-v([\d.]+)-/u.exec(approvedRelease().url);
    const gates = join(import.meta.dirname, "..", "..", "docker", "gates");
    for (const file of ["Dockerfile", "ci-runner.Dockerfile"]) {
      const recipe = readFileSync(join(gates, file), "utf8");
      expect(/^ARG NODE_VERSION=(.+)$/mu.exec(recipe)?.[1]).toBe(version);
    }
  });

  it("starts the Linux image from a base pinned by digest", () => {
    const file = join(import.meta.dirname, "..", "..", "docker", "gates", "ci-runner.Dockerfile");
    expect(readFileSync(file, "utf8")).toMatch(/^FROM ubuntu@sha256:[0-9a-f]{64}$/mu);
  });

  it("is the one this repository approves for Apple silicon", () => {
    expect(approvedRelease().url).toMatch(/\/node-v26\.\d+\.\d+-darwin-arm64\.tar\.gz$/u);
    expect(approvedRelease().sha256).toMatch(/^[0-9a-f]{64}$/u);
  });
});

describe("the answer of a job's container", () => {
  it.each([
    ["nothing", null],
    ["no result", { steps: [] }],
    ["a result that is no text", { result: true, steps: [] }],
    ["no list of steps", { result: "success" }],
  ])("fails a job that answered with %s", (_, answer) => {
    const folder = mkdtempSync(join(tmpdir(), "ci-local-result-"));
    try {
      const path = join(folder, "result.json");
      writeFileSync(path, JSON.stringify(answer));
      expect(readResult(path, 0)).toMatchObject({ result: "failure", steps: [] });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("is read only from a regular file, and only its answers", () => {
    const folder = mkdtempSync(join(tmpdir(), "ci-local-result-"));
    try {
      const real = join(folder, "real.json");
      // Every answer `readResult` takes over; the job that reads an open output depends on one.
      const answers = {
        result: "success",
        outputs: { built: "yes" },
        openOutputs: ["digest"],
        steps: [],
        memory: 1024,
        cpuSeconds: 3,
        crashed: "ran out of memory",
      };
      writeFileSync(real, JSON.stringify({ ...answers, key: "ci.yml/x", log: "/etc" }));
      expect(readResult(real, 0)).toEqual(answers);
      symlinkSync(real, join(folder, "link.json"));
      expect(readResult(join(folder, "link.json"), 0)).toMatchObject({ result: "failure" });
      expect(readResult(folder, 0)).toMatchObject({ result: "failure" });
      expect(readResult(real, 1)).toMatchObject({ result: "failure" });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
