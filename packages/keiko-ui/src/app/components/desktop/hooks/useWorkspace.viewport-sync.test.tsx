import { useRef, type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { useWorkspace } from "./useWorkspace";
import type { UseWorkspaceResult } from "./useWorkspace.types";
import type { AppWindow } from "../windows/types";
import { WIN_TYPES } from "../windows/WindowsRegistry";

const WS_LS = "keiko.workspace.v4";
let latest: UseWorkspaceResult | undefined;
const diagnostic = vi.fn();

function remoteWindows(): AppWindow[] {
  const floating: AppWindow = {
    id: "agents-floating",
    type: "agents",
    x: 40,
    y: 50,
    w: 600,
    h: 450,
    z: 1,
    max: false,
    zoom: 1,
    cfg: { runId: "run-existing", workflow: "verify", title: "Private window canary" },
  };
  return [
    {
      ...floating,
      id: "agents-max",
      max: true,
      x: 0,
      y: 0,
      w: 1236,
      h: 1194,
      prev: { x: 40, y: 50, w: 600, h: 450 },
    },
    floating,
  ];
}

function Harness(): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  latest = useWorkspace(ref);
  return <main ref={ref} />;
}

function emitStorage(): void {
  const event = new Event("storage");
  Object.defineProperties(event, {
    key: { value: WS_LS },
    storageArea: { value: window.localStorage },
  });
  window.dispatchEvent(event);
}

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  Object.defineProperty(navigator, "webdriver", { configurable: true, value: true });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, 1280, 720),
  );
  diagnostic.mockClear();
  setClientDiagnosticWriter(diagnostic);
  latest = undefined;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetClientDiagnosticWriter();
  Object.defineProperty(navigator, "webdriver", { configurable: true, value: true });
});

function expectLocalGeometry(): void {
  expect(latest?.wins?.[0]).toMatchObject({ x: -0, y: -0, w: 1280, h: 720, max: true });
  expect(latest?.wins?.[0]?.prev).toEqual(remoteWindows()[0]?.prev);
  expect(latest?.wins?.[1]).toEqual({
    ...remoteWindows()[1],
    cfg: { runId: "run-existing", workflow: "verify" },
  });
  expect(diagnostic).toHaveBeenCalledWith(
    "Workspace maximized geometry fitted to local viewport.",
    {
      composerActivity: "workspace-viewport-fitted",
    },
  );
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private window canary");
}

describe("workspace maximized viewport adaptation", () => {
  it("fits a restored maximized window without changing its restore geometry", () => {
    window.localStorage.setItem(WS_LS, JSON.stringify(remoteWindows()));
    render(<Harness />);
    expectLocalGeometry();
    act(() => latest?.api.maximize("agents-max"));
    expect(latest?.wins?.[0]).toMatchObject({ x: 40, y: 50, w: 600, h: 450, max: false });
  });

  it("fits a sibling-tab snapshot without a resize or a storage echo", async () => {
    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    window.localStorage.setItem(WS_LS, JSON.stringify(remoteWindows()));
    const writes = vi.spyOn(Object.getPrototypeOf(window.localStorage) as Storage, "setItem");
    act(emitStorage);
    expectLocalGeometry();
    const applied = latest?.wins;
    act(emitStorage);
    expect(latest?.wins).toBe(applied);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(writes.mock.calls.filter(([key]) => key === WS_LS)).toEqual([]);
  });

  it("fits a server snapshot without echoing the local dimensions on poll or pagehide", async () => {
    Object.defineProperty(navigator, "webdriver", { configurable: true, value: false });
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> =>
        new Response(
          JSON.stringify({
            workspace: { revision: 7, windows: remoteWindows(), connections: [] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetcher);
    render(<Harness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expectLocalGeometry();
    await act(async () => {
      window.dispatchEvent(new Event("pagehide"));
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(
      fetcher.mock.calls.filter((call) => (call[1] as RequestInit | undefined)?.method === "PUT"),
    ).toEqual([]);
  });
});

const SIZE = { w: 1280, h: 720 };
const VIEW_LS = "keiko.view";
const SCALED = "Workspace arrangement scaled to the available space.";

function prepareResize(): (width: number, height: number) => void {
  let callbacks: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: () => void) {
        callbacks.push(callback);
      }
      observe = vi.fn();
      disconnect = (): void => {
        callbacks = callbacks.filter((entry) => entry !== this.callback);
      };
    },
  );
  return (width, height): void => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
      new DOMRect(0, 0, width, height),
    );
    act(() => {
      for (const callback of callbacks) callback();
    });
  };
}

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(400);
  });
}

type Frame = Pick<AppWindow, "id" | "x" | "y" | "w" | "h">;

function frameOf({ id, x, y, w, h }: AppWindow): Frame {
  return { id, x, y, w, h };
}

function shownFrames(): Frame[] {
  return (latest?.wins ?? []).map(frameOf);
}

/** What the next start reads: the layout as the person left it. */
function savedWindows(): AppWindow[] {
  return JSON.parse(window.localStorage.getItem(WS_LS) ?? "[]") as AppWindow[];
}

/** Where a window is on the screen, as a share of the workspace: what the person sees as "place". */
function shareOfScreen(frame: Frame, screen: { readonly w: number; readonly h: number }): number[] {
  const { zoom, x, y } = latest?.view ?? { zoom: 1, x: 0, y: 0 };
  return [
    (frame.x * zoom + x) / screen.w,
    (frame.y * zoom + y) / screen.h,
    (frame.w * zoom) / screen.w,
    (frame.h * zoom) / screen.h,
  ];
}

function expectSamePlaces(before: readonly number[][], screen: { w: number; h: number }): void {
  const now = shownFrames().map((frame) => shareOfScreen(frame, screen));
  expect(now).toHaveLength(before.length);
  now.forEach((shares, index) => {
    shares.forEach((share, side) => {
      // One pixel: edges are rounded to whole pixels.
      expect(Math.abs(share - (before[index]?.[side] ?? Number.NaN))).toBeLessThan(1 / 300);
    });
  });
}

function overlaps(a: Frame, b: Frame): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

function placed(id: string, x: number, y: number, patch: Partial<AppWindow> = {}): AppWindow {
  return {
    id,
    type: "agents",
    x,
    y,
    w: 300,
    h: 240,
    z: 1,
    max: false,
    zoom: 1,
    cfg: { runId: "run-existing", workflow: "verify" },
    ...patch,
  };
}

// Side by side with small gaps, up to the right and bottom edge of the workspace.
const LAYOUT: readonly AppWindow[] = [
  placed("left", 40, 40),
  placed("middle", 360, 40, { w: 520, h: 380 }),
  placed("right", 900, 440, { w: 380, h: 280 }),
];

const OTHER_SIZES = [
  { w: 1024, h: 600 },
  { w: 640, h: 360 },
  { w: 420, h: 800 },
  { w: 2560, h: 1300 },
  { w: 1536.8, h: 730.4 },
] as const;

// #4587 and #4756: moving the browser to a monitor with another resolution or scaling resizes the
// workspace. Windows used to be corrected one by one, so they collapsed onto the same edge strip,
// overlapped, and stayed there after moving back. The arrangement belongs to the person: a resize
// scales it as a whole and never stores anything.
describe("window arrangement across a workspace resize", () => {
  async function openLayout(): Promise<(width: number, height: number) => void> {
    const resize = prepareResize();
    window.localStorage.setItem(WS_LS, JSON.stringify(LAYOUT));
    render(<Harness />);
    resize(SIZE.w, SIZE.h);
    await settle();
    return resize;
  }

  it("keeps every stored frame through every other size and returns to it exactly", async () => {
    const resize = await openLayout();
    expect(shownFrames()).toEqual(LAYOUT.map(frameOf));
    for (const size of OTHER_SIZES) {
      resize(size.w, size.h);
      await settle();
      expect(savedWindows().map(frameOf)).toEqual(LAYOUT.map(frameOf));
    }
    resize(SIZE.w, SIZE.h);
    expect(shownFrames()).toEqual(LAYOUT.map(frameOf));
    expect(latest?.view).toEqual({ zoom: 1, x: 0, y: 0 });
  });

  it.each(OTHER_SIZES)("shows the same arrangement at $w x $h without an overlap", async (size) => {
    const resize = await openLayout();
    const before = shownFrames().map((frame) => shareOfScreen(frame, SIZE));
    resize(size.w, size.h);
    expectSamePlaces(before, size);
    const frames = shownFrames();
    for (const [index, frame] of frames.entries())
      for (const other of frames.slice(index + 1)) expect(overlaps(frame, other)).toBe(false);
  });

  it("keeps a window at its minimum size and zooms the workspace out instead", async () => {
    const resize = prepareResize();
    const chat = placed("chat-1", 40, 40, { type: "chat", w: 600, h: 600, cfg: {} });
    window.localStorage.setItem(WS_LS, JSON.stringify([chat]));
    render(<Harness />);
    resize(SIZE.w, SIZE.h);
    const before = shownFrames().map((frame) => shareOfScreen(frame, SIZE));
    resize(480, 270);
    expect(latest?.wins?.[0]?.w).toBe(WIN_TYPES.chat.min.w);
    expect(latest?.view.zoom).toBeLessThan(1);
    expectSamePlaces(before, { w: 480, h: 270 });
    resize(SIZE.w, SIZE.h);
    expect(latest?.view).toEqual({ zoom: 1, x: 0, y: 0 });
  });

  it("keeps a move on the smaller workspace and leaves the other windows as placed", async () => {
    const resize = await openLayout();
    resize(640, 360);
    act(() => latest?.api.update("left", { x: 10, y: 200 }));
    const moved = shareOfScreen(shownFrames()[0] as Frame, { w: 640, h: 360 });
    await settle();
    expect(savedWindows().slice(1).map(frameOf)).toEqual(LAYOUT.slice(1).map(frameOf));
    resize(SIZE.w, SIZE.h);
    expect(shareOfScreen(shownFrames()[0] as Frame, SIZE)).toEqual(moved);
    expect(shownFrames().slice(1)).toEqual(LAYOUT.slice(1).map(frameOf));
  });

  it("does not store anything when a window is only focused on the smaller workspace", async () => {
    const resize = await openLayout();
    resize(640, 360);
    act(() => latest?.api.focus("middle"));
    await settle();
    expect(savedWindows().map(frameOf)).toEqual(LAYOUT.map(frameOf));
  });

  it("scales a locked layout too: the lock protects the arrangement", async () => {
    const resize = await openLayout();
    act(() => latest?.api.toggleLayoutLock());
    expect(latest?.layoutLocked).toBe(true);
    const before = shownFrames().map((frame) => shareOfScreen(frame, SIZE));
    resize(420, 800);
    expectSamePlaces(before, { w: 420, h: 800 });
    resize(SIZE.w, SIZE.h);
    expect(shownFrames()).toEqual(LAYOUT.map(frameOf));
  });

  it("still fits a maximized window to the new workspace and restores its placed frame", () => {
    const resize = prepareResize();
    window.localStorage.setItem(WS_LS, JSON.stringify(remoteWindows()));
    render(<Harness />);
    resize(640, 360);
    const maximized = latest?.wins?.[0];
    expect(maximized?.max).toBe(true);
    expect(shareOfScreen(maximized as Frame, { w: 640, h: 360 }).map((v) => v + 0)).toEqual([
      0, 0, 1, 1,
    ]);
    resize(SIZE.w, SIZE.h);
    act(() => latest?.api.maximize("agents-max"));
    expect(latest?.wins?.[0]).toMatchObject({ x: 40, y: 50, w: 600, h: 450, max: false });
  });

  // A maximized window hides the arrangement. Zoomed out with it, its buttons were smaller than a
  // touch target on a phone-sized screen.
  describe("with a maximized window in front on a screen too small for the arrangement", () => {
    const SMALL = { w: 390, h: 700 };
    const pair = [placed("chat-1", 40, 40, { type: "chat", w: 600, h: 600 }), LAYOUT[2]];

    function openSmall(): (width: number, height: number) => void {
      const resize = prepareResize();
      window.localStorage.setItem(WS_LS, JSON.stringify(pair));
      render(<Harness />);
      resize(SIZE.w, SIZE.h);
      resize(SMALL.w, SMALL.h);
      expect(latest?.view.zoom).toBeLessThan(1);
      return resize;
    }

    it("shows it at full scale and the arrangement again once it is restored", async () => {
      const resize = openSmall();
      const arranged = { frames: shownFrames(), view: latest?.view };
      act(() => latest?.api.maximize("chat-1"));
      expect(latest?.view).toEqual({ zoom: 1, x: 0, y: 0 });
      expect(latest?.wins?.[0]).toMatchObject({ max: true, w: SMALL.w, h: SMALL.h });
      act(() => latest?.api.maximize("chat-1"));
      expect(shownFrames()).toEqual(arranged.frames);
      expect(latest?.view).toEqual(arranged.view);
      await settle();
      expect(savedWindows().map(frameOf)).toEqual(
        pair.map((window) => frameOf(window as AppWindow)),
      );
      resize(SIZE.w, SIZE.h);
      expect(shownFrames()).toEqual(pair.map((window) => frameOf(window as AppWindow)));
    });

    it("shows the arrangement when another window comes to the front", () => {
      const resize = openSmall();
      act(() => latest?.api.maximize("chat-1"));
      act(() => latest?.api.focus("right"));
      expect(latest?.view.zoom).toBeLessThan(1);
      const [left = 1, top = 1, width = 0, height = 0] = shareOfScreen(
        shownFrames()[0] as Frame,
        SMALL,
      );
      for (const share of [left, top, 1 - width, 1 - height])
        expect(Math.abs(share)).toBeLessThan(0.01);
      act(() => latest?.api.focus("chat-1"));
      expect(latest?.view.zoom).toBe(1);
      resize(SIZE.w, SIZE.h);
      act(() => latest?.api.maximize("chat-1"));
      expect(shownFrames()).toEqual(pair.map((window) => frameOf(window as AppWindow)));
    });

    it("keeps a window maximized on a large screen at full scale on the small one", () => {
      const resize = prepareResize();
      window.localStorage.setItem(WS_LS, JSON.stringify(pair));
      render(<Harness />);
      resize(SIZE.w, SIZE.h);
      act(() => latest?.api.maximize("chat-1"));
      resize(SMALL.w, SMALL.h);
      expect(latest?.view).toEqual({ zoom: 1, x: 0, y: 0 });
      expect(latest?.wins?.[0]).toMatchObject({ max: true, w: SMALL.w, h: SMALL.h });
    });
  });

  it("reports one body-free line for a finished size change, not one for every step", async () => {
    const resize = await openLayout();
    diagnostic.mockClear();
    resize(1100, 650);
    resize(900, 500);
    resize(640, 360);
    expect(diagnostic).not.toHaveBeenCalled();
    await settle();
    expect(diagnostic.mock.calls).toEqual([
      [SCALED, { composerActivity: "workspace-viewport-fitted" }],
    ]);
    const shown = latest?.wins;
    resize(640, 360);
    await settle();
    expect(latest?.wins).toBe(shown);
    expect(diagnostic).toHaveBeenCalledTimes(1);
  });
});

describe("window arrangement after a reload on another screen", () => {
  it("shows the same arrangement and camera as before the reload", async () => {
    const resize = prepareResize();
    const chat = placed("chat-1", 40, 40, { type: "chat", w: 600, h: 600, cfg: {} });
    window.localStorage.setItem(WS_LS, JSON.stringify([chat, placed("right", 900, 440)]));
    render(<Harness />);
    resize(SIZE.w, SIZE.h);
    act(() => latest?.api.panBy(-120, -30));
    await settle();
    resize(480, 270);
    await settle();
    expect(latest?.view.zoom).toBeLessThan(1);
    const small = { frames: shownFrames(), view: latest?.view };
    cleanup();
    render(<Harness />);
    resize(480, 270);
    expect(shownFrames()).toEqual(small.frames);
    expect(latest?.view).toEqual(small.view);
    cleanup();
    render(<Harness />);
    resize(SIZE.w, SIZE.h);
    expect(shownFrames()[0]).toEqual(frameOf(chat));
    expect(latest?.view.zoom).toBe(1);
    expect(latest?.view.x).toBeCloseTo(-120);
    expect(latest?.view.y).toBeCloseTo(-30);
  });

  it("brings a layout saved on a larger screen by an earlier version into view as a whole", () => {
    const resize = prepareResize();
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
      new DOMRect(0, 0, 900, 506),
    );
    window.localStorage.setItem(
      WS_LS,
      JSON.stringify([...LAYOUT, placed("far", 1500, 40, { w: 300, h: 380 })]),
    );
    render(<Harness />);
    resize(900, 506);
    const frames = shownFrames();
    for (const [index, frame] of frames.entries()) {
      const [left = 0, top = 0, width = 0, height = 0] = shareOfScreen(frame, { w: 900, h: 506 });
      expect(left + width).toBeLessThanOrEqual(1.002);
      expect(top + height).toBeLessThanOrEqual(1.002);
      for (const other of frames.slice(index + 1)) expect(overlaps(frame, other)).toBe(false);
    }
  });

  it.each([
    { w: 0, h: 720 },
    { w: -5, h: 720 },
    { w: "1280", h: 720 },
    { w: null, h: 720 },
    "1280x720",
    [1280, 720],
  ])("ignores an invalid saved canvas %j", (canvas) => {
    const resize = prepareResize();
    window.localStorage.setItem(WS_LS, JSON.stringify([{ ...LAYOUT[0], canvas }]));
    render(<Harness />);
    resize(SIZE.w, SIZE.h);
    expect(shownFrames()).toEqual([frameOf(LAYOUT[0] as AppWindow)]);
  });

  it.each([
    { zoom: "1", factor: 1, left: 0, top: 0 },
    { zoom: 1, factor: 1, left: null, top: 0 },
    { zoom: 1 },
    "anchor",
    null,
  ])("ignores an invalid saved camera anchor %j and keeps the saved view", (anchor) => {
    const resize = prepareResize();
    window.localStorage.setItem(WS_LS, JSON.stringify(LAYOUT));
    window.localStorage.setItem(VIEW_LS, JSON.stringify({ zoom: 0.8, x: -50, y: -20, anchor }));
    render(<Harness />);
    resize(SIZE.w, SIZE.h);
    expect(latest?.view.zoom).toBeCloseTo(0.8);
    expect(latest?.view.x).toBeCloseTo(-50);
  });

  it("starts with the default view and reports a saved view that cannot be read", () => {
    const resize = prepareResize();
    window.localStorage.setItem(WS_LS, JSON.stringify(LAYOUT));
    window.localStorage.setItem(VIEW_LS, '{"zoom":0.8,"Private view canary');
    render(<Harness />);
    resize(SIZE.w, SIZE.h);
    expect(latest?.view).toEqual({ zoom: 1, x: 0, y: 0 });
    expect(shownFrames()).toEqual(LAYOUT.map(frameOf));
    expect(diagnostic).toHaveBeenCalledWith(
      "Saved workspace view could not be read; the default view is shown.",
      expect.objectContaining({ kind: "other", errorKind: "validation-failed" }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private view canary");
  });
});

describe("fresh local window viewport adaptation", () => {
  const REDUCED = { w: 1280, h: 540 };

  function codingWindow(): AppWindow {
    const window = latest?.wins?.find((entry) => entry.type === "coding");
    if (window === undefined) throw new Error("Expected coding window");
    return window;
  }

  function openCodingWindow(): void {
    render(<Harness />);
    act(() => latest?.api.toggleTool("coding"));
    expect(codingWindow().h).toBe(WIN_TYPES.coding.h);
  }

  function expectVisible(screen: { readonly w: number; readonly h: number }): void {
    const [left = 0, top = 0, width = 0, height = 0] = shareOfScreen(codingWindow(), screen);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(left + width).toBeLessThanOrEqual(1.002);
    expect(top + height).toBeLessThanOrEqual(1.002);
  }

  it("keeps a fresh tool frame visible after a late work-area reduction", async () => {
    const resize = prepareResize();
    openCodingWindow();
    resize(SIZE.w, SIZE.h);
    const opened = frameOf(codingWindow());
    resize(REDUCED.w, REDUCED.h);
    expectVisible(REDUCED);
    expect(codingWindow().max).toBe(false);
    await settle();
    expect(diagnostic).toHaveBeenCalledWith(SCALED, {
      composerActivity: "workspace-viewport-fitted",
    });
    expect(savedWindows().map(frameOf)).toEqual([opened]);
    resize(SIZE.w, SIZE.h);
    expect(frameOf(codingWindow())).toEqual(opened);
  });

  it("keeps scaling through focus and configuration changes", () => {
    const resize = prepareResize();
    openCodingWindow();
    resize(SIZE.w, SIZE.h);
    act(() => {
      latest?.api.focus("coding");
      latest?.api.update("coding", { cfg: { projectPath: "Private project canary" } });
    });
    resize(REDUCED.w, REDUCED.h);
    expectVisible(REDUCED);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private project canary");
  });

  it.each([
    { label: "a deliberate human resize", patch: { w: 1000, h: 680 } },
    { label: "a deliberate human move", patch: { x: 100, y: 50 } },
  ])("preserves $label", async ({ patch }) => {
    const resize = prepareResize();
    openCodingWindow();
    resize(SIZE.w, SIZE.h);
    act(() => latest?.api.update("coding", patch));
    const before = shownFrames().map((frame) => shareOfScreen(frame, SIZE));
    resize(REDUCED.w, REDUCED.h);
    expectSamePlaces(before, REDUCED);
    await settle();
    expect(savedWindows()[0]).toMatchObject({ ...patch, max: false });
    resize(SIZE.w, SIZE.h);
    expect(codingWindow()).toMatchObject(patch);
  });

  it("scales a layout from another tab without storing or sending it back", async () => {
    const resize = prepareResize();
    openCodingWindow();
    resize(SIZE.w, SIZE.h);
    await settle();
    const previous = codingWindow();
    window.localStorage.setItem(WS_LS, JSON.stringify([{ ...previous, z: 200 }]));
    act(emitStorage);
    expect(codingWindow().z).toBe(200);
    const before = shownFrames().map((frame) => shareOfScreen(frame, SIZE));
    const writes = vi.spyOn(Object.getPrototypeOf(window.localStorage) as Storage, "setItem");
    resize(REDUCED.w, REDUCED.h);
    expectSamePlaces(before, REDUCED);
    await settle();
    expect(writes.mock.calls.filter(([key]) => key === WS_LS)).toEqual([]);
    resize(SIZE.w, SIZE.h);
    expect(codingWindow()).toMatchObject({ w: previous.w, h: previous.h });
  });

  it.each([
    { external: false, label: "never sends a resize to the server after an own PUT" },
    { external: true, label: "never sends a resize to the server after a server snapshot" },
  ])("$label", async ({ external }) => {
    const resize = prepareResize();
    Object.defineProperty(navigator, "webdriver", { configurable: true, value: false });
    let revision = 0;
    let incoming: AppWindow[] = [];
    const fetcher = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (init?.method === "PUT") {
          revision += 1;
          const sent = JSON.parse(init.body as string) as { readonly windows: AppWindow[] };
          incoming = sent.windows;
          return new Response(JSON.stringify({ workspace: { revision } }));
        }
        return new Response(
          JSON.stringify({ workspace: { revision, windows: incoming, connections: [] } }),
        );
      },
    );
    vi.stubGlobal("fetch", fetcher);
    const puts = (): number =>
      fetcher.mock.calls.filter((call) => call[1]?.method === "PUT").length;
    openCodingWindow();
    resize(SIZE.w, SIZE.h);
    await settle();
    expect(puts()).toBe(1);
    if (external) {
      incoming = incoming.map((entry) => ({ ...entry, z: 200 }));
      revision += 1;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1600);
      });
      expect(codingWindow().z).toBe(200);
    }
    const before = frameOf(codingWindow());
    resize(REDUCED.w, REDUCED.h);
    expectVisible(REDUCED);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    expect(puts()).toBe(1);
    resize(SIZE.w, SIZE.h);
    expect(frameOf(codingWindow())).toEqual(before);
  });
});
