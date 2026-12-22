import { dirname } from "node:path";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { PatchApplyResult } from "./types.js";
import type { CommittedOriginal, RetainedChange, WorkspaceWriter } from "./writer.js";

/** The trusted host keeps distinct scopes for committed originals and failed staging pairs. */
export interface PatchCleanupStore {
  readonly remember: (receipts: readonly CommittedOriginal[]) => void;
  readonly pending: (scope: string) => readonly CommittedOriginal[];
  readonly forget: (tokens: readonly string[]) => void;
}

type Counts = NonNullable<PatchApplyResult["cleanup"]>;
export type PatchCleanupReporter = (counts: Counts, error: unknown) => void;

interface CommittedWrite {
  readonly plan: { readonly absolute: string; readonly original: string | undefined };
  readonly retained?: RetainedChange | undefined;
}

interface Progress {
  readonly counts: { -readonly [K in keyof Counts]: Counts[K] };
  firstError?: unknown;
}

function recordFailure(
  progress: Progress,
  field: "pendingCount" | "storeFailureCount" | "reportFailed",
  error: unknown,
): void {
  if (field === "reportFailed") progress.counts.reportFailed = true;
  else progress.counts[field] += 1;
  progress.firstError ??= error;
}

function describeBatch(
  root: string,
  done: readonly CommittedWrite[],
  progress: Progress,
): {
  readonly directories: Map<string, string>;
  readonly receipts: Map<CommittedWrite, CommittedOriginal>;
} {
  const directories = new Map<string, string>();
  const receipts = new Map<CommittedWrite, CommittedOriginal>();
  for (const write of done) {
    const directory = dirname(write.plan.absolute);
    const scope = sha256Hex(JSON.stringify([root, directory]));
    directories.set(scope, directory);
    if (write.retained?.staging === undefined || write.plan.original === undefined) continue;
    try {
      receipts.set(write, {
        ...write.retained.staging(),
        scope,
        contentDigest: sha256Hex(write.plan.original),
      });
    } catch (error) {
      recordFailure(progress, "storeFailureCount", error);
    }
  }
  return { directories, receipts };
}

function discardBatch(
  done: readonly CommittedWrite[],
  receipts: ReadonlyMap<CommittedWrite, CommittedOriginal>,
  progress: Progress,
  cleared: string[],
): void {
  for (const write of done) {
    try {
      if (write.retained?.renameFallback === true)
        progress.counts.renameFallbackCount = (progress.counts.renameFallbackCount ?? 0) + 1;
      write.retained?.discard?.();
      const receipt = receipts.get(write);
      if (receipt !== undefined) cleared.push(receipt.token);
    } catch (error) {
      recordFailure(progress, "pendingCount", error);
    }
  }
}

function recoverPrior(
  writer: WorkspaceWriter,
  store: PatchCleanupStore,
  batch: ReturnType<typeof describeBatch>,
  requireEffect: () => void,
  progress: Progress,
  cleared: string[],
): void {
  if (writer.discardCommitted === undefined) return;
  const current = new Set([...batch.receipts.values()].map(({ token }) => token));
  for (const [scope, directory] of batch.directories) {
    let pending: readonly CommittedOriginal[];
    try {
      pending = store.pending(scope);
    } catch (error) {
      recordFailure(progress, "storeFailureCount", error);
      continue;
    }
    for (const receipt of pending) {
      if (receipt.scope !== scope || current.has(receipt.token)) continue;
      try {
        requireEffect();
        const outcome = writer.discardCommitted(directory, receipt, requireEffect);
        if (outcome === "removed") progress.counts.recoveredCount += 1;
        cleared.push(receipt.token);
      } catch (error) {
        recordFailure(progress, "pendingCount", error);
      }
    }
  }
}

function reportCleanup(progress: Progress, report?: PatchCleanupReporter): Counts | undefined {
  const { firstError, counts } = progress;
  if (
    counts.renameFallbackCount === undefined &&
    counts.pendingCount + counts.storeFailureCount + counts.recoveredCount === 0
  )
    return undefined;
  try {
    // Give the observer a copy so it cannot change the receipt or add private fields.
    report?.({ ...counts }, firstError);
  } catch (error) {
    // The edit is already durable. A failed observer is a separate loss of evidence.
    recordFailure(progress, "reportFailed", error);
  }
  return counts;
}

export function reportPendingTemporary(cause: unknown, report?: PatchCleanupReporter): void {
  reportCleanup(
    { counts: { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 }, firstError: cause },
    report,
  );
}

export function reportPendingAliases(
  done: readonly CommittedWrite[],
  root: string,
  store?: PatchCleanupStore,
  report?: PatchCleanupReporter,
): void {
  const progress: Progress = {
    counts: { pendingCount: 0, recoveredCount: 0, storeFailureCount: 0 },
  };
  // The refused write and any earlier deletion restored in reverse order may each
  // have a locked staging name. A missing proof for one must not lose the others.
  for (let index = done.length - 1; index >= 0; index--) {
    try {
      const pending = done[index]?.retained?.pendingAlias?.();
      if (!pending) continue;
      recordFailure(progress, "pendingCount", pending.cause);
      store?.remember([pending.receipt(root)]);
    } catch (error) {
      recordFailure(progress, "storeFailureCount", error);
    }
  }
  reportCleanup(progress, report);
}

export function recoverPendingAlias(
  scope: string,
  store: PatchCleanupStore,
  discard: (receipt: CommittedOriginal) => "removed" | "absent",
  report: PatchCleanupReporter,
): void {
  const progress: Progress = {
    counts: { pendingCount: 0, recoveredCount: 0, storeFailureCount: 0 },
  };
  const cleared: string[] = [];
  try {
    for (const receipt of store.pending(scope)) {
      if (receipt.scope !== scope) continue;
      try {
        if (discard(receipt) === "removed") progress.counts.recoveredCount += 1;
        cleared.push(receipt.token);
      } catch (error) {
        recordFailure(progress, "pendingCount", error);
      }
    }
    if (cleared.length > 0) store.forget(cleared);
  } catch (error) {
    recordFailure(progress, "storeFailureCount", error);
  }
  reportCleanup(progress, report);
}

/** Record the whole committed batch before the first discard. The writer owns bounded retries.
 * Never enumerate the workspace looking for files with matching names. */
export function discardCommittedWrites(
  root: string,
  writer: WorkspaceWriter,
  done: readonly CommittedWrite[],
  requireEffect: () => void,
  {
    cleanupStore: store,
    onCleanup,
  }: {
    readonly cleanupStore?: PatchCleanupStore | undefined;
    readonly onCleanup?: PatchCleanupReporter | undefined;
  },
): Counts | undefined {
  const progress: Progress = {
    counts: { pendingCount: 0, recoveredCount: 0, storeFailureCount: 0 },
  };
  const batch = describeBatch(root, store === undefined ? [] : done, progress);
  const cleared: string[] = [];
  try {
    if (batch.receipts.size > 0) store?.remember([...batch.receipts.values()]);
  } catch (error) {
    recordFailure(progress, "storeFailureCount", error);
  }
  discardBatch(done, batch.receipts, progress, cleared);
  if (store !== undefined) recoverPrior(writer, store, batch, requireEffect, progress, cleared);
  try {
    if (cleared.length > 0) store?.forget(cleared);
  } catch (error) {
    recordFailure(progress, "storeFailureCount", error);
  }
  return reportCleanup(progress, onCleanup);
}
