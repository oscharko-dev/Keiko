// OCR pipeline parser (Epic #189, Issue #202). A `ParserAdapter` factory that wraps an
// `OcrAdapter`. The sync `parse` method always fires the unsupported-media diagnostic (the
// `ParserAdapter.parse` contract is synchronous and cannot await the OCR result). The async
// `parseAsync` method is the real entry point for callers that can await: when OCR succeeds
// it emits one `ParsedUnit { kind: "page" }` per recognised page; when OCR refuses, it reports the
// refusal with an unsupported-media unit, and discovery/extract.ts decides what becomes of the file.
//
// No multi-page splitter ships yet. Callers that already split documents into page images pass
// `input.pageNumber`; otherwise the single-image fallback remains page 1.

import type { ParsedUnit, ParserResult } from "@oscharko-dev/keiko-contracts";

import { isCodeExtension } from "../code-parser.js";
import {
  diagnostic,
  emptyResult,
  hasImageSignature,
  hasPdfSignature,
  isKnownTextExtension,
  oversizeDiagnostic,
  shouldStop,
} from "../_internal.js";
import type {
  InternalParserResult,
  ParserAdapter,
  ParserDiagnostic,
  ParserCapability,
  ParserOptions,
  ParserSelectionInput,
} from "../types.js";
import type { OcrAdapter, OcrPageResult } from "./types.js";

const PARSER_ID = "ocr-pipeline";
// Version 3 tells a refused recognition apart from a file without text. Version 2 recorded it as
// "no text", which removed the text read before and never read the file again.
const PARSER_VERSION = "3";

const OCR_EXTENSIONS: ReadonlySet<string> = new Set([
  "pdf",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "bmp",
  "tif",
  "tiff",
  "webp",
]);

const OCR_MEDIA_PREFIXES: readonly string[] = ["image/", "application/pdf"];

// A document the caller already classified as text (a known text, markup or source extension, or a
// `text/*` media type) is never re-classified by its bytes: two ASCII letters at the start of a
// Markdown file ("BMW …") are not an image. Bytes decide only when the caller gave no usable
// classification, and then only by a complete image or PDF signature.
function isClassifiedAsText(input: ParserSelectionInput): boolean {
  return (
    input.mediaType.toLowerCase().startsWith("text/") ||
    isKnownTextExtension(input.extension) ||
    isCodeExtension(input.extension)
  );
}

function hasOcrSignature(bytes: Uint8Array): boolean {
  return hasPdfSignature(bytes) || hasImageSignature(bytes);
}

/** A scan or picture by its name, for callers that hold no bytes. */
export function hasRecognisableExtension(extension: string): boolean {
  return OCR_EXTENSIONS.has(extension.toLowerCase());
}

export function isOcrCandidate(input: ParserSelectionInput): boolean {
  if (OCR_EXTENSIONS.has(input.extension.toLowerCase())) return true;
  for (const prefix of OCR_MEDIA_PREFIXES) {
    if (input.mediaType.toLowerCase().startsWith(prefix)) return true;
  }
  return !isClassifiedAsText(input) && hasOcrSignature(input.bytes);
}

function unsupportedReason(input: ParserSelectionInput): string {
  if (
    input.extension.toLowerCase() === "pdf" ||
    input.mediaType.toLowerCase() === "application/pdf"
  )
    return "pdf-not-implemented";
  return "image-not-supported";
}

// Reads signal.aborted via function call to defeat TypeScript cross-await control-flow
// narrowing that incorrectly marks the boolean as `false` after a prior check.
function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

function cancelled(
  cap: ParserCapability,
  input: ParserSelectionInput,
  options: ParserOptions,
): ParserResult {
  return emptyResult(cap, input.documentId, options, [
    diagnostic("PARSER_CANCELLED", "caller aborted parser", input.documentId, "info"),
  ]);
}

function pageNumberForInput(input: ParserSelectionInput): number {
  return input.pageNumber !== undefined &&
    Number.isInteger(input.pageNumber) &&
    input.pageNumber > 0
    ? input.pageNumber
    : 1;
}

function ocrAdapterInput(
  input: ParserSelectionInput,
  options: ParserOptions,
): Parameters<OcrAdapter["ocrPage"]>[0] {
  const base = { bytes: input.bytes, pageNumber: pageNumberForInput(input) };
  return options.signal === undefined ? base : { ...base, signal: options.signal };
}

const RECOGNITION_REFUSALS = [
  "timeout",
  "engine-error",
  "ocr-not-configured",
  "unsupported-input",
] as const;

export type RecognitionRefusal = (typeof RECOGNITION_REFUSALS)[number];

const REFUSAL_CODES = {
  timeout: "OCR_TIMEOUT",
  "engine-error": "OCR_ENGINE_FAILED",
  "ocr-not-configured": "OCR_CAPABILITY_UNAVAILABLE",
  "unsupported-input": "OCR_INPUT_REFUSED",
} as const satisfies Record<RecognitionRefusal, string>;

/** Use the most consequential refusal when a document's pages have different outcomes. */
export function recognitionRefusal(
  diagnostics: readonly ParserDiagnostic[],
): RecognitionRefusal | undefined {
  return RECOGNITION_REFUSALS.find((reason) =>
    diagnostics.some((entry) => entry.code === REFUSAL_CODES[reason]),
  );
}

// The parser reports the page attempt. Discovery compares the reading with the stored text.
export function refusalDiagnostic(
  reason: RecognitionRefusal,
  documentId: ParserSelectionInput["documentId"],
  pageNumber?: number,
): ParserDiagnostic {
  return {
    code: REFUSAL_CODES[reason],
    message: `text recognition failed (${reason})`,
    documentId,
    severity: reason === "engine-error" || reason === "timeout" ? "error" : "info",
    ...(pageNumber === undefined ? {} : { pageNumber }),
  };
}

function resultFromOcrOutcome(
  ocrResult: OcrPageResult,
  cap: ParserCapability,
  input: ParserSelectionInput,
  options: ParserOptions,
): InternalParserResult {
  if (!ocrResult.ok) {
    const reason =
      ocrResult.reason === "ocr-not-configured"
        ? unsupportedReason(input)
        : `ocr-failed:${ocrResult.reason}`;
    return emptyResult(
      cap,
      input.documentId,
      options,
      [refusalDiagnostic(ocrResult.reason, input.documentId, pageNumberForInput(input))],
      [{ kind: "unsupported-media", documentId: input.documentId, reason }],
    );
  }
  const text = ocrResult.text.trim();
  if (text.length === 0) {
    return emptyResult(
      cap,
      input.documentId,
      options,
      [
        diagnostic(
          "UNSUPPORTED_FORMAT",
          `ocr produced no extractable text for page ${String(pageNumberForInput(input))}`,
          input.documentId,
          "info",
        ),
      ],
      [{ kind: "unsupported-media", documentId: input.documentId, reason: "ocr-empty-text" }],
    );
  }
  const pageUnit: ParsedUnit = {
    kind: "page",
    documentId: input.documentId,
    pageNumber: pageNumberForInput(input),
    characterStart: 0,
    characterEnd: text.length,
  };
  return {
    ...emptyResult(cap, input.documentId, options, [], [pageUnit]),
    normalizedText: text,
  };
}

function buildSyncParse(cap: ParserCapability) {
  return (input: ParserSelectionInput, options: ParserOptions): ParserResult => {
    if (input.bytes.byteLength > options.maxBytes) {
      return emptyResult(cap, input.documentId, options, [
        oversizeDiagnostic(input.documentId, input.bytes.byteLength, options.maxBytes),
      ]);
    }
    if (isAborted(options.signal)) return cancelled(cap, input, options);
    const reason = unsupportedReason(input);
    return emptyResult(
      cap,
      input.documentId,
      options,
      [
        diagnostic(
          "UNSUPPORTED_FORMAT",
          `ocr adapter present but sync parse called; use parseAsync (${reason})`,
          input.documentId,
          "info",
        ),
      ],
      [{ kind: "unsupported-media", documentId: input.documentId, reason }],
    );
  };
}

function stopOcrRead(
  cap: ParserCapability,
  input: ParserSelectionInput,
  options: ParserOptions,
  startedAt: number,
): ParserResult | undefined {
  const stop = shouldStop(startedAt, options, 0);
  if (!stop.stop || stop.code === undefined || stop.message === undefined) return undefined;
  if (stop.code === "PARSER_TIMEOUT") {
    return resultFromOcrOutcome({ ok: false, reason: "timeout" }, cap, input, options);
  }
  return emptyResult(cap, input.documentId, options, [
    diagnostic(stop.code, stop.message, input.documentId, "info"),
  ]);
}

function buildAsyncParse(cap: ParserCapability, adapter: OcrAdapter) {
  return async (input: ParserSelectionInput, options: ParserOptions): Promise<ParserResult> => {
    if (input.bytes.byteLength > options.maxBytes) {
      return emptyResult(cap, input.documentId, options, [
        oversizeDiagnostic(input.documentId, input.bytes.byteLength, options.maxBytes),
      ]);
    }
    if (isAborted(options.signal)) return cancelled(cap, input, options);
    const startedAt = options.now();
    const preCheck = stopOcrRead(cap, input, options, startedAt);
    if (preCheck !== undefined) return preCheck;
    const ocrResult = await adapter.ocrPage(ocrAdapterInput(input, options));
    if (isAborted(options.signal)) return cancelled(cap, input, options);
    return (
      stopOcrRead(cap, input, options, startedAt) ??
      resultFromOcrOutcome(ocrResult, cap, input, options)
    );
  };
}

// ─── OcrPipelineAdapter interface ────────────────────────────────────────────
// Extends ParserAdapter with an async entrypoint. The sync `parse` is required by the
// registry contract; `parseAsync` is the real OCR path.
export interface OcrPipelineAdapter extends ParserAdapter {
  readonly parseAsync: (
    input: ParserSelectionInput,
    options: ParserOptions,
  ) => Promise<ParserResult>;
}

// ─── Factory ─────────────────────────────────────────────────────────────────

export function createOcrPipelineParser(adapter: OcrAdapter): OcrPipelineAdapter {
  const capability = Object.freeze({
    parserId: PARSER_ID,
    parserVersion: PARSER_VERSION,
    matches: isOcrCandidate,
  });
  return Object.freeze({
    capability,
    parse: buildSyncParse(capability),
    parseAsync: buildAsyncParse(capability, adapter),
  });
}
