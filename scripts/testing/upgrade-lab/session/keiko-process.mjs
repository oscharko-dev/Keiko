// Upgrade lab (#4956), shared session helpers: start and stop the real server process.
//
// The bench starts `keiko ui` directly and passes `--experimental-sqlite` itself, so the process it
// messages, stops and kills is the server that answers HTTP: `keiko start` would hand the work to a
// detached child, and `keiko ui` re-executes itself only when that flag is missing. A clean stop
// writes the pid-bound `<state>/ui.shutdown` request that `keiko stop` writes (the Windows-safe
// channel, #3351); an unclean stop kills the process tree, unless the server has already exited
// (its process id may then belong to another process). Both stops prove that the process is gone
// and that its port is free before they return.
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BenchError } from "./bench-error.mjs";

export const LAUNCHER_SECRET_ENV = "KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET";
export const LAUNCHER_SECRET_CHANNEL_ENV = "KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL";
export const SHUTDOWN_REQUEST_FILE = "ui.shutdown";
const LOOPBACK_HOST = "127.0.0.1";

const READINESS_TIMEOUT_MS = 240_000;
const CLEAN_STOP_TIMEOUT_MS = 120_000;
const KILL_WAIT_MS = 30_000;
const PORT_FREE_WAIT_MS = 15_000;
const POLL_MS = 250;
const HEALTH_TIMEOUT_MS = 5_000;

/** The node arguments of one server start: preload flags first, then the CLI entry. */
export function keikoArgs({ bin, port, execArgv = [] }) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError("port must be an integer in 1..65535");
  }
  return [
    ...execArgv,
    "--experimental-sqlite",
    bin,
    "ui",
    "--host",
    LOOPBACK_HOST,
    "--port",
    String(port),
  ];
}

/** How the launcher secret reaches the server: standard input (1.6 and later) or the environment. */
export function secretHandoff(secret, channel) {
  if (channel === "stdin")
    return { env: { [LAUNCHER_SECRET_CHANNEL_ENV]: "stdin" }, input: secret };
  if (channel === "env") return { env: { [LAUNCHER_SECRET_ENV]: secret }, input: "" };
  throw new TypeError("secret channel must be stdin or env");
}

export function processAlive(pid, kill = process.kill.bind(process)) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export async function portFree(port, host = LOOPBACK_HOST, createListener = createServer) {
  const server = createListener();
  try {
    server.listen(port, host);
    await once(server, "listening");
    return true;
  } catch {
    return false;
  } finally {
    if (server.listening) await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
}

const TASKKILL_NOT_FOUND = 128;

function killWindowsTree(pid, run) {
  const killed = run("taskkill", ["/PID", String(pid), "/T", "/F"], {
    windowsHide: true,
    stdio: "ignore",
  });
  const status = killed?.status;
  // 128: the root or a member of its tree was not found. The callers prove the exit themselves.
  if (status === 0 || status === TASKKILL_NOT_FOUND) return;
  throw new Error(`taskkill ended with ${String(status ?? killed?.error)}`);
}

function killPosixTree(pid) {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      // Gone already, before its exit event removed it from the live list.
      if (error?.code !== "ESRCH") throw error;
    }
  }
}

export function killTree(pid, platform = process.platform, run = spawnSync) {
  if (platform === "win32") killWindowsTree(pid, run);
  else killPosixTree(pid);
}

// Every server still running, with the kill its start used: a bench that crashes kills them all,
// since on Windows a server is not detached and would outlive the lab.
const LIVE_SERVERS = new Set();
let serversRefused = false;

/**
 * Once a run is ending (a crash or an interrupt), no Keiko server starts any more, so none can be
 * spawned after the last kill and outlive the lab. `refused = false` opens the registry again.
 */
export function refuseNewServers(refused = true) {
  serversRefused = refused;
}

/**
 * Kills every server this process started and that has not exited; returns how many. Every kill is
 * tried; a kill that failed is thrown afterwards, and its server stays listed for the next call.
 */
export function killLiveServers() {
  const live = [...LIVE_SERVERS];
  const failed = [];
  for (const entry of live) {
    try {
      entry.kill(entry.pid);
      LIVE_SERVERS.delete(entry);
    } catch (error) {
      failed.push(error);
    }
  }
  if (failed.length > 0) {
    throw Object.assign(new AggregateError(failed, `${String(failed.length)} kill(s) failed`), {
      live: live.length,
    });
  }
  return live.length;
}

const DEFAULT_DEPS = Object.freeze({
  spawn: nodeSpawn,
  fetch: (url, init) => globalThis.fetch(url, init),
  sleep: (ms) => delay(ms),
  alive: (pid) => processAlive(pid),
  portFree: (port) => portFree(port),
  killTree: (pid) => killTree(pid),
  now: () => Date.now(),
});

async function waitUntil(predicate, timeoutMs, deps) {
  const deadline = deps.now() + timeoutMs;
  while (deps.now() < deadline) {
    if (await predicate()) return true; // NOSONAR typescript:S9382 -- a poll is sequential by design
    await deps.sleep(POLL_MS); // NOSONAR typescript:S9382 -- a poll is sequential by design
  }
  return predicate();
}

/** The value `promise` settles with inside `timeoutMs`, or undefined; leaves no timer behind. */
async function settledWithin(promise, timeoutMs, deps) {
  const outcome = { done: false, value: undefined };
  void promise.then((value) => {
    outcome.done = true;
    outcome.value = value;
  });
  await waitUntil(() => outcome.done, timeoutMs, deps);
  return outcome.done ? outcome.value : undefined;
}

async function healthOk(origin, deps) {
  try {
    const response = await deps.fetch(`${origin}/api/health`, {
      redirect: "manual",
      signal: globalThis.AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

async function confirmGone(state, deps, phase) {
  const gone = await waitUntil(() => !deps.alive(state.pid), KILL_WAIT_MS, deps);
  if (!gone) throw new BenchError("process-left", `${phase}: the server process is still running`);
  const free = await waitUntil(() => deps.portFree(state.port), PORT_FREE_WAIT_MS, deps);
  if (!free) throw new BenchError("port-left", `${phase}: the server port is still taken`);
}

function spawnServer({ artifact, sandbox, port, execArgv, extraEnv, ipc, secretChannel }, deps) {
  const handoff = secretHandoff(sandbox.launcherSecret, secretChannel);
  const logFd = openSync(join(sandbox.logDir, `server-${String(port)}.log`), "a");
  try {
    const child = deps.spawn(process.execPath, keikoArgs({ bin: artifact.bin, port, execArgv }), {
      cwd: sandbox.startDir,
      env: { ...sandbox.env, ...extraEnv, ...handoff.env },
      stdio: ["pipe", logFd, logFd, ...(ipc ? ["ipc"] : [])],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    child.stdin?.once("error", () => child.stdin?.destroy());
    child.stdin?.end(handoff.input);
    return child;
  } finally {
    closeSync(logFd);
  }
}

function exitPromise(child) {
  return new Promise((resolveExit) => {
    child.once("exit", (code, signal) => resolveExit({ code, signal }));
    child.once("error", () => resolveExit({ code: null, signal: null, spawnFailed: true }));
  });
}

async function awaitReadiness(state, deps, readinessTimeoutMs) {
  let exited = false;
  void state.exited.then(() => {
    exited = true;
  });
  const ready = await waitUntil(
    async () => exited || (await healthOk(state.origin, deps)),
    readinessTimeoutMs,
    deps,
  );
  // A health answer proves the start only while the child still runs: the port could belong to
  // another server.
  if (exited || !deps.alive(state.pid))
    throw new BenchError("start", "the server exited before it was ready");
  if (!ready) {
    throw new BenchError("readiness", "the server did not answer its health probe in time", {
      cause: await killAndWait(state, deps),
    });
  }
}

/**
 * Kills the server's tree; returns the kill's error, so the caller keeps its own reason. A server
 * that has exited is not killed: its process id may already belong to another process.
 */
function killFailure(state, deps) {
  if (state.exit !== undefined) return undefined;
  try {
    deps.killTree(state.pid);
    return undefined;
  } catch (error) {
    return error;
  }
}

/**
 * Kills the server's tree and waits, bounded, for its exit, so the run's end does not count it as a
 * server left running; returns the kill's error.
 */
async function killAndWait(state, deps) {
  const failed = killFailure(state, deps);
  if (failed === undefined) await settledWithin(state.exited, KILL_WAIT_MS, deps);
  return failed;
}

async function stopClean(state, deps, timeoutMs = CLEAN_STOP_TIMEOUT_MS) {
  const request = join(state.dataDir, SHUTDOWN_REQUEST_FILE);
  rmSync(request, { force: true });
  writeFileSync(request, `${String(state.pid)}\n`, { flag: "wx" });
  const finished = await settledWithin(state.exited, timeoutMs, deps);
  if (finished === undefined) {
    throw new BenchError("stop-clean", "the server did not stop after the shutdown request", {
      cause: await killAndWait(state, deps),
    });
  }
  await confirmGone(state, deps, "clean stop");
  // `keiko stop` removes its request once the process is gone; so does the bench.
  rmSync(request, { force: true });
  // A server that crashed on its way down did not stop cleanly: the clean scenario would test a
  // dirty stop.
  if (finished.code !== 0)
    throw new BenchError("stop-clean", `the server ended with code ${String(finished.code)}`);
  return finished;
}

async function stopUnclean(state, deps) {
  const failed = killFailure(state, deps);
  if (failed !== undefined)
    throw new BenchError("stop-unclean", "the kill failed", { cause: failed });
  const finished = await settledWithin(state.exited, KILL_WAIT_MS, deps);
  if (finished === undefined) throw new BenchError("stop-unclean", "the server survived the kill");
  await confirmGone(state, deps, "unclean stop");
  return finished;
}

/**
 * Starts `keiko ui` of `artifact` on `port` in `sandbox` and waits until it answers. Returns
 * `{ origin, port, pid, send, onMessage, stopClean, stopUnclean, exited }`. `execArgv` carries a
 * preload (`--import <file>`), `ipc: true` opens a message channel to the server process.
 */
export async function startKeiko(options, overrides = {}) {
  const deps = { ...DEFAULT_DEPS, ...overrides };
  const {
    port,
    sandbox,
    ipc = false,
    secretChannel = "stdin",
    readinessTimeoutMs = READINESS_TIMEOUT_MS,
  } = options;
  // A port another process holds would answer the health probe for a server that never started.
  if (!(await deps.portFree(port)))
    throw new BenchError("port-left", "the server port is taken before the start");
  // Nothing awaits between this check and the registration below, so no kill can fall between.
  if (serversRefused) throw new BenchError("start", "the lab is ending; no server starts any more");
  const child = spawnServer({ execArgv: [], extraEnv: {}, ...options, ipc, secretChannel }, deps);
  // Listened to before anything else: a spawn that failed reports it as an `error` event.
  const exited = exitPromise(child);
  if (!Number.isInteger(child.pid))
    throw new BenchError("start", "the server process did not start");
  const state = {
    pid: child.pid,
    port,
    origin: `http://${LOOPBACK_HOST}:${String(port)}`,
    dataDir: sandbox.dataDir,
    exited,
    exit: undefined,
  };
  const live = { pid: state.pid, kill: deps.killTree };
  LIVE_SERVERS.add(live);
  void exited.then((exit) => {
    state.exit = exit;
    LIVE_SERVERS.delete(live);
  });
  await awaitReadiness(state, deps, readinessTimeoutMs);
  return {
    origin: state.origin,
    port,
    pid: state.pid,
    exited: state.exited,
    send: (message) => {
      if (!ipc) throw new TypeError("start the server with ipc: true to send messages");
      child.send(message);
    },
    onMessage: (listener) => {
      if (!ipc) throw new TypeError("start the server with ipc: true to receive messages");
      child.on("message", listener);
      return () => child.off("message", listener);
    },
    stopClean: (timeoutMs) => stopClean(state, deps, timeoutMs),
    stopUnclean: () => stopUnclean(state, deps),
  };
}
