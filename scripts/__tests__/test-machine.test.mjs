import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, afterEach, vi } from "vitest";

import {
  FILTERED_GIT,
  machineProblems,
  NO_LINUX_TOOLS,
  NO_SANDBOX,
  OLD_GIT,
} from "../lib/test-machine.mjs";

/**
 * A machine with the named programs. `down` are runtimes that do not answer; `git status` does or does
 * not run the repository's filter.
 */
const HEALTHY = {
  programs: ["docker"],
  down: [],
  filters: true,
  git: 0,
  on: "linux",
  docker: "unix:///var/run/docker.sock",
  contexts: true,
  version: "2.51.0",
  env: {},
};

/** What the stand-in `docker` or `podman` answers. */
function runtimeAnswer({ programs, down, docker, contexts }, command, args) {
  const found = programs.includes(command) && !(args.at(-1) === "info" && down.includes(command));
  if (args[0] !== "context") return { status: found ? 0 : 1, stdout: "" };
  return contexts ? { status: found ? 0 : 1, stdout: `${docker}\n` } : { status: 1, stdout: "" };
}

function machine(given = {}) {
  const made = { ...HEALTHY, ...given };
  const calls = [];
  const run = (command, args) => {
    const [first] = args;
    calls.push([command, ...(first === "-C" ? args.slice(2) : args)]);
    if (command !== "git") return runtimeAnswer(made, command, args);
    if (args[0] === "--version")
      return { status: made.git, stdout: `git version ${made.version}\n` };
    if (args.includes("status") && made.filters) writeFileSync(join(args[1], "filter-ran"), "");
    return { status: made.git };
  };
  return { calls, run, platform: made.on, env: made.env };
}

const ALL = { git: true, sandbox: true };
const SANDBOX = { git: false, sandbox: true };

describe("what the machine must offer before the tests can judge", () => {
  it("finds nothing where Docker answers and Git runs a repository's filter", () => {
    expect(machineProblems(ALL, machine())).toEqual([]);
  });

  it.each([
    ["bubblewrap on Linux, without a container runtime", { programs: ["bwrap"] }],
    ["Podman where Docker is not installed", { programs: ["podman"] }],
    // Keiko passes over an engine that does not answer and takes the next one.
    ["Podman beside a stopped Docker", { programs: ["docker", "podman"], down: ["docker"] }],
    [
      "Podman beside a Docker on another machine",
      { programs: ["docker", "podman"], docker: "tcp://build.example:2376" },
    ],
    ["Docker on macOS", { on: "darwin" }],
    ["Podman under the name docker, which has no contexts", { contexts: false }],
    // Keiko takes the named context before DOCKER_HOST, and `default` is the local socket.
    [
      "the default context beside a remote host",
      { env: { DOCKER_CONTEXT: "default", DOCKER_HOST: "tcp://a:1" }, docker: "tcp://a:1" },
    ],
    ["a local DOCKER_HOST", { env: { DOCKER_HOST: "unix:///run/user/1000/docker.sock" } }],
  ])("accepts %s", (_name, given) => {
    expect(machineProblems(SANDBOX, machine(given))).toEqual([]);
  });

  it.each([
    ["no runtime at all", { programs: [] }],
    ["a stopped Docker", { down: ["docker"] }],
    ["a stopped Podman", { programs: ["podman"], down: ["podman"] }],
    ["neither engine answering", { programs: ["docker", "podman"], down: ["docker", "podman"] }],
    ["only bubblewrap on macOS", { programs: ["bwrap"], on: "darwin" }],
    ["a Docker that points at another machine", { docker: "tcp://build.example:2376" }],
    ["a remote DOCKER_HOST", { env: { DOCKER_HOST: "tcp://build.example:2376" } }],
    [
      "a remote named context beside a local host",
      { env: { DOCKER_CONTEXT: "far", DOCKER_HOST: "unix:///a.sock" }, docker: "ssh://a" },
    ],
    ["a named context that does not exist", { env: { DOCKER_CONTEXT: "gone" }, contexts: false }],
  ])("names a machine with %s", (_name, given) => {
    expect(machineProblems(SANDBOX, machine(given))).toEqual([NO_SANDBOX]);
  });

  it("asks the engine Keiko takes, not the one the Docker CLI would", () => {
    const env = { DOCKER_CONTEXT: "default", DOCKER_HOST: "tcp://a:1" };
    const asked = machine({ env });
    machineProblems(SANDBOX, asked);
    const socket = "unix:///var/run/docker.sock";
    expect(asked.calls.at(-1)).toEqual(["docker", "--host", socket, "info"]);
  });

  it("asks Git to hash a changed file with the repository's filter configured", () => {
    const asked = machine();
    machineProblems({ git: true, sandbox: false }, asked);
    expect(asked.calls).toEqual([
      ["git", "--version"],
      ["git", "init", "--quiet"],
      ["git", "add", "."],
      ["git", "config", "filter.probe.clean", "touch filter-ran; cat"],
      ["git", "status", "--porcelain"],
    ]);
  });

  it.each([
    ["holds back the filter", { filters: false }],
    ["does not run at all", { git: 1 }],
  ])("names a git that %s", (_name, given) => {
    expect(machineProblems(ALL, machine(given))).toEqual([FILTERED_GIT]);
  });

  it.each([
    ["2.43.0", [OLD_GIT]],
    ["2.44.0", [OLD_GIT]],
    ["2.45.0", []],
    ["3.0.1", []],
  ])("asks for Git 2.45 or newer (%s)", (version, problems) => {
    expect(machineProblems({ git: true }, machine({ version }))).toEqual(problems);
  });

  const LINUX = { linuxTools: true };
  it.each([
    ["both tools", ["bwrap", "ip"], "linux", []],
    ["no iproute2", ["bwrap"], "linux", [NO_LINUX_TOOLS]],
    ["no bubblewrap", ["ip"], "linux", [NO_LINUX_TOOLS]],
    ["neither, on macOS", [], "darwin", []],
  ])("asks Linux for the sandbox tools (%s)", (_name, programs, on, problems) => {
    expect(machineProblems(LINUX, machine({ programs, on }))).toEqual(problems);
  });

  it("has bubblewrap make the namespaces, which an installed one may be refused", () => {
    const asked = machine({ programs: ["bwrap", "ip"] });
    machineProblems(LINUX, asked);
    expect(asked.calls[0]).toEqual(expect.arrayContaining(["--unshare-user", "--unshare-net"]));
  });

  it("asks only for what is going to run", () => {
    const nothing = machine({ programs: [], filters: false });
    expect(machineProblems({ git: false, sandbox: false }, nothing)).toEqual([]);
    expect(nothing.calls).toEqual([]);
  });

  it("asks nothing on Windows", () => {
    const windows = machine({ programs: [], filters: false, on: "win32" });
    expect(machineProblems(ALL, windows)).toEqual([]);
    expect(windows.calls).toEqual([]);
  });

  // The real commands: what the stand-in above cannot show. Git runs a configured filter here as it
  // does for the tests this check guards, and a hook's variables must not move the probe elsewhere.
  describe.runIf(process.platform !== "win32")("with the real git", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("finds that it runs a repository's filter", () => {
      expect(machineProblems({ git: true, sandbox: false })).toEqual([]);
    });

    // Left set, `git add` in the probe would write the index of the commit that is being made.
    it("leaves the index a hook names untouched", () => {
      const other = mkdtempSync(join(tmpdir(), "keiko-probe-index-"));
      const index = join(other, "index");
      vi.stubEnv("GIT_INDEX_FILE", index);
      try {
        expect(machineProblems({ git: true, sandbox: false })).toEqual([]);
        expect(existsSync(index)).toBe(false);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    it("leaves the repository a hook names untouched", () => {
      const other = mkdtempSync(join(tmpdir(), "keiko-probe-other-"));
      spawnSync("git", ["-C", other, "init", "--quiet"], { env: { PATH: process.env.PATH } });
      const config = readFileSync(join(other, ".git", "config"), "utf8");
      vi.stubEnv("GIT_DIR", join(other, ".git"));
      try {
        expect(machineProblems({ git: true, sandbox: false })).toEqual([]);
        expect(readFileSync(join(other, ".git", "config"), "utf8")).toBe(config);
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });
  });
});
