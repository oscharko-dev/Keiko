// Shared query-only Local Knowledge retrieval for the editor coding-context service (Issue #1211).
// Both the context-pack provider and the /api/editor/local-knowledge/retrieve route run the same
// governed four-step dance — resolve scope, check capsule ready-state, build the embedding adapter
// (identity-consistency enforced), run retrieval WITHOUT answer generation — so it lives here once
// rather than as a parallel implementation. Callers own the KnowledgeStore lifecycle and map the
// discriminated outcome to their surface (omission vs RouteResult).

import { isDeepStrictEqual } from "node:util";
import { currentContentRedactor } from "../content-redactor.js";
import { redactString } from "../grounded-qa.js";
import type {
  CapsuleSetId,
  KnowledgeCapsuleId,
  RetrievalReference,
} from "@oscharko-dev/keiko-contracts";
import type { ChatLocalKnowledgeScope } from "@oscharko-dev/keiko-contracts/bff-wire";
import { runLocalKnowledgeRetrieval } from "@oscharko-dev/keiko-local-knowledge";
import type { KnowledgeStore } from "@oscharko-dev/keiko-local-knowledge";
import type { UiHandlerDeps } from "../deps.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { FilesError } from "../files.js";
import type { RouteResult } from "../routes.js";
import {
  captureScopedKnowledgeEmbeddingEpoch,
  createEmbeddingAdapter,
  currentGroundingLimits,
  LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES,
  referenceRerankerForScope,
  openStoreForDeps,
  scopeStateFailure,
  selectedCapsulesForScope,
  type SelectedLocalKnowledgeScope,
} from "../local-knowledge-grounded-qa.js";
import {
  type KnowledgeEmbeddingEpoch,
  KnowledgeEmbeddingEpochChanged,
  knowledgeEmbeddingEpochIsCurrent,
} from "../knowledge-embedding-epoch.js";

export type EditorContextOperation =
  "context" | "completion" | "test-generation" | "inline-completion";

function editorScopeChanged(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  operation: EditorContextOperation | "local-knowledge/retrieve",
  refused: boolean,
): KnowledgeEmbeddingEpochChanged {
  const error = new KnowledgeEmbeddingEpochChanged();
  emitServerDiagnostic(deps.diagnostics, {
    ...serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: `POST /api/editor/${operation}`,
      source: "editor.knowledge.embedding-epoch-changed",
      error,
      redact: () => "editor-knowledge-scope-changed",
    }),
    errorClass: "invalid-request",
    diagnosticOutcome: refused ? "request-refused" : "routine",
    ...(refused ? { httpStatus: 409 } : {}),
  });
  return error;
}

// Context assembly can outlive the provider's read session. Check the same store again
// after sibling reads and ranking, without keeping the database open across remote calls.
export function checkEditorKnowledgeEpoch(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  epoch: KnowledgeEmbeddingEpoch,
  operation: EditorContextOperation,
): void {
  const env = openStoreForDeps(deps);
  try {
    if (knowledgeEmbeddingEpochIsCurrent(deps, env.store, epoch)) return;
    const error = editorScopeChanged(
      deps,
      correlationId,
      operation,
      operation === "context" || operation === "test-generation",
    );
    throw new FilesError(409, error.code, error.message);
  } finally {
    env.close();
  }
}

export type EditorLocalKnowledgeOutcome =
  | {
      readonly kind: "ok";
      readonly epoch: KnowledgeEmbeddingEpoch;
      readonly references: readonly RetrievalReference[];
      readonly noEvidence: boolean;
      readonly reason: string | undefined;
    }
  | { readonly kind: "conflict"; readonly routeResult: RouteResult }
  | { readonly kind: "not-ready"; readonly reason: string; readonly message: string };

// Builds a typed Local Knowledge scope from plain string ids. Exactly one id must be present; the
// connectedAtMs field is irrelevant to retrieval (it is a chat-binding timestamp) so it is zeroed.
export function buildLocalKnowledgeScope(
  capsuleId: string | undefined,
  capsuleSetId: string | undefined,
): ChatLocalKnowledgeScope | undefined {
  if ((capsuleId === undefined) === (capsuleSetId === undefined)) {
    return undefined;
  }
  if (capsuleId !== undefined) {
    return { kind: "capsule", capsuleId: capsuleId as KnowledgeCapsuleId, connectedAtMs: 0 };
  }
  return { kind: "capsule-set", capsuleSetId: capsuleSetId as CapsuleSetId, connectedAtMs: 0 };
}

function staleRetrieval(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  operation: EditorContextOperation | "local-knowledge/retrieve",
): Extract<EditorLocalKnowledgeOutcome, { readonly kind: "not-ready" }> {
  const changed = editorScopeChanged(
    deps,
    correlationId,
    operation,
    operation === "local-knowledge/retrieve",
  );
  return { kind: "not-ready", reason: changed.code, message: changed.message };
}

function scopeFilter(
  scope: ChatLocalKnowledgeScope,
): { readonly capsuleId: KnowledgeCapsuleId } | { readonly capsuleSetId: CapsuleSetId } {
  return scope.kind === "capsule"
    ? { capsuleId: scope.capsuleId }
    : { capsuleSetId: scope.capsuleSetId };
}

function evidenceGuard(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  scope: ChatLocalKnowledgeScope,
  selected: SelectedLocalKnowledgeScope,
  epoch: KnowledgeEmbeddingEpoch,
  signal: AbortSignal,
): () => boolean {
  return (): boolean => {
    const now = selectedCapsulesForScope(scope, store);
    signal.throwIfAborted();
    return (
      knowledgeEmbeddingEpochIsCurrent(deps, store, epoch) &&
      !("status" in now) &&
      isDeepStrictEqual(now.capsules, selected.capsules) &&
      scopeStateFailure(store, now) === undefined
    );
  };
}

interface EditorRanking {
  readonly deps: UiHandlerDeps;
  readonly store: KnowledgeStore;
  readonly selected: SelectedLocalKnowledgeScope;
  readonly limits: ReturnType<typeof currentGroundingLimits>;
  readonly correlationId: string | undefined;
  readonly current: () => boolean;
}

async function rankEditorPassages(
  { deps, store, selected, limits, correlationId, current }: EditorRanking,
  input: Parameters<ReturnType<typeof referenceRerankerForScope>["rerank"]>[0],
): Promise<readonly RetrievalReference[] | undefined> {
  const ranker = referenceRerankerForScope(deps, store, selected, limits, {
    correlationId,
    assertCurrent: () => {
      if (!current()) throw new KnowledgeEmbeddingEpochChanged();
    },
  });
  try {
    return (await ranker.rerank(input)).references;
  } catch (error) {
    if (error instanceof KnowledgeEmbeddingEpochChanged) return undefined;
    throw error;
  }
}

export async function retrieveEditorLocalKnowledge(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  scope: ChatLocalKnowledgeScope,
  queryText: string,
  signal: AbortSignal,
  correlationId: string | undefined,
  operation: EditorContextOperation | "local-knowledge/retrieve" = "local-knowledge/retrieve",
): Promise<EditorLocalKnowledgeOutcome> {
  const selected = selectedCapsulesForScope(scope, store);
  if ("status" in selected) {
    return { kind: "conflict", routeResult: selected };
  }
  const stateFailure = scopeStateFailure(store, selected);
  if (stateFailure !== undefined) {
    return { kind: "not-ready", reason: stateFailure.reason, message: stateFailure.message };
  }
  const epoch = captureScopedKnowledgeEmbeddingEpoch(deps, store);
  const adapter = createEmbeddingAdapter(deps);
  if ("status" in adapter) {
    return { kind: "conflict", routeResult: adapter };
  }
  const current = evidenceGuard(deps, store, scope, selected, epoch, signal);
  const limits = currentGroundingLimits(deps);
  const admission = { deps, store, selected, limits, correlationId, current };
  const query = {
    text: redactString(currentContentRedactor(deps), queryText),
    ...scopeFilter(scope),
  };
  return retrieveAdmittedEvidence(admission, { epoch, adapter, query, signal, operation });
}

interface EditorSearch {
  readonly epoch: KnowledgeEmbeddingEpoch;
  readonly adapter: Parameters<typeof runLocalKnowledgeRetrieval>[0]["embeddingAdapter"];
  readonly query: Omit<Parameters<typeof runLocalKnowledgeRetrieval>[1], "topK">;
  readonly signal: AbortSignal;
  readonly operation: EditorContextOperation | "local-knowledge/retrieve";
}

async function retrieveAdmittedEvidence(
  admission: EditorRanking,
  { epoch, adapter, query, signal, operation }: EditorSearch,
): Promise<EditorLocalKnowledgeOutcome> {
  const { deps, store, limits, correlationId, current } = admission;
  // Context packs rank all admitted sources together after applying their byte budget.
  const standalone = operation === "local-knowledge/retrieve";
  const retrieval = await runLocalKnowledgeRetrieval(
    {
      store,
      embeddingAdapter: adapter,
      signal,
      ...epoch.searchOptions,
      ...(correlationId === undefined ? {} : { logContext: { correlationId } }),
    },
    {
      ...query,
      topK: standalone ? LOCAL_KNOWLEDGE_RETRIEVAL_CANDIDATES : limits.maxPromptReferences,
    },
  );
  // Scope and model identity can change during either provider request.
  if (!current()) return staleRetrieval(deps, correlationId, operation);
  const references =
    standalone && retrieval.references.length > 0
      ? await rankEditorPassages(admission, {
          query: { conversationId: correlationIdOrUnknown(correlationId), ...query },
          references: retrieval.references,
          signal,
        })
      : retrieval.references;
  if (references === undefined || !current()) return staleRetrieval(deps, correlationId, operation);
  return {
    kind: "ok",
    epoch,
    references,
    noEvidence: retrieval.noEvidence,
    reason: retrieval.reason,
  };
}
