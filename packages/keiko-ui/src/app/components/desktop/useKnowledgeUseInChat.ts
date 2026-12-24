"use client";

// "Use in chat" from the Knowledge Pods overview: a NEW chat window with the pod as its knowledge
// source, built only from the workspace's existing parts. The chat opens through the ordinary
// window API (the parallel-session limit refuses it and shows its notice), the pod becomes a
// connector node, and once the new chat holds its conversation the node is connected to it through
// `api.connect`, which binds the pod exactly as a drawn connection does. Nothing is bound to a chat
// the person did not just open.
//
// Docking is the same path for a chat that is already open: a pod dropped on a window reuses its
// node on the canvas (or places one beside the window) and connects it through `api.connect`
// (design-system/knowledge-pods.html#dock). A window that cannot take the pod says so and nothing
// changes.

import { createElement, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  isLocalKnowledgeUseInChatDetail,
  LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT,
  type LocalKnowledgeConnectorDragPayload,
} from "@/app/local-knowledge/connector-drag";
import { isPodSourceWindow, podDocksTo } from "@/app/local-knowledge/pod-dock";
import { takeHeldUseInChat } from "@/app/local-knowledge/use-in-chat-request";
import type { WorkspaceApi } from "./hooks/useWorkspace.types";
import { PodDockToast } from "./PodDockToast";
import type { AppWindow } from "./windows/types";

interface PendingConnection {
  readonly nodeId: string;
  readonly chatWindowId: string;
  readonly correlationId: string;
}

/** A pod a person let go of on a window. A new object is a new request. */
export interface PodDockRequest {
  readonly payload: LocalKnowledgeConnectorDragPayload;
  readonly targetId: string;
}

export interface KnowledgeUseInChatPorts {
  readonly wins: readonly AppWindow[] | null;
  /** The window actions commit here before React publishes the next window list. */
  readonly currentWindowStack: WorkspaceApi["currentWindowStack"];
  readonly connect: WorkspaceApi["connect"];
  /** Opens a new chat window and returns its id, or null when it was refused. */
  readonly openChat: (() => string | null) | undefined;
  /** Places the pod on the canvas as a connector node (beside a window if named); returns its id. */
  readonly placeNode: (
    payload: LocalKnowledgeConnectorDragPayload,
    besideWindowId?: string,
  ) => string | null;
  /** Brings a minimized pod node back, so a dock is never invisible. */
  readonly restoreNode?: ((id: string) => void) | undefined;
  readonly dockRequest?: PodDockRequest | null;
}

function chatConversationReady(chat: AppWindow): boolean {
  if (chat.type !== "chat") return true;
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
    reportClientDiagnostic("Knowledge Pod connection ended: a window was closed first.", {
      correlationId: pending.correlationId,
    });
    return true;
  }
  const chat = wins.find((win) => win.id === pending.chatWindowId);
  if (chat === undefined || !chatConversationReady(chat)) return false;
  // For a chat the server records the connection (`chat.scope.update`) and a refusal is named in the
  // window's notice; here only a handoff that ended early is reported.
  connect(pending.nodeId, pending.chatWindowId, shouldFocus);
  return true;
}

function discardResetHandoffs(pending: Map<string, PendingConnection>): void {
  for (const { correlationId } of pending.values()) {
    reportClientDiagnostic("Knowledge Pod connection ended: the workspace was reset.", {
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

function podNodeOnCanvas(
  wins: readonly AppWindow[],
  payload: LocalKnowledgeConnectorDragPayload,
): AppWindow | undefined {
  return wins.find(
    (win) =>
      win.type === "connector" &&
      win.cfg["selectedKind"] === payload.kind &&
      win.cfg["selectedId"] === payload.id,
  );
}

/** The pod's node for a dock: the one on the canvas, brought back if minimized, or a new one. */
function dockNode(
  wins: readonly AppWindow[],
  payload: LocalKnowledgeConnectorDragPayload,
  targetId: string,
  { placeNode, restoreNode }: Pick<KnowledgeUseInChatPorts, "placeNode" | "restoreNode">,
): string | null {
  const onCanvas = podNodeOnCanvas(wins, payload);
  if (onCanvas === undefined) return placeNode(payload, targetId);
  if (onCanvas.minimized === true) restoreNode?.(onCanvas.id);
  return onCanvas.id;
}

type PendingRef = RefObject<Map<string, PendingConnection>>;

/**
 * Queues the dock the person asked for by letting go of a pod on a window. Returns how often a
 * window could not take the pod, so each refusal shows its own notice.
 */
function usePodDockRequests(
  { wins, placeNode, restoreNode, dockRequest }: KnowledgeUseInChatPorts,
  pending: PendingRef,
  focusOwner: RefObject<string | null>,
): number {
  const handled = useRef<PodDockRequest | null>(null);
  const [refusals, setRefusals] = useState(0);
  useEffect(() => {
    if (!dockRequest || handled.current === dockRequest || wins === null) return;
    handled.current = dockRequest;
    const { payload, targetId } = dockRequest;
    const target = wins.find((win) => win.id === targetId);
    if (target === undefined || isPodSourceWindow(target.type)) return;
    const correlationId = newClientCorrelationId();
    if (!podDocksTo(payload.kind, target.type)) {
      setRefusals((count) => count + 1);
      reportClientDiagnostic("Knowledge Pod dock refused: this window takes no pod.", {
        correlationId,
      });
      return;
    }
    const nodeId = dockNode(wins, payload, targetId, { placeNode, restoreNode });
    if (nodeId === null) {
      reportClientDiagnostic("Knowledge Pod dock could not place the pod.", { correlationId });
      return;
    }
    focusOwner.current = targetId;
    pending.current.set(`${nodeId}~${targetId}`, {
      nodeId,
      chatWindowId: targetId,
      correlationId,
    });
  }, [dockRequest, wins, placeNode, restoreNode, pending, focusOwner]);
  return refusals;
}

export function useKnowledgeUseInChat(ports: KnowledgeUseInChatPorts): number {
  const { wins, currentWindowStack, connect, openChat, placeNode, dockRequest } = ports;
  const pending = useRef(new Map<string, PendingConnection>());
  const focusOwner = useKnowledgeFocusOwner();
  // Declared before the settling effect: a node already on the canvas connects in the same pass.
  const refusals = usePodDockRequests(ports, pending, focusOwner);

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
      pending.current.set(`${nodeId}~${chatWindowId}`, { nodeId, chatWindowId, correlationId });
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
    for (const [key, current] of pending.current) {
      // The acknowledgement can come back after another activation, even if this bind starts first.
      const { chatWindowId } = current;
      if (
        settle(current, wins, liveWindowIds, connect, () => focusOwner.current === chatWindowId)
      ) {
        pending.current.delete(key);
      }
    }
  }, [focusOwner, wins, currentWindowStack, connect, dockRequest]);
  return refusals;
}

/** Mounts the bridge; the workspace loads it lazily, outside the first-load bundle. */
export function KnowledgeUseInChatBridge(props: KnowledgeUseInChatPorts): ReactNode {
  return createElement(PodDockToast, { refusals: useKnowledgeUseInChat(props) });
}
