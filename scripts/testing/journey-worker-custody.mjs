// Custody of the forked Vitest worker in a native journey. The worker owns the BFF and the Activity
// Log writer, so it is a process with its own main thread. Preloaded there, this module starts a
// watchdog thread that holds one connection to the runner for the life of the process. The thread
// ends its own process when the runner closes its side, even if the main thread can no longer react.
// The runner therefore never signals a process number. The worker's side closes when the process is
// terminated, or in an orderly exit once its last JavaScript has run. Either way it can no longer
// write evidence.
import { Buffer } from "node:buffer";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";

const CUSTODY_ENV = "KEIKO_JOURNEY_WORKER_CUSTODY";
const WATCHDOG = "keiko-journey-worker-watchdog";
const HOST = "127.0.0.1";

// An orderly exit stops the watchdog thread, and with it the connection, before the process is gone.
// Vitest also replaces process.exit in its workers. A worker without its runner therefore ends here.
const endProcess = () => process.kill(process.pid, "SIGKILL");

async function enterCustody(custody) {
  // Only the worker itself registers. Its own child processes never receive the token.
  delete process.env.KEIKO_JOURNEY_WORKER_CUSTODY;
  process.once("disconnect", endProcess);
  const watchdog = new Worker(fileURLToPath(import.meta.url), {
    // The worker's own arguments would preload this module into the thread a second time.
    execArgv: [],
    workerData: { kind: WATCHDOG, ...custody },
  });
  watchdog.once("error", endProcess);
  // The journey starts only after the runner holds this worker.
  await once(watchdog, "message");
  watchdog.unref();
  if (!process.connected) endProcess();
}

function watchRunner({ port, token }) {
  // The worker's side stays open until the process is gone; its close is the runner's evidence.
  const link = connect({ host: HOST, port, allowHalfOpen: true });
  link.once("connect", () => link.write(token));
  link.once("data", () => parentPort.postMessage("held"));
  for (const ended of ["end", "error", "close"]) link.once(ended, endProcess);
}

function presentsToken(received, token) {
  return received.length === token.length && timingSafeEqual(received, token);
}

/** Admits a connection that presents the token in time and refuses every other one. */
function admitWorker(socket, { token, held, registrationMs }) {
  let received = Buffer.alloc(0);
  const refuse = () => socket.destroy();
  const registration = setTimeout(refuse, registrationMs);
  socket.once("close", () => {
    clearTimeout(registration);
    held.delete(socket);
  });
  socket.on("data", (chunk) => {
    if (held.has(socket)) return;
    received = Buffer.concat([received, chunk]);
    if (received.length < token.length) return;
    // A runner that already settles has closed its side and starts no further worker.
    if (!socket.writable || !presentsToken(received, token)) {
      refuse();
      return;
    }
    clearTimeout(registration);
    held.add(socket);
    socket.write("held");
  });
}

/**
 * Admits the workers of one journey. `settle` resolves once no process holds a connection, and it
 * ends within two exit periods whatever the other side does.
 */
export async function openJourneyWorkerCustody({ exitMs = 5_000, registrationMs = 5_000 } = {}) {
  const token = randomUUID();
  const held = new Set();
  const accepted = new Set();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    accepted.add(socket);
    // The other side ends or resets its connection only with its process. The close that follows
    // is the evidence.
    for (const gone of ["end", "error"]) socket.once(gone, () => socket.destroy());
    socket.once("close", () => accepted.delete(socket));
    admitWorker(socket, { token: Buffer.from(token), held, registrationMs });
  });
  server.listen(0, HOST);
  await once(server, "listening");
  const closed = once(server, "close").then(() => true);
  const closes = () => Promise.race([closed, delay(exitMs, false)]);
  return {
    environment: { [CUSTODY_ENV]: JSON.stringify({ port: server.address().port, token }) },
    settle: async () => {
      // The listener closes only after every accepted connection has closed.
      server.close();
      for (const socket of accepted) if (!held.has(socket)) socket.end();
      if (await closes()) return;
      for (const socket of held) socket.end();
      if (held.size > 0 && (await closes())) return;
      const survived = held.size > 0;
      for (const socket of accepted) socket.destroy();
      await closed;
      if (survived) throw new Error("Windows candidate worker did not exit");
    },
  };
}

if (!isMainThread && workerData?.kind === WATCHDOG) watchRunner(workerData);
const custody = process.env[CUSTODY_ENV];
if (isMainThread && custody !== undefined && process.send !== undefined)
  await enterCustody(JSON.parse(custody));
