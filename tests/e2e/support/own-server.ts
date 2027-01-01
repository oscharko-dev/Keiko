import type { ChildProcess } from "node:child_process";
import { createServer } from "node:net";

// For a test that starts its own server process on a port it chose before.

// Linux, macOS and Windows hand out automatic ports from 32768 upwards. A port below that can not go
// to another connection in the seconds between this check and the start of the server.
const FIRST_PORT = 24_000;
const PORT_COUNT = 8_000;
const MAX_ATTEMPTS = 50;
const ERROR_TAIL_CHARS = 4_000;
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
  const start = Math.floor(random() * PORT_COUNT);
  for (let step = 0; step < MAX_ATTEMPTS; step += 1) {
    const port = FIRST_PORT + ((start + step) % PORT_COUNT);
    if (chosen.has(port) || !(await canListen(port))) continue;
    chosen.add(port);
    return port;
  }
  throw new Error(
    `No free loopback port within ${String(MAX_ATTEMPTS)} of ${String(FIRST_PORT + start)}`,
  );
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
    await closed;
    return `exit code ${String(child.exitCode)}, signal ${String(child.signalCode)}: ${errors}`;
  };
}
