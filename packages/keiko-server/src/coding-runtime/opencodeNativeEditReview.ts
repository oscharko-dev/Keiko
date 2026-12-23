import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute, resolve } from "node:path";

import type { CodingWorkbenchNativeActionChange } from "@oscharko-dev/keiko-contracts";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { redactContent } from "@oscharko-dev/keiko-security";

import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { workspaceRelative } from "./opencodeNativePaths.js";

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
}

const MAX_CHANGES = 64;
const MAX_FILE_CHARS = 2_048;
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
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CHANGES) return null;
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
  const { file, status, patch } = entry as Readonly<Record<string, unknown>>;
  if (typeof file !== "string" || file.length === 0 || file.length > MAX_FILE_CHARS)
    return undefined;
  if (!STATUSES.has(status) || typeof patch !== "string") return undefined;
  return { file, status: status as OpenCodeNativeEditChange["status"], patch };
}

/** What the card shows, and the digest of the raw change the answer belongs to. */
export interface OpenCodeNativeEditReview {
  readonly changes: readonly CodingWorkbenchNativeActionChange[];
  readonly digest: string;
}

// The policy runs again after the person's answer; the same parsed change is projected once.
const PROJECTED = new WeakMap<readonly OpenCodeNativeEditChange[], OpenCodeNativeEditReview>();

export function openCodeNativeEditReview(
  changes: readonly OpenCodeNativeEditChange[],
  workspaceRoot: string,
): OpenCodeNativeEditReview {
  const known = PROJECTED.get(changes);
  if (known !== undefined) return known;
  const review = {
    changes: changes.map((change) => projectedChange(change, workspaceRoot)),
    digest: createHash("sha256").update(JSON.stringify(changes), "utf8").digest("hex"),
  };
  PROJECTED.set(changes, review);
  return review;
}

function projectedChange(
  change: OpenCodeNativeEditChange,
  workspaceRoot: string,
): CodingWorkbenchNativeActionChange {
  const { header, hunks } = splitPatch(change.patch);
  const path = displayPath(change.file, workspaceRoot);
  const source = header === undefined ? path : displayPath(header, workspaceRoot);
  const text = redactContent(hunks, "preserve", [], { preserveSourceLineBreaks: true });
  return {
    path,
    ...(source === path ? {} : { previousPath: source }),
    status: change.status,
    patch: visibleFormatChars(text),
    ...(text === hunks ? {} : { masked: true as const }),
  };
}

/**
 * The file the header names and the hunks. The header is dropped from the text: it can carry an
 * absolute path, and the path and the kind of change are shown as facts of their own.
 */
function splitPatch(patch: string): {
  readonly header: string | undefined;
  readonly hunks: string;
} {
  const start = /^@@ /mu.exec(patch)?.index ?? patch.length;
  const header = /^--- ([^\t\r\n]+)/mu.exec(patch.slice(0, start))?.[1];
  return {
    header: header === "/dev/null" ? undefined : header,
    hunks: patch.slice(start),
  };
}

function displayPath(path: string, workspaceRoot: string): string {
  const relative = workspaceRelative(path, workspaceRoot);
  return visibleFormatChars(relative === undefined || relative === "" ? path : relative);
}

/**
 * Characters that are invisible or reorder the line they stand in are written out as their code
 * point, so a reviewer sees that they are there; dropping them would hide a part of the change.
 */
function visibleFormatChars(text: string): string {
  if (stripUnsafeFormatChars(text) === text) return text;
  return Array.from(text, (char) =>
    stripUnsafeFormatChars(char) === char
      ? char
      : `‹U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}›`,
  ).join("");
}

/** The content digest of every file an edit ask names; empty for any other action. */
export type OpenCodeNativeEditBase = ReadonlyMap<string, string | undefined>;

/** Where a file that cannot be read is recorded, body-free, under the run it belongs to. */
export interface OpenCodeNativeEditBaseLog {
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly correlationId: string;
}

const ABSENT = "absent";

/**
 * OpenCode computes the new content before it asks and writes it afterwards without reading the
 * file again. A file somebody saved while the question was open would be overwritten with a result
 * the person never saw, so the answer only counts for the content the question was asked about.
 */
export async function captureNativeEditBase(
  request: {
    readonly resources: readonly string[];
    readonly changes?: readonly OpenCodeNativeEditChange[] | undefined;
  },
  workspaceRoot: string,
  log: OpenCodeNativeEditBaseLog,
): Promise<OpenCodeNativeEditBase> {
  if (request.changes === undefined) return new Map();
  const files = [
    ...new Set(request.resources.map((resource) => absolutePath(resource, workspaceRoot))),
  ];
  const digests = await Promise.all(files.map((file) => contentDigest(file, log)));
  return new Map(files.map((file, index) => [file, digests[index]]));
}

export async function nativeEditBaseChanged(
  base: OpenCodeNativeEditBase,
  log: OpenCodeNativeEditBaseLog,
): Promise<boolean> {
  for (const [file, digest] of base) {
    if (digest === undefined || (await contentDigest(file, log)) !== digest) return true;
  }
  return false;
}

function absolutePath(resource: string, workspaceRoot: string): string {
  const path = resource.trim();
  return isAbsolute(path) ? path : resolve(workspaceRoot, path);
}

/** `undefined` when the file cannot be read: it can then never be shown to be unchanged. */
async function contentDigest(
  file: string,
  { diagnostics, correlationId }: OpenCodeNativeEditBaseLog,
): Promise<string | undefined> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return ABSENT;
    emitServerDiagnostic(
      diagnostics,
      serverDiagnosticFromError({
        correlationId,
        operation: "coding-runtime.tool-bridge",
        source: "opencode-native-edit-review.content-digest",
        error,
        summary: "native-edit-base-unreadable",
        redact: () => "native-edit-base-unreadable",
      }),
    );
    return undefined;
  }
  return hash.digest("hex");
}
