import { createRef, useCallback, useState, type ReactNode, type RefObject } from "react";
import * as diagnostics from "@/lib/client-diagnostics";
import { act, createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceApi } from "../hooks/useWorkspace.types";
import { WindowFrame } from "./WindowFrame";
import type { AppWindow } from "./types";
import { localizedWindowTitle, registerWindowRender, WIN_TYPES } from "./WindowsRegistry";
import { translate, type I18nTranslate } from "@/lib/i18n";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { workspaceApiFixture } from "../../../../test-utils/workspace-api-fixture";

const originalPlatform = window.navigator.platform;

function stubPlatform(platform: string): void {
  Object.defineProperty(window.navigator, "platform", {
    value: platform,
    configurable: true,
  });
}

afterEach(() => {
  stubPlatform(originalPlatform);
  vi.restoreAllMocks();
});

function appWindow(patch: Partial<AppWindow> = {}): AppWindow {
  return {
    id: "agents-1",
    type: "agents",
    x: 40,
    y: 40,
    w: 420,
    h: 320,
    z: 1,
    cfg: {},
    max: false,
    zoom: 1,
    ...patch,
  };
}

function figmaViewWindow(patch: Partial<AppWindow> = {}): AppWindow {
  const { cfg: patchCfg, ...windowPatch } = patch;
  const cfg = {
    snapshotRunId: "figma-run-1",
    selectedScreenIdsJson: JSON.stringify(["screen-1"]),
    selectedScreenName: "Frame 1",
    ...(patchCfg ?? {}),
  };
  return appWindow({
    id: "figma-view-1",
    type: "figmaView",
    w: 360,
    h: 320,
    ...windowPatch,
    cfg,
  });
}

const api = workspaceApiFixture;

// The expected labels are DERIVED from the production producers (the shared catalog plus
// `localizedWindowTitle`), never restated here: a fixture that re-spelled "Minimize X window" would
// keep passing after the label moved into the i18n catalog and stopped being localized at all.
const enTranslate: I18nTranslate = (key, values) => translate("en", key, values);
const windowControlCases = (Object.keys(WIN_TYPES) as AppWindow["type"][]).map(
  (type) => [type, localizedWindowTitle(enTranslate, type)] as const,
);

function domRect(patch: Partial<DOMRect> = {}): DOMRect {
  return {
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 800,
    bottom: 600,
    width: 800,
    height: 600,
    toJSON: () => ({}),
    ...patch,
  } as DOMRect;
}

function workspaceRef(rect: DOMRect = domRect()): RefObject<HTMLElement | null> {
  const element = document.createElement("div");
  vi.spyOn(element, "getBoundingClientRect").mockReturnValue(rect);
  return { current: element };
}

function installAnimationFrameQueue(): {
  readonly frames: Map<number, FrameRequestCallback>;
  readonly flushNextFrame: () => void;
  readonly restore: () => void;
} {
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 0;
  const requestFrame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrameId += 1;
    frames.set(nextFrameId, callback);
    return nextFrameId;
  });
  const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    frames.delete(id);
  });
  return {
    frames,
    flushNextFrame: () => {
      const [frameId, callback] = Array.from(frames.entries())[0] ?? [];
      expect(frameId).toBeDefined();
      expect(callback).toBeDefined();
      frames.delete(frameId as number);
      callback?.(0);
    },
    restore: () => {
      requestFrame.mockRestore();
      cancelFrame.mockRestore();
    },
  };
}

function installAutoGrowHarness(): {
  readonly fireResize: () => void;
  readonly flushAnimationFrame: () => void;
  readonly flushAllAnimationFrames: () => void;
  readonly observerCount: () => number;
  readonly restore: () => void;
} {
  const callbacks: ResizeObserverCallback[] = [];
  const frames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalRequestAnimationFrame = window.requestAnimationFrame;
  const originalCancelAnimationFrame = window.cancelAnimationFrame;

  class MockResizeObserver implements ResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      callbacks.push(callback);
    }

    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    writable: true,
    value: MockResizeObserver,
  });
  window.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
    const id = nextFrameId;
    nextFrameId += 1;
    frames.set(id, callback);
    return id;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = ((id: number): void => {
    frames.delete(id);
  }) as typeof window.cancelAnimationFrame;

  const flushAnimationFrame = (): void => {
    const entry = frames.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (entry === undefined) return;
    const [id, callback] = entry;
    frames.delete(id);
    callback(0);
  };
  const flushAllAnimationFrames = (): void => {
    while (frames.size > 0) {
      flushAnimationFrame();
    }
  };

  return {
    fireResize: () => {
      callbacks.at(-1)?.([], {} as ResizeObserver);
      flushAnimationFrame();
    },
    flushAnimationFrame,
    flushAllAnimationFrames,
    observerCount: () => callbacks.length,
    restore: () => {
      if (originalResizeObserver === undefined) {
        Reflect.deleteProperty(globalThis, "ResizeObserver");
      } else {
        Object.defineProperty(globalThis, "ResizeObserver", {
          configurable: true,
          writable: true,
          value: originalResizeObserver,
        });
      }
      window.requestAnimationFrame = originalRequestAnimationFrame;
      window.cancelAnimationFrame = originalCancelAnimationFrame;
    },
  };
}

function setBodyMetrics(
  element: HTMLElement,
  metrics: { readonly clientHeight: number; readonly scrollHeight: number },
): void {
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    value: metrics.clientHeight,
  });
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    value: metrics.scrollHeight,
  });
}

describe("WindowFrame content zoom controls", () => {
  it.each(windowControlCases)(
    "orders %s window controls as minimize, maximize, close",
    (type, title) => {
      const { unmount } = render(
        <WindowFrame
          win={appWindow({ type })}
          top
          connState={null}
          linkRevision={0}
          api={api()}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const controls = screen.getByRole("group", {
        name: enTranslate("window.controls", { label: title }),
      });
      const buttons = Array.from(controls.querySelectorAll("button"));

      expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
        enTranslate("window.minimize", { label: title }),
        enTranslate("window.fullscreen", { label: title }),
        enTranslate("window.close", { label: title }),
      ]);

      unmount();
    },
  );

  it("keeps a header title that no longer fits readable as its tooltip", () => {
    render(
      <WindowFrame
        win={appWindow({ type: "files", w: 250 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const title = localizedWindowTitle(enTranslate, "files");
    expect(screen.getByTitle(title)).toHaveClass("win-title");
  });

  it("minimizes through the minimize window control", async () => {
    const minimize = vi.fn();
    const close = vi.fn();
    const user = userEvent.setup();

    render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ minimize, close })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Minimize Agents window" }));

    expect(minimize).toHaveBeenCalledWith("agents-1");
    expect(close).not.toHaveBeenCalled();
  });

  it("does not bubble a double click on content zoom controls to header maximize", async () => {
    const update = vi.fn();
    const maximize = vi.fn();
    const user = userEvent.setup();

    render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ update, maximize })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    await user.dblClick(screen.getByRole("button", { name: "Zoom Agents content in" }));

    expect(update).toHaveBeenCalled();
    expect(maximize).not.toHaveBeenCalled();
  });

  it("hides content zoom controls when Quality Intelligence is at its narrow width", () => {
    render(
      <WindowFrame
        win={appWindow({ type: "quality", id: "quality-1", w: 300, h: 420 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    expect(screen.getByRole("region", { name: "Quality Intelligence" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Zoom Quality Intelligence content out" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "100% — reset Quality Intelligence content zoom",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Zoom Quality Intelligence content in" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("group", { name: "Quality Intelligence window controls" }),
    ).toBeInTheDocument();
  });

  it("scales window chrome inside a stable outer workspace box", () => {
    const { container } = render(
      <WindowFrame
        win={appWindow({ w: 700, h: 420, zoom: 1.4 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const windowSection = container.querySelector<HTMLElement>(".window");
    const contentZoom = container.querySelector<HTMLElement>(".win-content-zoom");
    const body = container.querySelector<HTMLElement>(".win-body");
    expect(windowSection).not.toBeNull();
    expect(contentZoom).not.toBeNull();
    expect(body).not.toBeNull();
    expect(windowSection).toHaveStyle({
      left: "0px",
      top: "0px",
      width: "700px",
      height: "420px",
      transform: "translate3d(40px, 40px, 0)",
    });
    expect(windowSection?.style.zoom).toBe("");
    expect(contentZoom).toHaveStyle({
      width: "498.571px",
      height: "298.571px",
      maxWidth: "71.429%",
      transform: "scale(1.4)",
      transformOrigin: "0 0",
    });
    expect(windowSection?.style.zoom).toBe("");
    expect(body?.style.zoom).toBe("");
    expect(screen.getByRole("button", { name: "Zoom Agents content out" }).closest(".window")).toBe(
      windowSection,
    );
    expect(screen.getByRole("group", { name: "Agents window controls" }).closest(".window")).toBe(
      windowSection,
    );
  });

  // Safari, 2027-01-01: a new Chat window stayed an empty frame, its content counted as out of view.
  it.each([
    [
      "Safari",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
      "",
    ],
    [
      "Chrome",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
      "auto",
    ],
    [
      "headless Chromium",
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/143.0.0.0 Safari/537.36",
      "auto",
    ],
    ["Firefox", "Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0", "auto"],
  ])("skips a window out of view only where it comes back: %s", (_browser, userAgent, expected) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(userAgent);
    const { container } = render(
      <WindowFrame
        win={appWindow({ w: 700, h: 420 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );
    expect(container.querySelector<HTMLElement>(".win-body")?.style.contentVisibility ?? "").toBe(
      expected,
    );
  });

  it("clips scrollable window content inside the frame while leaving resize handles outside", () => {
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const frameClip = container.querySelector<HTMLElement>(".win-frame-clip");
    const contentZoom = container.querySelector<HTMLElement>(".win-content-zoom");
    const body = container.querySelector<HTMLElement>(".win-body");
    const southHandle = container.querySelector<HTMLElement>(".wz-s");

    expect(frameClip).not.toBeNull();
    expect(contentZoom).not.toBeNull();
    expect(body).not.toBeNull();
    expect(southHandle).not.toBeNull();
    expect(frameClip?.contains(contentZoom)).toBe(true);
    expect(frameClip?.contains(body)).toBe(true);
    expect(frameClip?.contains(southHandle)).toBe(false);
    expect(contentZoom?.style.minWidth).toBe("0px");
    expect(contentZoom?.style.minHeight).toBe("0px");
    expect(contentZoom?.style.overflow).toBe("clip");
  });

  it("caps normal-zoom content to a CSS-constrained outer frame without clipping", () => {
    const { container, rerender } = render(
      <WindowFrame
        win={appWindow({ id: "coding-1", type: "coding", w: 304, h: 420, zoom: 1 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const windowSection = container.querySelector<HTMLElement>(".window");
    const contentZoom = container.querySelector<HTMLElement>(".win-content-zoom");
    expect(windowSection).toHaveStyle({ width: "304px" });
    expect(contentZoom).toHaveStyle({ width: "302px", maxWidth: "100%", transform: "scale(1)" });

    rerender(
      <WindowFrame
        win={appWindow({ id: "coding-1", type: "coding", w: 304, h: 420, zoom: 0.5 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );
    expect(contentZoom?.style.maxWidth).toBe("");
    expect(contentZoom).toHaveStyle({ width: "604px", transform: "scale(0.5)" });
  });

  it.each([1, 1.1, 1.5, 2])(
    "keeps the zoom reset of a 380px Chat History window at %sx content zoom (#4596)",
    (zoom) => {
      const { container } = render(
        <WindowFrame
          win={appWindow({ id: "chatHistory", type: "chatHistory", w: 380, h: 520, zoom })}
          top
          connState={null}
          linkRevision={0}
          api={api()}
          wsRef={createRef<HTMLElement>()}
        />,
      );
      const header = container.querySelector<HTMLElement>(".win-head");
      expect(header?.getAttribute("data-zoomed")).toBe(zoom === 1 ? null : "true");
      expect(container.querySelector(".win-zoom .win-zpct")?.textContent).toBe(
        `${String(Math.round(zoom * 100))}%`,
      );
    },
  );

  it.each([
    [320, 1, false],
    [320, 0.5, true],
    [320, 2, true],
    [190, 2, false],
  ] as const)(
    "gives a %spx window a zoom group at %sx only while its zoomed header fits the reset: %s",
    (w, zoom, shown) => {
      const { container } = render(
        <WindowFrame
          win={appWindow({ id: "chatHistory", type: "chatHistory", w, h: 520, zoom })}
          top
          connState={null}
          linkRevision={0}
          api={api()}
          wsRef={createRef<HTMLElement>()}
        />,
      );
      expect(container.querySelector(".win-zoom .win-zpct") !== null).toBe(shown);
    },
  );

  it.each([
    ["chat", "chat-body"],
    ["governedGit", "git-body"],
  ] as const)(
    "keeps %s scrolling inside its working regions instead of the outer window body",
    (type, testId) => {
      registerWindowRender(type, () => <div data-testid={testId} />);
      const { container } = render(
        <WindowFrame
          win={appWindow({ type, w: 720, h: 560 })}
          top
          connState={null}
          linkRevision={0}
          api={api()}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const body = container.querySelector<HTMLElement>(".win-body");

      expect(body).not.toBeNull();
      expect(body?.style.overflow).toBe("hidden");
      expect(screen.getByTestId(testId).closest(".win-body")).toBe(body);
    },
  );

  it("requests connected Files context for Prompt Enhancer windows", () => {
    const linkedFilesRoot = vi.fn(() => "/repo");
    const linkedFilesContext = vi.fn(() => ({
      id: "files-1",
      root: "/repo",
      activeFilePath: "src/app.ts",
    }));
    const linkedAllFilesRoots = vi.fn(() => ["/repo", "/docs"]);

    render(
      <WindowFrame
        win={appWindow({
          id: "prompt-enhancer-1",
          type: "promptEnhancer",
          w: 860,
          h: 680,
        })}
        top
        connState={null}
        linkRevision={0}
        api={api({ linkedFilesRoot, linkedFilesContext, linkedAllFilesRoots })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    expect(screen.getByRole("region", { name: "Prompt Enhancer" })).toBeInTheDocument();
    expect(linkedFilesRoot).toHaveBeenCalledWith("prompt-enhancer-1");
    expect(linkedFilesContext).toHaveBeenCalledWith("prompt-enhancer-1");
    expect(linkedAllFilesRoots).toHaveBeenCalledWith("prompt-enhancer-1");
  });

  // A window whose own content takes focus while it initializes must not raise itself over the
  // window the user moved to. Observed in CI as a "Close Files window" click that could never land:
  // the editor window's content (Monaco, the workspace-trust banner) grabbed focus after the user
  // had raised the Files window, and every focus grab put the editor back on top. Audit C061 /
  // WCAG 2.4.11 covers TABBING into a lower window, which the shell records as
  // `inputModality="keyboard"`; content autofocus is neither a Tab nor a pointer press.
  it("does not raise a background window when its own content steals focus from another window", () => {
    vi.useFakeTimers();
    document.documentElement.dataset.inputModality = "pointer";
    const focus = vi.fn();
    const other = document.createElement("section");
    other.className = "window";
    const otherControl = document.createElement("button");
    other.append(otherControl);
    document.body.append(other);

    render(
      <WindowFrame
        win={appWindow({ id: "editor-1", type: "editor" })}
        top={false}
        connState={null}
        linkRevision={0}
        api={api({ focus })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const frame = screen.getByRole("region");
    fireEvent.focus(frame, { relatedTarget: otherControl });
    vi.advanceTimersByTime(50);

    expect(focus).not.toHaveBeenCalled();
    other.remove();
    delete document.documentElement.dataset.inputModality;
    vi.useRealTimers();
  });

  // The accessibility behaviour the handler exists for still holds: tabbing into a lower window
  // raises it, so the focused control cannot stay hidden behind the top window.
  it("raises a background window when the user tabs into it from another window", () => {
    vi.useFakeTimers();
    document.documentElement.dataset.inputModality = "keyboard";
    const focus = vi.fn();
    const other = document.createElement("section");
    other.className = "window";
    const otherControl = document.createElement("button");
    other.append(otherControl);
    document.body.append(other);

    render(
      <WindowFrame
        win={appWindow({ id: "editor-1", type: "editor" })}
        top={false}
        connState={null}
        linkRevision={0}
        api={api({ focus })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    otherControl.focus();
    screen.getByRole("region").focus();
    vi.advanceTimersByTime(1);

    expect(focus).toHaveBeenCalledWith("editor-1");
    other.remove();
    delete document.documentElement.dataset.inputModality;
    vi.useRealTimers();
  });

  it.each(["null", "body", "palette"] as const)(
    "does not raise background content focused from %s under pointer modality",
    (origin) => {
      vi.useFakeTimers();
      document.documentElement.dataset.inputModality = "pointer";
      const focus = vi.fn();
      const previousBodyTabIndex = document.body.getAttribute("tabindex");
      const palette = document.createElement("input");
      palette.setAttribute("role", "combobox");
      document.body.append(palette);
      const view = render(
        <WindowFrame
          win={appWindow({ id: "editor-1", type: "editor" })}
          top={false}
          connState={null}
          linkRevision={0}
          api={api({ focus })}
          wsRef={createRef<HTMLElement>()}
        />,
      );
      try {
        if (origin === "palette") palette.focus();
        else if (origin === "body") {
          document.body.tabIndex = -1;
          document.body.focus();
        }
        screen.getByRole("region").focus();
        vi.advanceTimersByTime(1);
        expect(focus).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        palette.remove();
        if (previousBodyTabIndex === null) document.body.removeAttribute("tabindex");
        else document.body.setAttribute("tabindex", previousBodyTabIndex);
        delete document.documentElement.dataset.inputModality;
        vi.useRealTimers();
      }
    },
  );

  it.each(["newer-window", "inert-background"] as const)(
    "yields a queued keyboard raise to %s before its timer executes",
    (destination) => {
      vi.useFakeTimers();
      document.documentElement.dataset.inputModality = "keyboard";
      const focus = vi.fn();
      const newerWindow = document.createElement("button");
      newerWindow.className = "window";
      newerWindow.dataset.windowId = "workspace-trust-1";
      document.body.append(newerWindow);
      const view = render(
        <div className="app">
          <WindowFrame
            win={appWindow({ id: "editor-1", type: "editor" })}
            top={false}
            connState={null}
            linkRevision={0}
            api={api({ focus })}
            wsRef={createRef<HTMLElement>()}
          />
        </div>,
      );
      try {
        screen.getByRole("region").focus();
        expect(focus).not.toHaveBeenCalled();
        if (destination === "newer-window") newerWindow.focus();
        else view.container.querySelector(".app")?.setAttribute("inert", "");
        vi.advanceTimersByTime(1);
        expect(focus).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        newerWindow.remove();
        delete document.documentElement.dataset.inputModality;
        vi.useRealTimers();
      }
    },
  );

  it("routes an open-area pointer activation through the atomic workspace operation", () => {
    const activateWindow = vi.fn();
    const focus = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top={false}
        connState={null}
        linkRevision={0}
        api={api({ activateWindow, focus })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const body = container.querySelector<HTMLElement>(".win-body");
    expect(body).not.toBeNull();
    fireEvent.pointerDown(body as HTMLElement, { button: 0 });

    expect(activateWindow).toHaveBeenCalledExactlyOnceWith("agents-1");
    expect(focus).not.toHaveBeenCalled();
  });

  it.each([
    { max: false, action: "maximize" },
    { max: true, action: "restore" },
  ])("activates the window before the $action traffic action", async ({ max }) => {
    const calls: string[] = [];
    const activateWindow = vi.fn((id: string): void => {
      calls.push(`activate:${id}`);
    });
    const maximize = vi.fn((id: string): void => {
      calls.push(`maximize:${id}`);
    });
    const user = userEvent.setup();
    const { container } = render(
      <WindowFrame
        win={appWindow({ max })}
        top={false}
        connState={null}
        linkRevision={0}
        api={api({ activateWindow, maximize })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const button = container.querySelector<HTMLElement>(".win-traffic-maximize");
    expect(button).not.toBeNull();
    await user.click(button as HTMLElement);

    expect(calls).toEqual(["activate:agents-1", "maximize:agents-1"]);
  });

  it("raises on a secondary open-area click without replacing the window selection", () => {
    const activateWindow = vi.fn();
    const focus = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top={false}
        connState={null}
        linkRevision={0}
        api={api({ activateWindow, focus })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const body = container.querySelector<HTMLElement>(".win-body");
    expect(body).not.toBeNull();
    fireEvent.pointerDown(body as HTMLElement, { button: 2 });

    expect(focus).toHaveBeenCalledExactlyOnceWith("agents-1");
    expect(activateWindow).not.toHaveBeenCalled();
  });

  it("defers focus long enough for selectable text drags to start", () => {
    vi.useFakeTimers();
    registerWindowRender("promptEnhancer", () => (
      <pre data-text-selectable="true">Selectable prompt text</pre>
    ));
    const focus = vi.fn();

    render(
      <WindowFrame
        win={appWindow({
          id: "prompt-enhancer-1",
          type: "promptEnhancer",
          w: 860,
          h: 680,
        })}
        top
        connState={null}
        linkRevision={0}
        api={api({ focus })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    fireEvent.pointerDown(screen.getByText("Selectable prompt text"), { button: 0 });

    expect(focus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(179);
    expect(focus).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(focus).toHaveBeenCalledWith("prompt-enhancer-1");
    vi.useRealTimers();
  });

  it("does not let delayed text-entry focus raise a window after focus moves elsewhere", () => {
    vi.useFakeTimers();
    registerWindowRender("promptEnhancer", () => <textarea aria-label="Prompt" />);
    const focus = vi.fn();

    render(
      <>
        <button type="button">Settings</button>
        <WindowFrame
          win={appWindow({
            id: "prompt-enhancer-1",
            type: "promptEnhancer",
            w: 860,
            h: 680,
          })}
          top
          connState={null}
          linkRevision={0}
          api={api({ focus })}
          wsRef={createRef<HTMLElement>()}
        />
      </>,
    );

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    prompt.focus();
    fireEvent.pointerDown(prompt, { button: 0 });
    screen.getByRole("button", { name: "Settings" }).focus();
    vi.advanceTimersByTime(180);

    expect(focus).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("cancels delayed text-entry focus when a later interaction raises another window", () => {
    vi.useFakeTimers();
    registerWindowRender("promptEnhancer", () => <textarea aria-label="Prompt" />);
    const focus = vi.fn();
    const sharedApi = api({ focus });

    const { container } = render(
      <>
        <WindowFrame
          win={appWindow({ id: "prompt-enhancer-1", type: "promptEnhancer", w: 860, h: 680 })}
          top
          connState={null}
          linkRevision={0}
          api={sharedApi}
          wsRef={workspaceRef(domRect())}
        />
        <WindowFrame
          win={appWindow({ id: "agents-1", type: "agents" })}
          top={false}
          connState={null}
          linkRevision={0}
          api={sharedApi}
          wsRef={workspaceRef(domRect())}
        />
      </>,
    );

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    prompt.focus();
    fireEvent.pointerDown(prompt, { button: 0 });

    // Within the 180ms delay, mousedown on the OTHER window's header: the header's
    // preventDefault() keeps DOM focus in the prompt while the interaction raises agents-1.
    const agentsHeader = container
      .querySelector<HTMLElement>('[data-window-id="agents-1"]')
      ?.querySelector<HTMLElement>(".win-head");
    expect(agentsHeader).not.toBeNull();
    fireEvent.pointerDown(agentsHeader as HTMLElement, { button: 0, clientX: 100, clientY: 90 });
    fireEvent.pointerUp(window);

    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith("agents-1");
    expect(document.activeElement).toBe(prompt);

    vi.advanceTimersByTime(180);

    // The stale timer must NOT raise prompt-enhancer-1 back over the newly raised window.
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls).toEqual([["agents-1"]]);
    vi.useRealTimers();
  });

  it("cancels delayed text-entry focus when a resize grab raises another window", () => {
    vi.useFakeTimers();
    registerWindowRender("promptEnhancer", () => <textarea aria-label="Prompt" />);
    const focus = vi.fn();
    const sharedApi = api({ focus });

    const { container } = render(
      <>
        <WindowFrame
          win={appWindow({ id: "prompt-enhancer-1", type: "promptEnhancer", w: 860, h: 680 })}
          top
          connState={null}
          linkRevision={0}
          api={sharedApi}
          wsRef={workspaceRef(domRect())}
        />
        <WindowFrame
          win={appWindow({ id: "agents-1", type: "agents" })}
          top={false}
          connState={null}
          linkRevision={0}
          api={sharedApi}
          wsRef={workspaceRef(domRect())}
        />
      </>,
    );

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    prompt.focus();
    fireEvent.pointerDown(prompt, { button: 0 });

    // Within the 180ms delay, grab the OTHER window's resize handle: startResize raises
    // agents-1 through api.focus directly — it never passes focusWindowForTarget, and its
    // preventDefault() keeps DOM focus inside the prompt, so only the interaction counter
    // can stop the pending delayed raise.
    const agentsResizeHandle = container
      .querySelector<HTMLElement>('[data-window-id="agents-1"]')
      ?.querySelector<HTMLElement>(".wz-se");
    expect(agentsResizeHandle).not.toBeNull();
    fireEvent.pointerDown(agentsResizeHandle as HTMLElement, {
      button: 0,
      clientX: 100,
      clientY: 90,
    });
    fireEvent.pointerUp(window);

    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledWith("agents-1");
    expect(document.activeElement).toBe(prompt);

    vi.advanceTimersByTime(180);

    // The stale timer must NOT re-raise prompt-enhancer-1 over the window being resized.
    expect(focus).toHaveBeenCalledTimes(1);
    expect(focus.mock.calls).toEqual([["agents-1"]]);
    vi.useRealTimers();
  });

  it("invalidates delayed text-entry focus when the maximize control is pressed and held", () => {
    vi.useFakeTimers();
    registerWindowRender("promptEnhancer", () => <textarea aria-label="Prompt" />);
    const activateWindow = vi.fn();
    const focus = vi.fn();
    const maximize = vi.fn();
    const sharedApi = api({ activateWindow, focus, maximize });

    const { container } = render(
      <>
        <WindowFrame
          win={appWindow({ id: "prompt-enhancer-1", type: "promptEnhancer", w: 860, h: 680 })}
          top
          connState={null}
          linkRevision={0}
          api={sharedApi}
          wsRef={workspaceRef(domRect())}
        />
        <WindowFrame
          win={appWindow({ id: "agents-1", type: "agents" })}
          top={false}
          connState={null}
          linkRevision={0}
          api={sharedApi}
          wsRef={workspaceRef(domRect())}
        />
      </>,
    );

    const prompt = screen.getByRole("textbox", { name: "Prompt" });
    prompt.focus();
    fireEvent.pointerDown(prompt, { button: 0 });

    // Within the 180ms delay, PRESS — and hold, no click yet — the OTHER window's maximize
    // control: its pointerdown stops propagation before focusWindowForTarget can count the
    // interaction, so only a press-time token advance keeps the stale timer from raising
    // prompt-enhancer-1 mid-hold (which could even retarget the pointer release).
    const maximizeButton = container.querySelector<HTMLElement>(
      '[data-window-id="agents-1"] .win-traffic-maximize',
    );
    expect(maximizeButton).not.toBeNull();
    fireEvent.pointerDown(maximizeButton as HTMLElement, { button: 0 });

    vi.advanceTimersByTime(180);

    // The stale timer must NOT re-raise the text-entry window while the button is held.
    expect(focus).not.toHaveBeenCalled();
    expect(maximize).not.toHaveBeenCalled();

    // The release still activates and maximizes the intended target. Activation is deliberate here:
    // after maximize/restore, the clicked window must own selection and gesture routing.
    fireEvent.click(maximizeButton as HTMLElement);
    expect(activateWindow).toHaveBeenCalledTimes(1);
    expect(activateWindow).toHaveBeenCalledWith("agents-1");
    expect(maximize).toHaveBeenCalledTimes(1);
    expect(maximize).toHaveBeenCalledWith("agents-1");
    expect(focus).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("ignores header double clicks in the right-side control gutter", () => {
    const maximize = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ maximize })}
        wsRef={createRef<HTMLElement>()}
      />,
    );
    const header = container.querySelector<HTMLElement>(".win-head");
    expect(header).not.toBeNull();
    vi.spyOn(header as HTMLElement, "getBoundingClientRect").mockReturnValue({
      x: 40,
      y: 40,
      left: 40,
      top: 40,
      right: 460,
      bottom: 78,
      width: 420,
      height: 38,
      toJSON: () => ({}),
    });

    fireEvent.doubleClick(header as HTMLElement, { clientX: 430 });

    expect(maximize).not.toHaveBeenCalled();
  });

  it("keeps title-area header double click as the maximize gesture", () => {
    const maximize = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ maximize })}
        wsRef={createRef<HTMLElement>()}
      />,
    );
    const header = container.querySelector<HTMLElement>(".win-head");
    expect(header).not.toBeNull();
    vi.spyOn(header as HTMLElement, "getBoundingClientRect").mockReturnValue({
      x: 40,
      y: 40,
      left: 40,
      top: 40,
      right: 460,
      bottom: 78,
      width: 420,
      height: 38,
      toJSON: () => ({}),
    });

    fireEvent.doubleClick(header as HTMLElement, { clientX: 120 });

    expect(maximize).toHaveBeenCalledTimes(1);
  });

  it("drags the window from the header with the primary button", () => {
    const focus = vi.fn();
    const replaceSelection = vi.fn();
    const update = vi.fn();
    const setSnap = vi.fn();
    const commitSnap = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ focus, replaceSelection, update, setSnap, commitSnap })}
        wsRef={workspaceRef(domRect())}
      />,
    );

    const header = container.querySelector<HTMLElement>(".win-head");
    expect(header).not.toBeNull();
    const section = container.querySelector<HTMLElement>(".window");
    expect(section).not.toBeNull();

    fireEvent.pointerDown(header as HTMLElement, { button: 0, clientX: 100, clientY: 90 });
    fireEvent.pointerMove(window, { clientX: 790, clientY: 20 });
    fireEvent.pointerUp(window);

    expect(focus).toHaveBeenCalledWith("agents-1");
    expect(replaceSelection).toHaveBeenCalledWith(["agents-1"]);
    expect(update).toHaveBeenLastCalledWith("agents-1", { x: 680, y: -0 });
    expect(setSnap).toHaveBeenLastCalledWith("tr");
    expect(commitSnap).toHaveBeenCalledWith("agents-1");
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
    expect(section).not.toHaveAttribute("data-dragging");
  });

  it("keeps middle-button header dragging available for mouse users", () => {
    const focus = vi.fn();
    const update = vi.fn();
    const setSnap = vi.fn();
    const commitSnap = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ focus, update, setSnap, commitSnap })}
        wsRef={workspaceRef(domRect())}
      />,
    );

    const header = container.querySelector<HTMLElement>(".win-head");
    expect(header).not.toBeNull();

    fireEvent.pointerDown(header as HTMLElement, { button: 1, clientX: 100, clientY: 90 });
    fireEvent.pointerMove(window, { clientX: 790, clientY: 20 });
    fireEvent.pointerUp(window);

    expect(focus).toHaveBeenCalledWith("agents-1");
    expect(update).toHaveBeenLastCalledWith("agents-1", { x: 680, y: -0 });
    expect(setSnap).toHaveBeenLastCalledWith("tr");
    expect(commitSnap).toHaveBeenCalledWith("agents-1");
    expect(document.body.style.cursor).toBe("");
  });

  // A narrow chat hides its title, and two of them then sounded the same to a screen reader.
  it.each([600, 400])("names the chat it holds at %d px", (w) => {
    const { container } = render(
      <WindowFrame
        win={appWindow({ type: "chat", w, h: 560, cfg: { title: "Release notes" } })}
        top
        connState={null}
        selected
        linkRevision={0}
        api={api()}
        wsRef={workspaceRef(domRect())}
      />,
    );
    expect(container.querySelector(".window")).toHaveAccessibleName(
      "Chat — Release notes — selected",
    );
  });

  it("moves the selected group from a selected window header without single-window snap", () => {
    const focus = vi.fn();
    const replaceSelection = vi.fn();
    const update = vi.fn();
    const setSnap = vi.fn();
    const commitSnap = vi.fn();
    const moveSelectedWindowsBy = vi.fn((dx: number, dy: number) => ({ dx, dy }));
    const frames = installAnimationFrameQueue();
    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          selected
          selectedWindowCount={2}
          linkRevision={0}
          api={api({
            focus,
            replaceSelection,
            update,
            setSnap,
            commitSnap,
            moveSelectedWindowsBy,
          })}
          wsRef={workspaceRef(domRect())}
        />,
      );

      const header = container.querySelector<HTMLElement>(".win-head");
      const section = container.querySelector<HTMLElement>(".window");
      expect(header).not.toBeNull();
      expect(section).not.toBeNull();
      expect(section).toHaveAttribute("data-selected", "true");
      expect(section).toHaveAccessibleName("Agents — selected");

      fireEvent.pointerDown(header as HTMLElement, { button: 0, clientX: 100, clientY: 90 });
      fireEvent.pointerMove(window, { clientX: 140, clientY: 120 });
      fireEvent.pointerMove(window, { clientX: 180, clientY: 150 });
      expect(moveSelectedWindowsBy).not.toHaveBeenCalled();

      frames.flushNextFrame();
      expect(moveSelectedWindowsBy).toHaveBeenCalledTimes(1);
      expect(moveSelectedWindowsBy).toHaveBeenCalledWith(80, 60);
      expect(update).not.toHaveBeenCalled();
      expect(setSnap).not.toHaveBeenCalled();

      fireEvent.pointerUp(window);

      expect(focus).not.toHaveBeenCalled();
      expect(replaceSelection).not.toHaveBeenCalled();
      expect(commitSnap).not.toHaveBeenCalled();
      expect(document.body.style.cursor).toBe("");
      expect(document.body.style.userSelect).toBe("");
    } finally {
      frames.restore();
    }
  });

  it("advances selected group drag baseline only by the applied clamped delta", () => {
    const moveSelectedWindowsBy = vi
      .fn<WorkspaceApi["moveSelectedWindowsBy"]>()
      .mockReturnValueOnce({ dx: 120, dy: 0 })
      .mockReturnValueOnce({ dx: 0, dy: 0 });
    const frames = installAnimationFrameQueue();
    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          selected
          selectedWindowCount={2}
          linkRevision={0}
          api={api({ moveSelectedWindowsBy })}
          wsRef={workspaceRef(domRect())}
        />,
      );

      const header = container.querySelector<HTMLElement>(".win-head");
      expect(header).not.toBeNull();

      fireEvent.pointerDown(header as HTMLElement, { button: 0, clientX: 100, clientY: 90 });
      fireEvent.pointerMove(window, { clientX: 900, clientY: 90 });
      frames.flushNextFrame();
      fireEvent.pointerMove(window, { clientX: 880, clientY: 90 });
      frames.flushNextFrame();
      fireEvent.pointerUp(window);

      expect(moveSelectedWindowsBy).toHaveBeenNthCalledWith(1, 800, 0);
      expect(moveSelectedWindowsBy).toHaveBeenNthCalledWith(2, 660, 0);
    } finally {
      frames.restore();
    }
  });

  it("toggles selection from the keyboard-reachable window region", () => {
    const toggleWindowSelection = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ toggleWindowSelection })}
        wsRef={workspaceRef(domRect())}
      />,
    );

    const section = container.querySelector<HTMLElement>(".window");
    expect(section).not.toBeNull();
    expect(section).toHaveAttribute("tabindex", "0");

    const space = createEvent.keyDown(section as HTMLElement, { key: " ", code: "Space" });

    fireEvent(section as HTMLElement, space);

    expect(toggleWindowSelection).toHaveBeenCalledWith("agents-1");
    expect(space.defaultPrevented).toBe(true);
  });

  it("flushes and cleans up selected group drag on pointer cancel", () => {
    const moveSelectedWindowsBy = vi.fn((dx: number, dy: number) => ({ dx, dy }));
    const frames = installAnimationFrameQueue();
    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          selected
          selectedWindowCount={2}
          linkRevision={0}
          api={api({ moveSelectedWindowsBy })}
          wsRef={workspaceRef(domRect())}
        />,
      );

      const header = container.querySelector<HTMLElement>(".win-head");
      const section = container.querySelector<HTMLElement>(".window");
      expect(header).not.toBeNull();
      expect(section).not.toBeNull();

      fireEvent.pointerDown(header as HTMLElement, { button: 0, clientX: 100, clientY: 90 });
      expect(section).toHaveAttribute("data-dragging", "true");
      expect(document.body.style.cursor).toBe("grabbing");

      fireEvent.pointerMove(window, { clientX: 180, clientY: 150 });
      fireEvent.pointerCancel(window);

      expect(moveSelectedWindowsBy).toHaveBeenCalledTimes(1);
      expect(moveSelectedWindowsBy).toHaveBeenCalledWith(80, 60);
      expect(document.body.style.cursor).toBe("");
      expect(document.body.style.userSelect).toBe("");
      expect(section).not.toHaveAttribute("data-dragging");
      expect(frames.frames.size).toBe(0);
    } finally {
      frames.restore();
    }
  });

  it("coalesces rapid drag pointermoves into one update per animation frame (issue #1580)", () => {
    const update = vi.fn();
    const setSnap = vi.fn();
    const frames = installAnimationFrameQueue();
    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          linkRevision={0}
          api={api({ update, setSnap })}
          wsRef={workspaceRef(domRect())}
        />,
      );
      const header = container.querySelector<HTMLElement>(".win-head");
      expect(header).not.toBeNull();

      fireEvent.pointerDown(header as HTMLElement, { button: 1, clientX: 100, clientY: 90 });
      // Three moves inside one frame: the work is buffered, not committed per event.
      fireEvent.pointerMove(window, { clientX: 200, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 250, clientY: 180 });
      fireEvent.pointerMove(window, { clientX: 300, clientY: 200 });
      expect(update).not.toHaveBeenCalled();
      expect(setSnap).not.toHaveBeenCalled();

      // One frame collapses the burst into a single update + setSnap.
      frames.flushNextFrame();
      expect(update).toHaveBeenCalledTimes(1);
      expect(setSnap).toHaveBeenCalledTimes(1);

      // pointerUp adds no extra commit when nothing moved since the last flush.
      fireEvent.pointerUp(window);
      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      frames.restore();
    }
  });

  it("does not start header dragging from right click or macOS control click", () => {
    stubPlatform("MacIntel");
    const focus = vi.fn();
    const update = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ focus, update })}
        wsRef={workspaceRef(domRect())}
      />,
    );

    const header = container.querySelector<HTMLElement>(".win-head");
    expect(header).not.toBeNull();

    fireEvent.pointerDown(header as HTMLElement, { button: 2, clientX: 100, clientY: 90 });
    fireEvent.pointerDown(header as HTMLElement, {
      button: 0,
      ctrlKey: true,
      clientX: 100,
      clientY: 90,
    });

    expect(focus).toHaveBeenCalledWith("agents-1");
    expect(update).not.toHaveBeenCalled();
    expect(document.body.style.cursor).toBe("");
  });

  it("issue #2150 — on Windows/Linux, ctrl+left-click still starts a header drag (no mac context-click reinterpretation)", () => {
    stubPlatform("Win32");
    const focus = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ focus })}
        wsRef={workspaceRef(domRect())}
      />,
    );

    const header = container.querySelector<HTMLElement>(".win-head");
    expect(header).not.toBeNull();

    fireEvent.pointerDown(header as HTMLElement, {
      button: 0,
      ctrlKey: true,
      clientX: 100,
      clientY: 90,
    });

    expect(document.body.style.cursor).toBe("grabbing");

    // A test that starts a gesture owns ending it. attachDragListeners subscribes to `window`
    // and acquires the ref-counted grabbing body style imperatively from the pointerdown
    // handler — not from a useEffect — so RTL's cleanup() unmounts the tree while the session,
    // its window listeners, and the module-level body-style depth all survive. Releasing the
    // pointer here runs the real teardown; without it the leaked "grabbing" cursor is later
    // snapshotted and faithfully restored by attachResizeListeners, so unrelated tests that
    // assert an empty body cursor fail depending on execution order.
    fireEvent.pointerUp(window);
  });

  it("restores maximized geometry before starting a header drag", () => {
    const update = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow({ max: true, prev: { x: 20, y: 25, w: 520, h: 360 } })}
        top
        connState={null}
        linkRevision={0}
        api={api({ update })}
        wsRef={workspaceRef(domRect())}
      />,
    );

    const header = container.querySelector<HTMLElement>(".win-head");
    expect(header).not.toBeNull();

    fireEvent.pointerDown(header as HTMLElement, { button: 1, clientX: 400, clientY: 16 });

    expect(update).toHaveBeenCalledWith("agents-1", { max: false, w: 520, h: 360 });
    fireEvent.pointerUp(window);
  });

  it("resizes from the south-east handle with viewport zoom applied", () => {
    const focus = vi.fn();
    const update = vi.fn();
    const frames = installAnimationFrameQueue();

    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          linkRevision={0}
          api={api({ focus, update, currentView: () => ({ x: 0, y: 0, zoom: 2 }) })}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const handle = container.querySelector<HTMLElement>(".wz-se");
      expect(handle).not.toBeNull();

      fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
      expect(document.body.style.cursor).toBe("nwse-resize");

      fireEvent.pointerMove(window, { buttons: 1, clientX: 160, clientY: 140 });
      expect(update).not.toHaveBeenCalled();
      frames.flushNextFrame();
      fireEvent.pointerUp(window);

      expect(focus).toHaveBeenCalledWith("agents-1");
      expect(update).toHaveBeenLastCalledWith("agents-1", {
        x: 40,
        y: 40,
        w: 450,
        h: 340,
        max: false,
      });
      expect(document.body.style.cursor).toBe("");
    } finally {
      frames.restore();
    }
  });

  it("resizes from the south handle upward without moving the window origin", () => {
    const focus = vi.fn();
    const update = vi.fn();
    const frames = installAnimationFrameQueue();

    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          linkRevision={0}
          api={api({ focus, update })}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const handle = container.querySelector<HTMLElement>(".wz-s");
      expect(handle).not.toBeNull();

      fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
      expect(document.body.style.cursor).toBe("ns-resize");
      fireEvent.pointerMove(window, { buttons: 1, clientX: 100, clientY: 60 });
      expect(update).not.toHaveBeenCalled();
      frames.flushNextFrame();
      fireEvent.pointerUp(window);

      expect(focus).toHaveBeenCalledWith("agents-1");
      expect(update).toHaveBeenLastCalledWith("agents-1", {
        x: 40,
        y: 40,
        w: 420,
        h: 280,
        max: false,
      });
      expect(document.body.style.cursor).toBe("");
    } finally {
      frames.restore();
    }
  });

  it("cleans up south resize listeners on pointer cancel and window blur", () => {
    const update = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const handle = container.querySelector<HTMLElement>(".wz-s");
    expect(handle).not.toBeNull();

    fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
    expect(document.body.style.cursor).toBe("ns-resize");
    fireEvent.pointerCancel(window);
    expect(document.body.style.cursor).toBe("");
    fireEvent.pointerMove(window, { buttons: 1, clientX: 100, clientY: 60 });
    expect(update).not.toHaveBeenCalled();

    fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
    expect(document.body.style.cursor).toBe("ns-resize");
    window.dispatchEvent(new Event("blur"));
    expect(document.body.style.cursor).toBe("");
    fireEvent.pointerMove(window, { buttons: 1, clientX: 100, clientY: 60 });
    expect(update).not.toHaveBeenCalled();
  });

  it("ignores duplicate resize pointer moves with unchanged geometry", () => {
    const update = vi.fn();
    const frames = installAnimationFrameQueue();

    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          linkRevision={0}
          api={api({ update })}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const handle = container.querySelector<HTMLElement>(".wz-se");
      expect(handle).not.toBeNull();

      fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 140, clientY: 120 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 140, clientY: 120 });
      fireEvent.pointerUp(window);
      frames.flushNextFrame();

      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      frames.restore();
    }
  });

  it("batches rapid resize pointer moves into one animation-frame update", () => {
    const update = vi.fn();
    const frames = installAnimationFrameQueue();

    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          linkRevision={0}
          api={api({ update })}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const handle = container.querySelector<HTMLElement>(".wz-se");
      expect(handle).not.toBeNull();

      fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 120, clientY: 110 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 140, clientY: 120 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 160, clientY: 140 });

      expect(update).not.toHaveBeenCalled();
      expect(frames.frames.size).toBe(1);
      frames.flushNextFrame();

      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenLastCalledWith("agents-1", {
        x: 40,
        y: 40,
        w: 480,
        h: 360,
        max: false,
      });

      fireEvent.pointerUp(window);

      expect(update).toHaveBeenCalledTimes(1);
    } finally {
      frames.restore();
    }
  });

  it("auto-grows a Figma View window before a manual resize", async () => {
    registerWindowRender("figmaView", () => <div>Figma view fixture</div>);
    const harness = installAutoGrowHarness();
    const update = vi.fn();
    const { container } = render(
      <WindowFrame
        win={figmaViewWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    try {
      const body = container.querySelector<HTMLElement>(".win-body");
      expect(body).not.toBeNull();
      setBodyMetrics(body as HTMLElement, { clientHeight: 280, scrollHeight: 340 });
      await waitFor(() => expect(harness.observerCount()).toBeGreaterThan(0));
      harness.fireResize();

      await waitFor(() => expect(update).toHaveBeenCalledWith("figma-view-1", { h: 380 }));
    } finally {
      harness.restore();
    }
  });

  it("suppresses Figma View auto-grow after manual resize until the content key changes", async () => {
    registerWindowRender("figmaView", () => <div>Figma view fixture</div>);
    const harness = installAutoGrowHarness();
    const update = vi.fn();
    const testApi = api({ update });
    const wsRef = createRef<HTMLElement>();
    const { container, rerender } = render(
      <WindowFrame
        win={figmaViewWindow({ h: 360 })}
        top
        connState={null}
        linkRevision={0}
        api={testApi}
        wsRef={wsRef}
      />,
    );

    try {
      const handle = container.querySelector<HTMLElement>(".wz-s");
      expect(handle).not.toBeNull();
      fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 100, clientY: 60 });
      harness.flushAllAnimationFrames();
      fireEvent.pointerUp(window);

      expect(update).toHaveBeenLastCalledWith("figma-view-1", {
        x: 40,
        y: 40,
        w: 360,
        h: 320,
        max: false,
      });

      update.mockClear();
      const body = container.querySelector<HTMLElement>(".win-body");
      expect(body).not.toBeNull();
      setBodyMetrics(body as HTMLElement, { clientHeight: 320, scrollHeight: 390 });
      await waitFor(() => expect(harness.observerCount()).toBeGreaterThan(0));
      harness.fireResize();
      expect(update).not.toHaveBeenCalled();

      const observerCountBeforeContentChange = harness.observerCount();
      rerender(
        <WindowFrame
          win={figmaViewWindow({
            h: 320,
            cfg: {
              snapshotRunId: "figma-run-1",
              selectedScreenIdsJson: JSON.stringify(["screen-2"]),
              selectedScreenName: "Frame 2",
            },
          })}
          top
          connState={null}
          linkRevision={0}
          api={testApi}
          wsRef={wsRef}
        />,
      );

      await waitFor(() =>
        expect(harness.observerCount()).toBeGreaterThan(observerCountBeforeContentChange),
      );
      harness.fireResize();
      await waitFor(() => expect(update).toHaveBeenCalledWith("figma-view-1", { h: 390 }));
    } finally {
      harness.restore();
    }
  });

  it("cleans up a stale resize session when moves arrive after button release", () => {
    const update = vi.fn();
    const frames = installAnimationFrameQueue();

    try {
      const { container } = render(
        <WindowFrame
          win={appWindow()}
          top
          connState={null}
          linkRevision={0}
          api={api({ update })}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const handle = container.querySelector<HTMLElement>(".wz-se");
      expect(handle).not.toBeNull();

      fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 140, clientY: 120 });
      fireEvent.pointerMove(window, { buttons: 0, clientX: 180, clientY: 150 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 220, clientY: 180 });
      frames.flushNextFrame();

      expect(update).toHaveBeenCalledTimes(1);
      expect(document.body.style.cursor).toBe("");
    } finally {
      frames.restore();
    }
  });

  it("does not resize from right click or macOS control click on a resize handle", () => {
    const focus = vi.fn();
    const update = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ focus, update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const handle = container.querySelector<HTMLElement>(".wz-se");
    expect(handle).not.toBeNull();

    fireEvent.pointerDown(handle as HTMLElement, { button: 2, clientX: 100, clientY: 100 });
    fireEvent.pointerDown(handle as HTMLElement, {
      button: 0,
      ctrlKey: true,
      clientX: 100,
      clientY: 100,
    });
    fireEvent.pointerMove(window, { clientX: 160, clientY: 140 });
    fireEvent.pointerUp(window);

    expect(focus).toHaveBeenCalledWith("agents-1");
    expect(update).not.toHaveBeenCalled();
    expect(document.body.style.cursor).toBe("");
  });

  it("keeps north-west resize within the registered minimum size", () => {
    const update = vi.fn();
    const frames = installAnimationFrameQueue();

    try {
      const { container } = render(
        <WindowFrame
          win={appWindow({ w: 260, h: 170 })}
          top
          connState={null}
          linkRevision={0}
          api={api({ update })}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const handle = container.querySelector<HTMLElement>(".wz-nw");
      expect(handle).not.toBeNull();

      fireEvent.pointerDown(handle as HTMLElement, { clientX: 100, clientY: 100 });
      fireEvent.pointerMove(window, { buttons: 1, clientX: 260, clientY: 250 });
      fireEvent.pointerUp(window);
      frames.flushNextFrame();

      expect(update).toHaveBeenLastCalledWith("agents-1", {
        x: 150,
        y: 100,
        w: 150,
        h: 110,
        max: false,
      });
    } finally {
      frames.restore();
    }
  });

  it("starts a connection from pointer and keyboard port gestures", () => {
    const startConnect = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ startConnect })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const rightPort = container.querySelector<HTMLElement>(".wp-r");
    expect(rightPort).not.toBeNull();
    vi.spyOn(rightPort as HTMLElement, "getBoundingClientRect").mockReturnValue(
      domRect({ left: 450, top: 190, width: 12, height: 12, right: 462, bottom: 202 }),
    );

    fireEvent.pointerDown(rightPort as HTMLElement, { clientX: 460, clientY: 200 });
    fireEvent.keyDown(rightPort as HTMLElement, { key: "Enter" });
    fireEvent.keyDown(rightPort as HTMLElement, { key: "Escape" });

    expect(startConnect).toHaveBeenCalledTimes(2);
    expect(startConnect).toHaveBeenNthCalledWith(1, "agents-1", expect.any(Object));
    expect(startConnect).toHaveBeenNthCalledWith(
      2,
      "agents-1",
      expect.objectContaining({ clientX: 456, clientY: 196 }),
    );
  });

  // #25, WCAG 2.1.1 — port controls must be natively keyboard-operable.
  // RED: ports are currently <div role="button"> — getByRole("button", { name: /connect/i })
  // resolves by role but `tagName` is "DIV", not "BUTTON".
  it("exposes port controls as native <button> elements (#25, WCAG 2.1.1)", () => {
    render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    // All 4 ports must be native buttons (getByRole finds by implicit role of <button>).
    const portButtons = screen.getAllByRole("button", { name: /connect agents from/iu });
    expect(portButtons).toHaveLength(4);
    for (const btn of portButtons) {
      expect(btn.tagName).toBe("BUTTON");
    }
  });

  it("confirms an in-flight valid connection instead of starting a new one", () => {
    const confirmConnect = vi.fn();
    const startConnect = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState="valid"
        linkRevision={0}
        api={api({ confirmConnect, startConnect })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const rightPort = container.querySelector<HTMLElement>(".wp-r");
    expect(rightPort).not.toBeNull();

    fireEvent.keyDown(rightPort as HTMLElement, { key: " " });
    fireEvent.pointerDown(container.querySelector<HTMLElement>(".window") as HTMLElement);

    expect(confirmConnect).toHaveBeenCalledTimes(2);
    expect(confirmConnect).toHaveBeenNthCalledWith(1, "agents-1", expect.any(Object));
    expect(confirmConnect).toHaveBeenNthCalledWith(2, "agents-1", expect.any(Object));
    expect(startConnect).not.toHaveBeenCalled();
  });

  it("confirms an in-flight valid connection with Enter on the focused window section (GEN-UI-KEYBOARD-011)", () => {
    const confirmConnect = vi.fn();
    const startConnect = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState="valid"
        linkRevision={0}
        api={api({ confirmConnect, startConnect })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const section = container.querySelector<HTMLElement>(".window");
    expect(section).not.toBeNull();

    // Enter on the section itself (not a port) completes the connect. fireEvent
    // dispatches from the section so event.target === event.currentTarget, matching
    // focus on the tabIndex=-1 window region.
    fireEvent.keyDown(section as HTMLElement, { key: "Enter" });

    expect(confirmConnect).toHaveBeenCalledTimes(1);
    expect(confirmConnect).toHaveBeenCalledWith("agents-1", expect.any(Object));
    expect(startConnect).not.toHaveBeenCalled();
  });

  it("does not confirm from a section Enter when the window is not a valid connect target", () => {
    const confirmConnect = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api({ confirmConnect })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const section = container.querySelector<HTMLElement>(".window");
    expect(section).not.toBeNull();
    fireEvent.keyDown(section as HTMLElement, { key: "Enter" });

    expect(confirmConnect).not.toHaveBeenCalled();
  });

  it.each(["editor", "chatHistory", "chat"] as const)(
    "keeps %s mounted in a compact workspace smaller than its preferred size",
    (type) => {
      const { container } = render(
        <WindowFrame
          win={{ ...appWindow({ type, w: 248, h: 164 }), compactFrame: true }}
          top
          connState={null}
          linkRevision={0}
          api={api()}
          wsRef={createRef<HTMLElement>()}
        />,
      );
      expect(container.querySelector(".win-body")).not.toHaveAttribute("data-mode", "tiny");
      expect(container.querySelector(".win-frame-clip")).toHaveStyle({ overflow: "auto" });
      // The content takes the frame's own width, so nothing runs out of a 320 px screen. Only the
      // height keeps the type's minimum and scrolls.
      const content = container.querySelector<HTMLElement>(".win-content-zoom");
      expect(content).toHaveStyle({ transform: "scale(1)", minWidth: "0px" });
      expect(Number.parseFloat(content?.style.width ?? "")).toBeLessThanOrEqual(248);
      expect(Number.parseFloat(content?.style.minHeight ?? "")).toBeGreaterThan(164);
    },
  );

  // FU-1220-11.18: a layout stored while the Inspector opened at 290 px keeps that width, and a
  // person can drag it down to its minimum.
  it.each([290, WIN_TYPES.inspector.min.w])(
    "shows the Inspector content in a stored window %i px wide",
    (w) => {
      const { container } = render(
        <WindowFrame
          win={appWindow({ type: "inspector", id: "inspector-1", w, h: 440 })}
          top
          connState={null}
          linkRevision={0}
          api={api()}
          wsRef={createRef<HTMLElement>()}
        />,
      );
      expect(screen.queryByText("Too small to show Inspector")).not.toBeInTheDocument();
      expect(container.querySelector(".win-body")).not.toHaveAttribute("data-mode", "tiny");
    },
  );

  it("renders the compact too-small state instead of mounting unusable content", () => {
    render(
      <WindowFrame
        win={appWindow({ type: "files", id: "files-1", w: 120, h: 90 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    expect(screen.getByText("Too small to show Files")).toBeInTheDocument();
    expect(screen.getByText("Enlarge the window or zoom its content out")).toBeInTheDocument();
    expect(screen.getByText("Too small to show Files").closest(".win-body")).toHaveAttribute(
      "data-mode",
      "tiny",
    );
  });

  it.each([
    { type: "governedGit", id: "git-1", w: 360, h: 640, zoom: 2, next: 0.9, gesture: "keyboard" },
    { type: "files", id: "files-1", w: 250, h: 300, zoom: 2, next: 1.2, gesture: "pointer" },
  ] as const)("fits a tiny $type window with the $gesture", async ({ next, gesture, ...win }) => {
    const user = userEvent.setup();
    const update = vi.fn();
    const { container } = render(
      <WindowFrame
        win={appWindow(win)}
        top
        connState={null}
        linkRevision={0}
        api={api({ update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const fit = screen.getByRole("button", { name: "Fit content" });
    expect(fit.closest(".win-body")).toHaveAttribute("data-mode", "tiny");
    expect(container.querySelector(".win-content-zoom")).toHaveStyle({ transform: "scale(1)" });
    if (gesture === "keyboard") {
      const close = container.querySelector<HTMLElement>(".win-traffic-close");
      close?.focus();
      await user.tab();
      expect(fit).toHaveFocus();
      await user.keyboard("{Enter}");
    } else {
      await user.click(fit);
    }
    expect(update).toHaveBeenCalledWith(win.id, { zoom: next });
    expect(fit.closest(".window")).toHaveFocus();
  });

  // A window resized under a scaled workspace has a fractional width, while clientWidth is rounded.
  it("fits a tiny window of fractional width below the width that selected the recovery", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(720);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(638);
    render(
      <WindowFrame
        win={appWindow({ id: "git-1", type: "governedGit", w: 721.6667, h: 640, zoom: 2 })}
        top
        connState={null}
        linkRevision={0}
        api={api({ update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Fit content" }));

    expect(update).toHaveBeenCalledWith("git-1", { zoom: 1.9 });
    // A person's own recovery click is routine stage evidence, never a failure report.
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0]?.[1]).toMatchObject({
      stageReport: { stage: "window recovery fit", phase: "settled" },
    });
  });

  it("fits a tiny window into the part of its frame that the viewport leaves", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(360);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(638);
    render(
      <WindowFrame
        win={appWindow({ id: "git-1", type: "governedGit", w: 721.6667, h: 640, zoom: 2 })}
        top
        connState={null}
        linkRevision={0}
        api={api({ update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Fit content" }));

    expect(update).toHaveBeenCalledWith("git-1", { zoom: 1 });
  });

  it("fits a tiny window into the part of its frame that the viewport leaves in height", async () => {
    const user = userEvent.setup();
    const update = vi.fn();
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(720);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(160);
    render(
      <WindowFrame
        win={appWindow({ id: "git-1", type: "governedGit", w: 721.6667, h: 640, zoom: 2 })}
        top
        connState={null}
        linkRevision={0}
        api={api({ update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Fit content" }));

    expect(update).toHaveBeenCalledWith("git-1", { zoom: 0.6 });
  });

  it.each([
    { layoutLocked: true, max: false, button: "Unlock layout", stage: "window recovery unlock" },
    {
      layoutLocked: false,
      max: false,
      button: "Full screen",
      stage: "window recovery full screen",
    },
    {
      layoutLocked: false,
      max: true,
      button: "Zoom workspace out",
      stage: "window recovery workspace zoom",
    },
  ])("records the $stage recovery as a routine stage", async ({ button, stage, ...state }) => {
    const user = userEvent.setup();
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    render(
      <WindowFrame
        win={appWindow({
          id: "git-1",
          type: "governedGit",
          w: 174,
          h: 260,
          zoom: 0.5,
          max: state.max,
        })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        layoutLocked={state.layoutLocked}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    await user.click(screen.getByRole("button", { name: button }));

    expect(report.mock.calls.map(([, meta]) => meta?.stageReport?.stage)).toEqual([stage]);
  });

  it("offers a full-screen recovery at the existing minimum zoom when the layout allows it", async () => {
    const user = userEvent.setup();
    const maximize = vi.fn();
    const update = vi.fn();
    render(
      <WindowFrame
        win={appWindow({ id: "git-1", type: "governedGit", w: 174, h: 260, zoom: 0.5 })}
        top
        connState={null}
        linkRevision={0}
        api={api({ maximize, update })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const fallback = screen.getByText("Too small to show Git").closest(".win-body");
    const fullScreen = screen.getByRole("button", { name: "Full screen" });
    expect(fallback).toContainElement(fullScreen);
    await user.click(fullScreen);
    expect(maximize).toHaveBeenCalledWith("git-1");
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    { layoutLocked: true, max: false, button: "Unlock layout", action: "unlock" },
    { layoutLocked: false, max: true, button: "Zoom workspace out", action: "zoom" },
  ] as const)(
    "offers $button when a tiny window is already at minimum content zoom",
    async ({ layoutLocked, max, button, action }) => {
      const user = userEvent.setup();
      const update = vi.fn();
      const maximize = vi.fn();
      const unlock = vi.fn();
      const zoom = vi.fn();
      render(
        <WindowFrame
          win={appWindow({ id: "git-1", type: "governedGit", w: 174, h: 260, zoom: 0.5, max })}
          top
          connState={null}
          linkRevision={0}
          layoutLocked={layoutLocked}
          api={api({ maximize, update, toggleLayoutLock: unlock, zoomTo: zoom })}
          wsRef={createRef<HTMLElement>()}
        />,
      );

      const control = screen.getByRole("button", { name: button });
      await user.click(control);
      expect(unlock).toHaveBeenCalledTimes(action === "unlock" ? 1 : 0);
      if (action === "zoom") expect(zoom).toHaveBeenCalledWith(expect.any(Number));
      else expect(zoom).not.toHaveBeenCalled();
      expect(maximize).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(control.closest(".window")).toHaveFocus();
    },
  );

  it("names the browser zoom when a maximized window has reached both zoom limits", () => {
    render(
      <WindowFrame
        win={appWindow({ id: "git-1", type: "governedGit", w: 174, h: 260, zoom: 0.5, max: true })}
        top
        connState={null}
        linkRevision={0}
        api={api({ currentView: () => ({ x: 0, y: 0, zoom: 0.3 }) })}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    expect(screen.getByText("Zoom the browser out to make room for this window.")).toBeVisible();
  });

  it("renders the full Coding Workbench at a 304px frame width and 100% content zoom", () => {
    const renderCodingWorkbench = vi.fn(() => <div data-testid="coding-workbench-full" />);
    registerWindowRender("coding", renderCodingWorkbench);

    expect(WIN_TYPES.coding.min.w).toBe(302);
    expect(WIN_TYPES.coding.tiny.w).toBe(300);
    render(
      <WindowFrame
        win={appWindow({ id: "coding-1", type: "coding", w: 304, h: 420, zoom: 1 })}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    expect(screen.getByTestId("coding-workbench-full")).toBeInTheDocument();
    expect(screen.queryByText("Too small to show Coding Workbench")).not.toBeInTheDocument();
    expect(screen.getByTestId("coding-workbench-full").closest(".win-body")).toHaveAttribute(
      "data-mode",
      "full",
    );
    expect(renderCodingWorkbench).toHaveBeenCalledOnce();
  });
});

describe("WindowFrame body memo — discrete breakpoint keying (GEN-PERF-RENDER-003)", () => {
  it("does not rebuild the body on a same-band resize but rebuilds on a band crossing", () => {
    const bodyRenders: number[] = [];
    // The registered render fn runs exactly once per body memo rebuild. Use chat so
    // both sides of the crossing still call def.render (agents' tiny path bypasses it).
    registerWindowRender("chat", () => {
      bodyRenders.push(1);
      return <div data-testid="chat-body" />;
    });
    const stableApi = api();
    const wsRef = createRef<HTMLElement>();
    // Preserve cfg identity across rerenders — a live resize keeps the same cfg
    // object; only geometry changes. (A fresh {} per render would churn the memo on
    // win.cfg and mask the ew/eh keying under test.)
    const cfg = {};
    const base = appWindow({ type: "chat", cfg });

    // chat `compact` breakpoint is ew < 640; start above it (compact=false).
    const { rerender } = render(
      <WindowFrame
        win={{ ...base, w: 720, h: 560 }}
        top
        connState={null}
        linkRevision={0}
        api={stableApi}
        wsRef={wsRef}
      />,
    );
    expect(bodyRenders).toHaveLength(1);

    // Resize within the same band (still above 640, no other breakpoint crossed): the
    // continuous ew/eh change, but the discrete breakpoint signature does not, so the
    // body memo must hold — no rebuild.
    rerender(
      <WindowFrame
        win={{ ...base, w: 700, h: 559 }}
        top
        connState={null}
        linkRevision={0}
        api={stableApi}
        wsRef={wsRef}
      />,
    );
    expect(bodyRenders).toHaveLength(1);

    // Cross the compact breakpoint (w below 640) → compact flips → body rebuilds.
    rerender(
      <WindowFrame
        win={{ ...base, w: 600, h: 559 }}
        top
        connState={null}
        linkRevision={0}
        api={stableApi}
        wsRef={wsRef}
      />,
    );
    expect(bodyRenders).toHaveLength(2);
  });
});

describe("WindowFrame resize handles are pointer-only (GEN-UI-INTERACTION-007)", () => {
  it("marks every resize handle aria-hidden", () => {
    const { container } = render(
      <WindowFrame
        win={appWindow()}
        top
        connState={null}
        linkRevision={0}
        api={api()}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    const handles = Array.from(container.querySelectorAll<HTMLElement>(".wz"));
    // n, s, e, w, ne, nw, se, sw — all 8 handles.
    expect(handles).toHaveLength(8);
    for (const handle of handles) {
      expect(handle).toHaveAttribute("aria-hidden", "true");
    }
  });
});

// GEN-UI-FOCUS-012 — closing/minimizing a window must move keyboard focus to a
// surviving window section (or the FAB), never leave it on <body>. A minimal
// stateful stand-in for Workspace: it holds the window list, derives `top` from the
// highest z, and removes the closed window so the survivor rises to data-top.
function FocusRestoreHarness({
  wins: initial,
}: {
  readonly wins: readonly AppWindow[];
}): ReactNode {
  const [wins, setWins] = useState<readonly AppWindow[]>(initial);
  const wsRef = createRef<HTMLElement>();
  const close = useCallback((id: string): void => {
    setWins((current) => current.filter((w) => w.id !== id));
  }, []);
  const minimize = useCallback((id: string): void => {
    setWins((current) => current.filter((w) => w.id !== id));
  }, []);
  const topId = wins.reduce<AppWindow | null>(
    (best, w) => (best === null || w.z > best.z ? w : best),
    null,
  )?.id;
  return (
    <div className="ws-scene">
      {wins.map((w) => (
        <WindowFrame
          key={w.id}
          win={w}
          top={w.id === topId}
          connState={null}
          linkRevision={0}
          api={api({ close, minimize })}
          wsRef={wsRef}
        />
      ))}
      <main className="workspace" tabIndex={-1} aria-label="Workspace surface" />
    </div>
  );
}

// #3390: a button inside a window may open ANOTHER window. The opener's deferred raise (one tick
// after a click on an interactive control) then put the opener back over the window it had just
// opened, every time -- the Coding Workbench covered the Pull Request window its own "Review exact
// draft" had opened, and nothing in that window could be clicked. Two things hold now: an opened
// window receives focus, and a deferred raise yields to wherever focus has moved.
// jsdom 31 schedules its focus fixup on a Node `setInterval` whenever the document changes while an
// element holds focus. Created under fake timers, that interval is fake; switching back to real timers
// leaves jsdom believing a rendering update is still scheduled, so no later `requestAnimationFrame`
// callback in this file ever runs. Running the pending fake timers first lets the fixup finish and
// jsdom stop its interval before the real timers return.
function restoreRealTimers(): void {
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
}

describe("WindowFrame windows opened from inside a window (#3390)", () => {
  it("does not let the deferred raise cover a window that took focus in the meantime", () => {
    vi.useFakeTimers();
    registerWindowRender("coding", () => <button type="button">Review exact draft</button>);
    const focus = vi.fn();
    render(
      <>
        <WindowFrame
          win={appWindow({ id: "coding-1", type: "coding", w: 900, h: 700 })}
          top
          connState={null}
          linkRevision={0}
          api={api({ focus })}
          wsRef={createRef<HTMLElement>()}
        />
        {/* A stand-in for the opened window: any focusable element carrying the window's id. */}
        <button type="button" className="window" data-window-id="pr-1">
          Pull Request
        </button>
      </>,
    );
    const review = screen.getByRole("button", { name: "Review exact draft" });
    review.focus();
    fireEvent.pointerDown(review, { button: 0 });
    // The click's own handler opened another window, which took focus.
    screen.getByRole("button", { name: "Pull Request" }).focus();
    vi.advanceTimersByTime(1);
    expect(focus).not.toHaveBeenCalled();
    restoreRealTimers();
  });

  it("still raises the window one tick after a click on a control that kept focus inside it", () => {
    vi.useFakeTimers();
    registerWindowRender("coding", () => <button type="button">Refresh</button>);
    const focus = vi.fn();
    render(
      <WindowFrame
        win={appWindow({ id: "coding-1", type: "coding", w: 900, h: 700 })}
        top={false}
        connState={null}
        linkRevision={0}
        api={api({ focus })}
        wsRef={createRef<HTMLElement>()}
      />,
    );
    const refresh = screen.getByRole("button", { name: "Refresh" });
    refresh.focus();
    fireEvent.pointerDown(refresh, { button: 0 });
    vi.advanceTimersByTime(1);
    expect(focus).toHaveBeenCalledWith("coding-1");
    restoreRealTimers();
  });

  it("moves focus into a window opened through the render context", () => {
    vi.useFakeTimers();
    registerWindowRender("coding", (_cfg, ctx) => (
      <button type="button" onClick={() => ctx.openWindow("governedPullRequest")}>
        Review exact draft
      </button>
    ));
    const add = vi.fn(() => "pr-1");
    render(
      <>
        <WindowFrame
          win={appWindow({ id: "coding-1", type: "coding", w: 900, h: 700 })}
          top
          connState={null}
          linkRevision={0}
          api={api({ add })}
          wsRef={createRef<HTMLElement>()}
        />
        {/* A stand-in for the opened window: any focusable element carrying the window's id. */}
        <button type="button" className="window" data-window-id="pr-1">
          Pull Request
        </button>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Review exact draft" }));
    expect(add).toHaveBeenCalledWith("governedPullRequest", undefined);
    vi.advanceTimersByTime(20);
    expect(document.activeElement).toHaveAttribute("data-window-id", "pr-1");
    restoreRealTimers();
  });
});

describe("WindowFrame close/minimize focus restore (GEN-UI-FOCUS-012)", () => {
  it("moves focus to the new top window after closing the top window — never <body>", async () => {
    const user = userEvent.setup();
    render(
      <FocusRestoreHarness
        wins={[
          appWindow({ id: "chat-1", type: "chat", z: 5, w: 600, h: 420 }),
          appWindow({ id: "files-1", type: "files", z: 1, w: 600, h: 420 }),
        ]}
      />,
    );

    // chat-1 is the top window; closing it should raise files-1 to data-top and
    // land keyboard focus there.
    await user.click(screen.getByRole("button", { name: "Close Chat window" }));

    await waitFor(() => {
      const active = document.activeElement;
      expect(active).not.toBe(document.body);
      expect(active).toHaveAttribute("data-window-id", "files-1");
      expect(active).toHaveAttribute("data-top", "true");
    });
  });

  it("keeps focus a person placed on a surviving control before the restoration frame", async () => {
    // Firefox smoke run 48448260257: the memory-journal journey closed a window and filled the
    // Chat composer at once; the deferred restoration then moved focus to the window section and
    // the typed text never reached the composer, so Send stayed disabled.
    const frames: FrameRequestCallback[] = [];
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      frames.push(callback);
      return frames.length;
    });
    try {
      render(
        <>
          <FocusRestoreHarness
            wins={[
              appWindow({ id: "chat-1", type: "chat", z: 5, w: 600, h: 420 }),
              appWindow({ id: "files-1", type: "files", z: 1, w: 600, h: 420 }),
            ]}
          />
          <input aria-label="Surviving draft" />
        </>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Close Chat window" }));
      const draft = screen.getByRole("textbox", { name: "Surviving draft" });
      draft.focus();
      expect(frames.length).toBeGreaterThan(0);
      act(() => {
        for (const frame of frames.splice(0)) frame(0);
      });
      expect(document.activeElement).toBe(draft);
      expect(diagnostics).toContain("workspace-window: close focus restoration superseded");
    } finally {
      raf.mockRestore();
      resetClientDiagnosticWriter();
    }
  });

  it("keeps the chat's title in the accessible name of a window too small to show it", () => {
    render(
      <WindowFrame
        win={appWindow({
          id: "chat-1",
          type: "chat",
          w: 340,
          h: 420,
          cfg: { chatId: "chat", title: "Quarter plan" },
        })}
        top={false}
        connState={null}
        linkRevision={0}
        api={api({})}
        wsRef={createRef<HTMLElement>()}
      />,
    );

    expect(screen.getByRole("region", { name: "Chat — Quarter plan" })).toBeInTheDocument();
    expect(screen.queryByTitle("Quarter plan")).toBeNull();
  });

  it("never leaves focus on <body> when the last window is closed (falls back to the workspace surface)", async () => {
    const user = userEvent.setup();
    render(
      <FocusRestoreHarness
        wins={[appWindow({ id: "chat-1", type: "chat", z: 5, w: 600, h: 420 })]}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Close Chat window" }));

    await waitFor(() => {
      const active = document.activeElement;
      expect(active).not.toBe(document.body);
      expect(active).toHaveClass("workspace");
    });
  });
});
