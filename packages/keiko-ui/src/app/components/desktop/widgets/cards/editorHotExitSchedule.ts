/**
 * When unsaved editor text goes to the recovery store.
 *
 * The page owns the wait, not the editor component: a component that shows another file or closes
 * takes its timers with it, and the text typed just before was then in no store at all. Every way
 * unsaved text can leave the screen meets here: a pause in typing, a page that ends, reading the
 * file again, and the person giving the text up.
 */
import type { EditorHotExitSnapshotV1 } from "@oscharko-dev/keiko-contracts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { writeEditorHotExitContent } from "../../../../../lib/api";
import { editorHotExitLocatorHash, markEditorHotExitPending } from "./editorHotExitPending";
import {
  deleteEditorHotExitSnapshot,
  readEditorHotExitSnapshot,
  writeEditorHotExitSnapshot,
} from "./editorHotExitStore";

const WRITE_DEBOUNCE_MS = 400;

export interface EditorHotExitDraft {
  readonly snapshot: Omit<EditorHotExitSnapshotV1, "contentHash" | "updatedAt">;
  readonly maxBytes: number | null;
}

interface TextDigest {
  readonly hash: string;
  readonly sizeBytes: number;
}

interface PendingDraft extends EditorHotExitDraft {
  /** Hash and size of the text once the editor knows them; without them the write works them out. */
  readonly digest: TextDigest | null;
  readonly timer: number;
}

const pending = new Map<string, PendingDraft>();

function pendingKey(root: string, path: string): string {
  return `${root}\u0000${path}`;
}

// Recovery storage is a best effort: an outage must neither surface as an unhandled error nor hold
// up editing or saving. What it could not take is still covered by the question before leaving.
function settled(operation: Promise<unknown>): Promise<void> {
  return operation.then(
    () => undefined,
    () => undefined,
  );
}

function takePending(key: string): PendingDraft | undefined {
  const entry = pending.get(key);
  if (entry === undefined) return undefined;
  window.clearTimeout(entry.timer);
  pending.delete(key);
  if (pending.size === 0) setPageEndListeners(false);
  return entry;
}

function digestOf(content: string): TextDigest {
  const bytes = utf8ToBytes(content);
  return { hash: bytesToHex(sha256(bytes)), sizeBytes: bytes.length };
}

/** Ends the wait and gives the snapshot to store, or null for a text that is too large for it. */
function takeSnapshot(key: string): EditorHotExitSnapshotV1 | null {
  const entry = takePending(key);
  if (entry === undefined) return null;
  const { snapshot, maxBytes } = entry;
  const digest = entry.digest ?? digestOf(snapshot.content);
  if (maxBytes !== null && digest.sizeBytes > maxBytes) return null;
  markEditorHotExitPending(editorHotExitLocatorHash(snapshot.workspaceRoot, snapshot.relativePath));
  return { ...snapshot, contentHash: digest.hash, updatedAt: Date.now() };
}

function flush(key: string): Promise<void> {
  const snapshot = takeSnapshot(key);
  return snapshot === null ? Promise.resolve() : settled(writeEditorHotExitSnapshot(snapshot));
}

// A page that ends runs nothing after this handler, and the store first waits for its database. The
// request with the text therefore leaves at once; the ordinary write follows in case the page stays,
// which it does when the person answers the browser's question that way.
function flushAllBeforePageEnds(): void {
  for (const key of pending.keys()) {
    const snapshot = takeSnapshot(key);
    if (snapshot === null) continue;
    void settled(writeEditorHotExitContent(snapshot));
    void settled(writeEditorHotExitSnapshot(snapshot));
  }
}

function setPageEndListeners(listening: boolean): void {
  for (const type of ["beforeunload", "pagehide"]) {
    if (listening) window.addEventListener(type, flushAllBeforePageEnds);
    else window.removeEventListener(type, flushAllBeforePageEnds);
  }
}

/** Stores the text after a short pause; a later call for the same file replaces it. */
export function scheduleEditorHotExitSnapshot(draft: EditorHotExitDraft): void {
  const key = pendingKey(draft.snapshot.workspaceRoot, draft.snapshot.relativePath);
  takePending(key);
  if (pending.size === 0) setPageEndListeners(true);
  const timer = window.setTimeout(() => void flush(key), WRITE_DEBOUNCE_MS);
  pending.set(key, { ...draft, digest: null, timer });
}

/**
 * The editor knows the hash of a text it already handed over. Only a text that still waits takes it:
 * news of the hash neither prolongs the wait nor stores the same text a second time.
 */
export function provideEditorHotExitDigest(
  root: string,
  path: string,
  content: string,
  digest: TextDigest,
): void {
  const key = pendingKey(root, path);
  const entry = pending.get(key);
  if (entry?.snapshot.content === content) pending.set(key, { ...entry, digest });
}

/** The recoverable text of a file, including text that was still waiting to be stored. */
export async function recoverEditorHotExitSnapshot(
  root: string,
  path: string,
): Promise<EditorHotExitSnapshotV1 | null> {
  await flush(pendingKey(root, path));
  return readEditorHotExitSnapshot(root, path);
}

/** The text was saved or given up: nothing of it is stored or offered again. */
export function discardEditorHotExitSnapshot(root: string, path: string): Promise<void> {
  takePending(pendingKey(root, path));
  return settled(deleteEditorHotExitSnapshot(root, path));
}
