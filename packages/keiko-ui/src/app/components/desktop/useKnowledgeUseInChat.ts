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
import type { WorkspaceApi } from "./hooks/useWorkspace.types";
import type { AppWindow } from "./windows/types";

interface PendingConnection {
  readonly nodeId: string;
  readonly chatWindowId: string;
  readonly correlationId: string;
  /** Both windows were seen in the workspace; a later absence means one was closed. */
  seen: boolean;
}

export interface KnowledgeUseInChatPorts {
  readonly wins: readonly AppWindow[] | null;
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
  connect: KnowledgeUseInChatPorts["connect"],
  shouldFocus: () => boolean,
): boolean {
  const chat = wins.find((win) => win.id === pending.chatWindowId);
  const node = wins.find((win) => win.id === pending.nodeId);
  if (chat === undefined || node === undefined) {
    if (!pending.seen) return false;
    reportClientDiagnostic("Knowledge Pod use in chat ended: a window was closed first.", {
      correlationId: pending.correlationId,
    });
    return true;
  }
  pending.seen = true;
  if (!chatConversationReady(chat)) return false;
  connect(pending.nodeId, pending.chatWindowId, shouldFocus);
  return true;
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

export function useKnowledgeUseInChat({
  wins,
  connect,
  openChat,
  placeNode,
}: KnowledgeUseInChatPorts): void {
  const pending = useRef(new Map<string, PendingConnection>());
  const focusOwner = useKnowledgeFocusOwner();

  useEffect(() => {
    const handle = (event: Event): void => {
      if (!(event instanceof CustomEvent) || openChat === undefined) return;
      if (!isLocalKnowledgeUseInChatDetail(event.detail)) return;
      // A refused chat (parallel-session limit) leaves the canvas as it was: the notice explains.
      const chatWindowId = openChat();
      focusOwner.current = chatWindowId;
      if (chatWindowId === null) return;
      const correlationId = newClientCorrelationId();
      const nodeId = placeNode(event.detail.payload);
      if (nodeId === null) {
        reportClientDiagnostic("Knowledge Pod use in chat could not place the pod.", {
          correlationId,
        });
        return;
      }
      pending.current.set(chatWindowId, { nodeId, chatWindowId, correlationId, seen: false });
    };
    window.addEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, handle);
    return (): void => {
      window.removeEventListener(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, handle);
    };
  }, [focusOwner, openChat, placeNode]);

  useEffect(() => {
    if (wins === null) return;
    for (const [chatWindowId, current] of pending.current) {
      // The acknowledgement can come back after another activation, even if this bind starts first.
      if (settle(current, wins, connect, () => focusOwner.current === chatWindowId)) {
        pending.current.delete(chatWindowId);
      }
    }
  }, [focusOwner, wins, connect]);
}

/** Mounts the "Use in chat" bridge; the workspace loads it lazily, outside the first-load bundle. */
export function KnowledgeUseInChatBridge(props: KnowledgeUseInChatPorts): null {
  useKnowledgeUseInChat(props);
  return null;
}
