import type { CitationReference, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { KNOWLEDGE_PASSAGE_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { stripUnsafeFormatChars } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { redactContent } from "@oscharko-dev/keiko-security";

import { readDocumentTextRange, readDocumentTextSpan } from "../discovery/persist.js";
import { hasPendingWithdrawal } from "../indexing/running-index-record.js";
import type { KnowledgeStore } from "../store.js";
import { heldPart } from "./held-part.js";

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

export interface CappedExcerpt {
  readonly text: string;
  readonly shortened: boolean;
}

/** A budget cut records its provenance and keeps the display mark inside the character bound. */
export function capExcerpt(raw: string, maxChars: number): CappedExcerpt {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return { text: trimmed, shortened: false };
  if (maxChars < 1) return { text: "", shortened: true };
  const bound = maxChars - 1;
  const last = trimmed.codePointAt(bound - 1) ?? 0;
  const end = last > 0xffff ? bound - 1 : bound;
  return { text: `${trimmed.slice(0, end).trimEnd()}…`, shortened: true };
}

const MISSING_EXCERPT: CappedExcerpt = { text: "", shortened: false };

function sliceExcerpt(text: string, start: number | undefined, end: number | undefined): string {
  const safeStart = Math.max(0, Math.min(text.length, start ?? 0));
  const safeEnd = Math.max(safeStart, Math.min(text.length, end ?? text.length));
  return text.slice(safeStart, safeEnd);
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
  maxChars = KNOWLEDGE_PASSAGE_MAX_CHARS,
): string {
  if (citation.characterEnd === undefined) {
    if (hasPendingWithdrawal(store._internal.db, capsuleId, true)) return "";
    // The string-only legacy preview displays the first characters of an open-ended span.
    const text = readDocumentText(store, capsuleId, citation);
    return text === undefined
      ? ""
      : sliceExcerpt(text, citation.characterStart, undefined)
          .slice(0, Math.max(0, maxChars))
          .trim();
  }
  return readCappedCitationExcerpt(store, capsuleId, citation, maxChars).text;
}

export function readCappedCitationExcerpt(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
  maxChars = KNOWLEDGE_PASSAGE_MAX_CHARS,
): CappedExcerpt {
  if (hasPendingWithdrawal(store._internal.db, capsuleId, true)) return MISSING_EXCERPT;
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
    return span === undefined ? MISSING_EXCERPT : capExcerpt(span, maxChars);
  }
  const text = readDocumentText(store, capsuleId, citation);
  if (text === undefined) return MISSING_EXCERPT;
  return capExcerpt(sliceExcerpt(text, characterStart, characterEnd), maxChars);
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
): { readonly passage: string; readonly view: string; readonly offset: number } | undefined {
  const { characterStart: start, characterEnd: end } = citation;
  if (start === undefined || end === undefined) {
    const view = readDocumentText(store, capsuleId, citation);
    const offset = start ?? 0;
    return view === undefined ? undefined : { passage: view.slice(offset, end), view, offset };
  }
  const range = readDocumentTextRange(
    store._internal.db,
    store._internal.contentCipher,
    capsuleId,
    citation.documentId,
    Math.max(0, start - REDACTION_CONTEXT_CHARS),
    end + REDACTION_CONTEXT_CHARS,
  );
  if (range === undefined || start < range.from || end - range.from > range.text.length)
    return undefined;
  const boundary = end - range.from;
  const last = range.text.codePointAt(boundary - 1) ?? 0;
  const safeEnd = last > 0xffff ? boundary - 1 : boundary;
  return {
    passage: range.text.slice(start - range.from, safeEnd),
    view: range.text,
    offset: start - range.from,
  };
}

// The cut that made a passage may have split a credential into halves no rule recognises. Such a
// passage is limited to what stays whole when the text around it is masked; any other is left as it
// is written, for the deployment's redactor to read.
function readWholePassage(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
  redact: ExcerptRedactor,
): string | undefined {
  const read = readPassageInView(store, capsuleId, citation);
  if (read === undefined) return undefined;
  const secrets = redact.secrets ?? [];
  const alone = withoutCredentials(read.passage, secrets);
  const held = heldPart(alone, withoutCredentials(read.view, secrets));
  const passage = held === alone ? stripUnsafeFormatChars(read.passage) : held;
  // A deployment rule can depend on a label just outside the citation. Keep the floor check
  // independent: the policy sees the original context even when a credential crossed an edge.
  const context = stripUnsafeFormatChars(read.view);
  const projected = redact(context);
  // A full-view citation already has its policy projection. A second call may see a later policy.
  if (read.offset === 0 && read.passage === read.view && passage === context) return projected;
  const candidate = redact(passage);
  if (!projected.includes(candidate)) return heldPart(candidate, projected);
  // A repeated word elsewhere in the context does not prove that this occurrence survived.
  // If independent masking cannot establish its location, withhold the ambiguous match.
  if (read.view.indexOf(candidate) !== read.view.lastIndexOf(candidate)) {
    const prefix = redact(stripUnsafeFormatChars(read.view.slice(0, read.offset)));
    if (!projected.startsWith(prefix + candidate)) return "";
  }
  return candidate;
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
  maxChars = KNOWLEDGE_PASSAGE_MAX_CHARS,
): string {
  return readCappedRedactedCitationExcerpt(store, capsuleId, citation, redact, maxChars).text;
}

export function readCappedRedactedCitationExcerpt(
  store: KnowledgeStore,
  capsuleId: KnowledgeCapsuleId,
  citation: CitationReference,
  redact: ExcerptRedactor,
  maxChars = KNOWLEDGE_PASSAGE_MAX_CHARS,
): CappedExcerpt {
  if (hasPendingWithdrawal(store._internal.db, capsuleId, true)) return MISSING_EXCERPT;
  const passage = readWholePassage(store, capsuleId, citation, redact);
  return passage === undefined ? MISSING_EXCERPT : capExcerpt(passage, maxChars);
}
