// Keeps the POSIX process group owned for as long as it can contain a server or installer child.
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../../../lib/is-main-module.mjs";

const SUPERVISOR = fileURLToPath(import.meta.url);
const TASKKILL_NOT_FOUND = 128;
export const OWNED_EXIT_WAIT_MS = 30_000;

export function killWindowsTree(pid, run = spawnSync) {
  const result = run("taskkill", ["/PID", String(pid), "/T", "/F"], {
    windowsHide: true,
    stdio: "ignore",
  });
  const status = result?.status;
  // 128: the root or a member of its tree was not found. The callers prove the exit themselves.
  if (status === 0 || status === TASKKILL_NOT_FOUND) return status === 0;
  throw new Error(`taskkill ended with ${String(status ?? result?.error)}`);
}

function observeExit(child) {
  return new Promise((resolve) => {
    let failure;
    child.once("exit", (code, signal) => {
      resolve({ code, signal, ...(failure === undefined ? {} : { error: failure }) });
    });
    child.on("error", (error) => {
      failure = error;
      if (child.pid === undefined) resolve({ code: null, signal: null, error });
    });
  });
}

function subscribe(channel, listener) {
  channel.on("message", listener);
  return () => channel.off("message", listener);
}

function windowsProcess(child, kill) {
  let exited = false;
  const markExited = () => {
    exited = true;
  };
  child.once("exit", markExited);
  const outcome = observeExit(child);
  return {
    child,
    started: child.pid,
    exited: outcome,
    // taskkill supplies the acknowledgement directly. Its exit code varies by platform.
    confirmsKill: () => true,
    terminate: () => {
      // The child's exit event ends its ownership. There is no PID-based sweep of orphans.
      if (exited || child.pid === undefined) return false;
      return kill(child.pid) === true;
    },
    send: (message) => child.send(message),
    onMessage: (listener) => subscribe(child, listener),
  };
}

function supervisedProcess(child) {
  const started = Promise.withResolvers();
  const messages = new EventEmitter();
  let outcome;
  child.on("message", ({ kind, value }) => {
    if (kind === "started") started.resolve(value);
    if (kind === "exit") outcome = value;
    if (kind === "relay") messages.emit("message", value);
  });
  // The caller can disconnect IPC to interrupt the supervisor. Node does not necessarily emit
  // "close" after that, so wait for the OS exit and the end of IPC delivery independently.
  const disconnected = child.connected
    ? new Promise((resolve) => child.once("disconnect", resolve))
    : Promise.resolve();
  const exited = observeExit(child).then(async (supervisorExit) => {
    if (child.pid !== undefined) await disconnected;
    started.resolve(undefined);
    if (supervisorExit.signal === "SIGKILL" && supervisorExit.error === undefined)
      return outcome ?? supervisorExit;
    return {
      ...supervisorExit,
      error:
        supervisorExit.error ?? new Error("the process supervisor did not complete group cleanup"),
    };
  });
  return {
    child,
    started: started.promise,
    exited,
    // A natural exit can still be queued when the caller disconnects. Only a group kill
    // without a separate child exit report proves the intended interruption.
    confirmsKill: (finished) => outcome === undefined && finished.signal === "SIGKILL",
    terminate: () => {
      if (!child.connected || outcome !== undefined) return false;
      child.disconnect();
      return true;
    },
    send: (value) => child.send({ kind: "relay", value }),
    onMessage: (listener) => subscribe(messages, listener),
  };
}

export function launchNode(
  args,
  { stdio, ipc = false, ...options },
  { platform = process.platform, launch = spawn, killWindows = killWindowsTree } = {},
) {
  if (platform === "win32") {
    const child = launch(process.execPath, args, {
      ...options,
      stdio: ipc ? [...stdio, "ipc"] : stdio,
      windowsHide: true,
    });
    return windowsProcess(child, killWindows);
  }
  const child = launch(process.execPath, [SUPERVISOR, ipc ? "ipc" : "direct", ...args], {
    ...options,
    stdio: [...stdio, "ipc"],
    detached: true,
    windowsHide: true,
  });
  return supervisedProcess(child);
}

export function signalOwnGroup(signal, proc = process) {
  // The caller is the live session leader. Its group cannot have been reassigned.
  proc.kill(-proc.pid, signal);
}

function supervise() {
  if (!process.connected) throw new Error("the process supervisor needs its parent's IPC channel");
  signalOwnGroup(0);
  const terminate = () => signalOwnGroup("SIGKILL");
  process.once("disconnect", terminate);
  const [mode, ...args] = process.argv.slice(2);
  const stdio = ["inherit", "inherit", "inherit"];
  if (mode === "ipc") stdio.push("ipc");
  const child = spawn(process.execPath, args, { stdio });
  const send = (kind, value, done) =>
    process.send({ kind, value }, (error) => {
      if (error || done) terminate();
    });
  child.once("spawn", () => send("started", child.pid));
  if (mode === "ipc") {
    child.on("message", (value) => send("relay", value));
    process.on("message", ({ value }) => {
      if (child.connected)
        child.send(value, (error) => {
          if (error && child.connected) terminate();
        });
    });
  }
  void observeExit(child).then(({ code, signal, error }) => {
    send("exit", { code, signal, ...(error ? { error: error.message } : {}) }, true);
  });
}

if (isMainModule(import.meta.url)) supervise();
