// The one reader of connected PDF, Word and Excel files (Issue #1285, #4757). The automatic
// Repository Search and the connected-folder tool both read documents here, so a document that one
// of them can answer from is never invisible to the other.
//
// Trust-boundary notes:
//   - The input ceiling is enforced via `fs.stat` BEFORE any bytes are read.
//   - Bytes are read through `resolveWithinWorkspace` + `containedRealPathInfo` + the deny-list,
//     identical to every other workspace read; denied/escaping paths never reach the parser.
//   - Extracted text passes `redactContent()` here (the Local Knowledge extractor is pure and does
//     not redact) before any caller sees it, so credential-shaped strings inside a document never
//     reach the prompt, the citation surface, or the evidence manifest.
//   - Nothing is persisted and nothing outlives the request: no Local Knowledge capsule, vector or
//     index is written. A request may hand in a cache of its own, so a document it searches and then
//     reads is parsed once; every use still resolves, contains and stats the path again.

import {
  extractBoundedDocumentText,
  type BoundedDocumentExtractionOutcome,
  type BoundedDocumentFormat,
  type BoundedDocumentExtractionResult,
} from "@oscharko-dev/keiko-local-knowledge";
import type { CandidateOmissionReason } from "@oscharko-dev/keiko-contracts/connected-context";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/text-safety";
import { redactContent } from "@oscharko-dev/keiko-security";
import {
  containedRealPathInfo,
  isDenied,
  resolveWithinWorkspace,
  type SearchScope,
  type WorkspaceFs,
  type WorkspaceStat,
} from "@oscharko-dev/keiko-workspace";
import { isCanonicalAllowedContainedPath } from "@oscharko-dev/keiko-workspace/internal/realpath-policy";
import { CancelledError } from "@oscharko-dev/keiko-model-gateway";
import {
  isWorkspacePathSnapshotCurrent,
  WorkspaceDescriptorReadError,
} from "@oscharko-dev/keiko-workspace/internal/fs";
import { AbortDeadlineRaceError, raceAbortDeadline } from "./abort-race.js";

// ─── Bounds ──────────────────────────────────────────────────────────────────
// Memory bounds only: a technical manual is easily several MiB and hundreds of pages, and both
// parse in well under a second (#4757). What reaches the model is bounded by each caller.
export const MAX_DOCUMENT_INPUT_BYTES =
  DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.largeFileThresholdBytes;
export const MAX_DOCUMENT_TEXT_BYTES = 4 * 1024 * 1024; // extracted text kept per document
export const DOCUMENT_PARSE_TIMEOUT_MS = 5_000; // per-document wall-clock budget
export const MAX_DOCUMENT_PARSE_UNITS = 20_000; // bounds paragraphs/rows/pages parsed
const CACHED_TEXT_CHARS_MAX = 32 * 1024 * 1024; // redacted text one request keeps for itself

// Why a protected document cannot be opened. The same signature covers a password, a certificate
// and an old Office format, so what the model is told never claims one of them alone.
export const PROTECTED_DOCUMENT_REASON =
  "protected (password or certificate) or stored in an old Office format";

interface FormatBinding {
  readonly format: BoundedDocumentFormat;
  readonly mediaType: string;
}

const EXTENSION_BINDINGS: ReadonlyMap<string, FormatBinding> = new Map([
  [
    "docx",
    {
      format: "docx",
      mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    },
  ],
  [
    "xlsx",
    {
      format: "xlsx",
      mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    },
  ],
  ["pdf", { format: "pdf", mediaType: "application/pdf" }],
]);

// Document container formats that are deliberately out of scope for bounded extraction (legacy
// binary Office, presentations, OpenDocument, rich text, Apple iWork). A connected file with one of
// these extensions is reported with a stable `unsupported-format` diagnostic instead of being
// silently dropped on the binary excerpt path — Repository Search does not parse these (Issue
// #1285 Out of Scope), and Local Knowledge remains the path for them.
const UNSUPPORTED_DOCUMENT_EXTENSIONS: ReadonlySet<string> = new Set([
  "doc",
  "dot",
  "ppt",
  "pptx",
  "odt",
  "ods",
  "odp",
  "rtf",
  "pages",
  "key",
  "numbers",
]);

function extensionOf(scopePath: string): string {
  const name = scopePath.slice(scopePath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function documentBindingForPath(scopePath: string): FormatBinding | undefined {
  return EXTENSION_BINDINGS.get(extensionOf(scopePath));
}

function normalizeScopePath(scopePath: string): string {
  return scopePath.replaceAll("\\", "/");
}

function isWithinSelectedScope(searchScope: SearchScope, realRelativePath: string): boolean {
  if (searchScope.relativePaths.length === 0) {
    return true;
  }
  return searchScope.relativePaths.some((selectedPath) => {
    const normalizedSelectedPath = normalizeScopePath(selectedPath);
    return (
      realRelativePath === normalizedSelectedPath ||
      realRelativePath.startsWith(`${normalizedSelectedPath}/`)
    );
  });
}

// True when `scopePath` is any document the bounded-extraction path owns — either a supported small
// document (DOCX/XLSX/PDF) or a known-but-unsupported document format. The orchestrator uses this
// to keep every such file off the code-first excerpt-read path so document handling (extraction or
// a stable unsupported diagnostic) is the single source of truth (Issue #1285).
export function isExtractableConnectedDocumentPath(scopePath: string): boolean {
  return EXTENSION_BINDINGS.has(extensionOf(scopePath));
}

export function isConnectedDocumentPath(scopePath: string): boolean {
  const extension = extensionOf(scopePath);
  return EXTENSION_BINDINGS.has(extension) || UNSUPPORTED_DOCUMENT_EXTENSIONS.has(extension);
}

/** The lower-case extensions (no dot) of the documents this reader extracts. */
export const EXTRACTABLE_DOCUMENT_EXTENSIONS: readonly string[] = [...EXTENSION_BINDINGS.keys()];

export function isUnsupportedDocumentPath(scopePath: string): boolean {
  return UNSUPPORTED_DOCUMENT_EXTENSIONS.has(extensionOf(scopePath));
}

export interface ConnectedDocumentReadInputs {
  readonly searchScope: SearchScope;
  readonly fs: WorkspaceFs;
  readonly nowMs: () => number;
  readonly signal?: AbortSignal | undefined;
  readonly deadlineAtMs?: number | undefined;
  /** Wall-clock budget of one document, within the caller's deadline. */
  readonly parseTimeoutMs?: number | undefined;
  /** Projections this request already read. Without it every call reads the file. */
  readonly cache?: ConnectedDocumentCache | undefined;
}

/** Extracted and redacted text, or the stable reason why the document cannot be used. */
export type ConnectedDocumentProjection =
  | { readonly ok: true; readonly text: string; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: CandidateOmissionReason };

export function documentDeadlineReached(inputs: ConnectedDocumentReadInputs): boolean {
  return inputs.deadlineAtMs !== undefined && inputs.nowMs() >= inputs.deadlineAtMs;
}

function remainingDocumentTimeMs(inputs: ConnectedDocumentReadInputs): number {
  return inputs.deadlineAtMs === undefined
    ? (inputs.parseTimeoutMs ?? DOCUMENT_PARSE_TIMEOUT_MS)
    : Math.max(0, inputs.deadlineAtMs - inputs.nowMs());
}

export function throwIfDocumentCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CancelledError("connected document evidence cancelled");
  }
}

function boundedReadInputs(inputs: ConnectedDocumentReadInputs): ConnectedDocumentReadInputs {
  const localDeadlineAtMs = inputs.nowMs() + (inputs.parseTimeoutMs ?? DOCUMENT_PARSE_TIMEOUT_MS);
  const parentDeadlineAtMs = inputs.deadlineAtMs;
  const deadlineAtMs =
    parentDeadlineAtMs === undefined || !Number.isFinite(parentDeadlineAtMs)
      ? localDeadlineAtMs
      : Math.min(parentDeadlineAtMs, localDeadlineAtMs);
  return { ...inputs, deadlineAtMs };
}

// ─── Outcome → omission reason ───────────────────────────────────────────────────

function omissionReasonForOutcome(
  outcome: Exclude<BoundedDocumentExtractionOutcome, "extracted">,
): CandidateOmissionReason {
  switch (outcome) {
    case "oversized":
      return "size-exceeded";
    case "unsupported-format":
      return "unsupported-format";
    // A scanned PDF and an empty-but-valid container are both "supported container, no extractable
    // text"; they share the no-text-layer diagnostic so the user sees one stable message.
    case "no-text-layer":
    case "empty":
      return "no-text-layer";
    case "malformed":
      return "malformed-document";
    case "encrypted":
      return "encrypted-document";
    case "timed-out":
      return "budget-exhausted";
  }
}

interface ResolvedDocument {
  readonly absolutePath: string;
  readonly realRelative: string;
  readonly sizeBytes: number;
  readonly snapshot: WorkspaceStat;
}

type DocumentResolution = ResolvedDocument | "budget-exhausted" | "denied" | "unreadable";
type DocumentResolutionFailure = Exclude<DocumentResolution, ResolvedDocument>;
type ContainedDocument = ReturnType<typeof containedRealPathInfo>;
const DENIED_DESCRIPTOR_READ_REASONS: ReadonlySet<string> = new Set([
  "hard-link",
  "not-regular",
  "symbolic-link",
]);

function containDocument(
  inputs: ConnectedDocumentReadInputs,
  normalizedScopePath: string,
): ContainedDocument | "budget-exhausted" | "denied" {
  try {
    const absolute = resolveWithinWorkspace(inputs.searchScope.workspace.root, normalizedScopePath);
    return containedRealPathInfo(inputs.fs, inputs.searchScope.workspace.root, absolute);
  } catch {
    return documentDeadlineReached(inputs) ? "budget-exhausted" : "denied";
  }
}

function statDocument(
  inputs: ConnectedDocumentReadInputs,
  contained: ContainedDocument,
  realRelative: string,
): DocumentResolution {
  try {
    const stat = inputs.fs.stat(contained.path);
    if (!stat.isFile || stat.isSymbolicLink) return "unreadable";
    if (stat.hardLinkCount !== undefined && stat.hardLinkCount > 1) return "denied";
    return { absolutePath: contained.path, realRelative, sizeBytes: stat.size, snapshot: stat };
  } catch {
    return documentDeadlineReached(inputs) ? "budget-exhausted" : "unreadable";
  }
}

function resolveDocument(
  inputs: ConnectedDocumentReadInputs,
  scopePath: string,
): DocumentResolution {
  if (documentDeadlineReached(inputs)) {
    return "budget-exhausted";
  }
  const normalizedScopePath = normalizeScopePath(scopePath);
  if (isDenied(normalizedScopePath)) {
    return "denied";
  }
  const contained = containDocument(inputs, normalizedScopePath);
  if (typeof contained === "string") return contained;
  if (documentDeadlineReached(inputs)) return "budget-exhausted";
  if (
    !isCanonicalAllowedContainedPath(
      contained,
      inputs.searchScope.workspace.root,
      normalizedScopePath,
    )
  ) {
    return "denied";
  }
  const realRelative = normalizeScopePath(contained.realRelative);
  if (isDenied(realRelative) || !isWithinSelectedScope(inputs.searchScope, realRelative)) {
    return "denied";
  }
  return statDocument(inputs, contained, realRelative);
}

async function readDocumentBytes(
  inputs: ConnectedDocumentReadInputs,
  absolutePath: string,
  sizeBytes: number,
  expected: WorkspaceStat,
): Promise<Uint8Array | "budget-exhausted" | "denied" | "unreadable"> {
  if (documentDeadlineReached(inputs)) {
    return "budget-exhausted";
  }
  if (inputs.fs.readFileBytes === undefined) {
    return "unreadable";
  }
  const readFileBytes = inputs.fs.readFileBytes;
  try {
    return await raceAbortDeadline(
      () =>
        readFileBytes(
          absolutePath,
          Math.min(sizeBytes, MAX_DOCUMENT_INPUT_BYTES),
          "reject",
          expected,
        ),
      {
        deadlineAtMs: inputs.deadlineAtMs ?? inputs.nowMs() + DOCUMENT_PARSE_TIMEOUT_MS,
        nowMs: inputs.nowMs,
        ...(inputs.signal === undefined ? {} : { signal: inputs.signal }),
      },
    );
  } catch (error) {
    return documentReadFailure(inputs, error);
  }
}

function documentReadFailure(
  inputs: ConnectedDocumentReadInputs,
  error: unknown,
): "budget-exhausted" | "denied" | "unreadable" {
  if (error instanceof AbortDeadlineRaceError) {
    if (error.reason === "aborted") {
      throw new CancelledError("connected document evidence cancelled");
    }
    return "budget-exhausted";
  }
  if (
    error instanceof WorkspaceDescriptorReadError &&
    DENIED_DESCRIPTOR_READ_REASONS.has(error.reason)
  ) {
    return "denied";
  }
  return documentDeadlineReached(inputs) ? "budget-exhausted" : "unreadable";
}

function documentResolutionOmission(
  resolution: DocumentResolutionFailure,
): CandidateOmissionReason {
  if (resolution === "denied") return "outside-scope";
  return resolution === "unreadable" ? "tool-unavailable" : resolution;
}

// Full-snapshot comparison of two metadata reads of the same path. The field set and the
// treatment of the optional fields mirror the workspace layer's own `sameWorkspaceStat` — the
// comparison behind `isWorkspacePathSnapshotCurrent`, which is module-private there — so this lane
// and the shared matcher agree on what "the same file generation" means: identity, type, link
// count, size, and the nanosecond stamps.
function sameDocumentSnapshot(left: WorkspaceStat, right: WorkspaceStat): boolean {
  return [
    left.size === right.size,
    left.isFile === right.isFile,
    left.isDirectory === right.isDirectory,
    left.isSymbolicLink === right.isSymbolicLink,
    left.hardLinkCount === right.hardLinkCount,
    left.fileIdentity === right.fileIdentity,
    (left.mtimeNs ?? left.mtimeMs) === (right.mtimeNs ?? right.mtimeMs),
    (left.ctimeNs ?? left.ctimeMs) === (right.ctimeNs ?? right.ctimeMs),
  ].every(Boolean);
}

/**
 * Two resolutions of one scope path name the same file generation.
 *
 * The paths and the size are not enough to answer that. A replacement that swaps the file for a
 * same-length one keeps the requested path, the canonical path, the real-relative path and the
 * size; only the metadata snapshot moves. Comparing paths alone would report "unchanged" for a
 * second resolution that already names a different file, and the bytes read from the first would
 * be published under a citation path that now resolves to the second — so the snapshot the first
 * resolution captured, which is also the snapshot the guarded read was proved against, is part of
 * the comparison rather than a field carried alongside it.
 */
function sameResolvedDocument(left: ResolvedDocument, right: ResolvedDocument): boolean {
  return [
    left.absolutePath === right.absolutePath,
    left.realRelative === right.realRelative,
    left.sizeBytes === right.sizeBytes,
    sameDocumentSnapshot(left.snapshot, right.snapshot),
  ].every(Boolean);
}

// Reads the bytes of a resolved document through the workspace path-safety primitives, returning the
// bytes or the precise omission reason for an unusable path.
async function loadDocumentBytes(
  inputs: ConnectedDocumentReadInputs,
  scopePath: string,
  resolved: ResolvedDocument,
): Promise<Uint8Array | CandidateOmissionReason> {
  if (resolved.sizeBytes > MAX_DOCUMENT_INPUT_BYTES) {
    return "size-exceeded";
  }
  const bytes = await readDocumentBytes(
    inputs,
    resolved.absolutePath,
    resolved.sizeBytes,
    resolved.snapshot,
  );
  if (typeof bytes === "string") return documentResolutionOmission(bytes);
  if (
    !isWorkspacePathSnapshotCurrent(
      inputs.fs,
      resolved.absolutePath,
      resolved.absolutePath,
      resolved.snapshot,
    )
  ) {
    return "tool-unavailable";
  }
  // The re-resolution is the last read before the bytes are committed to an excerpt, and it is
  // measured against the one snapshot captured before the read rather than against whatever the
  // previous step happened to observe (invariant: one file generation for the whole read).
  const after = resolveDocument(inputs, scopePath);
  if (typeof after === "string") return documentResolutionOmission(after);
  return sameResolvedDocument(resolved, after) ? bytes : "tool-unavailable";
}

// ─── Cache ───────────────────────────────────────────────────────────────────

/**
 * The redacted projections of one request, oldest use first. Created per request or Chat turn and
 * dropped with it, so document text never outlives the answer it was read for.
 */
export class ConnectedDocumentCache {
  private readonly entries = new Map<string, ConnectedDocumentProjection>();
  private chars = 0;

  get(key: string): ConnectedDocumentProjection | undefined {
    const projection = this.entries.get(key);
    if (projection === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, projection);
    return projection;
  }

  set(key: string, projection: ConnectedDocumentProjection): void {
    if (this.entries.has(key)) return;
    this.entries.set(key, projection);
    this.chars += projectionChars(projection);
    for (const [oldest, entry] of this.entries) {
      if (this.chars <= CACHED_TEXT_CHARS_MAX) break;
      this.entries.delete(oldest);
      this.chars -= projectionChars(entry);
    }
  }
}

function projectionChars(projection: ConnectedDocumentProjection): number {
  return projection.ok ? projection.text.length : 0;
}

/**
 * Names one file generation under one redaction policy. A file system that cannot prove identity
 * and nanosecond stamps gets no key, so its documents are read every time.
 */
function projectionCacheKey(
  inputs: ConnectedDocumentReadInputs,
  resolved: ResolvedDocument,
): string | undefined {
  const { snapshot } = resolved;
  if (
    snapshot.fileIdentity === undefined ||
    snapshot.mtimeNs === undefined ||
    snapshot.ctimeNs === undefined
  ) {
    return undefined;
  }
  return [
    inputs.searchScope.workspace.contentRedaction ?? "redact",
    resolved.absolutePath,
    snapshot.fileIdentity,
    snapshot.size,
    snapshot.mtimeNs,
    snapshot.ctimeNs,
  ]
    .map(String)
    .join("\u0000");
}

// ─── Extraction ──────────────────────────────────────────────────────────────

function unavailable(reason: CandidateOmissionReason): ConnectedDocumentProjection {
  return { ok: false, reason };
}

async function extractDocumentText(
  inputs: ConnectedDocumentReadInputs,
  binding: FormatBinding,
  bytes: Uint8Array,
): Promise<BoundedDocumentExtractionResult> {
  return await extractBoundedDocumentText(
    { bytes, extension: binding.format, mediaType: binding.mediaType },
    {
      maxInputBytes: MAX_DOCUMENT_INPUT_BYTES,
      maxOutputBytes: MAX_DOCUMENT_TEXT_BYTES,
      maxUnits: MAX_DOCUMENT_PARSE_UNITS,
      timeoutMs: Math.min(
        inputs.parseTimeoutMs ?? DOCUMENT_PARSE_TIMEOUT_MS,
        remainingDocumentTimeMs(inputs),
      ),
      now: inputs.nowMs,
      ...(inputs.signal === undefined ? {} : { signal: inputs.signal }),
    },
  );
}

function projectionOf(
  inputs: ConnectedDocumentReadInputs,
  extraction: BoundedDocumentExtractionResult,
): ConnectedDocumentProjection {
  if (extraction.outcome !== "extracted") {
    return unavailable(omissionReasonForOutcome(extraction.outcome));
  }
  // #4098: a preserving Chat workspace keeps the extracted document; every other one redacts it.
  const policy = inputs.searchScope.workspace.contentRedaction ?? "redact";
  const text = redactContent(stripUnsafeFormatChars(extraction.text), policy);
  if (text.trim() === "") return unavailable("redacted-only");
  return { ok: true, text, truncated: extraction.truncated };
}

async function extractedProjection(
  inputs: ConnectedDocumentReadInputs,
  scopePath: string,
  binding: FormatBinding,
  resolved: ResolvedDocument,
): Promise<ConnectedDocumentProjection> {
  const loaded = await loadDocumentBytes(inputs, scopePath, resolved);
  throwIfDocumentCancelled(inputs.signal);
  if (typeof loaded === "string") return unavailable(loaded);
  if (remainingDocumentTimeMs(inputs) <= 0) return unavailable("budget-exhausted");
  const extraction = await extractDocumentText(inputs, binding, loaded);
  throwIfDocumentCancelled(inputs.signal);
  // Extraction completing at/after the absolute request deadline is late evidence. Do not admit it
  // merely because a synchronous parser prevented the deadline timer from running first.
  if (documentDeadlineReached(inputs)) return unavailable("budget-exhausted");
  const projection = projectionOf(inputs, extraction);
  const key = projectionCacheKey(inputs, resolved);
  if (key !== undefined && extraction.outcome !== "timed-out") inputs.cache?.set(key, projection);
  return projection;
}

/** Reads one connected document as redacted text. Cancellation rejects; everything else resolves. */
export async function readConnectedDocument(
  inputs: ConnectedDocumentReadInputs,
  scopePath: string,
): Promise<ConnectedDocumentProjection> {
  throwIfDocumentCancelled(inputs.signal);
  const binding = documentBindingForPath(scopePath);
  if (binding === undefined) return unavailable("unsupported-format");
  const bounded = boundedReadInputs(inputs);
  const resolved = resolveDocument(bounded, scopePath);
  if (typeof resolved === "string") return unavailable(documentResolutionOmission(resolved));
  const key = projectionCacheKey(bounded, resolved);
  const known = key === undefined ? undefined : inputs.cache?.get(key);
  return known ?? (await extractedProjection(bounded, scopePath, binding, resolved));
}
