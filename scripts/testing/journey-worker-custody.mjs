// Custody of the forked Vitest worker in a native journey. The worker owns the BFF and the Activity
// Log writer, so it is a process with its own main thread. Preloaded there, this module ends the
// worker with its runner and holds one connection to the runner for the life of the process. The
// operating system closes that connection exactly when the process is gone. The runner therefore
// never confuses a worker with another process that received its number later.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";

const CUSTODY_ENV = "KEIKO_JOURNEY_WORKER_CUSTODY";
const HOST = "127.0.0.1";
const MAX_REGISTRATION_CHARS = 128;

async function enterCustody({ port, token }) {
  // Only the worker itself registers. Its own child processes never receive the token.
  delete process.env.KEIKO_JOURNEY_WORKER_CUSTODY;
  process.once("disconnect", () => process.exit(1));
  const link = connect({ host: HOST, port });
  await once(link, "connect");
  // The runner closes the connection only when it refuses the worker or ends.
  link.once("close", () => process.exit(1));
  link.write(`${token} ${String(process.pid)}\n`);
  // The journey starts only after the runner holds this worker.
  await once(link, "data");
  link.once("error", () => process.exit(1));
  link.unref();
  if (!process.connected) process.exit(1);
}

function registeredPid(text, token) {
  const [presented, pid] = text.trimEnd().split(" ");
  // Zero and one would address a process group or the system's first process.
  return presented === token && /^\d+$/u.test(pid ?? "") && Number(pid) > 1
    ? Number(pid)
    : undefined;
}

function admitWorkers(token, workers) {
  return createServer((socket) => {
    let text = "";
    socket.setEncoding("utf8");
    // A terminated worker can reset its connection. The close that follows is the evidence.
    socket.once("error", () => socket.destroy());
    socket.once("close", () => workers.delete(socket));
    socket.on("data", (chunk) => {
      if (workers.has(socket)) return;
      text += chunk;
      if (!text.includes("\n") && text.length <= MAX_REGISTRATION_CHARS) return;
      const pid = registeredPid(text, token);
      if (pid === undefined) {
        socket.destroy();
        return;
      }
      workers.set(socket, pid);
      socket.write("held\n");
    });
  });
}

async function workersGone(workers, waitMs) {
  const deadline = performance.now() + waitMs;
  while (workers.size > 0 && performance.now() < deadline) await delay(20);
  return workers.size === 0;
}

function terminateHeldWorkers(workers) {
  for (const pid of workers.values()) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error) {
      // It ended between the check and the signal; its connection is about to close.
      if (error?.code !== "ESRCH") throw error;
    }
  }
}

/** Admits the workers of one journey. `settle` resolves once none of them is left. */
export async function openJourneyWorkerCustody({ exitMs = 5_000 } = {}) {
  const token = randomUUID();
  const workers = new Map();
  const server = admitWorkers(token, workers);
  server.listen(0, HOST);
  await once(server, "listening");
  return {
    environment: { [CUSTODY_ENV]: JSON.stringify({ port: server.address().port, token }) },
    settle: async () => {
      server.close();
      if (await workersGone(workers, exitMs)) return;
      terminateHeldWorkers(workers);
      if (!(await workersGone(workers, exitMs)))
        throw new Error("Windows candidate worker did not exit");
    },
  };
}

const custody = process.env[CUSTODY_ENV];
if (custody !== undefined && process.send !== undefined) await enterCustody(JSON.parse(custody));
