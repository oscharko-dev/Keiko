import type { DatabaseSync } from "node:sqlite";
import type { DocumentId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import type { RecognitionRefusal } from "../parsers/ocr/ocr-pipeline-parser.js";

export const REFUSED_READING_SUFFIX = ".refused";

// Text may be stored before the first vector exists, or in windows for a large PDF.
const STORED_TEXT_SQL = [
  "SELECT 1 FROM document_texts WHERE capsule_id = :c AND document_id = :d AND normalized_text <> ''",
  "UNION ALL SELECT 1 FROM document_text_windows WHERE capsule_id = :c AND document_id = :d",
  "AND character_end > character_start",
  "UNION ALL SELECT 1 FROM chunks WHERE capsule_id = :c AND document_id = :d",
  "LIMIT 1",
].join(" ");

export function hasRetainedText(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): boolean {
  return db.prepare(STORED_TEXT_SQL).get({ c: capsuleId, d: documentId }) !== undefined;
}

export function readablePagesInStore(
  db: DatabaseSync,
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
): ReadonlySet<number> {
  const rows = db
    .prepare(
      "SELECT page_number FROM pages WHERE capsule_id = :c AND document_id = :d " +
        "AND character_end > character_start",
    )
    .all({ c: capsuleId, d: documentId });
  // Raster images store a page unit and document text without a row in pages.
  return new Set(rows.length === 0 ? [1] : rows.map((row) => Number(row.page_number)));
}

interface ReadingPolicyInput {
  readonly previous: { readonly pages: ReadonlySet<number>; readonly partial: boolean } | undefined;
  readonly pages: ReadonlySet<number>;
  readonly changed: boolean;
  readonly refusal: RecognitionRefusal | undefined;
  readonly cancelled: boolean;
}

function decideSameContentReading(
  previous: ReadonlySet<number>,
  current: ReadonlySet<number>,
  refusal: RecognitionRefusal | undefined,
): "store" | "keep" {
  for (const page of previous) {
    if (!current.has(page)) return "keep";
  }
  return refusal === undefined || current.size > previous.size ? "store" : "keep";
}

// The same policy handles whole-file and windowed reads. A retained read never authorizes
// replacing the stored generation. 'refused' also records that its refresh failed.
export function decideRecognitionReading({
  previous,
  pages,
  changed,
  refusal,
  cancelled,
}: ReadingPolicyInput): "store" | "keep" | "refused" | "cancelled" {
  if (cancelled) return "cancelled";
  if (previous === undefined) return "store";
  if (refusal !== undefined && pages.size === 0) return "refused";
  if (changed) {
    const temporary = refusal !== undefined && refusal !== "unsupported-input";
    return temporary && !previous.partial ? "refused" : "store";
  }
  return decideSameContentReading(previous.pages, pages, refusal);
}
