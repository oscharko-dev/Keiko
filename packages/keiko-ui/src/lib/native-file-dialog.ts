// Epic #1941 — shared UI client for the native OS file/folder dialog (ADR-0118).
//
// Every Browse surface goes through this module so the outcome handling is uniform: cancellation
// is a non-event, a concurrent dialog (409) and an unsupported platform (501) are typed outcomes
// the caller can render calmly, and unexpected failures become a generic, content-free message.
// Selected paths flow only into the same state the manual path inputs already own — never into
// logs or diagnostics.

import { ApiError, fetchNativeFileDialogCapability, openNativeFileDialog } from "./api";
import type {
  NativeFileDialogCapability,
  NativeFileDialogRequest,
  NativeFileDialogSelection,
} from "./types";

const UNSUPPORTED: NativeFileDialogCapability = { supported: false, modes: [] };

let cachedCapability: NativeFileDialogCapability | undefined;
let pendingCapability: Promise<NativeFileDialogCapability> | undefined;

// An older server answers without `modes`: it opens exactly the three separate dialogs.
function normalizedCapability(capability: NativeFileDialogCapability): NativeFileDialogCapability {
  if (!capability.supported) return UNSUPPORTED;
  if (Array.isArray(capability.modes)) return capability;
  return { supported: true, modes: ["open-file", "open-files", "open-directory"] };
}

// What the BFF host platform can open: whether it has native dialogs at all, and which modes (only
// macOS lists the combined files-and-folders dialog). Success is memoized for the session (platform
// support cannot change under a running BFF); failures are NOT cached so a transient fetch problem
// does not permanently hide the Browse buttons.
export async function nativeFileDialogCapability(): Promise<NativeFileDialogCapability> {
  if (cachedCapability !== undefined) return cachedCapability;
  pendingCapability ??= fetchNativeFileDialogCapability()
    .then((capability) => {
      cachedCapability = normalizedCapability(capability);
      return cachedCapability;
    })
    .catch(() => UNSUPPORTED)
    .finally(() => {
      pendingCapability = undefined;
    });
  return pendingCapability;
}

// Whether the BFF host platform can open native dialogs.
export async function nativeFileDialogSupported(): Promise<boolean> {
  return (await nativeFileDialogCapability()).supported;
}

// Test seam: capability caching is module state, so hermetic tests reset it between cases.
export function resetNativeFileDialogCapabilityCacheForTests(): void {
  cachedCapability = undefined;
  pendingCapability = undefined;
}

export type NativeDialogPickOutcome =
  | {
      readonly kind: "picked";
      readonly paths: readonly string[];
      // #2906 review (comment 3863185762): how many adapter-returned selections the server
      // rejected (denied, missing, wrong kind) and dropped before `paths` reached the browser.
      // Optional (rather than required) so the many single-selection callers whose mode bounds
      // make a nonzero count impossible (`open-file`/`open-directory`: min=max=1, so a rejection
      // there fails the WHOLE request instead of ever reaching a "picked" outcome) don't all need
      // an inert `rejectedCount: 0` on every existing fixture -- only `pickWithNativeDialog`
      // itself sets it, always. Absent is exactly equivalent to 0.
      readonly rejectedCount?: number | undefined;
      // The validated selections with their kind (file or folder), in dialog order. Only the
      // combined files-and-folders mode mixes kinds; `paths` stays the plain list.
      readonly selections?: readonly NativeFileDialogSelection[] | undefined;
    }
  | { readonly kind: "cancelled" }
  | { readonly kind: "busy" }
  | { readonly kind: "unsupported" }
  | {
      readonly kind: "error";
      readonly message: string;
      // The server refused every selection because Keiko may not use that path (#4616).
      readonly denied?: true | undefined;
    };

function lastSeparatorIndex(path: string): number {
  return Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
}

// Parent directory of a native absolute path, handling both platform separators (the browser tier
// has no node:path). Returns the input unchanged when no separator is found past the root.
export function nativeParentDirectory(path: string): string {
  const index = lastSeparatorIndex(path);
  return index > 0 ? path.slice(0, index) : path;
}

// Folds a native multi-file selection into the {shared root, relative files} shape the
// local-knowledge "files" scope expects. Both platform dialogs multi-select within a single
// folder, so the shared parent is the common case; the guard keeps any outlier path whole rather
// than fabricating a wrong relative path.
export function nativePathsToRootAndFiles(paths: readonly string[]): {
  readonly rootPath: string;
  readonly files: readonly string[];
} {
  const first = paths[0];
  if (first === undefined) return { rootPath: "", files: [] };
  const rootPath = nativeParentDirectory(first);
  const prefixLength = rootPath.length;
  const files = paths.map((path) => {
    const next = path.charAt(prefixLength);
    if (!path.startsWith(rootPath) || (next !== "/" && next !== "\\")) return path;
    return path.slice(prefixLength + 1);
  });
  return { rootPath, files };
}

// Opens the native dialog and folds the transport outcomes into a closed, render-ready set.
// Never throws: Browse click handlers must not crash the window over a dialog problem.
export async function pickWithNativeDialog(
  request: NativeFileDialogRequest,
): Promise<NativeDialogPickOutcome> {
  try {
    const response = await openNativeFileDialog(request);
    if (response.cancelled) return { kind: "cancelled" };
    return {
      kind: "picked",
      paths: response.selections.map((selection) => selection.path),
      rejectedCount: response.rejectedSelectionCount,
      selections: response.selections,
    };
  } catch (error) {
    if (error instanceof ApiError) {
      if (error.code === "NATIVE_DIALOG_ALREADY_OPEN") return { kind: "busy" };
      if (error.code === "NATIVE_DIALOG_UNSUPPORTED") return { kind: "unsupported" };
      if (error.code === "NATIVE_DIALOG_SELECTION_DENIED")
        return { kind: "error", message: error.message, denied: true };
      return { kind: "error", message: error.message };
    }
    return { kind: "error", message: "The native dialog request failed." };
  }
}
