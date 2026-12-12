import type { DesktopChatModelStatusView } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { GatewayRetryObserver } from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { chatModelWaitTrace } from "./chat-model-wait.js";
import type { UiHandlerDeps } from "./deps.js";
import { errorBody } from "./route-error.js";
import type { RouteContext, RouteResult } from "./routes.js";

// A buffered Chat send or regeneration answers only when it ends, so the Chat window cannot hear
// the gateway's outage on the request itself (Codex review 2026-12-12). The turn records whether
// it is waiting through an outage here, keyed by its chat, and the window reads it while the
// request is open. Owned by the store, so a disposed set of handler deps takes its states along.
const retryingChats = new WeakMap<object, Set<string>>();

const MAX_CHAT_ID_LENGTH = 200;

function retryingFor(owner: object): Set<string> {
  let chats = retryingChats.get(owner);
  if (chats === undefined) {
    chats = new Set();
    retryingChats.set(owner, chats);
  }
  return chats;
}

/**
 * The buffered turn's ear on the gateway: the same `chat.stream.model-status` evidence a streamed
 * turn records, written to the chat's status instead of a stream frame. A settled call always ends
 * the chat's retrying state, answered or not.
 */
export function bufferedChatModelStatusObserver(
  owner: object,
  chatId: string,
  correlationId: string | undefined,
): GatewayRetryObserver {
  const chats = retryingFor(owner);
  chats.delete(chatId);
  const trace = chatModelWaitTrace((state): boolean => {
    if (state === "retrying") chats.add(chatId);
    else chats.delete(chatId);
    return true;
  }, correlationId);
  const observer = trace.policy.retryObserver;
  return (notice): void => {
    try {
      observer?.(notice);
    } finally {
      if (notice.kind === "settled") chats.delete(chatId);
    }
  };
}

/** Lets every call of a buffered Chat turn's model port report into the chat's status. */
export function withBufferedChatModelStatus(
  model: ModelPort,
  owner: object,
  chatId: string,
  correlationId: string | undefined,
): ModelPort {
  const ours = bufferedChatModelStatusObserver(owner, chatId, correlationId);
  const observed = <R extends { readonly retryObserver?: GatewayRetryObserver | undefined }>(
    request: R,
  ): R => {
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

export function readBufferedChatModelStatus(
  owner: object,
  chatId: string,
): DesktopChatModelStatusView {
  return { state: retryingChats.get(owner)?.has(chatId) === true ? "retrying" : "waiting" };
}

/** `GET /api/desktop/chat/model-status?chatId=` for the app session's own Chat window. */
export function handleReadDesktopChatModelStatus(
  ctx: RouteContext,
  deps: Pick<UiHandlerDeps, "store" | "codingAppSessionChannel">,
): RouteResult {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return { status: 404, body: errorBody("NOT_FOUND", "Chat not found.") };
  const chatId = ctx.url.searchParams.get("chatId");
  if (chatId === null || chatId.length === 0 || chatId.length > MAX_CHAT_ID_LENGTH)
    return { status: 400, body: errorBody("BAD_REQUEST", "Provide the chat id.") };
  return { status: 200, body: readBufferedChatModelStatus(deps.store, chatId) };
}
