import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LinuxLane, MacLane, privateNode } from "../lib/ci-local/lanes.mjs";

const CONTEXTS = {
  github: {
    sha: "c".repeat(40),
    base_ref: "dev",
    event: { number: 7, pull_request: { number: 7, base: { sha: "a" } } },
  },
  inputs: {},
  vars: {},
};
const LIMITS = { cpus: 4, memory: 1024, parallel: 2, arch: "arm64" };

let root;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ci-local-lanes-")));
  mkdirSync(join(root, "state"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function jobOf(steps, overrides = {}) {
  return {
    id: "suite",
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
case "$1" in
  info) [ -f "$state/down" ] && exit 1; echo "\${FAKE_INFO:-12 100 aarch64}" ;;
  image)
    if [ -f "$state/hang-inspect" ]; then touch "$state/hanging"; exec sleep 60; fi
    case "$2" in
      ls) cat "$state/images" 2>/dev/null; exit 0 ;;
      rm) exit 0 ;;
    esac
    [ -f "$state/$(echo "$3" | cut -d: -f1)" ] ;;
  build)
    if [ -f "$state/hang" ]; then touch "$state/hanging"; exec sleep 60; fi
    touch "$state/keiko-ci-runner" ;;
  commit) touch "$state/keiko-ci-deps" ;;
  exec) case "$*" in *" bash "*) cat > "$state/install"; [ ! -f "$state/install-fails" ] ;; esac ;;
  run) case "$*" in *job-agent.mjs*) cat > "$state/spec"; [ ! -f "$state/crash" ] || exit 137 ;; esac ;;
  cp) case "$2" in *result.json) [ -f "$state/crash" ] || cp "$state/result.json" "$3" ;; esac ;;
  ps) [ -f "$state/leftover" ] && echo abc; exit 0 ;;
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

function linuxLane() {
  return new LinuxLane({
    runId: "r1",
    directory: root,
    contexts: CONTEXTS,
    limits: LIMITS,
    docker: fakeDocker(),
    retryMs: 1,
  });
}

function logFile() {
  return createWriteStream(join(root, "job.log"));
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
    expect(start).toContain("--cpus=4 --memory=1024 --memory-swap=1024");
    const volumes = start.match(/--volume \S+/gu);
    expect(volumes).toHaveLength(3);
    for (const volume of volumes) expect(volume).toMatch(/^--volume keiko-ci-/u);
    const spec = JSON.parse(readFileSync(join(root, "state", "spec"), "utf8"));
    expect(spec.environment).toMatchObject({
      GITHUB_BASE_REF: "dev",
      GITHUB_JOB: "suite",
      RUNNER_ARCH: "ARM64",
      RUNNER_OS: "Linux",
    });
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
  const macLane = () =>
    new MacLane({
      directory: root,
      origin: join(root, "origin.git"),
      contexts: CONTEXTS,
      cache: join(root, "cache"),
    });

  it("gives a job its own home and nothing of the developer's environment", async () => {
    process.env.KEIKO_TEST_DEVELOPER_VALUE = "private";
    try {
      const run = `test "$HOME" != "${process.env.HOME ?? ""}" && test -z "$KEIKO_TEST_DEVELOPER_VALUE" && test "$RUNNER_OS" = macOS && test "\${#TMPDIR}" -lt 80 && test -d "$TMPDIR"`;
      expect(await macLane().execute(jobOf([{ run }]), logFile())).toMatchObject({
        result: "success",
      });
    } finally {
      delete process.env.KEIKO_TEST_DEVELOPER_VALUE;
    }
    expect(readdirSync(join(root, "macos"))).toEqual(["artifacts"]);
  });

  it("gives a job its own Node.js, npm and npx, because jobs write into that folder", async () => {
    const own = join(root, "macos");
    const run = [
      ...["node", "npm", "npx"].map(
        (name) =>
          `[[ "$(node -p 'fs.realpathSync(process.argv[1])' "$(command -v ${name})")" == "${own}"/* ]]`,
      ),
      "npm --version && npx --version",
    ].join("\n");
    expect(await macLane().execute(jobOf([{ run, shell: "bash" }]), logFile())).toMatchObject({
      result: "success",
    });
  });

  it("copies Homebrew's library but not npm's built-in settings", () => {
    const install = join(root, "Cellar");
    const npm = join(install, "lib", "node_modules", "npm");
    mkdirSync(join(install, "bin"), { recursive: true });
    mkdirSync(join(npm, "bin"), { recursive: true });
    writeFileSync(join(install, "bin", "node"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(install, "lib", "libnode.147.dylib"), "library");
    symlinkSync("libnode.147.dylib", join(install, "lib", "libnode.dylib"));
    writeFileSync(join(npm, "npmrc"), "prefix = /opt/homebrew");
    writeFileSync(join(npm, "bin", "npm-cli.js"), "");
    symlinkSync(join(npm, "bin", "npm-cli.js"), join(install, "bin", "npm"));
    privateNode(join(root, "copy"), join(install, "bin", "node"));
    const libraries = join(root, "copy", "lib");
    const names = ["libnode.147.dylib", "libnode.dylib", "node_modules"];
    expect(readdirSync(libraries)).toEqual(names);
    expect(readlinkSync(join(libraries, "libnode.dylib"))).toBe("libnode.147.dylib");
    expect(readdirSync(join(root, "copy", "lib", "node_modules", "npm"))).toEqual(["bin"]);
  });

  it.skipIf(process.getuid?.() === 0)("keeps a job's answer when a folder cannot go", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const locked = join(root, "locked");
    const run = `mkdir -p "$HOME/a/b" && chmod 500 "$HOME/a" && echo "$HOME/a" > "${locked}"`;
    const result = await macLane().execute(jobOf([{ run }]), logFile());
    chmodSync(readFileSync(locked, "utf8").trim(), 0o700);
    expect(result.result).toBe("success");
    expect(warn.mock.calls.flat()).toEqual([expect.stringContaining("Could not remove")]);
    vi.restoreAllMocks();
  });

  it("says that Node.js cannot be copied, and leaves nothing behind", async () => {
    const real = process.execPath;
    process.execPath = join(root, "gone", "node");
    try {
      const log = logFile();
      const pending = macLane().execute(jobOf([{ run: "true" }]), log);
      await expect(pending).rejects.toThrow("cannot be copied for a job");
      await finished(log.end());
    } finally {
      process.execPath = real;
    }
    expect(readdirSync(join(root, "macos"))).toEqual(["artifacts"]);
  });

  it("carries the failure of a step", async () => {
    const result = await macLane().execute(jobOf([{ run: "exit 3" }]), logFile());
    expect(result.steps).toMatchObject([{ outcome: "failure" }]);
  });

  it("does not wait for a program a step left running in its own session", async () => {
    const left = join(root, "left");
    const script = `require("node:fs").writeFileSync("${left}", String(process.pid)); setTimeout(() => {}, 60000)`;
    writeFileSync(join(root, "left.cjs"), script);
    const start = `require("node:child_process").spawn(process.execPath, ["${join(root, "left.cjs")}"], { detached: true, stdio: "inherit" }).unref()`;
    writeFileSync(join(root, "start.cjs"), start);
    const run = `"${process.execPath}" "${join(root, "start.cjs")}"; while [ ! -s "${left}" ]; do sleep 0.05; done`;
    const result = await macLane().execute(jobOf([{ run }]), logFile());
    process.kill(Number(readFileSync(left, "utf8")));
    expect(result.result).toBe("success");
  });

  it.each(["dispose", "Ctrl-C"])("ends the processes of a running job on %s", async (how) => {
    const lane = macLane();
    const started = join(root, "started");
    const run = `touch "${started}"; while :; do sleep 0.05; done`;
    const pending = lane.execute(jobOf([{ run }]), logFile());
    await vi.waitUntil(() => existsSync(started));
    if (how === "Ctrl-C") for (const agent of lane.agents.keys()) agent.kill("SIGINT");
    else await lane.dispose();
    // The step inherits the agent's output, and the lane answers only once every holder closed it.
    expect(await pending).toMatchObject({ result: "failure" });
  });
});
