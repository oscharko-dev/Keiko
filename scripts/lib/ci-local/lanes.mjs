// The two places a job of the local CI run can execute (docs/qa/local-ci.md): a Linux container
// shaped like GitHub's runner, or this Mac itself. Both run the same job agent.
//
// No worktree is bind-mounted. The repository and the agent live in a volume, the installed
// dependencies in an image layer, so a container start copies nothing and holds no host file open.

import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  constants,
  copyFileSync,
  cpSync,
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  lstatSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { resolveHostExecutable } from "../host-executable.mjs";
import { UnavailableHereError } from "./expressions.mjs";
import { inOrder } from "./in-order.mjs";
import { nodeRelease } from "./node-release.mjs";
import { INSTALL_COMMAND } from "./plan.mjs";

const LIBRARY = dirname(fileURLToPath(import.meta.url));
const GATES = resolve(LIBRARY, "..", "..", "..", "docker", "gates");
const RUNNER_FILE = join(GATES, "ci-runner.Dockerfile");
const AGENT_FILES = [
  "job-agent.mjs",
  "actions.mjs",
  "expressions.mjs",
  "in-order.mjs",
  "usage.mjs",
];
const HOME = "/home/runner";
const SHARED = `${HOME}/shared`;
const ORIGIN = `${SHARED}/origin.git`;
const LINUX_PATHS = Object.freeze({
  workspace: `${HOME}/work/Keiko/Keiko`,
  temp: `${HOME}/work/_temp`,
  artifacts: `${HOME}/artifacts`,
  cache: `${HOME}/cache`,
  origin: `file://${ORIGIN}`,
  result: `${HOME}/work/_temp/result.json`,
});
const KEPT_IMAGES = 3;
const CACHE_VOLUME = "keiko-ci-cache";
const DISPOSE_ATTEMPTS = 5;
const CLEAN_UP_LIMIT_MS = 30_000;
const DOCKER_FAILED = 125;
const DRAIN_MS = 2_000;
// bubblewrap creates user namespaces and mounts a fresh /proc; Docker's default profile refuses both.
// Only a job that prepares the sandbox gets them. Local containers only (docs/qa/local-gates.md).
const SANDBOX_OPTIONS = ["seccomp=unconfined", "apparmor=unconfined", "systempaths=unconfined"];

/** Runs a command to its end, writes its output to `log`, and resolves with its exit code. */
function runLogged(command, args, { log, input, started, ...options }) {
  const child = spawn(command, args, {
    ...options,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
  });
  started?.(child);
  const output = [child.stdout, child.stderr];
  if (input !== undefined) {
    // A child that ended early closes its input first; its exit code already says it failed.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  }
  return new Promise((resolveExit, reject) => {
    // Nobody reads the output any more once the log is broken, and the child would wait for that.
    // Output that can no longer be read would leave a log that looks complete.
    const breakOff = (error) => {
      child.kill("SIGTERM");
      // The caller closes the log next; what still arrives must not be written behind its end.
      for (const stream of output) stream.unpipe(log).resume();
      reject(error);
    };
    for (const stream of output) {
      stream.on("error", breakOff);
      stream.pipe(log, { end: false });
    }
    log.once("error", breakOff);
    child.once("error", reject);
    child.once("close", (code) => {
      log.off("error", breakOff);
      resolveExit(code ?? 1);
    });
    child.once("exit", () => {
      // A program a job left running keeps the output open. It must not keep the run waiting.
      const close = () => {
        for (const stream of output) stream.destroy();
      };
      setTimeout(close, DRAIN_MS).unref();
    });
  });
}

async function capture(command, args, { started, ...options } = {}) {
  const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "ignore"] });
  started?.(child);
  const chunks = [];
  child.stdout.on("data", (chunk) => chunks.push(chunk));
  const code = await new Promise((resolveExit, reject) => {
    child.stdout.on("error", (error) => {
      child.kill("SIGKILL");
      reject(error);
    });
    child.once("error", reject);
    child.once("close", resolveExit);
  });
  return { code, text: Buffer.concat(chunks).toString("utf8").trim() };
}

function digest(...parts) {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex").slice(0, 16);
}

/** `RUNNER_*` and `GITHUB_*` variables a step may read, for one operating system. */
function runnerEnvironment(github, job, paths, machine) {
  const upper = (key) => `GITHUB_${key.toUpperCase()}`;
  const plain = Object.entries(github).filter(([, value]) => typeof value === "string");
  return {
    ...Object.fromEntries(plain.map(([key, value]) => [upper(key), value])),
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_JOB: job.id,
    GITHUB_WORKSPACE: paths.workspace,
    RUNNER_ARCH: machine.arch,
    RUNNER_OS: machine.os,
    RUNNER_TEMP: paths.temp,
    // Marks everything produced here as local; no evidence writer may treat it as authoritative.
    // The signed coverage proof is made on the host, from a whole run (docs/qa/local-ci.md).
    KEIKO_LOCAL_GATE_CONTAINER: "1",
  };
}

/** The JSON a job agent receives on standard input. */
function agentSpec(job, contexts, paths, machine, tools) {
  const { definition, needs, matrix, declared, standIns, env, timeoutMinutes } = job;
  const runner = { os: machine.os, arch: machine.arch, temp: paths.temp };
  return {
    id: `${job.id}-${String(process.pid)}`,
    sha: contexts.github.sha,
    pullNumber: contexts.github.event.number,
    installCommand: INSTALL_COMMAND,
    manifests: tools.manifests,
    prepared: job.prepared && tools.prepared === true,
    git: tools.git,
    job: { steps: job.steps, outputs: definition.outputs },
    contexts: { ...contexts, needs, matrix, runner, strategy: {} },
    environment: runnerEnvironment(contexts.github, job, paths, machine),
    env,
    declared,
    standIns,
    timeoutMinutes,
    // On GitHub each workflow has its own artifacts.
    paths: { ...paths, artifacts: join(paths.artifacts, job.workflow) },
  };
}

const ANSWERS = ["result", "outputs", "openOutputs", "steps", "memory", "cpuSeconds", "crashed"];

/**
 * The container wrote this file, and `docker cp` keeps links: only a regular file is read, and of it
 * only the answers, so a job cannot say which job it was or which file holds its log.
 */
export function readResult(path, code) {
  if (code !== 0 || lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) {
    // The agent writes its result last and then ends normally, also for a failed job. Otherwise the
    // job crashed, ran out of memory or was killed, and a file it left says nothing.
    return { result: "failure", outputs: {}, steps: [], crashed: `ended with exit code ${code}` };
  }
  const written = JSON.parse(readFileSync(path, "utf8"));
  if (typeof written?.result !== "string" || !Array.isArray(written.steps)) {
    return { result: "failure", outputs: {}, steps: [], crashed: "left no readable answer" };
  }
  const answers = ANSWERS.filter((name) => written[name] !== undefined);
  return Object.fromEntries(answers.map((name) => [name, written[name]]));
}

async function closeLog(log) {
  log.end();
  await finished(log);
}

/** Runs Linux jobs in containers that share one install of the dependencies. */
export class LinuxLane {
  prepared = false;
  clients = new Map();
  disposed = false;

  constructor(options) {
    const { runId, directory, contexts, limits, docker } = options;
    this.docker = docker;
    this.retryMs = options.retryMs ?? 1000;
    this.limitMs = options.limitMs ?? CLEAN_UP_LIMIT_MS;
    this.runId = runId;
    this.directory = directory;
    this.contexts = contexts;
    this.limits = limits;
    this.shared = `keiko-ci-shared-${runId}`;
    this.artifacts = `keiko-ci-artifacts-${runId}`;
    this.label = `keiko-ci-run=${runId}`;
  }

  static async machine(docker) {
    const { code, text } = await capture(docker, [
      "info",
      "--format",
      "{{.NCPU}} {{.MemTotal}} {{.Architecture}}",
    ]);
    if (code !== 0) return undefined;
    const [cpuCount, memoryBytes, architecture] = text.split(" ");
    return {
      cpuCount: Number(cpuCount),
      memoryBytes: Number(memoryBytes),
      arch: architecture === "x86_64" ? "x64" : "arm64",
    };
  }

  /**
   * Every docker command of the run goes through here: `dispose` ends it, and none starts or counts
   * afterwards. The answer of an ended command means nothing, so it must not steer the preparation.
   */
  async tracked(run) {
    if (this.disposed) throw new Error("the run was stopped");
    let client;
    const started = (child) => {
      client = child;
      this.clients.set(child, new Promise((ended) => child.once("close", ended)));
    };
    try {
      const answer = await run(started);
      if (this.disposed) throw new Error("the run was stopped");
      return answer;
    } finally {
      this.clients.delete(client);
    }
  }

  client(args, log, input) {
    return this.tracked((started) => runLogged(this.docker, args, { log, input, started }));
  }

  capture(args) {
    return this.tracked((started) => capture(this.docker, args, { started }));
  }

  async run(args, log, input) {
    const code = await this.client(args, log, input);
    if (code !== 0)
      throw new Error(`docker ${args[0]} failed (exit ${String(code)}); see ${log.path}`);
  }

  async exists(image) {
    return (await this.capture(["image", "inspect", image])).code === 0;
  }

  /** Starts an idle container of `image`, lets `use` work in it, and removes it. */
  async withContainer(image, log, use) {
    const name = `keiko-ci-prepare-${this.runId}`;
    const identity = [
      "--name",
      name,
      "--label",
      this.label,
      "--volume",
      `${this.shared}:${SHARED}`,
    ];
    await this.run(["run", "-d", "--init", ...identity, image, "sleep", "infinity"], log);
    try {
      return await use(name);
    } finally {
      await this.run(["rm", "-f", name], log);
    }
  }

  /**
   * Fills the shared volume with the origin and the agent, and makes sure an image with this
   * candidate's dependencies exists; it is reused while no manifest changes. A failing install is
   * not an error here: the jobs then install themselves and report it.
   */
  async prepare({ origin, manifests, sha }) {
    this.manifests = manifests;
    const log = createWriteStream(join(this.directory, "prepare.log"));
    await once(log, "open");
    const recipe = readFileSync(RUNNER_FILE);
    const runner = `keiko-ci-runner:${digest(recipe)}`;
    if (!(await this.exists(runner))) {
      await this.run(["build", "--file", RUNNER_FILE, "--tag", runner, GATES], log);
    }
    const dependencies = `keiko-ci-deps:${digest(recipe, manifests, installScript(""))}`;
    this.prepared = await this.exists(dependencies);
    await this.withContainer(runner, log, async (name) => {
      const files = [[origin, ORIGIN], ...AGENT_FILES.map((file) => [join(LIBRARY, file), SHARED])];
      await inOrder(files, ([source, target]) =>
        this.run(["cp", source, `${name}:${target}`], log),
      );
      await this.run(["exec", name, "sudo", "chown", "-R", "runner:", SHARED], log);
      if (!this.prepared) this.prepared = await this.install(name, dependencies, sha, log);
    });
    this.image = this.prepared ? dependencies : runner;
    await this.removeOldImages();
    await closeLog(log);
  }

  /** Every changed manifest makes a new image of several gigabytes; only the newest ones stay. */
  async removeOldImages() {
    await inOrder(["keiko-ci-deps", "keiko-ci-runner"], async (name) => {
      const list = ["image", "ls", "--filter", `reference=${name}`, "--format"];
      const { text } = await this.capture([...list, "{{.Repository}}:{{.Tag}}"]);
      const old = text.split("\n").filter((image) => image !== this.image);
      // Docker lists the newest first and refuses to remove an image a container still uses.
      await inOrder(old.slice(KEPT_IMAGES), (image) => this.capture(["image", "rm", image]));
    });
  }

  async install(name, image, sha, log) {
    const shell = ["exec", "-i", name, "bash", "-eo", "pipefail"];
    const code = await this.client(shell, log, installScript(sha));
    if (code === 0) await this.run(["commit", "--change", "CMD []", name, image], log);
    return code === 0;
  }

  async execute(job, log) {
    const name = `keiko-ci-${this.runId}-${digest(job.key)}`;
    const machine = { os: "Linux", arch: this.limits.arch.toUpperCase() };
    const tools = {
      git: "/usr/bin/git",
      prepared: this.prepared,
      manifests: this.manifests,
    };
    const spec = agentSpec(job, this.contexts, LINUX_PATHS, machine, tools);
    const options = this.containerArguments(name, job.sandbox === true);
    const code = await this.client(options, log, JSON.stringify(spec));
    const result = join(this.directory, `${digest(job.key)}.json`);
    await this.capture(["cp", `${name}:${LINUX_PATHS.result}`, result]);
    const neverStarted = code === DOCKER_FAILED && (await this.neverStarted(name));
    await this.capture(["rm", "-f", name]);
    if (neverStarted) {
      throw new UnavailableHereError("", "Docker could not start it");
    }
    return readResult(result, code);
  }

  /** Docker's own failure can also end a running job, so its exit code alone proves nothing. */
  async neverStarted(name) {
    const list = ["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.State}}"];
    const { code, text } = await this.capture(list);
    return code === 0 && (text === "" || text === "created");
  }

  containerArguments(name, sandbox) {
    return [
      "run",
      "-i",
      "--init",
      "--pull=never",
      "--name",
      name,
      "--label",
      this.label,
      `--cpus=${String(this.limits.cpus)}`,
      `--cpuset-cpus=0-${String(this.limits.processors - 1)}`,
      `--memory=${String(this.limits.memory)}`,
      `--memory-swap=${String(this.limits.memory)}`,
      "--shm-size=2g",
      ...(sandbox ? SANDBOX_OPTIONS : []).flatMap((option) => ["--security-opt", option]),
      "--volume",
      `${this.shared}:${SHARED}:ro`,
      "--volume",
      `${this.artifacts}:${LINUX_PATHS.artifacts}`,
      "--volume",
      `${CACHE_VOLUME}:${LINUX_PATHS.cache}`,
      this.image,
      "node",
      `${SHARED}/job-agent.mjs`,
    ];
  }

  /**
   * Copies what the jobs uploaded out of the run's volume into `target`, one folder per workflow. The
   * container that reaches the volume is never started. The files are the jobs' own: a link among them
   * is copied as a link, and a reader must not follow it.
   */
  async copyArtifacts(target) {
    const log = createWriteStream(join(this.directory, "artifacts.log"));
    await once(log, "open");
    const name = `keiko-ci-copy-${this.runId}`;
    const volume = ["--volume", `${this.artifacts}:${LINUX_PATHS.artifacts}:ro`];
    const identity = ["--name", name, "--label", this.label, "--pull=never"];
    mkdirSync(target, { recursive: true });
    await this.run(["create", ...identity, ...volume, this.image, "true"], log);
    await this.run(["cp", `${name}:${LINUX_PATHS.artifacts}/.`, target], log);
    await this.run(["rm", "-f", name], log);
    await closeLog(log);
  }

  /** Removes what this run created. The runner and dependency images and the cache stay. */
  async dispose() {
    this.disposed = true;
    const running = [...this.clients];
    for (const [client] of running) client.kill("SIGTERM");
    const force = setTimeout(() => {
      for (const [client] of running) client.kill("SIGKILL");
    }, this.limitMs);
    await Promise.all(running.map(([, ended]) => ended));
    clearTimeout(force);
    // The daemon can still finish a start whose client was ended. A volume that is in use says so.
    if (await this.removeOwnWithin(DISPOSE_ATTEMPTS)) return;
    throw new Error(
      `could not remove the containers or volumes of ${this.label}. The next run tries again.`,
    );
  }

  async removeOwnWithin(attempts) {
    if (attempts === 0) return false;
    if (await this.removeOwn()) return true;
    await delay(this.retryMs);
    return this.removeOwnWithin(attempts - 1);
  }

  async removeOwn() {
    const { text } = await this.cleanUp(["ps", "-aq", "--filter", `label=${this.label}`]);
    if (text !== "") await this.cleanUp(["rm", "-f", ...text.split("\n")]);
    return (await this.cleanUp(["volume", "rm", "-f", this.artifacts, this.shared])).code === 0;
  }

  /** In its own process group, so a second Ctrl-C does not reach it, and with a limit for a hung daemon. */
  async cleanUp(args) {
    const options = { detached: true, timeout: this.limitMs, killSignal: "SIGKILL" };
    const answer = await capture(this.docker, args, options);
    if (answer.code !== null) return answer;
    throw new Error(`Docker does not answer. The next run removes what ${this.label} left.`);
  }
}

function installScript(sha) {
  return `
git init --quiet .
git fetch --quiet --depth=1 file://${ORIGIN} ${sha}
git checkout --quiet --force FETCH_HEAD
${INSTALL_COMMAND}
find . -mindepth 1 -maxdepth 1 ! -name node_modules ! -name packages -exec rm -rf {} +
find packages -mindepth 2 -maxdepth 2 ! -name node_modules -exec rm -rf {} +
`;
}

/** Runs macOS jobs on this Mac, each in its own directory and home. */
export class MacLane {
  agents = new Set();
  jobs = new Set();

  constructor({ directory, origin, contexts, cache, release = nodeRelease }) {
    this.directory = directory;
    this.origin = origin;
    this.contexts = contexts;
    this.cache = cache;
    this.release = release;
  }

  /** Ends the running jobs with the steps they started, and waits until their folders are gone. */
  async dispose() {
    this.disposed = true;
    for (const agent of this.agents) agent.kill("SIGTERM");
    await Promise.allSettled(this.jobs);
  }

  async execute(job, log) {
    if (this.disposed === true) throw new Error("the run was stopped");
    const running = this.inOwnFolders(job, log);
    this.jobs.add(running);
    try {
      return await running;
    } finally {
      this.jobs.delete(running);
    }
  }

  /** Without it nothing about a macOS job is known: neither its download nor a digest is the change's. */
  async officialNode() {
    this.node ??= this.release(this.cache);
    try {
      return await this.node;
    } catch (error) {
      const reason = `the official Node.js release is missing: ${error.message.trim()}`;
      throw new UnavailableHereError("", reason);
    }
  }

  async inOwnFolders(job, log) {
    const root = join(this.directory, "macos", digest(job.key));
    // Short on purpose: jobs put Unix sockets there, whose paths end at 104 characters.
    const scratch = mkdtempSync(join(tmpdir(), "kci-"));
    try {
      return await this.runIn(root, scratch, job, log);
    } finally {
      for (const path of [root, scratch]) removeFolder(path);
    }
  }

  async runIn(root, scratch, job, log) {
    const home = join(root, "home");
    const paths = {
      workspace: join(root, "work", "Keiko", "Keiko"),
      temp: join(root, "temp"),
      artifacts: join(this.directory, "macos", "artifacts"),
      cache: this.cache,
      origin: `file://${this.origin}`,
      result: join(root, "result.json"),
    };
    for (const path of [paths.workspace, paths.temp, paths.artifacts, paths.cache, home]) {
      mkdirSync(path, { recursive: true });
    }
    for (const file of AGENT_FILES) copyFileSync(join(LIBRARY, file), join(root, file));
    const machine = { os: "macOS", arch: "ARM64" };
    const tools = { git: resolveHostExecutable("git") };
    const release = await this.officialNode();
    // The download can take a while, and `dispose` ends only what has started.
    if (this.disposed === true) throw new Error("the run was stopped");
    const node = ownNode(release, join(root, "node"));
    const spec = agentSpec(job, this.contexts, paths, machine, tools);
    let agent;
    const code = await runLogged(node, [join(root, "job-agent.mjs")], {
      log,
      input: JSON.stringify(spec),
      env: macEnvironment(home, scratch, this.cache, dirname(node)),
      started: (child) => {
        agent = child;
        this.agents.add(child);
      },
    });
    this.agents.delete(agent);
    return readResult(paths.result, code);
  }
}

/** Removes a job's folder. A folder that stays is named, but does not change the job's answer. */
function removeFolder(path) {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    console.warn(`Could not remove ${path}: ${error.message}`);
  }
}

/**
 * Copies the Node.js release for one job. On a hosted runner the installation belongs to the job, and
 * jobs write into it.
 */
function ownNode(release, target) {
  // A link stays relative, so it does not lead back into the folder it came from.
  const options = { recursive: true, mode: constants.COPYFILE_FICLONE, verbatimSymlinks: true };
  cpSync(release, target, options);
  return join(target, "bin", "node");
}

/** A clean account's environment: nothing of the developer's shell, tokens or settings. */
function macEnvironment(home, temp, cache, node) {
  const path = [node, "/opt/homebrew/bin", "/usr/bin", "/bin"];
  return {
    HOME: home,
    LANG: "en_US.UTF-8",
    PATH: [...path, "/usr/sbin", "/sbin"].join(":"),
    SHELL: "/bin/zsh",
    TMPDIR: temp,
    KEIKO_OS_KEYCHAIN: "off",
    // Its own browsers: an install removes the ones no known checkout uses.
    PLAYWRIGHT_BROWSERS_PATH: join(cache, "ms-playwright"),
    npm_config_cache: join(cache, "npm"),
  };
}
