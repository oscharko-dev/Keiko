// Handlers for the patch-proposal, verification, and reporting states. The harness NEVER
// applies a patch: the diff is emitted as a patch:proposed event and carried on the run
// result. Nothing here touches the file system (ADR-0004 D8, dry-run by default).

import { HARNESS_CODES, toFailure } from "./errors.js";
import type { RunContext, StateStep } from "./context.js";

const encoder = new TextEncoder();

function patchByteLength(diff: string): number {
  return encoder.encode(diff).length;
}

export function handlePatchProposal(ctx: RunContext): StateStep {
  const diff = ctx.lastResponse?.content ?? "";
  const bytes = patchByteLength(diff);
  if (bytes > ctx.limits.maxPatchBytes) {
    ctx.failure = toFailure(
      HARNESS_CODES.LIMIT_PATCH_SIZE,
      `patch ${String(bytes)} bytes exceeds limit ${String(ctx.limits.maxPatchBytes)}`,
    );
    return { to: "limit-exceeded", reason: "maxPatchBytes exceeded" };
  }
  ctx.patchDiff = diff;
  ctx.emitter.emit({
    type: "patch:proposed",
    targetFile: ctx.plan.targetFile,
    patchBytes: bytes,
    diff,
  });
  return { to: "verification", reason: "patch assembled and proposed (not applied)" };
}

// Presence controls the retry loop. A dry-run proposal has never executed a check, so
// leave verification evidence absent and let the existing patch event describe the proposal.
export function handleVerification(ctx: RunContext): StateStep {
  if ((ctx.patchDiff ?? "").trim().length > 0) {
    return { to: "reporting", reason: "proposal received; verification not run" };
  }
  ctx.counters.failureAttempts += 1;
  if (ctx.counters.failureAttempts >= ctx.limits.maxFailureAttempts) {
    ctx.failure = toFailure(HARNESS_CODES.LIMIT_FAILURE_ATTEMPTS, "verification kept failing");
    return { to: "limit-exceeded", reason: "maxFailureAttempts exceeded after verification" };
  }
  return { to: "planning", reason: "verification failed; re-planning" };
}

// Records the final report on the context. The run:completed event is emitted by the loop
// once the terminal `completed` state is reached, so it is the last event in the stream.
export function handleReporting(ctx: RunContext): StateStep {
  ctx.report = ctx.lastResponse?.content ?? "no model output";
  return { to: "completed", reason: "report generated" };
}
