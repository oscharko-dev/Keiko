#!/usr/bin/env node
// Measures how a published, globally installed Keiko gets to the next version (#4931): a release is
// installed with `npm install --global`, used (a chat, a setting and a Workbench task), updated in
// one way and restarted. What is installed is read from disk and what runs is asked from the
// server; neither is taken from an update's own message.
//
//   node scripts/testing/release-lab/measure-update.mjs <from> <to> <way> <result.json>
//
// Ways: `stopped` (Keiko stopped, then the npm command its Update window shows), `running` (the
// same command over the running server), `running-task` (while a Workbench task runs), `killed` and
// `offline` (Keiko stopped, npm ended or cut off from the network once it has moved the installed
// package aside, then the same command again) and `in-app` (the Update window's own session). An installed release reads only its own bundled release-impact
// catalog, which cannot name a later version, so `in-app` records that refusal and then adds the
// checkout's reviewed entry of <to> to the installed catalog to measure the command behind it.
//
// The result is printed whatever it is. The exit code is 1 only when the measurement itself broke.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as sleep } from "node:timers/promises";
import { URL } from "node:url";
import {
  CUSTOMER_SHAPE_API_KEY,
  CUSTOMER_SHAPE_MODEL,
  startCustomerShapeLiteLlmTwin,
  writeCustomerShapeGatewayConfig,
} from "../../lib/customer-shape-litellm-twin.mjs";
import { createRepository, reservePort } from "../qualify-coding-workbench-customer-shape.mjs";
import {
  activateCustomerModel,
  pairCustomerProduct,
  selectRepository,
  startSimpleRun,
  until,
  watchRun,
} from "./customer-workbench.mjs";
import { reportTimeline } from "./customer-product.mjs";
import { updateVerdict } from "./update-verdict.mjs";
import { hostCommand } from "./windows-command.mjs";

const CATALOG = "release-impact.catalog.json";
const PACKAGE = ["@oscharko-dev", "keiko"];
const REGISTRY = "--registry=https://registry.npmjs.org/";
const SETTLED = new Set([
  ...["handoff-pending", "restart-required", "remediation-required"],
  ...["succeeded", "failed", "cancelled"],
]);
const COMMAND_BUDGET_MS = 600_000;
const CHANGED_TIMEOUT_MS = 31_000;

/** A customer's environment: none of the hosted image's npm settings and no inherited Keiko one. */
function customerEnvironment(extra = {}) {
  const kept = Object.entries(process.env).filter(([name]) => !/^(?:npm_|keiko_)/iu.test(name));
  return { ...Object.fromEntries(kept), ...extra };
}

/**
 * Runs npm without blocking this process, which also serves the synthetic gateway. `observe` sees
 * the child until it ends; npm that outlives the budget is ended with its whole process tree.
 */
async function npm(args, { environment = {}, observe } = {}) {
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

function endProcessTree(child) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else process.kill(-child.pid, "SIGKILL");
}

/** The command the Update window shows, plus the public registry. */
const installArguments = (version) => [
  ...["install", "--global", "--ignore-scripts", REGISTRY],
  `${PACKAGE.join("/")}@${version}`,
];

async function installRelease(modules, version, options) {
  const { exit, seconds, stderr } = await npm(installArguments(version), options);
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

const manifestOf = (modules) => join(modules, ...PACKAGE, "package.json");

function versionAt(modules) {
  const manifest = manifestOf(modules);
  if (!existsSync(manifest)) return "absent";
  try {
    return JSON.parse(readFileSync(manifest, "utf8")).version;
  } catch {
    return "unreadable"; // An interrupted npm can leave a file half written.
  }
}

function command(args, env) {
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env, timeout: 180_000 });
  if (result.status !== 0) {
    throw new Error(`keiko ${args[1]} failed: ${`${result.stdout}${result.stderr}`.slice(-1500)}`);
  }
}

async function installedServer(modules, twin) {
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
  const target = ["--host", "127.0.0.1", "--port", String(port), "--state-dir", join(lab, "state")];
  return {
    twin,
    modules,
    stateDir: join(lab, "state"),
    repository: realpathSync(repository),
    processId: () => {
      const pidFile = join(lab, "state", "ui.pid");
      return existsSync(pidFile)
        ? Number(readFileSync(pidFile, "utf8").split(/\r?\n/u)[0])
        : undefined;
    },
    start: () => command([bin, "start", ...target, "--no-open"], env),
    stop: () => command([bin, "stop", ...target], env),
    pair: () => overFreshConnection(() => pairCustomerProduct({ port, pairingSecret })),
  };
}

/**
 * A kept-alive connection to a server that stopped, or that closed it while this process waited for
 * npm, fails its first request. That says nothing about the server, so it is asked once more.
 */
async function overFreshConnection(request) {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return request();
  }
}

async function jsonOf(session, method, path, body) {
  const result = await session.request(method, path, body);
  if (result.status >= 300) {
    throw new Error(`${method} ${path}: HTTP ${result.status} ${JSON.stringify(result.json)}`);
  }
  return result.json;
}

const runningVersion = async (session) =>
  (await jsonOf(session, "GET", "/api/update/preflight")).currentVersion ?? null;

/** Leaves what a person has after a first day: a chat with a message, a setting and a task. */
async function useProduct(server, session) {
  await activateCustomerModel(session);
  const { project } = await jsonOf(session, "POST", "/api/projects", {
    path: server.repository,
    name: "Synthetic project",
  });
  const { chat } = await jsonOf(session, "POST", "/api/chats", {
    projectPath: project.path,
    title: "Synthetic chat before the update",
    selectedModel: CUSTOMER_SHAPE_MODEL,
  });
  await jsonOf(session, "POST", "/api/chats/messages", {
    projectPath: project.path,
    chatId: chat.id,
    role: "user",
    content: "Synthetic message before the update.",
    timestamp: Date.now(),
  });
  await jsonOf(session, "POST", "/api/gateway/setup", {
    preserveExisting: true,
    timeoutMs: CHANGED_TIMEOUT_MS,
  });
  await selectRepository(session, server.repository);
  const run = await startSimpleRun(session, server.repository);
  const finished = await watchRun(session, run.runId);
  return { projectPath: project.path, chatId: chat.id, taskState: finished?.state ?? null };
}

async function keptState(session, { projectPath, chatId }) {
  const query = new globalThis.URLSearchParams({ projectPath });
  const { chats } = await jsonOf(session, "GET", `/api/chats?${query}`);
  query.set("chatId", chatId);
  const { messages } = await jsonOf(session, "GET", `/api/chats/messages?${query}`);
  const { tasks } = await jsonOf(session, "GET", "/api/coding-workbench/history");
  const { config } = await jsonOf(session, "GET", "/api/config");
  return {
    chat: chats.some(({ id }) => id === chatId),
    message: messages.some(({ content }) => content === "Synthetic message before the update."),
    setting: config?.providers?.some(({ timeoutMs }) => timeoutMs === CHANGED_TIMEOUT_MS) ?? false,
    tasks: tasks.length,
  };
}

async function updateRunningTask(server, session, to) {
  server.twin.delayAcceptedStreamingBy(COMMAND_BUDGET_MS);
  const run = await startSimpleRun(session, server.repository);
  await until(
    () => server.twin.requests.some(({ delayed }) => delayed),
    60_000,
    "the Workbench task never reached its model",
  );
  const update = await installRelease(server.modules, to);
  return { ...update, taskDuringUpdate: await taskState(session, run.runId) };
}

async function taskState(session, runId) {
  try {
    const { json } = await overFreshConnection(() =>
      session.request("GET", `/api/coding-workbench/runtime/runs/${runId}`),
    );
    return (json.snapshot ?? json).state ?? "unreadable";
  } catch {
    return "server-unreachable"; // The update ended the server, which is one of the outcomes.
  }
}

/** A forward proxy that can disappear: npm's way to the registry until `cut` closes every socket. */
async function cuttableNetwork() {
  const sockets = new Set();
  const proxy = createServer((_request, response) => response.writeHead(502).end());
  proxy.on("connection", (socket) => sockets.add(socket));
  proxy.on("connect", (request, client) => {
    const [host, port] = request.url.split(":");
    const upstream = connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client).pipe(upstream);
    });
    sockets.add(upstream);
    // A cut connection ends both sides; npm reports its own error.
    for (const socket of [upstream, client]) socket.on("error", () => socket.destroy());
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${proxy.address().port}`;
  return {
    environment: { npm_config_proxy: url, npm_config_https_proxy: url },
    cut() {
      proxy.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

/**
 * Interrupts npm as soon as it has moved the installed package aside. The cache starts empty, so
 * the package must be downloaded, and the repair keeps it, as a person's second attempt would.
 */
async function interruptedUpdate(server, to, environment, interrupt) {
  server.stop();
  const cache = { npm_config_cache: mkdtempSync(join(homedir(), "keiko-update-cache-")) };
  let interrupted = false;
  const first = await installRelease(server.modules, to, {
    environment: { ...cache, ...environment },
    async observe(child, running) {
      while (running() && !interrupted) {
        if (existsSync(manifestOf(server.modules))) await sleep(10);
        else {
          interrupted = true;
          interrupt(child);
        }
      }
    },
  });
  const keikoStarts = attempt(server.start);
  if (keikoStarts === "ok") attempt(server.stop);
  // The repair a person has without any further knowledge: the same command once more.
  const repair = await installRelease(server.modules, to, { environment: cache });
  return { interruption: { interrupted, ...first, keikoStarts }, ...repair };
}

async function updateOffline(server, _session, to) {
  const network = await cuttableNetwork();
  try {
    return await interruptedUpdate(server, to, network.environment, () => network.cut());
  } finally {
    network.cut();
  }
}

const WAYS = {
  stopped(server, _session, to) {
    server.stop();
    return installRelease(server.modules, to);
  },
  async running(server, session, to) {
    const update = await installRelease(server.modules, to);
    return { ...update, stillAnswers: await answers(session) };
  },
  "running-task": updateRunningTask,
  killed: (server, _session, to) => interruptedUpdate(server, to, {}, endProcessTree),
  offline: updateOffline,
  "in-app": updateInApp,
};

async function answers(session) {
  try {
    const { status } = await overFreshConnection(() => session.request("GET", "/api/config"));
    return status < 500;
  } catch {
    return false; // The server ended while npm replaced its files.
  }
}

async function updateInApp(server, session, to) {
  const asPublished = await runUpdateSession(session, server.modules);
  if (asPublished.sessionPhase !== undefined) return asPublished;
  server.stop();
  addReleaseEntry(server.modules, to);
  server.start();
  return { asPublished, ...(await runUpdateSession(await server.pair(), server.modules)) };
}

function addReleaseEntry(modules, version) {
  const path = join(modules, ...PACKAGE, CATALOG);
  const installed = JSON.parse(readFileSync(path, "utf8"));
  const reviewed = JSON.parse(
    readFileSync(new URL(`../../../${CATALOG}`, import.meta.url), "utf8"),
  );
  const entries = reviewed.entries.filter(({ packageVersion }) => packageVersion === version);
  if (entries.length === 0) throw new Error(`the checkout has no release entry for ${version}`);
  writeFileSync(
    path,
    JSON.stringify({ ...installed, entries: [...installed.entries, ...entries] }),
  );
}

/** Runs the update the Update window would start and returns what it reported and left behind. */
async function runUpdateSession(session, modules) {
  const report = await jsonOf(session, "POST", "/api/update/preflight/check", {});
  const offered = report.targetVersion ?? null;
  if (report.candidate === undefined) {
    return { offered, blockers: (report.blockers ?? []).map(({ code }) => code) };
  }
  const { candidateId, confirmationDigest, executionToken } = report.candidate;
  await jsonOf(session, "POST", "/api/update/session", {
    candidateId,
    confirmationDigest,
    executionToken,
  });
  const { current, stray } = await followUpdate(session);
  return {
    offered,
    sessionPhase: current.phase,
    sessionFailure: current.failureReason,
    sessionMessage: current.message,
    sessionLog: current.logs ?? null,
    // The server removes the folder with the update's end, so a miss is not a proof of absence.
    strayInstallBelowWorkingFolder: stray ?? "not observed",
    installed: versionAt(modules),
  };
}

async function followUpdate(session) {
  const deadline = Date.now() + COMMAND_BUDGET_MS;
  let stray;
  while (Date.now() < deadline) {
    stray = strayInstall() ?? stray;
    const current = await updateSessionState(session);
    if (current !== undefined && SETTLED.has(current.phase)) return { current, stray };
    await sleep(200);
  }
  throw new Error("the update session did not settle");
}

async function updateSessionState(session) {
  try {
    const status = await jsonOf(session, "GET", "/api/update/session");
    return status.activeSession ?? status.lastSession;
  } catch {
    return undefined; // A server whose files npm replaces may miss one answer; the deadline decides.
  }
}

/** Where npm put a package below the update's own temporary working folder, while that exists. */
function strayInstall() {
  const suffix = ["node_modules", ...PACKAGE, "package.json"].join(sep);
  for (const name of readdirSync(tmpdir()).filter((entry) => entry.startsWith("keiko-update-"))) {
    const found = entriesBelow(join(tmpdir(), name)).find((entry) => entry.endsWith(suffix));
    if (found !== undefined) return found.slice(0, -suffix.length - 1);
  }
  return undefined;
}

function entriesBelow(root) {
  try {
    return readdirSync(root, { recursive: true });
  } catch {
    return []; // The server removed the folder between the two reads.
  }
}

/** Stops whatever still runs, starts what is installed and compares it with the time before. */
async function restarted(server, before, to) {
  const oldProcess = server.processId();
  const stop = attempt(server.stop);
  const oldProcessEnded = !isAlive(oldProcess);
  const start = attempt(server.start);
  const facts = { stop, oldProcessEnded, start };
  if (start !== "ok") return facts;
  try {
    const session = await server.pair();
    facts.runningVersion = await runningVersion(session);
    facts.runsNewVersion = oldProcessEnded && facts.runningVersion === to;
    facts.kept = await keptState(session, before);
    await selectRepository(session, server.repository);
    const run = await startSimpleRun(session, server.repository);
    facts.newTask = (await watchRun(session, run.runId))?.state ?? null;
  } catch (error) {
    facts.brokenAfterStart = error.message.slice(0, 600);
  }
  return facts;
}

function isAlive(pid) {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function attempt(action) {
  try {
    action();
    return "ok";
  } catch (error) {
    return error.message.slice(0, 600);
  }
}

async function measure({ from, to, way, publish }) {
  const modules = (await npm(["root", "--global"])).stdout.trim();
  const base = { way, from, to, modules: modules.replace(homedir(), "<home>") };
  const first = await installRelease(modules, from);
  if (first.exit !== 0 || first.installed !== from) {
    throw new Error(`the first installation failed: ${JSON.stringify(first)}`);
  }
  const twin = await startCustomerShapeLiteLlmTwin();
  const server = await installedServer(modules, twin);
  try {
    server.start();
    const session = await server.pair();
    const before = await useProduct(server, session);
    const keptBefore = await keptState(session, before);
    const update = await WAYS[way](server, session, to);
    twin.delayAcceptedStreamingBy(0);
    // Published first: an installation the update broke must not take the measurement with it.
    const measured = { ...base, taskBefore: before.taskState, keptBefore, update };
    publish(measured);
    const after = await restarted(server, before, to);
    const complete = { ...measured, after };
    publish({ ...complete, verdict: updateVerdict(way, complete, to) });
  } finally {
    process.stderr.write(`final stop: ${attempt(server.stop)}\n`);
    reportTimeline(server.stateDir);
    await twin.close();
  }
}

const VERSION = /^\d+\.\d+\.\d+$/u;
const [from, to, way, output] = process.argv.slice(2);
if (!VERSION.test(from ?? "") || !VERSION.test(to ?? "") || !Object.hasOwn(WAYS, way ?? "")) {
  throw new Error(
    "usage: measure-update.mjs FROM TO stopped|running|running-task|killed|offline|in-app RESULT",
  );
}
await measure({
  ...{ from, to, way },
  publish(result) {
    const text = `${JSON.stringify(result, null, 2)}\n`;
    writeFileSync(output, text);
    process.stdout.write(text);
  },
});
