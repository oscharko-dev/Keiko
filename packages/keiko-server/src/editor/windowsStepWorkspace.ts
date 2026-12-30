import { makeTempDirectory } from "@oscharko-dev/keiko-security";
// #4496 (ADR-0043 D21): the private execution root of a Windows verification run. An access entry
// cannot keep a credential-named file away from a tree that may modify the workspace (#4493 finding
// 5), so the steps run in a copy that leaves every credential-named entry and every link out. The
// copy is made once, after the dependency bootstrap installed into the workspace, shared by the
// run's steps, and removed when the run ends. Counts only on the log: never a path or a name.

import { realpathSync, rmdirSync, type RmOptions } from "node:fs";
import { rm } from "node:fs/promises";
import { basename } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { CommandCancelledError } from "@oscharko-dev/keiko-security";
import { isCredentialNamedSegment, type WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { correlationIdOrUnknown } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { copyWithoutLinks, type LinkFreeCopyCounts } from "./linkFreeCopy.js";

const WINDOWS_STEP_COPY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.verification.windows-step-copy",
  category: "security",
  owner: "keiko-server",
  emitter: "editor.windowsStepWorkspace.copy",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["copied"],
    },
    copiedEntryCount: { type: "integer", dataClass: "count", required: true },
    skippedLinkCount: { type: "integer", dataClass: "count", required: true },
    skippedCredentialCount: { type: "integer", dataClass: "count", required: true },
    // Entries gone between the listing and their copy: a file somebody replaced meanwhile.
    vanishedEntryCount: { type: "integer", dataClass: "count", required: true },
    // Wall time of the copy: the cost a Windows check pays before its first step (#4842).
    durationMs: { type: "integer", dataClass: "duration", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "capability",
  failureClasses: ["editor-assured-copy-containment"],
  proofIds: ["editor.verification.windows-step-copy.credentials-skipped"],
  releaseImpact: "patch",
});

/** What removing a run's step copy took: its wall time and how often the removal was retried. */
export interface StepCopyCleanup {
  readonly durationMs: number;
  readonly retryCount: number;
}

export interface PrivateStepWorkspace {
  /**
   * Makes the copy, without blocking the server; a later call finds it made. A cancelled `signal`
   * ends the copy with a `CommandCancelledError`, and nothing of it stays behind.
   */
  readonly prepare: (signal?: AbortSignal) => Promise<void>;
  /** The copy the steps run in; throws before `prepare` settled. */
  readonly workspace: () => WorkspaceInfo;
  /**
   * Removes the copy, if one was made, and settles only once it is gone (or the removal failed and
   * was recorded), so the next execution of the exclusive scope never starts beside a half-removed
   * copy. `undefined` when no copy was made.
   */
  readonly dispose: () => Promise<StepCopyCleanup | undefined>;
}

/** The removal's seams: tests inject faults and a recording delay, never a real wait. */
export interface StepCopyRemovalHost {
  readonly remove?: ((path: string, options: RmOptions) => Promise<void>) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

function credentialNamed(source: string): boolean {
  return isCredentialNamedSegment(basename(source));
}

// The retry policy of Node's own recursive removal (`maxRetries: 5`, `retryDelay: 100`, a delay that
// grows with each attempt, the same transient codes), applied here so a retry can be counted.
const REMOVE_MAX_RETRIES = 5;
const REMOVE_RETRY_DELAY_MS = 100;
const RETRYABLE_REMOVAL_CODES: ReadonlySet<string> = new Set([
  "EBUSY",
  "EMFILE",
  "ENFILE",
  "ENOTEMPTY",
  "EPERM",
]);

function retryableRemoval(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) return false;
  return typeof error.code === "string" && RETRYABLE_REMOVAL_CODES.has(error.code);
}

function reportCopyFailure(error: unknown, correlationId: string | undefined): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "editor.verification.windows-step-copy.failed",
      source: "editor.verification.windows-step-copy",
      error,
      redact: () => "A private step copy could not be made.",
    }),
  );
}

function reportCleanupFailure(error: unknown, correlationId: string | undefined): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "editor.verification.windows-step-copy.cleanup-failed",
      source: "editor.verification.windows-step-copy",
      error,
      redact: () => "A private step copy could not be removed.",
    }),
  );
}

// One removal attempt, then (after a growing pause) the next, until it succeeds, the failure is not
// retryable or the retries are spent; the attempts are sequential by construction.
async function removeWithRetries(
  remove: NonNullable<StepCopyRemovalHost["remove"]>,
  sleep: (ms: number) => Promise<void>,
  root: string,
  correlationId: string | undefined,
  retryCount: number,
): Promise<number> {
  try {
    await remove(root, { recursive: true, force: true });
    return retryCount;
  } catch (error) {
    if (retryCount >= REMOVE_MAX_RETRIES || !retryableRemoval(error)) {
      reportCleanupFailure(error, correlationId);
      return retryCount;
    }
    await sleep(REMOVE_RETRY_DELAY_MS * (retryCount + 1));
    return removeWithRetries(remove, sleep, root, correlationId, retryCount + 1);
  }
}

async function removeCopy(
  root: string,
  correlationId: string | undefined,
  host: StepCopyRemovalHost,
): Promise<StepCopyCleanup> {
  const remove = host.remove ?? rm;
  const sleep =
    host.sleep ?? ((ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms)));
  const clock = host.now ?? Date.now;
  const startedAtMs = clock();
  const retryCount = await removeWithRetries(remove, sleep, root, correlationId, 0);
  return { durationMs: Math.max(0, clock() - startedAtMs), retryCount };
}

interface StepCopyRun {
  readonly real: WorkspaceInfo;
  readonly activityLog: ServerLogSink;
  readonly correlationId: string | undefined;
  readonly host: StepCopyRemovalHost;
}

function logCopied(run: StepCopyRun, counts: LinkFreeCopyCounts, durationMs: number): void {
  run.activityLog.write(
    activityLogEvent(
      WINDOWS_STEP_COPY_OPERATION,
      { correlationId: correlationIdOrUnknown(run.correlationId) },
      {
        outcome: "copied",
        copiedEntryCount: counts.copiedEntryCount,
        skippedLinkCount: counts.skippedLinkCount,
        skippedCredentialCount: counts.excludedEntryCount,
        vanishedEntryCount: counts.vanishedEntryCount,
        durationMs,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

// The copy's empty folder. One whose real path cannot be read is removed again, being empty.
function makeCopyRoot(correlationId: string | undefined): string {
  try {
    const made = makeTempDirectory("keiko-step-");
    try {
      return realpathSync(made);
    } catch (error) {
      rmdirSync(made);
      throw error;
    }
  } catch (error) {
    reportCopyFailure(error, correlationId);
    throw error;
  }
}

async function makeCopy(run: StepCopyRun, signal: AbortSignal | undefined): Promise<WorkspaceInfo> {
  const clock = run.host.now ?? Date.now;
  const startedAtMs = clock();
  const root = makeCopyRoot(run.correlationId);
  try {
    const counts = await copyWithoutLinks(run.real.root, root, credentialNamed, signal);
    logCopied(run, counts, Math.max(0, clock() - startedAtMs));
  } catch (error) {
    if (!(error instanceof CommandCancelledError)) reportCopyFailure(error, run.correlationId);
    // A half-built copy, of a failed or a cancelled one, is gone before the run goes on.
    await removeCopy(root, run.correlationId, run.host);
    throw error;
  }
  return { ...run.real, root, selectedRoot: root };
}

/** The run's private step workspace for `real`, made by the first `prepare`. */
export function privateStepWorkspace(
  real: WorkspaceInfo,
  activityLog: ServerLogSink,
  correlationId: string | undefined,
  host: StepCopyRemovalHost = {},
): PrivateStepWorkspace {
  let copy: WorkspaceInfo | undefined;
  let making: Promise<void> | undefined;
  const make = async (signal: AbortSignal | undefined): Promise<void> => {
    try {
      copy = await makeCopy({ real, activityLog, correlationId, host }, signal);
    } finally {
      making = undefined;
    }
  };
  return {
    prepare: async (signal): Promise<void> => {
      // Two callers at once share one copy; a second one would never be removed.
      if (copy !== undefined) return;
      making ??= make(signal);
      await making;
    },
    workspace: (): WorkspaceInfo => {
      if (copy === undefined) throw new Error("The private step workspace is not prepared.");
      return copy;
    },
    dispose: async (): Promise<StepCopyCleanup | undefined> => {
      // A copy under way is removed too; how it failed is its own caller's to say.
      await making?.catch(() => undefined);
      if (copy === undefined) return undefined;
      const { root } = copy;
      copy = undefined;
      return removeCopy(root, correlationId, host);
    },
  };
}
