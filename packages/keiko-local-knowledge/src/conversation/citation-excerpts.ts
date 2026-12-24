import type { CitationReference, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { redactContent } from "@oscharko-dev/keiko-security";

import { readDocumentTextRange, readDocumentTextSpan } from "../discovery/persist.js";
import type { KnowledgeStore } from "../store.js";
import { heldPart } from "./held-part.js";

const DEFAULT_MAX_EXCERPT_CHARS = 900;
// What is read around a passage on each side: longer than a private key block, the longest
// credential a rule recognises.
const REDACTION_CONTEXT_CHARS = 8_192;

interface DocumentTextRow {
  readonly normalized_text?: string;
}

function readDocumentText(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
): string | undefined {
  const row = store._internal.db
    .prepare(
      "SELECT normalized_text FROM document_texts WHERE capsule_id = :capsule_id AND document_id = :document_id",
    )
    .get({
      capsule_id: capsuleId,
      document_id: citation.documentId,
    }) as DocumentTextRow | undefined;
  const stored = row?.normalized_text;
  return typeof stored === "string" ? store._internal.contentCipher.openText(stored) : undefined;
}

function capExcerpt(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars).trimEnd()}…`;
}

function sliceExcerpt(
  text: string,
  start: number | undefined,
  end: number | undefined,
  maxChars: number,
): string {
  if (text.length === 0) return "";
  const safeStart = Math.max(0, Math.min(text.length, start ?? 0));
  const safeEnd = Math.max(safeStart, Math.min(text.length, end ?? safeStart + maxChars));
  return capExcerpt(text.slice(safeStart, safeEnd), maxChars);
}

// Reads a citation's excerpt as a bounded span. When the chunk carries character offsets the span is
// read through `readDocumentTextSpan` (SUBSTR over `document_texts` for small files OR over the
// bounded `document_text_windows` rows for progressively-extracted large files), so a large
// document's citation excerpt renders without materializing the whole document text. Chunks without
// offsets fall back to the full small-file text projection.
export function readCitationExcerpt(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
  maxChars = DEFAULT_MAX_EXCERPT_CHARS,
): string {
  const { characterStart, characterEnd } = citation;
  if (characterStart !== undefined && characterEnd !== undefined) {
    const span = readDocumentTextSpan(
      store._internal.db,
      store._internal.contentCipher,
      capsuleId,
      citation.documentId,
      characterStart,
      characterEnd,
    );
    return span === undefined ? "" : capExcerpt(span, maxChars);
  }
  const text = readDocumentText(store, capsuleId, citation);
  if (text === undefined) return "";
  return sliceExcerpt(text, characterStart, characterEnd, maxChars);
}

/** How a provider's copy of a passage is masked, with the deployment's own secrets beside it. */
export type ExcerptRedactor = ((text: string) => string) & {
  readonly secrets?: readonly string[];
};

// Without unsafe format characters (GRD-001) and with every credential of the floor masked.
function withoutCredentials(text: string, secrets: readonly string[]): string {
  return redactContent(stripUnsafeFormatChars(text), "preserve", secrets);
}

// The passage and the text around it, as stored.
function readPassageInView(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
): { readonly passage: string; readonly view: string } | undefined {
  const { characterStart: start, characterEnd: end } = citation;
  if (start === undefined || end === undefined) {
    const view = readDocumentText(store, capsuleId, citation);
    return view === undefined ? undefined : { passage: view.slice(start ?? 0, end), view };
  }
  const range = readDocumentTextRange(
    store._internal.db,
    store._internal.contentCipher,
    capsuleId,
    citation.documentId,
    Math.max(0, start - REDACTION_CONTEXT_CHARS),
    end + REDACTION_CONTEXT_CHARS,
  );
  if (range === undefined) return undefined;
  return { passage: range.text.slice(start - range.from, end - range.from), view: range.text };
}

// The cut that made a passage may have split a credential into halves no rule recognises. Such a
// passage is limited to what stays whole when the text around it is masked; any other is left as it
// is written, for the deployment's redactor to read.
function readWholePassage(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
  secrets: readonly string[],
): string | undefined {
  const read = readPassageInView(store, capsuleId, citation);
  if (read === undefined) return undefined;
  const alone = withoutCredentials(read.passage, secrets);
  const held = heldPart(alone, withoutCredentials(read.view, secrets));
  return held === alone ? stripUnsafeFormatChars(read.passage) : held;
}

/**
 * A citation's excerpt for a provider: a credential split by the passage's edges is kept out, then
 * the deployment's redactor reads the passage, and only then is it cut to `maxChars`.
 */
export function readRedactedCitationExcerpt(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
  redact: ExcerptRedactor,
  maxChars = DEFAULT_MAX_EXCERPT_CHARS,
): string {
  const passage = readWholePassage(store, capsuleId, citation, redact.secrets ?? []);
  return passage === undefined ? "" : capExcerpt(redact(passage), maxChars);
}
