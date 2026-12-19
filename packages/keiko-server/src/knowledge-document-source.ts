import { sha256Hex } from "@oscharko-dev/keiko-security";
import {
  QualityIntelligenceHandoff,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import type { UiHandlerDeps } from "./deps.js";
import {
  chatKnowledgeScopes,
  documentScopeFallback,
  decodeCursor,
  admittedKnowledgeDocumentInventory,
  admittedKnowledgeDocumentScopes,
  KNOWLEDGE_DOCUMENT_INVENTORY_MAX,
  type ScopedKnowledgeDocument,
  type PageCursor,
  type ScopeRefusal,
  type RequirementScopeQuery,
} from "./requirement-inventory.js";

export const KNOWLEDGE_DOCUMENTS_MAX = KNOWLEDGE_DOCUMENT_INVENTORY_MAX;
export const KNOWLEDGE_SEARCH_DOCUMENT_STRIDE =
  QualityIntelligenceHandoff.SCOPE_DOCUMENT_CHARS_MAX + 1;
export type KnowledgeDocument = ScopedKnowledgeDocument;
export type ReadKnowledgeDocument = QualityIntelligenceHandoff.ScopeDocument & {
  readonly documentScope?: string;
};
type Scope = QualityIntelligenceHandoff.ScopeDocumentScope;

export function knowledgeDigest(value: string): string {
  return sha256Hex(value);
}

/** New tools bind full digests and up to 10,000 document-sized search offsets. */
export function decodeKnowledgeCursor(value: string): PageCursor | undefined {
  return decodeCursor(value, 64, KNOWLEDGE_DOCUMENTS_MAX * KNOWLEDGE_SEARCH_DOCUMENT_STRIDE);
}

export function knowledgeDocumentScope(
  document: Pick<KnowledgeDocument, "documentId"> & { readonly documentScope?: string },
): string {
  return document.documentScope ?? documentScopeFallback(document);
}

export function knowledgeDocumentRevision(
  document: Pick<KnowledgeDocument, "contentHash" | "mediaType" | "extractionStatus">,
): string {
  return knowledgeDigest(
    JSON.stringify([document.contentHash, document.mediaType, document.extractionStatus]),
  );
}

/** Source offsets stay in UTF-16 code units, with no boundary inside a surrogate pair. */
export function knowledgeWindowEnd(source: string, bound: number): number {
  const end = Math.min(source.length, bound);
  const previous = source.codePointAt(end - 1);
  return previous !== undefined && previous > 0xffff ? end - 1 : end;
}

/** A fragment must also exist in the complete safe projection: slicing cannot expose a credential
 * whose identifying context lay just outside the requested range. Refused fragments stay missing. */
export function knowledgeSourceWindow(
  source: string,
  start: number,
  end: number,
  redact: (value: string) => string,
  projected?: string,
): string | undefined {
  const whole = projected ?? redact(source);
  if (whole === source) return source.slice(start, end);
  const fragment = redact(source.slice(start, end));
  return whole.includes(fragment) ? fragment : undefined;
}

export interface KnowledgeDocumentSnapshot {
  readonly documents: readonly KnowledgeDocument[];
  readonly scopes: readonly Scope[];
  readonly refusals: readonly ScopeRefusal[];
  readonly omittedCount: number;
  readonly totalCount: number;
  readonly fingerprint: string;
}

/** Reads metadata for every admitted format, including files whose extraction failed. */
/**
 * Who reads: a Chat by its id, whose connected Knowledge Pods decide the scope, or a Coding run,
 * which names the Knowledge Pods the human selected for it and has no Chat.
 */
export type KnowledgeReader =
  string | { readonly chatId: string; readonly knowledgeScopes?: readonly RequirementScopeQuery[] };

/** The Knowledge Pods a reader may read: a Coding run's own selection, else its Chat's. */
export function knowledgeReaderScopes(
  deps: UiHandlerDeps,
  reader: KnowledgeReader,
): readonly RequirementScopeQuery[] {
  if (typeof reader !== "string" && reader.knowledgeScopes !== undefined)
    return reader.knowledgeScopes;
  const chatId = typeof reader === "string" ? reader : reader.chatId;
  return chatKnowledgeScopes(deps.store.findChatById(chatId));
}

export function knowledgeDocumentSnapshot(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  reader: KnowledgeReader,
): KnowledgeDocumentSnapshot {
  const admitted = admittedKnowledgeDocumentInventory(store, knowledgeReaderScopes(deps, reader));
  const { documents, totalCount } = admitted;
  const fingerprint = knowledgeDigest(
    JSON.stringify([
      admitted.scopes,
      admitted.refusals,
      totalCount,
      documents.map((document) => [document.documentId, knowledgeDocumentRevision(document)]),
    ]),
  );
  return {
    ...admitted,
    documents,
    totalCount,
    omittedCount: totalCount - documents.length,
    fingerprint,
  };
}

export function findKnowledgeDocument(
  snapshot: KnowledgeDocumentSnapshot,
  documentScope: unknown,
  revisionDigest: unknown,
): KnowledgeDocument | undefined {
  const found = snapshot.documents.filter(
    (document) => knowledgeDocumentScope(document) === documentScope,
  );
  const document = found.length === 1 ? found[0] : undefined;
  return document !== undefined && knowledgeDocumentRevision(document) === revisionDigest
    ? document
    : undefined;
}

export interface KnowledgeDocumentReadProof {
  readonly selected: KnowledgeDocument;
  readonly sourceId: QualityIntelligenceHandoff.ScopeDocumentText["sourceId"];
  readonly textRevision: string;
}

export interface KnowledgeDocumentRead {
  readonly text: string;
  readonly proof: KnowledgeDocumentReadProof;
}

export function readKnowledgeDocumentText(
  store: KnowledgeStore,
  scopes: readonly Scope[],
  selected: KnowledgeDocument,
): KnowledgeDocumentRead | undefined {
  const scope = scopes.find((candidate) => candidate.capsuleIds.includes(selected.capsuleId));
  if (scope === undefined || selected.extractionStatus !== "extracted") return undefined;
  const current = QualityIntelligenceHandoff.readScopeDocumentText(store, scope, selected);
  if (
    current?.displayName !== selected.displayName ||
    knowledgeDocumentRevision(current) !== knowledgeDocumentRevision(selected)
  )
    return undefined;
  const { sourceId, text } = current;
  return { text, proof: { selected, sourceId, textRevision: knowledgeDigest(text) } };
}

/** The reply holds collection counts from preparation, so its selected scopes still must hold. */
export function knowledgeDocumentReadStillCurrent(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  reader: KnowledgeReader,
  snapshot: KnowledgeDocumentSnapshot,
  proof: KnowledgeDocumentReadProof,
): boolean {
  const current = admittedKnowledgeDocumentScopes(store, knowledgeReaderScopes(deps, reader));
  if (
    JSON.stringify([current.scopes, current.refusals]) !==
    JSON.stringify([snapshot.scopes, snapshot.refusals])
  )
    return false;
  const result = readKnowledgeDocumentText(store, current.scopes, proof.selected);
  return (
    result?.proof.sourceId === proof.sourceId && result.proof.textRevision === proof.textRevision
  );
}

/** The selected document is filtered inside the existing admitted reader, before its read bound. */
export function readKnowledgeDocument(
  store: KnowledgeStore,
  snapshot: KnowledgeDocumentSnapshot,
  document: KnowledgeDocument,
): ReadKnowledgeDocument | undefined {
  const scope = snapshot.scopes.find((candidate) =>
    candidate.capsuleIds.includes(document.capsuleId),
  );
  if (scope === undefined || document.extractionStatus !== "extracted") return undefined;
  const read = QualityIntelligenceHandoff.readScopeDocuments(store, scope, {
    maxDocuments: 1,
    documentIds: [document.documentId],
  }).documents[0];
  return read === undefined ? undefined : { ...read, documentScope: document.documentScope };
}
