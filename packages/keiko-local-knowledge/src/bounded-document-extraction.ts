// Bounded, request-local small-document text extraction for Repository Search (Issue #1285).
//
// This module is the documented reuse/generalization point: instead of duplicating DOCX/XLSX/
// PDF/HTML parsing, it composes the already-shipped Local Knowledge parser adapters (docx-parser,
// xlsx-parser, pdf-parser, html-parser — Epic #189) into a single bounded, pure text projection
// that callers outside the indexing pipeline can use. The `html` binding (Issue #2637) exists so
// governed research egress projects a fetched public page through the SAME hardened, script/style/
// comment-dropping scanner the indexing pipeline uses, instead of growing a second tag stripper.
// keiko-workspace cannot host this (it is a leaf package
// that may not depend on keiko-local-knowledge, ADR-0019 direction 3b); keiko-local-knowledge is
// the only package that may compose the parsers, so the bounded extractor lives here and the
// grounded Repository Search path (keiko-server) calls it.
//
// Design invariants:
//   - PURE: bytes in, text out. No filesystem access, no clock beyond the injected `now()`, no
//     redaction. The caller (keiko-server) owns the path-safe byte read and the redaction step,
//     mirroring how the parser adapters themselves stay FS-free.
//   - BOUNDED: the input byte ceiling, the extracted-output byte ceiling, the parser unit ceiling,
//     and the per-document timeout are all enforced. No new parser logic and no new runtime
//     dependency is introduced — the existing yauzl + pdfjs-dist parsers are reused as-is.
//   - STABLE DIAGNOSTICS: every non-success path resolves to a stable outcome token so the caller
//     can emit a deterministic skipped-document diagnostic (oversized, unsupported-format,
//     no-text-layer, malformed, encrypted, empty, timed-out).

import type { DocumentId, ParserDiagnostic } from "@oscharko-dev/keiko-contracts";
import { ATTACHMENT_TEXT_PARSED_FORMATS } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { CancelledError } from "@oscharko-dev/keiko-security";

import { csvParser } from "./parsers/csv-parser.js";
import { docxParser } from "./parsers/docx-parser.js";
import { htmlParser } from "./parsers/html-parser.js";
import { pdfParser } from "./parsers/pdf-parser.js";
import { pptxParser } from "./parsers/pptx-parser.js";
import { buildParserOptions } from "./parsers/registry.js";
import type {
  AsyncParserAdapter,
  InternalParserResult,
  ParserAdapter,
  ParserOptions,
  ParserSelectionInput,
} from "./parsers/types.js";
import { xlsxParser } from "./parsers/xlsx-parser.js";

// ─── Public contract ───────────────────────────────────────────────────────────

export type BoundedDocumentFormat = "docx" | "xlsx" | "pptx" | "pdf" | "html" | "csv";

export type BoundedDocumentExtractionOutcome =
  // Text was extracted (possibly truncated to the output cap).
  | "extracted"
  // Input exceeded the pre-parser byte ceiling, or its content the parser's inflated size ceiling.
  | "oversized"
  // Not a supported small-document container (e.g. legacy .doc, .ppt, image, archive).
  | "unsupported-format"
  // Supported container with no extractable text layer (typically a scanned PDF). No OCR.
  | "no-text-layer"
  // Supported container that could not be parsed because it is corrupt/truncated.
  | "malformed"
  // Password-protected / encrypted document that cannot be opened for extraction.
  | "encrypted"
  // Parsed successfully but produced no text (e.g. an empty workbook or blank document).
  | "empty"
  // The per-document timeout fired before extraction completed. Caller cancellation rejects with
  // CancelledError so request owners can distinguish an explicit abort from exhausted time.
  | "timed-out";

export interface BoundedDocumentExtractionInput {
  // The raw document bytes. Not mutated.
  readonly bytes: Uint8Array;
  // Lowercase file extension WITHOUT the leading dot (e.g. "docx"). Empty when unknown; the
  // optional mediaType is then consulted.
  readonly extension: string;
  // RFC 6838 media type (lowercase). Optional; used as a secondary format hint.
  readonly mediaType?: string;
  // Opaque request-local document id forwarded to the parser. Defaults to a fixed sentinel
  // because the bounded text projection does not depend on a stable document identity.
  readonly documentId?: DocumentId;
}

export interface BoundedDocumentExtractionOptions {
  // Refuse inputs larger than this many bytes before invoking any parser.
  readonly maxInputBytes: number;
  // Truncate the extracted UTF-8 text to at most this many bytes.
  readonly maxOutputBytes: number;
  // Forwarded to the parser as `maxUnitsPerDocument`: bounds paragraphs/rows/pages parsed.
  readonly maxUnits: number;
  // Per-document wall-clock budget. Enforced via both the parser deadline and an AbortSignal.
  readonly timeoutMs: number;
  // Optional caller cancellation, combined with the internal timeout signal.
  readonly signal?: AbortSignal;
  // Injected clock (epoch ms). Keeps the extractor deterministic in tests.
  readonly now: () => number;
}

export interface BoundedDocumentExtractionResult {
  readonly outcome: BoundedDocumentExtractionOutcome;
  // The recognized format, or undefined when the format was not supported.
  readonly format: BoundedDocumentFormat | undefined;
  // Extracted text; empty string unless `outcome === "extracted"`.
  readonly text: string;
  // UTF-8 byte length of `text`.
  readonly extractedBytes: number;
  // True when content was dropped: the text was clipped to the output cap, or the parser stopped
  // at its unit or object limit. A false value means the text is the whole document.
  readonly truncated: boolean;
  // Parser diagnostics (codes only, no absolute paths). Safe to surface in bounded form.
  readonly diagnostics: readonly ParserDiagnostic[];
}

// ─── Format resolution ──────────────────────────────────────────────────────────

const DEFAULT_DOCUMENT_ID = "bounded-document" as DocumentId;

const DOCX_MEDIA = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX_MEDIA = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX_MEDIA = "application/vnd.openxmlformats-officedocument.presentationml.presentation";
const PDF_MEDIA = "application/pdf";

interface FormatBinding {
  readonly format: BoundedDocumentFormat;
  // `html` binds the synchronous `htmlParser`; the office/pdf adapters are asynchronous. `runParser`
  // accepts either so a hardened, already-shipped adapter never has to be duplicated just because
  // its parse step happens to be synchronous.
  readonly parser: ParserAdapter | AsyncParserAdapter;
}

interface FormatCandidate extends FormatBinding {
  readonly extensions: readonly string[];
  readonly mediaTypes: readonly string[];
}

// Scanned in order; the first binding whose extension OR media type matches wins. A table rather
// than a chain of predicates so adding a format cannot push the resolver past the complexity bound.
// Neither list ever contains the empty string, so an unknown extension and an unknown media type
// both fall through to `unsupported-format` instead of matching by accident.
const FORMAT_CANDIDATES: readonly FormatCandidate[] = Object.freeze([
  { format: "docx", parser: docxParser, extensions: ["docx"], mediaTypes: [DOCX_MEDIA] },
  { format: "xlsx", parser: xlsxParser, extensions: ["xlsx"], mediaTypes: [XLSX_MEDIA] },
  { format: "pptx", parser: pptxParser, extensions: ["pptx"], mediaTypes: [PPTX_MEDIA] },
  {
    format: "csv",
    parser: csvParser,
    ...ATTACHMENT_TEXT_PARSED_FORMATS.csv,
  },
  { format: "pdf", parser: pdfParser, extensions: ["pdf"], mediaTypes: [PDF_MEDIA] },
  {
    format: "html",
    parser: htmlParser,
    ...ATTACHMENT_TEXT_PARSED_FORMATS.html,
  },
] as const);

function resolveFormat(extension: string, mediaType: string): FormatBinding | undefined {
  const ext = extension.toLowerCase().replace(/^\./, "");
  // A real `Content-Type` carries parameters (`text/html; charset=utf-8`); match on the essence
  // only. This applies to every binding, not just html — the exact-equality compare silently missed
  // parameterized docx/xlsx/pdf types too.
  const media = (mediaType.toLowerCase().split(";")[0] ?? "").trim();
  const match = FORMAT_CANDIDATES.find(
    (candidate) => candidate.extensions.includes(ext) || candidate.mediaTypes.includes(media),
  );
  return match === undefined ? undefined : { format: match.format, parser: match.parser };
}

// ─── UTF-8-safe output clamp ─────────────────────────────────────────────────────

const TEXT_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).length;
}

// Clamp to at most `maxBytes` UTF-8 bytes without splitting a multi-byte character. Returns the
// clamped string and whether truncation occurred.
function clampToUtf8Bytes(
  text: string,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  if (maxBytes <= 0) {
    return { text: "", truncated: text.length > 0 };
  }
  const encoded = TEXT_ENCODER.encode(text);
  if (encoded.length <= maxBytes) {
    return { text, truncated: false };
  }
  const slice = encoded.subarray(0, maxBytes);
  const clamped = new TextDecoder("utf-8", { fatal: false }).decode(slice).replace(/\uFFFD$/u, "");
  return { text: clamped, truncated: true };
}

// Cuts the projected text at the end of the last table row that fits, so a row is never clipped
// mid-cell. A text whose first row alone exceeds the cap (or one without row units) falls back to
// the byte clamp.
function clampOutput(
  result: InternalParserResult,
  maxBytes: number,
): { readonly text: string; readonly truncated: boolean } {
  const text = result.normalizedText ?? "";
  const clamped = clampToUtf8Bytes(text, maxBytes);
  if (!clamped.truncated) return clamped;
  let rowEnd = 0;
  for (const unit of result.units) {
    if (unit.kind === "csv-row" && unit.characterEnd <= clamped.text.length) {
      rowEnd = Math.max(rowEnd, unit.characterEnd);
    }
  }
  return rowEnd > 0 ? { text: text.slice(0, rowEnd), truncated: true } : clamped;
}

// A parser that stopped at its unit or object limit dropped content, whatever the output cap does.
function stoppedAtParserLimit(result: InternalParserResult): boolean {
  return (
    hasDiagnostic(result, "UNIT_LIMIT_REACHED") || hasDiagnostic(result, "OBJECT_LIMIT_REACHED")
  );
}

// ─── Outcome classification ──────────────────────────────────────────────────────

function hasDiagnostic(result: InternalParserResult, code: string): boolean {
  return result.diagnostics.some((diagnostic) => diagnostic.code === code);
}

function hasEncryptedDiagnostic(result: InternalParserResult): boolean {
  return hasDiagnostic(result, "ENCRYPTED_PDF") || hasDiagnostic(result, "ENCRYPTED_DOCUMENT");
}

function hasNoTextLayerUnit(result: InternalParserResult): boolean {
  return result.units.some(
    (unit) =>
      unit.kind === "unsupported-media" &&
      (unit.reason === "pdf-no-text-layer" || unit.reason === "docx-no-text"),
  );
}

function isPdfWithoutText(result: InternalParserResult): boolean {
  return (
    result.parser.parserId === "pdf" &&
    result.pages.length > 0 &&
    (result.normalizedText === undefined || result.normalizedText.length === 0)
  );
}

function classifyParsedOutcome(
  result: InternalParserResult,
): Exclude<BoundedDocumentExtractionOutcome, "extracted" | "unsupported-format"> | "ok" {
  if (hasDiagnostic(result, "PARSER_TIMEOUT") || hasDiagnostic(result, "PARSER_CANCELLED")) {
    return "timed-out";
  }
  if (hasEncryptedDiagnostic(result)) {
    return "encrypted";
  }
  if (hasDiagnostic(result, "MALFORMED_INPUT")) {
    return "malformed";
  }
  if (hasDiagnostic(result, "OVERSIZED_FILE")) {
    return "oversized";
  }
  if (hasNoTextLayerUnit(result) || isPdfWithoutText(result)) {
    return "no-text-layer";
  }
  // An empty-but-valid container (e.g. a workbook with no rows) produces no normalized text; it is
  // resolved to the `empty` outcome after the output clamp rather than here, so the empty path has
  // a single source of truth.
  return "ok";
}

// ─── Result builders ─────────────────────────────────────────────────────────────

function failure(
  outcome: BoundedDocumentExtractionOutcome,
  format: BoundedDocumentFormat | undefined,
  diagnostics: readonly ParserDiagnostic[] = [],
): BoundedDocumentExtractionResult {
  return { outcome, format, text: "", extractedBytes: 0, truncated: false, diagnostics };
}

// ─── Timeout wiring ──────────────────────────────────────────────────────────────

interface TimeoutHandle {
  readonly signal: AbortSignal;
  readonly expired: Promise<"timed-out">;
  dispose(): void;
}

function armTimeout(timeoutMs: number, callerSignal: AbortSignal | undefined): TimeoutHandle {
  const controller = new AbortController();
  const signal =
    callerSignal === undefined
      ? controller.signal
      : AbortSignal.any([callerSignal, controller.signal]);
  let resolveExpired: (value: "timed-out") => void = () => undefined;
  let rejectExpired: (error: CancelledError) => void = () => undefined;
  const expired = new Promise<"timed-out">((resolve, reject) => {
    resolveExpired = resolve;
    rejectExpired = reject;
  });
  const onTimeout = (): void => {
    controller.abort();
    resolveExpired("timed-out");
  };
  const onCallerAbort = (): void => {
    rejectExpired(new CancelledError("bounded document extraction cancelled"));
  };
  const timer = setTimeout(onTimeout, Math.max(0, timeoutMs));
  timer.unref();
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  if (callerSignal?.aborted === true) onCallerAbort();
  return {
    signal,
    expired,
    dispose: (): void => {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

function throwIfExtractionCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new CancelledError("bounded document extraction cancelled");
  }
}

// ─── Public entry ────────────────────────────────────────────────────────────────

function preflightFailure(
  input: BoundedDocumentExtractionInput,
  binding: FormatBinding,
  options: BoundedDocumentExtractionOptions,
): BoundedDocumentExtractionResult | undefined {
  if (input.bytes.byteLength > options.maxInputBytes) {
    return failure("oversized", binding.format);
  }
  return undefined;
}

// A synchronous adapter cannot be interrupted mid-parse, so the deadline it honours is the one it
// checks itself at unit-emission boundaries (`ParserOptions.timeoutMs` + `signal`); the outer race
// still bounds the awaited result. Async adapters keep the full pre-emptive race.
function parseWithAdapter(
  binding: FormatBinding,
  selection: ParserSelectionInput,
  options: ParserOptions,
): Promise<InternalParserResult> {
  if ("parseAsync" in binding.parser) {
    return binding.parser.parseAsync(selection, options);
  }
  return Promise.resolve(binding.parser.parse(selection, options));
}

// Runs the reused parser under a per-document deadline. The adapter contract conveys failure through
// diagnostics rather than throwing; the try/catch is a boundary safety net so a parser-internal
// defect degrades to a stable `malformed` outcome instead of crashing the grounded request.
async function runParser(
  binding: FormatBinding,
  input: BoundedDocumentExtractionInput,
  options: BoundedDocumentExtractionOptions,
): Promise<InternalParserResult | "malformed" | "timed-out"> {
  const timeout = armTimeout(options.timeoutMs, options.signal);
  const selection: ParserSelectionInput = {
    documentId: input.documentId ?? DEFAULT_DOCUMENT_ID,
    bytes: input.bytes,
    extension: input.extension.toLowerCase().replace(/^\./, ""),
    mediaType: (input.mediaType ?? "").toLowerCase(),
  };
  const parserOptions = buildParserOptions({
    maxBytes: options.maxInputBytes,
    maxUnitsPerDocument: options.maxUnits,
    timeoutMs: options.timeoutMs,
    signal: timeout.signal,
    now: options.now,
  });
  const parsing = Promise.resolve().then(() => {
    throwIfExtractionCancelled(options.signal);
    return parseWithAdapter(binding, selection, parserOptions);
  });
  try {
    return await Promise.race([parsing, timeout.expired]);
  } catch (error) {
    if (options.signal?.aborted === true) {
      throw error instanceof CancelledError
        ? error
        : new CancelledError("bounded document extraction cancelled");
    }
    if (timeout.signal.aborted) {
      return "timed-out";
    }
    return "malformed";
  } finally {
    timeout.dispose();
  }
}

export async function extractBoundedDocumentText(
  input: BoundedDocumentExtractionInput,
  options: BoundedDocumentExtractionOptions,
): Promise<BoundedDocumentExtractionResult> {
  throwIfExtractionCancelled(options.signal);
  const binding = resolveFormat(input.extension, input.mediaType ?? "");
  if (binding === undefined) {
    return failure("unsupported-format", undefined);
  }
  const preflight = preflightFailure(input, binding, options);
  if (preflight !== undefined) {
    return preflight;
  }
  const result = await runParser(binding, input, options);
  throwIfExtractionCancelled(options.signal);
  if (result === "timed-out") {
    return failure("timed-out", binding.format);
  }
  if (result === "malformed") {
    return failure("malformed", binding.format);
  }
  const classification = classifyParsedOutcome(result);
  if (classification !== "ok") {
    return failure(classification, binding.format, result.diagnostics);
  }
  const clamped = clampOutput(result, options.maxOutputBytes);
  if (clamped.text.length === 0) {
    return failure("empty", binding.format, result.diagnostics);
  }
  return {
    outcome: "extracted",
    format: binding.format,
    text: clamped.text,
    extractedBytes: utf8ByteLength(clamped.text),
    truncated: clamped.truncated || stoppedAtParserLimit(result),
    diagnostics: result.diagnostics,
  };
}
