import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import type { AppWindow } from "../windows/types";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import {
  applyDisplayFits,
  computeDisplayFits,
  useDisplayFittedWindows,
} from "./workspaceWindowSizing";
import {
  WINDOW_RECOVERY_TITLEBAR_HEIGHT_PX,
  WINDOW_RECOVERY_VISIBLE_WIDTH_PX,
} from "../windowRecovery";

// A 1400x824 visible workspace (the viewport already ends above the 76px dock).
const vp = { x: 0, y: 0, w: 1400, h: 824 };

function chat(patch: Partial<AppWindow> = {}): AppWindow {
  return {
    id: "chat-1",
    type: "chat",
    x: 40,
    y: 24,
    w: 600,
    h: 820,
    z: 1,
    cfg: {},
    max: false,
    ...patch,
  };
}

describe("display fits for restored window frames", () => {
  it("moves a window that overflows the bottom up, without changing its size", () => {
    const fits = computeDisplayFits([chat({ y: 300, h: 700 })], vp, 1);
    expect(fits.get("chat-1")?.to).toMatchObject({ y: 124, h: 700 });
  });

  it("shrinks a window taller than the workspace, never below the type minimum", () => {
    const tall = chat({ h: 900 });
    const [shown] = applyDisplayFits([tall], computeDisplayFits([tall], vp, 1));
    expect(shown?.y).toBe(0);
    expect(shown?.h).toBe(824);
    const tiny = { x: 0, y: 0, w: 1400, h: 100 };
    const [small] = applyDisplayFits([tall], computeDisplayFits([tall], tiny, 1));
    expect(small?.h).toBe(WIN_TYPES.chat.min.h);
  });

  it("leaves maximized, minimized, off-screen, fitting and zoomed-in windows alone", () => {
    const wins = [
      chat({ id: "a", max: true }),
      chat({ id: "b", minimized: true }),
      chat({ id: "c", y: 5000 }),
      chat({ id: "d", y: 0, h: 500 }),
    ];
    expect(computeDisplayFits(wins, vp, 1).size).toBe(0);
    expect(computeDisplayFits([chat()], vp, 2).size).toBe(0);
  });

  it("never rewrites the stored window and drops the fit once the person moves it", () => {
    const stored = chat();
    const fits = computeDisplayFits([stored], vp, 1);
    expect(stored.h).toBe(820);
    expect(applyDisplayFits([stored], fits)[0]).toMatchObject({ y: 4, h: 820 });
    expect(applyDisplayFits([{ ...stored, x: 80 }], fits)[0]?.y).toBe(24);
  });

  // Review #4573 finding 35: a horizontal drag stores x/y only and must keep the fitted height.
  it("keeps the fitted size when the person only moves the window, and not after a resize", () => {
    const stored = chat({ h: 900 });
    const fits = computeDisplayFits([stored], vp, 1);
    const dragged = { ...stored, x: 45, y: 0 };
    expect(applyDisplayFits([dragged], fits)[0]).toMatchObject({ x: 45, y: 0, h: 824 });
    expect(applyDisplayFits([{ ...dragged, h: 700 }], fits)[0]?.h).toBe(700);
    expect(applyDisplayFits([{ ...dragged, w: 700 }], fits)[0]?.h).toBe(900);
  });

  it("shows the original frame again on a larger screen", () => {
    const stored = chat();
    const larger = { x: 0, y: 0, w: 1800, h: 1100 };
    expect(applyDisplayFits([stored], computeDisplayFits([stored], larger, 1))[0]).toBe(stored);
  });
});

// #4587: title-bar recovery (audit C132) after a workspace resize is display-only.
describe("display recovery for windows stranded by a smaller workspace", () => {
  const small = { x: 0, y: 0, w: 640, h: 360 };
  const recover = { recoverStranded: true } as const;

  it("shows a window beyond the right or bottom edge within reach, without rewriting it", () => {
    const stored = chat({ x: 980, y: 420, w: 300, h: 240 });
    const [shown] = applyDisplayFits([stored], computeDisplayFits([stored], small, 1, recover));
    expect(shown?.x).toBe(small.w - WINDOW_RECOVERY_VISIBLE_WIDTH_PX);
    expect(shown?.y).toBeLessThanOrEqual(small.h - WINDOW_RECOVERY_TITLEBAR_HEIGHT_PX);
    expect(stored).toMatchObject({ x: 980, y: 420 });
  });

  it("recovers stranded windows at any zoom, but fits heights only up to zoom 1", () => {
    const stored = chat({ x: 2000, y: 40, w: 300, h: 240 });
    expect(computeDisplayFits([stored], small, 2, recover).get("chat-1")?.to).toMatchObject({
      x: small.w - WINDOW_RECOVERY_VISIBLE_WIDTH_PX,
      y: 40,
      h: 240,
    });
  });

  it("leaves reachable, maximized and minimized windows alone and recovers nothing by default", () => {
    const wins = [
      chat({ id: "reachable", x: 400, y: 40, w: 300, h: 240 }),
      chat({ id: "max", x: 2000, max: true }),
      chat({ id: "min", x: 2000, minimized: true }),
    ];
    expect(computeDisplayFits(wins, small, 1, recover).size).toBe(0);
    expect(computeDisplayFits([chat({ x: 2000, h: 240 })], small, 1).size).toBe(0);
  });
});

describe("useDisplayFittedWindows", () => {
  let fireResize: () => void = () => undefined;
  let height = 824;
  let width = 1400;

  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          fireResize = callback;
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetClientDiagnosticWriter();
    height = 824;
    width = 1400;
  });

  function render(initial: readonly AppWindow[] | null): {
    readonly result: { current: readonly AppWindow[] | null };
    readonly rerender: (wins: readonly AppWindow[] | null) => void;
  } {
    const el = document.createElement("div");
    el.getBoundingClientRect = (): DOMRect => ({ width, height }) as DOMRect;
    const wsRef = { current: el };
    const view = { x: 0, y: 0, zoom: 1 };
    const hook = renderHook(
      ({ wins }: { wins: readonly AppWindow[] | null }) =>
        useDisplayFittedWindows(wsRef, wins, view),
      { initialProps: { wins: initial } },
    );
    return { result: hook.result, rerender: (wins) => hook.rerender({ wins }) };
  }

  it("fits each front window at high page zoom and restores the placed frames", () => {
    const first = chat({ z: 1 });
    const history = chat({ id: "history", type: "chatHistory", z: 2 });
    const editor = chat({ id: "editor", type: "editor", z: 3 });
    const { result, rerender } = render([first, history, editor]);
    width = 320;
    height = 320;
    act(() => {
      fireResize();
    });
    const frame = { x: 0, y: 0, w: 320, h: 320, compactFrame: true };
    expect(result.current).toMatchObject([
      { id: first.id, ...frame },
      { id: history.id, ...frame },
      { id: editor.id, ...frame },
    ]);
    const hidden = { ...editor, minimized: true };
    rerender([first, history, hidden]);
    expect(result.current?.[2]).toBe(hidden);
    expect(result.current?.[1]).toMatchObject(frame);
    rerender([first]);
    expect(result.current?.[0]).toMatchObject(frame);
    width = 1400;
    height = 1100;
    act(() => {
      fireResize();
    });
    expect(result.current?.[0]).toBe(first);
  });

  it("fits a restored overflowing window once the workspace is measured, then follows resize", () => {
    const stored = chat();
    const { result, rerender } = render(null);
    rerender([stored]);
    act(() => {
      fireResize();
    });
    expect(result.current?.[0]).toMatchObject({ y: 4, h: 820 });
    expect(stored.y).toBe(24);

    height = 1100;
    act(() => {
      fireResize();
    });
    expect(result.current?.[0]).toBe(stored);
  });

  it("shows a restored stranded window within reach and follows its frame on a resize", () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const stored = chat({ x: 980, y: 40, w: 300, h: 240 });
    width = 640;
    const { result } = render([stored]);
    act(() => {
      fireResize();
    });
    expect(result.current?.[0]).toMatchObject({ x: 640 - WINDOW_RECOVERY_VISIBLE_WIDTH_PX, y: 40 });
    expect(stored.x).toBe(980);
    expect(diagnostic).toHaveBeenCalledWith(
      "Workspace window shown within reach of the visible area.",
      { composerActivity: "workspace-viewport-fitted" },
    );

    width = 1400;
    act(() => {
      fireResize();
    });
    expect(result.current?.[0]).toBe(stored);
  });

  // #4756: the arrangement scales as a whole. Correcting one window would push it over another.
  it("never corrects a single window because the workspace became smaller", () => {
    const stored = [chat({ x: 980, y: 40, w: 300, h: 240 }), chat({ id: "chat-2", y: 4 })];
    const { result } = render(stored);
    act(() => {
      fireResize();
    });
    expect(result.current).toBe(stored);
    width = 640;
    height = 360;
    act(() => {
      fireResize();
    });
    expect(result.current).toBe(stored);
  });

  it("fits a window again when it is un-minimized, but not a window the person left alone", () => {
    const panned = chat({ id: "panned", y: 700, h: 400 });
    const hidden = chat({ id: "hidden", minimized: true });
    const { result, rerender } = render([hidden]);
    act(() => {
      fireResize();
    });
    rerender([{ ...hidden, minimized: false }]);
    expect(result.current?.[0]).toMatchObject({ y: 4, h: 820 });
    // Windows that never reappear are not re-fitted by later list changes.
    rerender([{ ...hidden, minimized: false }, panned]);
    expect(result.current?.[1]).toBe(panned);
  });
});
