import type {
  EditorHotExitIndexRecordV2,
  EditorHotExitSnapshotV1,
} from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_HOT_EXIT_INDEX_SCHEMA_VERSION,
  EDITOR_HOT_EXIT_SCHEMA_VERSION,
  EDITOR_HOT_EXIT_TTL_MS,
  isEditorHotExitIndexRecordV2,
} from "@oscharko-dev/keiko-contracts/runtime/editor-hot-exit";
import {
  deleteEditorHotExitContent,
  readEditorHotExitContent,
  writeEditorHotExitContent,
} from "../../../../../lib/api";
import {
  clearEditorHotExitPending,
  editorHotExitLocatorHash,
  isEditorHotExitPending,
} from "./editorHotExitPending";

const DB_NAME = "keiko-editor-hot-exit";
const DB_VERSION = 2;
const STORE_NAME = "snapshots";
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const PRUNE_MIN_INTERVAL_MS = 30_000;
const PRUNE_BYTE_BUDGET = 1 * 1024 * 1024;

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = (): void => resolve(request.result);
    request.onerror = (): void => reject(request.error ?? new Error("IndexedDB request failed."));
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = (): void => resolve();
    tx.onerror = (): void => reject(tx.error ?? new Error("IndexedDB transaction failed."));
    tx.onabort = (): void => reject(tx.error ?? new Error("IndexedDB transaction aborted."));
  });
}

let cachedIndexedDb: IDBFactory | undefined;
let cachedDb: IDBDatabase | null = null;
let cachedDbPromise: Promise<IDBDatabase | null> | null = null;
let lastPruneAt = 0;
let bytesSinceLastPrune = 0;
let forceNextPrune = false;
let localClock: () => number = (): number => Date.now();

export function setEditorHotExitLocalClockForTests(clock: (() => number) | null): void {
  localClock = clock ?? ((): number => Date.now());
}

function resetCachedDb(): void {
  const db = cachedDb;
  cachedDb = null;
  cachedDbPromise = null;
  cachedIndexedDb = undefined;
  lastPruneAt = 0;
  bytesSinceLastPrune = 0;
  forceNextPrune = false;
  try {
    db?.close();
  } catch {
    // closing a stale or already-closed IDB connection is best-effort cleanup
  }
}

async function openDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") {
    resetCachedDb();
    return null;
  }
  if (cachedIndexedDb !== indexedDB) {
    resetCachedDb();
    cachedIndexedDb = indexedDB;
  }
  if (cachedDb !== null) return cachedDb;
  if (cachedDbPromise !== null) return cachedDbPromise;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = (): void => {
      const db = request.result;
      if (db.objectStoreNames.contains(STORE_NAME)) db.deleteObjectStore(STORE_NAME);
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = (): void => {
      const db = request.result;
      db.onversionchange = (): void => {
        if (cachedDb === db) resetCachedDb();
      };
      cachedDb = db;
      resolve(db);
    };
    request.onerror = (): void => reject(request.error ?? new Error("IndexedDB open failed."));
  }).catch((): null => null);
  cachedDbPromise = opening;
  const db = await opening;
  if (db === null && cachedDbPromise === opening) cachedDbPromise = null;
  return db;
}

function chargedBytes(record: EditorHotExitIndexRecordV2): number {
  return record.contentSizeBytes;
}

async function deleteLocalIndexRecord(db: IDBDatabase, hash: string): Promise<void> {
  const tx = db.transaction(STORE_NAME, "readwrite");
  tx.objectStore(STORE_NAME).delete(hash);
  await txDone(tx);
  clearEditorHotExitPending(hash);
}

function recordExpired(
  record: EditorHotExitIndexRecordV2,
  now: number,
  ttlMs = EDITOR_HOT_EXIT_TTL_MS,
): boolean {
  return recordTtlBasis(record) + ttlMs < now;
}

function recordTtlBasis(record: EditorHotExitIndexRecordV2): number {
  return record.serverReceivedAt ?? record.updatedAt;
}

// All writes and deletes are funnelled through one promise chain so a delete dispatched after a
// write runs after it, never concurrently. This closes the discard/in-flight-write race: when an
// explicit Discard deletes a snapshot while the editor's dirty-write effect still has a write in
// flight for the same key, serialization guarantees the delete is the last word and the discarded
// buffer is not resurrected. Reads are not serialized — they never mutate, and one stalled request
// must not keep another file from opening. A read only honours a deletion of its own file.
let storeMutationQueue: Promise<unknown> = Promise.resolve();

/** The files whose last queued change is a deletion, each with that deletion's own mark. */
const queuedDeletions = new Map<string, symbol>();

function serializeMutation<T>(op: () => Promise<T>): Promise<T> {
  const run = storeMutationQueue.then(op, op);
  storeMutationQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function allRecords(db: IDBDatabase): Promise<EditorHotExitIndexRecordV2[]> {
  const tx = db.transaction(STORE_NAME, "readonly");
  const raw = await requestToPromise<unknown[]>(tx.objectStore(STORE_NAME).getAll());
  await txDone(tx);
  return raw.filter(isEditorHotExitIndexRecordV2);
}

async function prune(
  db: IDBDatabase,
  now: number,
  incoming: EditorHotExitIndexRecordV2 | null = null,
): Promise<void> {
  const records = await allRecords(db);
  const expired = records.filter((record) => recordExpired(record, now));
  if (expired.length > 0) {
    const tx = db.transaction(STORE_NAME, "readwrite");
    for (const record of expired) tx.objectStore(STORE_NAME).delete(record.locatorHash);
    await txDone(tx);
  }
  // The caller writes `incoming` immediately after this prune resolves. Its same-key predecessor
  // (if any) is about to be overwritten, so it must not be double-counted, and the new snapshot's
  // own bytes must be reserved against the quota — otherwise the post-write total can exceed the
  // cap by up to one full snapshot.
  const incomingKey = incoming?.locatorHash ?? null;
  const fresh = records
    .filter((record) => !recordExpired(record, now))
    .filter((record) => record.locatorHash !== incomingKey)
    .sort((left, right) => recordTtlBasis(left) - recordTtlBasis(right));
  let total =
    (incoming === null ? 0 : chargedBytes(incoming)) +
    fresh.reduce((sum, record) => sum + chargedBytes(record), 0);
  if (total <= MAX_TOTAL_BYTES) return;
  const tx = db.transaction(STORE_NAME, "readwrite");
  for (const record of fresh) {
    if (total <= MAX_TOTAL_BYTES) break;
    tx.objectStore(STORE_NAME).delete(record.locatorHash);
    total -= chargedBytes(record);
  }
  await txDone(tx);
}

function shouldPrune(now: number, incomingBytes: number): boolean {
  return (
    forceNextPrune ||
    lastPruneAt === 0 ||
    now - lastPruneAt >= PRUNE_MIN_INTERVAL_MS ||
    bytesSinceLastPrune + incomingBytes >= PRUNE_BYTE_BUDGET ||
    incomingBytes >= PRUNE_BYTE_BUDGET
  );
}

async function pruneIfNeeded(db: IDBDatabase, record: EditorHotExitIndexRecordV2): Promise<void> {
  const incomingBytes = chargedBytes(record);
  const pruneAttemptedAt = localClock();
  if (!shouldPrune(pruneAttemptedAt, incomingBytes)) {
    bytesSinceLastPrune += incomingBytes;
    return;
  }
  await prune(db, pruneAttemptedAt, record);
  lastPruneAt = pruneAttemptedAt;
  bytesSinceLastPrune = 0;
  forceNextPrune = incomingBytes >= MAX_TOTAL_BYTES;
}

/** The file's index record; a damaged one is removed and counts as none. */
async function localIndexRecord(
  db: IDBDatabase,
  hash: string,
): Promise<EditorHotExitIndexRecordV2 | null> {
  const tx = db.transaction(STORE_NAME, "readonly");
  const raw = await requestToPromise<unknown>(tx.objectStore(STORE_NAME).get(hash));
  await txDone(tx);
  if (isEditorHotExitIndexRecordV2(raw)) return raw;
  if (raw !== undefined) await deleteLocalIndexRecord(db, hash);
  return null;
}

export async function readEditorHotExitSnapshot(
  workspaceRoot: string,
  relativePath: string,
  now = localClock(),
): Promise<EditorHotExitSnapshotV1 | null> {
  const hash = editorHotExitLocatorHash(workspaceRoot, relativePath);
  // A deletion that was asked for first counts, also while it waits behind a running write.
  if (queuedDeletions.has(hash)) return null;
  const db = await openDb();
  if (db === null) return null;
  const record = await localIndexRecord(db, hash);
  // Without an index the server is asked only for text that was on its way when the page ended.
  if (record === null && !isEditorHotExitPending(hash)) return null;
  if (record !== null && recordExpired(record, now)) {
    await deleteEditorHotExitSnapshot(workspaceRoot, relativePath);
    return null;
  }
  return storedSnapshot(workspaceRoot, relativePath, record);
}

async function storedSnapshot(
  workspaceRoot: string,
  relativePath: string,
  record: EditorHotExitIndexRecordV2 | null,
): Promise<EditorHotExitSnapshotV1 | null> {
  const response = await readEditorHotExitContent({
    workspaceRoot,
    relativePath,
    ...(record === null ? {} : { snapshotRef: record.snapshotRef }),
  });
  if (!response.found || response.snapshot === undefined) {
    await deleteEditorHotExitSnapshot(workspaceRoot, relativePath);
    return null;
  }
  return {
    schemaVersion: EDITOR_HOT_EXIT_SCHEMA_VERSION,
    workspaceRoot,
    relativePath,
    content: response.snapshot.content,
    baseVersion: response.snapshot.baseVersion,
    contentHash: response.snapshot.contentHash,
    savedContentHash: response.snapshot.savedContentHash,
    updatedAt: response.snapshot.updatedAt,
    paneId: response.snapshot.paneId,
    windowId: response.snapshot.windowId,
  };
}

export async function writeEditorHotExitSnapshot(snapshot: EditorHotExitSnapshotV1): Promise<void> {
  if (snapshot.schemaVersion !== EDITOR_HOT_EXIT_SCHEMA_VERSION) return;
  const hash = editorHotExitLocatorHash(snapshot.workspaceRoot, snapshot.relativePath);
  queuedDeletions.delete(hash);
  return serializeMutation(async () => {
    const db = await openDb();
    if (db === null) return;
    const stored = await writeEditorHotExitContent(snapshot);
    if (stored.suppressed === true) {
      await deleteLocalIndexRecord(db, hash);
      forceNextPrune = true;
      return;
    }
    const record: EditorHotExitIndexRecordV2 = {
      schemaVersion: EDITOR_HOT_EXIT_INDEX_SCHEMA_VERSION,
      locatorHash: hash,
      snapshotRef: stored.snapshotRef,
      baseVersion: snapshot.baseVersion,
      contentHash: snapshot.contentHash,
      savedContentHash: snapshot.savedContentHash,
      contentSizeBytes: stored.contentSizeBytes,
      updatedAt: snapshot.updatedAt,
      serverReceivedAt: stored.serverReceivedAt,
      paneId: snapshot.paneId,
      windowId: snapshot.windowId,
    };
    await pruneIfNeeded(db, record);
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record, hash);
    await txDone(tx);
    clearEditorHotExitPending(hash);
  });
}

export async function deleteEditorHotExitSnapshot(
  workspaceRoot: string,
  relativePath: string,
): Promise<void> {
  const hash = editorHotExitLocatorHash(workspaceRoot, relativePath);
  const mark = Symbol(hash);
  queuedDeletions.set(hash, mark);
  return serializeMutation(async () => {
    const db = await openDb();
    if (db === null) return;
    const record = await localIndexRecord(db, hash);
    let remoteDeleteError: unknown;
    if (record !== null || isEditorHotExitPending(hash)) {
      try {
        await deleteEditorHotExitContent({
          workspaceRoot,
          relativePath,
          ...(record === null ? {} : { snapshotRef: record.snapshotRef }),
        });
      } catch (error) {
        remoteDeleteError = error;
      }
    }
    await deleteLocalIndexRecord(db, hash);
    if (remoteDeleteError !== undefined) throw remoteDeleteError;
  }).finally(() => {
    if (queuedDeletions.get(hash) === mark) queuedDeletions.delete(hash);
  });
}
