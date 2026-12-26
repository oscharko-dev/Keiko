import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT,
  dispatchConnectorDrop,
  isWorkspaceDropTarget,
} from "./connector-drag";
import { isPodSourceWindow, markPodDropTarget, podDocksTo, workspaceWindowAt } from "./pod-dock";

const POINT = { clientX: 10, clientY: 10 };

function workspaceWithWindow(type: string): HTMLElement {
  document.body.innerHTML = `<main class="workspace"><section class="window" data-window-id="w-1" data-window-type="${type}"><p>body</p></section></main>`;
  return document.querySelector<HTMLElement>(".window") as HTMLElement;
}

function pointAt(element: Element | null): void {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: vi.fn(() => element),
  });
}

afterEach(() => {
  document.body.innerHTML = "";
  Reflect.deleteProperty(document, "elementFromPoint");
});

describe("letting go of a pod", () => {
  it("counts a window on the workspace as part of the workspace and names it", () => {
    const frame = workspaceWithWindow("chat");
    pointAt(frame.querySelector("p"));
    expect(isWorkspaceDropTarget(10, 10)).toBe(true);
    expect(workspaceWindowAt(10, 10)).toBe(frame);
    pointAt(document.body);
    expect(isWorkspaceDropTarget(10, 10)).toBe(false);
    expect(workspaceWindowAt(10, 10)).toBeNull();
  });

  it("docks a Knowledge Pod to connector peers and a live Pod to a chat only", () => {
    expect(podDocksTo("capsule", "chat")).toBe(true);
    expect(podDocksTo("capsule-set", "editor")).toBe(true);
    expect(podDocksTo("capsule", "coding")).toBe(false);
    expect(podDocksTo("jira-live", "chat")).toBe(true);
    expect(podDocksTo("jira-live", "editor")).toBe(false);
  });

  it("treats the windows a pod is dragged out of as no drop at all", () => {
    expect(isPodSourceWindow("localKnowledge")).toBe(true);
    expect(isPodSourceWindow("integ")).toBe(true);
    expect(isPodSourceWindow("chat")).toBe(false);
  });

  it("marks only a window that takes the pod, and clears the mark again", () => {
    const frame = workspaceWithWindow("chat");
    pointAt(frame);
    markPodDropTarget("capsule", POINT);
    expect(frame.dataset["podDrop"]).toBe("true");
    markPodDropTarget("capsule", null);
    expect(frame.dataset["podDrop"]).toBeUndefined();
    frame.dataset["windowType"] = "coding";
    markPodDropTarget("capsule", POINT);
    expect(frame.dataset["podDrop"]).toBeUndefined();
  });

  it("tells the workspace whether the drop was a drag or a button", () => {
    const seen: unknown[] = [];
    const listen = (event: Event): void => {
      seen.push((event as CustomEvent<{ dragged?: boolean }>).detail.dragged);
    };
    window.addEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, listen);
    dispatchConnectorDrop({ kind: "capsule", id: "c" }, POINT, { dragged: true });
    dispatchConnectorDrop({ kind: "capsule", id: "c" }, POINT);
    window.removeEventListener(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, listen);
    expect(seen).toEqual([true, undefined]);
  });
});
