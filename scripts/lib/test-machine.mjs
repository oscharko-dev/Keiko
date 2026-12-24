// What the machine must offer before the tests of `npm run check:before-push` can judge anything.
// Each problem is one line, told before the minutes of checks instead of as red tests after them.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const NO_SANDBOX =
  "No local container runtime answers: the evaluation and the tests of verification run their " +
  "commands in a sandbox. Start Docker (with a local context) or Podman, then run this again.";
export const FILTERED_GIT =
  "git on this PATH does not run a repository's own filter on `git status`, so the tests that " +
  "prove Keiko switches such filters off cannot judge here. Put plain git first on PATH, then run " +
  "this again.";

export const OLD_GIT =
  "git on this PATH is older than 2.45, which Keiko's own guard for partial clones needs, so its " +
  "tests cannot pass here. Update git, then run this again.";
export const NO_LINUX_TOOLS =
  "The sandbox tests of Linux cannot run here: they need iproute2 and a bubblewrap that may make " +
  "its own namespaces. Set the machine up as .github/actions/setup-sandbox-isolation does.";

// Set in a hook, these would point the probe's commands at this checkout.
const REPOSITORY_VARIABLES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
]);

function execute(command, args) {
  const own = Object.entries(process.env).filter(([name]) => !REPOSITORY_VARIABLES.has(name));
  const env = Object.fromEntries(own);
  const stdio = ["ignore", "pipe", "ignore"];
  return spawnSync(command, args, { env, stdio, encoding: "utf8", timeout: 60_000 });
}

/** Whether plain `git status` runs a filter the repository itself configures, as Git does. */
function statusRunsFilters(run) {
  const folder = mkdtempSync(join(tmpdir(), "keiko-git-probe-"));
  const git = (...args) => run("git", ["-C", folder, ...args]).status === 0;
  try {
    const file = join(folder, "a.txt");
    writeFileSync(join(folder, ".gitattributes"), "*.txt filter=probe\n");
    writeFileSync(file, "before\n");
    if (!git("init", "--quiet") || !git("add", ".")) return false;
    // Same size, later time: only then does Git have to hash the file, which runs the filter.
    writeFileSync(file, "behind\n");
    utimesSync(file, new Date(), new Date(Date.now() + 60_000));
    if (!git("config", "filter.probe.clean", "touch filter-ran; cat")) return false;
    git("status", "--porcelain");
    return existsSync(join(folder, "filter-ran"));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * The engine Keiko would ask, in its order and not the Docker CLI's: DOCKER_CONTEXT before
 * DOCKER_HOST, and the context named `default` is the local socket. Undefined where `docker` has no
 * contexts, as with Podman under that name.
 */
function dockerEndpoint(run, { DOCKER_CONTEXT: named, DOCKER_HOST: host }) {
  if (named === "default") return "unix:///var/run/docker.sock";
  if (!named && host) return host;
  const context = named ? [named] : [];
  const format = "{{.Endpoints.docker.Host}}";
  const found = run("docker", ["context", "inspect", ...context, "--format", format]);
  if (found.status === 0) return found.stdout.trim();
  return named ? "" : undefined;
}

/** Keiko takes a Docker engine on this machine only, so that one is asked whether it answers. */
function localDockerAnswers(run, env) {
  const endpoint = dockerEndpoint(run, env);
  if (endpoint === undefined) return run("docker", ["info"]).status === 0;
  return endpoint.startsWith("unix://") && run("docker", ["--host", endpoint, "info"]).status === 0;
}

/**
 * Whether a command finds a sandbox here, chosen in the order Keiko chooses one: bubblewrap on Linux,
 * else Docker when it answers, else Podman. An installed engine that does not answer, or a Docker on
 * another machine, counts as not installed (keiko-tools container-engines). Keiko can also use
 * Seatbelt on macOS; it does not count here.
 */
function sandboxAnswers(run, platform, env) {
  const answers = (command, argument) => run(command, [argument]).status === 0;
  if (platform === "linux" && answers("bwrap", "--version")) return true;
  const docker = answers("docker", "--version") && localDockerAnswers(run, env);
  return docker || answers("podman", "info");
}

function gitIsRecent(run) {
  const found = /git version (\d+)\.(\d+)/u.exec(run("git", ["--version"]).stdout ?? "");
  return found !== null && (Number(found[1]) > 2 || Number(found[2]) >= 45);
}

/** Ubuntu's AppArmor can refuse the namespaces although bubblewrap is installed, so one is made. */
function hasLinuxTools(run) {
  const namespaces = ["--ro-bind", "/", "/", "--unshare-user", "--unshare-net", "true"];
  return run("bwrap", namespaces).status === 0 && run("ip", ["-V"]).status === 0;
}

/**
 * The problems of this machine for what is going to run: `git` for the package tests, `linuxTools`
 * for the sandbox package's, `sandbox` for anything that runs a command in one. Nothing is asked on Windows: the package tests do not run there,
 * and the evaluation runs as it did before.
 */
export function machineProblems(needs, given = {}) {
  const { run = execute, platform = process.platform, env = process.env } = given;
  if (platform === "win32") return [];
  const linuxTools = needs.linuxTools && platform === "linux";
  const checks = [
    [needs.sandbox, () => sandboxAnswers(run, platform, env), NO_SANDBOX],
    [needs.git, () => gitIsRecent(run), OLD_GIT],
    [needs.git, () => statusRunsFilters(run), FILTERED_GIT],
    [linuxTools, () => hasLinuxTools(run), NO_LINUX_TOOLS],
  ];
  return checks.filter(([needed, met]) => needed && !met()).map(([, , problem]) => problem);
}
