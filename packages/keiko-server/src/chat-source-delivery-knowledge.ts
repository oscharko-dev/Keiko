import type { KnowledgeStore } from "@oscharko-dev/keiko-local-knowledge";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { sourceDeliveryReporter } from "./chat-source-delivery-store.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  admittedKnowledgeDocumentInventory,
  admittedKnowledgeDocumentScopes,
  chatKnowledgeScopes,
  type RequirementScopeQuery,
} from "./requirement-inventory.js";

// What a tool call of the model returned from the Chat's Knowledge Pods, reported per connected
// Pod or Pod set so that only the connection of the source that was read moves.

interface ToolReader {
  readonly chatId: string;
  readonly correlationId?: string | undefined;
}

// The documents whose text a result carries: one per item, or the one document the result is of.
function returnedDocumentScopes(data: CatalogJsonObject): readonly string[] {
  const items = Array.isArray(data.items) ? data.items : [];
  const scopes = items.flatMap((item) => {
    const scope = (item as CatalogJsonObject | null)?.documentScope;
    return typeof scope === "string" ? [scope] : [];
  });
  if (scopes.length > 0 || typeof data.documentScope !== "string") return scopes;
  return Array.from({ length: Math.max(1, items.length) }, () => data.documentScope as string);
}

function sourceRef(
  query: RequirementScopeQuery,
): { readonly kind: "capsule" | "capsule-set"; readonly id: string } | undefined {
  if (query.capsuleSetId !== undefined) return { kind: "capsule-set", id: query.capsuleSetId };
  return query.capsuleId === undefined ? undefined : { kind: "capsule", id: query.capsuleId };
}

/** Reports what a successful read gave the model; a Coding run has no Chat window to move. */
export function reportKnowledgeToolDelivery(
  deps: UiHandlerDeps,
  store: KnowledgeStore,
  reader: ToolReader,
  data: CatalogJsonObject,
): void {
  const report = sourceDeliveryReporter(reader.correlationId);
  if (report === undefined || data.outcome === "failed") return;
  const returned = returnedDocumentScopes(data);
  if (returned.length === 0) return;
  const queries = chatKnowledgeScopes(deps.store.findChatById(reader.chatId));
  const capsuleOf = new Map(
    admittedKnowledgeDocumentInventory(store, queries).documents.map((document) => [
      document.documentScope,
      document.capsuleId,
    ]),
  );
  for (const query of queries) {
    const source = sourceRef(query);
    const capsuleIds = admittedKnowledgeDocumentScopes(store, [query]).scopes.flatMap(
      (scope) => scope.capsuleIds,
    );
    const passages = returned.filter((scope) => {
      const capsuleId = capsuleOf.get(scope);
      return capsuleId !== undefined && capsuleIds.includes(capsuleId);
    }).length;
    if (source !== undefined && passages > 0) report(source, passages);
  }
}
