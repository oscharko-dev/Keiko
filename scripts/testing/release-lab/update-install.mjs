// Installs a release globally with npm, the way a person does, and runs what is then installed.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import {
  CUSTOMER_SHAPE_API_KEY,
  writeCustomerShapeGatewayConfig,
} from "../../lib/customer-shape-litellm-twin.mjs";
import { createRepository, reservePort } from "../qualify-coding-workbench-customer-shape.mjs";
import { pairCustomerProduct } from "./customer-workbench.mjs";
import { hostCommand } from "./windows-command.mjs";

export const PACKAGE = ["@oscharko-dev", "keiko"];
const REGISTRY = "--registry=https://registry.npmjs.org/";

export const COMMAND_BUDGET_MS = 600_000;

/** A customer's environment: none of the hosted image's npm settings and no inherited Keiko one. */
function customerEnvironment(extra = {}) {
  const kept = Object.entries(process.env).filter(([name]) => !/^(?:npm_|keiko_)/iu.test(name));
  return { ...Object.fromEntries(kept), ...extra };
}

/**
 * Runs npm without blocking this process, which also serves the synthetic gateway. `observe` sees
 * the child until it ends; npm that outlives the budget is ended with its whole process tree.
 */
export async function npm(args, { environment = {}, observe } = {}) {
  const host = hostCommand("npm", args);
  const started = Date.now();
  const child = spawn(host.command, host.args, {
    env: customerEnvironment(environment),
    // SECURITY-SHELL-OK: hostCommand quotes every argument and refuses what cmd.exe cannot carry.
    shell: host.shell,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  const output = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) {
    child[name].setEncoding("utf8").on("data", (text) => (output[name] += text));
  }
  let running = true;
  const ended = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  }).finally(() => (running = false));
  const budget = setTimeout(() => endProcessTree(child), COMMAND_BUDGET_MS);
  try {
    await observe?.(child, () => running);
    const exit = await ended;
    return { ...output, exit, seconds: Math.round((Date.now() - started) / 1000) };
  } finally {
    clearTimeout(budget);
  }
}

export function endProcessTree(child) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else process.kill(-child.pid, "SIGKILL");
}

/** The command the Update window shows, plus the public registry; an unreleased archive by its path. */
const installArguments = (release) => [
  ...["install", "--global", "--ignore-scripts", REGISTRY],
  release.endsWith(".tgz") ? release : `${PACKAGE.join("/")}@${release}`,
];

export async function installRelease(modules, release, options) {
  const { exit, seconds, stderr } = await npm(installArguments(release), options);
  return {
    exit,
    seconds,
    npmErrors: npmMessages(stderr),
    installed: versionAt(modules),
    leftovers: leftovers(modules),
  };
}

const npmMessages = (stderr) =>
  stderr
    .split(/\r?\n/u)
    .filter((line) => /npm (?:error|warn)/iu.test(line))
    .slice(0, 12);

/** npm renames a package it replaces to `.keiko-…` first; one it cannot remove stays behind. */
function leftovers(modules) {
  const scope = join(modules, PACKAGE[0]);
  return existsSync(scope) ? readdirSync(scope).filter((name) => name.startsWith(".")).length : 0;
}

export const manifestOf = (modules) => join(modules, ...PACKAGE, "package.json");

export function versionAt(modules) {
  const manifest = manifestOf(modules);
  if (!existsSync(manifest)) return "absent";
  try {
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  } catch {
    return "unreadable"; // An interrupted npm can leave a file half written.
  }
}

function command(args, env, cwd) {
  const options = { encoding: "utf8", env, cwd, timeout: 180_000 };
  const result = spawnSync(process.execPath, args, options);
  if (result.status !== 0) {
    throw new Error(`keiko ${args[1]} failed: ${`${result.stdout}${result.stderr}`.slice(-1500)}`);
  }
}

/** A folder of the account to start Keiko in: a Git repository of its own, or no repository. */
function startFolder(lab, kind) {
  const folder = join(lab, "start");
  if (kind === "repository")
    createRepository(folder, "https://code.example.invalid/team/start.git");
  else mkdirSync(folder);
  return folder;
}

/**
 * `startIn` names the folder a person starts Keiko in, which a window without a project shows.
 * Without it Keiko starts in the lab's checkout, which on Windows belongs to another account.
 */
export async function installedServer(modules, twin, { startIn } = {}) {
  const lab = mkdtempSync(join(homedir(), "keiko-update-lab-"));
  const repository = join(lab, "project");
  createRepository(repository, "https://code.example.invalid/team/synthetic.git");
  const config = join(lab, "gateway.json");
  writeCustomerShapeGatewayConfig(config, twin.baseUrl);
  const port = await reservePort();
  const pairingSecret = randomBytes(32).toString("hex");
  const env = customerEnvironment({
    KEIKO_OS_KEYCHAIN: "off",
    KEIKO_CONFIG_FILE: config,
    KEIKO_DEFAULT_API_KEY: CUSTOMER_SHAPE_API_KEY,
    KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: pairingSecret,
    KEIKO_CODING_DEPLOYMENT_CEILING: "autonomous-delivery",
  });
  const bin = join(modules, ...PACKAGE, "dist", "cli", "index.js");
  const cwd = startIn === undefined ? undefined : startFolder(lab, startIn);
  const target = ["--host", "127.0.0.1", "--port", String(port), "--state-dir", join(lab, "state")];
  return {
    twin,
    modules,
    port,
    pairingSecret,
    stateDir: join(lab, "state"),
    repository: realpathSync(repository),
    processId: () => {
      const pidFile = join(lab, "state", "ui.pid");
      return existsSync(pidFile)
        ? Number(readFileSync(pidFile, "utf8").split(/\r?\n/u)[0])
        : undefined;
    },
    start: () => command([bin, "start", ...target, "--no-open"], env, cwd),
    stop: () => command([bin, "stop", ...target], env, cwd),
    pair: () => overFreshConnection(() => pairCustomerProduct({ port, pairingSecret })),
  };
}

/**
 * A kept-alive connection to a server that stopped, or that closed it while this process waited for
 * npm, fails its first request. That says nothing about the server, so it is asked once more.
 */
export async function overFreshConnection(request) {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return request();
  }
}

export function attempt(action) {
  try {
    action();
    return "ok";
  } catch (error) {
    return error.message.slice(0, 600);
  }
}
