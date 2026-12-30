import { reportKnowledgeToolDelivery } from "./chat-source-delivery-knowledge.js";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { knowledgeStaleSourceReason } from "@oscharko-dev/keiko-contracts/runtime/knowledge-turn-coverage";
import type { KnowledgeStore, VectorIndexOptions } from "@oscharko-dev/keiko-local-knowledge";
import type { UiHandlerDeps } from "./deps.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import { contentProjection } from "./requirement-inventory.js";
import {
  knowledgeDocumentIdentity,
  knowledgeDocumentRevision,
  knowledgeDocumentScope,
  knowledgeDocumentSnapshot,
  knowledgeDocumentReadsStillCurrent,
  knowledgeDocumentsStillCurrent,
  type KnowledgeDocument,
  type KnowledgeDocumentReadProof,
  type KnowledgeDocumentSnapshot,
} from "./knowledge-document-source.js";
import {
  logKnowledgeDocumentOperation,
  type KnowledgeDocumentActivity,
  type KnowledgeRetrieveObservation,
  type KnowledgeReviewObservation,
} from "./knowledge-document-activity.js";
import type { RequirementsToolContext } from "./requirementsTool.js";
import { KnowledgeEmbeddingEpochChanged } from "./knowledge-embedding-epoch.js";

export const KNOWLEDGE_TOOL_RESULT_BYTES_MAX = 32_000;
export const KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX = KNOWLEDGE_TOOL_RESULT_BYTES_MAX - 2048;
// A search result budgets for full passages within the 51,200-byte Coding tool output limit.
export const KNOWLEDGE_RETRIEVE_RESULT_BYTES_MAX = 50_000;
export const KNOWLEDGE_RETRIEVE_PAYLOAD_BYTES_MAX = KNOWLEDGE_RETRIEVE_RESULT_BYTES_MAX - 2048;
export interface KnowledgeToolEnvironment {
  readonly deps: UiHandlerDeps;
  readonly store: KnowledgeStore;
  readonly vectorIndex: VectorIndexOptions | undefined;
  readonly snapshot: KnowledgeDocumentSnapshot;
  readonly context: RequirementsToolContext;
  readonly redact: (value: string) => string;
  readonly reuseGuard?: () => string;
}
export interface KnowledgeToolRead {
  readonly data: CatalogJsonObject;
  readonly sourceChars?: number;
  readonly cached?: boolean;
  /** The one document the result was made from; it alone decides whether the result stands. */
  readonly documentReadProof?: KnowledgeDocumentReadProof;
  /** Full text revisions behind the quoted passages of a search page. */
  readonly passageReadProofs?: readonly KnowledgeDocumentReadProof[];
  /**
   * What a result over many documents still claims, and counts, once the document list changed during
   * the call. Such a result stands on the documents its items name; one that does not say what it
   * then claims stands on the whole list and is refused.
   */
  readonly whenListingChanged?: Pick<
    KnowledgeToolRead,
    "data" | "confirmModelOperation" | "retrieveObservation"
  >;
  readonly listingChanged?: true;
  readonly reviewObservation?: KnowledgeReviewObservation;
  /** Follow-up search counts of a `retrieve` view (#4799); body-free. */
  readonly retrieveObservation?: KnowledgeRetrieveObservation;
  /** Kept inside the owner until its existing redacted diagnostic boundary; never tool data. */
  readonly diagnosticError?: unknown;
  /** Runs only after the final source/result guards: a parsed model result becomes orchestration,
   * a follow-up search counts against its turn (#4799). */
  readonly confirmModelOperation?: () => void;
  /** Gives back what the read holds in the turn's budget; called once, after confirm or refusal. */
  readonly releaseReservation?: () => void;
  /** Drop same-hash cached readings before the single fresh ranking. */
  readonly discardProjection?: () => void;
  /** Final admission for a result derived from a pinned embedding epoch. */
  readonly assertEvidenceCurrent?: () => void;
}

const STALE_SOURCE_NEXT_STEP =
  "Restart the knowledge.documents inventory for the currently selected Pods. Use the current documentScope and revisionDigest and start from the first window without the refused cursor. Follow only newly returned nextCursor values and state any remaining coverage limits.";

export function knowledgeToolFailure(reason: string): KnowledgeToolRead {
  return {
    data: {
      outcome: "failed",
      reason,
      ...(knowledgeStaleSourceReason(reason) === undefined
        ? {}
        : { nextStep: STALE_SOURCE_NEXT_STEP }),
    },
  };
}

function readDisposition(read: KnowledgeToolRead): KnowledgeDocumentActivity["disposition"] {
  if (read.data.reason === "unavailable") return "unavailable";
  return read.data.outcome === "failed" ? "refused" : "served";
}

function logRead(
  context: RequirementsToolContext,
  operation: KnowledgeDocumentActivity["operation"],
  read: KnowledgeToolRead,
  documentCount: number,
): void {
  const sourceRefusal =
    read.data.outcome === "failed" ? knowledgeStaleSourceReason(read.data.reason) : undefined;
  logKnowledgeDocumentOperation(context.correlationId, {
    operation,
    disposition: readDisposition(read),
    documentCount,
    returnedCount: Array.isArray(read.data.items) ? read.data.items.length : 0,
    sourceChars: read.sourceChars ?? 0,
    cached: read.cached ?? false,
    hasNextPage: typeof read.data.nextCursor === "string",
    ...(sourceRefusal === undefined ? {} : { sourceRefusal }),
    ...(read.listingChanged === undefined ? {} : { listingChanged: read.listingChanged }),
    ...read.reviewObservation,
    ...read.retrieveObservation,
  });
}

/** Why a call may no longer use these documents, asked before their text leaves this process. */
export function knowledgeAdmissionRefusal(
  environment: KnowledgeToolEnvironment,
  documents: readonly KnowledgeDocument[],
): "denied" | "source-changed" | undefined {
  const { context, snapshot, deps, store } = environment;
  if (context.signal.aborted || !context.beforeEffect()) return "denied";
  const named = documents.map((document) => ({
    documentScope: knowledgeDocumentScope(document),
    revisionDigest: knowledgeDocumentRevision(document),
  }));
  return knowledgeDocumentsStillCurrent(deps, store, context, snapshot, named)
    ? undefined
    : "source-changed";
}

/**
 * The result as it may be published, or undefined when what it stands on has changed. A Pod that is
 * processed changes its document list all the time: only the documents a result was made from, and
 * the person's selection, decide about it (FU-1223-04.3).
 */
function currentResult(
  environment: KnowledgeToolEnvironment,
  result: KnowledgeToolRead,
): KnowledgeToolRead | undefined {
  const { context, snapshot, deps, store } = environment;
  const proof = result.documentReadProof;
  if (proof !== undefined)
    return knowledgeDocumentReadsStillCurrent(deps, store, context, snapshot, [proof])
      ? result
      : undefined;
  // A refusal without a document proof holds nothing of a source.
  if (result.data.outcome === "failed") return result;
  if (
    !knowledgeDocumentReadsStillCurrent(
      deps,
      store,
      context,
      snapshot,
      result.passageReadProofs ?? [],
    )
  )
    return undefined;
  if (knowledgeDocumentSnapshot(deps, store, context).fingerprint === snapshot.fingerprint)
    return result;
  if (result.whenListingChanged === undefined || !Array.isArray(result.data.items))
    return undefined;
  const items = result.data.items as readonly CatalogJsonObject[];
  return knowledgeDocumentsStillCurrent(deps, store, context, snapshot, items)
    ? { ...result, ...result.whenListingChanged, listingChanged: true }
    : undefined;
}

// A published revision can have a new digest by the time ranking returns. Resolve only the
// named sources under the original selection. A removal or a scope change remains a refusal.
function replacementSnapshot(
  environment: KnowledgeToolEnvironment,
  proofs: readonly KnowledgeDocumentReadProof[],
): KnowledgeDocumentSnapshot {
  const { deps, store, context, snapshot } = environment;
  if (
    proofs.every(
      ({ selected }) => knowledgeDocumentIdentity(store, snapshot.scopes, selected) !== undefined,
    )
  )
    return snapshot;
  return knowledgeDocumentSnapshot(deps, store, context);
}

function sourcesStillAdmitted(
  environment: KnowledgeToolEnvironment,
  proofs: readonly KnowledgeDocumentReadProof[],
): boolean {
  const { deps, store, context, snapshot } = environment;
  const live = knowledgeDocumentSnapshot(deps, store, context);
  if (live.selection !== snapshot.selection) return false;
  return proofs.every(({ selected, sourceId }) => {
    const current = live.documents.find(
      (doc) => doc.documentId === selected.documentId && doc.capsuleId === selected.capsuleId,
    );
    return (
      current !== undefined &&
      knowledgeDocumentIdentity(store, live.scopes, current)?.sourceId === sourceId &&
      snapshot.documents.some(
        (doc) =>
          doc.documentId === current.documentId &&
          knowledgeDocumentRevision(doc) === knowledgeDocumentRevision(current),
      )
    );
  });
}

async function admittedRead(
  environment: KnowledgeToolEnvironment,
  operation: KnowledgeDocumentActivity["operation"],
  read: (environment: KnowledgeToolEnvironment) => KnowledgeToolRead | Promise<KnowledgeToolRead>,
): Promise<KnowledgeToolRead> {
  const { snapshot } = environment;
  if (snapshot.scopes.length === 0)
    return knowledgeToolFailure(snapshot.refusals[0] ?? "no-knowledge-pod");
  const result = await read(environment);
  let replacement = snapshot;
  try {
    const proofs = result.passageReadProofs;
    if (operation !== "retrieve" || proofs === undefined)
      return admittedResult(environment, operation, result);
    const current = replacementSnapshot(environment, proofs);
    if (current.selection !== snapshot.selection) return knowledgeToolFailure("source-changed");
    if (current === snapshot) {
      const admitted = admittedResult(environment, operation, result);
      if (admitted.data.reason !== "source-changed") return admitted;
    }
    replacement = current;
  } finally {
    result.releaseReservation?.();
  }
  return retryRetrieval({ ...environment, snapshot: replacement }, result, read);
}

async function retryRetrieval(
  environment: KnowledgeToolEnvironment,
  result: KnowledgeToolRead,
  read: (environment: KnowledgeToolEnvironment) => KnowledgeToolRead | Promise<KnowledgeToolRead>,
): Promise<KnowledgeToolRead> {
  const { context } = environment;
  if (context.signal.aborted || !context.beforeEffect()) return knowledgeToolFailure("denied");
  if (!sourcesStillAdmitted(environment, result.passageReadProofs ?? []))
    return knowledgeToolFailure("source-changed");
  result.assertEvidenceCurrent?.();
  result.discardProjection?.();
  const retry = await read(environment);
  try {
    return admittedResult(environment, "retrieve", retry);
  } finally {
    retry.releaseReservation?.();
  }
}

function fitsResultBound(
  operation: KnowledgeDocumentActivity["operation"],
  prepared: KnowledgeToolRead,
  result: KnowledgeToolRead,
): boolean {
  const retrieve = operation === "retrieve";
  const payloadMax = retrieve
    ? KNOWLEDGE_RETRIEVE_PAYLOAD_BYTES_MAX
    : KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX;
  const resultMax = retrieve
    ? KNOWLEDGE_RETRIEVE_RESULT_BYTES_MAX
    : KNOWLEDGE_TOOL_RESULT_BYTES_MAX;
  // The prepared page reserves room for a changed-list notice in the outer result envelope.
  return (
    Buffer.byteLength(JSON.stringify(prepared.data)) <= payloadMax &&
    (result === prepared || Buffer.byteLength(JSON.stringify(result.data)) <= resultMax)
  );
}

function admittedResult(
  environment: KnowledgeToolEnvironment,
  operation: KnowledgeDocumentActivity["operation"],
  prepared: KnowledgeToolRead,
): KnowledgeToolRead {
  const { context } = environment;
  if (context.signal.aborted || !context.beforeEffect()) return knowledgeToolFailure("denied");
  const result = currentResult(environment, prepared);
  if (result === undefined) return knowledgeToolFailure("source-changed");
  if (!fitsResultBound(operation, prepared, result)) return knowledgeToolFailure("result-bound");
  result.assertEvidenceCurrent?.();
  result.confirmModelOperation?.();
  return result;
}

function knowledgeToolDiagnostic(
  context: RequirementsToolContext,
  error: unknown,
): ReturnType<typeof serverDiagnosticFromError> {
  const diagnostic = serverDiagnosticFromError({
    correlationId: correlationIdOrUnknown(context.correlationId),
    operation: "knowledge.documents",
    source: "knowledge-tool-execution",
    error,
    redact: () => "server-operation-failed",
  });
  return error instanceof KnowledgeEmbeddingEpochChanged
    ? { ...diagnostic, errorClass: "validation-failed", diagnosticOutcome: "request-refused" }
    : diagnostic;
}

function retrievalEpochFailure(): KnowledgeToolRead {
  return {
    data: {
      ...knowledgeToolFailure("retrieval-unavailable").data,
      nextStep:
        "The Knowledge Pods search model changed during this turn. Start a new turn to search the current indexes.",
    },
  };
}

/** One authenticated managed call, one scope snapshot, one body-free terminal observation. */
export async function executeKnowledgeTool(
  deps: UiHandlerDeps,
  context: RequirementsToolContext,
  operation: KnowledgeDocumentActivity["operation"],
  read: (environment: KnowledgeToolEnvironment) => KnowledgeToolRead | Promise<KnowledgeToolRead>,
): Promise<ManagedMcpToolResult> {
  let session: ReturnType<typeof openKnowledgeStoreForDeps> | undefined;
  let result: KnowledgeToolRead = knowledgeToolFailure("denied");
  let documentCount = 0;
  try {
    if (!context.signal.aborted && context.beforeEffect()) {
      session = openKnowledgeStoreForDeps(deps, { recover: false });
      const snapshot = knowledgeDocumentSnapshot(deps, session.store, context);
      documentCount = snapshot.totalCount;
      result = await admittedRead(
        {
          deps,
          store: session.store,
          vectorIndex: session.vectorIndex,
          snapshot,
          context,
          ...contentProjection(deps),
        },
        operation,
        read,
      );
      reportKnowledgeToolDelivery(deps, session.store, context, result.data, snapshot.documents);
    }
  } catch (error) {
    emitServerDiagnostic(deps.diagnostics, knowledgeToolDiagnostic(context, error));
    result =
      error instanceof KnowledgeEmbeddingEpochChanged
        ? retrievalEpochFailure()
        : knowledgeToolFailure("unavailable");
  } finally {
    session?.close();
  }
  if (result.diagnosticError !== undefined)
    emitServerDiagnostic(
      deps.diagnostics,
      knowledgeToolDiagnostic(context, result.diagnosticError),
    );
  logRead(context, operation, result, documentCount);
  return {
    data: result.data,
    ...(result.data.outcome === "failed" ? { isError: true } : {}),
  };
}
