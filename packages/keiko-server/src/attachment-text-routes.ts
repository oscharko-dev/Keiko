import { isUtf8 } from "node:buffer";
import type { IncomingMessage } from "node:http";
import { extname } from "node:path";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  ATTACHMENT_TEXT_MAX_BYTES,
  MAX_ATTACHMENT_BYTES,
  type AttachmentTextResponseWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  extractBoundedDocumentText,
  type BoundedDocumentExtractionResult,
} from "@oscharko-dev/keiko-local-knowledge";
import { CancelledError } from "@oscharko-dev/keiko-security";
import { readBoundedRequestBody, RequestBodyTooLargeError } from "./bounded-request-body.js";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { currentContentRedactor } from "./content-redactor.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { errorBody, type RouteContext, type RouteResult } from "./routes.js";

/**
 * The text of a file a person attaches in Chat or the Coding Workbench (owner decision 2026-11-29:
 * every format is accepted, a model is never told it can read what it cannot). A file whose text the
 * browser cannot read itself (PDF, Word, Excel, PowerPoint, HTML, or a text file the browser names
 * no type for) is sent here once, and the answer is its text, cut to the attachment text bound and
 * marked when cut. The Local Knowledge parsers do the reading (`extractBoundedDocumentText`); a file
 * none of them reads is taken as plain text when it is valid UTF-8 without NUL bytes, and refused
 * otherwise with a closed outcome the composer names. Nothing is stored: bytes in, text out. The
 * text keeps only the deployment's content projection (the credential floor by default), like every
 * other text a person reads and the model receives.
 */

const MAX_BODY_BYTES = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 4_096;
const NAME_MAX_CHARS = 255;
const PARSE_TIMEOUT_MS = 15_000;
const PARSE_MAX_UNITS = 20_000;
/**
 * A parser keeps twice the attachment text bound, so a secret its own cut crosses lies wholly past
 * the bound the redacted text is then cut to; only a secret longer than that bound could reach back.
 */
const PARSE_MAX_OUTPUT_BYTES = 2 * ATTACHMENT_TEXT_MAX_BYTES;
const MIME_MAX_CHARS = 255;

type Outcome = AttachmentTextResponseWire["outcome"];
type Format = NonNullable<AttachmentTextResponseWire["format"]>;

const ATTACHMENT_TEXT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "desktop.attachment.text",
  category: "process",
  owner: "keiko-server",
  emitter: "attachment-text-routes.recordAttachmentText",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "extracted",
        "oversized",
        "unsupported-format",
        "no-text-layer",
        "malformed",
        "encrypted",
        "empty",
        "timed-out",
        "invalid-request",
        "cancelled",
      ],
    },
    format: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["docx", "xlsx", "pptx", "pdf", "html", "csv", "text"],
    },
    inputBytes: { type: "integer", dataClass: "count", required: false },
    extractedBytes: { type: "integer", dataClass: "count", required: false },
    truncated: { type: "boolean", dataClass: "closed-enum", required: false },
    durationMs: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["attachment-text-extraction"],
  proofIds: ["desktop.attachment.text.emitted-line"],
  releaseImpact: "minor",
});

interface AttachmentTextLog {
  readonly outcome: Outcome | "invalid-request" | "cancelled";
  readonly format?: Format | undefined;
  readonly inputBytes?: number | undefined;
  readonly extractedBytes?: number | undefined;
  readonly truncated?: boolean | undefined;
  readonly durationMs?: number | undefined;
}

function recordAttachmentText(
  log: ServerLogSink | undefined,
  correlationId: string,
  line: AttachmentTextLog,
): void {
  const { format, inputBytes, extractedBytes, truncated, durationMs } = line;
  log?.write(
    activityLogEvent(
      ATTACHMENT_TEXT_OPERATION,
      // A person who stopped the send cancelled the read; that is no refusal.
      {
        correlationId,
        level: line.outcome === "extracted" || line.outcome === "cancelled" ? "info" : "warn",
      },
      {
        outcome: line.outcome,
        ...(format === undefined ? {} : { format }),
        ...(inputBytes === undefined ? {} : { inputBytes }),
        ...(extractedBytes === undefined ? {} : { extractedBytes }),
        ...(truncated === undefined ? {} : { truncated }),
        ...(durationMs === undefined ? {} : { durationMs }),
      },
    ),
  );
}

interface AttachmentTextRequest {
  readonly extension: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The request, `"oversized"` for a body above any attachment's encoding, `undefined` if invalid. */
async function readRequest(
  req: IncomingMessage,
): Promise<AttachmentTextRequest | "oversized" | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readBoundedRequestBody(req, MAX_BODY_BYTES));
  } catch (error) {
    // A body too large for any attachment is a file too large, named so, never a malformed request.
    if (error instanceof RequestBodyTooLargeError) return "oversized";
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  if (!isRecord(parsed)) return undefined;
  const { name, mimeType, contentBase64 } = parsed;
  if (
    typeof name !== "string" ||
    name.length > NAME_MAX_CHARS ||
    typeof mimeType !== "string" ||
    mimeType.length > MIME_MAX_CHARS ||
    typeof contentBase64 !== "string"
  ) {
    return undefined;
  }
  const bytes = Buffer.from(contentBase64, "base64");
  return {
    extension: extname(name).slice(1).toLowerCase(),
    mimeType: mimeType.toLowerCase(),
    bytes,
  };
}

/** Plain text: valid UTF-8 with no NUL byte, the rule a workspace text file follows too. */
function plainText(bytes: Buffer): string | undefined {
  if (!isUtf8(bytes) || bytes.includes(0)) return undefined;
  return bytes.toString("utf8");
}

function clampedText(text: string): { readonly text: string; readonly truncated: boolean } {
  const encoded = Buffer.from(text, "utf8");
  if (encoded.length <= ATTACHMENT_TEXT_MAX_BYTES) return { text, truncated: false };
  const cut = new TextDecoder("utf-8").decode(encoded.subarray(0, ATTACHMENT_TEXT_MAX_BYTES));
  return { text: cut.replace(/\uFFFD$/u, ""), truncated: true };
}

async function parsed(
  request: AttachmentTextRequest,
  signal: AbortSignal | undefined,
): Promise<BoundedDocumentExtractionResult> {
  return await extractBoundedDocumentText(
    { bytes: request.bytes, extension: request.extension, mediaType: request.mimeType },
    {
      maxInputBytes: MAX_ATTACHMENT_BYTES,
      maxOutputBytes: PARSE_MAX_OUTPUT_BYTES,
      maxUnits: PARSE_MAX_UNITS,
      timeoutMs: PARSE_TIMEOUT_MS,
      now: () => Date.now(),
      ...(signal === undefined ? {} : { signal }),
    },
  );
}

/** The parsers first; a file none of them reads is taken as text only when it is text. */
async function extracted(
  request: AttachmentTextRequest,
  signal: AbortSignal | undefined,
): Promise<AttachmentTextResponseWire> {
  const result = await parsed(request, signal);
  if (result.outcome === "extracted")
    return {
      outcome: "extracted",
      format: result.format ?? "text",
      text: result.text,
      truncated: result.truncated,
    };
  if (result.outcome !== "unsupported-format") return { outcome: result.outcome };
  const text = plainText(request.bytes);
  if (text === undefined) return { outcome: "unsupported-format" };
  if (text.trim().length === 0) return { outcome: "empty" };
  return { outcome: "extracted", format: "text", text, truncated: false };
}

/** Aborts once the person's browser left before the answer was written (a Stop, a closed chat). */
function clientGone(ctx: RouteContext): AbortSignal {
  const controller = new AbortController();
  ctx.res.once("close", () => {
    if (!ctx.res.writableEnded) controller.abort();
  });
  return controller.signal;
}

/** The answer, or `undefined` once the browser left: the parse stops and one line says so. */
async function answerFor(
  request: AttachmentTextRequest,
  signal: AbortSignal,
  deps: UiHandlerDeps,
  correlationId: string,
): Promise<AttachmentTextResponseWire | undefined> {
  try {
    return await extracted(request, signal);
  } catch (error) {
    if (!(error instanceof CancelledError)) throw error;
    recordAttachmentText(deps.activityLog, correlationId, {
      outcome: "cancelled",
      inputBytes: request.bytes.length,
    });
    return undefined;
  }
}

function oversized(
  deps: UiHandlerDeps,
  correlationId: string,
  inputBytes: number | undefined,
): RouteResult {
  recordAttachmentText(deps.activityLog, correlationId, { outcome: "oversized", inputBytes });
  return { status: 200, body: { outcome: "oversized" } satisfies AttachmentTextResponseWire };
}

function invalid(deps: UiHandlerDeps, correlationId: string): RouteResult {
  recordAttachmentText(deps.activityLog, correlationId, { outcome: "invalid-request" });
  return {
    status: 400,
    body: errorBody("INVALID_REQUEST", "The attached file could not be read.", correlationId),
  };
}

export async function handleAttachmentText(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return {
      status: 404,
      body: errorBody("NOT_FOUND", "Attachment text is unavailable.", ctx.correlationId),
    };
  const gone = clientGone(ctx);
  const request = await readRequest(ctx.req);
  if (request === "oversized") return oversized(deps, correlationId, undefined);
  if (request === undefined || request.bytes.length === 0) return invalid(deps, correlationId);
  if (request.bytes.length > MAX_ATTACHMENT_BYTES)
    return oversized(deps, correlationId, request.bytes.length);
  const started = Date.now();
  const answer = await answerFor(request, gone, deps, correlationId);
  if (answer === undefined)
    return {
      status: 499,
      body: errorBody("REQUEST_CANCELLED", "The attachment read was cancelled.", correlationId),
    };
  const body = projected(answer, deps);
  recordAttachmentText(deps.activityLog, correlationId, {
    outcome: body.outcome,
    format: body.format,
    inputBytes: request.bytes.length,
    extractedBytes: body.text === undefined ? undefined : Buffer.byteLength(body.text, "utf8"),
    truncated: body.truncated,
    durationMs: Math.max(0, Date.now() - started),
  });
  return { status: 200, body };
}

/**
 * The text keeps only the deployment's content projection, never the raw credential floor. It is
 * redacted before it is cut to the attachment text bound: a configured secret matches only whole,
 * so a secret the cut crossed would otherwise come back as an unredacted prefix.
 */
function projected(
  answer: AttachmentTextResponseWire,
  deps: UiHandlerDeps,
): AttachmentTextResponseWire {
  if (answer.text === undefined) return answer;
  const redacted = currentContentRedactor(deps)(answer.text);
  const clamped = clampedText(typeof redacted === "string" ? redacted : "");
  return {
    ...answer,
    text: clamped.text,
    truncated: answer.truncated === true || clamped.truncated,
  };
}
