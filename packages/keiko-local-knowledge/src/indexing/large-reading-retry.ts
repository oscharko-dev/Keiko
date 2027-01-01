import type {
  CheckpointFingerprint,
  DocumentId,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";

import { insertDiagnosticRow, READ_STARTED_CODE } from "../discovery/persist.js";
import type { KnowledgeStore } from "../store.js";
import { rollBackFailedTransaction } from "../transaction.js";
import { boundedPassageFrontier } from "./bounded-indexing.js";
import { selectExtractionCheckpoint } from "./checkpoint-persist.js";
import { isResumableCheckpoint } from "./checkpoint-resume.js";

export const LARGE_READING_RETRY_LIMIT =
  "large-document retry count exceeded the configured resource policy";

interface Progress {
  readonly kind: "page" | "passage";
  readonly cursor: number;
}

type Reader = Pick<CheckpointFingerprint, "sourceContentHash" | "parserVersion">;

interface ReadingScope {
  readonly store: KnowledgeStore;
  readonly capsuleId: KnowledgeCapsuleId;
  readonly documentId: DocumentId;
  readonly fingerprint: Reader;
}

interface ReadingNote {
  readonly reader: string;
  /** Includes an open start so a process exit needs no last write. */
  readonly starts: number;
  readonly progress?: Progress | undefined;
  readonly passageStart?: number;
}

export type LargeReadingStart =
  | { readonly kind: "cancelled" }
  | { readonly kind: "exhausted"; readonly retryCount: number }
  | {
      readonly kind: "started";
      readonly retryCount: number;
      readonly hadUnfinishedRead: boolean;
      readonly recordProgress: (progress: Progress) => void;
      readonly continueWithPassages: (cursor: number) => void;
      readonly finish: () => Promise<void>;
    };

export type StartedLargeReading = Extract<LargeReadingStart, { kind: "started" }>;

interface StartReadingOptions {
  readonly signal: AbortSignal | undefined;
  readonly resumesAt?: Progress;
  readonly maxRetryCount: number;
  readonly beforeStart?: (retryCount: number) => void;
  readonly prepareLiveStore?: () => void;
}

const READ_NOTE_SCOPE = "WHERE capsule_id = :c AND id = :id AND code = :code";

function noteScope({ capsuleId, documentId }: ReadingScope): {
  c: string;
  id: string;
  code: string;
} {
  return { c: String(capsuleId), id: `${String(documentId)}#read-start`, code: READ_STARTED_CODE };
}

function readerKey({ sourceContentHash, parserVersion }: Reader): string {
  return `${sourceContentHash}:${parserVersion}`;
}

function legacyReaderKey({ sourceContentHash, parserVersion }: Reader): string {
  return readerKey({
    sourceContentHash,
    parserVersion: parserVersion.slice(parserVersion.indexOf("@") + 1),
  });
}

function noteText({ reader, starts, progress, passageStart }: ReadingNote): string {
  const at = progress === undefined ? "none 0" : `${progress.kind} ${String(progress.cursor)}`;
  return `${reader} ${String(starts)} ${at} ${passageStart === undefined ? "" : String(passageStart)}`;
}

function storedProgress(
  kind: string | undefined,
  cursorText: string | undefined,
): Progress | undefined {
  const cursor = Number(cursorText);
  return (kind === "page" || kind === "passage") && Number.isSafeInteger(cursor) && cursor > 0
    ? { kind, cursor }
    : undefined;
}

function legacyCount(scope: ReadingScope): number {
  const { store, capsuleId, documentId, fingerprint } = scope;
  const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
  if (checkpoint === undefined || !isResumableCheckpoint(checkpoint)) return 0;
  if (readerKey(checkpoint.fingerprint) !== readerKey(fingerprint)) return 0;
  // In older stores the checkpoint missed its open start. A cancelled or ended run did not.
  const open = checkpoint.phase === "extracting" || checkpoint.phase === "embedding";
  return checkpoint.retryCount + Number(open);
}

function readNote(scope: ReadingScope): ReadingNote {
  const row = scope.store._internal.db
    .prepare(`SELECT message FROM parser_diagnostics ${READ_NOTE_SCOPE}`)
    .get(noteScope(scope));
  const reader = readerKey(scope.fingerprint);
  if (row === undefined) return { reader, starts: legacyCount(scope) };
  const [storedReader, rawStarts, kind, cursor, passageStart] = String(row.message).split(" ");
  if (storedReader !== reader && storedReader !== legacyReaderKey(scope.fingerprint)) {
    return { reader, starts: 0 };
  }
  const starts = Number(rawStarts);
  if (!Number.isSafeInteger(starts) || starts < 0) {
    throw new Error("the saved large-document retry count is invalid");
  }
  const progress = storedProgress(kind, cursor);
  return {
    reader,
    starts,
    ...(progress === undefined ? {} : { progress }),
    ...(passageStart ? { passageStart: Number(passageStart) } : {}),
  };
}

function verifiedEarlierProgress(scope: ReadingScope, previous: ReadingNote): Progress | undefined {
  const { passageStart, progress } = previous;
  if (passageStart === undefined && progress === undefined) return undefined;
  const { store, capsuleId, documentId } = scope;
  const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
  // A passage start can still carry page credit. It belongs to the same extraction as
  // the vectors, so a different live version cannot redeem either kind of progress.
  if (checkpoint === undefined || readerKey(checkpoint.fingerprint) !== previous.reader) {
    return undefined;
  }
  if (passageStart === undefined || checkpoint.chunkCursor === 0) return progress;
  // Vectors are committed before their reporting checkpoint. Read the actual ordered frontier.
  const cursor = boundedPassageFrontier(store, capsuleId, documentId);
  return cursor > passageStart ? { kind: "passage", cursor } : progress;
}

function resumesBeyond(progress: Progress | undefined, resumesAt: Progress | undefined): boolean {
  if (resumesAt === undefined || progress === undefined) return false;
  if (progress.kind === "page" && resumesAt.kind === "passage") return true;
  return progress.kind === resumesAt.kind && resumesAt.cursor >= progress.cursor;
}

function projectCount({ store, capsuleId, documentId }: ReadingScope, count: number): void {
  // The live checkpoint can still describe the previous text during a replacement. Its retry
  // field reports the one count for this document, including the reset for a changed reader.
  store._internal.db
    .prepare(
      "UPDATE extraction_checkpoints SET retry_count = :count " +
        "WHERE capsule_id = :c AND document_id = :d",
    )
    .run({
      count,
      c: String(capsuleId),
      d: String(documentId),
    });
}

// Delete and insert in one transaction. If a count cannot be written the previous note stays put.
function writeNote(
  scope: ReadingScope,
  note: ReadingNote | undefined,
  count: number,
  prepareLiveStore?: () => void,
): void {
  const { db, now } = scope.store._internal;
  const keys = noteScope(scope);
  db.exec("BEGIN");
  try {
    prepareLiveStore?.();
    db.prepare(`DELETE FROM parser_diagnostics ${READ_NOTE_SCOPE}`).run(keys);
    if (note !== undefined) {
      insertDiagnosticRow(db, {
        id: keys.id,
        capsuleId: scope.capsuleId,
        createdAt: now(),
        diagnostic: {
          documentId: scope.documentId,
          severity: "info",
          code: READ_STARTED_CODE,
          message: noteText(note),
        },
      });
    }
    projectCount(scope, count);
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
}

function hasOpenCheckpoint(scope: ReadingScope): boolean {
  const { store, capsuleId, documentId } = scope;
  const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
  return checkpoint?.phase === "extracting" || checkpoint?.phase === "embedding";
}

function finishPausedReading(scope: ReadingScope, previous: ReadingNote): void {
  // The reader can write its last checkpoint while unwinding after the synchronous refund.
  if (previous.starts === 0 && !hasOpenCheckpoint(scope)) {
    writeNote(scope, undefined, 0);
  } else {
    projectCount(scope, previous.starts);
  }
}

function finishReadingNormally(scope: ReadingScope, reader: string): void {
  const cleared = hasOpenCheckpoint(scope) ? { reader, starts: 0 } : undefined;
  writeNote(scope, cleared, 0);
}

function ongoingRead(
  scope: ReadingScope,
  previous: ReadingNote,
  running: ReadingNote,
  options: StartReadingOptions,
): StartedLargeReading {
  const { signal, resumesAt } = options;
  let pause: Promise<void> | undefined;
  let note = running;
  const updateNote = (next: ReadingNote): void => {
    scope.store._internal.db
      .prepare(`UPDATE parser_diagnostics SET message = :message ${READ_NOTE_SCOPE}`)
      .run({ message: noteText(next), ...noteScope(scope) });
    note = next;
  };
  const restoreAtAbort = (): void => {
    // The write happens synchronously. A failed refund rejects this read after it unwinds.
    pause ??= new Promise<void>((resolve) => {
      writeNote(scope, previous, previous.starts);
      resolve();
    });
    void pause.catch(() => undefined);
  };
  signal?.addEventListener("abort", restoreAtAbort, { once: true });
  if (signal?.aborted === true) restoreAtAbort();
  return {
    kind: "started",
    retryCount: running.starts - 1,
    hadUnfinishedRead: previous.starts > 0,
    recordProgress: (progress): void => {
      if (pause !== undefined) return;
      if (progress.cursor <= (resumesAt?.kind === progress.kind ? resumesAt.cursor : 0)) return;
      // The caller supplies live progress. The next reader must still prove it will use it.
      updateNote({ ...note, progress });
    },
    continueWithPassages: (cursor): void => {
      if (pause === undefined) updateNote({ ...note, passageStart: cursor });
    },
    finish: async (): Promise<void> => {
      signal?.removeEventListener("abort", restoreAtAbort);
      if (signal?.aborted === true) {
        restoreAtAbort();
        await pause;
        finishPausedReading(scope, previous);
      } else {
        finishReadingNormally(scope, running.reader);
      }
    },
  };
}

export function startLargeReading(
  scope: ReadingScope,
  options: StartReadingOptions,
): LargeReadingStart {
  if (options.signal?.aborted) return { kind: "cancelled" };
  const previous = readNote(scope);
  const progress = verifiedEarlierProgress(scope, previous);
  const earlier = resumesBeyond(progress, options.resumesAt) ? 0 : previous.starts;
  if (earlier > options.maxRetryCount) {
    projectCount(scope, earlier);
    return { kind: "exhausted", retryCount: earlier };
  }
  options.beforeStart?.(earlier);
  if (options.signal?.aborted) return { kind: "cancelled" };
  const running: ReadingNote = {
    reader: previous.reader,
    starts: earlier + 1,
    ...(options.resumesAt?.kind === "passage" ? { passageStart: options.resumesAt.cursor } : {}),
  };
  // Freeze credit proved from the previous run. A later pause must not add its own progress.
  const previousCount = {
    reader: previous.reader,
    starts: previous.starts,
    progress,
  };
  writeNote(scope, running, earlier, options.prepareLiveStore);
  return ongoingRead(scope, previousCount, running, options);
}
