export const LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE = "application/x-keiko-local-knowledge-connector";
export const LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT = "keiko:local-knowledge-connector-drop";

export type LiveConnectorKind = "jira-live" | "github-live";
export type LocalKnowledgeConnectorKind = "capsule" | "capsule-set" | LiveConnectorKind;

export function isLiveConnectorKind(value: unknown): value is LiveConnectorKind {
  return value === "jira-live" || value === "github-live";
}

export function isLocalKnowledgeConnectorKind(
  value: unknown,
): value is LocalKnowledgeConnectorKind {
  return value === "capsule" || value === "capsule-set" || isLiveConnectorKind(value);
}

export interface LocalKnowledgeConnectorDragPayload {
  readonly kind: LocalKnowledgeConnectorKind;
  readonly id: string;
  readonly label?: string;
  readonly lifecycleState?: string;
}

export interface DragDataTransferReader {
  readonly types: readonly string[];
  readonly getData: (format: string) => string;
}

export interface LocalKnowledgeConnectorDropDetail {
  readonly payload: LocalKnowledgeConnectorDragPayload;
  readonly clientX: number;
  readonly clientY: number;
}

export function isLocalKnowledgeConnectorDragPayload(
  value: unknown,
): value is LocalKnowledgeConnectorDragPayload {
  if (typeof value !== "object" || value === null) return false;
  if (!("kind" in value) || !isLocalKnowledgeConnectorKind(value.kind)) return false;
  return "id" in value && typeof value.id === "string" && value.id.trim().length > 0;
}

export function serializeLocalKnowledgeConnectorDrag(
  payload: LocalKnowledgeConnectorDragPayload,
): string {
  return JSON.stringify(payload);
}

export function parseLocalKnowledgeConnectorDrag(
  dataTransfer: DragDataTransferReader,
): LocalKnowledgeConnectorDragPayload | null {
  if (!Array.from(dataTransfer.types).includes(LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE)) return null;
  try {
    const parsed: unknown = JSON.parse(dataTransfer.getData(LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE));
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    const kind = record["kind"];
    if (!isLocalKnowledgeConnectorKind(kind)) return null;
    if (typeof record["id"] !== "string" || record["id"].trim().length === 0) return null;
    const label = typeof record["label"] === "string" ? record["label"].trim() : "";
    const lifecycleState =
      typeof record["lifecycleState"] === "string" ? record["lifecycleState"].trim() : "";
    return {
      kind,
      id: record["id"].trim(),
      ...(label.length > 0 ? { label } : {}),
      ...(lifecycleState.length > 0 ? { lifecycleState } : {}),
    };
  } catch {
    return null;
  }
}

export function getWorkspaceCenter(): {
  readonly clientX: number;
  readonly clientY: number;
} | null {
  const ws = document.querySelector("main.workspace");
  if (!(ws instanceof HTMLElement)) return null;
  const rect = ws.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  return {
    clientX: Math.round(rect.left + rect.width / 2),
    clientY: Math.round(rect.top + rect.height / 2),
  };
}

export function isWorkspaceDropTarget(clientX: number, clientY: number): boolean {
  const target = document.elementFromPoint(clientX, clientY);
  if (!(target instanceof Element)) return false;
  return target.closest("main.workspace") !== null && target.closest(".window") === null;
}

export function dispatchConnectorDrop(
  payload: LocalKnowledgeConnectorDragPayload,
  event: { readonly clientX: number; readonly clientY: number },
): void {
  const detail: LocalKnowledgeConnectorDropDetail = {
    payload,
    clientX: event.clientX,
    clientY: event.clientY,
  };
  window.dispatchEvent(new CustomEvent(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, { detail }));
}

/**
 * "Use in chat" (design-system/knowledge-pods.html#use): asks the workspace to open a NEW chat with
 * this pod as its knowledge source. The workspace owns the answer through its existing paths: a new
 * chat window (refused with the parallel-session notice at the limit), a connector node, and the
 * ordinary connector-to-chat binding.
 */
export const LOCAL_KNOWLEDGE_OVERVIEW_REQUESTED_EVENT = "keiko:local-knowledge-overview-requested";

export const LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT = "keiko:local-knowledge-use-in-chat";

export interface LocalKnowledgeUseInChatDetail {
  readonly payload: LocalKnowledgeConnectorDragPayload;
}

export function isLocalKnowledgeUseInChatDetail(
  value: unknown,
): value is LocalKnowledgeUseInChatDetail {
  if (typeof value !== "object" || value === null || !("payload" in value)) return false;
  return isLocalKnowledgeConnectorDragPayload(value.payload);
}

/** False when no workspace is there to answer (the standalone Knowledge Pods page). */
export function dispatchUseInChat(payload: LocalKnowledgeConnectorDragPayload): boolean {
  if (!(document.querySelector("main.workspace") instanceof HTMLElement)) return false;
  const detail: LocalKnowledgeUseInChatDetail = { payload };
  window.dispatchEvent(new CustomEvent(LOCAL_KNOWLEDGE_USE_IN_CHAT_EVENT, { detail }));
  return true;
}
