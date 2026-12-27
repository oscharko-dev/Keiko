// Progressive large-document extraction wiring (Epic #1160, Issue #1286).
//
// Routes a preflight-classified large document through the page-windowed ProgressiveExtractor and
// persists each window in its own transaction so the JS working set never holds the whole document
// text and an interrupted job leaves durable, resumable progress. Extracted text is stored as
// bounded per-window rows (document_text_windows) instead of a single document_texts column; the
// orchestrator's bounded chunk/embed pass reads it back through readDocumentTextSpan.
//
// Extraction resumes from the durable page/text-window checkpoint when the source, parser, policy,
// chunking, and embedding fingerprint remain compatible. Chunking/embedding resume still happens
// downstream through chunk/vector coverage reconciliation.

import type {
  CheckpointFingerprint,
  CheckpointIncompatibilityReason,
  CoverageQuality,
  DocumentId,
  DocumentRecord,
  EmbeddingModelIdentity,
  ExtractionCapabilityAvailability,
  ExtractionPhase,
  LargeDocumentExtractionStrategy,
  LargeDocumentResourcePolicy,
  ParserDiagnostic,
} from "@oscharko-dev/keiko-contracts";
import {
  checkpointCompatibility,
  LARGE_DOCUMENT_DIAGNOSTIC_CODES,
  largeDocumentPolicyFingerprint,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";

import { getCapsule } from "../capsule-lifecycle.js";
import { deleteChunksForDocument } from "../chunking/chunker-persist.js";
import {
  runProgressiveExtraction,
  type ProgressiveExtractionLog,
  type ProgressiveExtractionOptions,
  type ProgressiveExtractionSource,
  type ProgressiveExtractionSummary,
  type ProgressiveExtractionWindow,
  type ProgressiveExtractor,
} from "../parsers/index.js";
import { encryptedPdfDiagnostic, isPdfProtectionFailure } from "../parsers/pdf-parser.js";
import {
  selectExtractionCheckpoint,
  upsertExtractionCheckpoint,
} from "../indexing/checkpoint-persist.js";
import { pageReadDocumentDigest } from "../indexing/page-read-activity.js";
import {
  copyRows,
  EXTRACTION_TABLES,
  rollBackFailedTransaction,
} from "../indexing/document-version.js";
import { recognitionRefusal } from "../parsers/ocr/ocr-pipeline-parser.js";
import { openStagingStore, type KnowledgeStore } from "../store.js";
import { basenameOf, extensionOf, mediaTypeFor } from "./media-type.js";
import {
  READ_STARTED_CODE,
  deleteDependentRows,
  insertDiagnosticRow,
  insertDocumentRow,
  insertDocumentTextWindowRow,
  insertPageRow,
  insertParsedUnitRow,
  selectPageDiagnostics,
} from "./persist.js";
import { documentIdFor, type DiscoveryErrorCode, type ExtractionResult } from "./types.js";
import type { ExtractDocumentDeps, ExtractDocumentParams } from "./extract.js";
import { redactDiagnosticMessage } from "../privacy/diagnostic-redactor.js";
import { hasRetainedText, REFUSED_READING_SUFFIX } from "./recognition-reading.js";

export interface ProgressiveExtractContext {
  readonly policy: LargeDocumentResourcePolicy;
  readonly capabilities: ExtractionCapabilityAvailability;
  readonly extractors: readonly ProgressiveExtractor[];
  readonly jobId: string;
  readonly chunkingStrategyVersion: string;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly signal?: AbortSignal;
}

export function selectProgressiveExtractor(
  context: ProgressiveExtractContext,
  extension: string,
  mediaType: string,
): ProgressiveExtractor | undefined {
  return context.extractors.find((e) => e.matches({ extension, mediaType }));
}

interface SinkDeps {
  readonly store: KnowledgeStore;
  readonly capsuleId: ExtractDocumentParams["capsuleId"];
  readonly sourceId: string;
  readonly documentId: DocumentId;
  readonly jobId: string;
  readonly strategy: LargeDocumentExtractionStrategy;
  readonly fingerprint: CheckpointFingerprint;
  readonly retryCount: number;
  readonly createdAt: number;
  readonly now: () => number;
}

interface SinkState {
  unitIndex: number;
  windowIndex: number;
  pageCursor: number;
  objectCursor: number;
  characterCursor: number;
  extractedTextBytes: number;
  learnedFurniture: readonly string[];
  totalPages?: number;
}

function checkpointFor(
  deps: SinkDeps,
  state: SinkState,
  phase: ExtractionPhase,
  coverage: CoverageQuality,
  diagnostics: readonly ParserDiagnostic[],
): void {
  const at = deps.now();
  upsertExtractionCheckpoint(deps.store._internal.db, {
    capsuleId: deps.capsuleId,
    documentId: deps.documentId,
    jobId: deps.jobId,
    strategy: deps.strategy,
    phase,
    pageCursor: state.pageCursor,
    sectionCursor: 0,
    objectCursor: state.objectCursor,
    extractedTextBytes: state.extractedTextBytes,
    chunkCursor: 0,
    embeddedChunkCursor: 0,
    retryCount: deps.retryCount,
    coverage,
    fingerprint: deps.fingerprint,
    terminalDiagnostics: diagnostics,
    learnedFurniture: state.learnedFurniture,
    ...(state.totalPages === undefined ? {} : { totalPages: state.totalPages }),
    createdAt: deps.createdAt,
    updatedAt: at,
  });
}

function insertWindowDiagnostics(
  deps: SinkDeps,
  params: ExtractDocumentParams,
  windowIndex: number,
  diagnostics: readonly ParserDiagnostic[],
): void {
  redactDiagnostics(diagnostics, params).forEach((diagnostic, index) => {
    persistStandaloneDiagnostic(
      deps,
      { ...diagnostic, documentId: deps.documentId },
      `dw${String(windowIndex)}-${String(index)}`,
    );
  });
}

// Persist the window and its diagnostics with the cursor. A resumed reader starts after that
// cursor, so it needs the earlier refusals even when the previous process never finalized.
function persistWindow(
  deps: SinkDeps,
  params: ExtractDocumentParams,
  committed: SinkState,
  window: ProgressiveExtractionWindow,
): void {
  const db = deps.store._internal.db;
  const state = { ...committed };
  db.exec("BEGIN");
  try {
    // Passages cut before every page was read do not cover this window: the document is cut again.
    deleteChunksForDocument(db, deps.capsuleId, deps.documentId);
    for (const page of window.pages) insertPageRow(db, deps.capsuleId, page);
    for (const unit of window.units) {
      insertParsedUnitRow(
        db,
        deps.store._internal.contentCipher,
        deps.capsuleId,
        `${String(deps.documentId)}#u${String(state.unitIndex)}`,
        unit,
      );
      state.unitIndex += 1;
    }
    insertDocumentTextWindowRow(db, deps.store._internal.contentCipher, {
      capsuleId: deps.capsuleId,
      documentId: deps.documentId,
      windowIndex: state.windowIndex,
      characterStart: window.characterStart,
      characterEnd: window.characterStart + window.text.length,
      normalizedText: window.text,
    });
    insertWindowDiagnostics(deps, params, state.windowIndex, window.diagnostics);
    state.windowIndex += 1;
    state.pageCursor = window.lastPageNumber;
    state.objectCursor = window.objectCursor;
    state.characterCursor = window.characterStart + window.text.length;
    state.extractedTextBytes += Buffer.byteLength(window.text, "utf8");
    state.learnedFurniture = window.learnedFurniture ?? [];
    if (window.totalPages !== undefined) state.totalPages = window.totalPages;
    checkpointFor(deps, state, "extracting", "partial", []);
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
  Object.assign(committed, state);
}

// A resumed run finishes what a stopped one began, so what the stopped one reported at its end is
// replaced, not added to: its numbering starts over, and "cancelled" is no longer true. What it
// reported about single pages still is; the resumed run brings it along (`selectPageDiagnostics`).
function persistDiagnostics(deps: SinkDeps, diagnostics: readonly ParserDiagnostic[]): void {
  const db = deps.store._internal.db;
  const prefix = `${String(deps.documentId)}#d`;
  db.prepare(
    "DELETE FROM parser_diagnostics WHERE capsule_id = :capsule AND document_id = :document " +
      "AND substr(id, 1, length(:prefix)) = :prefix",
  ).run({ capsule: String(deps.capsuleId), document: String(deps.documentId), prefix });
  diagnostics.forEach((diagnostic, index) => {
    insertDiagnosticRow(db, {
      id: `${String(deps.documentId)}#d${String(index)}`,
      capsuleId: deps.capsuleId,
      diagnostic: { ...diagnostic, documentId: deps.documentId },
      createdAt: deps.now(),
    });
  });
}

function documentStatusFor(summary: ProgressiveExtractionSummary): DocumentRecord["status"] {
  if (summary.stopReason === "cancelled") return "pending";
  if (summary.extractedTextBytes > 0) return "extracted";
  if (summary.stopReason !== "completed") return "failed";
  const refusal = recognitionRefusal(summary.diagnostics);
  if (refusal === "engine-error" || refusal === "timeout") return "failed";
  if (summary.pageCount === 0) return "unsupported";
  return "extracted-image";
}

function finalizePhaseFor(summary: ProgressiveExtractionSummary): ExtractionPhase {
  if (summary.stopReason === "cancelled") return "cancelled";
  return "extracted";
}

// Finalizes a progressive extraction: updates the document status, persists redacted diagnostics,
// and writes the terminal extraction checkpoint with the measured coverage.
function finalize(
  deps: SinkDeps,
  state: SinkState,
  summary: ProgressiveExtractionSummary,
  document: DocumentRecord,
): void {
  const db = deps.store._internal.db;
  db.exec("BEGIN");
  try {
    db.prepare(
      "UPDATE documents SET status = :status, parser_version = :version WHERE capsule_id = :c AND id = :d",
    ).run({
      status: document.status,
      version: document.parser.parserVersion,
      c: deps.capsuleId,
      d: deps.documentId,
    });
    persistDiagnostics(deps, summary.diagnostics);
    checkpointFor(
      deps,
      state,
      document.status === "failed" ? "failed" : finalizePhaseFor(summary),
      summary.coverage,
      summary.diagnostics,
    );
    db.exec("COMMIT");
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
}

function buildFingerprint(
  context: ProgressiveExtractContext,
  extractor: ProgressiveExtractor,
  contentHash: string,
  embeddingIdentity: EmbeddingModelIdentity,
): CheckpointFingerprint {
  return {
    sourceContentHash: contentHash,
    parserVersion: `${extractor.strategyId}@${extractor.parserVersion}`,
    policyFingerprint: largeDocumentPolicyFingerprint(context.policy),
    chunkingStrategyVersion: context.chunkingStrategyVersion,
    embeddingIdentity,
  };
}

function parserDiagnostic(
  code: string,
  message: string,
  documentId: DocumentId,
  severity: ParserDiagnostic["severity"] = "warning",
): ParserDiagnostic {
  return { code, message, severity, documentId };
}

function redactionPrefixFor(params: ExtractDocumentParams): string {
  const { scope } = params.source;
  if (scope.kind === "folder") return scope.rootPath;
  if (scope.kind === "repository") return scope.repositoryRoot;
  return scope.rootPath;
}

function redactDiagnostic(
  diagnostic: ParserDiagnostic,
  params: ExtractDocumentParams,
): ParserDiagnostic {
  return {
    ...diagnostic,
    message: redactDiagnosticMessage(diagnostic.message, redactionPrefixFor(params)),
  };
}

function redactDiagnostics(
  diagnostics: readonly ParserDiagnostic[],
  params: ExtractDocumentParams,
): readonly ParserDiagnostic[] {
  return diagnostics.map((diagnostic) => redactDiagnostic(diagnostic, params));
}

function checkpointIncompatibleDiagnostic(
  documentId: DocumentId,
  reasons: readonly string[],
): ParserDiagnostic {
  return parserDiagnostic(
    LARGE_DOCUMENT_DIAGNOSTIC_CODES.CHECKPOINT_INCOMPATIBLE,
    `resume refused and restarted; changed: ${reasons.join(", ")}`,
    documentId,
    "warning",
  );
}

function retryLimitDiagnostic(documentId: DocumentId): ParserDiagnostic {
  return parserDiagnostic(
    LARGE_DOCUMENT_DIAGNOSTIC_CODES.RESOURCE_POLICY_EXCEEDED,
    "large-document retry count exceeded the configured resource policy",
    documentId,
    "error",
  );
}

function parserFailureDiagnostic(documentId: DocumentId): ParserDiagnostic {
  return parserDiagnostic(
    "MALFORMED_INPUT",
    "progressive parser rejected malformed or unsupported document",
    documentId,
    "error",
  );
}

// A read left the generation the extraction pinned before its first byte. Exported because the pin
// is established in extract.ts's progressive source while the failure it produces is persisted
// here; the two modules must agree on the type, and this direction is the existing import edge.
//
// It is a distinct class on purpose. A pin break is a property of the SOURCE — the file was
// replaced under an in-flight extraction — and it can surface from a hash chunk OR from a parser
// window. Mapping only the hash path and letting the parser path fall into the generic
// parser-failure catch below records a healthy document as MALFORMED_INPUT and destroys the only
// evidence that a replacement happened.
export class PinnedGenerationChangedError extends Error {
  public constructor() {
    super("selected file changed during range read");
    this.name = "PinnedGenerationChangedError";
  }
}

function pinnedGenerationChangedDiagnostic(documentId: DocumentId): ParserDiagnostic {
  return parserDiagnostic(
    LARGE_DOCUMENT_DIAGNOSTIC_CODES.SOURCE_CHANGED_DURING_EXTRACTION,
    "selected file changed while the extraction read it; no window from another generation was persisted",
    documentId,
    "error",
  );
}

function multimodalCapabilityDiagnostic(documentId: DocumentId): ParserDiagnostic {
  return parserDiagnostic(
    LARGE_DOCUMENT_DIAGNOSTIC_CODES.MULTIMODAL_CAPABILITY_UNAVAILABLE,
    "page image and diagram semantics were not extracted because no multimodal capability is configured; indexed with text-only coverage",
    documentId,
    "warning",
  );
}

function capabilityDiagnostics(
  context: ProgressiveExtractContext,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  summary: ProgressiveExtractionSummary,
): readonly ParserDiagnostic[] {
  if (summary.pageCount === 0) return [];
  if (mediaTypeFor(extensionOf(params.file.relativePath)) !== "application/pdf") return [];
  if (context.capabilities.multimodal === "available") return [];
  return [multimodalCapabilityDiagnostic(documentId)];
}

function coverageWithDiagnostics(
  base: CoverageQuality,
  diagnostics: readonly ParserDiagnostic[],
): CoverageQuality {
  if (
    recognitionRefusal(diagnostics) !== undefined ||
    diagnostics.some(
      (diagnostic) =>
        diagnostic.code === LARGE_DOCUMENT_DIAGNOSTIC_CODES.PARTIAL_COVERAGE ||
        diagnostic.code === LARGE_DOCUMENT_DIAGNOSTIC_CODES.OCR_CAPABILITY_UNAVAILABLE,
    )
  ) {
    return base === "none" ? "none" : "partial";
  }
  if (
    base === "complete" &&
    diagnostics.some(
      (diagnostic) =>
        diagnostic.code === LARGE_DOCUMENT_DIAGNOSTIC_CODES.MULTIMODAL_CAPABILITY_UNAVAILABLE,
    )
  ) {
    return "text-only";
  }
  return base;
}

function countRows(
  store: KnowledgeStore,
  table: "document_text_windows" | "parsed_units",
  capsuleId: ExtractDocumentParams["capsuleId"],
  documentId: DocumentId,
): number {
  const row = store._internal.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE capsule_id = :c AND document_id = :d`)
    .get({ c: String(capsuleId), d: String(documentId) }) as { readonly n: number };
  return row.n;
}

function maxWindowCharacterEnd(
  store: KnowledgeStore,
  capsuleId: ExtractDocumentParams["capsuleId"],
  documentId: DocumentId,
): number {
  const row = store._internal.db
    .prepare(
      "SELECT COALESCE(MAX(character_end), 0) AS n FROM document_text_windows WHERE capsule_id = :c AND document_id = :d",
    )
    .get({ c: String(capsuleId), d: String(documentId) }) as { readonly n: number };
  return row.n;
}

function progressiveDocumentRecord(
  params: ExtractDocumentParams,
  documentId: DocumentId,
  extractor: ProgressiveExtractor,
  contentHash: string,
  status: DocumentRecord["status"],
  now: number,
): DocumentRecord {
  return {
    id: documentId,
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    documentPath: params.file.relativePath,
    sizeBytes: params.file.sizeBytes,
    mediaType: mediaTypeFor(extensionOf(params.file.relativePath)),
    contentHash,
    parser:
      extractor.dependencyVersions === undefined
        ? { parserId: extractor.strategyId, parserVersion: extractor.parserVersion }
        : {
            parserId: extractor.strategyId,
            parserVersion: extractor.parserVersion,
            dependencyVersions: extractor.dependencyVersions,
          },
    lastExtractedAt: now,
    status,
    safeDisplayName: basenameOf(params.file.relativePath),
  };
}

function progressiveResult(
  params: ExtractDocumentParams,
  document: DocumentRecord,
  summary: ProgressiveExtractionSummary,
): ExtractionResult {
  const error = progressiveReadingError(document, summary);
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome:
      error === undefined
        ? { kind: "persisted", document }
        : { kind: "failed", document, error: { ...error, relativePath: params.file.relativePath } },
    diagnostics: summary.diagnostics,
  };
}

function progressiveReadingError(
  document: DocumentRecord,
  summary: ProgressiveExtractionSummary,
): { readonly code: DiscoveryErrorCode; readonly message: string } | undefined {
  if (summary.stopReason === "cancelled") {
    return {
      code: "CANCELLED",
      message: "progressive extraction cancelled with persisted partial progress",
    };
  }
  if (document.status !== "failed") return undefined;
  if (summary.stopReason !== "completed") {
    return {
      code: summary.stopReason === "timeout" ? "PARSER_TIMEOUT" : "OVERSIZED_FILE",
      message: "progressive extraction reached a resource limit before reading any text",
    };
  }
  return {
    code:
      recognitionRefusal(summary.diagnostics) === "timeout" ? "PARSER_TIMEOUT" : "PARSER_FAILED",
    message: "text recognition failed before it could read a page",
  };
}

// Inserts the document row (pending) and clears prior dependents/windows before the first window so
// the page/parsed-unit foreign keys resolve and a re-extract is idempotent.
function insertPendingDocument(
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  extractor: ProgressiveExtractor,
  contentHash: string,
  state: SinkState,
): void {
  const db = sinkDeps.store._internal.db;
  db.exec("BEGIN");
  try {
    insertDocumentRow(db, {
      id: sinkDeps.documentId,
      capsuleId: params.capsuleId,
      sourceId: sinkDeps.sourceId,
      documentPath: params.file.relativePath,
      sizeBytes: params.file.sizeBytes,
      mediaType: mediaTypeFor(extensionOf(params.file.relativePath)),
      contentHash,
      parserId: extractor.strategyId,
      parserVersion: extractor.parserVersion,
      lastExtractedAt: sinkDeps.now(),
      status: "pending",
      safeDisplayName: basenameOf(params.file.relativePath),
    });
    deleteDependentRows(db, params.capsuleId, sinkDeps.documentId);
    checkpointFor(sinkDeps, state, "extracting", "none", []);
    db.exec("COMMIT");
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
}

function persistStandaloneDiagnostic(
  deps: SinkDeps,
  diagnostic: ParserDiagnostic,
  suffix: string,
): void {
  insertDiagnosticRow(deps.store._internal.db, {
    id: `${String(deps.documentId)}#${suffix}`,
    capsuleId: deps.capsuleId,
    diagnostic,
    createdAt: deps.now(),
  });
}

function insertProgressiveFailureRows(
  deps: SinkDeps,
  params: ExtractDocumentParams,
  extractor: ProgressiveExtractor,
  contentHash: string,
  state: SinkState,
  diagnostic: ParserDiagnostic,
): ParserDiagnostic {
  const db = deps.store._internal.db;
  const now = deps.now();
  const redactedDiagnostic = redactDiagnostic(diagnostic, params);
  db.exec("BEGIN");
  try {
    insertDocumentRow(db, {
      id: deps.documentId,
      capsuleId: params.capsuleId,
      sourceId: deps.sourceId,
      documentPath: params.file.relativePath,
      sizeBytes: params.file.sizeBytes,
      mediaType: mediaTypeFor(extensionOf(params.file.relativePath)),
      contentHash,
      parserId: extractor.strategyId,
      parserVersion: extractor.parserVersion,
      lastExtractedAt: now,
      status: "failed",
      safeDisplayName: basenameOf(params.file.relativePath),
    });
    insertDiagnosticRow(db, {
      id: `${String(deps.documentId)}#progressive-failure`,
      capsuleId: params.capsuleId,
      diagnostic: redactedDiagnostic,
      createdAt: now,
    });
    checkpointFor(deps, state, "failed", state.pageCursor > 0 ? "partial" : "none", [
      redactedDiagnostic,
    ]);
    db.exec("COMMIT");
  } catch (cause) {
    db.exec("ROLLBACK");
    throw cause;
  }
  return redactedDiagnostic;
}

// What ended a progressive extraction, carried as one value so the persisted diagnostic and the
// returned DiscoveryError describe the SAME cause. A parser that rejects the document and a source
// that was replaced under the parser are different failures and must not share a classification.
interface ProgressiveFailure {
  readonly diagnostic: ParserDiagnostic;
  readonly code: DiscoveryErrorCode;
}

function parserFailure(diagnostic: ParserDiagnostic): ProgressiveFailure {
  return { diagnostic, code: "PARSER_FAILED" };
}

function progressiveFailureResult(
  deps: SinkDeps,
  params: ExtractDocumentParams,
  extractor: ProgressiveExtractor,
  contentHash: string,
  failure: ProgressiveFailure,
): ExtractionResult {
  const { diagnostic } = failure;
  const document = progressiveDocumentRecord(
    params,
    deps.documentId,
    extractor,
    contentHash,
    "failed",
    deps.now(),
  );
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome: {
      kind: "failed",
      document,
      error: {
        code: failure.code,
        message: diagnostic.message,
        relativePath: params.file.relativePath,
      },
    },
    diagnostics: [diagnostic],
  };
}

function persistProgressiveFailure(
  deps: SinkDeps,
  params: ExtractDocumentParams,
  extractor: ProgressiveExtractor,
  contentHash: string,
  state: SinkState,
  failure: ProgressiveFailure,
): ExtractionResult {
  const redactedDiagnostic = insertProgressiveFailureRows(
    deps,
    params,
    extractor,
    contentHash,
    state,
    failure.diagnostic,
  );
  return progressiveFailureResult(deps, params, extractor, contentHash, {
    ...failure,
    diagnostic: redactedDiagnostic,
  });
}

function extractionOptionsFor(
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  documentId: DocumentId,
  now: () => number,
  state: SinkState,
  resume: boolean,
  log: ProgressiveExtractionLog | undefined,
): ProgressiveExtractionOptions {
  const extension = extensionOf(params.file.relativePath);
  return {
    documentId,
    extension,
    mediaType: mediaTypeFor(extension),
    policy: context.policy,
    now,
    ...(context.signal === undefined ? {} : { signal: context.signal }),
    ...(resume
      ? {
          resumeFromPage: state.pageCursor,
          resumeCharacterStart: state.characterCursor,
          resumeWindowIndex: state.windowIndex,
          resumeObjectCursor: state.objectCursor,
          resumeExtractedTextBytes: state.extractedTextBytes,
          // KEIKO-0172: `extracted_text_bytes` is already persisted in
          // extraction_checkpoints and is byte-identical in meaning to WindowTextBuilder's
          // `hasEmittedAnyPage`: addPage only appends text (and only bumps
          // extractedTextBytes) when pageText.length > 0, so >0 iff at least one prior page
          // emitted real text. Deriving the flag from this existing column avoids a
          // schema migration while restoring the correct anyPageEmitted seed for resume —
          // an all-textless pre-resume prefix leaves the flag false, matching a continuous
          // single-pass extraction of the same source.
          resumeAnyPageEmitted: state.extractedTextBytes > 0,
          resumeLearnedFurniture: state.learnedFurniture,
        }
      : {}),
    ...(log === undefined ? {} : { log }),
  };
}

function progressiveLogFor(
  deps: ExtractDocumentDeps,
  documentId: DocumentId,
): ProgressiveExtractionLog | undefined {
  if (deps.logSink === undefined || deps.logContext === undefined) return undefined;
  const documentIdDigest = pageReadDocumentDigest(String(documentId));
  return { sink: deps.logSink, context: { ...deps.logContext, documentIdDigest } };
}

interface BuildSinkDepsOptions {
  readonly deps: ExtractDocumentDeps;
  readonly params: ExtractDocumentParams;
  readonly context: ProgressiveExtractContext;
  readonly extractor: ProgressiveExtractor;
  readonly documentId: DocumentId;
  readonly contentHash: string;
  readonly retryCount: number;
  readonly createdAt: number;
}

function buildSinkDeps(options: BuildSinkDepsOptions): SinkDeps {
  const { deps, params, context, extractor, documentId, contentHash, retryCount, createdAt } =
    options;
  const capsule = getCapsule(deps.store, params.capsuleId);
  if (capsule === undefined) {
    throw new Error(
      `progressive extraction requires an existing capsule: ${String(params.capsuleId)}`,
    );
  }
  return {
    store: deps.store,
    capsuleId: params.capsuleId,
    sourceId: String(params.source.id),
    documentId,
    jobId: context.jobId,
    strategy: extractor.strategyId,
    fingerprint: buildFingerprint(context, extractor, contentHash, capsule.embeddingModelIdentity),
    retryCount,
    createdAt,
    now: deps.store._internal.now,
  };
}

interface ExistingCheckpointPlan {
  readonly state: SinkState;
  readonly retryCount: number;
  readonly createdAt: number;
  readonly resume: boolean;
  readonly startupDiagnostics: readonly ParserDiagnostic[];
  readonly failure?: ExtractionResult;
}

function emptySinkState(): SinkState {
  return {
    unitIndex: 0,
    windowIndex: 0,
    pageCursor: 0,
    objectCursor: 0,
    characterCursor: 0,
    extractedTextBytes: 0,
    learnedFurniture: [],
  };
}

function checkpointSinkState(
  store: KnowledgeStore,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  checkpoint: ReturnType<typeof selectExtractionCheckpoint>,
): SinkState {
  return {
    unitIndex: countRows(store, "parsed_units", params.capsuleId, documentId),
    windowIndex: countRows(store, "document_text_windows", params.capsuleId, documentId),
    pageCursor: checkpoint?.pageCursor ?? 0,
    objectCursor: checkpoint?.objectCursor ?? 0,
    characterCursor: maxWindowCharacterEnd(store, params.capsuleId, documentId),
    extractedTextBytes: checkpoint?.extractedTextBytes ?? 0,
    learnedFurniture: checkpoint?.learnedFurniture ?? [],
    ...knownTotalPages(checkpoint?.totalPages),
  };
}

/** The document's real page count when an earlier window recorded one; old rows carry none. */
function knownTotalPages(totalPages: number | undefined): { readonly totalPages?: number } {
  return totalPages === undefined ? {} : { totalPages };
}

function planForMissingCheckpoint(createdAt: number): ExistingCheckpointPlan {
  return {
    state: emptySinkState(),
    retryCount: 0,
    createdAt,
    resume: false,
    startupDiagnostics: [],
  };
}

interface RetryExceededPlanOptions {
  readonly deps: ExtractDocumentDeps;
  readonly params: ExtractDocumentParams;
  readonly context: ProgressiveExtractContext;
  readonly extractor: ProgressiveExtractor;
  readonly contentHash: string;
  readonly provisional: SinkDeps;
  readonly existing: NonNullable<ReturnType<typeof selectExtractionCheckpoint>>;
  readonly state: SinkState;
  readonly retryCount: number;
}

function retryExceededPlan(options: RetryExceededPlanOptions): ExistingCheckpointPlan {
  const {
    deps,
    params,
    context,
    extractor,
    contentHash,
    provisional,
    existing,
    state,
    retryCount,
  } = options;
  const sinkDeps = buildSinkDeps({
    deps,
    params,
    context,
    extractor,
    documentId: provisional.documentId,
    contentHash,
    retryCount,
    createdAt: existing.createdAt,
  });
  return {
    state,
    retryCount,
    createdAt: existing.createdAt,
    resume: false,
    startupDiagnostics: [],
    failure: persistProgressiveFailure(
      sinkDeps,
      params,
      extractor,
      contentHash,
      state,
      parserFailure(retryLimitDiagnostic(provisional.documentId)),
    ),
  };
}

// Learned state that cannot be read refuses the resume: a run that starts over reads the document
// right, and one that goes on without it keeps lines a continuous run removes.
function checkpointRefusals(
  existing: NonNullable<ReturnType<typeof selectExtractionCheckpoint>>,
  fingerprint: CheckpointFingerprint,
): readonly CheckpointIncompatibilityReason[] {
  const compat = checkpointCompatibility(existing.fingerprint, fingerprint);
  const reasons = compat.compatible ? [] : compat.reasons;
  return existing.learnedFurniture === undefined ? [...reasons, "learned-state"] : reasons;
}

// `embedding`: a crash or an internal error interrupted the document while its passages were embedded.
// The document goes on from there; its passages stay unless pages are left to read or the run is forced.
const RESUMABLE_PHASES: ReadonlySet<ExtractionPhase> = new Set([
  "extracting",
  "embedding",
  "cancelled",
]);

function planForExistingCheckpoint(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  extractor: ProgressiveExtractor,
  contentHash: string,
  provisional: SinkDeps,
  existing: NonNullable<ReturnType<typeof selectExtractionCheckpoint>>,
): ExistingCheckpointPlan {
  const reasons = checkpointRefusals(existing, provisional.fingerprint);
  if (reasons.length > 0) {
    return {
      ...planForMissingCheckpoint(provisional.createdAt),
      startupDiagnostics: [checkpointIncompatibleDiagnostic(provisional.documentId, reasons)],
    };
  }
  if (!RESUMABLE_PHASES.has(existing.phase) || existing.pageCursor <= 0) {
    return planForMissingCheckpoint(provisional.createdAt);
  }
  // A run that a crash, a killed process or an internal error stopped spends one of the bounded
  // retries: a document that brings the reader down each time must not do so forever. Passages
  // embedded by an ordinary run, or a completed document, give them back. A run that was paused
  // or shut down cleanly stopped on purpose; resuming it is ordinary work and spends nothing, so a
  // person who pauses a large document often never loses it (owner decision 2026-11-24).
  const retryCount = existing.phase === "cancelled" ? existing.retryCount : existing.retryCount + 1;
  const state = checkpointSinkState(deps.store, params, provisional.documentId, existing);
  if (retryCount > context.policy.maxRetryCount) {
    return retryExceededPlan({
      deps,
      params,
      context,
      extractor,
      contentHash,
      provisional,
      existing,
      state,
      retryCount,
    });
  }
  return {
    state,
    retryCount,
    createdAt: existing.createdAt,
    resume: true,
    startupDiagnostics: selectPageDiagnostics(
      deps.store._internal.db,
      params.capsuleId,
      provisional.documentId,
    ),
  };
}

function persistProgressiveStartup(
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  extractor: ProgressiveExtractor,
  contentHash: string,
  plan: ExistingCheckpointPlan,
): void {
  if (plan.resume) {
    checkpointFor(sinkDeps, plan.state, "extracting", "partial", plan.startupDiagnostics);
    return;
  }
  insertPendingDocument(sinkDeps, params, extractor, contentHash, plan.state);
  plan.startupDiagnostics.forEach((diagnostic, index) => {
    persistStandaloneDiagnostic(
      sinkDeps,
      redactDiagnostic(diagnostic, params),
      `startup-d${String(index)}`,
    );
  });
  if (plan.startupDiagnostics.length > 0) {
    checkpointFor(
      sinkDeps,
      plan.state,
      "extracting",
      "none",
      redactDiagnostics(plan.startupDiagnostics, params),
    );
  }
}

// The window reads below are pinned to one file generation, so this catch has to tell the two
// failure causes apart: the parser rejecting the document, and the document being replaced under
// the parser. Both end the extraction, but they are diagnosed — and acted on — differently.
type ProgressiveRunOutcome =
  | { readonly kind: "summary"; readonly summary: ProgressiveExtractionSummary }
  | { readonly kind: "failed"; readonly failure: ProgressiveFailure };

// A pin break gets the SAME classification the hash path already returns for this cause: the file
// left the pinned generation, which is a read-surface failure, not a malformed document.
// A protected file is not damaged either: the text of the unprotected version must not stay behind.
function progressiveRunFailure(cause: unknown, documentId: DocumentId): ProgressiveFailure {
  if (cause instanceof PinnedGenerationChangedError) {
    return { diagnostic: pinnedGenerationChangedDiagnostic(documentId), code: "READ_FAILED" };
  }
  if (isPdfProtectionFailure(cause)) {
    return { diagnostic: encryptedPdfDiagnostic(documentId), code: "ENCRYPTED_DOCUMENT" };
  }
  return parserFailure(parserFailureDiagnostic(documentId));
}

async function tryRunProgressiveExtraction(
  extractor: ProgressiveExtractor,
  source: ProgressiveExtractionSource,
  options: ProgressiveExtractionOptions,
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  state: SinkState,
): Promise<ProgressiveRunOutcome> {
  try {
    const summary = await runProgressiveExtraction(extractor, source, options, {
      onWindow: (window): void => {
        persistWindow(sinkDeps, params, state, window);
      },
    });
    return { kind: "summary", summary };
  } catch (cause) {
    return {
      kind: "failed",
      failure: progressiveRunFailure(cause, sinkDeps.documentId),
    };
  }
}

function summaryWithDiagnostics(
  context: ProgressiveExtractContext,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  summary: ProgressiveExtractionSummary,
  startupDiagnostics: readonly ParserDiagnostic[],
): ProgressiveExtractionSummary {
  const diagnostics = redactDiagnostics(
    [
      ...startupDiagnostics,
      ...summary.diagnostics,
      ...capabilityDiagnostics(context, params, documentId, summary),
    ],
    params,
  );
  return {
    ...summary,
    diagnostics,
    coverage: coverageWithDiagnostics(summary.coverage, diagnostics),
  };
}

interface ProgressiveStart {
  readonly documentId: DocumentId;
  readonly provisionalSinkDeps: SinkDeps;
  readonly plan: ExistingCheckpointPlan;
}

function progressiveDocumentId(
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
): DocumentId {
  return documentIdFor({
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: context.relativePath,
  });
}

function planForCheckpoint(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  extractor: ProgressiveExtractor,
  contentHash: string,
  provisional: SinkDeps,
): ExistingCheckpointPlan {
  const existing = selectExtractionCheckpoint(
    deps.store._internal.db,
    params.capsuleId,
    provisional.documentId,
  );
  if (existing === undefined) return planForMissingCheckpoint(provisional.createdAt);
  return planForExistingCheckpoint(
    deps,
    params,
    context,
    extractor,
    contentHash,
    provisional,
    existing,
  );
}

function buildProgressiveStart(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  contentHash: string,
  extractor: ProgressiveExtractor,
): ProgressiveStart {
  const documentId = progressiveDocumentId(params, context);
  const provisionalSinkDeps = buildSinkDeps({
    deps,
    params,
    context,
    extractor,
    documentId,
    contentHash,
    retryCount: 0,
    createdAt: deps.store._internal.now(),
  });
  return {
    documentId,
    provisionalSinkDeps,
    plan: planForCheckpoint(deps, params, context, extractor, contentHash, provisionalSinkDeps),
  };
}

function sinkDepsForPlan(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  extractor: ProgressiveExtractor,
  contentHash: string,
  start: ProgressiveStart,
): SinkDeps {
  const { plan, provisionalSinkDeps } = start;
  if (
    plan.retryCount === provisionalSinkDeps.retryCount &&
    plan.createdAt === provisionalSinkDeps.createdAt
  ) {
    return provisionalSinkDeps;
  }
  return buildSinkDeps({
    deps,
    params,
    context,
    extractor,
    documentId: start.documentId,
    contentHash,
    retryCount: plan.retryCount,
    createdAt: plan.createdAt,
  });
}

function finalizeProgressiveSuccess(
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  contentHash: string,
  extractor: ProgressiveExtractor,
  plan: ExistingCheckpointPlan,
  summary: ProgressiveExtractionSummary,
): ExtractionResult {
  const finalSummary = summaryWithDiagnostics(
    context,
    params,
    sinkDeps.documentId,
    summary,
    plan.startupDiagnostics,
  );
  const record = progressiveDocumentRecord(
    params,
    sinkDeps.documentId,
    extractor,
    contentHash,
    documentStatusFor(finalSummary),
    sinkDeps.now(),
  );
  const document =
    finalSummary.stopReason !== "cancelled" &&
    recognitionRefusal(finalSummary.diagnostics) !== undefined
      ? {
          ...record,
          parser: {
            ...record.parser,
            parserVersion: `${record.parser.parserVersion}${REFUSED_READING_SUFFIX}`,
          },
        }
      : record;
  finalize(sinkDeps, plan.state, finalSummary, document);
  return progressiveResult(params, document, finalSummary);
}

interface PlannedProgressiveRun {
  readonly log: ProgressiveExtractionLog | undefined;
  readonly source: ProgressiveExtractionSource;
  readonly contentHash: string;
  readonly extractor: ProgressiveExtractor;
  readonly plan: ExistingCheckpointPlan;
}

async function runPlannedProgressiveExtraction(
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  run: PlannedProgressiveRun,
): Promise<ExtractionResult> {
  const { log, source, contentHash, extractor, plan } = run;
  const outcome = await tryRunProgressiveExtraction(
    extractor,
    source,
    extractionOptionsFor(
      params,
      context,
      sinkDeps.documentId,
      sinkDeps.now,
      plan.state,
      plan.resume,
      log,
    ),
    sinkDeps,
    params,
    plan.state,
  );
  if (outcome.kind === "failed") {
    return persistProgressiveFailure(
      sinkDeps,
      params,
      extractor,
      contentHash,
      plan.state,
      outcome.failure,
    );
  }
  return finalizeProgressiveSuccess(
    sinkDeps,
    params,
    context,
    contentHash,
    extractor,
    plan,
    outcome.summary,
  );
}

type CheckReplacementReading = (
  replacement: ExtractionResult,
  staged: KnowledgeStore,
) => ExtractionResult | undefined;

function prepareReadingStore(
  live: KnowledgeStore,
  staged: KnowledgeStore,
  params: ExtractDocumentParams,
): void {
  const from = live._internal.db;
  const to = staged._internal.db;
  const c = params.capsuleId;
  const s = params.source.id;
  copyRows(from, to, "capsules", "WHERE id = :c", { c });
  copyRows(from, to, "knowledge_sources", "WHERE id = :s", { s });
  copyRows(from, to, "capsule_sources", "WHERE capsule_id = :c AND id = :s", { c, s });
}

function publishProgressiveReading(
  live: KnowledgeStore,
  staged: KnowledgeStore,
  document: DocumentRecord,
): void {
  const { db } = live._internal;
  const { capsuleId, id, parser } = document;
  db.exec("BEGIN IMMEDIATE");
  try {
    insertDocumentRow(db, {
      ...document,
      sourceId: String(document.sourceId),
      parserId: parser.parserId,
      parserVersion: parser.parserVersion,
    });
    deleteDependentRows(db, capsuleId, id);
    const stagedDb = staged._internal.db;
    for (const table of [...EXTRACTION_TABLES, "parsed_units", "parser_diagnostics"]) {
      copyRows(stagedDb, db, table, "WHERE capsule_id = :c AND document_id = :d", {
        c: capsuleId,
        d: id,
      });
    }
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
}

// The one limit on reads that end the process, for a new document and for a replacement. The live
// store notes each start against the bytes and the reader. A read that ends by itself drops the
// note. An aborted one (a pause, or Keiko closing) keeps what was counted before, at once, because
// the process may end before the read has unwound. Above the limit nothing is read; the note stays.
function readNoteId(sinkDeps: SinkDeps): string {
  return `${String(sinkDeps.documentId)}#read-start`;
}

function clearReadNote(sinkDeps: SinkDeps): void {
  sinkDeps.store._internal.db
    .prepare("DELETE FROM parser_diagnostics WHERE capsule_id = :c AND id = :id")
    .run({ c: sinkDeps.capsuleId, id: readNoteId(sinkDeps) });
}

function unfinishedReads(sinkDeps: SinkDeps, reading: string): number {
  const row = sinkDeps.store._internal.db
    .prepare("SELECT message FROM parser_diagnostics WHERE capsule_id = :c AND id = :id")
    .get({ c: sinkDeps.capsuleId, id: readNoteId(sinkDeps) }) as
    { readonly message: string } | undefined;
  const [noted, count] = row?.message.split(" ") ?? [];
  return noted === reading ? Number(count) : 0;
}

// One transaction: a note that cannot be written leaves the earlier count in place.
function noteReadStart(sinkDeps: SinkDeps, reading: string, starts: number): void {
  const { db } = sinkDeps.store._internal;
  db.exec("BEGIN");
  try {
    clearReadNote(sinkDeps);
    persistStandaloneDiagnostic(
      sinkDeps,
      parserDiagnostic(
        READ_STARTED_CODE,
        `${reading} ${String(starts)}`,
        sinkDeps.documentId,
        "info",
      ),
      "read-start",
    );
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
}

interface CountedRead {
  readonly run: PlannedProgressiveRun;
  readonly read: () => Promise<ExtractionResult>;
  readonly refuse: (failure: ProgressiveFailure) => ExtractionResult;
}

async function runCountedRead(
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  { run, read, refuse }: CountedRead,
): Promise<ExtractionResult> {
  const reading = `${run.contentHash}:${run.extractor.parserVersion}`;
  const earlier = unfinishedReads(sinkDeps, reading);
  if (earlier > context.policy.maxRetryCount) {
    return refuse(parserFailure(retryLimitDiagnostic(sinkDeps.documentId)));
  }
  noteReadStart(sinkDeps, reading, earlier + 1);
  const uncount = (): void => {
    if (earlier > 0) noteReadStart(sinkDeps, reading, earlier);
    else clearReadNote(sinkDeps);
  };
  const signal = params.parserOptions?.signal;
  // A listener that throws ends the process. As a promise the write still happens at once, and a
  // failure of it ends this read in the finally below, like any other.
  let atAbort = Promise.resolve();
  const uncountAtAbort = (): void => {
    atAbort = new Promise<void>((resolve) => {
      uncount();
      resolve();
    });
    void atAbort.catch(() => undefined);
  };
  signal?.addEventListener("abort", uncountAtAbort, { once: true });
  try {
    return await read();
  } finally {
    signal?.removeEventListener("abort", uncountAtAbort);
    await atAbort;
    if (signal?.aborted === true) uncount();
    else clearReadNote(sinkDeps);
  }
}

// A large document read straight into the live store: its row exists before the read starts.
async function runDirectExtraction(
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  run: PlannedProgressiveRun,
): Promise<ExtractionResult> {
  persistProgressiveStartup(sinkDeps, params, run.extractor, run.contentHash, run.plan);
  return runCountedRead(sinkDeps, params, context, {
    run,
    read: () => runPlannedProgressiveExtraction(sinkDeps, params, context, run),
    refuse: (failure) =>
      persistProgressiveFailure(
        sinkDeps,
        params,
        run.extractor,
        run.contentHash,
        run.plan.state,
        failure,
      ),
  });
}

async function runProgressiveReplacement(
  sinkDeps: SinkDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  run: PlannedProgressiveRun,
  checkReading: CheckReplacementReading,
): Promise<ExtractionResult> {
  const staged = openStagingStore(sinkDeps.store);
  try {
    prepareReadingStore(sinkDeps.store, staged, params);
    const stagedDeps = { ...sinkDeps, store: staged };
    persistProgressiveStartup(stagedDeps, params, run.extractor, run.contentHash, run.plan);
    const replacement = await runPlannedProgressiveExtraction(stagedDeps, params, context, run);
    const retained = checkReading(replacement, staged);
    if (retained !== undefined) return retained;
    publishProgressiveReading(sinkDeps.store, staged, replacement.outcome.document);
    return replacement;
  } finally {
    staged.close();
  }
}

// Runs the page-windowed progressive extraction for one large document and persists it bounded.
// The caller supplies a bounded byte source and a hash computed through bounded reads; extracted
// text, pages, and checkpoints are flushed per window so peak memory does not scale with the raw
// document size.
export async function extractDocumentProgressive(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  source: ProgressiveExtractionSource,
  contentHash: string,
  extractor: ProgressiveExtractor,
  checkReading: CheckReplacementReading,
): Promise<ExtractionResult> {
  const start = buildProgressiveStart(deps, params, context, contentHash, extractor);
  if (start.plan.failure !== undefined) return start.plan.failure;
  const sinkDeps = sinkDepsForPlan(deps, params, context, extractor, contentHash, start);
  const run = {
    log: progressiveLogFor(deps, sinkDeps.documentId),
    source,
    contentHash,
    extractor,
    plan: start.plan,
  };
  if (
    !start.plan.resume &&
    hasRetainedText(deps.store._internal.db, params.capsuleId, sinkDeps.documentId)
  ) {
    return runCountedRead(sinkDeps, params, context, {
      run,
      read: () => runProgressiveReplacement(sinkDeps, params, context, run, checkReading),
      // The kept reading stays as it is: the refusal is only judged, never written over it.
      refuse: (failure) => {
        const refused = progressiveFailureResult(
          sinkDeps,
          params,
          run.extractor,
          run.contentHash,
          failure,
        );
        return checkReading(refused, sinkDeps.store) ?? refused;
      },
    });
  }
  return runDirectExtraction(sinkDeps, params, context, run);
}
