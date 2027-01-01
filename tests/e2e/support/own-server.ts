import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

// For a test that starts its own server process on a port it chose before.

// With their default settings Linux, macOS and Windows hand out automatic ports from 32768 upwards.
// A port below that does not go to another connection between this check and the server's start.
const FIRST_PORT = 24_000;
const PORT_COUNT = 8_000;
const MAX_ATTEMPTS = 50;
const ERROR_TAIL_CHARS = 4_000;
const CLOSE_WAIT_MS = 5_000;
const chosen = new Set<number>();

function canListen(port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", (error: NodeJS.ErrnoException) => {
      // Windows reserves whole ranges and answers EACCES there.
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    });
    probe.listen(port, "127.0.0.1", () => {
      probe.close(() => {
        resolve(true);
      });
    });
  });
}

/** A free loopback port for a server that starts later; one process never gets the same one twice. */
export async function choosePortForServer(random: () => number = Math.random): Promise<number> {
  // Each attempt draws anew: Windows reserves whole blocks, and a walk would stay inside one.
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const port = FIRST_PORT + Math.floor(random() * PORT_COUNT);
    if (chosen.has(port) || !(await canListen(port))) continue;
    chosen.add(port);
    return port;
  }
  throw new Error(`No free loopback port after ${String(MAX_ATTEMPTS)} attempts`);
}

/** Keeps the end of what a server writes to stderr, so that a failed start can say why. */
export function recordServerErrors(child: ChildProcess): () => Promise<string> {
  let errors = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    errors = `${errors}${chunk.toString("utf8")}`.slice(-ERROR_TAIL_CHARS);
  });
  const closed = new Promise<void>((resolve) => {
    child.once("close", () => {
      resolve();
    });
  });
  return async () => {
    // A process that outlives its output, or its child, must not hold the test that reports it.
    await Promise.race([closed, sleep(CLOSE_WAIT_MS, undefined, { ref: false })]);
    return `exit code ${String(child.exitCode)}, signal ${String(child.signalCode)}: ${errors}`;
  };
}
