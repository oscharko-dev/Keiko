import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { openJourneyWorkerCustody } from "../testing/journey-worker-custody.mjs";

const PRELOAD = import.meta.resolve("../testing/journey-worker-custody.mjs");
const PROGRAM = fileURLToPath(import.meta.resolve("./fixtures/journey-worker-program.mjs"));
const children = [];
const sockets = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const socket of sockets.splice(0)) socket.destroy();
});

function spawnWorker(environment, mode) {
  const child = spawn(process.execPath, ["--import", PRELOAD, PROGRAM, mode], {
    env: { ...process.env, ...environment },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  children.push(child);
  return child;
}

async function startWorker(environment, mode) {
  const child = spawnWorker(environment, mode);
  const exited = once(child, "exit");
  await once(child, "message");
  return { child, exited };
}

function custodyAddress(custody) {
  return JSON.parse(Object.values(custody.environment)[0]);
}

async function connectTo(custody) {
  const socket = connect({
    host: "127.0.0.1",
    port: custodyAddress(custody).port,
    allowHalfOpen: true,
  });
  sockets.push(socket);
  const closed = new Promise((resolve) => {
    socket.once("close", resolve);
  });
  socket.on("error", () => socket.destroy());
  socket.resume();
  await once(socket, "connect");
  return { socket, closed };
}

async function register(custody) {
  const worker = await connectTo(custody);
  const admitted = once(worker.socket, "data");
  worker.socket.write(custodyAddress(custody).token);
  await admitted;
  return worker;
}

// Connections are accepted in order, so a later one that is held proves that this one is accepted.
async function connectPending(custody) {
  const pending = await connectTo(custody);
  const later = await register(custody);
  later.socket.destroy();
  return pending;
}

async function listens(custody) {
  const probe = connect({ host: "127.0.0.1", port: custodyAddress(custody).port });
  sockets.push(probe);
  return new Promise((resolve) => {
    probe.once("connect", () => resolve(true));
    probe.once("error", () => resolve(false));
  });
}

function expectTerminated([code, signal]) {
  // Windows has no signals and reports the same end as exit code 1.
  expect(signal ?? code).toBe(process.platform === "win32" ? 1 : "SIGKILL");
}

describe("journey worker custody", () => {
  it("ends a worker with its runner", async () => {
    const custody = await openJourneyWorkerCustody({ exitMs: 600_000 });
    const worker = await startWorker(custody.environment, "idle");
    worker.child.disconnect();
    await custody.settle();
    expectTerminated(await worker.exited);
  });

  it.each(["idle", "busy"])("ends a %s worker that its runner left behind", async (mode) => {
    const custody = await openJourneyWorkerCustody({ exitMs: 500 });
    // The process channel stays open, so only custody can end this worker.
    const worker = await startWorker(custody.environment, mode);
    await custody.settle();
    expectTerminated(await worker.exited);
    expect(await listens(custody)).toBe(false);
  });

  it("forgets a worker that ended before the runner did", async () => {
    // The wait is longer than this test may take, so the end of the process must settle custody.
    const custody = await openJourneyWorkerCustody({ exitMs: 600_000 });
    const worker = await startWorker(custody.environment, "exit");
    expect(await worker.exited).toEqual([0, null]);
    await custody.settle();
  });

  it("keeps the token from the processes a worker starts", async () => {
    const custody = await openJourneyWorkerCustody();
    const worker = await startWorker(custody.environment, "report-environment");
    expect(await worker.exited).toEqual([0, null]);
    await custody.settle();
  });

  it.each(["refused", "unreachable"])(
    "never starts the program of a worker whose runner is %s",
    async (runner) => {
      const custody = await openJourneyWorkerCustody();
      const [name] = Object.keys(custody.environment);
      const address = custodyAddress(custody);
      if (runner === "unreachable") await custody.settle();
      const child = spawnWorker(
        { [name]: JSON.stringify({ ...address, token: address.token.replaceAll(/./gu, "0") }) },
        "idle",
      );
      const messages = [];
      child.on("message", (message) => messages.push(message));
      const [code] = await once(child, "exit");
      expect(code).not.toBe(0);
      expect(messages).toEqual([]);
      if (runner === "refused") await custody.settle();
    },
  );

  it("closes a connection that never registers within its bound", async () => {
    const custody = await openJourneyWorkerCustody({ registrationMs: 50 });
    const silent = await connectTo(custody);
    await once(silent.socket, "end");
    await custody.settle();
    expect(await listens(custody)).toBe(false);
  });

  it.each(["silent", "partial"])(
    "settles within its bound while a %s registration holds the listener open",
    async (registration) => {
      const custody = await openJourneyWorkerCustody({ exitMs: 100, registrationMs: 60_000 });
      const pending = await connectPending(custody);
      if (registration === "partial") pending.socket.write(custodyAddress(custody).token.slice(1));
      await custody.settle();
      expect(await listens(custody)).toBe(false);
    },
  );

  it("admits no worker once the runner settles", async () => {
    const custody = await openJourneyWorkerCustody({ exitMs: 100, registrationMs: 60_000 });
    const late = await connectPending(custody);
    const answers = [];
    late.socket.on("data", (data) => answers.push(String(data)));
    const ended = once(late.socket, "end");
    const settled = custody.settle();
    await ended;
    late.socket.write(custodyAddress(custody).token);
    await settled;
    expect(answers).toEqual([]);
  });

  it("reports a held process that outlives its custody", async () => {
    const custody = await openJourneyWorkerCustody({ exitMs: 100 });
    await register(custody);
    await expect(custody.settle()).rejects.toThrow("Windows candidate worker did not exit");
    expect(await listens(custody)).toBe(false);
  });
});
