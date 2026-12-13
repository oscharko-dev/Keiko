/**
 * A restored layout opens its windows like any other open: Chats only up to the parallel-session
 * limit. The excess is not dropped and never left to the clipboard: it is parked in the persisted
 * layout with the type-limit notice and reopens on its own once the limit leaves room again.
 */
import { useRef, type ReactElement } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspace } from "./useWorkspace";
import type { AppWindow, Connection } from "../windows/types";

const WORKSPACE_STORAGE_KEY = "keiko.workspace.v4";
const CONNECTION_STORAGE_KEY = "keiko.conns.v1";

function chatWindow(id: string, x: number, z: number): AppWindow {
  return {
    id,
    type: "chat",
    x,
    y: 40,
    w: 500,
    h: 360,
    z,
    cfg: { title: `Chat ${id}` },
    max: false,
    zoom: 1,
  };
}

function Harness({
  limit,
  onTypeLimit,
}: {
  readonly limit: number;
  readonly onTypeLimit: (type: string, limit: number) => void;
}): ReactElement {
  const wsRef = useRef<HTMLDivElement>(null);
  const ws = useWorkspace(wsRef, {
    parallelSessionLimit: limit,
    onWindowTypeLimitReached: onTypeLimit,
  });
  const topChat = (): string | undefined =>
    (ws.wins ?? []).filter((win) => win.type === "chat").sort((a, b) => b.z - a.z)[0]?.id;
  return (
    <main ref={wsRef} data-testid="workspace" className="workspace">
      <button type="button" onClick={() => ws.api.pasteCopiedWindows()}>
        paste
      </button>
      <button
        type="button"
        onClick={() => {
          const id = topChat();
          if (id !== undefined) ws.api.replaceSelection([id]);
          ws.api.copySelectedWindows();
        }}
      >
        copy top chat
      </button>
      <button
        type="button"
        onClick={() => {
          const id = topChat();
          if (id !== undefined) ws.api.close(id);
        }}
      >
        close top chat
      </button>
      <output data-testid="wins">{JSON.stringify(ws.wins ?? [])}</output>
      <output data-testid="conns">{JSON.stringify(ws.conns)}</output>
    </main>
  );
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

function openWins(): AppWindow[] {
  return JSON.parse(screen.getByTestId("wins").textContent ?? "[]") as AppWindow[];
}

function chatIds(): string[] {
  return openWins()
    .filter((win) => win.type === "chat")
    .map((win) => win.id)
    .sort();
}

function storedWindows(): AppWindow[] {
  return JSON.parse(window.localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "[]") as AppWindow[];
}

function parkedIds(): string[] {
  return storedWindows()
    .filter((win) => win.parked === true)
    .map((win) => win.id)
    .sort();
}

function seed(wins: readonly AppWindow[], conns: readonly Connection[] = []): void {
  window.localStorage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(wins));
  window.localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify(conns));
}

const THREE_CHATS = [
  chatWindow("chat-1", 40, 1),
  chatWindow("chat-2", 600, 2),
  chatWindow("chat-3", 1200, 3),
];

describe("restoring a layout at the parallel-session limit", () => {
  beforeEach(() => {
    window.localStorage.clear();
    seed(THREE_CHATS);
    setWebdriver(true); // local-only: no server layout sync in this test
  });
  afterEach(() => {
    setWebdriver(false);
  });

  it("opens the most recent Chats up to the limit, parks the rest and reopens one when a Chat closes", async () => {
    const onTypeLimit = vi.fn();
    render(<Harness limit={2} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-2", "chat-3"]));
    expect(onTypeLimit).toHaveBeenCalledWith("chat", 2);
    await waitFor(() => expect(parkedIds()).toEqual(["chat-1"]));

    fireEvent.click(screen.getByRole("button", { name: "close top chat" }));
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2"]));
    await waitFor(() => expect(parkedIds()).toEqual([]));
  });

  it("parks again when the limit arrives lower than the restored layout", async () => {
    const onTypeLimit = vi.fn();
    const view = render(<Harness limit={5} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2", "chat-3"]));
    expect(onTypeLimit).not.toHaveBeenCalled();
    view.rerender(<Harness limit={2} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-2", "chat-3"]));
    expect(onTypeLimit).toHaveBeenCalledWith("chat", 2);
  });

  it("keeps one Chat when the limit drops from 5 to 1 and reopens the others when it rises", async () => {
    const onTypeLimit = vi.fn();
    const view = render(<Harness limit={5} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2", "chat-3"]));
    view.rerender(<Harness limit={1} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-3"]));
    expect(onTypeLimit).toHaveBeenCalledWith("chat", 1);
    expect(onTypeLimit).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(parkedIds()).toEqual(["chat-1", "chat-2"]));

    view.rerender(<Harness limit={5} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2", "chat-3"]));
    for (const win of openWins()) expect(win.cfg).toEqual({ title: `Chat ${win.id}` });
    await waitFor(() => expect(parkedIds()).toEqual([]));
  });

  it("never lets Copy and Paste replace a parked Chat (review of #4681)", async () => {
    seed([chatWindow("layout-chat-1", 40, 1), chatWindow("layout-chat-2", 600, 2)]);
    const onTypeLimit = vi.fn();
    render(<Harness limit={1} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["layout-chat-2"]));

    // Copy the visible Chat, close it and paste: the parked Chat comes back with its
    // configuration, and the paste is refused because the limit is reached again.
    fireEvent.click(screen.getByRole("button", { name: "copy top chat" }));
    fireEvent.click(screen.getByRole("button", { name: "close top chat" }));
    await waitFor(() => expect(chatIds()).toEqual(["layout-chat-1"]));
    fireEvent.click(screen.getByRole("button", { name: "paste" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(chatIds()).toEqual(["layout-chat-1"]);
    expect(openWins()[0]?.cfg).toEqual({ title: "Chat layout-chat-1" });
    expect(onTypeLimit).toHaveBeenLastCalledWith("chat", 1);
  });

  it("keeps parked Chats and their connections across a reload", async () => {
    seed(
      [
        { ...chatWindow("chat-1", 40, 1), parked: true },
        chatWindow("chat-2", 600, 2),
        {
          id: "files-1",
          type: "files",
          x: 40,
          y: 500,
          w: 400,
          h: 300,
          z: 4,
          cfg: {},
          max: false,
          zoom: 1,
        },
      ],
      [{ id: "conn-1", a: "files-1", b: "chat-1" }],
    );
    const first = render(<Harness limit={1} onTypeLimit={vi.fn()} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-2"]));
    expect(JSON.parse(screen.getByTestId("conns").textContent ?? "[]")).toEqual([]);
    first.unmount();

    // A reload under the same limit keeps chat-1 parked with its connection.
    render(<Harness limit={1} onTypeLimit={vi.fn()} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-2"]));
    await waitFor(() => expect(parkedIds()).toEqual(["chat-1"]));
    const storedConns = JSON.parse(
      window.localStorage.getItem(CONNECTION_STORAGE_KEY) ?? "[]",
    ) as Connection[];
    expect(storedConns.map((conn) => conn.id)).toEqual(["conn-1"]);

    // Room again: chat-1 reopens with its connection.
    fireEvent.click(screen.getByRole("button", { name: "close top chat" }));
    await waitFor(() => expect(chatIds()).toEqual(["chat-1"]));
    await waitFor(() =>
      expect(
        (JSON.parse(screen.getByTestId("conns").textContent ?? "[]") as Connection[]).map(
          (conn) => conn.id,
        ),
      ).toEqual(["conn-1"]),
    );
  });

  it("takes parked Chats from another tab's layout", async () => {
    seed([chatWindow("chat-2", 600, 2), chatWindow("chat-3", 1200, 3)]);
    const view = render(<Harness limit={2} onTypeLimit={vi.fn()} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-2", "chat-3"]));
    const synced = JSON.stringify([
      chatWindow("chat-2", 600, 2),
      chatWindow("chat-3", 1200, 3),
      { ...chatWindow("chat-1", 40, 1), parked: true },
    ]);
    window.localStorage.setItem(WORKSPACE_STORAGE_KEY, synced);
    act(() => {
      window.dispatchEvent(
        new StorageEvent("storage", { key: WORKSPACE_STORAGE_KEY, newValue: synced }),
      );
    });
    // The other tab parked chat-1; it stays parked here while the limit is reached ...
    await waitFor(() => expect(parkedIds()).toEqual(["chat-1"]));
    expect(chatIds()).toEqual(["chat-2", "chat-3"]);
    // ... and reopens once the limit leaves room.
    view.rerender(<Harness limit={3} onTypeLimit={vi.fn()} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2", "chat-3"]));
  });
});
