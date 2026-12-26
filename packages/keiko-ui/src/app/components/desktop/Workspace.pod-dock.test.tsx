import { createRef } from "react";
import postcss from "postcss";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  dispatchConnectorDrop,
  type LocalKnowledgeConnectorDragPayload,
} from "@/app/local-knowledge/connector-drag";
import { Workspace } from "./Workspace";
import type { UseWorkspaceResult } from "./hooks/useWorkspace.types";
import type { AppWindow } from "./windows/types";
import { workspaceApiFixture } from "../../../test-utils/workspace-api-fixture";

vi.mock("./WorkspaceShader", () => ({ WorkspaceShader: (): null => null }));

const PAYLOAD: LocalKnowledgeConnectorDragPayload = { kind: "capsule", id: "cap-1" };
const POINT = { clientX: 500, clientY: 300 };

function win(id: string, type: AppWindow["type"], cfg: AppWindow["cfg"] = {}): AppWindow {
  return { id, type, x: 0, y: 0, w: 320, h: 380, z: 1, cfg, max: false };
}

async function mountWorkspace(wins: AppWindow[]): Promise<ReturnType<typeof workspaceApiFixture>> {
  const api = workspaceApiFixture({
    add: vi.fn(() => "node-1"),
    currentWindowStack: () => [...wins.map((entry) => entry.id), "node-1"],
  });
  const ws: UseWorkspaceResult = {
    wins,
    winsById: new Map(wins.map((entry) => [entry.id, entry])),
    snapPrev: null,
    layoutLocked: false,
    palOpen: false,
    setPalOpen: vi.fn(),
    conns: [],
    connecting: null,
    selection: { focusedWindowId: null, selectedWindowIds: [] },
    view: { x: 0, y: 0, zoom: 1 },
    api,
  };
  render(<Workspace ws={ws} wsRef={createRef<HTMLDivElement>()} onNewChat={() => undefined} />);
  const surface = document.querySelector("main.workspace") as HTMLElement;
  vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1600, 900));
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return api;
}

/** The window under the pointer, as the browser would report it. */
function pointerOver(selector: string): void {
  Object.defineProperty(document, "elementFromPoint", {
    configurable: true,
    value: () => document.querySelector(selector),
  });
}

beforeEach(() => {
  pointerOver("main.workspace");
});

afterEach(() => {
  Reflect.deleteProperty(document, "elementFromPoint");
});

describe("letting go of a pod over the workspace", () => {
  const chat = win("chat-1", "chat", { chatId: "c-1" });

  it("docks to the chat it was dragged onto", async () => {
    const api = await mountWorkspace([chat]);
    pointerOver('.window[data-window-id="chat-1"]');
    await act(async () => {
      dispatchConnectorDrop(PAYLOAD, POINT, { dragged: true });
      await vi.dynamicImportSettled();
    });
    expect(api.add).toHaveBeenCalledExactlyOnceWith("connector", expect.anything());
    expect(api.connect).toHaveBeenCalledWith("node-1", "chat-1", expect.any(Function));
  });

  it("only places a pod that a button put over a chat", async () => {
    const api = await mountWorkspace([chat]);
    pointerOver('.window[data-window-id="chat-1"]');
    await act(async () => {
      dispatchConnectorDrop(PAYLOAD, POINT);
    });
    expect(api.add).toHaveBeenCalledExactlyOnceWith("connector", expect.anything());
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("only places a pod dragged onto free canvas", async () => {
    const api = await mountWorkspace([chat]);
    await act(async () => {
      dispatchConnectorDrop(PAYLOAD, POINT, { dragged: true });
    });
    expect(api.add).toHaveBeenCalledExactlyOnceWith("connector", expect.anything());
    expect(api.connect).not.toHaveBeenCalled();
  });

  it("says that a Coding Workbench takes no pod", async () => {
    const api = await mountWorkspace([win("coding-1", "coding")]);
    pointerOver('.window[data-window-id="coding-1"]');
    await act(async () => {
      dispatchConnectorDrop(PAYLOAD, POINT, { dragged: true });
      await vi.dynamicImportSettled();
    });
    expect(await screen.findByText(/Pods dock to a chat/u)).toBeInTheDocument();
    expect(api.add).not.toHaveBeenCalled();
  });

  it("keeps the whole node on screen beside a chat that sits low", async () => {
    const api = await mountWorkspace([chat]);
    const target = document.querySelector('.window[data-window-id="chat-1"]') as HTMLElement;
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(600, 820, 320, 380));
    pointerOver('.window[data-window-id="chat-1"]');
    await act(async () => {
      dispatchConnectorDrop(PAYLOAD, POINT, { dragged: true });
      await vi.dynamicImportSettled();
    });
    const [, placed] = vi.mocked(api.update).mock.calls[0] as [string, { y: number; h: number }];
    expect(placed.y + placed.h).toBeLessThanOrEqual(900);
  });
});

// jsdom paints nothing: the border has to lie over the content of the window (a maximized window
// clips an outside outline, a canvas editor covers an inset one) and must not take the pointer.
describe("the drop target border", () => {
  it("is an overlay above the window content that lets the pointer through", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sheet = postcss.parse(
      readFileSync(resolve(here, "WorkspaceControls.module.css"), "utf8"),
    );
    const declarations = new Map<string, string>();
    sheet.walkRules('.cmpViewportWindow[data-pod-drop="true"]::after', (rule) => {
      rule.walkDecls((decl) => {
        declarations.set(decl.prop, decl.value);
      });
    });
    expect(Object.fromEntries(declarations)).toMatchObject({
      content: '""',
      border: "2px solid var(--accent)",
      position: "absolute",
      inset: "0",
      "pointer-events": "none",
      "z-index": "var(--z-toast)",
    });
  });
});
