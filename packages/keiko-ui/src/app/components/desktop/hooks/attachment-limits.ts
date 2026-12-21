// Match both descriptor and document-context counts in chat-handlers.ts. Keep this leaf
// independent of the lazy document reader so Voice can check a snapshot before extraction.
export const MAX_DOCUMENT_CONTEXT_ENTRIES = 16;

export function exceedsAttachmentLimit(count: number): boolean {
  return count > MAX_DOCUMENT_CONTEXT_ENTRIES;
}
