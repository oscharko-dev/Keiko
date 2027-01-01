/**
 * FU-1218-29.1 (#4887): a window the interface does not offer (#4846) is not shown after a restore,
 * but no save may erase it: it stays in the stored layout, in place, with its configuration and its
 * links, until the window type is offered again.
 */
import { useRef, type ReactElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppWindow, Connection } from "../windows/types";
import { useWorkspace } from "./useWorkspace";
import type { UseWorkspaceResult } from "./useWorkspace.types";

vi.mock("../WorkspaceShader", () => ({ WorkspaceShader: (): null => null }));

const reports = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: reports }));

const WS_LS = "keiko.workspace.v4";
const CONN_LS = "keiko.conns.v1";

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

const SHOWN = win({ id: "agents-1" });
const HIDDEN = win({ id: "quality-1", type: "quality", x: 700, y: 90, z: 2, cfg: {} });
const LINK: Connection = { id: "conn-1", a: "agents-1", b: "quality-1" };

let latest: UseWorkspaceResult | null = null;

function Harness({ scope }: { readonly scope?: string }): ReactElement {
  const wsRef = useRef<HTMLDivElement>(null);
  latest = useWorkspace(wsRef, scope === undefined ? {} : { storageScope: scope });
  return <main ref={wsRef} className="workspace" />;
}

function workspace(): UseWorkspaceResult {
  if (latest === null) throw new Error("workspace not rendered");
  return latest;
}

function shownIds(): readonly string[] {
  return (workspace().wins ?? []).map((w) => w.id);
}

function stored<T>(key: string): readonly T[] {
  return JSON.parse(window.localStorage.getItem(key) ?? "[]") as T[];
}

function seed(wins: readonly AppWindow[], conns: readonly Connection[] = []): void {
  window.localStorage.setItem(WS_LS, JSON.stringify(wins));
  window.localStorage.setItem(CONN_LS, JSON.stringify(conns));
}

function fromSiblingTab(wins: readonly AppWindow[]): void {
  window.localStorage.setItem(WS_LS, JSON.stringify(wins));
  const event = new Event("storage");
  Object.defineProperties(event, {
    key: { value: WS_LS },
    storageArea: { value: window.localStorage },
  });
  act(() => {
    window.dispatchEvent(event);
  });
}

// A workspace server holding one layout; returns the windows of every save it receives.
function serve(held: {
  readonly revision: number;
  readonly windows: readonly AppWindow[];
}): string[][] {
  const puts: string[][] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((_url: string, init?: RequestInit) => {
      if (init?.method !== "PUT") {
        return Promise.resolve(Response.json({ workspace: { ...held, connections: [] } }));
      }
      const body = JSON.parse(String(init.body)) as { readonly windows: readonly AppWindow[] };
      puts.push(body.windows.map((w) => w.id));
      return Promise.resolve(Response.json({ workspace: { revision: held.revision + 1 } }));
    }),
  );
  return puts;
}

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1_000);
  });
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

async function closeWindow(id: string): Promise<void> {
  act(() => {
    workspace().api.close(id);
  });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  window.localStorage.clear();
  setWebdriver(true);
  latest = null;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setWebdriver(true);
});

describe("a restored layout with a window the interface does not offer", () => {
  it("does not show it and keeps it, in place, through local saves", async () => {
    seed([SHOWN, HIDDEN, win({ id: "agents-2", x: 500 })], [LINK]);
    render(<Harness />);
    expect(shownIds()).toEqual(["agents-1", "agents-2"]);
    expect(reports).toHaveBeenCalledWith(expect.any(String), {
      composerActivity: "workspace-hidden-windows-kept",
    });

    await closeWindow("agents-2");

    expect(stored<AppWindow>(WS_LS)).toContainEqual(expect.objectContaining(HIDDEN));
    expect(stored<Connection>(CONN_LS)).toContainEqual(expect.objectContaining(LINK));
  });

  it("drops the link to it once its other window is closed", async () => {
    seed([SHOWN, HIDDEN], [LINK]);
    render(<Harness />);

    await closeWindow("agents-1");

    expect(stored<AppWindow>(WS_LS).map((w) => w.id)).toEqual(["quality-1"]);
    expect(stored<Connection>(CONN_LS)).toEqual([]);
  });

  it("keeps it when another tab wrote it", async () => {
    seed([SHOWN]);
    render(<Harness />);
    await settle();

    fromSiblingTab([SHOWN, HIDDEN, win({ id: "agents-2", x: 500 })]);
    expect(shownIds()).toEqual(["agents-1", "agents-2"]);
    await settle();
    await closeWindow("agents-2");

    expect(stored<AppWindow>(WS_LS).map((w) => w.id)).toEqual(["agents-1", "quality-1"]);
  });

  it("stores it again when another tab wrote a layout without it", async () => {
    seed([SHOWN, HIDDEN], [LINK]);
    render(<Harness />);
    await settle();

    fromSiblingTab([SHOWN, win({ id: "agents-2", x: 500 })]);
    await settle();

    expect(stored<AppWindow>(WS_LS).map((w) => w.id)).toEqual([
      "agents-1",
      "agents-2",
      "quality-1",
    ]);
    expect(stored<Connection>(CONN_LS)).toContainEqual(expect.objectContaining(LINK));
  });

  it("does not apply again what differs only in where the stored list holds it", async () => {
    seed([SHOWN]);
    render(<Harness />);
    fromSiblingTab([HIDDEN, SHOWN]);
    await settle();
    const before = workspace().wins;

    fromSiblingTab([SHOWN, HIDDEN]);

    expect(workspace().wins).toBe(before);
  });

  it("keeps it through server saves", async () => {
    setWebdriver(false);
    const bodies: { readonly windows: readonly AppWindow[] }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        if (init?.method === "PUT") {
          bodies.push(JSON.parse(String(init.body)) as (typeof bodies)[number]);
          return Promise.resolve(Response.json({ workspace: { revision: 2 } }));
        }
        return Promise.resolve(
          Response.json({
            workspace: {
              revision: 1,
              windows: [SHOWN, HIDDEN, win({ id: "agents-2", x: 500 })],
              connections: [LINK],
            },
          }),
        );
      }),
    );
    render(<Harness />);
    await settle();
    expect(shownIds()).toEqual(["agents-1", "agents-2"]);

    await closeWindow("agents-2");

    expect(bodies.at(-1)?.windows.map((w) => w.id)).toEqual(["agents-1", "quality-1"]);
    expect(stored<AppWindow>(WS_LS).map((w) => w.id)).toEqual(["agents-1", "quality-1"]);
  });

  it("does not give way to a server that answers with an empty layout", async () => {
    setWebdriver(false);
    seed([HIDDEN]);
    serve({ revision: 3, windows: [] });
    render(<Harness />);

    await settle();

    expect(stored<AppWindow>(WS_LS).map((w) => w.id)).toEqual(["quality-1"]);
  });

  it("does not push a browser that holds only such a window over the server layout", async () => {
    setWebdriver(false);
    seed([HIDDEN]);
    const puts = serve({ revision: 5, windows: [win({ id: "agents-9" })] });
    render(<Harness />);

    await settle();

    await settle();
    expect(puts).toEqual([]);
    expect(shownIds()).toEqual(["agents-9"]);
    expect(stored<AppWindow>(WS_LS).map((w) => w.id)).toEqual(["agents-9", "quality-1"]);
  });

  it("leaves no room to a new window where it would push a kept one out of the cap", async () => {
    const many = Array.from({ length: 127 }, (_, index) => win({ id: `agents-${String(index)}` }));
    seed([...many, HIDDEN]);
    render(<Harness />);

    act(() => {
      workspace().api.add("files");
    });
    await settle();

    expect(stored<AppWindow>(WS_LS)).toContainEqual(expect.objectContaining(HIDDEN));
    expect(stored<AppWindow>(WS_LS)).toHaveLength(128);
  });

  it("still adds a window while the kept one leaves room", async () => {
    const many = Array.from({ length: 126 }, (_, index) => win({ id: `agents-${String(index)}` }));
    seed([...many, HIDDEN]);
    render(<Harness />);

    act(() => {
      workspace().api.add("files");
    });
    await settle();

    expect(stored<AppWindow>(WS_LS)).toHaveLength(128);
  });

  it("does not carry it into another storage scope", async () => {
    const scoped = (key: string, scope: string): string => `${key}:${scope}`;
    window.localStorage.setItem(scoped(WS_LS, "one"), JSON.stringify([SHOWN, HIDDEN]));
    window.localStorage.setItem(scoped(WS_LS, "two"), JSON.stringify([SHOWN]));
    const { rerender } = render(<Harness scope="one" />);
    await settle();

    rerender(<Harness scope="two" />);
    await closeWindow("agents-1");

    expect(window.localStorage.getItem(scoped(WS_LS, "two"))).not.toContain("quality-1");
  });
});

describe("opening a window the interface does not offer", () => {
  it.each(["memoria", "quality"] as const)("returns no id for %s and keeps the focus", (type) => {
    seed([SHOWN]);
    render(<Harness />);
    act(() => {
      workspace().api.focus(SHOWN.id);
    });
    let added: string | null = "unset";

    act(() => {
      added = workspace().api.add(type);
      workspace().api.toggleTool(type);
      workspace().api.setToolOpen(type, true);
    });

    expect(added).toBeNull();
    expect(shownIds()).toEqual([SHOWN.id]);
    expect(workspace().selection.focusedWindowId).toBe(SHOWN.id);
  });
});
