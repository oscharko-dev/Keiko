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
  readonly plans: ReadonlyMap<string, FileRevertPlan>;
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

/** One file's way back and forth, each proven to reconstruct the content it names. */
export interface FileRevertPlan {
  readonly undo: string;
  readonly restore: string;
  /** What the undo leaves in the file. */
  readonly expected: string;
  /** The turn saw the file's start itself; otherwise only the patch claims what the start was. */
  readonly startProven: boolean;
  /** What the patch says of the file's kind. A link or an executable is `special`. */
  readonly kind: "regular" | "special" | "unstated";
}

const PATCH_MODE = /^(?:old mode|new mode|new file mode|deleted file mode) (\d+)$/gmu;

function patchKind(patch: string): FileRevertPlan["kind"] {
  const modes = [...(patch.split(/^@@ /mu)[0] ?? "").matchAll(PATCH_MODE)].map(([, mode]) => mode);
  if (modes.length === 0) return "unstated";
  return modes.every((mode) => mode === "100644") ? "regular" : "special";
}

/**
 * The patch that may finish a cut-off write of this file, if one may. The patch carries text only:
 * content whose start nobody saw, a link and the executable bit would come back wrong, and a file it
 * has to create has no mode of its own to keep.
 */
export function finishingPatch(
  plan: FileRevertPlan | undefined,
  action: "undo" | "restore",
  before: string,
): string | undefined {
  if (plan === undefined || !plan.startProven || plan.kind === "special") return undefined;
  if (before === "absent" && plan.kind !== "regular") return undefined;
  return action === "undo" ? plan.undo : plan.restore;
}

function fileRevertPlan(
  workspace: ReturnType<typeof detectWorkspaceAt>,
  diff: OpenCodeV2FileDiff,
  proven: ReadonlyMap<string, string>,
  start: string | undefined,
): FileRevertPlan | undefined {
  if (!diff.patch) return undefined;
  const undo = invertPatch(diff.patch);
  const file = inspectedFile(workspace, undo, diff.file, proven.get(diff.file));
  if (file === undefined || !matchesStart(file, start)) return undefined;
  return {
    undo,
    restore: invertPatch(undo),
    expected: signature(file.outcome.content),
    startProven: start !== undefined && start !== "unverifiable",
    kind: patchKind(diff.patch),
  };
}

/**
 * The plans of the files whose patch proves one. A file without (a binary one, one too large) is
 * left out: nobody can finish its undo from a patch.
 */
export function fileRevertPlans(
  root: string,
  diffs: readonly OpenCodeV2FileDiff[],
  proven: ReadonlyMap<string, string>,
  starts: ReadonlyMap<string, string> | undefined,
  optedIn: readonly string[] = [],
): ReadonlyMap<string, FileRevertPlan> {
  const workspace = detectWorkspaceAt(root, undefined, { scanSourceFilesForLanguages: false });
  const plans = new Map<string, FileRevertPlan>();
  for (const diff of diffs) {
    const start = optedIn.includes(diff.file) ? undefined : starts?.get(diff.file);
    const plan = fileRevertPlan(workspace, diff, proven, start);
    if (plan !== undefined) plans.set(diff.file, plan);
  }
  return plans;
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
  const plans = fileRevertPlans(root, diffs, proven, starts, optedIn);
  // Every diff has its own plan, and every proven file is among them.
  if (plans.size !== diffs.length || plans.size !== proven.size) return undefined;
  const undo = [...plans.values()].map((plan) => plan.undo.replace(/\n$/u, "")).join("\n") + "\n";
  return {
    undo,
    restore: invertPatch(undo),
    expected: new Map([...plans].map(([path, { expected }]) => [path, expected])),
    plans,
  };
}

/** Run synchronously inside the native write gate after the history-only request.
 * The patch writer rechecks workspace containment and rolls a failed batch back. `after` refuses a
 * patch that would leave anything but the named content, before anything is written. */
export function writeSelection(
  root: string,
  diff: string,
  before: ReadonlyMap<string, string>,
  after?: ReadonlyMap<string, string>,
): void {
  const workspace = detectWorkspaceAt(root, undefined, { scanSourceFilesForLanguages: false });
  const { validation, files } = inspectPatch(workspace, diff);
  if (
    !validation.ok ||
    files?.length !== before.size ||
    !files.every(
      ({ change, original, outcome }) =>
        before.get(change.path) === signature(original) &&
        (after === undefined || after.get(change.path) === signature(outcome.content)) &&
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
