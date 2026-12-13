/**
 * Parked Chats (#4681) stay part of the persisted layout: they take a place of its window cap, so
 * no open can push one off the end of a save, and they keep their relationships, so closing or
 * cutting the other end of one still unbinds the Chat exactly once (review of #4681).
 */
import { useRef, type ReactElement } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspace, type UseWorkspaceOptions } from "./useWorkspace";
import { MAX_WORKSPACE_WINDOWS } from "./workspace-persistence";
import type { AppWindow, Connection } from "../windows/types";

const WORKSPACE_STORAGE_KEY = "keiko.workspace.v4";
const CONNECTION_STORAGE_KEY = "keiko.conns.v1";

function win(
  id: string,
  type: AppWindow["type"],
  z: number,
  cfg: AppWindow["cfg"] = {},
): AppWindow {
  return { id, type, x: 40, y: 40, w: 400, h: 300, z, cfg, max: false, zoom: 1 };
}

function chat(id: string, z: number): AppWindow {
  return win(id, "chat", z, { title: `Chat ${id}`, chatId: `conversation-${id}` });
}

function files(id: string, z: number): AppWindow {
  return win(id, "files", z, { resolvedRoot: "/repo" });
}

const BOUND: Pick<Connection, "boundRoot" | "boundScopeKind"> = {
  boundRoot: "/repo",
  boundScopeKind: "workspace-root",
};

function Harness({
  limit,
  onScopeUnbind,
  onWindowLimitReached,
}: {
  readonly limit: number;
  readonly onScopeUnbind?: UseWorkspaceOptions["onScopeUnbind"];
  readonly onWindowLimitReached?: (limit: number) => void;
}): ReactElement {
  const wsRef = useRef<HTMLDivElement>(null);
  const ws = useWorkspace(wsRef, {
    parallelSessionLimit: limit,
    ...(onScopeUnbind === undefined ? {} : { onScopeUnbind }),
    ...(onWindowLimitReached === undefined ? {} : { onWindowLimitReached }),
  });
  return (
    <main ref={wsRef} data-testid="workspace" className="workspace">
      <button type="button" onClick={() => ws.api.add("files", { resolvedRoot: "/other" })}>
        add files
      </button>
      <button type="button" onClick={() => ws.api.close("files-1")}>
        close files
      </button>
      <button type="button" onClick={() => ws.api.replaceSelection(["files-1"])}>
        select files
      </button>
      <button type="button" onClick={() => ws.api.copySelectedWindows()}>
        copy
      </button>
      <button type="button" onClick={() => ws.api.cutSelectedWindows()}>
        cut
      </button>
      <button type="button" onClick={() => ws.api.pasteCopiedWindows()}>
        paste
      </button>
      <button type="button" onClick={() => ws.api.toggleTool("governedGit")}>
        toggle tool
      </button>
      <button type="button" onClick={() => ws.api.setToolOpen("governedGit", true)}>
        open tool
      </button>
      <button
        type="button"
        onClick={() => ws.api.openEditorFile({ root: "/repo", path: "src/a.ts" })}
      >
        open editor
      </button>
      <output data-testid="wins">{JSON.stringify(ws.wins ?? [])}</output>
    </main>
  );
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

function mockWorkspaceRect(): void {
  vi.spyOn(screen.getByTestId("workspace"), "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 1000,
    bottom: 800,
    width: 1000,
    height: 800,
    toJSON: () => ({}),
  });
}

function openWins(): AppWindow[] {
  return JSON.parse(screen.getByTestId("wins").textContent ?? "[]") as AppWindow[];
}

function storedWindows(): AppWindow[] {
  return JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "[]") as AppWindow[];
}

function storedConnections(): Connection[] {
  return JSON.parse(window.localStorage.getItem(CONNECTION_STORAGE_KEY) ?? "[]") as Connection[];
}

function seed(wins: readonly AppWindow[], conns: readonly Connection[] = []): void {
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(wins));
  window.localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify(conns));
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.localStorage.clear();
  setWebdriver(true); // local-only: no server layout sync in these tests
});

afterEach(() => {
  setWebdriver(false);
  vi.restoreAllMocks();
});

describe("parked Chats take a place of the layout's window cap", () => {
  // A full layout: two Chats (one parks under limit 1) and Files windows up to the cap.
  function seedFullLayout(): void {
    const fillers = Array.from({ length: MAX_WORKSPACE_WINDOWS - 2 }, (_unused, index) =>
      files(`files-${String(index + 1)}`, index + 3),
    );
    seed([chat("chat-1", 1), chat("chat-2", 2), ...fillers]);
  }

  it("refuses a new window while open plus parked windows fill the cap, and the save keeps the parked Chat", async () => {
    seedFullLayout();
    const onWindowLimitReached = vi.fn();
    render(<Harness limit={1} onWindowLimitReached={onWindowLimitReached} />);
    await waitFor(() => expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1));
    mockWorkspaceRect();

    fireEvent.click(screen.getByRole("button", { name: "add files" }));
    await settle();

    expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1);
    // The notice names the windows the canvas can hold, the cap less the parked Chat's place.
    expect(onWindowLimitReached).toHaveBeenCalledExactlyOnceWith(MAX_WORKSPACE_WINDOWS - 1);
    await waitFor(() =>
      expect(
        storedWindows()
          .filter((stored) => stored.parked === true)
          .map((w) => w.id),
      ).toEqual(["chat-1"]),
    );
    expect(storedWindows()).toHaveLength(MAX_WORKSPACE_WINDOWS);
  });

  it("refuses a paste while open plus parked windows fill the cap", async () => {
    seedFullLayout();
    const onWindowLimitReached = vi.fn();
    render(<Harness limit={1} onWindowLimitReached={onWindowLimitReached} />);
    await waitFor(() => expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1));
    mockWorkspaceRect();

    fireEvent.click(screen.getByRole("button", { name: "select files" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "copy" }));
    fireEvent.click(screen.getByRole("button", { name: "paste" }));
    await settle();

    expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1);
    expect(onWindowLimitReached).toHaveBeenCalledWith(MAX_WORKSPACE_WINDOWS - 1);
    await waitFor(() =>
      expect(storedWindows().some((stored) => stored.id === "chat-1" && stored.parked)).toBe(true),
    );
  });
});

// Every way a window opens is admitted against the same capacity (workspaceWindowCapacity): the
// cap less the parked Chats. Each entry is pinned at the boundary on its own.
describe("every way a window opens counts the parked Chats", () => {
  function seedFullLayout(): void {
    const fillers = Array.from({ length: MAX_WORKSPACE_WINDOWS - 2 }, (_unused, index) =>
      files(`files-${String(index + 1)}`, index + 3),
    );
    seed([chat("chat-1", 1), chat("chat-2", 2), ...fillers]);
  }

  it.each(["toggle tool", "open tool", "open editor"])(
    "refuses %s at the boundary and keeps the parked Chat",
    async (action) => {
      seedFullLayout();
      const onWindowLimitReached = vi.fn();
      render(<Harness limit={1} onWindowLimitReached={onWindowLimitReached} />);
      await waitFor(() => expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1));
      mockWorkspaceRect();

      fireEvent.click(screen.getByRole("button", { name: action }));
      await settle();

      expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1);
      expect(onWindowLimitReached).toHaveBeenCalledWith(MAX_WORKSPACE_WINDOWS - 1);
      await waitFor(() =>
        expect(storedWindows().some((stored) => stored.id === "chat-1" && stored.parked)).toBe(
          true,
        ),
      );
      expect(storedWindows()).toHaveLength(MAX_WORKSPACE_WINDOWS);
    },
  );

  it("restores a cut window only into the room the parked Chats leave", async () => {
    seedFullLayout();
    const onWindowLimitReached = vi.fn();
    render(<Harness limit={1} onWindowLimitReached={onWindowLimitReached} />);
    await waitFor(() => expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1));
    mockWorkspaceRect();

    fireEvent.click(screen.getByRole("button", { name: "select files" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "cut" }));
    await settle();
    expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 2);
    // Another window takes the freed place, so the cut window no longer fits.
    fireEvent.click(screen.getByRole("button", { name: "add files" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "paste" }));
    await settle();

    expect(openWins()).toHaveLength(MAX_WORKSPACE_WINDOWS - 1);
    expect(openWins().some((open) => open.id === "files-1")).toBe(false);
    expect(onWindowLimitReached).toHaveBeenCalledWith(MAX_WORKSPACE_WINDOWS - 1);
    await waitFor(() =>
      expect(storedWindows().some((stored) => stored.id === "chat-1" && stored.parked)).toBe(true),
    );
  });
});

describe("closing the other end of a parked Chat's relationship", () => {
  function seedParkedRelationship(): void {
    seed(
      [chat("chat-1", 1), chat("chat-2", 2), files("files-1", 3)],
      [{ id: "conn-1", a: "files-1", b: "chat-1", ...BOUND }],
    );
  }

  it.each([
    { label: "close", actions: ["close files"] },
    { label: "cut", actions: ["select files", "cut"] },
  ])(
    "unbinds the parked Chat exactly once on $label and drops the edge only after the unbind",
    async ({ actions }) => {
      seedParkedRelationship();
      const onScopeUnbind = vi.fn(() => true);
      render(<Harness limit={1} onScopeUnbind={onScopeUnbind} />);
      await waitFor(() =>
        expect(storedWindows().find((stored) => stored.id === "chat-1")?.parked).toBe(true),
      );
      mockWorkspaceRect();

      for (const action of actions) {
        fireEvent.click(screen.getByRole("button", { name: action }));
        await settle();
      }

      await waitFor(() => expect(openWins().some((open) => open.id === "files-1")).toBe(false));
      expect(onScopeUnbind).toHaveBeenCalledTimes(1);
      expect(onScopeUnbind).toHaveBeenCalledWith(
        "chat-1",
        expect.objectContaining({ root: "/repo" }),
        expect.anything(),
        "conn-1",
      );
      await waitFor(() => expect(storedConnections()).toEqual([]));
    },
  );

  it("keeps Files open and the parked edge when the unbind is refused", async () => {
    seedParkedRelationship();
    const onScopeUnbind = vi.fn(() => false);
    render(<Harness limit={1} onScopeUnbind={onScopeUnbind} />);
    await waitFor(() =>
      expect(storedWindows().find((stored) => stored.id === "chat-1")?.parked).toBe(true),
    );
    mockWorkspaceRect();

    fireEvent.click(screen.getByRole("button", { name: "close files" }));
    await waitFor(() => expect(onScopeUnbind).toHaveBeenCalledTimes(1));
    await settle();

    expect(openWins().some((open) => open.id === "files-1")).toBe(true);
    expect(storedConnections().map((conn) => conn.id)).toEqual(["conn-1"]);
  });
});
