import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  ChatLocalKnowledgeScope,
  DesktopChatSourceDelivery,
  DesktopChatSourceDeliveryView,
  DesktopChatSourceRef,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ConnectedContextPack } from "@oscharko-dev/keiko-contracts/connected-context";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { chatModelStatusKey } from "./chat-buffered-model-status.js";
import { correlationIdOrUnknown } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { getServerLogger } from "./observability/index.js";
import { bindDepsRoot } from "./request-deps-root.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

// A grounded answer returns only when it ends, while its sources are searched at the start. The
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

export type SourceDeliveryReporter = (source: DesktopChatSourceRef, passages: number) => void;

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

// Bounds what one store holds: the oldest request goes first, and a request keeps its newest
// deliveries. A window that polls late misses only movement, never content.
const MAX_REQUESTS = 64;
const MAX_DELIVERIES_PER_REQUEST = 64;

interface RequestDeliveries {
  sequence: number;
  readonly deliveries: DesktopChatSourceDelivery[];
}

const requestsByOwner = new WeakMap<object, Map<string, RequestDeliveries>>();

function requestDeliveries(owner: object, statusKey: string): RequestDeliveries {
  const requests = requestsByOwner.get(owner) ?? new Map<string, RequestDeliveries>();
  requestsByOwner.set(owner, requests);
  const existing = requests.get(statusKey);
  if (existing !== undefined) return existing;
  const oldest = requests.keys().next().value;
  if (requests.size >= MAX_REQUESTS && oldest !== undefined) requests.delete(oldest);
  const created: RequestDeliveries = { sequence: 0, deliveries: [] };
  requests.set(statusKey, created);
  return created;
}

export function recordSourceDelivery(
  owner: object,
  statusKey: string,
  correlationId: string | undefined,
  source: DesktopChatSourceRef,
  passages: number,
): void {
  const entry = requestDeliveries(owner, statusKey);
  entry.sequence += 1;
  entry.deliveries.push({ sequence: entry.sequence, source, passages });
  if (entry.deliveries.length > MAX_DELIVERIES_PER_REQUEST) entry.deliveries.shift();
  getServerLogger().info(
    activityLogEvent(
      SOURCE_DELIVERED_OPERATION,
      { correlationId: correlationIdOrUnknown(correlationId) },
      {
        sourceKind: source.kind,
        passages,
        sequence: entry.sequence,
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
  const sourceDelivery: SourceDeliveryReporter = (source, passages): void => {
    recordSourceDelivery(deps.store, statusKey, ctx.correlationId, source, passages);
  };
  return bindDepsRoot({ ...deps, sourceDelivery }, deps);
}

export function readSourceDeliveries(
  owner: object,
  statusKey: string,
): DesktopChatSourceDeliveryView {
  return { deliveries: [...(requestsByOwner.get(owner)?.get(statusKey)?.deliveries ?? [])] };
}

/** `GET /api/desktop/chat/source-delivery?statusKey=` for the app session's own Chat window. */
export function handleReadDesktopChatSourceDelivery(
  ctx: RouteContext,
  deps: Pick<UiHandlerDeps, "store" | "codingAppSessionChannel">,
): RouteResult {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return { status: 404, body: errorBody("NOT_FOUND", "Chat not found.") };
  const statusKey = ctx.url.searchParams.get("statusKey");
  if (statusKey === null)
    return { status: 400, body: errorBody("BAD_REQUEST", "Provide the request's status key.") };
  return { status: 200, body: readSourceDeliveries(deps.store, statusKey) };
}
