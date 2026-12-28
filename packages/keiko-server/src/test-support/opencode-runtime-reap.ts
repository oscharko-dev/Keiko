import type { ChildProcessByStdio } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { Readable, Writable } from "node:stream";

export interface ResumeWork {
  gatewayPending: number;
  facadePending: number;
}

/** Both routes share one admitted port. Count open responses before reading their request bodies. */
export function trackPendingResponse(
  work: ResumeWork,
  url: string | undefined,
  response: EventEmitter,
): void {
  const key = url?.startsWith("/facade/") === true ? "facadePending" : "gatewayPending";
  work[key] += 1;
  response.once("close", () => {
    work[key] -= 1;
  });
}

type RuntimeChild = ChildProcessByStdio<Writable, Readable, Readable>;
type ReapReason = "already-exited" | "stdin-error" | "deadline" | "eof";

function reapFailure(
  child: RuntimeChild,
  reason: ReapReason,
  work: ResumeWork,
  elapsed: number,
): Error {
  const details = [
    `code=${String(child.exitCode ?? "none")}`,
    `signal=${child.signalCode ?? "none"}`,
    `reason=${reason}`,
    `stdinFinished=${String(child.stdin.writableFinished)}`,
    `elapsedMs=${String(Math.round(elapsed))}`,
    `gatewayPending=${String(work.gatewayPending)}`,
    `facadePending=${String(work.facadePending)}`,
  ];
  return new Error(`fixture-runtime-reap-failed ${details.join(" ")}`);
}

/** A forced or failed exit cannot prove quiescent state, even when the child already exited. */
export async function stopChild(child: RuntimeChild, work: () => ResumeWork): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw reapFailure(child, "already-exited", work(), 0);
  }
  await new Promise<void>((resolve, reject) => {
    const started = performance.now();
    let reason: ReapReason = "eof";
    let atFailure: ResumeWork | undefined;
    const force = (cause: ReapReason): void => {
      if (reason !== "eof") return;
      reason = cause;
      atFailure = work();
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      force("deadline");
    }, 5_000);
    const pipeFailed = (): void => {
      force("stdin-error");
    };
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      child.stdin.off("error", pipeFailed);
      if (code === 0 && signal === null && reason === "eof") resolve();
      else reject(reapFailure(child, reason, atFailure ?? work(), performance.now() - started));
    });
    child.stdin.once("error", pipeFailed);
    child.stdin.end();
  });
}

/** Preserve both failures when cleanup also fails during assertion unwinding. */
export async function withRuntimeCleanup(
  body: () => Promise<void>,
  cleanup: () => Promise<void>,
): Promise<void> {
  try {
    await body();
  } catch (original) {
    try {
      await cleanup();
    } catch (reap) {
      throw combinedFailure(original, reap);
    }
    throw original;
  }
  await cleanup();
}

function combinedFailure(original: unknown, reap: unknown): AggregateError {
  return new AggregateError([original, reap], "fixture-body-and-reap-failed", { cause: original });
}
