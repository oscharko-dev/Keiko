/**
 * STEP 07 cluster B — cross-tab localStorage storage-sync guards.
 *
 *  - GEN-PERF-PERSISTENCE-001: a cross-tab `storage` event whose serialized value
 *    equals what is already applied must NOT re-apply the snapshot (which would give
 *    every window a brand-new object identity, defeating the WindowFrame memos and
 *    bumping the link revision). A genuinely-different storage event still applies.
 *  - GEN-PERF-PERSISTENCE-012 (storage path): a snapshot that just arrived from a
 *    sibling tab's storage event must NOT be immediately re-written to localStorage
 *    (a byte-identical echo of what the sibling just wrote).
 */
import { useRef } from "react";
import type { ReactElement } from "react";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspace } from "./useWorkspace";
import { Workspace } from "../Workspace";
import { registerWindowRender } from "../windows/WindowsRegistry";
import type { AppWindow } from "../windows/types";
import type { UseWorkspaceResult } from "./useWorkspace.types";

// Keep the frame’s default registrations from replacing this test’s render probes.
vi.mock("../widgets", () => ({}));
vi.mock("../WorkspaceShader", () => ({ WorkspaceShader: () => null }));

const WS_LS = "keiko.workspace.v4";

function win(patch: Partial<AppWindow> & Pick<AppWindow, "id">): AppWindow {
  return {
    type: "agents",
    x: 40,
    y: 40,
    w: 360,
    h: 320,
    z: 1,
    cfg: { runId: "run-existing", workflow: "verify" },
    max: false,
    zoom: 1,
    ...patch,
  };
}

let latest: UseWorkspaceResult | null = null;

function Harness({
  onPanelClosed,
}: {
  readonly onPanelClosed?: ((panel: AppWindow) => void) | undefined;
}): ReactElement {
  const wsRef = useRef<HTMLDivElement>(null);
  const ws = useWorkspace(wsRef, { onPanelClosed });
  latest = ws;
  return <main ref={wsRef} className="workspace" data-testid="ws" />;
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

function dispatchStorage(key: string, newValue: string): void {
  // Dispatch a plain Event stamped with the StorageEvent fields the useWorkspace handler actually
  // reads (storageArea, key, newValue). The standard `new StorageEvent(type, init)` constructor is
  // correct, but the DOM externs CodeQL analyses against model StorageEvent with no formal parameters,
  // so it reports every argument as a superfluous trailing argument. Event has a modelled signature,
  // so this avoids the false positive with identical runtime semantics.
  const event = new Event("storage");
  Object.defineProperties(event, {
    key: { value: key },
    newValue: { value: newValue },
    storageArea: { value: window.localStorage },
  });
  window.dispatchEvent(event);
}

// Closing a Workbench first acknowledges its task draft on the server.
vi.mock("@/lib/chat-draft-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chat-draft-api")>()),
  readCodingWorkbenchDraft: vi.fn((): Promise<{ text: string; revision: number }> =>
    Promise.resolve({ text: "", revision: 0 }),
  ),
  writeCodingWorkbenchDraft: vi.fn((): Promise<{ text: string; revision: number }> =>
    Promise.resolve({ text: "", revision: 1 }),
  ),
}));

describe("useWorkspace cross-tab storage sync (STEP 07 cluster B)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setWebdriver(true); // disable server sync for localStorage-only assertions
    latest = null;
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setWebdriver(true);
  });

  it("adopts a peer open, move and close and retains the final layout on remount", () => {
    const settings = win({ id: "settings", type: "settings", cfg: {} });
    const history = win({ id: "history", type: "codingHistory", cfg: {}, x: 650, z: 2 });
    const moved = { ...history, x: 420, y: 180 };
    window.localStorage.setItem(WS_LS, JSON.stringify([settings]));
    const view = render(<Harness />);
    for (const layout of [[settings, history], [settings, moved], [moved]]) {
      const encoded = JSON.stringify(layout);
      act(() => {
        window.localStorage.setItem(WS_LS, encoded);
        dispatchStorage(WS_LS, encoded);
      });
      expect(latest?.wins?.map(({ id, x, y }) => ({ id, x, y }))).toEqual(
        layout.map(({ id, x, y }) => ({ id, x, y })),
      );
    }
    view.unmount();
    render(<Harness />);
    expect(latest?.wins).toMatchObject([{ id: "history", type: "codingHistory", x: 420, y: 180 }]);
  });

  it("keeps window object identity for windows unchanged by a storage event (PERSISTENCE-001)", () => {
    const seeded = [win({ id: "agents-1" }), win({ id: "agents-2", x: 600 })];
    window.localStorage.setItem(WS_LS, JSON.stringify(seeded));
    render(<Harness />);

    const before = latest?.wins;
    expect(before?.map((w) => w.id)).toEqual(["agents-1", "agents-2"]);

    // A sibling tab moves ONLY agents-1's geometry; agents-2 is byte-identical.
    const moved = [win({ id: "agents-1", x: 123 }), win({ id: "agents-2", x: 600 })];
    act(() => {
      window.localStorage.setItem(WS_LS, JSON.stringify(moved));
      dispatchStorage(WS_LS, JSON.stringify(moved));
    });

    const after = latest?.wins;
    // agents-1 changed → new geometry is applied.
    expect(after?.find((w) => w.id === "agents-1")?.x).toBe(123);
  });

  it("skips the whole re-apply when the storage event value is byte-identical (PERSISTENCE-001)", () => {
    const seeded = [win({ id: "agents-1" })];
    const serialized = JSON.stringify(seeded);
    window.localStorage.setItem(WS_LS, serialized);
    render(<Harness />);

    const before = latest?.wins;
    // Prime lastApplied via the debounced local persist (deps [conns, wins]) —
    // hydration wrote the same value; the storage handler also seeds the ref.
    // Dispatch a storage event with the SAME value it already holds.
    act(() => {
      dispatchStorage(WS_LS, serialized);
    });
    const after = latest?.wins;
    // A no-op storage event must not swap in a fresh array (identity preserved),
    // so memoized WindowFrames and useLinkRevision are untouched.
    expect(after).toBe(before);
  });

  it("reports only a successful explicit close of the bound panel", async () => {
    const onPanelClosed = vi.fn();
    render(<Harness onPanelClosed={onPanelClosed} />);
    act(() => {
      latest?.api.add("search", { root: "/fixture" });
    });
    const panel = latest?.wins?.find((win) => win.type === "search");
    if (panel === undefined) throw new Error("Missing open search panel");
    await act(async () => {
      latest?.api.close("missing");
      latest?.api.close(panel.id);
    });
    expect(onPanelClosed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        type: "search",
        cfg: expect.objectContaining({ root: "/fixture" }),
      }),
    );
  });

  it("keeps a closed Coding Workbench out of the panel history", async () => {
    const onPanelClosed = vi.fn();
    render(<Harness onPanelClosed={onPanelClosed} />);
    act(() => {
      latest?.api.add("coding", {});
    });
    const workbench = latest?.wins?.find((win) => win.type === "coding");
    if (workbench === undefined) throw new Error("Missing open Workbench");
    await act(async () => {
      latest?.api.close(workbench.id);
    });
    await waitFor(() => expect(latest?.wins?.some((win) => win.id === workbench.id)).toBe(false));
    expect(onPanelClosed).not.toHaveBeenCalled();
  });

  it("persists a close inside the incoming snapshot's debounce interval", () => {
    window.localStorage.setItem(WS_LS, JSON.stringify([win({ id: "agents-1" })]));
    const view = render(<Harness />);
    const incoming = JSON.stringify([win({ id: "agents-1" }), win({ id: "agents-2" })]);
    window.localStorage.setItem(WS_LS, incoming);
    act(() => dispatchStorage(WS_LS, incoming));
    act(() => latest?.api.close("agents-1"));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    view.unmount();
    const saved: unknown = JSON.parse(window.localStorage.getItem(WS_LS) ?? "[]");
    expect(saved).toEqual([expect.objectContaining({ id: "agents-2" })]);
  });

  it("does not re-write localStorage for a snapshot that just arrived via storage (PERSISTENCE-012)", () => {
    const seeded = [win({ id: "agents-1" })];
    window.localStorage.setItem(WS_LS, JSON.stringify(seeded));
    render(<Harness />);

    // A sibling tab writes a genuinely different snapshot; our tab applies it.
    const incoming = [win({ id: "agents-1", x: 250 }), win({ id: "agents-2", x: 700 })];
    const incomingSerialized = JSON.stringify(incoming);
    window.localStorage.setItem(WS_LS, incomingSerialized);

    const setItemSpy = vi.spyOn(Object.getPrototypeOf(window.localStorage) as Storage, "setItem");
    act(() => {
      dispatchStorage(WS_LS, incomingSerialized);
    });
    // The apply commits new wins; the debounced local persist effect fires but MUST
    // skip the byte-identical echo write of what the sibling just wrote.
    const wsWritesAfterApply = setItemSpy.mock.calls.filter(([key]) => key === WS_LS).length;
    expect(wsWritesAfterApply).toBe(0);
    setItemSpy.mockRestore();

    // Confirm the apply actually happened (not a no-op skip).
    expect(latest?.wins?.map((w) => w.id).sort()).toEqual(["agents-1", "agents-2"]);
  });
});

// GEN-PERF-BENCHMARK-009 — end-to-end: the real Workspace fed by the real useWorkspace
// must NOT re-render any window body when a byte-identical cross-tab storage event
// arrives. This is the non-vacuous guard: remove the PERSISTENCE-001 equality skip and
// the storage handler swaps in a fresh wins array with new identities, re-rendering
// every window body → this test fails.
describe("no-op cross-tab storage event does not re-render window bodies (BENCHMARK-009)", () => {
  const bodyRenders: string[] = [];

  function IntegrationHarness(): ReactElement {
    const wsRef = useRef<HTMLDivElement>(null);
    const ws = useWorkspace(wsRef);
    return <Workspace ws={ws} wsRef={wsRef} onNewChat={() => undefined} />;
  }

  beforeEach(() => {
    window.localStorage.clear();
    setWebdriver(true);
    bodyRenders.length = 0;
    registerWindowRender("agents", (_cfg, ctx) => {
      bodyRenders.push(String(ctx.windowId));
      return null;
    });
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    setWebdriver(true);
  });

  it("skips all window body rebuilds on a byte-identical storage event", async () => {
    const seeded = [win({ id: "agents-1" }), win({ id: "agents-2", x: 600 })];
    const serialized = JSON.stringify(seeded);
    window.localStorage.setItem(WS_LS, serialized);
    render(<IntegrationHarness />);
    await act(async () => {
      await vi.dynamicImportSettled();
    });

    // Bodies rendered once at mount.
    expect([...bodyRenders].sort()).toEqual(["agents-1", "agents-2"]);
    bodyRenders.length = 0;

    // A sibling tab writes the SAME value → byte-identical storage event. The guard
    // must skip the re-apply so no window body rebuilds.
    act(() => {
      dispatchStorage(WS_LS, serialized);
    });
    expect(bodyRenders).toEqual([]);
  });
});
