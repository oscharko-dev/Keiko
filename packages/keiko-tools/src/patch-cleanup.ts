import { basename, dirname, join, relative, sep } from "node:path";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { PatchApplyResult } from "./types.js";
import type { CommittedOriginal, RetainedChange, WorkspaceWriter } from "./writer.js";

/** Private local recovery state. writePid distinguishes a prepared write (positive)
 * from an original (zero). The pid only reconstructs the reserved name. */
export interface WindowsPatchIntent {
  readonly token: string;
  readonly scope: string;
  readonly root: string;
  readonly target: string;
  readonly writePid: number;
  readonly identityDigest: string;
  readonly pairDigest: string;
  readonly byteCount: number;
  readonly otherByteCount: number;
}

interface WindowsPatchJournal {
  /** Commits and flushes before the first link, then owns a synchronous claim across rollback. */
  readonly run: (
    records: readonly WindowsPatchIntent[],
    publish: (afterDurableCommit: (effect: () => void) => void) => void,
    /** A refused publication whose records could not be revoked. Never replaces its error. */
    revocationFailed?: (error: unknown) => void,
  ) => void;
  readonly legacy: (scope: string, visit: () => void) => void;
  /** Re-read under the same claim. Only a true result forgets the exact row. */
  readonly claim: (
    scope: string | undefined,
    visit: (
      record: WindowsPatchIntent,
      valid: boolean,
      committed: CommittedOriginal | undefined,
    ) => boolean,
    workspaceRoot?: string,
  ) => void;
}

/** The trusted host keeps distinct scopes for committed originals and failed staging pairs. */
export interface PatchCleanupStore {
  readonly windows?: WindowsPatchJournal;
  readonly remember: (receipts: readonly CommittedOriginal[]) => void;
  readonly pending: (scope: string) => readonly CommittedOriginal[];
  readonly forget: (tokens: readonly string[]) => void;
}

type Counts = NonNullable<PatchApplyResult["cleanup"]>;
// The optional basename is private UI detail for the exact authorized target. Never log it.
// Only "original" names the person's own content that no restoration put back, by its path in the
// workspace; every other name is a leftover beside an intact file.
export type PatchCleanupReporter = (
  counts: Counts,
  error: unknown,
  reservedName?: string,
  reason?: CleanupNameReason,
  // Ids of the .keiko-remove names a sweep could not remove, so the Activity Log can name each.
  retainedCopyIds?: readonly string[],
) => void;
export type CleanupNameReason = "held" | "unproven" | "original";

interface CommittedWrite {
  readonly plan: { readonly absolute: string; readonly original: string | undefined };
  readonly retained?: RetainedChange | undefined;
}

interface Progress {
  readonly counts: { -readonly [K in keyof Counts]: Counts[K] };
  firstError?: unknown;
  reservedName?: string;
  blockingName?: string;
  reason?: CleanupNameReason;
  retainedCopyIds?: string[];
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
  needsDurableReceipt = false,
): void {
  for (const write of done) {
    try {
      countRenameFallback(progress, write.retained);
      const receipt = receipts.get(write);
      if (receipt === undefined && needsDurableReceipt && hasStagedOriginal(write)) continue;
      write.retained?.discard?.();
      if (receipt !== undefined) cleared.push(receipt.token);
    } catch (error) {
      recordFailure(progress, "pendingCount", error);
      namePendingCreation(progress, write.retained);
    }
  }
}

function hasStagedOriginal(write: CommittedWrite): boolean {
  return write.retained?.staging !== undefined;
}

function countRenameFallback(progress: Progress, retained?: RetainedChange): void {
  if (retained?.renameFallback === true)
    progress.counts.renameFallbackCount = (progress.counts.renameFallbackCount ?? 0) + 1;
}

function recordPendingCreation(progress: Progress, retained?: RetainedChange): void {
  const cause = namePendingCreation(progress, retained);
  if (cause !== undefined) recordFailure(progress, "pendingCount", cause);
}
function namePendingCreation(progress: Progress, retained?: RetainedChange): unknown {
  const pending = retained?.pendingCreation?.();
  if (!pending) return undefined;
  setPendingName(progress, pending.name, pending.cause);
  return pending.cause;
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
    if (progress.retainedCopyIds !== undefined)
      report?.({ ...counts }, firstError, undefined, undefined, [...progress.retainedCopyIds]);
    else if (progress.reservedName === undefined) report?.({ ...counts }, firstError);
    else report?.({ ...counts }, firstError, progress.reservedName, progress.reason);
  } catch (error) {
    // The edit is already durable. A failed observer is a separate loss of evidence.
    recordFailure(progress, "reportFailed", error);
  }
  return counts;
}

export function storeFailureReporter(
  report?: PatchCleanupReporter,
): (error: unknown) => Counts | undefined {
  return (error): Counts | undefined => {
    const counts = { pendingCount: 0, recoveredCount: 0, storeFailureCount: 1 };
    return reportCleanup({ counts, firstError: error }, report);
  };
}

export function reportPendingTemporary(
  cause: unknown,
  report?: PatchCleanupReporter,
  reservedName?: string,
): void {
  reportCleanup(
    {
      counts: { pendingCount: 1, recoveredCount: 0, storeFailureCount: 0 },
      firstError: cause,
      ...(reservedName ? { reservedName, reason: cleanupReason(cause) } : {}),
    },
    report,
  );
}

export function reportPendingAliases(
  done: readonly CommittedWrite[],
  root: string,
  store?: PatchCleanupStore,
  report?: PatchCleanupReporter,
  incomplete = false,
): void {
  const progress: Progress = {
    counts: { pendingCount: 0, recoveredCount: 0, storeFailureCount: 0 },
  };
  // The refused write and any earlier deletion restored in reverse order may each
  // have a locked staging name. A missing proof for one must not lose the others.
  for (let index = done.length - 1; index >= 0; index--) {
    try {
      const owner = done[index]?.retained;
      recordPendingCreation(progress, owner);
      const pending = owner?.pendingAlias?.();
      if (!pending) {
        if (incomplete) reportRetainedOriginal(progress, root, done[index]);
        continue;
      }
      recordFailure(progress, "pendingCount", pending.cause);
      if (store) rememberPendingAlias(store, pending.receipt(root), pending.cause, progress);
    } catch (error) {
      recordFailure(progress, "storeFailureCount", error);
    }
  }
  reportCleanup(progress, report);
}

function rememberPendingAlias(
  store: PatchCleanupStore,
  receipt: CommittedOriginal,
  cause: unknown,
  progress: Progress,
): void {
  if (store.windows !== undefined)
    setPendingName(progress, ".keiko-remove." + receipt.token + ".tmp", cause);
  store.remember([receipt]);
}

function reportRetainedOriginal(progress: Progress, root: string, write?: CommittedWrite): void {
  const kept = write?.retained?.kept?.();
  // Every other file of the batch is back under its own name; only this one still needs the person.
  if (write === undefined || kept === undefined) return;
  if (kept.restored) {
    const cause = new Error("temporary name left beside a restored original");
    recordFailure(progress, "pendingCount", cause);
    setPendingName(progress, basename(kept.path), cause);
    return;
  }
  recordFailure(progress, "pendingCount", new Error("original retained after incomplete rollback"));
  // The writer works below the real path of a linked root; the person knows the planned one.
  const path = join(dirname(write.plan.absolute), basename(kept.path));
  progress.reservedName = relative(root, path).split(sep).join("/");
  progress.reason = "original";
}

function setPendingName(progress: Progress, name: string, cause: unknown): void {
  progress.reservedName ??= name;
  progress.reason ??= cleanupReason(cause);
}

function cleanupReason(cause: unknown): "held" | "unproven" {
  return cause instanceof Error && "code" in cause && cause.code === "EBUSY" ? "held" : "unproven";
}

// Only a well-formed id may go to the log.
function noteRetainedCopy(
  progress: Progress,
  record: WindowsPatchIntent,
  nameOf: (record: WindowsPatchIntent) => string | undefined,
): void {
  if (record.writePid !== 0 || nameOf(record) === undefined) return;
  progress.retainedCopyIds ??= [];
  progress.retainedCopyIds.push(record.token);
}

export function recoverWindowsRecords(
  store: PatchCleanupStore,
  scope: string | undefined,
  inspect: (
    record: WindowsPatchIntent,
    valid: boolean,
    committed: CommittedOriginal | undefined,
  ) => "removed" | "absent",
  nameOf: (record: WindowsPatchIntent) => string | undefined,
  report: PatchCleanupReporter,
  workspaceRoot?: string,
  blocksTarget?: (record: WindowsPatchIntent) => boolean,
): string | undefined {
  const progress: Progress = {
    counts: { pendingCount: 0, recoveredCount: 0, storeFailureCount: 0 },
  };
  try {
    store.windows?.claim(
      scope,
      (record, valid, committed) => {
        try {
          if (inspect(record, valid, committed) === "removed") progress.counts.recoveredCount++;
          return true;
        } catch (error) {
          recordFailure(progress, "pendingCount", error);
          if (scope === undefined) noteRetainedCopy(progress, record, nameOf);
          else {
            const name = nameOf(record);
            if (name !== undefined) {
              setPendingName(progress, name, error);
              if (blocksTarget?.(record) ?? true) progress.blockingName ??= name;
            }
          }
          return false;
        }
      },
      workspaceRoot,
    );
  } catch (error) {
    recordFailure(progress, "storeFailureCount", error);
  }
  reportCleanup(progress, report);
  return progress.blockingName;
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
    const visit = (): void => {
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
    };
    if (store.windows && process.platform === "win32") store.windows.legacy(scope, visit);
    else visit();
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
  afterReceipt?: (finish: () => Counts | undefined) => void,
): Counts | undefined {
  const progress: Progress = {
    counts: { pendingCount: 0, recoveredCount: 0, storeFailureCount: 0 },
  };
  const batch = describeBatch(root, store === undefined ? [] : done, progress);
  let receipts: ReadonlyMap<CommittedWrite, CommittedOriginal> = batch.receipts;
  try {
    if (receipts.size > 0) store?.remember([...receipts.values()]);
  } catch (error) {
    recordFailure(progress, "storeFailureCount", error);
    receipts = new Map();
  }
  const finish = (): Counts | undefined => {
    const cleared: string[] = [];
    discardBatch(done, receipts, progress, cleared, afterReceipt !== undefined);
    if (store !== undefined) recoverPrior(writer, store, batch, requireEffect, progress, cleared);
    try {
      if (cleared.length > 0) store?.forget(cleared);
    } catch (error) {
      recordFailure(progress, "storeFailureCount", error);
    }
    return reportCleanup(progress, onCleanup);
  };
  if (afterReceipt === undefined) return finish();
  afterReceipt(finish);
  return undefined;
}
