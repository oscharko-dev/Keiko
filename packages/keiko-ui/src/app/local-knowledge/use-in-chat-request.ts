// "Use in chat" from the side that asks. Kept apart from the drag contract, which the workspace
// loads with its first page (`check:editor-bundle-size`); only Knowledge Pods surfaces ask.
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT,
  type LocalKnowledgeConnectorDragPayload,
  type LocalKnowledgeUseInChatDetail,
} from "./connector-drag";

// Requests no listener has accepted yet: the bridge that answers them loads after the workspace, so
// a click in a restored Pods window can come first. The bridge takes them when it starts listening.
interface HeldRequest {
  readonly payload: LocalKnowledgeConnectorDragPayload;
  readonly at: number;
  readonly correlationId: string;
}
let heldUseInChat: readonly HeldRequest[] = [];
let expiryTimer: number | undefined;
/** A person who waited longer has moved on: a chat that opens by itself then only surprises. */
export const USE_IN_CHAT_HOLD_MS = 30_000;

// A failed import may leave no future click or mount to inspect the queue.
function scheduleExpiry(): void {
  const oldest = heldUseInChat[0];
  if (oldest === undefined || expiryTimer !== undefined) return;
  const remaining = oldest.at + USE_IN_CHAT_HOLD_MS - performance.now();
  expiryTimer = window.setTimeout(
    () => {
      expiryTimer = undefined;
      liveRequests();
      scheduleExpiry();
    },
    Math.max(0, Math.ceil(remaining)),
  );
}

/** Drops what waited too long, and says so: a click that did nothing must be explainable. */
function liveRequests(): readonly HeldRequest[] {
  const live = heldUseInChat.filter(({ at }) => performance.now() - at < USE_IN_CHAT_HOLD_MS);
  for (const { correlationId } of heldUseInChat.filter((request) => !live.includes(request)))
    reportClientDiagnostic(
      "Knowledge Pod use in chat expired before the workspace bridge loaded.",
      {
        correlationId,
        errorKind: "timeout",
      },
    );
  heldUseInChat = live;
  return live;
}

function holdUseInChat(payload: LocalKnowledgeConnectorDragPayload): void {
  // An impatient second click on the same pod asks for the same chat.
  const held = liveRequests();
  if (held.some((other) => other.payload.kind === payload.kind && other.payload.id === payload.id))
    return;
  const correlationId = newClientCorrelationId();
  heldUseInChat = [...held, { payload, at: performance.now(), correlationId }];
  scheduleExpiry();
  reportClientDiagnostic("Knowledge Pod use in chat waits for the workspace bridge to load.", {
    correlationId,
  });
}

/** The held requests, once: the bridge calls this as soon as it can answer. */
export function takeHeldUseInChat(): readonly LocalKnowledgeConnectorDragPayload[] {
  const held = liveRequests();
  window.clearTimeout(expiryTimer);
  expiryTimer = undefined;
  heldUseInChat = [];
  return held.map(({ payload }) => payload);
}

/**
 * False when no workspace is there to answer (the standalone Knowledge Pods page). The bridge
 * accepts a request by cancelling its event; without that acceptance the request is held for it.
 */
export function dispatchUseInChat(payload: LocalKnowledgeConnectorDragPayload): boolean {
  if (!(document.querySelector("main.workspace") instanceof HTMLElement)) return false;
  const detail: LocalKnowledgeUseInChatDetail = { payload };
  const unanswered = window.dispatchEvent(
    new CustomEvent(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, { detail, cancelable: true }),
  );
  if (unanswered) holdUseInChat(payload);
  return true;
}
