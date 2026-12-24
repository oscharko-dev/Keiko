import type { ChunkId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type { DatabaseSync } from "node:sqlite";

import type { StoreContentCipher } from "../store-content-cipher.js";
import type { ContextualRetrievalStatus } from "./contextual-retrieval.js";

// The text columns are left out while the chunk has a shadow vector and its text is unchanged:
// naming them fires the trigger that drops that vector, and a sealed column differs byte for byte on
// every write, so only the writer can tell an unchanged rewrite from a changed one. Without a shadow
// vector every column is written without opening the stored ones, so a value that can no longer be
// opened is replaced.
function updateSql(textChanged: boolean): string {
  return [
    "UPDATE chunks SET",
    "  contextual_retrieval_key = :contextual_retrieval_key,",
    ...(textChanged
      ? ["  context_prefix = :context_prefix,", "  augmented_text = :augmented_text,"]
      : []),
    "  context_status = :context_status,",
    "  context_updated_at = :context_updated_at",
    "WHERE capsule_id = :capsule_id AND id = :chunk_id",
  ].join(" ");
}

export interface StoredChunkIndexedTextColumns {
  readonly contextual_retrieval_key: string | null;
  readonly context_prefix: string | null;
  readonly augmented_text: string | null;
  readonly context_status: string | null;
}

export interface PersistChunkIndexedTextRow {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly chunkId: ChunkId;
  readonly contextualRetrievalKey: string;
  readonly contextPrefix: string | null;
  readonly augmentedText: string;
  readonly contextStatus: ContextualRetrievalStatus;
  readonly updatedAt: number;
}

export function readStoredAugmentedText(
  cipher: StoreContentCipher,
  stored: StoredChunkIndexedTextColumns,
  expectedKey: string,
): string | undefined {
  if (stored.contextual_retrieval_key !== expectedKey || stored.augmented_text === null) {
    return undefined;
  }
  return cipher.openText(stored.augmented_text);
}

function mustWriteText(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  row: PersistChunkIndexedTextRow,
  contextPrefix: string | null,
): boolean {
  const key = { capsule_id: String(row.capsuleId), chunk_id: String(row.chunkId) };
  const shadow = db
    .prepare("SELECT 1 FROM vectors_shadow WHERE capsule_id = :capsule_id AND chunk_id = :chunk_id")
    .get(key);
  if (shadow === undefined) return true;
  const stored = db
    .prepare(
      "SELECT context_prefix, augmented_text FROM chunks WHERE capsule_id = :capsule_id AND id = :chunk_id",
    )
    .get(key) as
    Pick<StoredChunkIndexedTextColumns, "context_prefix" | "augmented_text"> | undefined;
  if (stored === undefined) return true;
  const open = (value: string | null): string | null =>
    value === null ? null : cipher.openText(value);
  return (
    open(stored.augmented_text) !== row.augmentedText ||
    open(stored.context_prefix) !== contextPrefix
  );
}

export function persistChunkIndexedText(
  db: DatabaseSync,
  cipher: StoreContentCipher,
  row: PersistChunkIndexedTextRow,
): void {
  const contextPrefix =
    row.contextPrefix === null || row.contextPrefix.length === 0 ? null : row.contextPrefix;
  const textChanged = mustWriteText(db, cipher, row, contextPrefix);
  db.prepare(updateSql(textChanged)).run({
    capsule_id: String(row.capsuleId),
    chunk_id: String(row.chunkId),
    contextual_retrieval_key: row.contextualRetrievalKey,
    ...(textChanged
      ? {
          context_prefix: contextPrefix === null ? null : cipher.sealText(contextPrefix),
          augmented_text: cipher.sealText(row.augmentedText),
        }
      : {}),
    context_status: row.contextStatus,
    context_updated_at: row.updatedAt,
  });
}
