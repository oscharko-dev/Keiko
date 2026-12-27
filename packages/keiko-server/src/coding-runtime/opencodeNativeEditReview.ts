import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type { CodingWorkbenchNativeActionChange } from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_APPROVAL_REVIEW_MAX_COUNT,
  CODING_WORKBENCH_NATIVE_ACTION_CHANGES_MAX_CHARS,
  CODING_WORKBENCH_NATIVE_ACTION_REVIEW_RESOURCE_MAX_CHARS,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";

import {
  parseNativeEditHunks,
  codePoint,
  projectNativeEditHunks,
  visibleFormatChars,
  type NativeEditHunk,
} from "./opencodeNativeEditText.js";

/**
 * The exact change behind a native edit ask. OpenCode computes the result of an `edit`, `write` or
 * `patch` before it asks and attaches the unified diff of every file; the policy plugin forwards
 * that diff, so the person decides about the change itself and not about a file name (ADR-0129 D1,
 * ADR-0137). The raw diff stays in this process: the review carries the projection below on the
 * authenticated channel, the Activity Log only counts and sizes.
 */
export interface OpenCodeNativeEditChange {
  /** The file the producer names: the target of a move, otherwise the edited file. */
  readonly file: string;
  readonly status: CodingWorkbenchNativeActionChange["status"];
  readonly patch: string;
  /** `write` puts a byte order mark before the content, which its diff leaves out. */
  readonly byteOrderMark?: true;
  /** The producer took the common indentation out of the diff, so its lines are not the file's. */
  readonly reindented?: true;
  /** The file the old side is read from; the header names it unless a name was rewritten. */
  readonly previous?: string;
}

/** The plugin sends nothing beyond these bounds, so a request that does is malformed. */
export const OPENCODE_NATIVE_EDIT_MAX_CHANGES = 64;
export const OPENCODE_NATIVE_EDIT_MAX_FILE_CHARS = 2_048;
const STATUSES: ReadonlySet<unknown> = new Set(["added", "deleted", "modified"]);

/**
 * `undefined` when absent, `null` when malformed. The texts must be exactly the ones `patchBytes`
 * measured, so a change that is shown and a change that is charged are never two different ones.
 */
export function parseNativeEditChanges(
  value: unknown,
  patchBytes: number | undefined,
): readonly OpenCodeNativeEditChange[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > OPENCODE_NATIVE_EDIT_MAX_CHANGES
  )
    return null;
  const changes: OpenCodeNativeEditChange[] = [];
  let bytes = 0;
  for (const entry of value as readonly unknown[]) {
    const change = parseChange(entry);
    if (change === undefined) return null;
    bytes += Buffer.byteLength(change.patch, "utf8");
    changes.push(change);
  }
  return bytes === patchBytes && bytes <= GOVERNED_PATCH_MAX_BYTES ? changes : null;
}

function parseChange(entry: unknown): OpenCodeNativeEditChange | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { file, status, patch, ...flags } = entry as Readonly<Record<string, unknown>>;
  if (
    typeof file !== "string" ||
    file.length === 0 ||
    file.length > OPENCODE_NATIVE_EDIT_MAX_FILE_CHARS
  )
    return undefined;
  if (!STATUSES.has(status) || typeof patch !== "string") return undefined;
  return {
    file,
    status: status as OpenCodeNativeEditChange["status"],
    patch,
    ...(flags.byteOrderMark === true ? { byteOrderMark: true as const } : {}),
    ...(flags.reindented === true ? { reindented: true as const } : {}),
  };
}

/** What the card shows, and the digest of the raw change the answer belongs to. */
export interface OpenCodeNativeEditReview {
  readonly changes: readonly CodingWorkbenchNativeActionChange[];
  readonly digest: string;
}

// The policy runs again after the person's answer; the same parsed change is projected once.
const PROJECTED = new WeakMap<
  readonly OpenCodeNativeEditChange[],
  OpenCodeNativeEditReview | "unshowable"
>();

/** `undefined` when a person cannot be shown the change as a whole; it is then never asked. */
export function openCodeNativeEditReview(
  changes: readonly OpenCodeNativeEditChange[],
  workspaceRoot: string,
): OpenCodeNativeEditReview | undefined {
  const known = PROJECTED.get(changes);
  if (known !== undefined) return known === "unshowable" ? undefined : known;
  const review = projectedReview(changes, workspaceRoot);
  PROJECTED.set(changes, review ?? "unshowable");
  return review;
}

function projectedReview(
  changes: readonly OpenCodeNativeEditChange[],
  workspaceRoot: string,
): OpenCodeNativeEditReview | undefined {
  // Counted before anything is masked: a change that is too long is refused without that work.
  const parsed: { readonly change: OpenCodeNativeEditChange; readonly facts: ShownFacts }[] = [];
  let changedLines = 0;
  for (const change of changes) {
    const { previous, hunks } = nativeEditFacts(change);
    if (hunks === undefined) return undefined;
    changedLines += countChangedLines(hunks);
    parsed.push({ change, facts: { previous, hunks } });
  }
  if (changedLines > CODING_WORKBENCH_APPROVAL_REVIEW_MAX_COUNT) return undefined;
  const shown = parsed.map(({ change, facts }) => projectedChange(change, facts, workspaceRoot));
  if (!withinShownBounds(shown)) return undefined;
  return {
    changes: shown,
    digest: createHash("sha256").update(JSON.stringify(changes), "utf8").digest("hex"),
  };
}

function countChangedLines(hunks: readonly NativeEditHunk[]): number {
  return hunks.reduce(
    (total, hunk) => total + hunk.lines.filter(({ sign }) => sign === "+" || sign === "-").length,
    0,
  );
}

/** The bounds of the approval contract; writing out invisible characters makes a text longer. */
function withinShownBounds(shown: readonly CodingWorkbenchNativeActionChange[]): boolean {
  const chars = shown.reduce((total, change) => total + change.patch.length, 0);
  const names = shown.flatMap(({ path, previousPath }) => [path, previousPath ?? ""]);
  return (
    chars <= CODING_WORKBENCH_NATIVE_ACTION_CHANGES_MAX_CHARS &&
    names.every((name) => name.length <= CODING_WORKBENCH_NATIVE_ACTION_REVIEW_RESOURCE_MAX_CHARS)
  );
}

type ShownFacts = NativeEditFacts & { readonly hunks: readonly NativeEditHunk[] };

function projectedChange(
  change: OpenCodeNativeEditChange,
  { previous, hunks }: ShownFacts,
  workspaceRoot: string,
): CodingWorkbenchNativeActionChange {
  const path = displayPath(change.file, workspaceRoot);
  const source = previous === undefined ? path : displayPath(previous, workspaceRoot);
  const { text, masked } = projectNativeEditHunks(
    change.status === "added" && change.byteOrderMark === true ? withByteOrderMark(hunks) : hunks,
  );
  return {
    path,
    ...(source === path ? {} : { previousPath: source }),
    status: change.status,
    patch: text,
    ...(masked ? { masked: true as const } : {}),
  };
}

/** The mark is written before the first line of a new file, so it is shown there. */
function withByteOrderMark(hunks: readonly NativeEditHunk[]): readonly NativeEditHunk[] {
  const [first, ...rest] = hunks;
  if (first === undefined) return hunks;
  const at = first.lines.findIndex(({ sign }) => sign === "+");
  const lines = first.lines.map((line, index) =>
    index === at ? { ...line, content: `\uFEFF${line.content}` } : line,
  );
  return [{ ...first, lines }, ...rest];
}

export interface NativeEditFacts {
  /** The file the old side is read from, when it is not the edited file itself. */
  readonly previous: string | undefined;
  /** `undefined` when the text is not a unified diff that agrees with its own headers. */
  readonly hunks: readonly NativeEditHunk[] | undefined;
}

/**
 * The header is read and then dropped from the shown text: it can carry an absolute path, and the
 * path and the kind of change are shown as facts of their own.
 */
export function nativeEditFacts(change: OpenCodeNativeEditChange): NativeEditFacts {
  const { file, patch } = change;
  const start = /^@@ /mu.exec(patch)?.index ?? patch.length;
  const previous = change.previous ?? headerSource(patch.slice(0, start), file);
  return {
    previous: previous === file ? undefined : previous,
    hunks: parseNativeEditHunks(patch.slice(start)),
  };
}

function headerSource(head: string, file: string): string | undefined {
  // A name may hold a line break itself, so it is looked for as a whole before a line is read.
  if (head.includes(`--- ${file}\n`) || head.includes(`--- ${file}\t`)) return undefined;
  const header = /^--- (.+)$/mu.exec(head)?.[1];
  return header === undefined || namesFile(header, file) ? undefined : header.split("\t")[0];
}

/** A header may put the name in quotes or a time stamp behind it; neither makes it another file. */
function namesFile(header: string, file: string): boolean {
  return (
    header === "/dev/null" ||
    header === file ||
    header.startsWith(`${file}\t`) ||
    header.startsWith(JSON.stringify(file))
  );
}

/** The name relative to the workspace; a space at its edge or a line break in it is written out. */
function displayPath(path: string, workspaceRoot: string): string {
  const inside = isAbsolute(path) ? relative(resolve(workspaceRoot), path) : path;
  const name = inside === "" || inside === ".." || inside.startsWith(`..${sep}`) ? path : inside;
  return visibleFormatChars(writtenOut(name.split(sep).join("/")));
}

// Cut at the edges by trimming: a pattern anchored at the end takes quadratic time on many spaces.
function writtenOut(name: string): string {
  const start = name.length - name.trimStart().length;
  const end = Math.max(start, name.trimEnd().length);
  const codes = (hidden: string): string => Array.from(hidden, codePoint).join("");
  const inner = name.slice(start, end).replaceAll(/\p{Cc}/gu, codes);
  return `${codes(name.slice(0, start))}${inner}${codes(name.slice(end))}`;
}
