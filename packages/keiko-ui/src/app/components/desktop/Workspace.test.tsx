import { createRef, useEffect, type ReactNode } from "react";
import { registerWindowRender } from "./windows/WindowsRegistry";
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { otherConnectionEndpoint, Workspace, workspaceDropPointToWindowOrigin } from "./Workspace";
import sceneStyles from "./KeikoAvatarScene.module.css";
import type { UseWorkspaceResult, WorkspaceApi } from "./hooks/useWorkspace.types";
import type { AppWindow, Connection } from "./windows/types";
import {
  FIGMA_VIEW_DRAG_TYPE,
  FIGMA_VIEW_DROP_EVENT,
  serializeFigmaViewDrag,
} from "./figma-view-drag";
import {
  FIGMA_JSON_DRAG_TYPE,
  FIGMA_JSON_DROP_EVENT,
  serializeFigmaJsonDrag,
} from "./figma-json-drag";
import {
  FIGMA_IMAGE_DRAG_TYPE,
  FIGMA_IMAGE_DROP_EVENT,
  serializeFigmaImageDrag,
} from "./figma-image-drag";
import {
  LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT,
  LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
  serializeLocalKnowledgeConnectorDrag,
} from "../../local-knowledge/connector-drag";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
} from "../../../lib/client-diagnostics";
import { cutResult, workspaceApiFixture } from "../../../test-utils/workspace-api-fixture";

// Keep the frame’s default registrations from replacing this test’s render probes.
vi.mock("./widgets", () => ({}));
vi.mock("./WorkspaceShader", () => ({
  WorkspaceShader: () => null,
}));

function appWindow(patch: Partial<AppWindow> & Pick<AppWindow, "id" | "type">): AppWindow {
  return {
    x: 40,
    y: 40,
    w: 320,
    h: 260,
    z: 1,
    cfg: {},
    max: false,
    zoom: 1,
    ...patch,
  };
}

const api = workspaceApiFixture;

/** The announcements' words load beside the shell. */
async function wordsLoaded(): Promise<void> {
  await act(async () => {
    await vi.dynamicImportSettled();
  });
}

function workspace(partial: Partial<UseWorkspaceResult>): UseWorkspaceResult {
  const wins = partial.wins ?? [];
  return {
    wins,
    winsById: new Map(wins.map((win) => [win.id, win])),
    snapPrev: null,
    layoutLocked: false,
    palOpen: false,
    setPalOpen: vi.fn(),
    conns: [],
    connecting: null,
    selection: { focusedWindowId: null, selectedWindowIds: [] },
    view: { x: 0, y: 0, zoom: 1 },
    api: api(),
    ...partial,
  };
}

// Issue #2723 — otherConnectionEndpoint's three outcomes: windowId on the `a` side, on the `b`
// side, and a connection that doesn't touch windowId at all.

// jsdom 31 serializes CSS numbers to six significant digits, as browsers do, so a transform is
// compared by its parsed translate and scale values rather than by the full-precision string.
function expectSceneTransform(
  transform: string,
  expected: { readonly x: number; readonly y: number; readonly scale?: number },
): void {
  const match = /^translate\((-?[\d.e+-]+)px, (-?[\d.e+-]+)px\)(?: scale\((-?[\d.e+-]+)\))?$/u.exec(
    transform,
  );
  expect(match, transform).not.toBeNull();
  expect(Number(match?.[1])).toBeCloseTo(expected.x, 4);
  expect(Number(match?.[2])).toBeCloseTo(expected.y, 4);
  if (expected.scale === undefined) {
    expect(match?.[3]).toBeUndefined();
  } else {
    expect(Number(match?.[3])).toBeCloseTo(expected.scale, 4);
  }
}

describe("otherConnectionEndpoint (S3358)", () => {
  function connection(overrides: Partial<Connection> = {}): Connection {
    return { id: "conn-1", a: "win-a", b: "win-b", ...overrides };
  }

  it("returns the b endpoint when windowId is the a endpoint", () => {
    expect(otherConnectionEndpoint(connection(), "win-a")).toBe("win-b");
  });

  it("returns the a endpoint when windowId is the b endpoint", () => {
    expect(otherConnectionEndpoint(connection(), "win-b")).toBe("win-a");
  });

  it("returns null when the connection doesn't touch windowId", () => {
    expect(otherConnectionEndpoint(connection(), "win-c")).toBeNull();
  });
});

describe("M1 — empty startup layout", () => {
  it("renders the empty-state affordance when wins is an empty array", async () => {
    render(
      <Workspace
        ws={workspace({ wins: [] })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const button = await screen.findByRole("button", { name: "Start a new chat" });
    expect(button.closest("[data-avatar-scene='workspace']")).not.toBeNull();
  });

  it("fades the dot grid behind the empty-state scene only while the workspace is empty", async () => {
    const { container, rerender } = render(
      <Workspace
        ws={workspace({ wins: [] })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await screen.findByRole("button", { name: "Start a new chat" });
    const grid = container.querySelector(".ws-grid");
    expect(grid).toHaveClass(sceneStyles.cmpSceneBackdrop ?? "");
    expect((grid as HTMLElement).style.getPropertyValue("--scene-fade-rx")).not.toBe("");

    rerender(
      <Workspace
        ws={workspace({ wins: [appWindow({ id: "agents-1", type: "agents" })] })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    expect(container.querySelector(".ws-grid")).not.toHaveClass(sceneStyles.cmpSceneBackdrop ?? "");
    expect((grid as HTMLElement).style.getPropertyValue("--scene-fade-rx")).toBe("");
  });

  it("starts a new chat from the empty-state scene and offers no window launcher", async () => {
    const onNewChat = vi.fn();
    const user = userEvent.setup();
    render(
      <Workspace
        ws={workspace({ wins: [] })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={onNewChat}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Start a new chat" }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "New window" })).toBeNull();
  });

  it("does not render the empty-state when wins has at least one window", () => {
    // Use "agents" type — it renders without a full chat context in jsdom.
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    render(
      <Workspace
        ws={workspace({ wins })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: "Start a new chat" })).toBeNull();
  });

  it("keeps minimized windows mounted but hidden so background work can continue", async () => {
    const wins = [
      appWindow({ id: "agents-1", type: "agents", minimized: true }),
      appWindow({ id: "agents-2", type: "agents", minimized: false }),
    ];
    const { container } = render(
      <Workspace
        ws={workspace({ wins })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const minimizedWindow = container.querySelector('[data-window-id="agents-1"]');
    expect(minimizedWindow).toHaveAttribute("hidden");
    expect(minimizedWindow?.getAttribute("style")).toContain("display: none");
    const activeWindow = container.querySelector('[data-window-id="agents-2"]');
    expect(activeWindow).not.toHaveAttribute("hidden");
    expect(activeWindow?.getAttribute("style")).not.toContain("display: none");
    expect(screen.queryByRole("button", { name: "Start a new chat" })).toBeNull();
  });
});

describe("Workspace card connections", () => {
  it("renders the workspace surface as a main landmark", () => {
    render(
      <Workspace
        ws={workspace({})}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    expect(screen.getByRole("main", { name: "Workspace surface" })).toBeInTheDocument();
  });

  it("renders canvas overlay children inside the workspace surface", () => {
    render(
      <Workspace ws={workspace({})} wsRef={createRef<HTMLDivElement>()} onNewChat={() => undefined}>
        <div data-testid="canvas-overlay-slot">Canvas overlay</div>
      </Workspace>,
    );

    expect(screen.getByTestId("canvas-overlay-slot").closest(".workspace")).toBe(
      screen.getByRole("main", { name: "Workspace surface" }),
    );
  });

  it("does not expose connection ports on the Local Knowledge management window", () => {
    const wins = [appWindow({ id: "localKnowledge", type: "localKnowledge", z: 1 })];
    render(
      <Workspace
        ws={workspace({ wins })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Connect Local Knowledge from top edge" }),
    ).toBeNull();
  });

  it("gives the canvas the whole frame: no zoom strip and no launcher, even with a maximized window", () => {
    const wins = [appWindow({ id: "agents-1", type: "agents", max: true })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    expect(screen.getByRole("main", { name: "Workspace surface" })).toHaveAttribute(
      "data-window-maxed",
      "true",
    );
    for (const name of ["Zoom in", "Zoom out", "Fit workspace to windows", "New window"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(container.firstElementChild?.querySelector(":scope > fieldset")).toBeNull();
  });

  it("confirms a valid target even when a target child stops pointer bubbling", async () => {
    const confirmConnect = vi.fn();
    const workspaceApi = api({ confirmConnect });
    const wins = [
      appWindow({ id: "agents-1", type: "agents", z: 1 }),
      appWindow({ id: "files-1", type: "files", x: 420, z: 2 }),
    ];
    const ws = workspace({
      wins,
      connecting: { from: "agents-1", x: 100, y: 100 },
      api: workspaceApi,
    });

    render(<Workspace ws={ws} wsRef={createRef<HTMLDivElement>()} onNewChat={() => undefined} />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // uiux-fix F031 C297 — control labels are window-scoped now ("Full screen Files
    // window"), so the files-1 target is addressable by name directly.
    const targetMaximizeButton = screen.getByRole("button", { name: "Full screen Files window" });
    expect(targetMaximizeButton).toBeDefined();

    fireEvent.pointerDown(targetMaximizeButton as HTMLElement, { button: 0 });

    expect(confirmConnect).toHaveBeenCalledTimes(1);
    expect(confirmConnect).toHaveBeenCalledWith("files-1", expect.any(Object));
  });

  it("starts a connection from a port on pointer down", async () => {
    const startConnect = vi.fn();
    const workspaceApi = api({ startConnect });
    const wins = [appWindow({ id: "agents-1", type: "agents", z: 1 })];

    render(
      <Workspace
        ws={workspace({ wins, api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    fireEvent.pointerDown(screen.getByRole("button", { name: /connect agents from top edge/i }), {
      button: 0,
      clientX: 112,
      clientY: 128,
    });

    expect(startConnect).toHaveBeenCalledTimes(1);
    expect(startConnect).toHaveBeenCalledWith(
      "agents-1",
      expect.objectContaining({ clientX: 112, clientY: 128 }),
    );
  });

  it("scales the scene with CSS zoom while preserving outer-pixel pan geometry (#305)", () => {
    // `transform: scale()` would rasterize the scene once at its natural size
    // and upscale the bitmap, blurring text/SVG inside widgets at zoom > 1.
    // The scene must use CSS `zoom` to trigger a layout pass and re-rasterize.
    // Chrome applies CSS zoom to transform translation too, so pan is divided by
    // zoom to keep maximized/window viewport math aligned with rendered pixels.
    const { container } = render(
      <Workspace
        ws={workspace({ view: { x: 12, y: 34, zoom: 1.75 } })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const scene = container.querySelector(".ws-scene");
    expect(scene).not.toBeNull();
    const style = (scene as HTMLElement).style;
    expect(style.zoom).toBe("1.75");
    expectSceneTransform(style.transform, { x: 12 / 1.75, y: 34 / 1.75 });
    expect(style.transform).not.toContain("scale(");
  });

  it("emits zoom 1 at the default view without a scale() transform (#305)", () => {
    const { container } = render(
      <Workspace
        ws={workspace({ view: { x: 0, y: 0, zoom: 1 } })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const scene = container.querySelector(".ws-scene");
    expect(scene).not.toBeNull();
    const style = (scene as HTMLElement).style;
    expect(style.zoom).toBe("1");
    expect(style.transform).not.toContain("scale(");
  });

  it.each([
    LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE,
    FIGMA_VIEW_DRAG_TYPE,
    FIGMA_JSON_DRAG_TYPE,
    FIGMA_IMAGE_DRAG_TYPE,
  ])("accepts protected native dragover for %s without reading its payload", (mime) => {
    const add = vi.fn(() => "unused");
    render(
      <Workspace
        ws={workspace({ wins: [], api: api({ add }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const dataTransfer = { types: [mime], getData: vi.fn(() => ""), dropEffect: "none" };
    const event = createEvent.dragOver(surface, { dataTransfer });
    fireEvent(surface, event);
    expect(event.defaultPrevented).toBe(true);
    expect(dataTransfer.dropEffect).toBe("copy");
    expect(dataTransfer.getData).not.toHaveBeenCalled();
    fireEvent.drop(surface, { dataTransfer });
    expect(add).not.toHaveBeenCalled();
  });

  it("creates a preselected connector card when a Local Knowledge capsule is dropped", () => {
    const add = vi.fn(() => "conn-1");
    const update = vi.fn();
    const workspaceApi = api({ add, update });
    render(
      <Workspace
        ws={workspace({
          wins: [],
          view: { x: 20, y: 30, zoom: 2 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 12,
      right: 1010,
      bottom: 812,
      width: 1000,
      height: 800,
      x: 10,
      y: 12,
      toJSON: () => ({}),
    } as DOMRect);
    const dataTransfer = {
      types: [LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE],
      getData: vi.fn((type: string) =>
        type === LOCAL_KNOWLEDGE_CONNECTOR_DRAG_TYPE
          ? serializeLocalKnowledgeConnectorDrag({
              kind: "capsule",
              id: "cap-abc",
              label: "First KC",
              lifecycleState: "ready",
            })
          : "",
      ),
      dropEffect: "none",
    };

    const dropEvent = createEvent.drop(surface, { dataTransfer });
    Object.defineProperties(dropEvent, {
      clientX: { value: 450 },
      clientY: { value: 260 },
    });
    fireEvent(surface, dropEvent);

    expect(add).toHaveBeenCalledWith("connector", {
      presentation: "node",
      selectedKind: "capsule",
      selectedId: "cap-abc",
      selectedLabel: "First KC",
      selectedState: "ready",
    });
    expect(update).toHaveBeenCalledWith("conn-1", { x: 80, y: 81, w: 260, h: 220 });
  });

  it.each([
    { kind: "capsule", id: "cap-abc", label: "First KC", lifecycleState: "ready" },
    {
      kind: "github-live",
      id: "ce709380-30d3-4f4a-9c44-507157a34269",
      label: "Fixture GitHub Pod",
    },
  ] as const)("creates a $kind connector node from the pointer drop", (payload) => {
    const add = vi.fn(() => "conn-1");
    const update = vi.fn();
    const workspaceApi = api({ add, update });
    render(
      <Workspace
        ws={workspace({
          wins: [],
          view: { x: 20, y: 30, zoom: 2 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 12,
      right: 1010,
      bottom: 812,
      width: 1000,
      height: 800,
      x: 10,
      y: 12,
      toJSON: () => ({}),
    } as DOMRect);

    window.dispatchEvent(
      new CustomEvent(LOCAL_KNOWLEDGE_CONNECTOR_DROP_EVENT, {
        detail: {
          payload,
          clientX: 450,
          clientY: 260,
        },
      }),
    );

    expect(add).toHaveBeenCalledWith("connector", {
      presentation: "node",
      selectedKind: payload.kind,
      selectedId: payload.id,
      selectedLabel: payload.label,
      ...("lifecycleState" in payload ? { selectedState: payload.lifecycleState } : {}),
    });
    expect(update).toHaveBeenCalledWith("conn-1", { x: 80, y: 81, w: 260, h: 220 });
  });

  it("creates a scoped Figma View card when a snapshot thumbnail is dropped", () => {
    const add = vi.fn(() => "figma-view-1");
    const update = vi.fn();
    const workspaceApi = api({ add, update });
    render(
      <Workspace
        ws={workspace({
          wins: [],
          view: { x: 20, y: 30, zoom: 2 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 12,
      right: 1010,
      bottom: 812,
      width: 1000,
      height: 800,
      x: 10,
      y: 12,
      toJSON: () => ({}),
    } as DOMRect);
    const dataTransfer = {
      types: [FIGMA_VIEW_DRAG_TYPE],
      getData: vi.fn((type: string) =>
        type === FIGMA_VIEW_DRAG_TYPE
          ? serializeFigmaViewDrag({
              snapshotRunId: "fs-123",
              screenId: "1:102746",
              name: "Kontokorrentkredit hinzufügen",
            })
          : "",
      ),
      dropEffect: "none",
    };

    const dropEvent = createEvent.drop(surface, { dataTransfer });
    Object.defineProperties(dropEvent, {
      clientX: { value: 450 },
      clientY: { value: 260 },
    });
    fireEvent(surface, dropEvent);

    expect(add).toHaveBeenCalledWith("figmaView", {
      snapshotRunId: "fs-123",
      selectedScreenIdsJson: JSON.stringify(["1:102746"]),
      selectedScreenName: "Kontokorrentkredit hinzufügen",
    });
    expect(update).toHaveBeenCalledWith("figma-view-1", { x: 30, y: 81, w: 360, h: 360 });
  });

  it("creates the same scoped Figma View card from the pointer drag-out event", () => {
    const add = vi.fn(() => "figma-view-1");
    const update = vi.fn();
    const workspaceApi = api({ add, update });
    render(
      <Workspace
        ws={workspace({
          wins: [],
          view: { x: 20, y: 30, zoom: 2 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 12,
      right: 1010,
      bottom: 812,
      width: 1000,
      height: 800,
      x: 10,
      y: 12,
      toJSON: () => ({}),
    } as DOMRect);

    window.dispatchEvent(
      new CustomEvent(FIGMA_VIEW_DROP_EVENT, {
        detail: {
          payload: {
            snapshotRunId: "fs-123",
            screenId: "1:102746",
            name: "Kontokorrentkredit hinzufügen",
          },
          clientX: 450,
          clientY: 260,
        },
      }),
    );

    expect(add).toHaveBeenCalledWith("figmaView", {
      snapshotRunId: "fs-123",
      selectedScreenIdsJson: JSON.stringify(["1:102746"]),
      selectedScreenName: "Kontokorrentkredit hinzufügen",
    });
    expect(update).toHaveBeenCalledWith("figma-view-1", { x: 30, y: 81, w: 360, h: 360 });
  });

  it("creates a scoped Figma JSON source window and migrates an existing QI edge", () => {
    vi.useFakeTimers();
    try {
      const add = vi.fn(() => "figma-json-1");
      const update = vi.fn();
      const removeConn = vi.fn();
      const connect = vi.fn();
      const workspaceApi = api({ add, update, removeConn, connect });
      const wins = [
        appWindow({
          id: "quality",
          type: "quality",
          z: 2,
        }),
        appWindow({
          id: "figma-view-1",
          type: "figmaView",
          x: 420,
          z: 1,
          cfg: {
            snapshotRunId: "fs-123",
            selectedScreenIdsJson: JSON.stringify(["1:102746"]),
            selectedScreenName: "Kontokorrentkredit hinzufügen",
          },
        }),
      ];
      render(
        <Workspace
          ws={workspace({
            wins,
            conns: [{ id: "quality~figma-view-1", a: "quality", b: "figma-view-1" }],
            view: { x: 20, y: 30, zoom: 2 },
            api: workspaceApi,
          })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );

      const surface = screen.getByRole("main", { name: "Workspace surface" });
      vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
        left: 10,
        top: 12,
        right: 1010,
        bottom: 812,
        width: 1000,
        height: 800,
        x: 10,
        y: 12,
        toJSON: () => ({}),
      } as DOMRect);
      const dataTransfer = {
        types: [FIGMA_JSON_DRAG_TYPE],
        getData: vi.fn((type: string) =>
          type === FIGMA_JSON_DRAG_TYPE
            ? serializeFigmaJsonDrag({
                snapshotRunId: "fs-123",
                screenId: "1:102746",
                name: "Kontokorrentkredit hinzufügen",
                sourceWindowId: "figma-view-1",
              })
            : "",
        ),
        dropEffect: "none",
      };

      const dropEvent = createEvent.drop(surface, { dataTransfer });
      Object.defineProperties(dropEvent, {
        clientX: { value: 450 },
        clientY: { value: 260 },
      });
      fireEvent(surface, dropEvent);

      expect(add).toHaveBeenCalledWith("figmaJson", {
        snapshotRunId: "fs-123",
        screenId: "1:102746",
        selectedScreenIdsJson: JSON.stringify(["1:102746"]),
        selectedScreenName: "Kontokorrentkredit hinzufügen",
      });
      expect(update).toHaveBeenCalledWith("figma-json-1", {
        x: -50,
        y: 81,
        w: 520,
        h: 540,
      });
      expect(removeConn).toHaveBeenCalledWith("quality~figma-view-1");

      vi.runOnlyPendingTimers();

      expect(connect).toHaveBeenCalledWith("figma-json-1", "quality");
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates the same scoped Figma JSON source from the pointer drag-out event", () => {
    const add = vi.fn(() => "figma-json-1");
    const update = vi.fn();
    const workspaceApi = api({ add, update });
    render(
      <Workspace
        ws={workspace({
          wins: [],
          view: { x: 20, y: 30, zoom: 2 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 12,
      right: 1010,
      bottom: 812,
      width: 1000,
      height: 800,
      x: 10,
      y: 12,
      toJSON: () => ({}),
    } as DOMRect);

    window.dispatchEvent(
      new CustomEvent(FIGMA_JSON_DROP_EVENT, {
        detail: {
          payload: {
            snapshotRunId: "fs-123",
            screenId: "1:102746",
            name: "Kontokorrentkredit hinzufügen",
          },
          clientX: 450,
          clientY: 260,
        },
      }),
    );

    expect(add).toHaveBeenCalledWith("figmaJson", {
      snapshotRunId: "fs-123",
      screenId: "1:102746",
      selectedScreenIdsJson: JSON.stringify(["1:102746"]),
      selectedScreenName: "Kontokorrentkredit hinzufügen",
    });
    expect(update).toHaveBeenCalledWith("figma-json-1", { x: -50, y: 81, w: 520, h: 540 });
  });

  it("creates a standalone Figma image source and migrates a QI edge from the source view", () => {
    vi.useFakeTimers();
    try {
      const add = vi.fn(() => "figma-image-1");
      const update = vi.fn();
      const removeConn = vi.fn();
      const connect = vi.fn();
      const workspaceApi = api({ add, update, removeConn, connect });
      const wins = [
        appWindow({ id: "quality", type: "quality", z: 2 }),
        appWindow({ id: "figma-view-1", type: "figmaView", x: 420, z: 1 }),
      ];
      render(
        <Workspace
          ws={workspace({
            wins,
            conns: [{ id: "quality~figma-view-1", a: "quality", b: "figma-view-1" }],
            view: { x: 20, y: 30, zoom: 2 },
            api: workspaceApi,
          })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );

      const surface = screen.getByRole("main", { name: "Workspace surface" });
      vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
        left: 10,
        top: 12,
        right: 1010,
        bottom: 812,
        width: 1000,
        height: 800,
        x: 10,
        y: 12,
        toJSON: () => ({}),
      } as DOMRect);
      const payload = {
        snapshotRunId: "fs-123",
        screenId: "1:102746",
        name: "Kontokorrentkredit hinzufügen",
        imageSrc: "/api/figma/snapshots/fs-123/screens/1/image",
        sourceWindowId: "figma-view-1",
      };
      const dataTransfer = {
        types: [FIGMA_IMAGE_DRAG_TYPE],
        getData: vi.fn((type: string) =>
          type === FIGMA_IMAGE_DRAG_TYPE ? serializeFigmaImageDrag(payload) : "",
        ),
        dropEffect: "none",
      };

      const dropEvent = createEvent.drop(surface, { dataTransfer });
      Object.defineProperties(dropEvent, {
        clientX: { value: 450 },
        clientY: { value: 260 },
      });
      fireEvent(surface, dropEvent);

      expect(add).toHaveBeenCalledWith("figmaImage", {
        snapshotRunId: "fs-123",
        screenId: "1:102746",
        selectedScreenName: "Kontokorrentkredit hinzufügen",
        imageSrc: "/api/figma/snapshots/fs-123/screens/1/image",
      });
      expect(update).toHaveBeenCalledWith("figma-image-1", {
        x: -70,
        y: 81,
        w: 560,
        h: 420,
      });
      expect(removeConn).toHaveBeenCalledWith("quality~figma-view-1");

      vi.runOnlyPendingTimers();

      expect(connect).toHaveBeenCalledWith("figma-image-1", "quality");
    } finally {
      vi.useRealTimers();
    }
  });

  it("creates the same standalone Figma image source from the pointer drag-out event", () => {
    const add = vi.fn(() => "figma-image-1");
    const update = vi.fn();
    const workspaceApi = api({ add, update });
    render(
      <Workspace
        ws={workspace({
          wins: [],
          view: { x: 20, y: 30, zoom: 2 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 12,
      right: 1010,
      bottom: 812,
      width: 1000,
      height: 800,
      x: 10,
      y: 12,
      toJSON: () => ({}),
    } as DOMRect);

    window.dispatchEvent(
      new CustomEvent(FIGMA_IMAGE_DROP_EVENT, {
        detail: {
          payload: {
            snapshotRunId: "fs-123",
            screenId: "1:102746",
            name: "Kontokorrentkredit hinzufügen",
            imageSrc: "/api/figma/snapshots/fs-123/screens/1/image",
          },
          clientX: 450,
          clientY: 260,
        },
      }),
    );

    expect(add).toHaveBeenCalledWith("figmaImage", {
      snapshotRunId: "fs-123",
      screenId: "1:102746",
      selectedScreenName: "Kontokorrentkredit hinzufügen",
      imageSrc: "/api/figma/snapshots/fs-123/screens/1/image",
    });
    expect(update).toHaveBeenCalledWith("figma-image-1", { x: -70, y: 81, w: 560, h: 420 });
  });

  it("maps a workspace drop point through pan and zoom into connector window origin", () => {
    const origin = workspaceDropPointToWindowOrigin({
      clientX: 450,
      clientY: 260,
      rect: {
        left: 10,
        top: 12,
        right: 1010,
        bottom: 812,
        width: 1000,
        height: 800,
        x: 10,
        y: 12,
        toJSON: () => ({}),
      } as DOMRect,
      view: { x: 20, y: 30, zoom: 2 },
    });

    expect(origin).toEqual({ x: 80, y: 81 });
  });

  it("starts a connection from a port with Enter key activation", async () => {
    const startConnect = vi.fn();
    const workspaceApi = api({ startConnect });
    const wins = [appWindow({ id: "agents-1", type: "agents", z: 1 })];
    const user = userEvent.setup();

    render(
      <Workspace
        ws={workspace({ wins, api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const port = screen.getByRole("button", { name: /connect agents from top edge/i });
    port.focus();
    await user.keyboard("{Enter}");

    expect(startConnect).toHaveBeenCalledTimes(1);
    expect(startConnect).toHaveBeenCalledWith(
      "agents-1",
      expect.objectContaining({ clientX: expect.any(Number), clientY: expect.any(Number) }),
    );
  });

  it("confirms an in-flight connection with Enter on a valid target's port (WCAG 2.1.1)", async () => {
    // Keyboard users can START a connect flow but previously had no keyboard
    // path to COMPLETE it — Enter on the target port must confirm, not start
    // a new flow from the target window (audit C004).
    const confirmConnect = vi.fn();
    const startConnect = vi.fn();
    const workspaceApi = api({ confirmConnect, startConnect });
    const wins = [
      appWindow({ id: "agents-1", type: "agents", z: 1 }),
      appWindow({ id: "files-1", type: "files", x: 420, z: 2 }),
    ];
    const user = userEvent.setup();

    render(
      <Workspace
        ws={workspace({
          wins,
          connecting: { from: "agents-1", x: 100, y: 100 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // uiux-fix F031 C297 — port labels are window-scoped, so the files-1 target
    // port is addressable by name directly.
    const targetPort = screen.getByRole("button", { name: /connect files from top edge/i });
    expect(targetPort).toBeDefined();
    (targetPort as HTMLElement).focus();
    await user.keyboard("{Enter}");

    expect(confirmConnect).toHaveBeenCalledTimes(1);
    expect(confirmConnect).toHaveBeenCalledWith("files-1", expect.any(Object));
    expect(startConnect).not.toHaveBeenCalled();
  });

  it("keeps Enter on an invalid target's port starting a new flow (pointer parity)", async () => {
    // agents↔agents is not connectable (canConnect rejects same types), so the
    // target stays an invalid drop target and Enter restarts the flow from it —
    // identical to today's pointer behaviour on invalid targets.
    const confirmConnect = vi.fn();
    const startConnect = vi.fn();
    const workspaceApi = api({ confirmConnect, startConnect });
    const wins = [
      appWindow({ id: "agents-1", type: "agents", z: 1 }),
      appWindow({ id: "agents-2", type: "agents", x: 420, z: 2 }),
    ];
    const user = userEvent.setup();

    render(
      <Workspace
        ws={workspace({
          wins,
          connecting: { from: "agents-1", x: 100, y: 100 },
          api: workspaceApi,
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    const targetPort = screen.getAllByRole("button", { name: /connect agents from top edge/i })[1];
    expect(targetPort).toBeDefined();
    (targetPort as HTMLElement).focus();
    await user.keyboard("{Enter}");

    expect(confirmConnect).not.toHaveBeenCalled();
    expect(startConnect).toHaveBeenCalledTimes(1);
    expect(startConnect).toHaveBeenCalledWith("agents-2", expect.any(Object));
  });

  it("announces async connection acknowledgement without calling success a cancellation", async () => {
    const wins = [
      appWindow({ id: "files-1", type: "files" }),
      appWindow({ id: "chat-1", type: "chat" }),
    ];
    const props = { wsRef: createRef<HTMLDivElement>(), onNewChat: (): void => undefined };
    const { container, rerender } = render(
      <Workspace
        {...props}
        ws={workspace({ wins, connecting: { from: "files-1", x: 100, y: 100 } })}
      />,
    );
    await wordsLoaded();
    rerender(
      <Workspace
        {...props}
        ws={workspace({ wins, connecting: null, connectionOutcome: { kind: "pending" } })}
      />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe(
      "Connecting…",
    );
    rerender(
      <Workspace
        {...props}
        ws={workspace({
          wins,
          connecting: null,
          conns: [{ id: "files-1~chat-1", a: "files-1", b: "chat-1" }],
          connectionOutcome: { kind: "connected", fromId: "files-1", toId: "chat-1" },
        })}
      />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toMatch(
      /^Connected/,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).not.toContain(
      "cancelled",
    );
    rerender(
      <Workspace {...props} ws={workspace({ wins, connectionOutcome: { kind: "rejected" } })} />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe(
      "Unable to connect scope.",
    );
    rerender(
      <Workspace
        {...props}
        ws={workspace({ wins, connectionOutcome: { kind: "not-connected" } })}
      />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe(
      "Could not connect.",
    );
    rerender(
      <Workspace {...props} ws={workspace({ wins, connectionOutcome: { kind: "cancelled" } })} />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe(
      "Connection cancelled",
    );
  });

  it("announces an earlier acknowledgement while a different connection gesture is active", async () => {
    const wins = [
      appWindow({ id: "files-1", type: "files" }),
      appWindow({ id: "chat-1", type: "chat" }),
      appWindow({ id: "files-2", type: "files" }),
    ];
    const props = { wsRef: createRef<HTMLDivElement>(), onNewChat: (): void => undefined };
    const connecting = { from: "files-2", x: 100, y: 100 };
    const { container, rerender } = render(
      <Workspace
        {...props}
        ws={workspace({ wins, connecting, connectionOutcome: { kind: "pending" } })}
      />,
    );
    await wordsLoaded();
    rerender(
      <Workspace
        {...props}
        ws={workspace({
          wins,
          connecting,
          conns: [{ id: "files-1~chat-1", a: "files-1", b: "chat-1" }],
          connectionOutcome: { kind: "connected", fromId: "files-1", toId: "chat-1" },
        })}
      />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toMatch(
      /^Connected/,
    );
  });

  it("retains an acknowledgement arriving in the same render as a newer gesture starts", async () => {
    const wins = [
      appWindow({ id: "files-1", type: "files" }),
      appWindow({ id: "chat-1", type: "chat" }),
    ];
    const props = { wsRef: createRef<HTMLDivElement>(), onNewChat: (): void => undefined };
    const { container, rerender } = render(
      <Workspace {...props} ws={workspace({ wins, connectionOutcome: { kind: "pending" } })} />,
    );
    await wordsLoaded();
    rerender(
      <Workspace
        {...props}
        ws={workspace({
          wins,
          connecting: { from: "files-1", x: 0, y: 0 },
          conns: [{ id: "files-1~chat-1", a: "files-1", b: "chat-1" }],
          connectionOutcome: { kind: "connected", fromId: "files-1", toId: "chat-1" },
        })}
      />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toMatch(
      /^Connected/,
    );
  });

  it("announces a later gesture cancellation when its previous acknowledgement is unchanged", async () => {
    const wins = [
      appWindow({ id: "files-1", type: "files" }),
      appWindow({ id: "chat-1", type: "chat" }),
    ];
    const props = { wsRef: createRef<HTMLDivElement>(), onNewChat: (): void => undefined };
    const connectionOutcome = { kind: "connected", fromId: "files-1", toId: "chat-1" } as const;
    const conns = [{ id: "files-1~chat-1", a: "files-1", b: "chat-1" }];
    const { container, rerender } = render(
      <Workspace {...props} ws={workspace({ wins, conns, connectionOutcome })} />,
    );
    await wordsLoaded();
    rerender(
      <Workspace
        {...props}
        ws={workspace({
          wins,
          conns,
          connectionOutcome,
          connecting: { from: "files-1", x: 100, y: 100 },
        })}
      />,
    );
    rerender(
      <Workspace {...props} ws={workspace({ wins, conns, connectionOutcome, connecting: null })} />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe(
      "Connection cancelled",
    );
  });

  it("keeps the acknowledged endpoint announcement when another edge changes", async () => {
    const wins = [
      appWindow({ id: "files-1", type: "files" }),
      appWindow({ id: "chat-1", type: "chat" }),
      appWindow({ id: "agents-1", type: "agents" }),
    ];
    const connectionOutcome = { kind: "connected", fromId: "files-1", toId: "chat-1" } as const;
    const conns = [{ id: "files-1~chat-1", a: "files-1", b: "chat-1" }];
    const props = { wsRef: createRef<HTMLDivElement>(), onNewChat: (): void => undefined };
    const { container, rerender } = render(
      <Workspace {...props} ws={workspace({ wins, conns, connectionOutcome })} />,
    );
    await wordsLoaded();
    const acknowledged = container.querySelector('.sr-only[aria-live="polite"]')?.textContent;
    expect(acknowledged).toMatch(/^Connected/);
    rerender(
      <Workspace
        {...props}
        ws={workspace({
          wins,
          conns: [...conns, { id: "agents-1~files-1", a: "agents-1", b: "files-1" }],
          connectionOutcome,
        })}
      />,
    );
    expect(container.querySelector('.sr-only[aria-live="polite"]')?.textContent).toBe(acknowledged);
  });

  it("announces the connect flow in a polite live region", async () => {
    const wins = [
      appWindow({ id: "agents-1", type: "agents", z: 1 }),
      appWindow({ id: "files-1", type: "files", x: 420, z: 2 }),
    ];
    const { container } = render(
      <Workspace
        ws={workspace({ wins, connecting: { from: "agents-1", x: 100, y: 100 } })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();

    const live = container.querySelector('.sr-only[aria-live="polite"]');
    expect(live).not.toBeNull();
    expect(live?.textContent).toMatch(/connecting from/i);
    expect(live?.textContent).toMatch(/escape to cancel/i);
  });
});

describe("WC-01 — keyboard pan on the workspace surface (WCAG 2.1.1)", () => {
  it("workspace surface is keyboard-focusable (tabIndex=0)", () => {
    render(
      <Workspace
        ws={workspace({})}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    expect(surface.tabIndex).toBe(0);
  });

  it("uses primary-button empty-canvas drag for marquee selection, not panning", () => {
    const panBy = vi.fn();
    const replaceSelection = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: { ...workspaceApi, replaceSelection } })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.pointerDown(surface, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 130, clientY: 115 });
    expect(surface).toHaveAttribute("data-marquee", "true");
    fireEvent.pointerUp(window);

    expect(panBy).not.toHaveBeenCalled();
    expect(replaceSelection).toHaveBeenCalledWith([]);
    expect(surface).not.toHaveAttribute("data-marquee");
  });

  it("issue #2710 audit — starting a marquee clears a stale text selection", async () => {
    // startMarqueeSelection calls preventDefault() on the canvas pointerdown
    // (see the ADR-0123 D6 comment above tryHandleWorkspaceClipboardShortcut),
    // which also suppresses the browser's own default action of collapsing
    // any existing selection to the click point. Verified against real
    // Chromium: without an explicit clear, a text selection left over from an
    // earlier interaction (e.g. copying text out of a file preview) survives
    // completely untouched through a marquee drag on the canvas background.
    // hasActiveTextSelection() would then treat that stale selection as "the
    // user is copying selected text" and silently decline the Ctrl+C the
    // marquee was just built for — the exact legitimate window-copy case
    // issue #2710 must not break.
    const { container } = render(
      <Workspace
        ws={workspace({ wins: [appWindow({ id: "agents-1", type: "agents" })] })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();
    const text = document.createElement("p");
    text.textContent = "leftover selected text";
    windowEl?.appendChild(text);
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    expect(window.getSelection()?.isCollapsed).toBe(false);

    const surface = screen.getByRole("main", { name: "Workspace surface" });
    fireEvent.pointerDown(surface, { button: 0, clientX: 100, clientY: 100 });

    expect(window.getSelection()?.isCollapsed).toBe(true);
    fireEvent.pointerUp(window);
  });

  it("keeps middle-button workspace panning available for mouse users", () => {
    const panBy = vi.fn();
    render(
      <Workspace
        ws={workspace({ api: api({ panBy }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.pointerDown(surface, { button: 1, clientX: 100, clientY: 100 });
    expect(surface).toHaveAttribute("data-panning", "true");
    fireEvent.pointerMove(window, { clientX: 130, clientY: 115 });

    fireEvent.pointerUp(window);
    expect(panBy).toHaveBeenCalledWith(30, 15);
    expect(surface).not.toHaveAttribute("data-panning");
  });

  it("does not let Space plus primary drag over a window steal window interactions", async () => {
    const focus = vi.fn();
    const panBy = vi.fn();
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const workspaceApi = api({ focus, panBy });
    const { container } = render(
      <Workspace
        ws={workspace({ wins, api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();

    fireEvent.keyDown(window, { key: " ", code: "Space" });
    expect(surface).toHaveAttribute("data-hand-tool", "true");

    fireEvent.pointerDown(windowEl as HTMLElement, { button: 0, clientX: 100, clientY: 100 });
    expect(surface).not.toHaveAttribute("data-panning");

    fireEvent.pointerMove(window, { clientX: 130, clientY: 115 });
    fireEvent.pointerUp(window);
    fireEvent.keyUp(window, { key: " ", code: "Space" });

    expect(panBy).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledWith("agents-1");
    expect(surface).not.toHaveAttribute("data-panning");
    expect(surface).not.toHaveAttribute("data-hand-tool");
  });

  it("pans the free board with Space plus primary drag", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(window, { key: " ", code: "Space" });
    expect(surface).toHaveAttribute("data-hand-tool", "true");
    fireEvent.pointerDown(surface, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 130, clientY: 115 });
    fireEvent.pointerUp(window);
    fireEvent.keyUp(window, { key: " ", code: "Space" });

    expect(panBy).toHaveBeenCalledWith(30, 15);
    expect(surface).not.toHaveAttribute("data-panning");
    expect(surface).not.toHaveAttribute("data-hand-tool");
  });

  it("selects intersecting windows with a primary-button marquee on empty canvas", () => {
    const replaceSelection = vi.fn();
    const panBy = vi.fn();
    const wins = [
      appWindow({ id: "agents-1", type: "agents", x: 40, y: 40, w: 120, h: 90 }),
      appWindow({ id: "files-1", type: "files", x: 360, y: 80, w: 140, h: 120 }),
      appWindow({ id: "chat-1", type: "chat", x: 180, y: 260, w: 180, h: 120 }),
    ];
    render(
      <Workspace
        ws={workspace({ wins, api: api({ panBy, replaceSelection }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.pointerDown(surface, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { clientX: 210, clientY: 170 });

    expect(screen.getByTestId("workspace-marquee")).toBeInTheDocument();
    expect(surface).toHaveAttribute("data-marquee", "true");
    expect(panBy).not.toHaveBeenCalled();

    fireEvent.pointerUp(window);

    expect(replaceSelection).toHaveBeenCalledWith(["agents-1"]);
    expect(surface).not.toHaveAttribute("data-marquee");
  });

  it("projects marquee hit-testing through the current pan and zoom", () => {
    const replaceSelection = vi.fn();
    const wins = [
      appWindow({ id: "agents-1", type: "agents", x: 40, y: 40, w: 120, h: 90 }),
      appWindow({ id: "files-1", type: "files", x: 220, y: 40, w: 120, h: 90 }),
    ];
    render(
      <Workspace
        ws={workspace({
          wins,
          view: { x: 100, y: 50, zoom: 2 },
          api: api({ replaceSelection }),
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 10,
      top: 20,
      right: 810,
      bottom: 620,
      width: 800,
      height: 600,
      x: 10,
      y: 20,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.pointerDown(surface, { button: 0, clientX: 180, clientY: 140 });
    fireEvent.pointerMove(window, { clientX: 450, clientY: 340 });
    fireEvent.pointerUp(window);

    expect(replaceSelection).toHaveBeenCalledWith(["agents-1"]);
  });

  it("adds and toggles marquee hits with keyboard modifiers", () => {
    const replaceSelection = vi.fn();
    const wins = [
      appWindow({ id: "agents-1", type: "agents", x: 40, y: 40, w: 120, h: 90 }),
      appWindow({ id: "files-1", type: "files", x: 220, y: 40, w: 120, h: 90 }),
    ];
    const { rerender } = render(
      <Workspace
        ws={workspace({
          wins,
          selection: { focusedWindowId: "files-1", selectedWindowIds: ["files-1"] },
          api: api({ replaceSelection }),
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.pointerDown(surface, { button: 0, shiftKey: true, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { clientX: 180, clientY: 150 });
    fireEvent.pointerUp(window);
    expect(replaceSelection).toHaveBeenLastCalledWith(["files-1", "agents-1"]);

    rerender(
      <Workspace
        ws={workspace({
          wins,
          selection: {
            focusedWindowId: "agents-1",
            selectedWindowIds: ["files-1", "agents-1"],
          },
          api: api({ replaceSelection }),
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    fireEvent.pointerDown(surface, { button: 0, metaKey: true, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { clientX: 180, clientY: 150 });
    fireEvent.pointerUp(window);

    expect(replaceSelection).toHaveBeenLastCalledWith(["files-1"]);
  });

  it("cancels a marquee without changing selection", () => {
    const replaceSelection = vi.fn();
    const wins = [appWindow({ id: "agents-1", type: "agents", x: 40, y: 40, w: 120, h: 90 })];
    render(
      <Workspace
        ws={workspace({ wins, api: api({ replaceSelection }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.pointerDown(surface, { button: 0, clientX: 20, clientY: 20 });
    fireEvent.pointerMove(window, { clientX: 180, clientY: 150 });
    expect(screen.getByTestId("workspace-marquee")).toBeInTheDocument();

    fireEvent.pointerCancel(window);

    expect(replaceSelection).not.toHaveBeenCalled();
    expect(screen.queryByTestId("workspace-marquee")).toBeNull();
  });

  it("clears selection when a replacement marquee hits no windows", () => {
    const replaceSelection = vi.fn();
    const wins = [appWindow({ id: "agents-1", type: "agents", x: 40, y: 40, w: 120, h: 90 })];
    render(
      <Workspace
        ws={workspace({
          wins,
          selection: { focusedWindowId: "agents-1", selectedWindowIds: ["agents-1"] },
          api: api({ replaceSelection }),
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 800,
      bottom: 600,
      width: 800,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);

    fireEvent.pointerDown(surface, { button: 0, clientX: 300, clientY: 300 });
    fireEvent.pointerMove(window, { clientX: 440, clientY: 420 });
    fireEvent.pointerUp(window);

    expect(replaceSelection).toHaveBeenCalledWith([]);
  });

  it("routes workspace-owned copy and paste keyboard commands", () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 1, limitReached: false }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows, pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const copy = createEvent.keyDown(surface, { key: "c", ctrlKey: true });
    const paste = createEvent.keyDown(surface, { key: "v", metaKey: true });

    fireEvent(surface, copy);
    fireEvent(surface, paste);

    expect(copySelectedWindows).toHaveBeenCalledTimes(1);
    expect(pasteCopiedWindows).toHaveBeenCalledTimes(1);
    expect(copy.defaultPrevented).toBe(true);
    expect(paste.defaultPrevented).toBe(true);
  });

  it("stops an acted-on workspace shortcut before the window-level shortcut dispatcher", () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
    const windowDispatcher = vi.fn();
    window.addEventListener("keydown", windowDispatcher);
    try {
      render(
        <Workspace
          ws={workspace({ api: api({ copySelectedWindows }) })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      const surface = screen.getByRole("main", { name: "Workspace surface" });

      fireEvent.keyDown(surface, { key: "c", ctrlKey: true, bubbles: true });

      expect(copySelectedWindows).toHaveBeenCalledOnce();
      expect(windowDispatcher).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", windowDispatcher);
    }
  });

  it("preserves propagation when a workspace shortcut has no canvas action", () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 0, skipped: 0, overflow: 0 }));
    const windowDispatcher = vi.fn();
    window.addEventListener("keydown", windowDispatcher);
    try {
      render(
        <Workspace
          ws={workspace({ api: api({ copySelectedWindows }) })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      const surface = screen.getByRole("main", { name: "Workspace surface" });

      fireEvent.keyDown(surface, { key: "c", ctrlKey: true, bubbles: true });

      expect(copySelectedWindows).toHaveBeenCalledOnce();
      expect(windowDispatcher).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", windowDispatcher);
    }
  });

  it("cancels the current connection before clearing the selected Files window", () => {
    const clearSelection = vi.fn();
    const cancelConnect = vi.fn(() => true);
    const windowDispatcher = vi.fn();
    window.addEventListener("keydown", windowDispatcher);
    try {
      render(
        <Workspace
          ws={workspace({
            wins: [appWindow({ id: "files-1", type: "files" })],
            // The gesture can start before React publishes the connecting snapshot.
            connecting: null,
            selection: { focusedWindowId: "files-1", selectedWindowIds: ["files-1"] },
            api: api({ clearSelection, cancelConnect }),
          })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      const surface = screen.getByRole("main", { name: "Workspace surface" });
      const escape = createEvent.keyDown(surface, { key: "Escape", bubbles: true });

      fireEvent(surface, escape);

      expect(cancelConnect).toHaveBeenCalledOnce();
      expect(clearSelection).not.toHaveBeenCalled();
      expect(windowDispatcher).not.toHaveBeenCalled();
      expect(escape.defaultPrevented).toBe(true);
    } finally {
      window.removeEventListener("keydown", windowDispatcher);
    }
  });

  it.each(["surface"] as const)(
    "clears workspace selection with Escape from the focused %s",
    (target) => {
      const clearSelection = vi.fn();
      const wins = [appWindow({ id: "agents-1", type: "agents" })];
      render(
        <Workspace
          ws={workspace({
            wins,
            selection: { focusedWindowId: "agents-1", selectedWindowIds: ["agents-1"] },
            api: api({ clearSelection }),
          })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      const surface = screen.getByRole("main", { name: `Workspace ${target}` });
      const escape = createEvent.keyDown(surface, { key: "Escape" });

      fireEvent(surface, escape);

      expect(clearSelection).toHaveBeenCalledTimes(1);
      expect(escape.defaultPrevented).toBe(true);
    },
  );

  it("stops an acted-on Escape but preserves an unhandled Escape", () => {
    const clearSelection = vi.fn();
    const windowDispatcher = vi.fn();
    window.addEventListener("keydown", windowDispatcher);
    try {
      const { rerender } = render(
        <Workspace
          ws={workspace({
            selection: { focusedWindowId: "agents-1", selectedWindowIds: ["agents-1"] },
            api: api({ clearSelection }),
          })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      fireEvent.keyDown(screen.getByRole("main", { name: "Workspace surface" }), {
        key: "Escape",
        bubbles: true,
      });
      expect(clearSelection).toHaveBeenCalledOnce();
      expect(windowDispatcher).not.toHaveBeenCalled();

      rerender(
        <Workspace
          ws={workspace({ api: api({ clearSelection }) })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      fireEvent.keyDown(screen.getByRole("main", { name: "Workspace surface" }), {
        key: "Escape",
        bubbles: true,
      });
      expect(clearSelection).toHaveBeenCalledOnce();
      expect(windowDispatcher).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keydown", windowDispatcher);
    }
  });

  it("announces the current selected-window count through a live region", () => {
    const wins = [
      appWindow({ id: "agents-1", type: "agents" }),
      appWindow({ id: "files-1", type: "files", x: 420 }),
    ];
    render(
      <Workspace
        ws={workspace({
          wins,
          selection: {
            focusedWindowId: "files-1",
            selectedWindowIds: ["agents-1", "files-1"],
          },
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const status = screen.getByTestId("workspace-selection-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveTextContent("2 workspace windows selected");
  });

  it("issue #2150 — routes copy and paste commands from a focused window's chrome, not only the bare surface", async () => {
    // Completing a marquee-select (or clicking a window's header/body) leaves
    // focus on the window's own section, never on the bare <main> surface —
    // startMarqueeSelection calls preventDefault() on pointerdown, which
    // suppresses the browser's default focus-on-mousedown. Copy/paste must
    // still work from there, or it silently no-ops after the exact gesture
    // users perform to build a selection.
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 1, limitReached: false }));
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins, api: api({ copySelectedWindows, pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();

    const copy = createEvent.keyDown(windowEl as HTMLElement, { key: "c", ctrlKey: true });
    const paste = createEvent.keyDown(windowEl as HTMLElement, { key: "v", ctrlKey: true });
    fireEvent(windowEl as HTMLElement, copy);
    fireEvent(windowEl as HTMLElement, paste);

    expect(copySelectedWindows).toHaveBeenCalledTimes(1);
    expect(pasteCopiedWindows).toHaveBeenCalledTimes(1);
    expect(copy.defaultPrevented).toBe(true);
    expect(paste.defaultPrevented).toBe(true);
  });

  it("does not intercept copy and paste commands from an embedded text-entry control (ADR-0123 D6)", async () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 1, limitReached: false }));
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins, api: api({ copySelectedWindows, pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();
    const input = document.createElement("input");
    windowEl?.appendChild(input);

    fireEvent.keyDown(input, { key: "c", ctrlKey: true });
    fireEvent.keyDown(input, { key: "v", ctrlKey: true });

    expect(copySelectedWindows).not.toHaveBeenCalled();
    expect(pasteCopiedWindows).not.toHaveBeenCalled();
  });

  it("issue #2710 — yields Ctrl+C to the native text copy while a text selection is active", async () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({
          wins,
          selection: { focusedWindowId: "agents-1", selectedWindowIds: ["agents-1"] },
          api: api({ copySelectedWindows }),
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();
    const text = document.createElement("p");
    text.textContent = "selectable message text";
    windowEl?.appendChild(text);
    const range = document.createRange();
    range.selectNodeContents(text);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    try {
      const copy = createEvent.keyDown(windowEl as HTMLElement, { key: "c", ctrlKey: true });
      fireEvent(windowEl as HTMLElement, copy);

      expect(copySelectedWindows).not.toHaveBeenCalled();
      expect(copy.defaultPrevented).toBe(false);
    } finally {
      selection?.removeAllRanges();
    }
  });

  it("issue #2150 — reports over-cap windows as not fitting, never as 'not duplicable'", async () => {
    // The clipboard's per-copy cap and genuine ineligibility are different
    // reasons. Announcing a duplicable window as "not duplicable" because it
    // exceeded the cap tells the user something false about their workspace.
    const copySelectedWindows = vi.fn(() => ({ captured: 32, skipped: 0, overflow: 8 }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });

    const status = screen.getByTestId("workspace-clipboard-status");
    expect(status).toHaveTextContent("32 windows copied · 8 more windows did not fit this copy");
    expect(status).not.toHaveTextContent("not duplicable");
  });

  it("issue #2150 — reports each clipboard outcome as a body-free client diagnostic", async () => {
    // AGENTS.md §8: a change to product runtime behaviour must be
    // reconstructable from the activity log alone. Cut removes windows, so a
    // support bundle has to show which command ran and its counts — never a
    // window id, title or path.
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => {
      diagnostics.push(message);
    });
    try {
      const copySelectedWindows = vi.fn(() => ({ captured: 2, skipped: 1, overflow: 0 }));
      const cutSelectedWindows = vi.fn(() =>
        cutResult(
          { captured: 3, skipped: 0, overflow: 0 },
          { captured: 2, skipped: 0, overflow: 0 },
        ),
      );
      const pasteCopiedWindows = vi.fn(() => ({ pasted: 4, limitReached: true }));
      render(
        <Workspace
          ws={workspace({
            api: api({ copySelectedWindows, cutSelectedWindows, pasteCopiedWindows }),
          })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      const surface = screen.getByRole("main", { name: "Workspace surface" });

      fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
      fireEvent.keyDown(surface, { key: "x", ctrlKey: true });
      fireEvent.keyDown(surface, { key: "v", ctrlKey: true });

      await waitFor(() => expect(diagnostics).toHaveLength(3));
      // Copy and paste report synchronously; cut reports only once its teardown
      // settles, so it lands last here even though its key was pressed second.
      expect(diagnostics).toContain("workspace-clipboard: copy captured=2 skipped=1 overflow=0");
      expect(diagnostics).toContain("workspace-clipboard: paste pasted=4 limitReached=true");
      // Cut reports what actually left the workspace, not what it captured.
      expect(diagnostics.at(-1)).toBe("workspace-clipboard: cut captured=2 skipped=0 overflow=0");
      for (const line of diagnostics) {
        expect(line).not.toMatch(/agents-1|files-1|chat|\//u);
      }
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("issue #2150 — announces the no-op outcomes too, never a silent shortcut", async () => {
    // ADR-0123 D6 requires EVERY copy/cut/paste to report its outcome, including
    // why nothing happened. A silent shortcut is the original "I pressed it and
    // nothing happened" complaint, just moved to the empty cases.
    const copySelectedWindows = vi.fn(() => ({ captured: 0, skipped: 0, overflow: 0 }));
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 0, limitReached: false }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows, pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const status = (): HTMLElement => screen.getByTestId("workspace-clipboard-status");

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
    expect(status()).toHaveTextContent("Select one or more windows first");

    fireEvent.keyDown(surface, { key: "v", ctrlKey: true });
    await waitFor(() => expect(status()).toHaveTextContent("Nothing to paste"));
  });

  it("issue #2150 — says the workspace is full when a paste hits the window limit", async () => {
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 0, limitReached: true }));
    render(
      <Workspace
        ws={workspace({ api: api({ pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();

    fireEvent.keyDown(screen.getByRole("main", { name: "Workspace surface" }), {
      key: "v",
      ctrlKey: true,
    });

    expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent(
      "The workspace has no room for more windows",
    );
  });

  it("issue #2150 — announces both remainder reasons when a capture hits the cap AND skips windows", async () => {
    // ADR-0123 D8 requires the two reasons to be counted AND announced
    // separately. Reporting only the overflow silently drops the fact that some
    // selected windows can never be duplicated at all.
    const copySelectedWindows = vi.fn(() => ({ captured: 32, skipped: 2, overflow: 5 }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });

    const status = screen.getByTestId("workspace-clipboard-status");
    expect(status).toHaveTextContent("32 windows copied");
    expect(status).toHaveTextContent("5 more windows did not fit this copy");
    expect(status).toHaveTextContent("2 selected windows skipped (not duplicable)");
  });

  it("issue #2710 — Escape still clears the selection from a read-only selectable pane", async () => {
    // Making file previews/diffs selectable tagged them data-text-selectable,
    // which isTextEntryTarget treats as text entry. Escape must not be swallowed
    // there: the pane consumes no keystrokes, so Escape has no local meaning and
    // ADR-0123 D6 requires clearing the selection to stay keyboard reachable.
    const clearSelection = vi.fn();
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({
          wins,
          selection: { focusedWindowId: "agents-1", selectedWindowIds: ["agents-1"] },
          api: api({ clearSelection }),
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const windowEl = container.querySelector<HTMLElement>(".window");
    const pane = document.createElement("section");
    pane.setAttribute("data-text-selectable", "true");
    windowEl?.appendChild(pane);

    const escape = createEvent.keyDown(pane, { key: "Escape" });
    fireEvent(pane, escape);

    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(escape.defaultPrevented).toBe(true);
  });

  it("issue #2710 — Escape inside a real text input is left to that control", () => {
    const clearSelection = vi.fn();
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({
          wins,
          selection: { focusedWindowId: "agents-1", selectedWindowIds: ["agents-1"] },
          api: api({ clearSelection }),
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const windowEl = container.querySelector<HTMLElement>(".window");
    const input = document.createElement("input");
    windowEl?.appendChild(input);

    fireEvent.keyDown(input, { key: "Escape" });

    expect(clearSelection).not.toHaveBeenCalled();
  });

  it("issue #2710 / ADR-0123 D6 — does not intercept clipboard commands from a file tree", async () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 1, limitReached: false }));
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins, api: api({ copySelectedWindows, pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();
    const tree = document.createElement("ul");
    tree.setAttribute("role", "tree");
    const item = document.createElement("li");
    item.setAttribute("role", "treeitem");
    tree.appendChild(item);
    windowEl?.appendChild(tree);

    fireEvent.keyDown(item, { key: "c", ctrlKey: true });
    fireEvent.keyDown(item, { key: "v", ctrlKey: true });

    expect(copySelectedWindows).not.toHaveBeenCalled();
    expect(pasteCopiedWindows).not.toHaveBeenCalled();
  });

  it("issue #2150 — routes Ctrl+X to cut and announces the settled outcome", async () => {
    const cutSelectedWindows = vi.fn(() => cutResult({ captured: 2, skipped: 0, overflow: 0 }));
    render(
      <Workspace
        ws={workspace({ api: api({ cutSelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const cut = createEvent.keyDown(surface, { key: "x", ctrlKey: true });

    fireEvent(surface, cut);

    expect(cutSelectedWindows).toHaveBeenCalledTimes(1);
    expect(cut.defaultPrevented).toBe(true);
    // Cut announces once the teardown settles, so a refused unbind can never be
    // reported as a completed cut.
    await waitFor(() =>
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent("2 windows cut"),
    );
    const status = screen.getByTestId("workspace-clipboard-status");
    expect(status).toHaveAttribute("role", "status");
    expect(status).toHaveAttribute("aria-live", "polite");
    expect(status).toHaveAttribute("data-visible", "true");
  });

  it("issue #2150 — announces why a copy captured nothing instead of silently no-oping", async () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 0, skipped: 2, overflow: 0 }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const copy = createEvent.keyDown(surface, { key: "c", ctrlKey: true });

    fireEvent(surface, copy);

    // Nothing was captured, so the native copy keeps its default…
    expect(copy.defaultPrevented).toBe(false);
    // …but the user learns WHY nothing happened.
    expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent(
      "The selected windows can't be duplicated — chat and single-instance windows are excluded",
    );
  });

  it("issue #2150 — announces a partial copy together with the skipped count", async () => {
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 1, overflow: 0 }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });

    expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent(
      "1 window copied · 1 selected window skipped (not duplicable)",
    );
  });

  it("issue #2710 audit — re-announces two consecutive, identical clipboard outcomes", async () => {
    // A screen reader only re-announces a role="status" aria-live region on an
    // actual DOM mutation. Two Ctrl+C presses that both capture exactly one
    // window produce byte-identical announcement text; without something that
    // forces a fresh node, the second press would leave the live region's text
    // content unchanged and assistive tech would never speak it — the same
    // "pressed Ctrl+C and nothing happened" experience issue #2150 exists to
    // fix, just relocated to the second press of an identical outcome.
    const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
    const firstNode = screen.getByTestId("workspace-clipboard-status");
    expect(firstNode).toHaveTextContent("1 window copied");

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
    const secondNode = screen.getByTestId("workspace-clipboard-status");
    expect(secondNode).toHaveTextContent("1 window copied");

    // A screen reader keys its "did this change" check off DOM node identity
    // as much as text; a stable node with unchanged text is indistinguishable
    // from no announcement at all. The live-region node itself must be a new
    // element on the second, textually-identical announcement.
    expect(secondNode).not.toBe(firstNode);
  });

  it("issue #2150 — tells the user to select something when there was no selection", async () => {
    // captured: 0, skipped: 0 — an empty selection, not a failed duplication.
    // ADR-0123 D6 requires an outcome for THIS case too: staying silent is the
    // "I pressed the shortcut and nothing happened" report the pill exists to
    // answer, and an empty selection is exactly when a user needs telling.
    const copySelectedWindows = vi.fn(() => ({ captured: 0, skipped: 0, overflow: 0 }));
    render(
      <Workspace
        ws={workspace({ api: api({ copySelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });

    const status = screen.getByTestId("workspace-clipboard-status");
    expect(status).toHaveAttribute("data-visible", "true");
    expect(status).toHaveTextContent("Select one or more windows first");
  });

  it("issue #2150 — announces why a cut captured nothing instead of silently no-oping", async () => {
    const cutSelectedWindows = vi.fn(() => cutResult({ captured: 0, skipped: 2, overflow: 0 }));
    render(
      <Workspace
        ws={workspace({ api: api({ cutSelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const cut = createEvent.keyDown(surface, { key: "x", ctrlKey: true });

    fireEvent(surface, cut);

    // Nothing was cut, so the native cut/delete keeps its default…
    expect(cut.defaultPrevented).toBe(false);
    // …but the user learns WHY, using the same reason copy uses.
    await waitFor(() =>
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent(
        "The selected windows can't be duplicated — chat and single-instance windows are excluded",
      ),
    );
  });

  it("issue #2150 — announces a partial cut together with the skipped count", async () => {
    const cutSelectedWindows = vi.fn(() => cutResult({ captured: 1, skipped: 1, overflow: 0 }));
    render(
      <Workspace
        ws={workspace({ api: api({ cutSelectedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(surface, { key: "x", ctrlKey: true });

    await waitFor(() =>
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent(
        "1 window cut · 1 selected window skipped (not duplicable)",
      ),
    );
  });

  it("issue #2150 — announces the pasted count as singular and plural", async () => {
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 1, limitReached: false }));
    render(
      <Workspace
        ws={workspace({ api: api({ pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.keyDown(surface, { key: "v", ctrlKey: true });

    expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent("1 window pasted");

    pasteCopiedWindows.mockReturnValue({ pasted: 3, limitReached: false });
    fireEvent.keyDown(surface, { key: "v", ctrlKey: true });

    expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent("3 windows pasted");
  });

  it("issue #2150 — says there is nothing to paste rather than staying silent", async () => {
    // pasted: 0 (empty/expired clipboard) still owes the user a reason (D6).
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 0, limitReached: false }));
    render(
      <Workspace
        ws={workspace({ api: api({ pasteCopiedWindows }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    await wordsLoaded();
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const paste = createEvent.keyDown(surface, { key: "v", ctrlKey: true });

    fireEvent(surface, paste);

    // Nothing was pasted, so the native paste keeps its default…
    expect(paste.defaultPrevented).toBe(false);
    // …and the user still learns why.
    const status = screen.getByTestId("workspace-clipboard-status");
    expect(status).toHaveAttribute("data-visible", "true");
    expect(status).toHaveTextContent("Nothing to paste — copy or cut windows first");
  });

  it("issue #2150 — auto-hides the clipboard status pill after its visible window elapses", async () => {
    vi.useFakeTimers();
    try {
      const copySelectedWindows = vi.fn(() => ({ captured: 1, skipped: 0, overflow: 0 }));
      render(
        <Workspace
          ws={workspace({ api: api({ copySelectedWindows }) })}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      await wordsLoaded();
      const surface = screen.getByRole("main", { name: "Workspace surface" });

      fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveAttribute(
        "data-visible",
        "true",
      );
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent("1 window copied");

      // WorkspaceWords.tsx CLIPBOARD_STATUS_VISIBLE_MS is 6000ms — just under it, still visible.
      act(() => {
        vi.advanceTimersByTime(5999);
      });
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveAttribute(
        "data-visible",
        "true",
      );

      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveAttribute(
        "data-visible",
        "false",
      );
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not arm the Space hand tool when toggling a focused window selection", () => {
    const toggleWindowSelection = vi.fn();
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins, api: api({ toggleWindowSelection }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();
    const space = createEvent.keyDown(windowEl as HTMLElement, { key: " ", code: "Space" });

    fireEvent(windowEl as HTMLElement, space);

    expect(toggleWindowSelection).toHaveBeenCalledWith("agents-1");
    expect(space.defaultPrevented).toBe(true);
    expect(surface).not.toHaveAttribute("data-hand-tool");
  });

  it("activates an embedded window without starting marquee selection", () => {
    const replaceSelection = vi.fn();
    const panBy = vi.fn();
    const focus = vi.fn();
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins, api: api({ focus, panBy, replaceSelection }) })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();

    fireEvent.pointerDown(windowEl as HTMLElement, { button: 0, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(window, { clientX: 180, clientY: 150 });
    fireEvent.pointerUp(window);

    expect(replaceSelection).toHaveBeenCalledWith(["agents-1"]);
    expect(panBy).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledWith("agents-1");
  });

  it("does not pan the board from right click or macOS control click", () => {
    render(
      <Workspace
        ws={workspace({})}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.pointerDown(surface, { button: 2, clientX: 100, clientY: 100 });
    expect(surface).not.toHaveAttribute("data-panning");

    fireEvent.pointerDown(surface, { button: 0, ctrlKey: true, clientX: 100, clientY: 100 });
    expect(surface).not.toHaveAttribute("data-panning");
  });

  it("does not arm the Space hand tool from an interactive control", async () => {
    render(
      <Workspace
        ws={workspace({ wins: [] })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const button = await screen.findByRole("button", { name: "Start a new chat" });
    const event = createEvent.keyDown(button, { key: " ", code: "Space" });

    fireEvent(button, event);

    expect(event.defaultPrevented).toBe(false);
    expect(surface).not.toHaveAttribute("data-hand-tool");
  });

  it("does not start background panning while a modal interaction lock is active", () => {
    document.documentElement.setAttribute("data-keiko-modal-open", "true");
    try {
      render(
        <Workspace
          ws={workspace({})}
          wsRef={createRef<HTMLDivElement>()}
          onNewChat={() => undefined}
        />,
      );
      const surface = screen.getByRole("main", { name: "Workspace surface" });

      fireEvent.pointerDown(surface, { button: 1, clientX: 100, clientY: 100 });

      expect(surface).not.toHaveAttribute("data-panning");
      expect(document.body.style.userSelect).toBe("");
    } finally {
      document.documentElement.removeAttribute("data-keiko-modal-open");
    }
  });

  it("prevents text selection while the free workspace surface is actively panned", () => {
    render(
      <Workspace
        ws={workspace({})}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });

    fireEvent.pointerDown(surface, { button: 1, clientX: 100, clientY: 100 });
    expect(document.body.style.userSelect).toBe("none");

    fireEvent.pointerCancel(window);
    expect(document.body.style.userSelect).toBe("");
  });

  it("ArrowLeft pans content right (panBy +step, 0)", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    fireEvent.keyDown(surface, { key: "ArrowLeft", target: surface });
    expect(panBy).toHaveBeenCalledTimes(1);
    expect(panBy).toHaveBeenCalledWith(48, 0);
  });

  it("ArrowRight pans content left (panBy -step, 0)", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    fireEvent.keyDown(surface, { key: "ArrowRight", target: surface });
    expect(panBy).toHaveBeenCalledTimes(1);
    expect(panBy).toHaveBeenCalledWith(-48, 0);
  });

  it("ArrowUp pans content down (panBy 0, +step)", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    fireEvent.keyDown(surface, { key: "ArrowUp", target: surface });
    expect(panBy).toHaveBeenCalledTimes(1);
    expect(panBy).toHaveBeenCalledWith(0, 48);
  });

  it("ArrowDown pans content up (panBy 0, -step)", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    fireEvent.keyDown(surface, { key: "ArrowDown", target: surface });
    expect(panBy).toHaveBeenCalledTimes(1);
    expect(panBy).toHaveBeenCalledWith(0, -48);
  });

  it("Shift+ArrowRight uses a larger step (4×)", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    fireEvent.keyDown(surface, { key: "ArrowRight", shiftKey: true, target: surface });
    expect(panBy).toHaveBeenCalledTimes(1);
    expect(panBy).toHaveBeenCalledWith(-192, 0);
  });

  it("arrow keys call event.preventDefault()", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    const event = createEvent.keyDown(surface, { key: "ArrowDown" });
    // Simulate target === currentTarget by firing directly on surface
    fireEvent(surface, event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("non-arrow key does not call panBy", () => {
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    render(
      <Workspace
        ws={workspace({ api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = screen.getByRole("main", { name: "Workspace surface" });
    fireEvent.keyDown(surface, { key: "Tab", target: surface });
    fireEvent.keyDown(surface, { key: "Escape", target: surface });
    fireEvent.keyDown(surface, { key: " ", target: surface });
    expect(panBy).not.toHaveBeenCalled();
  });

  it("arrow key from a focused child window does not trigger panBy", () => {
    // Guard: event.target !== event.currentTarget when key bubbles from a child.
    const panBy = vi.fn();
    const workspaceApi = api({ panBy });
    const wins = [appWindow({ id: "agents-1", type: "agents", z: 1 })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins, api: workspaceApi })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    // Find a child inside the workspace (e.g., the window element) and fire
    // keyDown from it — it bubbles to the surface but target !== currentTarget.
    const windowEl = container.querySelector<HTMLElement>(".window");
    expect(windowEl).not.toBeNull();
    // Dispatch on the child; the event bubbles but target stays the child.
    fireEvent.keyDown(windowEl as HTMLElement, { key: "ArrowLeft", bubbles: true });
    expect(panBy).not.toHaveBeenCalled();
  });
});

describe("selection ring overlay stacking", () => {
  it("renders selected-window rings on their own z-layer so foreground windows cover them", () => {
    // Two overlapping windows: "back" (lower z) is selected, "front" (higher
    // z, unselected) overlaps it. The ring is a sibling overlay, but it must
    // not float above every foreground window; frontmost windows should cover
    // lower selected-window rings where they overlap.
    const wins = [
      appWindow({ id: "back", type: "agents", x: 40, y: 40, z: 1 }),
      appWindow({ id: "front", type: "files", x: 60, y: 60, z: 5 }),
    ];
    const { container } = render(
      <Workspace
        ws={workspace({
          wins,
          selection: { focusedWindowId: "back", selectedWindowIds: ["back"] },
        })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );

    const ring = screen.getByTestId("selection-ring-back");
    expect(container.querySelector('[data-testid="selection-ring-front"]')).toBeNull();
    const ringZIndex = Number(ring.style.zIndex);
    const backWindowZIndex = Number(
      (container.querySelector<HTMLElement>('.window[data-window-id="back"]') as HTMLElement).style
        .zIndex,
    );
    const frontWindowZIndex = Number(
      (container.querySelector<HTMLElement>('.window[data-window-id="front"]') as HTMLElement).style
        .zIndex,
    );
    expect(ringZIndex).toBe(backWindowZIndex);
    expect(ringZIndex).toBeLessThan(frontWindowZIndex);
  });

  it("renders no selection-ring overlays when nothing is selected", () => {
    const wins = [appWindow({ id: "agents-1", type: "agents" })];
    const { container } = render(
      <Workspace
        ws={workspace({ wins })}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    expect(container.querySelector('[data-testid^="selection-ring-"]')).toBeNull();
  });
});

// U-3: a window's body owns live state (a run, an open undo window, a window-scoped repository).
// Raising a window, selecting it, replacing its configuration object and minimizing or restoring
// it are all store updates of the same window: none of them may mount its body again.
describe("Workspace window body identity (U-3)", () => {
  interface MountCounts {
    mounts: number;
    unmounts: number;
  }
  function MountProbe({ counts }: { readonly counts: MountCounts }): ReactNode {
    useEffect(() => {
      counts.mounts += 1;
      return (): void => {
        counts.unmounts += 1;
      };
    }, [counts]);
    return <div data-testid="mount-probe" />;
  }

  it("keeps the body mounted while its window is raised, selected, re-configured and restored", async () => {
    const counts: MountCounts = { mounts: 0, unmounts: 0 };
    registerWindowRender("promptEnhancer", () => <MountProbe counts={counts} />);
    const wsRef = createRef<HTMLDivElement>();
    const first = appWindow({ id: "workbench-1", type: "promptEnhancer", z: 1, w: 900, h: 700 });
    const second = appWindow({ id: "git-1", type: "promptEnhancer", z: 2, w: 900, h: 700 });
    const view = render(
      <Workspace ws={workspace({ wins: [first, second] })} wsRef={wsRef} onNewChat={vi.fn()} />,
    );
    await act(async () => {
      await vi.dynamicImportSettled();
    });
    expect(counts).toEqual({ mounts: 2, unmounts: 0 });

    const configured = { ...first, cfg: { repositoryPath: "/repos/a" } };
    const steps: readonly Partial<UseWorkspaceResult>[] = [
      // Raise the first window: it takes the top z and the selection moves to it.
      {
        wins: [{ ...first, z: 3 }, second],
        selection: { focusedWindowId: "workbench-1", selectedWindowIds: ["workbench-1"] },
      },
      // The store replaces the window objects and their configuration identity.
      {
        wins: [
          { ...configured, z: 4 },
          { ...second, cfg: {} },
        ],
      },
      // Another order of the same windows, as a store that sorts by z would produce.
      { wins: [second, { ...configured, z: 4 }] },
      // Minimize and restore keep the body mounted but hidden.
      { wins: [second, { ...configured, z: 5, minimized: true }] },
      { wins: [second, { ...configured, z: 6, minimized: false }] },
    ];
    for (const step of steps) {
      view.rerender(<Workspace ws={workspace(step)} wsRef={wsRef} onNewChat={vi.fn()} />);
      await act(async () => {
        await vi.dynamicImportSettled();
      });
    }

    expect(counts).toEqual({ mounts: 2, unmounts: 0 });
  });
});
