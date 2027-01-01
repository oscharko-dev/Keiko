// Bounded document evidence for grounded Repository Search (Issue #1285, #4757).
//
// Repository Search stays code-first, but a document the user connected to the chat — as a file, or
// inside a connected folder whose documents `grounded-folder-documents.ts` selected — must not be
// silently dropped because it is a `.docx`, `.xlsx`, or text-layer `.pdf`. This module takes the
// text of those documents from the shared reader (`connected-document-reader.ts`, which owns
// containment, the deny-list, extraction and redaction) and turns it into request-local
// `document-extract` evidence atoms + excerpt windows. A document larger than its budget
// contributes the windows that match the question, not merely its first pages. Documents that
// cannot be used produce a stable skipped-document diagnostic instead of a crash or a silent
// omission.

import {
  isValidScopePath,
  type CandidateFile,
  type CandidateOmissionReason,
  type EvidenceAtom,
  type ExplorationBudget,
  type ExplorationUsage,
  type OmittedContextEntry,
  type RetrievalQuery,
  type SelectedScope,
  type UncertaintyMarker,
} from "@oscharko-dev/keiko-contracts/connected-context";
import {
  connectedDocumentLines,
  evidenceAtomStableId,
  isDenied,
  rankConnectedDocumentLines,
} from "@oscharko-dev/keiko-workspace";
import type { ExcerptWindow } from "@oscharko-dev/keiko-workflows";
import { createHash } from "node:crypto";
import {
  documentDeadlineReached,
  isExtractableConnectedDocumentPath,
  isUnsupportedDocumentPath,
  readConnectedDocument,
  throwIfDocumentCancelled,
  type ConnectedDocumentReadInputs,
  PROTECTED_DOCUMENT_REASON,
} from "./connected-document-reader.js";

export {
  DOCUMENT_PARSE_TIMEOUT_MS,
  isConnectedDocumentPath,
  isExtractableConnectedDocumentPath,
  MAX_DOCUMENT_INPUT_BYTES,
} from "./connected-document-reader.js";

// ─── Bounds ──────────────────────────────────────────────────────────────────
export const MAX_DOCUMENT_EXTRACTED_BYTES = 32 * 1024; // per-document evidence ceiling
export const MAX_TOTAL_DOCUMENT_EXTRACTED_BYTES = 64 * 1024; // per grounded request, across documents
export const MAX_DOCUMENT_WINDOW_BYTES = 8 * 1024; // per excerpt window (matches the pack assembler)
export const MAX_DOCUMENT_WINDOWS = 8; // per document
const SELECTED_WINDOW_BYTES = 4 * 1024; // window size when only parts of a document fit
const MATCHED_WINDOWS_MAX = 6; // the remaining windows show the start and a cross-section
const MIN_DOCUMENT_GRANT_BYTES = 256; // less than this left over carries no usable evidence
const NAMED_SKIPPED_DOCUMENTS_MAX = 10;

const TEXT_ENCODER = new TextEncoder();

// ─── Public surface ────────────────────────────────────────────────────────────

export interface DocumentEvidenceInputs extends ConnectedDocumentReadInputs {
  readonly scope: SelectedScope;
  readonly query: RetrievalQuery;
  readonly budget?: ExplorationBudget | undefined;
  readonly initialUsage?: ExplorationUsage | undefined;
}

export interface DocumentEvidenceResult {
  readonly atoms: readonly EvidenceAtom[];
  readonly candidates: readonly CandidateFile[];
  readonly excerpts: ReadonlyMap<string, readonly ExcerptWindow[]>;
  readonly omitted: readonly OmittedContextEntry[];
  readonly uncertainty: readonly UncertaintyMarker[];
}

function documentProjectionText(windows: readonly ExcerptWindow[]): string {
  return windows.map((view) => view.content).join("\n");
}

export function documentProjectionUsage(
  excerpts: DocumentEvidenceResult["excerpts"],
): Pick<ExplorationUsage, "filesRead" | "excerptBytes"> {
  let filesRead = 0;
  let excerptBytes = 0;
  for (const windows of excerpts.values()) {
    const bytes = utf8ByteLength(documentProjectionText(windows));
    if (bytes === 0) continue;
    filesRead += 1;
    excerptBytes += bytes;
  }
  return { filesRead, excerptBytes };
}

const EMPTY_RESULT: DocumentEvidenceResult = {
  atoms: [],
  candidates: [],
  excerpts: new Map(),
  omitted: [],
  uncertainty: [],
};

// ─── Excerpt windowing over extracted text ───────────────────────────────────────

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).length;
}

// Splits the document's lines into non-overlapping windows of at most `windowBytes`. Line numbers
// index the extracted text projection itself (DOCX paragraph / XLSX row / PDF page lines, as
// `connectedDocumentLines` splits it), so a citation such as `[report.docx:1-40]` references a
// reproducible span of the extracted text rather than an original on-screen line.
function windowDocumentLines(
  lines: readonly string[],
  windowBytes: number,
): readonly ExcerptWindow[] {
  const windows: ExcerptWindow[] = [];
  let start = 0;
  let bytes = 0;
  const flush = (end: number): void => {
    if (end <= start) return;
    windows.push({
      // Named windows stay separate in the pack. Unnamed neighbours are merged there and then cut to
      // 8 KiB or the file's size on disk; the text of a compressed PDF is larger than its file.
      identity: `document-window:${String(start + 1)}-${String(end)}`,
      startLine: start + 1,
      endLine: end,
      content: lines.slice(start, end).join("\n"),
    });
    start = end;
    bytes = 0;
  };
  lines.forEach((line, index) => {
    const lineBytes = utf8ByteLength(line) + 1;
    if (bytes > 0 && bytes + lineBytes > windowBytes) flush(index);
    bytes += lineBytes;
  });
  flush(lines.length);
  return windows;
}

/** Window indexes by importance: what matches the question, the start, then a cross-section. */
function windowPriority(
  windows: readonly ExcerptWindow[],
  lines: readonly string[],
  scopePath: string,
  query: RetrievalQuery,
): readonly number[] {
  const matched = new Set<number>();
  const ranked = rankConnectedDocumentLines([{ path: scopePath, lines }], {
    mode: "keywords",
    query: query.text,
  });
  for (const { line } of ranked) {
    if (matched.size >= MATCHED_WINDOWS_MAX) break;
    matched.add(windows.findIndex((view) => line >= view.startLine && line <= view.endLine));
  }
  const spread = Array.from({ length: MAX_DOCUMENT_WINDOWS }, (_, index) =>
    Math.floor((index * windows.length) / MAX_DOCUMENT_WINDOWS),
  );
  return [...new Set([...matched, 0, ...spread])].filter((index) => index >= 0);
}

/** The leading part of a window that fits; undefined when not even one character does. */
function clippedWindow(window: ExcerptWindow, maxBytes: number): ExcerptWindow | undefined {
  const bytes = TEXT_ENCODER.encode(window.content);
  if (bytes.length <= maxBytes) return window;
  const content = new TextDecoder("utf-8", { fatal: false })
    .decode(bytes.subarray(0, Math.max(0, maxBytes)))
    .replace(/\uFFFD$/u, "");
  if (content.length === 0) return undefined;
  return {
    ...window,
    endLine: window.startLine + content.split("\n").length - 1,
    content,
  };
}

interface SelectedWindows {
  readonly windows: readonly ExcerptWindow[];
  readonly truncated: boolean;
}

/** The windows of a document that fit `maxBytes`, counted as the joined projection, in file order. */
function selectDocumentWindows(
  text: string,
  scopePath: string,
  query: RetrievalQuery,
  maxBytes: number,
): SelectedWindows {
  const lines = connectedDocumentLines(text);
  const fits = utf8ByteLength(lines.join("\n")) <= maxBytes;
  if (fits) {
    return { windows: windowDocumentLines(lines, MAX_DOCUMENT_WINDOW_BYTES), truncated: false };
  }
  const all = windowDocumentLines(lines, SELECTED_WINDOW_BYTES);
  const selected: ExcerptWindow[] = [];
  let remaining = maxBytes;
  for (const index of windowPriority(all, lines, scopePath, query)) {
    const window = all[index];
    if (window === undefined || selected.length >= MAX_DOCUMENT_WINDOWS) break;
    if (selected.length > 0 && remaining < MIN_DOCUMENT_GRANT_BYTES) break;
    const clipped = clippedWindow(window, remaining);
    if (clipped === undefined) break;
    selected.push(clipped);
    remaining -= utf8ByteLength(clipped.content) + 1;
  }
  selected.sort((left, right) => left.startLine - right.startLine);
  return {
    windows: selected,
    truncated: true,
  };
}

// ─── Atom construction ───────────────────────────────────────────────────────────

function documentQueryFingerprint(query: RetrievalQuery): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        kind: "document-extract",
        queryKind: query.kind,
        text: query.text,
        caseSensitive: query.caseSensitive,
      }),
    )
    .digest("hex")
    .slice(0, 16);
}

function documentAtom(
  scope: SelectedScope,
  scopePath: string,
  window: ExcerptWindow,
  queryFingerprint: string,
  nowMs: number,
): EvidenceAtom {
  const lineRange = { startLine: window.startLine, endLine: window.endLine };
  return {
    schemaVersion: scope.schemaVersion,
    stableId: evidenceAtomStableId({
      scopeId: scope.scopeId,
      scopePath,
      lineRange,
      provenanceKind: "document-extract",
      provenanceTool: "repo.documentExtract",
      queryFingerprint,
    }),
    scopePath,
    lineRange,
    score: 1,
    provenance: {
      kind: "document-extract",
      tool: "repo.documentExtract",
      queryFingerprint,
    },
    redactionState: "redacted",
    emittedAtMs: nowMs,
    ledgerRef: undefined,
  };
}

function documentCandidate(scopePath: string): CandidateFile {
  return {
    scopePath,
    score: 1,
    signals: [{ name: "document-extract", value: 1 }],
    omitted: undefined,
  };
}

// ─── Per-document processing ─────────────────────────────────────────────────────

interface MutableEvidence {
  readonly atoms: EvidenceAtom[];
  readonly candidates: CandidateFile[];
  readonly excerpts: Map<string, readonly ExcerptWindow[]>;
  readonly omitted: OmittedContextEntry[];
  readonly uncertainty: UncertaintyMarker[];
  totalExtractedBytes: number;
}

function remainingDocumentBytes(inputs: DocumentEvidenceInputs, acc: MutableEvidence): number {
  const sharedBytes =
    inputs.budget === undefined
      ? MAX_TOTAL_DOCUMENT_EXTRACTED_BYTES
      : inputs.budget.excerptBytesMax - (inputs.initialUsage?.excerptBytes ?? 0);
  return Math.max(
    0,
    Math.min(MAX_TOTAL_DOCUMENT_EXTRACTED_BYTES, sharedBytes) - acc.totalExtractedBytes,
  );
}

function documentFileCapacityReached(
  inputs: DocumentEvidenceInputs,
  acc: MutableEvidence,
): boolean {
  const fileGrant = inputs.budget?.filesReadMax ?? Number.POSITIVE_INFINITY;
  const used =
    (inputs.initialUsage?.filesRead ?? 0) + documentProjectionUsage(acc.excerpts).filesRead;
  return used >= fileGrant;
}

function omit(
  acc: MutableEvidence,
  scopePath: string,
  reason: CandidateOmissionReason,
  nowMs: number,
): void {
  acc.omitted.push({ scopePath, reason, omittedAtMs: nowMs });
}

/** Records the document atoms + excerpt windows, or an omission when nothing of it fits. */
function recordDocument(
  inputs: DocumentEvidenceInputs,
  scopePath: string,
  document: { readonly text: string; readonly truncated: boolean },
  queryFingerprint: string,
  acc: MutableEvidence,
): void {
  const nowMs = inputs.nowMs();
  const selection = selectDocumentWindows(
    document.text,
    scopePath,
    inputs.query,
    Math.min(MAX_DOCUMENT_EXTRACTED_BYTES, remainingDocumentBytes(inputs, acc)),
  );
  const { windows } = selection;
  if (windows.length === 0) {
    omit(acc, scopePath, "budget-exhausted", nowMs);
    return;
  }
  for (const window of windows) {
    acc.atoms.push(documentAtom(inputs.scope, scopePath, window, queryFingerprint, nowMs));
  }
  acc.candidates.push(documentCandidate(scopePath));
  acc.excerpts.set(scopePath, windows);
  acc.totalExtractedBytes += utf8ByteLength(documentProjectionText(windows));
  if (document.truncated || selection.truncated) {
    // Only a part of the document fits the request; disclose that the evidence is partial.
    acc.uncertainty.push({
      kind: "scope-incomplete",
      claim: `Document ${scopePath} was truncated to the extraction budget; its evidence is partial.`,
      impactedAtomIds: [],
      emittedAtMs: nowMs,
    });
  }
}

function documentGrantExhausted(inputs: DocumentEvidenceInputs, acc: MutableEvidence): boolean {
  const remaining = remainingDocumentBytes(inputs, acc);
  return (
    remaining <= 0 ||
    (acc.totalExtractedBytes > 0 && remaining < MIN_DOCUMENT_GRANT_BYTES) ||
    documentFileCapacityReached(inputs, acc)
  );
}

async function processDocument(
  inputs: DocumentEvidenceInputs,
  scopePath: string,
  queryFingerprint: string,
  acc: MutableEvidence,
): Promise<void> {
  if (documentDeadlineReached(inputs) || documentGrantExhausted(inputs, acc)) {
    omit(acc, scopePath, "budget-exhausted", inputs.nowMs());
    return;
  }
  const document = await readConnectedDocument(inputs, scopePath);
  if (!document.ok) {
    omit(acc, scopePath, document.reason, inputs.nowMs());
    return;
  }
  recordDocument(inputs, scopePath, document, queryFingerprint, acc);
}

// ─── Public entry ────────────────────────────────────────────────────────────────

const OMISSION_EXPLANATIONS: Partial<Readonly<Record<CandidateOmissionReason, string>>> = {
  "size-exceeded": "it is too large to read",
  "unsupported-format": "its format is not supported here",
  "no-text-layer": "it has no text layer (scanned pages; there is no OCR)",
  "redacted-only": "its content is withheld by the redaction policy",
  "malformed-document": "it is damaged",
  "encrypted-document": `it is ${PROTECTED_DOCUMENT_REASON}`,
  "budget-exhausted": "the space or time of this request was used up",
  "tool-unavailable": "it could not be opened",
};

// A path outside the connected scope is counted but never named.
function omissionClaim(entry: OmittedContextEntry): string | undefined {
  const explanation = OMISSION_EXPLANATIONS[entry.reason];
  return explanation === undefined ? undefined : `${entry.scopePath}: ${explanation}.`;
}

function disclosureMarker(
  omitted: readonly OmittedContextEntry[],
  nowMs: number,
): UncertaintyMarker {
  const named = omitted.flatMap((entry) => omissionClaim(entry) ?? []);
  return {
    kind: "scope-incomplete",
    claim: [
      `${String(omitted.length)} connected document(s) could not be used.`,
      ...named.slice(0, NAMED_SKIPPED_DOCUMENTS_MAX),
    ].join(" "),
    impactedAtomIds: [],
    emittedAtMs: nowMs,
  };
}

// Processes one connected scope entry: a supported document is extracted, a known-unsupported
// document format is reported, and anything else (code/text) is left to the code-first path.
async function processConnectedEntry(
  inputs: DocumentEvidenceInputs,
  entry: string,
  seen: Set<string>,
  queryFingerprint: string,
  acc: MutableEvidence,
): Promise<void> {
  if (!isValidScopePath(entry, { mustBeRelative: true })) {
    return;
  }
  const scopePath = entry.replaceAll("\\", "/");
  if (seen.has(scopePath)) {
    return;
  }
  seen.add(scopePath);
  const extractable = isExtractableConnectedDocumentPath(scopePath);
  const knownUnsupportedDocument = isUnsupportedDocumentPath(scopePath);
  if ((extractable || knownUnsupportedDocument) && isDenied(scopePath)) {
    omit(acc, scopePath, "outside-scope", inputs.nowMs());
    return;
  }
  if (extractable) {
    await processDocument(inputs, scopePath, queryFingerprint, acc);
    return;
  }
  if (knownUnsupportedDocument) {
    // A known-but-unsupported document container (e.g. legacy .doc): emit a stable diagnostic.
    omit(acc, scopePath, "unsupported-format", inputs.nowMs());
  }
}

// Enumerates the explicitly-connected document files in a `files` scope, extracts bounded redacted
// text from each, and returns request-local document evidence ready to merge into the grounded
// context-pack assembly. Returns empty evidence for any scope that is not an explicit `files`
// connection: the orchestrator turns the documents it selected inside a connected folder into such
// a scope (`grounded-folder-documents.ts`), and everything else stays on the code-first path.
export async function collectConnectedDocumentEvidence(
  inputs: DocumentEvidenceInputs,
): Promise<DocumentEvidenceResult> {
  if (inputs.scope.kind !== "files" || inputs.scope.explicitConnection !== true) {
    return EMPTY_RESULT;
  }
  throwIfDocumentCancelled(inputs.signal);
  const queryFingerprint = documentQueryFingerprint(inputs.query);
  const acc: MutableEvidence = {
    atoms: [],
    candidates: [],
    excerpts: new Map(),
    omitted: [],
    uncertainty: [],
    totalExtractedBytes: 0,
  };
  const seen = new Set<string>();
  for (const entry of inputs.scope.relativePaths) {
    throwIfDocumentCancelled(inputs.signal);
    await processConnectedEntry(inputs, entry, seen, queryFingerprint, acc); // NOSONAR typescript:S9382 -- documents share one byte budget, so each must settle before the next
    throwIfDocumentCancelled(inputs.signal);
  }
  // The skipped-document disclosure (one marker summarizing all omissions) plus any per-document
  // truncation markers accumulated during extraction.
  const uncertainty = [
    ...(acc.omitted.length > 0 ? [disclosureMarker(acc.omitted, inputs.nowMs())] : []),
    ...acc.uncertainty,
  ];
  return {
    atoms: acc.atoms,
    candidates: acc.candidates,
    excerpts: acc.excerpts,
    omitted: acc.omitted,
    uncertainty,
  };
}
