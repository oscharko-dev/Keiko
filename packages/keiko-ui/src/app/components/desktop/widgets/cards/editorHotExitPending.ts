/**
 * Which buffers have unsaved text on its way to the recovery store.
 *
 * The store's own index is written last, after the server answered, so a page that ends in between
 * leaves a snapshot nobody would ask for. This mark is set at once, before the text is sent, and goes
 * when the index is written or the text is given up. It holds one hash per file, never a path or text.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";

const PENDING_KEY = "keiko.editor.hotExitPending.v1";
const MAX_PENDING = 256;
const LOCATOR_HASH = /^[a-f0-9]{64}$/u;

export function editorHotExitLocatorHash(root: string, path: string): string {
  return bytesToHex(sha256(utf8ToBytes(`${root}\u0000${path}`)));
}

let storageFailureReported = false;

/** Typing touches the mark again and again; a browser that blocks its storage is told of once. */
function reportStorageFailure(error: unknown): void {
  if (storageFailureReported) return;
  storageFailureReported = true;
  reportClientDiagnostic("[keiko] editor recovery mark could not be kept", {
    errorKind: "unavailable",
    errorEvidence: clientErrorEvidence(error),
  });
}

function pendingHashes(): readonly string[] {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(PENDING_KEY) ?? "[]");
    if (!Array.isArray(stored)) return [];
    return stored.filter((hash): hash is string => LOCATOR_HASH.test(String(hash)));
  } catch (error) {
    // Blocked or damaged browser storage: recovery then relies on the store's index alone.
    reportStorageFailure(error);
    return [];
  }
}

function keepPending(hashes: readonly string[]): void {
  try {
    if (hashes.length === 0) window.localStorage.removeItem(PENDING_KEY);
    else window.localStorage.setItem(PENDING_KEY, JSON.stringify(hashes.slice(-MAX_PENDING)));
  } catch (error) {
    // As above: the mark is an addition to the index, so typing goes on without it.
    reportStorageFailure(error);
  }
}

export function markEditorHotExitPending(hash: string): void {
  const hashes = pendingHashes();
  if (!hashes.includes(hash)) keepPending([...hashes, hash]);
}

export function clearEditorHotExitPending(hash: string): void {
  const hashes = pendingHashes();
  if (hashes.includes(hash)) keepPending(hashes.filter((candidate) => candidate !== hash));
}

export function isEditorHotExitPending(hash: string): boolean {
  return pendingHashes().includes(hash);
}
