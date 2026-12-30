import type { IncomingMessage } from "node:http";
import type { DesktopChatModelStatusView } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { GatewayRetryObserver } from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { chatModelWaitTrace, type ChatModelWaitPolicy } from "./chat-model-wait.js";
import { followUpSearchActive, readSourceDeliveries } from "./chat-source-delivery-store.js";
import type { UiHandlerDeps } from "./deps.js";
import { errorBody } from "./route-error.js";
import { withMarkdownSkillRequestAuthority } from "./markdown-skill-authority.js";
import { bindDepsRoot, bindDerivedFrom } from "./request-deps-root.js";
import type { RouteContext, RouteResult } from "./routes.js";

// A buffered Chat send, regeneration or knowledge-grounded answer returns only when it ends, so
// the Chat window cannot hear the gateway's outage on the request itself (Codex review
// 2026-12-12). The request carries a random status key the window made for it; while the request
// waits through an outage the key is recorded here, and the window reads it while the request is
// open. Keyed by the request, never by its chat, so a second request queued for the same chat
// never shows a predecessor's retry (Codex review #11). Owned by the store, so a disposed set of
// handler deps takes its states along.
// Counts the model ports of each request that wait through an outage right now: one request can
// resolve several (a synthesis and its repair, a compaction summary), and one port's settle must
// not clear another's retry.
const retryingRequests = new WeakMap<object, Map<string, number>>();

/** The header a buffered Chat request names its status key in. */
export const CHAT_MODEL_STATUS_KEY_HEADER = "x-keiko-chat-status-key";

// A random token of the window's own making (a UUID); anything else is ignored.
const STATUS_KEY = /^[A-Za-z0-9-]{16,64}$/;

// Bounds the retrying keys one store holds even if a call never settles: the oldest goes first.
const MAX_RETRYING_REQUESTS = 256;

function retryingFor(owner: object): Map<string, number> {
  let keys = retryingRequests.get(owner);
  if (keys === undefined) {
    keys = new Map();
    retryingRequests.set(owner, keys);
  }
  return keys;
}

function markRetrying(keys: Map<string, number>, statusKey: string): void {
  const ports = keys.get(statusKey);
  if (ports !== undefined) {
    keys.set(statusKey, ports + 1);
    return;
  }
  if (keys.size >= MAX_RETRYING_REQUESTS) {
    const oldest = keys.keys().next().value;
    if (oldest !== undefined) keys.delete(oldest);
  }
  keys.set(statusKey, 1);
}

function clearRetrying(keys: Map<string, number>, statusKey: string): void {
  const ports = keys.get(statusKey);
  if (ports === undefined) return;
  if (ports <= 1) keys.delete(statusKey);
  else keys.set(statusKey, ports - 1);
}

/** The request's status key, when it names a valid one. */
export function chatModelStatusKey(request: IncomingMessage): string | undefined {
  // A request without parsed headers (a handler's in-process caller) names no key.
  const headers = request.headers as IncomingMessage["headers"] | undefined;
  const value = headers?.[CHAT_MODEL_STATUS_KEY_HEADER];
  return typeof value === "string" && STATUS_KEY.test(value) ? value : undefined;
}

/**
 * The buffered request's ear on the gateway: the same `chat.stream.model-status` evidence a
 * streamed turn records, with `delivery: "polled-status"`, stored under the request's key instead
 * of written to a stream. A settled call always ends the request's retrying state, answered or not.
 */
export function bufferedChatModelStatusObserver(
  owner: object,
  statusKey: string,
  correlationId: string | undefined,
): GatewayRetryObserver {
  const keys = retryingFor(owner);
  let counted = false;
  const release = (): void => {
    if (!counted) return;
    counted = false;
    clearRetrying(keys, statusKey);
  };
  const trace = chatModelWaitTrace(
    (state): boolean => {
      if (state !== "retrying") release();
      else if (!counted) {
        counted = true;
        markRetrying(keys, statusKey);
      }
      return true;
    },
    correlationId,
    "polled-status",
  );
  const observer = trace.policy.retryObserver;
  return (notice): void => {
    try {
      observer?.(notice);
    } finally {
      if (notice.kind === "settled") release();
    }
  };
}

/** Lets every call of a buffered Chat turn's model port report into the chat's status. */
export function withBufferedChatModelStatus(
  model: ModelPort,
  owner: object,
  statusKey: string,
  correlationId: string | undefined,
): ModelPort {
  const observed = <R extends { readonly retryObserver?: GatewayRetryObserver | undefined }>(
    request: R,
  ): R => {
    // One observer per call: a port can run several calls at once (entailment verification), and
    // each call's settle must release only its own retry, never a parallel call's.
    const ours = bufferedChatModelStatusObserver(owner, statusKey, correlationId);
    const theirs = request.retryObserver;
    return {
      ...request,
      retryObserver:
        theirs === undefined
          ? ours
          : (notice): void => {
              try {
                theirs(notice);
              } finally {
                ours(notice);
              }
            },
    };
  };
  const { callStream } = model;
  return {
    call: (request, signal) => model.call(observed(request), signal),
    ...(callStream === undefined
      ? {}
      : {
          callStream: (request, signal) => callStream.call(model, observed(request), signal),
        }),
  };
}

/**
 * The request's deps with every model port it resolves reporting into the request's status, when
 * the window named a status key. Buffered sends, regenerations and every knowledge-grounded answer
 * resolve their model through `modelPortFactory`, so this one attachment covers them all.
 */
export function withBufferedChatModelStatusRequest(
  deps: UiHandlerDeps,
  request: IncomingMessage,
  correlationId: string | undefined,
): UiHandlerDeps {
  const statusKey = chatModelStatusKey(request);
  // Without a key (a streamed client, an older window) the request keeps its deps unchanged.
  if (statusKey === undefined) return deps;
  const factory = deps.modelPortFactory;
  return bindDepsRoot(
    {
      ...deps,
      // Marked as derived from the graph's factory, so caches the graph shares across requests
      // (the compaction summary's in-flight claim) still see the same factory.
      modelPortFactory: bindDerivedFrom((modelId: string): ModelPort | undefined => {
        const model = factory(modelId);
        return model === undefined
          ? undefined
          : withBufferedChatModelStatus(model, deps.store, statusKey, correlationId);
      }, factory),
    },
    deps,
  );
}

/**
 * The wait policy of a buffered Chat call that reaches the gateway directly rather than through a
 * model port (the Git-connected change description): the outage window, plus the request's status
 * when the window named a key.
 */
export function bufferedChatWaitPolicy(
  deps: Pick<UiHandlerDeps, "store">,
  request: IncomingMessage,
  correlationId: string | undefined,
): ChatModelWaitPolicy {
  const statusKey = chatModelStatusKey(request);
  return {
    outagePolicy: "outage-window",
    ...(statusKey === undefined
      ? {}
      : { retryObserver: bufferedChatModelStatusObserver(deps.store, statusKey, correlationId) }),
  };
}

/** A buffered Chat request's deps: its Markdown-skill authority and its model status. */
export function bufferedChatRequestDeps(ctx: RouteContext, deps: UiHandlerDeps): UiHandlerDeps {
  return withBufferedChatModelStatusRequest(
    withMarkdownSkillRequestAuthority(deps, ctx.req),
    ctx.req,
    ctx.correlationId,
  );
}

export function readBufferedChatModelStatus(
  owner: object,
  statusKey: string,
): DesktopChatModelStatusView {
  return {
    state: retryingRequests.get(owner)?.has(statusKey) === true ? "retrying" : "waiting",
    ...(followUpSearchActive(owner, statusKey) ? { searchingAgain: true } : {}),
  };
}

/** `GET /api/desktop/chat/model-status?statusKey=` for the app session's own Chat window. */
export function handleReadDesktopChatModelStatus(
  ctx: RouteContext,
  deps: Pick<UiHandlerDeps, "store" | "codingAppSessionChannel">,
): RouteResult {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return { status: 404, body: errorBody("NOT_FOUND", "Chat not found.") };
  const statusKey = ctx.url.searchParams.get("statusKey");
  if (statusKey === null || !STATUS_KEY.test(statusKey))
    return { status: 400, body: errorBody("BAD_REQUEST", "Provide the request's status key.") };
  const deliveries = readSourceDeliveries(deps.store, statusKey);
  return {
    status: 200,
    body: {
      ...readBufferedChatModelStatus(deps.store, statusKey),
      ...(deliveries.length === 0 ? {} : { deliveries }),
    },
  };
}
