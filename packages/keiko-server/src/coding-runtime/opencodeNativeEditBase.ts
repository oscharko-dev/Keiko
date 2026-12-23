import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import {
  nativeEditFacts,
  OPENCODE_NATIVE_EDIT_MAX_CHANGES,
  OPENCODE_NATIVE_EDIT_MAX_FILE_CHARS,
  type OpenCodeNativeEditChange,
} from "./opencodeNativeEditReview.js";
import type { NativeEditHunk } from "./opencodeNativeEditText.js";

/**
 * OpenCode reads a file, computes its new content, asks, and writes afterwards without reading the
 * file again. The answer of a person therefore only counts for the files as OpenCode read them: the
 * policy plugin names their digests with the ask, and the server compares them with the disk before
 * the question is shown and once more before an approved edit is let through.
 */
export interface OpenCodeNativeEditBaseEntry {
  readonly file: string;
  /** SHA-256 of the content, `absent` for a file that does not exist, `null` when unreadable. */
  readonly digest: string | null;
}

export const OPENCODE_NATIVE_EDIT_ABSENT = "absent";
const DIGEST = /^(?:absent|[0-9a-f]{64})$/u;
const MAX_ENTRIES = 4 * OPENCODE_NATIVE_EDIT_MAX_CHANGES;
/** The old side of a change is compared with files up to this size; a larger one is not shown. */
const MAX_COMPARED_BYTES = 64 * 1_024 * 1_024;

/** `undefined` when absent, `null` when malformed. */
export function parseNativeEditBase(
  value: unknown,
): readonly OpenCodeNativeEditBaseEntry[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) return null;
  const entries = (value as readonly unknown[]).map(parseEntry);
  return entries.every((entry) => entry !== undefined) ? entries : null;
}

function parseEntry(value: unknown): OpenCodeNativeEditBaseEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { file, digest } = value as Readonly<Record<string, unknown>>;
  if (typeof file !== "string" || file.length > OPENCODE_NATIVE_EDIT_MAX_FILE_CHARS)
    return undefined;
  if (digest === null) return { file, digest };
  return typeof digest === "string" && DIGEST.test(digest) ? { file, digest } : undefined;
}

/** Where a file that cannot be read is recorded, body-free, under the run it belongs to. */
export interface OpenCodeNativeEditBaseLog {
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly correlationId: string;
}

/** The content digest of every file an edit ask touches, by absolute path. */
export type OpenCodeNativeEditDigests = ReadonlyMap<string, string>;

export type OpenCodeNativeEditArrival =
  | { readonly ok: true; readonly digests: OpenCodeNativeEditDigests }
  | {
      readonly ok: false;
      readonly reason: OpenCodeNativeEditMismatch;
    };

/**
 * `changed`: a file is not the one OpenCode read. `occupied`: a new or moved file would replace one
 * that exists. `unfaithful`: the shown lines are not the lines of the file. `unreadable`: the file
 * is no UTF-8 text or too large to be compared, so its lines cannot be shown as they are.
 * `reindented`: the producer's diff lost indentation. `byte-order-mark`: the edit would add one to
 * a file that has none, and no shown line says so.
 */
export type OpenCodeNativeEditMismatch =
  "changed" | "occupied" | "unfaithful" | "unreadable" | "reindented" | "byte-order-mark";

interface AskedEdit {
  readonly resources: readonly string[];
  readonly changes?: readonly OpenCodeNativeEditChange[] | undefined;
  readonly base?: readonly OpenCodeNativeEditBaseEntry[] | undefined;
}

const NO_FILES: OpenCodeNativeEditArrival = { ok: true, digests: new Map() };

/** Compares an edit ask with the disk before anyone is asked about it. */
export async function verifyNativeEditArrival(
  request: AskedEdit,
  workspaceRoot: string,
  log: OpenCodeNativeEditBaseLog,
): Promise<OpenCodeNativeEditArrival> {
  if (request.changes === undefined) return NO_FILES;
  if (request.changes.some(({ reindented }) => reindented === true))
    return { ok: false, reason: "reindented" };
  const edits = request.changes.map((change) => resolvedEdit(change, workspaceRoot));
  if (!namesTheSameFiles(request.resources, edits, workspaceRoot))
    return { ok: false, reason: "unfaithful" };
  const digests = arrivedDigests(request, workspaceRoot);
  if (digests === undefined || (await nativeEditFilesChanged(digests, log)))
    return { ok: false, reason: "changed" };
  for (const edit of edits) {
    const reason = await editMismatch(edit, digests, log);
    if (reason !== undefined) return { ok: false, reason };
  }
  return { ok: true, digests };
}

/** True when a file no longer has the content the question was asked about. */
export async function nativeEditFilesChanged(
  digests: OpenCodeNativeEditDigests,
  log: OpenCodeNativeEditBaseLog,
): Promise<boolean> {
  for (const [file, digest] of digests)
    if ((await contentDigest(file, log)) !== digest) return true;
  return false;
}

interface ResolvedEdit {
  readonly status: OpenCodeNativeEditChange["status"];
  readonly target: string;
  /** Where the old side is read from; the target itself unless the change moves the file. */
  readonly source: string;
  readonly hunks: readonly NativeEditHunk[] | undefined;
  readonly byteOrderMark: boolean;
}

function resolvedEdit(change: OpenCodeNativeEditChange, workspaceRoot: string): ResolvedEdit {
  const { previous, hunks } = nativeEditFacts(change);
  return {
    status: change.status,
    target: absolutePath(change.file, workspaceRoot),
    source: absolutePath(previous ?? change.file, workspaceRoot),
    hunks,
    byteOrderMark: change.byteOrderMark === true,
  };
}

/** The policy judged the resources and the card shows the changes: both must name the same files. */
function namesTheSameFiles(
  resources: readonly string[],
  edits: readonly ResolvedEdit[],
  workspaceRoot: string,
): boolean {
  const judged = new Set(resources.map((resource) => absolutePath(resource, workspaceRoot)));
  const shown = new Set(edits.flatMap(({ target, source }) => [target, source]));
  return judged.size === shown.size && [...judged].every((file) => shown.has(file));
}

/** `undefined` when the plugin did not name, or could not read, every file of the ask. */
function arrivedDigests(
  { resources, base }: AskedEdit,
  workspaceRoot: string,
): OpenCodeNativeEditDigests | undefined {
  const named = new Map(
    (base ?? []).map(({ file, digest }) => [absolutePath(file, workspaceRoot), digest]),
  );
  const digests = new Map<string, string>();
  for (const resource of resources) {
    const file = absolutePath(resource, workspaceRoot);
    const digest = named.get(file);
    if (typeof digest !== "string") return undefined;
    digests.set(file, digest);
  }
  return digests;
}

async function editMismatch(
  { status, target, source, hunks, byteOrderMark }: ResolvedEdit,
  digests: OpenCodeNativeEditDigests,
  log: OpenCodeNativeEditBaseLog,
): Promise<OpenCodeNativeEditMismatch | undefined> {
  const creates = status === "added";
  const targetAbsent = digests.get(target) === OPENCODE_NATIVE_EDIT_ABSENT;
  if ((creates || source !== target) && !targetAbsent) return "occupied";
  if (hunks === undefined) return "unfaithful";
  if (creates) return newFileMismatch(hunks, byteOrderMark);
  if (digests.get(source) === OPENCODE_NATIVE_EDIT_ABSENT) return "changed";
  return oldFileMismatch(await fileText(source, log), hunks, byteOrderMark);
}

function oldFileMismatch(
  text: string | undefined,
  hunks: readonly NativeEditHunk[],
  byteOrderMark: boolean,
): OpenCodeNativeEditMismatch | undefined {
  if (text === undefined) return "unreadable";
  if (byteOrderMark && !text.startsWith(BYTE_ORDER_MARK)) return "byte-order-mark";
  return oldSideMatches(hunks, fileLines(text)) ? undefined : "unfaithful";
}

/** A new file has no old line, and a mark needs a first line to be shown on. */
function newFileMismatch(
  hunks: readonly NativeEditHunk[],
  byteOrderMark: boolean,
): OpenCodeNativeEditMismatch | undefined {
  if (hasOldLines(hunks)) return "unfaithful";
  return byteOrderMark && hunks.length === 0 ? "byte-order-mark" : undefined;
}

function hasOldLines(hunks: readonly NativeEditHunk[]): boolean {
  return hunks.some(({ lines }) => lines.some(({ sign }) => sign === " " || sign === "-"));
}

/** Every unchanged and every removed line must stand in the file, letter by letter, where it says. */
function oldSideMatches(hunks: readonly NativeEditHunk[], file: readonly string[]): boolean {
  return hunks.every(({ oldStart, lines }) => {
    let at = oldStart - 1;
    return lines.every(({ sign, content }) => {
      if (sign !== " " && sign !== "-") return true;
      const same = file[at] === content;
      at += 1;
      return same;
    });
  });
}

const BYTE_ORDER_MARK = "\uFEFF";

/** The lines as OpenCode counts them: a byte order mark is not part of the first one. */
function fileLines(text: string): readonly string[] {
  return (text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text).split("\n");
}

/** `undefined` unless the bytes are UTF-8: OpenCode would show and write other characters. */
async function fileText(file: string, log: OpenCodeNativeEditBaseLog): Promise<string | undefined> {
  try {
    if ((await stat(file)).size > MAX_COMPARED_BYTES) return undefined;
    const bytes = await readFile(file);
    return isUtf8(bytes) ? bytes.toString("utf8") : undefined;
  } catch (error) {
    recordUnreadable(error, log);
    return undefined;
  }
}

/** Every name is relative to the workspace by now, see `withWorkspaceNames`. */
function absolutePath(name: string, workspaceRoot: string): string {
  return isAbsolute(name) ? resolve(name) : resolve(workspaceRoot, name);
}

/** `undefined` when the file cannot be read: it can then never be shown to be unchanged. */
async function contentDigest(
  file: string,
  log: OpenCodeNativeEditBaseLog,
): Promise<string | undefined> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return OPENCODE_NATIVE_EDIT_ABSENT;
    recordUnreadable(error, log);
    return undefined;
  }
  return hash.digest("hex");
}

function recordUnreadable(
  error: unknown,
  { diagnostics, correlationId }: OpenCodeNativeEditBaseLog,
): void {
  emitServerDiagnostic(
    diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "coding-runtime.tool-bridge",
      source: "opencode-native-edit-base.content",
      error,
      summary: "native-edit-base-unreadable",
      redact: () => "native-edit-base-unreadable",
    }),
  );
}
