import type { CitationReference } from "@oscharko-dev/keiko-contracts";
import { GROUNDING_LIMIT_CEILINGS } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import {
  capExcerpt,
  QualityIntelligenceHandoff,
  readCappedRedactedCitationExcerpt,
  type CappedExcerpt,
  type ExcerptRedactor,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import { excerptRedactor } from "./content-redactor.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  chatKnowledgeScopes,
  contentRedact,
  documentScopeFallback,
  decodeCursor,
  admittedKnowledgeDocumentInventory,
  admittedKnowledgeDocumentScopes,
  KNOWLEDGE_DOCUMENT_INVENTORY_MAX,
  type KnowledgeAdmission,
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
  /** The Pods and sources the person attached; see `AdmittedKnowledgeScopes`. */
  readonly selection: string;
  /** The whole document list; any document of any attached Pod changes it. */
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
  admission: KnowledgeAdmission = "new-read",
): KnowledgeDocumentSnapshot {
  const admitted = admittedKnowledgeDocumentInventory(
    store,
    knowledgeReaderScopes(deps, reader),
    admission,
  );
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
  readonly passage?: KnowledgePassageSelection;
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
  const scope = extractedDocumentScope(scopes, selected);
  if (scope === undefined) return undefined;
  const current = QualityIntelligenceHandoff.readScopeDocumentText(store, scope, selected);
  if (!matchesSelectedDocument(current, selected)) return undefined;
  const { sourceId, text } = current;
  return { text, proof: { selected, sourceId, textRevision: knowledgeDigest(text) } };
}

function extractedDocumentScope(
  scopes: readonly Scope[],
  selected: KnowledgeDocument,
): Scope | undefined {
  return selected.extractionStatus === "extracted"
    ? scopes.find((candidate) => candidate.capsuleIds.includes(selected.capsuleId))
    : undefined;
}

function matchesSelectedDocument<T extends QualityIntelligenceHandoff.ScopeDocumentIdentity>(
  current: T | undefined,
  selected: KnowledgeDocument,
): current is T {
  return (
    current?.displayName === selected.displayName &&
    knowledgeDocumentRevision(current) === knowledgeDocumentRevision(selected)
  );
}

/** Resolve the selected revision under the current scope before working with any saved projection. */
export function knowledgeDocumentIdentity(
  store: KnowledgeStore,
  scopes: readonly Scope[],
  selected: KnowledgeDocument,
): QualityIntelligenceHandoff.ScopeDocumentIdentity | undefined {
  const scope = extractedDocumentScope(scopes, selected);
  if (scope === undefined) return undefined;
  const current = QualityIntelligenceHandoff.readScopeDocumentIdentity(store, scope, selected);
  return matchesSelectedDocument(current, selected) ? current : undefined;
}

interface KnowledgePassageSelection {
  readonly citation: CitationReference;
  readonly maxChars: number;
}

/** Bound the read separately from the delivered excerpt. Stored chunk spans can exceed both. */
function boundedPassageCitation(citation: CitationReference): CitationReference | undefined {
  const { characterStart: start, characterEnd: end } = citation;
  if (
    start === undefined ||
    end === undefined ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  )
    return undefined;
  const boundedEnd = start + Math.min(end - start, GROUNDING_LIMIT_CEILINGS.maxExcerptChars);
  return boundedEnd === end ? citation : { ...citation, characterEnd: boundedEnd };
}

function deliveredPassage(
  store: KnowledgeStore,
  { citation, maxChars }: KnowledgePassageSelection,
  redact: ExcerptRedactor,
): CappedExcerpt | undefined {
  const bounded = boundedPassageCitation(citation);
  if (bounded === undefined) return undefined;
  const read = readCappedRedactedCitationExcerpt(
    store,
    citation.capsuleId,
    bounded,
    redact,
    maxChars,
  );
  if (read.text.length === 0) return undefined;
  const excerpt =
    bounded === citation || read.shortened
      ? read
      : { ...capExcerpt(read.text + "…", maxChars), shortened: true };
  const body = excerpt.shortened ? excerpt.text.slice(0, -1) : excerpt.text;
  return body.length === 0 ? undefined : excerpt;
}

/** Read the citation of an exact admitted document using the bounded, redacted passage reader. */
export function readKnowledgeDocumentPassage(
  store: KnowledgeStore,
  scopes: readonly Scope[],
  selected: KnowledgeDocument,
  passage: KnowledgePassageSelection,
  redact: ExcerptRedactor,
): (CappedExcerpt & { readonly proof: KnowledgeDocumentReadProof }) | undefined {
  const { citation } = passage;
  if (citation.capsuleId !== selected.capsuleId || citation.documentId !== selected.documentId)
    return undefined;
  const current = knowledgeDocumentIdentity(store, scopes, selected);
  if (current === undefined || current.sourceId !== citation.sourceId) return undefined;
  const excerpt = deliveredPassage(store, passage, redact);
  if (excerpt === undefined) return undefined;
  const textRevision = knowledgeDigest(JSON.stringify([excerpt.text, excerpt.shortened]));
  return { ...excerpt, proof: { selected, sourceId: current.sourceId, textRevision, passage } };
}

/**
 * Whether the documents a result names still stand: the person's selection is the same, and each
 * document is still listed for it, in the same version, by a Pod that may be read. A document
 * nobody can identify does not stand.
 */
export function knowledgeDocumentsStillCurrent(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  reader: KnowledgeReader,
  snapshot: KnowledgeDocumentSnapshot,
  named: readonly { readonly documentScope?: unknown; readonly revisionDigest?: unknown }[],
): boolean {
  const current = knowledgeDocumentSnapshot(deps, store, reader, "made-result");
  return (
    current.selection === snapshot.selection &&
    named.every(
      ({ documentScope, revisionDigest }) =>
        findKnowledgeDocument(current, documentScope, revisionDigest) !== undefined,
    )
  );
}

/** The documents a result quotes, down to their text, under the person's selection. */
export function knowledgeDocumentReadsStillCurrent(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  reader: KnowledgeReader,
  snapshot: KnowledgeDocumentSnapshot,
  proofs: readonly KnowledgeDocumentReadProof[],
): boolean {
  if (proofs.length === 0) return true;
  const current = admittedKnowledgeDocumentScopes(
    store,
    knowledgeReaderScopes(deps, reader),
    "made-result",
  );
  if (current.selection !== snapshot.selection) return false;
  return proofs.every((proof) => {
    const result =
      proof.passage === undefined
        ? readKnowledgeDocumentText(store, current.scopes, proof.selected)
        : readKnowledgeDocumentPassage(
            store,
            current.scopes,
            proof.selected,
            proof.passage,
            excerptRedactor(deps, contentRedact(deps)),
          );
    return (
      result?.proof.sourceId === proof.sourceId && result.proof.textRevision === proof.textRevision
    );
  });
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
