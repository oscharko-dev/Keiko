// Where a pod that was let go docks (design-system/knowledge-pods.html#dock). Apart from the drag
// contract, which `connectionUtils` imports: these rules import `connectionUtils`.

import { canConnect } from "@/app/components/desktop/windows/connectionUtils";
import {
  isLiveConnectorKind,
  isWorkspaceDropTarget,
  type LocalKnowledgeConnectorKind,
} from "./connector-drag";

/** The workspace window under a point, or null over free canvas and outside the workspace. */
export function workspaceWindowAt(clientX: number, clientY: number): HTMLElement | null {
  if (!isWorkspaceDropTarget(clientX, clientY)) return null;
  return document.elementFromPoint(clientX, clientY)?.closest<HTMLElement>(".window") ?? null;
}

/** A live tool Pod is bound by a Chat only; a Knowledge Pod takes every connector peer. */
export function podDocksTo(
  kind: LocalKnowledgeConnectorKind,
  windowType: string | undefined,
): boolean {
  if (isLiveConnectorKind(kind)) return windowType === "chat";
  return canConnect("connector", windowType);
}

/** The windows a pod is dragged out of: letting go over one is a change of mind, not a drop. */
export function isPodSourceWindow(windowType: string): boolean {
  return windowType === "localKnowledge" || windowType === "integ";
}

/** Shows the valid-target border on the one window under the pointer that would take the pod. */
export function markPodDropTarget(
  kind: LocalKnowledgeConnectorKind,
  point: { readonly clientX: number; readonly clientY: number } | null,
): void {
  const next = point === null ? null : workspaceWindowAt(point.clientX, point.clientY);
  const target = next !== null && podDocksTo(kind, next.dataset["windowType"]) ? next : null;
  for (const marked of document.querySelectorAll<HTMLElement>("[data-pod-drop]")) {
    if (marked !== target) delete marked.dataset["podDrop"];
  }
  if (target !== null) target.dataset["podDrop"] = "true";
}
