import { reportKnowledgeToolDelivery } from "./chat-source-delivery-knowledge.js";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { knowledgeStaleSourceReason } from "@oscharko-dev/keiko-contracts/runtime/knowledge-turn-coverage";
import type { KnowledgeStore, VectorIndexOptions } from "@oscharko-dev/keiko-local-knowledge";
import type { UiHandlerDeps } from "./deps.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import { contentRedact } from "./requirement-inventory.js";
import {
  knowledgeDocumentSnapshot,
  knowledgeDocumentReadStillCurrent,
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
export interface KnowledgeToolEnvironment {
  readonly deps: UiHandlerDeps;
  readonly store: KnowledgeStore;
  readonly vectorIndex: VectorIndexOptions | undefined;
  readonly snapshot: KnowledgeDocumentSnapshot;
  readonly context: RequirementsToolContext;
  readonly redact: (value: string) => string;
}
export interface KnowledgeToolRead {
  readonly data: CatalogJsonObject;
  readonly sourceChars?: number;
  readonly cached?: boolean;
  readonly documentReadProof?: KnowledgeDocumentReadProof;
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
    ...read.reviewObservation,
    ...read.retrieveObservation,
  });
}

/** Why a call may no longer use what it selected, asked before its text leaves this process. */
export function knowledgeAdmissionRefusal(
  environment: KnowledgeToolEnvironment,
): "denied" | "source-changed" | undefined {
  const { context, snapshot, deps, store } = environment;
  if (context.signal.aborted || !context.beforeEffect()) return "denied";
  const current = knowledgeDocumentSnapshot(deps, store, context).fingerprint;
  return current === snapshot.fingerprint ? undefined : "source-changed";
}

function sourceStillCurrent(
  environment: KnowledgeToolEnvironment,
  operation: KnowledgeDocumentActivity["operation"],
  result: KnowledgeToolRead,
): boolean {
  const { context, snapshot, deps, store } = environment;
  if (operation === "read") {
    const proof = result.documentReadProof;
    return proof === undefined
      ? result.data.outcome === "failed"
      : knowledgeDocumentReadStillCurrent(deps, store, context, snapshot, proof);
  }
  return knowledgeDocumentSnapshot(deps, store, context).fingerprint === snapshot.fingerprint;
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
  try {
    return admittedResult(environment, operation, result);
  } finally {
    result.releaseReservation?.();
  }
}

function admittedResult(
  environment: KnowledgeToolEnvironment,
  operation: KnowledgeDocumentActivity["operation"],
  result: KnowledgeToolRead,
): KnowledgeToolRead {
  const { context } = environment;
  if (context.signal.aborted || !context.beforeEffect()) return knowledgeToolFailure("denied");
  if (!sourceStillCurrent(environment, operation, result))
    return knowledgeToolFailure("source-changed");
  if (Buffer.byteLength(JSON.stringify(result.data)) > KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX)
    return knowledgeToolFailure("result-bound");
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
          redact: contentRedact(deps),
        },
        operation,
        read,
      );
      // An inventory lists names; no document text flows with it.
      if (operation !== "inventory")
        reportKnowledgeToolDelivery(deps, session.store, context, result.data);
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
