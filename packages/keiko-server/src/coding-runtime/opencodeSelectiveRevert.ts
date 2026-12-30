import { createHash } from "node:crypto";
import {
  applyPatch,
  inspectPatch,
  invertPatch,
  type PatchInspectionFile,
} from "@oscharko-dev/keiko-tools";
import { detectWorkspaceAt } from "@oscharko-dev/keiko-workspace";
import type { OpenCodeV2FileDiff } from "./opencodeV2HttpClient.js";
import { fileSignatureSync } from "./opencodeRevertGuard.js";

/** Only held in memory while this run has a pending Restore. */
export interface SelectiveRevert {
  readonly undo: string;
  readonly restore: string;
  readonly expected: ReadonlyMap<string, string>;
}

function signature(content: string | null | undefined): string {
  return content === undefined || content === null
    ? "absent"
    : `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

function matchesStart(file: PatchInspectionFile, start: string | undefined): boolean {
  return (
    start === undefined || start === "unverifiable" || start === signature(file.outcome.content)
  );
}

function inspectedFile(
  workspace: ReturnType<typeof detectWorkspaceAt>,
  undo: string,
  path: string,
  proven: string | undefined,
): PatchInspectionFile | undefined {
  const { validation, files } = inspectPatch(workspace, undo);
  if (!validation.ok || files?.length !== 1) return undefined;
  const file = files[0];
  if (
    file?.change.path !== path ||
    file.byteOrderMark === "signature" ||
    signature(file.original) !== proven
  )
    return undefined;
  return file;
}

/** A hunk never supplies authority for a second path. Even a well-formed patch is
 * refused unless it reconstructs the proven native-edit preimage byte for byte. */
export function selectiveRevert(
  root: string,
  diffs: readonly OpenCodeV2FileDiff[],
  proven: ReadonlyMap<string, string>,
  starts: ReadonlyMap<string, string> | undefined,
  optedIn: readonly string[],
): SelectiveRevert | undefined {
  const workspace = detectWorkspaceAt(root, undefined, { scanSourceFilesForLanguages: false });
  const patches: string[] = [];
  const expected = new Map<string, string>();
  for (const diff of diffs) {
    if (!diff.patch || expected.has(diff.file)) return undefined;
    const undo = invertPatch(diff.patch);
    const file = inspectedFile(workspace, undo, diff.file, proven.get(diff.file));
    if (file === undefined) return undefined;
    if (!optedIn.includes(diff.file) && !matchesStart(file, starts?.get(diff.file)))
      return undefined;
    expected.set(diff.file, signature(file.outcome.content));
    patches.push(undo.replace(/\n$/u, ""));
  }
  const undo = patches.join("\n") + "\n";
  if (expected.size !== proven.size || [...proven.keys()].some((path) => !expected.has(path)))
    return undefined;
  const restore = invertPatch(undo);
  return { undo, restore, expected };
}

/** Run synchronously inside the native write gate after the history-only request.
 * The patch writer rechecks workspace containment and rolls a failed batch back. */
export function writeSelection(
  root: string,
  diff: string,
  before: ReadonlyMap<string, string>,
): void {
  const workspace = detectWorkspaceAt(root, undefined, { scanSourceFilesForLanguages: false });
  const { validation, files } = inspectPatch(workspace, diff);
  if (
    !validation.ok ||
    files?.length !== before.size ||
    !files.every(
      ({ change, original }) =>
        before.get(change.path) === signature(original) &&
        fileSignatureSync(root, change.path) === before.get(change.path),
    )
  ) {
    throw new Error("undo-selection-changed");
  }
  let admitted = false;
  applyPatch(workspace, diff, {
    applyEnabled: true,
    signal: new AbortController().signal,
    beforeEffect: () => {
      // The writer has now read its sources. Bind the batch to the witnesses
      // before its first effect. Later hooks may see our own earlier writes.
      admitted ||= [...before].every(
        ([path, expected]) => fileSignatureSync(root, path) === expected,
      );
      return admitted;
    },
  });
}
