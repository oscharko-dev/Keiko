// Per-file extraction (Epic #189, Issue #194). Given a discovered file, a parser registry,
// and an open KnowledgeStore, this module:
//
//   1. Resolves the file's realPath through the WorkspaceFs port and re-asserts the
//      realpath-containment gate (defence in depth — the walker already filtered, but a
//      consumer calling extractDocument() directly must not bypass the boundary).
//   2. Reads bytes via WorkspaceFs.readFileBytes (the boundary-checked byte-read path).
//   3. Computes the content hash (SHA-256 hex) over the raw bytes.
//   4. Detects the incremental fast-path: if a documents row with the same id already has
//      this content_hash AND status="extracted"/"extracted-image"/"unsupported", we skip the parse entirely
//      and leave last_extracted_at untouched.
//   5. Resolves a parser through the registry; rejects an oversized file BEFORE we hand it
//      to the parser (the OVERSIZED_FILE diagnostic is the same code parsers emit).
//   6. Inside a single transaction: REPLACEs the documents row, deletes prior dependent
//      rows, then inserts the new pages/sections/parsed_units/diagnostics.

import type { StartedLargeReading } from "../indexing/large-reading-retry.js";
import { isTabularParser } from "../parsers/tabular.js";
import { createHash } from "node:crypto";

import type {
  CoverageQuality,
  DocumentId,
  DocumentRecord,
  ExtractionCapabilityAvailability,
  ExtractionPhase,
  KnowledgeCapsuleId,
  KnowledgeSource,
  KnowledgeSourceScope,
  LargeDocumentExtractionStrategy,
  LargeDocumentResourcePolicy,
  PageRecord,
  ParsedUnit,
  ParserDiagnostic,
  ParserResult,
} from "@oscharko-dev/keiko-contracts";
import {
  DEFAULT_EXTRACTION_CAPABILITY_AVAILABILITY,
  DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
  largeDocumentPolicyFingerprint,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { isSafeScopePath } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-paths";
import { DOCUMENT_STATUSES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import type { WorkspaceFs, WorkspaceStat } from "@oscharko-dev/keiko-workspace";
import {
  isDenied,
  PathDeniedError,
  resolveExistingAllowedWorkspaceRealRoot,
} from "@oscharko-dev/keiko-workspace";
import {
  isWorkspacePathSnapshotCurrent,
  type WorkspaceFileReader,
} from "@oscharko-dev/keiko-workspace/internal/fs";

import {
  type AsyncParserAdapter,
  type ParserAdapter,
  type ParserOptions,
  type ParserRegistry,
  type ParserSelectionInput,
  type ProgressiveExtractor,
  buildParserOptions,
  createProgressivePdfExtractor,
  classifyLargeDocument,
  isLegacyBinaryOfficeFormat,
  legacyFormatDiagnostic,
  unsupportedParser,
  usesProgressivePath,
  type ProgressiveExtractionSource,
} from "../parsers/index.js";
import { failureCauseOf, withFailureCause } from "../failure-cause.js";
import { DEFAULT_CHUNKING_STRATEGY_KEY } from "../chunking/types.js";
import {
  MAX_PDF_DOCUMENT_BLOB_BYTES,
  PDF_DOCUMENT_BLOB_MEDIA_TYPE,
  persistPdfDocumentBlobInTransaction,
} from "../document-blob-store.js";
import {
  extractDocumentProgressive,
  PinnedGenerationChangedError,
  selectProgressiveExtractor,
  type ProgressiveExtractContext,
} from "./extract-progressive.js";
import type { InternalParserResult } from "../parsers/types.js";
import { redactDiagnosticMessage } from "../privacy/diagnostic-redactor.js";
import type { KnowledgeStore } from "../store.js";
import { getCapsule } from "../capsule-lifecycle.js";
import { upsertExtractionCheckpoint } from "../indexing/checkpoint-persist.js";
import type { IndexingLogContext } from "../indexing/types.js";
import { invalidateVectorIndexStateForCapsules } from "../indexing/vector-persist.js";
import type { KnowledgeLogSink } from "../knowledge-log.js";
import { basenameOf, extensionOf, mediaTypeFor } from "./media-type.js";
import { compileGlobList, matchesAny, type CompiledGlob } from "./glob.js";
import {
  deleteDependentRows,
  insertDiagnosticRow,
  insertDocumentRow,
  insertDocumentTextRow,
  insertPageRow,
  insertParsedUnitRow,
  insertSectionRow,
  readExistingDocumentRow,
  resolveDocumentStructure,
  updateDocumentStatusRow,
  withdrawStoredDocumentBlob,
} from "./persist.js";
import {
  decideRecognitionReading,
  hasRetainedText,
  readablePagesInStore,
  REFUSED_READING_SUFFIX,
} from "./recognition-reading.js";
import { decodeUtf8 } from "../parsers/_internal.js";
import {
  documentIdFor,
  type DiscoveredFile,
  type DiscoveryError,
  type DiscoveryErrorCode,
  type ExtractionOutcome,
  type ExtractionResult,
  type ExtractionWithdrawal,
} from "./types.js";
import {
  hasRecognisableExtension,
  isOcrCandidate,
  recognitionRefusal,
  refusalDiagnostic,
  type RecognitionRefusal,
} from "../parsers/ocr/ocr-pipeline-parser.js";
import { rollBackFailedTransaction } from "../transaction.js";

export interface ExtractDocumentParams {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly source: KnowledgeSource;
  readonly file: DiscoveredFile;
  readonly parserOptions?: ParserOptions;
}

type ExtractionWriteDisposition = "replace" | ExtractionWithdrawal;

export interface ExtractDocumentDeps {
  readonly fs: WorkspaceFs;
  readonly store: KnowledgeStore;
  readonly parserRegistry: ParserRegistry;
  // Bounded large-document ingestion (Epic #1160, Issue #1286). All optional; when omitted the
  // defaults apply and only large supported PDFs take the progressive page-windowed path while
  // every other file keeps the exact existing full-buffer behavior.
  readonly largeDocumentPolicy?: LargeDocumentResourcePolicy;
  readonly extractionCapabilities?: ExtractionCapabilityAvailability;
  // Injectable so tests drive the synthetic streaming extractor; defaults to the PDF extractor.
  readonly progressiveExtractors?: readonly ProgressiveExtractor[];
  readonly largeDocumentJobId?: string;
  // The chunking strategy key the orchestrator will use; pinned into the checkpoint fingerprint so
  // resume refuses a checkpoint produced under a different chunking strategy.
  readonly chunkingStrategyVersion?: string;
  // A full rebuild reads every file from its beginning, whatever is stored for it: neither an unchanged
  // file nor the pages an interrupted run left are taken as read.
  readonly rereadUnchanged?: boolean;
  // Called right before the first write that replaces what is stored for the document.
  readonly beforeReplace?: ((documentId: DocumentId) => void) | undefined;
  readonly withdrawVersion?: (
    documentId: DocumentId,
    reason: ExtractionWithdrawal,
    write: () => void,
  ) => void;
  // Where a replacement is built while the stored version stays in place. Bounded work may
  // mirror its checkpoint. Buffered work can wait for a shared embedding request.
  readonly storeForNewVersion?: (
    documentId: DocumentId,
    lane: "buffered" | "bounded",
  ) => KnowledgeStore | undefined;
  // The live store owns the read count even when the replacement is stored elsewhere.
  readonly largeReadingStore?: KnowledgeStore;
  readonly holdLargeReading?: (documentId: DocumentId, attempt: StartedLargeReading) => void;
  // Where the progressive route reports what it recovers from without failing the document.
  readonly logSink?: KnowledgeLogSink;
  readonly logContext?: IndexingLogContext;
}

// ─── Path helpers (re-derived to keep extract.ts self-contained for the realpath gate) ──
// On Windows, WorkspaceFs.realPath() may return backslash-separated paths
// (e.g. C:\Users\workspace\file). Normalise both sides to forward slashes so
// containment checks work cross-platform.
function normaliseSep(p: string): string {
  return p.replaceAll("\\", "/");
}

function isContained(absoluteRoot: string, absolutePath: string): boolean {
  const normRoot = normaliseSep(absoluteRoot);
  const normPath = normaliseSep(absolutePath);
  if (normPath === normRoot) return true;
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normPath.startsWith(prefix);
}

function joinAbs(root: string, rel: string): string {
  if (root.endsWith("/")) return `${root}${rel}`;
  return `${root}/${rel}`;
}

function toPosixRelative(absoluteRoot: string, absolutePath: string): string {
  const normRoot = normaliseSep(absoluteRoot);
  const normPath = normaliseSep(absolutePath);
  if (normPath === normRoot) return "";
  const prefix = normRoot.endsWith("/") ? normRoot : `${normRoot}/`;
  return normPath.startsWith(prefix) ? normPath.slice(prefix.length) : normPath;
}

function scopeRoot(source: KnowledgeSource): string {
  const { scope } = source;
  if (scope.kind === "folder") return scope.rootPath;
  if (scope.kind === "repository") return scope.repositoryRoot;
  return scope.rootPath;
}

function hashBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function safeDisplay(relativePath: string): string {
  const base = basenameOf(relativePath);
  return base.length === 0 ? relativePath : base;
}

function safeRelativePath(relativePath: string): string | DiscoveryError {
  const normalised = normaliseSep(relativePath);
  if (normalised.startsWith("/")) {
    return {
      code: "INVALID_SCOPE",
      message: "file path failed the selected-scope policy",
      relativePath,
    };
  }
  if (!isSafeScopePath(normalised)) {
    return {
      code: "INVALID_SCOPE",
      message: "file path failed the selected-scope policy",
      relativePath,
    };
  }
  return normalised;
}

function redactionPrefixFor(source: KnowledgeSource): string {
  return scopeRoot(source);
}

function redactMessage(message: string, source: KnowledgeSource): string {
  return redactDiagnosticMessage(message, redactionPrefixFor(source));
}

function redactDiagnostic(diagnostic: ParserDiagnostic, source: KnowledgeSource): ParserDiagnostic {
  const redacted = { ...diagnostic, message: redactMessage(diagnostic.message, source) };
  return withFailureCause(redacted, failureCauseOf(diagnostic));
}

function redactDiagnostics(
  diagnostics: readonly ParserDiagnostic[],
  source: KnowledgeSource,
): readonly ParserDiagnostic[] {
  return diagnostics.map((diagnostic) => redactDiagnostic(diagnostic, source));
}

function redactParserResult(
  parserResult: InternalParserResult,
  source: KnowledgeSource,
): InternalParserResult {
  return {
    ...parserResult,
    diagnostics: redactDiagnostics(parserResult.diagnostics, source),
  };
}

// ─── Failure / unsupported helpers ───────────────────────────────────────────
const RETAINED_TEXT_FAILURES: ReadonlySet<DiscoveryError["code"]> = new Set([
  "MALFORMED_INPUT",
  "PARSER_FAILED",
  "PARSER_TIMEOUT",
  "PERSISTENCE_FAILED",
  "OVERSIZED_FILE",
  "INTERNAL_ERROR",
]);

/** A failed read can retain the prior index when the source's policy still permits the text. */
export function retainsTextAfterExtractionFailure(code: DiscoveryError["code"]): boolean {
  return RETAINED_TEXT_FAILURES.has(code);
}

function failureWriteDisposition(code: DiscoveryErrorCode): ExtractionWriteDisposition {
  return code === "PATH_ESCAPE" ||
    code === "POLICY_DENIED" ||
    code === "ENCRYPTED_DOCUMENT" ||
    code === "UNSUPPORTED_FORMAT"
    ? code
    : "replace";
}

function prepareDocumentWrite(
  db: ExtractDocumentDeps["store"]["_internal"]["db"],
  document: DocumentRecord,
  disposition: ExtractionWriteDisposition,
): void {
  if (disposition === "replace") return;
  withdrawStoredDocumentBlob(db, document.capsuleId, document.id);
  invalidateVectorIndexStateForCapsules(db, [document.capsuleId]);
}

function insertExtractedDocument(
  db: ExtractDocumentDeps["store"]["_internal"]["db"],
  document: DocumentRecord,
): void {
  insertDocumentRow(db, {
    id: document.id,
    capsuleId: document.capsuleId,
    sourceId: String(document.sourceId),
    documentPath: document.documentPath,
    sizeBytes: document.sizeBytes,
    mediaType: document.mediaType,
    contentHash: document.contentHash,
    parserId: document.parser.parserId,
    parserVersion: document.parser.parserVersion,
    lastExtractedAt: document.lastExtractedAt,
    status: document.status,
    safeDisplayName: document.safeDisplayName,
  });
}

function writeExtraction(
  deps: ExtractDocumentDeps,
  document: DocumentRecord,
  disposition: ExtractionWriteDisposition,
  persist: () => void,
): void {
  const { db } = deps.store._internal;
  const write = (): void => {
    prepareDocumentWrite(db, document, disposition);
    persist();
  };
  if (disposition !== "replace" && deps.withdrawVersion !== undefined) {
    deps.withdrawVersion(document.id, disposition, write);
    return;
  }
  if (disposition === "replace") deps.beforeReplace?.(document.id);
  db.exec("BEGIN");
  try {
    write();
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
}

function persistFailureRow(
  deps: ExtractDocumentDeps,
  document: DocumentRecord,
  diagnostic: ParserDiagnostic,
  disposition: ExtractionWriteDisposition,
): void {
  const { db, now } = deps.store._internal;
  const { id, capsuleId } = document;
  writeExtraction(deps, document, disposition, () => {
    insertExtractedDocument(db, document);
    deleteDependentRows(db, capsuleId, id);
    insertDiagnosticRow(db, {
      id: `${String(id)}#d0`,
      capsuleId,
      diagnostic,
      createdAt: now(),
    });
  });
}

// GRD-010: decide whether to persist a cascade-deleting failure row. A TRANSIENT IO failure
// (READ_FAILED / STAT_FAILED) on an incremental refresh must NOT destroy a previously-good index
// — persisting overwrites the document row and CASCADE-deletes its chunks+vectors. When a prior
// NON-failed row exists, skip persistence so a momentary lock / NFS hiccup / permission flap
// preserves retrievable content (the orchestrator then reports a non-destructive skip). Permanent
// failures (MALFORMED_INPUT, PARSER_FAILED, OVERSIZED_FILE, …) and first-time failures still persist.
// A `failed` row that still holds its text is a failed UPDATE whose previous version was restored
// (#4885 FU-1219-11): it answers from that text, so a transient failure must not delete it either.
function shouldPersistFailureRow(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  error: DiscoveryError,
  optionPersist: boolean,
): boolean {
  if (!optionPersist) return false;
  if (error.code === "INTERNAL_ERROR") {
    return !hasRetainedText(deps.store._internal.db, params.capsuleId, documentId);
  }
  const isTransient = error.code === "READ_FAILED" || error.code === "STAT_FAILED";
  if (!isTransient) return true;
  const db = deps.store._internal.db;
  const existing = readExistingDocumentRow(db, params.capsuleId, documentId);
  if (existing === undefined) return true;
  return existing.status === "failed" && !hasRetainedText(db, params.capsuleId, documentId);
}

const DEFAULT_BUILD_FAILURE_RESULT_OPTIONS = Object.freeze({ persist: true });

function buildFailureResult(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  error: DiscoveryError,
  options: { readonly persist: boolean } = DEFAULT_BUILD_FAILURE_RESULT_OPTIONS,
): ExtractionResult {
  const now = deps.store._internal.now;
  const redactedMessage = redactMessage(error.message, params.source);
  const diagnostic: ParserDiagnostic = {
    severity: "error",
    code: error.code,
    message: redactedMessage,
    documentId,
  };
  const document: DocumentRecord = {
    id: documentId,
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    documentPath: params.file.relativePath,
    sizeBytes: params.file.sizeBytes,
    mediaType: mediaTypeFor(extensionOf(params.file.relativePath)),
    contentHash: "",
    parser: { parserId: "none", parserVersion: "0" },
    lastExtractedAt: now(),
    status: "failed",
    safeDisplayName: safeDisplay(params.file.relativePath),
  };
  if (shouldPersistFailureRow(deps, params, documentId, error, options.persist)) {
    const target = retainsTextAfterExtractionFailure(error.code)
      ? stagedExtractionTarget(deps, documentId, "buffered")
      : deps;
    persistFailureRow(target, document, diagnostic, failureWriteDisposition(error.code));
  }
  const outcome: ExtractionOutcome = {
    kind: "failed",
    document,
    error: withFailureCause(
      { ...error, message: redactedMessage, relativePath: params.file.relativePath },
      failureCauseOf(error),
    ),
  };
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome,
    diagnostics: [diagnostic],
  };
}

// ─── Persist helpers (run inside the per-file transaction) ───────────────────
function persistDependentRows(
  deps: ExtractDocumentDeps,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  parserResult: InternalParserResult,
  now: () => number,
): void {
  const db = deps.store._internal.db;
  deleteDependentRows(db, capsuleId, documentId);
  if (parserResult.normalizedText !== undefined) {
    insertDocumentTextRow(
      db,
      deps.store._internal.contentCipher,
      capsuleId,
      documentId,
      parserResult.normalizedText,
    );
  }
  for (const page of parserResult.pages) insertPageRow(db, capsuleId, page);
  const structure = resolveDocumentStructure(parserResult.sections, parserResult.units);
  for (const section of structure.sections) {
    insertSectionRow(db, deps.store._internal.contentCipher, capsuleId, section);
  }
  structure.units.forEach((unit, index) => {
    insertParsedUnitRow(
      db,
      deps.store._internal.contentCipher,
      capsuleId,
      `${String(documentId)}#u${String(index)}`,
      unit,
    );
  });
  parserResult.diagnostics.forEach((diagnostic, index) => {
    insertDiagnosticRow(db, {
      id: `${String(documentId)}#d${String(index)}`,
      capsuleId,
      diagnostic,
      createdAt: now(),
    });
  });
}

function buildDocumentRecord(input: {
  readonly documentId: DocumentId;
  readonly params: ExtractDocumentParams;
  readonly mediaType: string;
  readonly contentHash: string;
  readonly parserResult: ParserResult;
  readonly sizeBytes?: number;
  readonly status: DocumentRecord["status"];
}): DocumentRecord {
  return {
    id: input.documentId,
    capsuleId: input.params.capsuleId,
    sourceId: input.params.source.id,
    documentPath: input.params.file.relativePath,
    sizeBytes: input.sizeBytes ?? input.params.file.sizeBytes,
    mediaType: input.mediaType,
    contentHash: input.contentHash,
    parser: input.parserResult.parser,
    lastExtractedAt: input.parserResult.extractedAt,
    status: input.status,
    safeDisplayName: safeDisplay(input.params.file.relativePath),
  };
}

function standardExtractionCoverage(
  status: DocumentRecord["status"],
  parserResult: InternalParserResult,
): CoverageQuality {
  if (
    status === "extracted" &&
    (recognitionRefusal(parserResult.diagnostics) !== undefined ||
      parserResult.diagnostics.some((diagnostic) => diagnostic.code === "UNIT_LIMIT_REACHED"))
  ) {
    return "partial";
  }
  if (status === "extracted") return "complete";
  if (status === "extracted-image") return "none";
  return "none";
}

function standardExtractionPhase(status: DocumentRecord["status"]): ExtractionPhase {
  return status === "failed" ? "failed" : "extracted";
}

function standardExtractionStrategy(): LargeDocumentExtractionStrategy {
  return "standard-buffer";
}

function persistStandardExtractionCheckpoint(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  document: DocumentRecord,
  parserResult: InternalParserResult,
): void {
  const capsule = getCapsule(deps.store, params.capsuleId);
  if (capsule === undefined) return;
  const now = document.lastExtractedAt;
  upsertExtractionCheckpoint(deps.store._internal.db, {
    capsuleId: params.capsuleId,
    documentId: document.id,
    jobId: deps.largeDocumentJobId ?? "extract",
    strategy: standardExtractionStrategy(),
    phase: standardExtractionPhase(document.status),
    pageCursor: parserResult.pages.length,
    sectionCursor: parserResult.sections.length,
    objectCursor: parserResult.units.length,
    extractedTextBytes: Buffer.byteLength(parserResult.normalizedText ?? "", "utf8"),
    chunkCursor: 0,
    embeddedChunkCursor: 0,
    retryCount: 0,
    coverage: standardExtractionCoverage(document.status, parserResult),
    fingerprint: {
      sourceContentHash: document.contentHash,
      parserVersion: `${document.parser.parserId}@${document.parser.parserVersion}`,
      policyFingerprint: largeDocumentPolicyFingerprint(
        deps.largeDocumentPolicy ?? DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      ),
      chunkingStrategyVersion: deps.chunkingStrategyVersion ?? DEFAULT_CHUNKING_STRATEGY_KEY,
      embeddingIdentity: capsule.embeddingModelIdentity,
    },
    terminalDiagnostics: parserResult.diagnostics,
    createdAt: now,
    updatedAt: now,
  });
}

function persistDocumentAndDependents(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  document: DocumentRecord,
  parserResult: InternalParserResult,
  disposition: ExtractionWriteDisposition,
  pdfBlobBytes?: Uint8Array,
): void {
  const { db, now } = deps.store._internal;
  const { id: documentId } = document;
  writeExtraction(deps, document, disposition, () => {
    insertExtractedDocument(db, document);
    if (pdfBlobBytes !== undefined) {
      persistPdfDocumentBlobInTransaction(deps.store, {
        capsuleId: params.capsuleId,
        sourceId: String(params.source.id),
        documentId,
        contentHash: document.contentHash,
        byteLength: document.sizeBytes,
        mediaType: document.mediaType,
        bytes: pdfBlobBytes,
      });
    }
    persistDependentRows(deps, params.capsuleId, documentId, parserResult, now);
    persistStandardExtractionCheckpoint(deps, params, document, parserResult);
  });
}

// ─── Path/IO gate ────────────────────────────────────────────────────────────
interface ResolvedTarget {
  readonly absolutePath: string;
  readonly requestedAbsolutePath: string;
  readonly relativePath: string;
}

interface ScopePolicy {
  readonly rootPath: string;
  readonly recursive: boolean;
  readonly includeGlobs: readonly CompiledGlob[];
  readonly excludeGlobs: readonly CompiledGlob[];
  readonly explicitFiles?: ReadonlySet<string>;
}

type TargetResolution =
  ResolvedTarget | { readonly error: DiscoveryError; readonly persistFailure: boolean };

const HIDDEN_OR_GENERATED_DIRS: ReadonlySet<string> = new Set([
  ".git",
  ".hg",
  ".svn",
  ".next",
  ".turbo",
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
]);

function deriveScopePolicy(scope: KnowledgeSourceScope): ScopePolicy | DiscoveryError {
  if (scope.kind === "folder") {
    if (!isSafeScopePath(scope.rootPath)) {
      return { code: "INVALID_SCOPE", message: "scope.rootPath failed the safe-path gate" };
    }
    return {
      rootPath: scope.rootPath,
      recursive: scope.recursive,
      includeGlobs: compileGlobList(scope.includeGlobs),
      excludeGlobs: compileGlobList(scope.excludeGlobs),
    };
  }
  if (scope.kind === "repository") {
    if (!isSafeScopePath(scope.repositoryRoot)) {
      return { code: "INVALID_SCOPE", message: "scope.repositoryRoot failed the safe-path gate" };
    }
    return {
      rootPath: scope.repositoryRoot,
      recursive: true,
      includeGlobs: compileGlobList(scope.includeGlobs),
      excludeGlobs: compileGlobList(scope.excludeGlobs),
    };
  }
  if (!isSafeScopePath(scope.rootPath)) {
    return { code: "INVALID_SCOPE", message: "scope.rootPath failed the safe-path gate" };
  }
  const explicitFiles = new Set<string>();
  for (const entry of scope.files) {
    const safeEntry = safeRelativePath(entry);
    if (typeof safeEntry !== "string") {
      return {
        code: "INVALID_SCOPE",
        message: `scope.files entry failed the safe-path gate: ${entry}`,
      };
    }
    explicitFiles.add(safeEntry);
  }
  return {
    rootPath: scope.rootPath,
    recursive: false,
    includeGlobs: [],
    excludeGlobs: [],
    explicitFiles,
  };
}

function matchesSourceGlobs(policy: ScopePolicy, relativePath: string): boolean {
  if (matchesAny(policy.excludeGlobs, relativePath, false)) return false;
  return matchesAny(policy.includeGlobs, relativePath, true);
}

function hasHiddenOrGeneratedParent(relativePath: string): boolean {
  const segments = relativePath.split("/").filter((segment) => segment.length > 0);
  for (const segment of segments.slice(0, -1)) {
    if (segment.startsWith(".") || HIDDEN_OR_GENERATED_DIRS.has(segment)) return true;
  }
  return false;
}

function isSelectedByScope(policy: ScopePolicy, relativePath: string): boolean {
  if (isDenied(relativePath)) return false;
  if (policy.explicitFiles !== undefined) return policy.explicitFiles.has(relativePath);
  if (!policy.recursive && relativePath.includes("/")) return false;
  if (hasHiddenOrGeneratedParent(relativePath)) return false;
  return matchesSourceGlobs(policy, relativePath);
}

function targetError(error: DiscoveryError, persistFailure: boolean): TargetResolution {
  return { error, persistFailure };
}

function selectedRelativePath(
  policy: ScopePolicy,
  rawRelativePath: string,
): string | TargetResolution {
  const relativePath = safeRelativePath(rawRelativePath);
  if (typeof relativePath !== "string") {
    return targetError(relativePath, false);
  }
  if (!isSelectedByScope(policy, relativePath)) {
    return targetError(
      {
        code: "INVALID_SCOPE",
        message: "file is outside the selected source scope",
        relativePath,
      },
      false,
    );
  }
  return relativePath;
}

function resolveRealPathTarget(
  deps: ExtractDocumentDeps,
  path: string,
  relativePath: string,
  message: string,
): string | TargetResolution {
  try {
    return deps.fs.realPath(path);
  } catch (cause) {
    return targetError(
      withFailureCause({ code: "READ_FAILED", message, relativePath }, cause),
      true,
    );
  }
}

// Admits the SCOPE ROOT itself through the deny-root policy before trusting it as the containment
// base for this read. A plain `deps.fs.realPath(root)` only follows symlinks — it never asks
// whether the resolved target is itself a denied locus, so a source lexically admitted as safe and
// then symlink-retargeted (e.g. to `~/.ssh`) between admission and this call would otherwise read
// through. Every consumer of `extractDocument()` re-resolves the root independently (defence in
// depth against a caller bypassing the walker), so this admission must run on every call, not once.
function resolveRootRealPath(
  deps: ExtractDocumentDeps,
  root: string,
  relativePath: string,
): string | TargetResolution {
  try {
    return resolveExistingAllowedWorkspaceRealRoot(deps.fs, root);
  } catch (error) {
    if (error instanceof PathDeniedError) {
      return targetError(
        withFailureCause(
          {
            code: "PATH_ESCAPE",
            message: "selected source root is a denied workspace root",
            relativePath,
          },
          error,
        ),
        true,
      );
    }
    return targetError(
      withFailureCause(
        { code: "READ_FAILED", message: "realPath failed for selected source root", relativePath },
        error,
      ),
      true,
    );
  }
}

function containedRealFileTarget(
  realRoot: string,
  real: string,
  relativePath: string,
): TargetResolution | undefined {
  if (!isContained(realRoot, real)) {
    return targetError(
      {
        code: "PATH_ESCAPE",
        message: `realpath escapes scope root: ${relativePath}`,
        relativePath,
      },
      true,
    );
  }
  const realRelativePath = toPosixRelative(realRoot, real);
  if (isDenied(realRelativePath)) {
    return targetError(
      {
        code: "POLICY_DENIED",
        message: "resolved file is denied by workspace policy",
        relativePath,
      },
      true,
    );
  }
  return undefined;
}

function resolveTargetPath(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
): TargetResolution {
  const policy = deriveScopePolicy(params.source.scope);
  if ("code" in policy) {
    return targetError(policy, false);
  }
  const relativePath = selectedRelativePath(policy, params.file.relativePath);
  if (typeof relativePath !== "string") {
    return relativePath;
  }
  const root = policy.rootPath;
  const absolute = joinAbs(root, relativePath);
  const realRoot = resolveRootRealPath(deps, root, relativePath);
  if (typeof realRoot !== "string") return realRoot;
  const real = resolveRealPathTarget(
    deps,
    absolute,
    relativePath,
    "realPath failed for selected file",
  );
  if (typeof real !== "string") return real;
  const containmentError = containedRealFileTarget(realRoot, real, relativePath);
  if (containmentError !== undefined) return containmentError;
  // Normalise to forward slashes so subsequent IO calls (readFileBytes, stat) receive
  // a consistent path even when realPath returned a Windows backslash path.
  return { absolutePath: normaliseSep(real), requestedAbsolutePath: absolute, relativePath };
}

function validateRequestedTarget(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  target: ResolvedTarget,
): DiscoveryError | undefined {
  try {
    deps.fs.stat(target.requestedAbsolutePath);
    return undefined;
  } catch (cause) {
    return withFailureCause<DiscoveryError>(
      {
        code: "STAT_FAILED",
        message: "stat failed for selected file",
        relativePath: params.file.relativePath,
      },
      cause,
    );
  }
}

function statResolvedTarget(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  target: ResolvedTarget,
): WorkspaceStat | DiscoveryError {
  try {
    const realStat = deps.fs.stat(target.absolutePath);
    if (!realStat.isFile) {
      return {
        code: "READ_FAILED",
        message: "selected path is not a file",
        relativePath: params.file.relativePath,
      };
    }
    return realStat;
  } catch (cause) {
    return withFailureCause<DiscoveryError>(
      {
        code: "STAT_FAILED",
        message: "stat failed for selected file",
        relativePath: params.file.relativePath,
      },
      cause,
    );
  }
}

async function readBytes(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  target: ResolvedTarget,
  maxBytes: number,
): Promise<Uint8Array | DiscoveryError> {
  const reader = deps.fs.readFileBytes;
  if (reader === undefined) {
    return {
      code: "READ_FAILED",
      message: "WorkspaceFs.readFileBytes is unavailable",
      relativePath: params.file.relativePath,
    };
  }
  const requestedError = validateRequestedTarget(deps, params, target);
  if (requestedError !== undefined) return requestedError;
  const expected = statResolvedTarget(deps, params, target);
  if ("code" in expected) return expected;
  try {
    const bytes = await reader(target.absolutePath, maxBytes, "allow", expected);
    return isWorkspacePathSnapshotCurrent(
      deps.fs,
      target.requestedAbsolutePath,
      target.absolutePath,
      expected,
    )
      ? bytes
      : {
          code: "READ_FAILED",
          message: "selected file changed during read",
          relativePath: params.file.relativePath,
        };
  } catch (cause) {
    return withFailureCause<DiscoveryError>(
      {
        code: "READ_FAILED",
        message: "readFileBytes failed for selected file",
        relativePath: params.file.relativePath,
      },
      cause,
    );
  }
}

// ─── Parser changes ─────────────────────────────────────────────────────────────
//
// The stored text is what a parser made of the file, so a changed parser makes it stale although
// the bytes did not change. Without this a repaired parser never reaches an existing Pod (#4235).

function currentParserVersion(deps: ExtractDocumentDeps, parserId: string): string | undefined {
  const adapter = deps.parserRegistry
    .list()
    .find(({ capability }) => capability.parserId === parserId);
  if (adapter !== undefined) return adapter.capability.parserVersion;
  const extractors = deps.progressiveExtractors ?? defaultProgressiveExtractors();
  return extractors.find((extractor) => extractor.strategyId === parserId)?.parserVersion;
}

type StoredReading = NonNullable<ReturnType<typeof readExistingDocumentRow>>;

function legacyOcrRefusal(
  deps: ExtractDocumentDeps,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  existing: StoredReading,
): boolean {
  if (existing.parser_version !== "2") return false;
  if (existing.parser_id === "ocr-pipeline") {
    return hasStoredDiagnostic(deps, capsuleId, documentId, "ocr adapter returned ok:false%");
  }
  return (
    existing.parser_id === "progressive-pdf" &&
    (hasStoredDiagnostic(deps, capsuleId, documentId, "%no OCR capability is configured%") ||
      hasStoredDiagnostic(
        deps,
        capsuleId,
        documentId,
        "OCR returned no text for a no-text-layer page%",
      ))
  );
}

// Version 2 (1.11.0 and before) recorded a refusal as a file without text. Its rows with text and no
// refused page are still current; version 3 changed nothing else.
function sameReadingAsCurrent(
  deps: ExtractDocumentDeps,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  existing: StoredReading,
): boolean {
  return (
    (existing.parser_id === "ocr-pipeline" || existing.parser_id === "progressive-pdf") &&
    existing.parser_version === "2" &&
    existing.status !== "unsupported" &&
    existing.status !== "extracted-image" &&
    !legacyOcrRefusal(deps, capsuleId, documentId, existing)
  );
}

// A repair of 1.11.0 ran without any recognition and stored scans and pictures as unsupported under
// another parser. They are read once recognition is wired again.
function neverRecognised(
  deps: ExtractDocumentDeps,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  existing: StoredReading,
  matchesOcr = hasRecognisableExtension(extensionOf(existing.document_path)),
): string | undefined {
  if (existing.status !== "unsupported" || !matchesOcr) return undefined;
  const scanWithoutEngine =
    existing.parser_id === "pdf" &&
    (hasStoredDiagnostic(deps, capsuleId, documentId, "%OCR is not configured") ||
      hasStoredDiagnostic(
        deps,
        capsuleId,
        documentId,
        "text recognition failed (ocr-not-configured)",
      ));
  if (existing.parser_id !== "unsupported" && !scanWithoutEngine) return undefined;
  return currentParserVersion(deps, "ocr-pipeline");
}

/** The version that replaces the stored one; undefined while the stored text is current. */
function supersededParserVersion(
  deps: ExtractDocumentDeps,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  existing: StoredReading,
  matchesOcr?: boolean,
): string | undefined {
  const unrecognised = neverRecognised(deps, capsuleId, documentId, existing, matchesOcr);
  if (unrecognised !== undefined) return unrecognised;
  const current = currentParserVersion(deps, existing.parser_id);
  if (current === undefined || current === existing.parser_version) return undefined;
  return current === "3" && sameReadingAsCurrent(deps, capsuleId, documentId, existing)
    ? undefined
    : current;
}

/** The change a run is about to apply to this document, read before it replaces the row. */
function pendingParserChange(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
): ParserDiagnostic | undefined {
  const existing = readExistingDocumentRow(deps.store._internal.db, params.capsuleId, documentId);
  if (existing === undefined) return undefined;
  const replacement = supersededParserVersion(deps, params.capsuleId, documentId, existing);
  // A file read again because recognition never ran has no changed parser to report.
  if (replacement === undefined || existing.parser_version.endsWith(REFUSED_READING_SUFFIX)) {
    return undefined;
  }
  if (neverRecognised(deps, params.capsuleId, documentId, existing) !== undefined) return undefined;
  return {
    severity: "info",
    code: "PARSER_VERSION_CHANGED",
    message: `${existing.parser_id} parser version ${existing.parser_version} replaced by ${replacement}`,
    documentId,
  };
}

function withParserChangeEvidence(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  change: ParserDiagnostic | undefined,
  result: ExtractionResult,
): ExtractionResult {
  if (change === undefined || result.outcome.kind !== "persisted") return result;
  insertDiagnosticRow(deps.store._internal.db, {
    id: `${String(documentId)}#parser-version`,
    capsuleId: params.capsuleId,
    diagnostic: change,
    createdAt: deps.store._internal.now(),
  });
  return { ...result, diagnostics: [...result.diagnostics, change] };
}

// ─── Incremental fast-path ───────────────────────────────────────────────────
function readUnchangedFastPath(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  contentHash: string,
  input?: ParserSelectionInput,
): ExtractionResult | undefined {
  if (deps.rereadUnchanged === true) return undefined;
  const existing = readExistingDocumentRow(deps.store._internal.db, params.capsuleId, documentId);
  if (existing === undefined) return undefined;
  if (existing.content_hash !== contentHash) return undefined;
  if (
    existing.parser_version.endsWith(REFUSED_READING_SUFFIX) ||
    supersededParserVersion(
      deps,
      params.capsuleId,
      documentId,
      existing,
      input === undefined ? undefined : isOcrCandidate(input),
    ) !== undefined
  )
    return undefined;
  // Skip only terminal-good states. A `pending` row is an interrupted progressive extraction
  // (Issue #1286) and `failed` should be retried; both must re-extract rather than be skipped.
  if (
    existing.status !== "extracted" &&
    existing.status !== "extracted-image" &&
    existing.status !== "unsupported"
  )
    return undefined;
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome: {
      kind: "skipped",
      document: storedReadingRecord(params, documentId, existing),
      reason: "unchanged",
    },
    diagnostics: [],
  };
}

function storedReadingRecord(
  params: ExtractDocumentParams,
  documentId: DocumentId,
  existing: StoredReading,
): DocumentRecord {
  return {
    id: documentId,
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    documentPath: existing.document_path,
    sizeBytes: existing.size_bytes,
    mediaType: existing.media_type,
    contentHash: existing.content_hash,
    parser: {
      parserId: existing.parser_id,
      parserVersion: existing.parser_version,
    },
    lastExtractedAt: existing.last_extracted_at,
    status: DOCUMENT_STATUSES.find((status) => status === existing.status) ?? "failed",
    safeDisplayName: existing.safe_display_name,
  };
}

// ─── Large-document routing (Epic #1160, Issue #1286) ────────────────────────
let defaultProgressiveExtractorsCache: readonly ProgressiveExtractor[] | undefined;

function defaultProgressiveExtractors(): readonly ProgressiveExtractor[] {
  defaultProgressiveExtractorsCache ??= [createProgressivePdfExtractor()];
  return defaultProgressiveExtractorsCache;
}

function largeDocumentContextFor(
  deps: ExtractDocumentDeps,
  resolved: ResolvedTarget,
  options: ParserOptions,
): ProgressiveExtractContext {
  return {
    policy: deps.largeDocumentPolicy ?? DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
    capabilities: deps.extractionCapabilities ?? DEFAULT_EXTRACTION_CAPABILITY_AVAILABILITY,
    extractors: deps.progressiveExtractors ?? defaultProgressiveExtractors(),
    jobId: deps.largeDocumentJobId ?? "extract",
    chunkingStrategyVersion: deps.chunkingStrategyVersion ?? DEFAULT_CHUNKING_STRATEGY_KEY,
    absolutePath: resolved.absolutePath,
    relativePath: resolved.relativePath,
    persistProtectedFailure: (document, diagnostic): void => {
      persistFailureRow(deps, document, diagnostic, "ENCRYPTED_DOCUMENT");
    },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
}

const PROGRESSIVE_HASH_CHUNK_BYTES = 4 * 1024 * 1024;

// ─── Pinned-generation progressive source ────────────────────────────────────
// One progressive extraction reads the same file many times: once per hash chunk, then once per
// parser window. Deriving the expected identity separately per read validates each one in
// isolation, so a same-size atomic A->B replacement between two of them passes every individual
// check while the run persists a hash for A beside units from B. The snapshot captured before the
// first hash chunk is therefore the ONLY identity every later read of this extraction is validated
// against — through a single held descriptor when the port offers `openFileReader`, otherwise by
// re-presenting that same snapshot as the expected identity of each range read — and it is
// revalidated once more before the extraction commits its first row. Detection is exactly as
// strong as the port's own change reporting: a replacement is caught when `realPath`/`stat` report
// a different canonical target or a different `WorkspaceStat` for the pinned snapshot.
interface PinnedProgressiveSource {
  readonly source: ProgressiveExtractionSource;
  // Whether the requested path still resolves to the pinned generation with an unchanged snapshot.
  readonly isPinnedGenerationCurrent: () => boolean;
  readonly close: () => Promise<void>;
}

function pinnedGenerationCurrent(
  deps: ExtractDocumentDeps,
  target: ResolvedTarget,
  pinned: WorkspaceStat,
): boolean {
  return isWorkspacePathSnapshotCurrent(
    deps.fs,
    target.requestedAbsolutePath,
    target.absolutePath,
    pinned,
  );
}

// Fallback pin for ports without `openFileReader`: every range read re-presents the one pinned
// snapshot, so the port's own expected-identity check sees the generation the hash started on.
function pinnedRangeReader(
  deps: ExtractDocumentDeps,
  target: ResolvedTarget,
  pinned: WorkspaceStat,
): WorkspaceFileReader | undefined {
  const readFileRange = deps.fs.readFileRange;
  if (readFileRange === undefined) return undefined;
  return {
    readRange: (startByte: number, length: number): Promise<Uint8Array> =>
      readFileRange(target.absolutePath, startByte, length, "allow", pinned),
    close: (): Promise<void> => Promise.resolve(),
  };
}

async function openPinnedReader(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  target: ResolvedTarget,
  pinned: WorkspaceStat,
): Promise<WorkspaceFileReader | DiscoveryError> {
  const openFileReader = deps.fs.openFileReader;
  try {
    const reader =
      openFileReader === undefined
        ? pinnedRangeReader(deps, target, pinned)
        : await openFileReader(target.absolutePath, "allow", pinned);
    return (
      reader ?? {
        code: "READ_FAILED",
        message: "WorkspaceFs.readFileRange is unavailable",
        relativePath: params.file.relativePath,
      }
    );
  } catch (cause) {
    return withFailureCause<DiscoveryError>(
      {
        code: "READ_FAILED",
        message: "openFileReader failed for selected file",
        relativePath: params.file.relativePath,
      },
      cause,
    );
  }
}

function pinnedWindowRead(
  deps: ExtractDocumentDeps,
  target: ResolvedTarget,
  pinned: WorkspaceStat,
  reader: WorkspaceFileReader,
): (startByte: number, length: number) => Promise<Uint8Array> {
  return async (startByte: number, length: number): Promise<Uint8Array> => {
    const bytes = await reader.readRange(startByte, length);
    if (!pinnedGenerationCurrent(deps, target, pinned)) {
      throw new PinnedGenerationChangedError();
    }
    return bytes;
  };
}

async function openPinnedProgressiveSource(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  target: ResolvedTarget,
): Promise<PinnedProgressiveSource | DiscoveryError> {
  const requestedError = validateRequestedTarget(deps, params, target);
  if (requestedError !== undefined) return requestedError;
  const pinned = statResolvedTarget(deps, params, target);
  if ("code" in pinned) return pinned;
  const reader = await openPinnedReader(deps, params, target, pinned);
  if ("code" in reader) return reader;
  return {
    source: {
      totalBytes: params.file.sizeBytes,
      readWindow: pinnedWindowRead(deps, target, pinned, reader),
    },
    isPinnedGenerationCurrent: (): boolean => pinnedGenerationCurrent(deps, target, pinned),
    close: (): Promise<void> => reader.close(),
  };
}

async function closePinnedProgressiveSource(pinned: PinnedProgressiveSource): Promise<void> {
  try {
    await pinned.close();
  } catch {
    // Releasing the pin cannot change bytes that were already read and validated against it, so a
    // close failure must not replace the extraction outcome the caller is about to receive.
  }
}

async function hashProgressiveSource(source: ProgressiveExtractionSource): Promise<string> {
  if (source.readWindow === undefined) {
    throw new Error("progressive source does not support bounded range reads");
  }
  const hash = createHash("sha256");
  for (let offset = 0; offset < source.totalBytes; offset += PROGRESSIVE_HASH_CHUNK_BYTES) {
    const length = Math.min(PROGRESSIVE_HASH_CHUNK_BYTES, source.totalBytes - offset);
    const bytes = await source.readWindow(offset, length); // NOSONAR typescript:S9382 -- the hash consumes windows in byte order, one bounded window in memory at a time
    if (bytes.byteLength !== length) {
      throw new Error("progressive source returned a short read while hashing");
    }
    hash.update(bytes);
  }
  return hash.digest("hex");
}

// Legacy binary office formats (.doc/.ppt/.xls) get the existing unsupported path plus a stable
// CONVERTER_UNAVAILABLE diagnostic with actionable guidance, leaving the job stable.
function appendLegacyDiagnostic(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  extension: string,
  result: ExtractionResult,
): ExtractionResult {
  const diagnostic = legacyFormatDiagnostic(extension, documentId);
  if (diagnostic === undefined) return result;
  insertDiagnosticRow(deps.store._internal.db, {
    id: `${String(documentId)}#legacy`,
    capsuleId: params.capsuleId,
    diagnostic,
    createdAt: deps.store._internal.now(),
  });
  return { ...result, diagnostics: [...result.diagnostics, diagnostic] };
}

// ─── Top-level entry point ───────────────────────────────────────────────────
function selectionInput(
  documentId: DocumentId,
  relativePath: string,
  bytes: Uint8Array,
): ParserSelectionInput {
  const extension = extensionOf(relativePath);
  return {
    documentId,
    bytes,
    extension,
    mediaType: mediaTypeFor(extension),
    fileName: basenameOf(relativePath),
  };
}

const FAILED_PARSER_DIAGNOSTIC_CODES: ReadonlySet<string> = new Set([
  "OVERSIZED_FILE",
  "PARSER_TIMEOUT",
  "PARSER_CANCELLED",
  "MALFORMED_INPUT",
  "OBJECT_LIMIT_REACHED",
]);

function firstParserFailureDiagnostic(result: ParserResult): ParserDiagnostic | undefined {
  return result.diagnostics.find(
    (diagnostic) =>
      diagnostic.severity === "error" || FAILED_PARSER_DIAGNOSTIC_CODES.has(diagnostic.code),
  );
}

// A parser that reports a failure did not read the file. That is not the same as a file without
// readable content, even when it has no unit to show.
function isUnsupportedResult(result: ParserResult): boolean {
  if (firstParserFailureDiagnostic(result) !== undefined) return false;
  return (
    result.parser.parserId === "unsupported" ||
    (result.units.length > 0 && result.units.every((unit) => unit.kind === "unsupported-media"))
  );
}

function hasExtractedText(result: InternalParserResult): boolean {
  return result.normalizedText !== undefined && result.normalizedText.length > 0;
}

function isImageOnlyPdfResult(result: InternalParserResult): boolean {
  return result.parser.parserId === "pdf" && result.pages.length > 0 && !hasExtractedText(result);
}

function statusForResult(result: InternalParserResult): DocumentRecord["status"] {
  if (isUnsupportedResult(result)) return "unsupported";
  if (firstParserFailureDiagnostic(result) !== undefined) return "failed";
  if (isImageOnlyPdfResult(result)) return "extracted-image";
  return "extracted";
}

function isEncryptedDiagnostic(diagnostic: ParserDiagnostic): boolean {
  return diagnostic.code === "ENCRYPTED_PDF" || diagnostic.code === "ENCRYPTED_DOCUMENT";
}

function discoveryErrorCodeForParserDiagnostic(diagnostic: ParserDiagnostic): DiscoveryErrorCode {
  if (diagnostic.code === "OVERSIZED_FILE") return "OVERSIZED_FILE";
  if (diagnostic.code === "PARSER_CANCELLED") return "CANCELLED";
  if (diagnostic.code === "MALFORMED_INPUT") return "MALFORMED_INPUT";
  if (diagnostic.code === "PARSER_TIMEOUT" || recognitionRefusal([diagnostic]) === "timeout") {
    return "PARSER_TIMEOUT";
  }
  return isEncryptedDiagnostic(diagnostic) ? "ENCRYPTED_DOCUMENT" : "PARSER_FAILED";
}

function parserFailureOutcome(
  document: DocumentRecord,
  diagnostic: ParserDiagnostic,
  relativePath: string,
): ExtractionOutcome {
  return {
    kind: "failed",
    document,
    error: withFailureCause(
      {
        code: discoveryErrorCodeForParserDiagnostic(diagnostic),
        message: diagnostic.message,
        relativePath,
      },
      failureCauseOf(diagnostic),
    ),
  };
}

const SOURCE_TEXT_PARSER_IDS: ReadonlySet<string> = new Set(["text", "json", "csv", "html"]);

function decodeUtf8ForStorage(bytes: Uint8Array): string {
  return decodeUtf8(bytes).text;
}

function normalizedTextForPersistence(
  parserResult: InternalParserResult,
  bytes: Uint8Array,
): string | undefined {
  if (parserResult.normalizedText !== undefined) {
    return parserResult.normalizedText;
  }
  if (!SOURCE_TEXT_PARSER_IDS.has(parserResult.parser.parserId)) {
    return undefined;
  }
  if (parserResult.units.length === 0) {
    return undefined;
  }
  return decodeUtf8ForStorage(bytes);
}

function withPersistedNormalizedText(
  parserResult: InternalParserResult,
  bytes: Uint8Array,
): InternalParserResult {
  const normalizedText = normalizedTextForPersistence(parserResult, bytes);
  return normalizedText === undefined ? parserResult : { ...parserResult, normalizedText };
}

function hasAsyncParse(adapter: ParserAdapter | AsyncParserAdapter): adapter is AsyncParserAdapter {
  return typeof (adapter as { readonly parseAsync?: unknown }).parseAsync === "function";
}

async function runParser(
  deps: ExtractDocumentDeps,
  documentId: DocumentId,
  params: ExtractDocumentParams,
  bytes: Uint8Array,
  options: ParserOptions,
): Promise<InternalParserResult> {
  const input = selectionInput(documentId, params.file.relativePath, bytes);
  const resolution = deps.parserRegistry.resolve(input);
  const adapter = resolution.kind === "matched" ? resolution.adapter : unsupportedParser;
  if (hasAsyncParse(adapter)) {
    return adapter.parseAsync(input, options);
  }
  return adapter.parse(input, options);
}

async function runParserForPersistence(
  deps: ExtractDocumentDeps,
  documentId: DocumentId,
  params: ExtractDocumentParams,
  bytes: Uint8Array,
  options: ParserOptions,
): Promise<InternalParserResult> {
  const result = await runParser(deps, documentId, params, bytes, options);
  return withPersistedNormalizedText(result, bytes);
}

function pdfNeedsOcrResult(
  result: InternalParserResult,
  documentId: DocumentId,
): InternalParserResult {
  return {
    ...result,
    units: [{ kind: "unsupported-media", documentId, reason: "pdf-ocr-not-configured" }],
    diagnostics: [...result.diagnostics, refusalDiagnostic("ocr-not-configured", documentId)],
  };
}

function findOcrParser(registry: ParserRegistry): AsyncParserAdapter | undefined {
  return registry.list().find((adapter): adapter is AsyncParserAdapter => {
    return adapter.capability.parserId === "ocr-pipeline" && hasAsyncParse(adapter);
  });
}

function unsupportedMediaUnit(documentId: DocumentId, reason: string): ParsedUnit {
  return { kind: "unsupported-media", documentId, reason };
}

function ocrEmptyResult(
  pdfResult: InternalParserResult,
  documentId: DocumentId,
  parser: ParserResult["parser"],
  options: ParserOptions,
  diagnostics: readonly ParserDiagnostic[],
): InternalParserResult {
  return {
    documentId,
    parser,
    pages: pdfResult.pages,
    sections: [],
    units: [unsupportedMediaUnit(documentId, "pdf-ocr-empty")],
    diagnostics: [
      ...diagnostics,
      {
        severity: "info",
        code: "UNSUPPORTED_FORMAT",
        message: "OCR produced no extractable text for image-only PDF",
        documentId,
      },
    ],
    extractedAt: options.now(),
  };
}

function appendOcrPage(
  pages: PageRecord[],
  units: ParsedUnit[],
  parts: string[],
  documentId: DocumentId,
  sourcePage: PageRecord,
  text: string,
  cursor: number,
): number {
  let nextCursor = cursor;
  if (text.length > 0 && parts.length > 0) {
    parts.push("\n\n");
    nextCursor += 2;
  }
  const start = nextCursor;
  if (text.length > 0) {
    parts.push(text);
    nextCursor += text.length;
  }
  const pageLabel = sourcePage.pageLabel ?? String(sourcePage.pageNumber);
  const page: PageRecord = {
    documentId,
    pageNumber: sourcePage.pageNumber,
    pageLabel,
    characterStart: start,
    characterEnd: nextCursor,
  };
  pages.push(page);
  units.push({
    kind: "page",
    documentId,
    pageNumber: sourcePage.pageNumber,
    pageLabel,
    characterStart: start,
    characterEnd: nextCursor,
  });
  return nextCursor;
}

async function runOcrForImageOnlyPdf(
  deps: ExtractDocumentDeps,
  documentId: DocumentId,
  params: ExtractDocumentParams,
  bytes: Uint8Array,
  options: ParserOptions,
  pdfResult: InternalParserResult,
): Promise<InternalParserResult> {
  const ocrParser = findOcrParser(deps.parserRegistry);
  if (ocrParser === undefined) return pdfNeedsOcrResult(pdfResult, documentId);
  const diagnostics: ParserDiagnostic[] = [...pdfResult.diagnostics];
  const pages: PageRecord[] = [];
  const units: ParsedUnit[] = [];
  const parts: string[] = [];
  let cursor = 0;
  let parser = pdfResult.parser;
  for (const page of pdfResult.pages) {
    if (options.signal?.aborted === true) break;
    const input: ParserSelectionInput = {
      documentId,
      bytes,
      extension: extensionOf(params.file.relativePath),
      mediaType: mediaTypeFor(extensionOf(params.file.relativePath)),
      pageNumber: page.pageNumber,
    };
    // Pages are recognized one at a time, which bounds OCR memory and keeps page order.
    const result = (await ocrParser.parseAsync(input, options)) as InternalParserResult; // NOSONAR typescript:S9382
    parser = result.parser;
    diagnostics.push(...result.diagnostics);
    const text = result.normalizedText?.trim() ?? "";
    if (text.length === 0) {
      cursor = appendOcrPage(pages, units, parts, documentId, page, "", cursor);
      continue;
    }
    cursor = appendOcrPage(pages, units, parts, documentId, page, text, cursor);
  }
  const normalizedText = parts.join("");
  if (normalizedText.length === 0) {
    return ocrEmptyResult(pdfResult, documentId, parser, options, diagnostics);
  }
  return {
    documentId,
    parser,
    pages,
    sections: [],
    units,
    diagnostics,
    extractedAt: options.now(),
    normalizedText,
  };
}

function hasStoredDiagnostic(
  deps: ExtractDocumentDeps,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  messagePattern: string,
): boolean {
  return (
    deps.store._internal.db
      .prepare(
        "SELECT 1 FROM parser_diagnostics WHERE capsule_id = :c AND document_id = :d AND message LIKE :m",
      )
      .get({ c: capsuleId, d: documentId, m: messagePattern }) !== undefined
  );
}

// Why recognition did not read this file, or nothing when it ran or had no part in it.
function refusedRecognition(
  deps: ExtractDocumentDeps,
  input: ParserSelectionInput,
  result: InternalParserResult,
): RecognitionRefusal | undefined {
  const reported = recognitionRefusal(result.diagnostics);
  if (reported !== undefined) return reported;
  // A file the parser failed on, a protected one above all, keeps its own judgement.
  if (findOcrParser(deps.parserRegistry) !== undefined || !isUnsupportedResult(result)) {
    return undefined;
  }
  return isOcrCandidate(input) ? "ocr-not-configured" : undefined;
}

function existingReadablePages(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
):
  | { readonly row: StoredReading; readonly pages: ReadonlySet<number>; readonly partial: boolean }
  | undefined {
  const existing = readExistingDocumentRow(deps.store._internal.db, params.capsuleId, documentId);
  if (
    existing === undefined ||
    !hasRetainedText(deps.store._internal.db, params.capsuleId, documentId)
  )
    return undefined;
  return {
    row: existing,
    pages: readablePagesInStore(deps.store._internal.db, params.capsuleId, documentId),
    partial:
      existing.parser_version.endsWith(REFUSED_READING_SUFFIX) ||
      legacyOcrRefusal(deps, params.capsuleId, documentId, existing),
  };
}

function pagesWithText(result: InternalParserResult): ReadonlySet<number> {
  if (!hasExtractedText(result)) return new Set();
  if (result.pages.length === 0) return new Set([1]);
  return new Set(
    result.pages
      .filter((page) => page.characterEnd > page.characterStart)
      .map((page) => page.pageNumber),
  );
}

function recognisedParserResult(
  result: InternalParserResult,
  refusal: RecognitionRefusal,
): InternalParserResult {
  const all =
    recognitionRefusal(result.diagnostics) === undefined
      ? [...result.diagnostics, refusalDiagnostic(refusal, result.documentId)]
      : result.diagnostics;
  const diagnostics = hasExtractedText(result)
    ? all.map((entry) =>
        recognitionRefusal([entry]) === undefined ? entry : { ...entry, severity: "info" as const },
      )
    : unsupportedRecognitionDiagnostics(result.documentId, all, refusal);
  return {
    ...result,
    parser: {
      ...result.parser,
      parserVersion: `${result.parser.parserVersion}${REFUSED_READING_SUFFIX}`,
    },
    diagnostics,
  };
}

function unsupportedRecognitionDiagnostics(
  documentId: DocumentId,
  diagnostics: readonly ParserDiagnostic[],
  refusal: RecognitionRefusal,
): readonly ParserDiagnostic[] {
  if (refusal === "engine-error" || refusal === "timeout") return diagnostics;
  if (diagnostics.some((entry) => entry.code === "UNSUPPORTED_FORMAT")) return diagnostics;
  // Existing inventory consumers use this code to identify a scan without a readable text layer.
  return [
    ...diagnostics,
    {
      documentId,
      code: "UNSUPPORTED_FORMAT",
      severity: "info",
      message: "document has no text that this reader can extract",
    },
  ];
}

function retainedReadingFailure(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  previous: DocumentRecord,
  diagnostic: ParserDiagnostic,
  diagnostics: readonly ParserDiagnostic[],
  failure?: DiscoveryError,
): ExtractionResult {
  const { db, now } = deps.store._internal;
  const { id } = previous;
  const diagnosticId = `${String(id)}#replacement-read`;
  db.exec("BEGIN IMMEDIATE");
  try {
    // A run that manages staging settles the status after recording the failed attempt.
    if (deps.storeForNewVersion === undefined)
      updateDocumentStatusRow(db, params.capsuleId, id, "failed");
    db.prepare("DELETE FROM parser_diagnostics WHERE capsule_id = :c AND id = :id").run({
      c: params.capsuleId,
      id: diagnosticId,
    });
    insertDiagnosticRow(db, {
      id: diagnosticId,
      capsuleId: params.capsuleId,
      diagnostic,
      createdAt: now(),
    });
    db.exec("COMMIT");
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome: {
      kind: "failed",
      retainedPrevious: true,
      document: { ...previous, status: "failed" },
      error: failure ?? {
        code: discoveryErrorCodeForParserDiagnostic(diagnostic),
        message: diagnostic.message,
      },
    },
    diagnostics: [diagnostic, ...diagnostics],
  };
}

interface RecognitionAttempt {
  readonly contentHash: string;
  readonly documentId: DocumentId;
  readonly pages: ReadonlySet<number>;
  readonly refusal: RecognitionRefusal | undefined;
  readonly diagnostics: readonly ParserDiagnostic[];
  readonly cancelled: boolean;
}

function cancelledBeforePublication(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
): ExtractionResult {
  return buildFailureResult(
    deps,
    params,
    documentId,
    {
      code: "CANCELLED",
      message: "caller stopped document extraction before publication",
    },
    { persist: false },
  );
}

function failedParserRead(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  failure: DiscoveryError,
): ExtractionResult {
  const { code, message } = failure;
  const { db } = deps.store._internal;
  const previous = readExistingDocumentRow(db, params.capsuleId, documentId);
  if (previous !== undefined && hasRetainedText(db, params.capsuleId, documentId)) {
    return retainedReadingFailure(
      deps,
      params,
      storedReadingRecord(params, documentId, previous),
      { code, message, documentId, severity: "error" },
      [],
      failure,
    );
  }
  return buildFailureResult(deps, params, documentId, failure);
}

// A retry that reads every stored page of the same bytes resolves the previous read failure.
function withoutEarlierReadFailure(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  document: DocumentRecord,
): DocumentRecord {
  const { db } = deps.store._internal;
  db.exec("BEGIN IMMEDIATE");
  try {
    const removed = db
      .prepare("DELETE FROM parser_diagnostics WHERE capsule_id = :c AND id = :id")
      .run({ c: params.capsuleId, id: `${String(document.id)}#replacement-read` });
    const recovered = Number(removed.changes) > 0;
    if (recovered) updateDocumentStatusRow(db, params.capsuleId, document.id, "extracted");
    db.exec("COMMIT");
    return recovered ? { ...document, status: "extracted" } : document;
  } catch (cause) {
    rollBackFailedTransaction(db);
    throw cause;
  }
}

function retainReadingWhenNeeded(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  attempt: RecognitionAttempt,
): ExtractionResult | undefined {
  const { documentId, contentHash, pages, refusal, diagnostics, cancelled } = attempt;
  const previous = cancelled ? undefined : existingReadablePages(deps, params, documentId);
  const decision = decideRecognitionReading({
    previous,
    changed: previous?.row.content_hash !== contentHash,
    pages,
    refusal,
    cancelled,
  });
  if (decision === "store") return undefined;
  if (decision === "cancelled") return cancelledBeforePublication(deps, params, documentId);
  if (previous === undefined) return undefined;
  const document = storedReadingRecord(params, documentId, previous.row);
  if (decision === "refused" && refusal !== undefined) {
    return retainedReadingFailure(
      deps,
      params,
      document,
      {
        ...refusalDiagnostic(refusal, documentId),
        severity: "error",
        message:
          "text recognition could not complete the update; the previous reading is still stored",
      },
      diagnostics,
    );
  }
  const recovered =
    previous.row.content_hash === contentHash &&
    [...previous.pages].every((page) => pages.has(page));
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome: {
      kind: "skipped",
      document: recovered ? withoutEarlierReadFailure(deps, params, document) : document,
      reason: "recognition-retained",
    },
    diagnostics,
  };
}

async function applyImageOnlyPdfOcrIfNeeded(
  deps: ExtractDocumentDeps,
  documentId: DocumentId,
  params: ExtractDocumentParams,
  bytes: Uint8Array,
  options: ParserOptions,
  result: InternalParserResult,
): Promise<InternalParserResult> {
  if (!isImageOnlyPdfResult(result) || firstParserFailureDiagnostic(result) !== undefined)
    return result;
  return runOcrForImageOnlyPdf(deps, documentId, params, bytes, options, result);
}

function pdfBlobBytesForPersistence(
  document: DocumentRecord,
  status: DocumentRecord["status"],
  bytes: Uint8Array | undefined,
): Uint8Array | undefined {
  if (status !== "extracted" && status !== "extracted-image") return undefined;
  if (document.mediaType !== PDF_DOCUMENT_BLOB_MEDIA_TYPE) return undefined;
  return bytes;
}

function pdfBlobCandidateBytes(mediaType: string, bytes: Uint8Array): Uint8Array | undefined {
  if (mediaType !== PDF_DOCUMENT_BLOB_MEDIA_TYPE) return undefined;
  if (bytes.byteLength > MAX_PDF_DOCUMENT_BLOB_BYTES) return undefined;
  return bytes.slice();
}

async function readBoundedDocumentBytes(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  target: ResolvedTarget,
  options: ParserOptions,
): Promise<Uint8Array | ExtractionResult> {
  const resolvedStat = statResolvedTarget(deps, params, target);
  if ("code" in resolvedStat) {
    return buildFailureResult(deps, params, documentId, resolvedStat);
  }
  const bytes = await readBytes(deps, params, target, options.maxBytes + 1);
  if (!(bytes instanceof Uint8Array)) {
    return buildFailureResult(deps, params, documentId, bytes);
  }
  if (bytes.byteLength > options.maxBytes) {
    return buildOversizedFailure(deps, params, documentId, options, bytes.byteLength);
  }
  if (bytes.byteLength !== resolvedStat.size) {
    return buildFailureResult(deps, params, documentId, {
      code: "READ_FAILED",
      message: "readFileBytes returned fewer bytes than the resolved file size",
      relativePath: params.file.relativePath,
    });
  }
  return bytes;
}

function parserExtractionResult(
  params: ExtractDocumentParams,
  document: DocumentRecord,
  parserResult: InternalParserResult,
  status: DocumentRecord["status"],
): ExtractionResult {
  const failureDiagnostic = firstParserFailureDiagnostic(parserResult);
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome:
      status === "failed" && failureDiagnostic !== undefined
        ? parserFailureOutcome(document, failureDiagnostic, params.file.relativePath)
        : { kind: "persisted", document },
    diagnostics: parserResult.diagnostics,
  };
}

function paramsWithRelativePath(
  params: ExtractDocumentParams,
  relativePath: string,
): ExtractDocumentParams {
  if (params.file.relativePath === relativePath) return params;
  return { ...params, file: { ...params.file, relativePath } };
}

function extractionDocumentId(params: ExtractDocumentParams): DocumentId {
  return documentIdFor({
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
  });
}

function targetResolutionFailure(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  resolved: Extract<TargetResolution, { readonly error: DiscoveryError }>,
): ExtractionResult {
  const failureParams =
    resolved.error.relativePath === undefined
      ? params
      : paramsWithRelativePath(params, resolved.error.relativePath);
  return buildFailureResult(
    deps,
    failureParams,
    extractionDocumentId(failureParams),
    resolved.error,
    {
      persist: resolved.persistFailure,
    },
  );
}

function parserAdapterFailure(params: ExtractDocumentParams, cause: unknown): DiscoveryError {
  return withFailureCause<DiscoveryError>(
    {
      code: "PARSER_FAILED",
      message: "parser adapter failed while extracting document",
      relativePath: params.file.relativePath,
    },
    cause,
  );
}

function stagedExtractionTarget(
  deps: ExtractDocumentDeps,
  documentId: DocumentId,
  lane: "buffered" | "bounded",
): ExtractDocumentDeps {
  const staging = deps.storeForNewVersion?.(documentId, lane);
  return staging === undefined ? deps : { ...deps, store: staging, beforeReplace: undefined };
}

// An unchanged file yielded text before, so an unavailable reader can keep that text.
// The parser withdrawing support for the format or changing version ends that fallback.
export function keepsUnchangedTextAfterEmptyExtraction(
  document: DocumentRecord,
  previousContentHash: string | undefined,
  parserChanged: boolean,
): boolean {
  return (
    previousContentHash === document.contentHash &&
    !parserChanged &&
    !isLegacyBinaryOfficeFormat(extensionOf(document.documentPath))
  );
}

function isRecoverableEmptyExtraction(
  deps: ExtractDocumentDeps,
  document: DocumentRecord,
  parserChange: ParserDiagnostic | undefined,
): boolean {
  if (document.status !== "unsupported" && document.status !== "extracted-image") return false;
  const previous = readExistingDocumentRow(
    deps.store._internal.db,
    document.capsuleId,
    document.id,
  );
  return keepsUnchangedTextAfterEmptyExtraction(
    document,
    previous?.content_hash,
    parserChange !== undefined,
  );
}

function planParserPersistence(
  deps: ExtractDocumentDeps,
  { outcome }: ExtractionResult,
  parserChange: ParserDiagnostic | undefined,
): { readonly target: ExtractDocumentDeps; readonly disposition: ExtractionWriteDisposition } {
  const { id, status, parser } = outcome.document;
  if (
    status !== "extracted" &&
    !(outcome.kind === "failed" && retainsTextAfterExtractionFailure(outcome.error.code)) &&
    !isRecoverableEmptyExtraction(deps, outcome.document, parserChange)
  ) {
    return {
      target: deps,
      disposition:
        outcome.kind === "failed" ? failureWriteDisposition(outcome.error.code) : "NO_TEXT",
    };
  }
  return {
    target: stagedExtractionTarget(
      deps,
      id,
      isTabularParser(parser.parserId) ? "bounded" : "buffered",
    ),
    disposition: "replace",
  };
}

async function parseBufferedDocument(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  bytes: Uint8Array,
  options: ParserOptions,
): Promise<InternalParserResult> {
  const result = await runParserForPersistence(deps, documentId, params, bytes, options);
  return applyImageOnlyPdfOcrIfNeeded(deps, documentId, params, bytes, options, result);
}

async function parseAndPersistDocument(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  bytes: Uint8Array,
  contentHash: string,
  options: ParserOptions,
): Promise<ExtractionResult> {
  let parserResult: InternalParserResult;
  try {
    parserResult = await parseBufferedDocument(deps, params, documentId, bytes, options);
  } catch (cause) {
    if (options.signal?.aborted === true) {
      return cancelledBeforePublication(deps, params, documentId);
    }
    return failedParserRead(deps, params, documentId, parserAdapterFailure(params, cause));
  }
  return persistBoundedReading(deps, params, bytes, {
    documentId,
    parserResult,
    contentHash,
    cancelled:
      options.signal?.aborted === true ||
      parserResult.diagnostics.some((entry) => entry.code === "PARSER_CANCELLED"),
  });
}

function persistBoundedReading(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  bytes: Uint8Array,
  outcome: {
    readonly documentId: DocumentId;
    readonly parserResult: InternalParserResult;
    readonly contentHash: string;
    readonly cancelled: boolean;
  },
): ExtractionResult {
  const { documentId, parserResult, contentHash, cancelled } = outcome;
  const input = selectionInput(documentId, params.file.relativePath, bytes);
  const result = redactParserResult(parserResult, params.source);
  const refusal = refusedRecognition(deps, input, result);
  const reading = refusal === undefined ? result : recognisedParserResult(result, refusal);
  if (
    cancelled ||
    refusal !== undefined ||
    ((result.parser.parserId === "ocr-pipeline" || result.parser.parserId === "pdf") &&
      firstParserFailureDiagnostic(result) === undefined)
  ) {
    const retained = retainReadingWhenNeeded(deps, params, {
      documentId,
      contentHash,
      pages: pagesWithText(reading),
      refusal,
      cancelled,
      diagnostics: reading.diagnostics,
    });
    if (retained !== undefined) return retained;
  }
  return storeBoundedReading(deps, params, input, contentHash, reading);
}

function storeBoundedReading(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  input: ParserSelectionInput,
  contentHash: string,
  reading: InternalParserResult,
): ExtractionResult {
  const { bytes, documentId } = input;
  const status = statusForResult(reading);
  const document = buildDocumentRecord({
    documentId,
    params,
    mediaType: input.mediaType,
    contentHash,
    parserResult: reading,
    sizeBytes: bytes.byteLength,
    status,
  });
  const result = parserExtractionResult(params, document, reading, status);
  const parserChange = pendingParserChange(deps, params, documentId);
  const { target, disposition } = planParserPersistence(deps, result, parserChange);
  persistDocumentAndDependents(
    target,
    params,
    document,
    reading,
    disposition,
    pdfBlobBytesForPersistence(document, status, pdfBlobCandidateBytes(input.mediaType, bytes)),
  );
  const withEvidence = withParserChangeEvidence(target, params, documentId, parserChange, result);
  const extension = extensionOf(params.file.relativePath);
  return isLegacyBinaryOfficeFormat(extension)
    ? appendLegacyDiagnostic(target, params, documentId, extension, withEvidence)
    : withEvidence;
}

function progressiveReadTarget(
  deps: ExtractDocumentDeps,
  staging: KnowledgeStore | undefined,
): ExtractDocumentDeps {
  // The replacement starts from the first page. The live store keeps the published reading.
  if (staging === undefined) return deps;
  return {
    ...deps,
    store: staging,
    largeReadingStore: deps.store,
    rereadUnchanged: true,
    beforeReplace: undefined,
  };
}

async function runPinnedProgressiveExtraction(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  context: ProgressiveExtractContext,
  documentId: DocumentId,
  pinned: PinnedProgressiveSource,
  extractor: ProgressiveExtractor,
): Promise<ExtractionResult> {
  let contentHash: string;
  try {
    contentHash = await hashProgressiveSource(pinned.source);
  } catch (cause) {
    const failure: DiscoveryError = {
      code: "READ_FAILED",
      message:
        cause instanceof PinnedGenerationChangedError
          ? "selected file changed while the extraction hashed it"
          : "readFileRange failed for selected file",
      relativePath: params.file.relativePath,
    };
    return buildFailureResult(deps, params, documentId, withFailureCause(failure, cause));
  }
  const fast = readUnchangedFastPath(deps, params, documentId, contentHash);
  if (fast !== undefined) return fast;
  const parserChange = pendingParserChange(deps, params, documentId);
  // The persisted hash and every persisted unit must describe ONE generation, so confirm the pin
  // still holds before the extraction writes its first row.
  if (!pinned.isPinnedGenerationCurrent()) {
    return buildFailureResult(deps, params, documentId, {
      code: "READ_FAILED",
      message: "selected file changed before the extraction was committed",
      relativePath: params.file.relativePath,
    });
  }
  const staging = deps.storeForNewVersion?.(documentId, "bounded");
  const target = progressiveReadTarget(deps, staging);
  const result = await extractDocumentProgressive(
    target,
    params,
    context,
    pinned.source,
    contentHash,
    extractor,
    (replacement, staged) => checkProgressiveReading(deps, params, pinned, replacement, staged),
  );
  // The orchestrator's staging store is also where it will embed the accepted reading.
  const retained = staging && checkProgressiveReading(deps, params, pinned, result, staging);
  return retained ?? withParserChangeEvidence(target, params, documentId, parserChange, result);
}

function checkProgressiveReading(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  pinned: PinnedProgressiveSource,
  replacement: ExtractionResult,
  staged: KnowledgeStore,
): ExtractionResult | undefined {
  const { outcome, diagnostics } = replacement;
  const { id: documentId, contentHash } = outcome.document;
  if (!pinned.isPinnedGenerationCurrent()) {
    return buildFailureResult(
      deps,
      params,
      documentId,
      {
        code: "READ_FAILED",
        message: "selected file changed before the replacement was published",
      },
      { persist: false },
    );
  }
  if (outcome.kind === "failed") {
    return failedProgressiveReplacement(deps, params, outcome, diagnostics);
  }
  const { db } = staged._internal;
  return retainReadingWhenNeeded(deps, params, {
    documentId,
    contentHash,
    pages: hasRetainedText(db, params.capsuleId, documentId)
      ? readablePagesInStore(db, params.capsuleId, documentId)
      : new Set(),
    refusal: recognitionRefusal(diagnostics),
    diagnostics,
    cancelled: params.parserOptions?.signal?.aborted === true,
  });
}

function failedProgressiveReplacement(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  outcome: Extract<ExtractionOutcome, { readonly kind: "failed" }>,
  diagnostics: readonly ParserDiagnostic[],
): ExtractionResult | undefined {
  const { id } = outcome.document;
  const { code, message } = outcome.error;
  if (code === "ENCRYPTED_DOCUMENT") return undefined;
  if (code === "CANCELLED") return cancelledBeforePublication(deps, params, id);
  if (code === "READ_FAILED") {
    return buildFailureResult(deps, params, id, { code, message }, { persist: false });
  }
  const previous = readExistingDocumentRow(deps.store._internal.db, params.capsuleId, id);
  if (previous === undefined)
    return buildFailureResult(deps, params, id, outcome.error, { persist: false });
  return retainedReadingFailure(
    deps,
    params,
    storedReadingRecord(params, id, previous),
    {
      code,
      message,
      documentId: id,
      severity: "error",
    },
    diagnostics,
    outcome.error,
  );
}

async function progressiveExtractionResult(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  resolved: ResolvedTarget,
  documentId: DocumentId,
  options: ParserOptions,
  extension: string,
  mediaType: string,
): Promise<ExtractionResult | undefined> {
  const context = largeDocumentContextFor(deps, resolved, options);
  const preflight = classifyLargeDocument(
    { extension, mediaType, sizeBytes: params.file.sizeBytes },
    context.policy,
  );
  if (preflight.decision === "reject-oversized") {
    return buildOversizedFailure(deps, params, documentId, {
      ...options,
      maxBytes: context.policy.maxRawFileBytes,
    });
  }
  const extractor =
    params.file.sizeBytes >= context.policy.largeFileThresholdBytes
      ? selectProgressiveExtractor(context, extension, mediaType)
      : undefined;
  if (!usesProgressivePath(preflight) && extractor === undefined) return undefined;
  if (extractor === undefined) return undefined;
  const pinned = await openPinnedProgressiveSource(deps, params, resolved);
  if ("code" in pinned) return buildFailureResult(deps, params, documentId, pinned);
  try {
    return await runPinnedProgressiveExtraction(
      deps,
      params,
      context,
      documentId,
      pinned,
      extractor,
    );
  } finally {
    await closePinnedProgressiveSource(pinned);
  }
}

async function standardExtractionResult(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  resolved: ResolvedTarget,
  documentId: DocumentId,
  options: ParserOptions,
): Promise<ExtractionResult> {
  if (params.file.sizeBytes > options.maxBytes) {
    return buildOversizedFailure(deps, params, documentId, options);
  }
  const bytes = await readBoundedDocumentBytes(deps, params, documentId, resolved, options);
  if (!(bytes instanceof Uint8Array)) return bytes;
  const contentHash = hashBytes(bytes);
  const input = selectionInput(documentId, params.file.relativePath, bytes);
  const fast = readUnchangedFastPath(deps, params, documentId, contentHash, input);
  if (fast !== undefined) return fast;
  return parseAndPersistDocument(deps, params, documentId, bytes, contentHash, options);
}

export async function extractDocument(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
): Promise<ExtractionResult> {
  const resolved = resolveTargetPath(deps, params);
  if ("error" in resolved) {
    return targetResolutionFailure(deps, params, resolved);
  }
  const canonicalParams = paramsWithRelativePath(params, resolved.relativePath);
  const documentId = extractionDocumentId(canonicalParams);
  const options = canonicalParams.parserOptions ?? buildParserOptions();
  const extension = extensionOf(canonicalParams.file.relativePath);
  const mediaType = mediaTypeFor(extension);
  const progressive = await progressiveExtractionResult(
    deps,
    canonicalParams,
    resolved,
    documentId,
    options,
    extension,
    mediaType,
  );
  if (progressive !== undefined) return progressive;
  return standardExtractionResult(deps, canonicalParams, resolved, documentId, options);
}

export function recordExtractionFailure(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams & { readonly error: DiscoveryError },
): ExtractionResult {
  const documentId = documentIdFor({
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
  });
  return buildFailureResult(deps, params, documentId, params.error);
}

function oversizedDocumentRecord(
  params: ExtractDocumentParams,
  documentId: DocumentId,
  lastExtractedAt: number,
  observedSizeBytes?: number,
): DocumentRecord {
  const sizeBytes =
    observedSizeBytes === undefined
      ? params.file.sizeBytes
      : Math.max(params.file.sizeBytes, observedSizeBytes);
  return {
    id: documentId,
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    documentPath: params.file.relativePath,
    sizeBytes,
    mediaType: mediaTypeFor(extensionOf(params.file.relativePath)),
    contentHash: "",
    parser: { parserId: "none", parserVersion: "0" },
    lastExtractedAt,
    status: "failed",
    safeDisplayName: safeDisplay(params.file.relativePath),
  };
}

function buildOversizedFailure(
  deps: ExtractDocumentDeps,
  params: ExtractDocumentParams,
  documentId: DocumentId,
  options: ParserOptions,
  observedSizeBytes?: number,
): ExtractionResult {
  const now = deps.store._internal.now;
  const sizeBytes =
    observedSizeBytes === undefined
      ? params.file.sizeBytes
      : Math.max(params.file.sizeBytes, observedSizeBytes);
  const message = redactMessage(
    `file size ${String(sizeBytes)} exceeds maxBytes=${String(options.maxBytes)}`,
    params.source,
  );
  const diagnostic: ParserDiagnostic = {
    severity: "error",
    code: "OVERSIZED_FILE",
    message,
    documentId,
  };
  const document = oversizedDocumentRecord(params, documentId, now(), observedSizeBytes);
  const target = stagedExtractionTarget(deps, documentId, "buffered");
  persistFailureRow(target, document, diagnostic, "replace");
  return {
    capsuleId: params.capsuleId,
    sourceId: params.source.id,
    relativePath: params.file.relativePath,
    outcome: {
      kind: "failed",
      document,
      error: { code: "OVERSIZED_FILE", message },
    },
    diagnostics: [diagnostic],
  };
}
