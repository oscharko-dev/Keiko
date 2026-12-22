import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

// Provisional pending the throttled x64 Windows application-control measurements.
export const WINDOWS_PROGRAM_START_MS = 5_000;

export type WindowsProgramStart = "ready" | "silent-exit" | "silent-timeout" | "unrecognized";

interface WindowsProgramStartOptions {
  readonly output: Readable;
  readonly expected: readonly Buffer[];
  readonly signal: AbortSignal;
  readonly deadlineAt: number;
}

// Read only the first proof. Neither the deadline nor cancellation signals the process.
export function waitForWindowsProgramStart(
  options: WindowsProgramStartOptions,
): Promise<WindowsProgramStart> {
  const { output, expected, signal, deadlineAt } = options;
  signal.throwIfAborted();
  const limit = Math.max(...expected.map((proof) => proof.length));
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    const detach = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      output.off("data", receive).off("error", fail).off("end", finish).off("close", finish);
      output.pause();
    };
    const settle = (result: WindowsProgramStart): void => {
      detach();
      resolve(result);
    };
    const fail = (error: Error): void => {
      detach();
      reject(error);
    };
    const cancel = (): void => {
      const reason: unknown = signal.reason;
      fail(reason instanceof Error ? reason : new Error("windows-program-start-cancelled"));
    };
    const finish = (): void => {
      settle(received.length === 0 ? "silent-exit" : "unrecognized");
    };
    const expire = (): void => {
      settle(received.length === 0 ? "silent-timeout" : "unrecognized");
    };
    const receive = (chunk: Buffer): void => {
      if (performance.now() >= deadlineAt) {
        expire();
      } else if (received.length + chunk.length > limit) {
        settle("unrecognized");
      } else {
        received = Buffer.concat([received, chunk]);
        if (expected.some((proof) => received.equals(proof))) settle("ready");
        else if (!expected.some((proof) => received.equals(proof.subarray(0, received.length))))
          settle("unrecognized");
      }
    };
    const timer = setTimeout(expire, Math.max(0, deadlineAt - performance.now()));
    signal.addEventListener("abort", cancel, { once: true });
    output.on("data", receive).once("error", fail).once("end", finish).once("close", finish);
    if (output.readableEnded || output.destroyed) finish();
  });
}

export function detachUnconfirmedWindowsProgram(
  child: Pick<ChildProcess, "stdio" | "unref">,
): void {
  for (const pipe of child.stdio) {
    // Closing our side can raise EPIPE or ENOTCONN. We own the pipe, not the process.
    pipe?.on("error", () => undefined);
    pipe?.destroy();
  }
  child.unref();
}
