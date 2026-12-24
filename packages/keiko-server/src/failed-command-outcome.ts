import {
  CommandCancelledError,
  CommandDeniedError,
  CommandTimeoutError,
} from "@oscharko-dev/keiko-tools";

/** How a governed command settled that never returned a result; the same for a task and a container run. */
export interface FailedCommandOutcome {
  readonly exitCode: null;
  readonly durationMs: number;
  readonly truncated: false;
  readonly timedOut: boolean;
  readonly failureReason: "cancelled" | "timed-out" | "denied" | "spawn-error";
  readonly eventKind: "run-cancelled" | "run-completed" | "run-failed";
  readonly stdout: "";
  readonly stderr: "";
}

function deniedFailureReason(error: unknown): "denied" | "spawn-error" {
  if (error instanceof CommandDeniedError && !error.message.includes("not found on PATH")) {
    return "denied";
  }
  return "spawn-error";
}

export function outcomeFromError(
  error: unknown,
  cancelledByUser: boolean,
  durationMs: number,
): FailedCommandOutcome {
  const base = { exitCode: null, durationMs, truncated: false, stdout: "", stderr: "" } as const;
  if (error instanceof CommandCancelledError || cancelledByUser) {
    return { ...base, timedOut: false, failureReason: "cancelled", eventKind: "run-cancelled" };
  }
  if (error instanceof CommandTimeoutError) {
    // ADR-0018 D7 — a timeout is a "completed with timedOut=true" outcome, not an infra failure.
    return { ...base, timedOut: true, failureReason: "timed-out", eventKind: "run-completed" };
  }
  return {
    ...base,
    timedOut: false,
    failureReason: deniedFailureReason(error),
    eventKind: "run-failed",
  };
}
