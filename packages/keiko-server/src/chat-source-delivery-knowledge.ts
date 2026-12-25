import type { KnowledgeStore } from "@oscharko-dev/keiko-local-knowledge";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  sourceDeliveryReporter,
  type SourceDeliveryReporter,
} from "./chat-source-delivery-store.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  admittedKnowledgeDocumentInventory,
  admittedKnowledgeDocumentScopes,
  chatKnowledgeScopes,
  type RequirementScopeQuery,
  type ScopedKnowledgeDocument,
} from "./requirement-inventory.js";

// What a tool call of the model returned from the Chat's Knowledge Pods, reported per connected
// Pod or Pod set so that only the connection of the source that was read moves.

interface ToolReader {
  readonly chatId: string;
  readonly correlationId?: string | undefined;
}

// One entry per passage whose text the result carries, named by its document. A list of names, a
// withheld passage and a review served from its cache deliver nothing.
function deliveredDocumentScopes(data: CatalogJsonObject): readonly string[] {
  if (data.view === "review") {
    const coverage = data.coverage as CatalogJsonObject | undefined;
    const scope = coverage?.cached === false ? coverage.documentScope : undefined;
    return typeof scope === "string" ? [scope] : [];
  }
  const items = (Array.isArray(data.items) ? data.items : []) as readonly CatalogJsonObject[];
  return items.flatMap((item) => {
    const text = item.text ?? item.statement;
    const scope = item.documentScope ?? data.documentScope;
    const carried = typeof text === "string" && text !== "" && item.sourceUnavailable !== true;
    return carried && typeof scope === "string" ? [scope] : [];
  });
}

function sourceRef(
  query: RequirementScopeQuery,
): { readonly kind: "capsule" | "capsule-set"; readonly id: string } | undefined {
  if (query.capsuleSetId !== undefined) return { kind: "capsule-set", id: query.capsuleSetId };
  return query.capsuleId === undefined ? undefined : { kind: "capsule", id: query.capsuleId };
}

function reportPerSource(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  reader: ToolReader,
  returned: readonly string[],
  report: SourceDeliveryReporter,
  known: readonly ScopedKnowledgeDocument[] | undefined,
): void {
  const queries = chatKnowledgeScopes(deps.store.findChatById(reader.chatId));
  const documents = known ?? admittedKnowledgeDocumentInventory(store, queries).documents;
  const capsuleOf = new Map(
    documents.map((document) => [document.documentScope, document.capsuleId]),
  );
  for (const query of queries) {
    const source = sourceRef(query);
    const capsuleIds = new Set(
      admittedKnowledgeDocumentScopes(store, [query]).scopes.flatMap((scope) => scope.capsuleIds),
    );
    const passages = returned.filter((scope) => {
      const capsuleId = capsuleOf.get(scope);
      return capsuleId !== undefined && capsuleIds.has(capsuleId);
    }).length;
    if (source !== undefined && passages > 0) report(source, passages);
  }
}

/** Reports what a successful read gave the model; a Coding run has no Chat window to move. */
export function reportKnowledgeToolDelivery(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  reader: ToolReader,
  data: CatalogJsonObject,
  documents?: readonly ScopedKnowledgeDocument[],
): void {
  const report = sourceDeliveryReporter(reader.correlationId);
  if (report === undefined || data.outcome === "failed") return;
  const returned = deliveredDocumentScopes(data);
  if (returned.length === 0) return;
  // The line's movement is a display: its failure never fails the read.
  try {
    reportPerSource(deps, store, reader, returned, report, documents);
  } catch (error) {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: correlationIdOrUnknown(reader.correlationId),
        operation: "chat.source-delivery.report",
        source: "chat-source-delivery-knowledge",
        error,
        redact: () => "server-operation-failed",
      }),
    );
  }
}
