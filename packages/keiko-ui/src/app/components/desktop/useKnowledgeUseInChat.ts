"use client";

// "Use in chat" from the Knowledge Pods overview: a NEW chat window with the pod as its knowledge
// source, built only from the workspace's existing parts. The chat opens through the ordinary
// window API (the parallel-session limit refuses it and shows its notice), the pod becomes a
// connector node, and once the new chat holds its conversation the node is connected to it through
// `api.connect`, which binds the pod exactly as a drawn connection does. Nothing is bound to a chat
// the person did not just open.

import { useEffect, useRef, type RefObject } from "react";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  isLocalKnowledgeUseInChatDetail,
  LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT,
  type LocalKnowledgeConnectorDragPayload,
} from "@/app/local-knowledge/connector-drag";
import { takeHeldUseInChat } from "@/app/local-knowledge/use-in-chat-request";
import type { WorkspaceApi } from "./hooks/useWorkspace.types";
import type { AppWindow } from "./windows/types";

interface PendingConnection {
  readonly nodeId: string;
  readonly chatWindowId: string;
  readonly correlationId: string;
}

export interface KnowledgeUseInChatPorts {
  readonly wins: readonly AppWindow[] | null;
  /** The window actions commit here before React publishes the next window list. */
  readonly currentWindowStack: WorkspaceApi["currentWindowStack"];
  readonly connect: WorkspaceApi["connect"];
  /** Opens a new chat window and returns its id, or null when it was refused. */
  readonly openChat: (() => string | null) | undefined;
  /** Places the pod on the canvas as a connector node and returns its id. */
  readonly placeNode: (payload: LocalKnowledgeConnectorDragPayload) => string | null;
}

function chatConversationReady(chat: AppWindow): boolean {
  const chatId = chat.cfg["chatId"];
  return typeof chatId === "string" && chatId.length > 0;
}

/** Connects the node once the new chat holds its conversation; true when the wait is over. */
function settle(
  pending: PendingConnection,
  wins: readonly AppWindow[],
  liveWindowIds: ReadonlySet<string>,
  connect: KnowledgeUseInChatPorts["connect"],
  shouldFocus: () => boolean,
): boolean {
  if (!liveWindowIds.has(pending.chatWindowId) || !liveWindowIds.has(pending.nodeId)) {
    reportClientDiagnostic("Knowledge Pod use in chat ended: a window was closed first.", {
      correlationId: pending.correlationId,
    });
    return true;
  }
  const chat = wins.find((win) => win.id === pending.chatWindowId);
  if (chat === undefined || !chatConversationReady(chat)) return false;
  // The server records the connection (`chat.scope.update`), and one that this window refuses is named
  // in its notice; here only a handoff that ended early is reported.
  connect(pending.nodeId, pending.chatWindowId, shouldFocus);
  return true;
}

function discardResetHandoffs(pending: Map<string, PendingConnection>): void {
  for (const { correlationId } of pending.values()) {
    reportClientDiagnostic("Knowledge Pod use in chat ended: the workspace was reset.", {
      correlationId,
    });
  }
  pending.clear();
}

function useKnowledgeFocusOwner(): RefObject<string | null> {
  const focusOwner = useRef<string | null>(null);
  useEffect(() => {
    const lifetime = new AbortController();
    const relinquishFocus = (): void => {
      focusOwner.current = null;
    };
    const capture = { capture: true, signal: lifetime.signal };
    document.addEventListener("pointerdown", relinquishFocus, capture);
    document.addEventListener("keydown", relinquishFocus, capture);
    window.addEventListener("blur", relinquishFocus, { signal: lifetime.signal });
    return (): void => {
      relinquishFocus();
      lifetime.abort();
    };
  }, []);
  return focusOwner;
}

function answerUseInChatRequests(
  answer: (payload: LocalKnowledgeConnectorDragPayload) => void,
): () => void {
  const handle = (event: Event): void => {
    if (!(event instanceof CustomEvent) || !isLocalKnowledgeUseInChatDetail(event.detail)) return;
    event.preventDefault();
    answer(event.detail.payload);
  };
  window.addEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, handle);
  // Clicks made while this bridge was still loading were held for it.
  takeHeldUseInChat().forEach(answer);
  return (): void => {
    window.removeEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, handle);
  };
}

export function useKnowledgeUseInChat({
  wins,
  currentWindowStack,
  connect,
  openChat,
  placeNode,
}: KnowledgeUseInChatPorts): void {
  const pending = useRef(new Map<string, PendingConnection>());
  const focusOwner = useKnowledgeFocusOwner();

  useEffect(() => {
    if (openChat === undefined) return;
    const answer = (payload: LocalKnowledgeConnectorDragPayload): void => {
      // A refused chat (parallel-session limit) leaves the canvas as it was: the notice explains.
      const chatWindowId = openChat();
      focusOwner.current = chatWindowId;
      if (chatWindowId === null) return;
      const correlationId = newClientCorrelationId();
      const nodeId = placeNode(payload);
      if (nodeId === null) {
        reportClientDiagnostic("Knowledge Pod use in chat could not place the pod.", {
          correlationId,
        });
        return;
      }
      pending.current.set(chatWindowId, { nodeId, chatWindowId, correlationId });
    };
    return answerUseInChatRequests(answer);
  }, [focusOwner, openChat, placeNode]);

  useEffect(() => {
    if (wins === null) {
      focusOwner.current = null;
      discardResetHandoffs(pending.current);
      return;
    }
    if (pending.current.size === 0) return;
    const liveWindowIds = new Set(currentWindowStack?.() ?? wins.map((win) => win.id));
    for (const [chatWindowId, current] of pending.current) {
      // The acknowledgement can come back after another activation, even if this bind starts first.
      if (
        settle(current, wins, liveWindowIds, connect, () => focusOwner.current === chatWindowId)
      ) {
        pending.current.delete(chatWindowId);
      }
    }
  }, [focusOwner, wins, currentWindowStack, connect]);
}

/** Mounts the "Use in chat" bridge; the workspace loads it lazily, outside the first-load bundle. */
export function KnowledgeUseInChatBridge(props: KnowledgeUseInChatPorts): null {
  useKnowledgeUseInChat(props);
  return null;
}
