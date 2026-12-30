import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  ChatLocalKnowledgeScope,
  DesktopChatSourceRef,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ConnectedContextPack } from "@oscharko-dev/keiko-contracts/connected-context";
import { chatModelStatusKey } from "./chat-buffered-model-status.js";
import {
  bindSourceDeliveryReporter,
  keepSourceDelivery,
  setFollowUpSearch,
  type SourceDeliveryReporter,
} from "./chat-source-delivery-store.js";
import { correlationIdOrUnknown } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { getServerLogger } from "./observability/index.js";
import { bindDepsRoot } from "./request-deps-root.js";
import type { RouteContext } from "./routes.js";

// A grounded answer returns only when it ends, while its sources are read before and during it. The
// window polls what each source delivered so far, under the random status key of its request, and
// moves the connection of that source. Nothing is recorded that a search did not return.

const SOURCE_DELIVERED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "search.grounded.source-delivered",
  category: "search",
  owner: "keiko-server",
  emitter: "chat-source-delivery.recordSourceDelivery",
  fields: {
    sourceKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["folder", "capsule", "capsule-set"],
    },
    passages: { type: "integer", dataClass: "count", required: true },
    sequence: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["connected-context-retrieval"],
  proofIds: ["search.grounded.source-delivered.line"],
  releaseImpact: "patch",
});

export type { SourceDeliveryReporter };

/** Reports a connected folder's or file selection's pack; a pack without excerpts delivered nothing. */
export function folderDeliveryObserver(
  deps: Pick<UiHandlerDeps, "sourceDelivery"> | undefined,
): ((pack: ConnectedContextPack) => void) | undefined {
  const report = deps?.sourceDelivery;
  if (report === undefined) return undefined;
  return (pack): void => {
    const passages = pack.files.reduce((sum, file) => sum + file.excerpts.length, 0);
    const { workspaceRoot: root, relativePaths } = pack.scope;
    if (passages > 0) report({ kind: "folder", root, relativePaths }, passages);
  };
}

export function knowledgeSourceRef(scope: ChatLocalKnowledgeScope): DesktopChatSourceRef {
  return scope.kind === "capsule"
    ? { kind: "capsule", id: scope.capsuleId }
    : { kind: "capsule-set", id: scope.capsuleSetId };
}

/** Reports what the search of a pod or pod set returned. */
export function reportKnowledgeDelivery(
  deps: Pick<UiHandlerDeps, "sourceDelivery">,
  source: DesktopChatSourceRef,
  passages: number,
): void {
  if (passages > 0) deps.sourceDelivery?.(source, passages);
}

export function recordSourceDelivery(
  owner: object,
  statusKey: string,
  correlationId: string | undefined,
  source: DesktopChatSourceRef,
  passages: number,
): void {
  const sequence = keepSourceDelivery(owner, statusKey, source, passages);
  getServerLogger().info(
    activityLogEvent(
      SOURCE_DELIVERED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        sourceKind: source.kind,
        passages,
        sequence,
        completeness: "complete",
        loss: "none",
      },
    ),
  );
}

/** The deps of a buffered request that named a status key report its searches under that key. */
export function withSourceDeliveryRequest(
  deps: UiHandlerDeps,
  ctx: Pick<RouteContext, "req" | "correlationId">,
): UiHandlerDeps {
  const statusKey = chatModelStatusKey(ctx.req);
  if (statusKey === undefined) return deps;
  const sourceDelivery: SourceDeliveryReporter = Object.assign(
    (source: DesktopChatSourceRef, passages: number): void => {
      recordSourceDelivery(deps.store, statusKey, ctx.correlationId, source, passages);
    },
    {
      followUpSearch: (active: boolean): void => {
        setFollowUpSearch(deps.store, statusKey, active);
      },
    },
  );
  if (ctx.correlationId !== undefined)
    bindSourceDeliveryReporter(ctx.correlationId, sourceDelivery);
  return bindDepsRoot({ ...deps, sourceDelivery }, deps);
}
