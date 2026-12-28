// Issue #148 — client-side document text extraction into bounded conversation context.
//
// The Conversation Center attaches text documents but, before this module, never extracted
// their text — the model received an empty documentContext and replied "I'm unable to view the
// attached document." This extractor pre-extracts the text on the client and bounds it to the
// SAME UTF-8 byte budgets the server enforces (chat-handlers.ts / conversation-validation.ts),
// so the client preflight equals the server trust boundary.
//
// Security (AC #4 of #147): displayName and all surfaced strings are basename-only — an absolute
// filesystem path NEVER crosses this wire nor reaches the UI. No new runtime dependencies.

import { MAX_DOCUMENT_CONTEXT_ENTRIES } from "./attachment-limits";
import type { ConversationDocumentContextWire } from "@/lib/types";
import type { I18nTranslate } from "@/lib/i18n";
import type { MessageKey } from "@/lib/i18n-messages.en";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { ATTACHMENT_TEXT_PARSED_FORMATS } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { readAttachmentTextOf, type AttachmentTextFailure } from "../composer/attachmentText";

// Mirror the server constants EXACTLY. A divergence here would let the client ship context the
// server silently drops (or vice versa), so these are intentionally duplicated, not approximated.
export const MAX_DOCUMENT_CONTEXT_TEXT_BYTES = 65_536; // per entry, UTF-8 bytes
export const MAX_AGGREGATE_DOCUMENT_BYTES = 262_144; // across all entries, UTF-8 bytes
export { MAX_DOCUMENT_CONTEXT_ENTRIES };
export const DOCUMENT_TRUNCATION_MARKER = "\n…[truncated]";

// Only text-decodable formats are read client-side; running file.text() on a PDF would yield
// garbage. Every other document is read by Keiko's attachment reader on the local server (owner
// decision 2026-11-29: every format is accepted), so its text reaches the model too.
const TEXT_EXTRACTABLE_PREFIXES = ["text/"] as const;
const TEXT_EXTRACTABLE_EXACT = new Set([
  "application/json",
  "application/x-yaml",
  "application/yaml",
]);

export function isTextExtractableMime(mimeType: string): boolean {
  if (TEXT_EXTRACTABLE_PREFIXES.some((prefix) => mimeType.startsWith(prefix))) return true;
  return TEXT_EXTRACTABLE_EXACT.has(mimeType);
}

// The text formats Keiko's attachment reader parses (`ATTACHMENT_TEXT_PARSED_FORMATS`, the list the
// reader's own format table reads): what reaches the model is the text a person reads (no markup,
// rows kept whole), so the browser never reads them raw, whatever type the system names.
const PARSED_FORMATS = Object.values(ATTACHMENT_TEXT_PARSED_FORMATS);
const PARSED_TEXT_TYPES: ReadonlySet<string> = new Set(
  PARSED_FORMATS.flatMap((format) => format.mediaTypes),
);
const PARSED_TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  PARSED_FORMATS.flatMap((format) => format.extensions),
);

/** A media type without its parameters and case (`text/HTML; charset=utf-8` is `text/html`). */
function mediaEssence(mimeType: string): string {
  return (mimeType.toLowerCase().split(";")[0] ?? "").trim();
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** Whether the browser reads a file as plain text itself; a parsed format goes to Keiko's reader. */
export function readsAsPlainText(name: string, mimeType: string): boolean {
  const media = mediaEssence(mimeType);
  if (PARSED_TEXT_TYPES.has(media) || PARSED_TEXT_EXTENSIONS.has(extensionOf(name))) return false;
  return isTextExtractableMime(media);
}

/** A plain-text file's text, or `not-utf8` when its bytes are not UTF-8. */
export type PlainTextRead = { readonly text: string; readonly truncated: boolean } | "not-utf8";

/**
 * A plain-text file's text within `maxBytes` of its bytes, decoded as strict UTF-8: a byte that is
 * not UTF-8 refuses the file instead of turning into U+FFFD, a byte-order mark is no text, and a
 * code point the bound cuts in half is left out. `truncated` says the file has bytes beyond the
 * bound; it never comes from the decoded text's length.
 */
export async function readPlainText(file: Blob, maxBytes: number): Promise<PlainTextRead> {
  const bytes = new Uint8Array(await file.slice(0, maxBytes).arrayBuffer());
  const truncated = file.size > bytes.length;
  const text = strictUtf8(bytes, truncated);
  return text === undefined ? "not-utf8" : { text, truncated };
}

/**
 * The bytes' UTF-8 text without a leading byte-order mark, or `undefined` when they are not UTF-8.
 * `cut` allows the last code point to be incomplete: the bound cut it, the file did not. Decoded
 * with its mark kept, well-formed UTF-8 encodes back to exactly its own bytes; a malformed byte
 * decodes to U+FFFD, whose encoding differs, so the comparison refuses it without a decoder error.
 */
export function strictUtf8(bytes: Uint8Array, cut: boolean): string | undefined {
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes, { stream: cut });
  const encoded = new TextEncoder().encode(text);
  const openTail = bytes.length - encoded.length;
  if (openTail < 0 || openTail > (cut ? 3 : 0)) return undefined;
  if (encoded.some((byte, index) => byte !== bytes[index])) return undefined;
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

export interface PendingDocument {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly file: File;
}

export interface DocumentExtractionResult {
  readonly entries: readonly ConversationDocumentContextWire[];
  readonly failures: readonly string[];
}

const encoder = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

// Returns the longest prefix of `text` whose UTF-8 byte length is <= budget, never splitting a
// Unicode code point. Iterating code points (the string iterator yields whole code points, not
// UTF-16 units) guarantees we stop on a character boundary so the result re-encodes cleanly.
export function truncateToUtf8Budget(text: string, budget: number): string {
  if (budget <= 0) return "";
  if (utf8ByteLength(text) <= budget) return text;
  let used = 0;
  let result = "";
  for (const codePoint of text) {
    const next = used + utf8ByteLength(codePoint);
    if (next > budget) break;
    used = next;
    result += codePoint;
  }
  return result;
}

// file.name is already a basename in the browser, but webkitRelativePath or a synthesised File can
// carry separators. Strip everything up to the last "/" or "\" so no path fragment is surfaced.
function basename(name: string): string {
  const lastSlash = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  return lastSlash >= 0 ? name.slice(lastSlash + 1) : name;
}

// Every message builder runs BEFORE the actual send, so they speak in the future tense
// (audit C317 — the old copy claimed "the other attachments were still sent" even for a single
// attachment and before any send happened). displayName is always basename-only (AC #4 #147).
//
// 0.3.0 release audit — these notices are user-facing text and used to be hardcoded English, so a
// German user got English mid-conversation. This module is not a component and cannot call a hook,
// so it takes the translate function as a parameter (the `I18nTranslate` seam other non-hook
// modules use). The file name is interpolated as a value, never concatenated into a key.
function failureMessage(displayName: string, t: I18nTranslate): string {
  return t("attachment.notice.readFailed", { name: displayName });
}

const AGGREGATE_LIMIT_LABEL = `${String(MAX_AGGREGATE_DOCUMENT_BYTES / 1024)} KB`;

// Audit C075 — a document dropped because earlier files exhausted the aggregate byte budget used
// to vanish silently; the model then replied "I can't see the document" with zero user feedback.
function budgetSkipMessage(displayName: string, t: I18nTranslate): string {
  return t("attachment.notice.budgetExhausted", {
    name: displayName,
    limit: AGGREGATE_LIMIT_LABEL,
  });
}

// Audit C075 — same silence for documents beyond the 16-entry cap.
function countSkipMessage(displayName: string, t: I18nTranslate): string {
  return t("attachment.notice.countExceeded", {
    name: displayName,
    max: String(MAX_DOCUMENT_CONTEXT_ENTRIES),
  });
}

// 0.3.0 release audit — the old wording ("it will be sent without document text") read as if the
// file itself still travelled. It does not: the send wire carries a metadata descriptor only, so a
// document no text came from contributes nothing at all to the prompt. Say that, and say why.
//
// Every reason names its notice here, so a new reason does not compile until it has one. A file
// above the attachment limit is refused when it is staged, so "too-large" is about the unpacked size.
const UNREAD_DOCUMENT_NOTICES = {
  unsupported: "attachment.notice.nonTextDocument",
  "no-text": "attachment.notice.noTextLayer",
  protected: "attachment.notice.protectedDocument",
  "too-large": "attachment.notice.oversizedDocument",
  malformed: "attachment.notice.nonTextDocument",
  failed: "attachment.notice.nonTextDocument",
} as const satisfies Readonly<Record<AttachmentTextFailure, MessageKey>>;

function unreadDocumentMessage(
  displayName: string,
  reason: AttachmentTextFailure,
  t: I18nTranslate,
): string {
  return t(UNREAD_DOCUMENT_NOTICES[reason], { name: displayName });
}

/**
 * A staged composer attachment, reduced to what decides whether the model can see it.
 * Structural on purpose: this module must not depend on the session hook that consumes it.
 */
export interface StagedAttachmentDescriptor {
  readonly kind: "image" | "document";
  readonly name: string;
}

// 0.3.0 release audit — the conversation send wire is METADATA-ONLY for attachments
// (`ConversationAttachmentDescriptorWire` = id/kind/name/mimeType/sizeBytes) and the server's
// gateway message type is `{ role, content: string }`. The only attachment content that can reach
// a model on this path is text this module extracts from a text-decodable DOCUMENT. An image
// therefore contributes nothing whatsoever — it was accepted, thumbnailed, modality-validated
// against the selected model, and then dropped without a word. Silence is the defect: the send
// must state, by name and before the turn leaves, which staged attachments the model will not
// receive. Documents are deliberately NOT reported here — extractDocumentContext sees every one
// of them and already discloses its own skips, so adding them would double-report.
function undeliverableImageNotice(displayName: string, t: I18nTranslate): string {
  return t("attachment.notice.imageUndeliverable", { name: displayName });
}

export function undeliverableAttachmentNotices(
  attachments: readonly StagedAttachmentDescriptor[],
  t: I18nTranslate,
): readonly string[] {
  return attachments
    .filter((attachment) => attachment.kind === "image")
    .map((attachment) => undeliverableImageNotice(basename(attachment.name), t));
}

interface ExtractionState {
  readonly entries: ConversationDocumentContextWire[];
  remainingAggregate: number;
}

function buildEntry(
  doc: PendingDocument,
  read: DocumentText,
  perEntryBudget: number,
): {
  readonly entry: ConversationDocumentContextWire;
  readonly consumed: number;
} {
  const { text } = read;
  // The reader's own cut counts too: its text fits the budget but is not the whole document.
  const truncated = utf8ByteLength(text) > perEntryBudget || read.truncated;
  const boundedText = truncated ? truncateToUtf8Budget(text, perEntryBudget) : text;
  const extractedBytes = utf8ByteLength(boundedText);
  const markerBytes = truncated ? utf8ByteLength(DOCUMENT_TRUNCATION_MARKER) : 0;
  const entry: ConversationDocumentContextWire = {
    id: doc.id,
    displayName: basename(doc.name),
    mimeType: doc.mimeType,
    sizeBytes: doc.sizeBytes,
    extractedBytes,
    truncated,
    truncationMarker: truncated ? DOCUMENT_TRUNCATION_MARKER : undefined,
    text: boundedText,
  };
  return { entry, consumed: extractedBytes + markerBytes };
}

interface DocumentText {
  readonly text: string;
  /** The reader already cut the text; a browser-read prefix leaves this to the budget check. */
  readonly truncated: boolean;
}

/** A text file's budgeted prefix from the browser, any other document's text from the server. */
async function documentText(
  doc: PendingDocument,
  t: I18nTranslate,
  signal: AbortSignal | undefined,
): Promise<DocumentText | string> {
  if (!readsAsPlainText(doc.name, doc.mimeType)) {
    const read = await readAttachmentTextOf(doc.file, doc.mimeType, signal);
    return read.ok ? read : unreadDocumentMessage(basename(doc.name), read.reason, t);
  }
  try {
    // GEN-PERF-CHAT-013 — read only the budgeted prefix instead of the whole file. The per-entry
    // budget never exceeds MAX_DOCUMENT_CONTEXT_TEXT_BYTES, so slicing that many bytes plus a small
    // overshoot (the truncation marker's worst-case byte cost, +4 for a straddling code point) is
    // enough for buildEntry to (a) reproduce a byte-identical entry for below-budget files and
    // (b) still detect truncation for files that exceed the budget. This bounds per-send work to
    // ~64 KiB per document regardless of the underlying file size.
    const prefixBudget =
      MAX_DOCUMENT_CONTEXT_TEXT_BYTES + utf8ByteLength(DOCUMENT_TRUNCATION_MARKER) + 4;
    const read = await readPlainText(doc.file, prefixBudget);
    return read === "not-utf8" ? unreadDocumentMessage(basename(doc.name), "unsupported", t) : read;
  } catch (error) {
    // Never throw — surface a fixed, path-safe failure so the send proceeds without this doc. The
    // diagnostic is body-free: the error's class, never the file's name or content.
    reportClientDiagnostic("Document text could not be read in the browser.", {
      kind: "other",
      errorEvidence: clientErrorEvidence(error),
    });
    return failureMessage(basename(doc.name), t);
  }
}

async function readDocumentInto(
  state: ExtractionState,
  doc: PendingDocument,
  t: I18nTranslate,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  // Audit C075 — every complete drop must surface a message; only genuinely empty files stay
  // silent (nothing was lost). The returned failure flows into the same setError pipeline as
  // read failures (useChatSession.buildDocumentContext).
  if (state.remainingAggregate <= 0) return budgetSkipMessage(basename(doc.name), t);
  const read = await documentText(doc, t, signal);
  if (typeof read === "string") return read;
  // The per-entry budget is the smaller of the fixed cap and what the aggregate has left, minus
  // the marker cost so a truncated entry's text + marker still fits the remaining aggregate.
  const aggregateRoom = state.remainingAggregate - utf8ByteLength(DOCUMENT_TRUNCATION_MARKER);
  const perEntryBudget = Math.min(MAX_DOCUMENT_CONTEXT_TEXT_BYTES, Math.max(aggregateRoom, 0));
  if (perEntryBudget <= 0) return budgetSkipMessage(basename(doc.name), t);
  const { entry, consumed } = buildEntry(doc, read, perEntryBudget);
  if (entry.text.length === 0) {
    return read.text.length === 0 ? undefined : budgetSkipMessage(basename(doc.name), t);
  }
  state.entries.push(entry);
  state.remainingAggregate -= consumed;
  return undefined;
}

/**
 * One document after the other, so earlier documents win the aggregate budget. A send the person
 * cancelled starts no later document.
 */
async function readEachInto(
  state: ExtractionState,
  documents: readonly PendingDocument[],
  index: number,
  failures: string[],
  t: I18nTranslate,
  signal: AbortSignal | undefined,
): Promise<void> {
  const doc = documents[index];
  if (doc === undefined || signal?.aborted === true) return;
  const failure = await readDocumentInto(state, doc, t, signal);
  if (failure !== undefined) failures.push(failure);
  await readEachInto(state, documents, index + 1, failures, t, signal);
}

// Extracts text from the documents in array order, enforcing per-entry and
// aggregate UTF-8 byte budgets and a 16-entry cap. Deterministic: earlier documents win the
// aggregate budget; later ones are truncated or dropped. Never throws.
export async function extractDocumentContext(
  documents: readonly PendingDocument[],
  t: I18nTranslate,
  signal?: AbortSignal,
): Promise<DocumentExtractionResult> {
  const failures: string[] = [];
  const included = documents.slice(0, MAX_DOCUMENT_CONTEXT_ENTRIES);
  const state: ExtractionState = { entries: [], remainingAggregate: MAX_AGGREGATE_DOCUMENT_BYTES };
  await readEachInto(state, included, 0, failures, t, signal);
  // Audit C075 — documents beyond the 16-entry cap were sliced away without any hint.
  for (const doc of documents.slice(MAX_DOCUMENT_CONTEXT_ENTRIES)) {
    failures.push(countSkipMessage(basename(doc.name), t));
  }
  return { entries: state.entries, failures };
}
