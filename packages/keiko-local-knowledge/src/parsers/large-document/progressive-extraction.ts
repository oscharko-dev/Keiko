// Progressive (page-windowed) extraction contract + driver for bounded large-document
// ingestion (Epic #1160, Issue #1286).
//
// This contract coexists with the existing full-buffer `ParserAdapter`/`AsyncParserAdapter`
// contracts. A `ProgressiveExtractor` yields the document as an ordered sequence of bounded
// `ProgressiveExtractionWindow` values. The driver `runProgressiveExtraction` pulls one window
// at a time, hands it to a sink that persists it durably, and never retains more than one
// window's text — so the extraction working set does not scale with document size.
//
// The `ProgressiveExtractionSource` abstracts byte access: a `loadFullBuffer` source backs the
// real PDF strategy (pdfjs-dist requires the whole buffer to open a document — see the
// architecture doc), while a `readWindow` source backs truly-streaming inputs that never
// materialize the whole document (used by the bounded-RSS regression).

import type {
  CoverageQuality,
  DocumentId,
  LargeDocumentExtractionStrategy,
  LargeDocumentResourcePolicy,
  PageRecord,
  ParsedUnit,
  ParserDependencyVersion,
  ParserDiagnostic,
} from "@oscharko-dev/keiko-contracts";
import { LARGE_DOCUMENT_DIAGNOSTIC_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";

import type { IndexingLogContext } from "../../indexing/types.js";
import type { KnowledgeLogSink } from "../../knowledge-log.js";

import { largeDocumentDiagnostic } from "./diagnostics.js";
import { recognitionRefusal } from "../ocr/ocr-pipeline-parser.js";

// ─── Byte source ──────────────────────────────────────────────────────────────
export interface ProgressiveExtractionSource {
  readonly totalBytes: number;
  // Whole-buffer load for parsers that cannot stream (pdfjs-dist). Omitted by streaming sources.
  readonly loadFullBuffer?: () => Promise<Uint8Array>;
  // Bounded windowed read for native-streaming sources. Returns the bytes in
  // [startByte, startByte + length).
  readonly readWindow?: (startByte: number, length: number) => Promise<Uint8Array>;
}

// ─── Window ───────────────────────────────────────────────────────────────────
export interface ProgressiveExtractionWindow {
  readonly windowIndex: number;
  // Pages contained in this window. Character offsets are document-relative.
  readonly pages: readonly PageRecord[];
  readonly units: readonly ParsedUnit[];
  // The exact text to append to the document's persisted text so the concatenation of every
  // window's text equals the full normalized text. Bounded to this window; the driver flushes
  // it before requesting the next window.
  readonly text: string;
  // Document-relative character offset where this window's text begins.
  readonly characterStart: number;
  // Cumulative count of parser objects scanned through the end of this window.
  readonly objectCursor: number;
  // The 1-based page number of the last page in this window (resume cursor anchor).
  readonly lastPageNumber: number;
  readonly diagnostics: readonly ParserDiagnostic[];
  // What the extractor has learned about the document so far and needs back to resume behind this
  // window. Digests only; an extractor that learns nothing leaves it out.
  readonly learnedFurniture?: readonly string[];
  // The document's real page count, when the extractor knows it up front (a PDF knows it once it is
  // open). A count only; an extractor that does not know it leaves it out.
  readonly totalPages?: number;
}

// ─── Options ──────────────────────────────────────────────────────────────────
export interface ProgressiveExtractionOptions {
  readonly documentId: DocumentId;
  readonly extension: string;
  readonly mediaType: string;
  readonly policy: LargeDocumentResourcePolicy;
  readonly signal?: AbortSignal;
  // The driver adds the read deadline without replacing the caller's signal for OCR adapters.
  readonly windowSignal?: AbortSignal;
  readonly now: () => number;
  // Resume: the extractor skips pages at or before this page number and continues from the
  // recorded character offset so document-relative offsets stay aligned.
  readonly resumeFromPage?: number;
  readonly resumeCharacterStart?: number;
  readonly resumeWindowIndex?: number;
  readonly resumeObjectCursor?: number;
  readonly resumeExtractedTextBytes?: number;
  // KEIKO-0172: whether any prior window persisted non-empty text. Determines whether the
  // resumed WindowTextBuilder should treat the next non-empty page as the FIRST page (no
  // leading PAGE_SEPARATOR) or as a mid-document page (leading PAGE_SEPARATOR before its
  // text). The previous implementation reconstructed this flag from `resumeFromPage > 0`, a
  // proxy that silently breaks for an all-textless pre-resume prefix (scanned front-matter,
  // cover pages) — the resumed run then produces a spurious "\n\n" before the first real
  // page that a continuous run of the same document would not have inserted. Callers that
  // omit this field fall back to the historical `resumeFromPage > 0` proxy for backward
  // compatibility with existing on-disk checkpoints. Callers that can derive it (e.g.
  // extract-progressive.ts, from the already-persisted `extracted_text_bytes` cursor) should
  // pass it explicitly so resume is byte-identical to a continuous single-pass run.
  readonly resumeAnyPageEmitted?: boolean;
  // What the last persisted window reported as `learnedFurniture`.
  readonly resumeLearnedFurniture?: readonly string[];
  // Where evidence goes that nothing above the extractor would see.
  readonly log?: ProgressiveExtractionLog;
}

/** The port and the job and document a progressive extraction's Activity Log lines belong to. */
export interface ProgressiveExtractionLog {
  readonly sink: KnowledgeLogSink;
  readonly context: IndexingLogContext & { readonly documentIdDigest: string };
}

// ─── Extractor ────────────────────────────────────────────────────────────────
export interface ProgressiveExtractor {
  readonly strategyId: LargeDocumentExtractionStrategy;
  readonly parserVersion: string;
  readonly dependencyVersions?: readonly ParserDependencyVersion[];
  readonly matches: (input: { readonly extension: string; readonly mediaType: string }) => boolean;
  readonly extractWindows: (
    source: ProgressiveExtractionSource,
    options: ProgressiveExtractionOptions,
  ) => AsyncIterable<ProgressiveExtractionWindow>;
}

// ─── Sink + summary ───────────────────────────────────────────────────────────
export interface ProgressiveExtractionSink {
  // Persists one window durably (append text, pages, units, chunks) and advances the
  // checkpoint. MUST NOT retain the window text past the call.
  readonly onWindow: (window: ProgressiveExtractionWindow) => Promise<void> | void;
}

export type ProgressiveStopReason =
  "completed" | "cancelled" | "extracted-text-limit" | "object-limit" | "unit-limit" | "timeout";

export interface ProgressiveExtractionSummary {
  readonly pageCount: number;
  readonly windowCount: number;
  readonly extractedTextBytes: number;
  readonly objectCursor: number;
  readonly lastPageNumber: number;
  readonly diagnostics: readonly ParserDiagnostic[];
  readonly stopReason: ProgressiveStopReason;
  readonly coverage: CoverageQuality;
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

interface DriveState {
  pageCount: number;
  windowCount: number;
  extractedTextBytes: number;
  objectCursor: number;
  lastPageNumber: number;
}

// Evaluates the policy against the state that *would* result from accepting `window`. Returns a
// stop reason when the window would breach a bound, so the over-limit window is never persisted.
function limitStop(
  state: DriveState,
  window: ProgressiveExtractionWindow,
  options: ProgressiveExtractionOptions,
  lastProgressAt: number,
): ProgressiveStopReason | undefined {
  const { policy } = options;
  if (isAborted(options.signal)) return "cancelled";
  // The wall-clock bound guards one window against a stalled extractor; it never ends a healthy
  // document that keeps delivering windows (owner decision 2026-11-24, work-ending limits).
  if (options.now() - lastProgressAt > policy.maxWallClockMs) return "timeout";
  if (state.extractedTextBytes + utf8ByteLength(window.text) > policy.maxExtractedTextBytes) {
    return "extracted-text-limit";
  }
  if (
    state.extractedTextBytes + utf8ByteLength(window.text) >
    policy.maxPersistedStorageGrowthBytes
  ) {
    return "extracted-text-limit";
  }
  if (window.objectCursor > policy.maxParserObjects) return "object-limit";
  if (state.pageCount + window.pages.length > policy.maxParserUnits) return "unit-limit";
  return undefined;
}

function stopDiagnostic(
  reason: ProgressiveStopReason,
  documentId: DocumentId,
): ParserDiagnostic | undefined {
  switch (reason) {
    case "extracted-text-limit":
    case "object-limit":
    case "unit-limit":
      return largeDocumentDiagnostic(
        LARGE_DOCUMENT_DIAGNOSTIC_CODES.RESOURCE_POLICY_EXCEEDED,
        `extraction stopped at the ${reason} resource bound; document indexed with partial coverage`,
        documentId,
        "warning",
      );
    case "timeout":
      return largeDocumentDiagnostic(
        LARGE_DOCUMENT_DIAGNOSTIC_CODES.RESOURCE_POLICY_EXCEEDED,
        "extraction stopped: one window made no progress within the wall-clock bound; document indexed with partial coverage",
        documentId,
        "warning",
      );
    case "cancelled":
    case "completed":
      return undefined;
  }
}

function hasPartialCoverageWarning(diagnostics: readonly ParserDiagnostic[]): boolean {
  if (recognitionRefusal(diagnostics) !== undefined) return true;
  return diagnostics.some(
    (diagnostic) =>
      diagnostic.severity !== "info" &&
      (diagnostic.code === LARGE_DOCUMENT_DIAGNOSTIC_CODES.PARTIAL_COVERAGE ||
        diagnostic.code === LARGE_DOCUMENT_DIAGNOSTIC_CODES.OCR_CAPABILITY_UNAVAILABLE ||
        diagnostic.code === LARGE_DOCUMENT_DIAGNOSTIC_CODES.MULTIMODAL_CAPABILITY_UNAVAILABLE),
  );
}

function coverageFor(
  stopReason: ProgressiveStopReason,
  pageCount: number,
  diagnostics: readonly ParserDiagnostic[],
): CoverageQuality {
  if (pageCount === 0) return "none";
  if (hasPartialCoverageWarning(diagnostics)) return "partial";
  if (stopReason === "completed") return "complete";
  if (stopReason === "cancelled") return "partial";
  // A resource/timeout stop means useful text was indexed but the document was truncated.
  return "partial";
}

function appendDiagnostics(
  target: ParserDiagnostic[],
  diagnostics: readonly ParserDiagnostic[],
): void {
  target.push(...diagnostics);
}

// An extractor that sees the abort between pages ends its stream without another window, which
// would read as a finished document. An abort observed once the stream is over means pages may be
// missing, so the run is reported cancelled (partial), never complete.
function settledStopReason(
  stopReason: ProgressiveStopReason,
  signal: AbortSignal | undefined,
): ProgressiveStopReason {
  return stopReason === "completed" && isAborted(signal) ? "cancelled" : stopReason;
}

// Node shortens an overflowing delay to one millisecond. Preserve long policy budgets.
function armWindowDeadline(controller: AbortController, budgetMs: number): () => void {
  const maxDelay = 2_147_483_647;
  let timer: ReturnType<typeof setTimeout>;
  const arm = (remaining: number): void => {
    timer = setTimeout(
      () => {
        if (remaining > maxDelay) arm(remaining - maxDelay);
        else controller.abort();
      },
      Math.min(remaining, maxDelay),
    );
  };
  arm(budgetMs);
  return (): void => {
    clearTimeout(timer);
  };
}

// A read can stall before the extractor yields anything. Time only next(), leaving persistence
// outside the deadline. The elapsed check in limitStop also catches synchronous parser work.
async function readWindow(
  iterator: AsyncIterator<ProgressiveExtractionWindow>,
  signal: AbortSignal,
  deadline: AbortController,
  budgetMs: number,
): Promise<IteratorResult<ProgressiveExtractionWindow> | undefined> {
  let onStop: (() => void) | undefined;
  const stopped = new Promise<undefined>((resolve) => {
    onStop = (): void => {
      resolve(undefined);
    };
    signal.addEventListener("abort", onStop, { once: true });
  });
  const disarm = armWindowDeadline(deadline, budgetMs);
  try {
    return await Promise.race([iterator.next(), stopped]);
  } finally {
    disarm();
    if (onStop !== undefined) signal.removeEventListener("abort", onStop);
  }
}

async function closeWindows(
  windows: AsyncIterator<ProgressiveExtractionWindow>,
  signal: AbortSignal,
): Promise<void> {
  // A generator queues return() behind next(). A stalled reader cannot block Stop.
  if (signal.aborted) void Promise.allSettled([windows.return?.()]);
  else await windows.return?.();
}

// Some readers finish on Stop and others reject the pending read. Normalize only reader
// cancellation here so errors from persisting a window still reach the storage failure path.
async function* windowsUntilStopped(
  extractor: ProgressiveExtractor,
  source: ProgressiveExtractionSource,
  options: ProgressiveExtractionOptions,
): AsyncGenerator<ProgressiveExtractionWindow | "timeout"> {
  const deadline = new AbortController();
  const signal =
    options.signal === undefined
      ? deadline.signal
      : AbortSignal.any([options.signal, deadline.signal]);
  if (isAborted(signal)) return;
  const reader = extractor.extractWindows(source, {
    ...options,
    signal: options.signal ?? signal,
    windowSignal: signal,
  });
  const windows = reader[Symbol.asyncIterator]();
  try {
    while (!isAborted(signal)) {
      const next = await readWindow(windows, signal, deadline, options.policy.maxWallClockMs);
      if (next === undefined || next.done) break;
      yield next.value;
    }
  } catch (cause) {
    if (!isAborted(signal)) throw cause;
  } finally {
    await closeWindows(windows, signal);
  }
  if (deadline.signal.aborted) yield "timeout";
}

function initialDriveState(options: ProgressiveExtractionOptions): DriveState {
  return {
    pageCount: options.resumeFromPage ?? 0,
    windowCount: options.resumeWindowIndex ?? 0,
    extractedTextBytes: options.resumeExtractedTextBytes ?? utf8ByteLength(""),
    objectCursor: options.resumeObjectCursor ?? 0,
    lastPageNumber: options.resumeFromPage ?? 0,
  };
}

// Pulls windows one at a time, enforces the resource policy between windows, and flushes each
// window through the sink. Returns a content-free summary. The driver never holds more than one
// window's text in memory.
export async function runProgressiveExtraction(
  extractor: ProgressiveExtractor,
  source: ProgressiveExtractionSource,
  options: ProgressiveExtractionOptions,
  sink: ProgressiveExtractionSink,
): Promise<ProgressiveExtractionSummary> {
  let lastProgressAt = options.now();
  const diagnostics: ParserDiagnostic[] = [];
  const state = initialDriveState(options);
  let stopReason: ProgressiveStopReason = "completed";

  for await (const window of windowsUntilStopped(extractor, source, options)) {
    if (window === "timeout") {
      stopReason = "timeout";
      break;
    }
    const stop = limitStop(state, window, options, lastProgressAt);
    if (stop !== undefined) {
      stopReason = stop;
      break;
    }
    appendDiagnostics(diagnostics, window.diagnostics);
    state.pageCount += window.pages.length;
    state.windowCount += 1;
    state.extractedTextBytes += utf8ByteLength(window.text);
    state.objectCursor = window.objectCursor;
    state.lastPageNumber = window.lastPageNumber;

    await sink.onWindow(window);
    lastProgressAt = options.now();

    // Re-check cancellation between sink flushes so cancellation lands within one window.
    if (isAborted(options.signal)) {
      stopReason = "cancelled";
      break;
    }
  }

  stopReason = settledStopReason(stopReason, options.signal);

  const stopDiag = stopDiagnostic(stopReason, options.documentId);
  if (stopDiag !== undefined) diagnostics.push(stopDiag);

  return {
    pageCount: state.pageCount,
    windowCount: state.windowCount,
    extractedTextBytes: state.extractedTextBytes,
    objectCursor: state.objectCursor,
    lastPageNumber: state.lastPageNumber,
    diagnostics,
    stopReason,
    coverage: coverageFor(stopReason, state.pageCount, diagnostics),
  };
}
