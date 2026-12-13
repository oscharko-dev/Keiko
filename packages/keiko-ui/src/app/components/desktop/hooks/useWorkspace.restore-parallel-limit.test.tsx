/**
 * A restored layout opens its windows like any other open: Chats only up to the parallel-session
 * limit. The excess is not dropped; it waits in the cut buffer with the type-limit notice and comes
 * back with a paste once a Chat closes.
 */
import { useRef, type ReactElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspace } from "./useWorkspace";
import type { AppWindow } from "../windows/types";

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
  return (
    <main ref={wsRef} data-testid="workspace" className="workspace">
      <button type="button" onClick={() => ws.api.pasteCopiedWindows()}>
        paste
      </button>
      <button type="button" onClick={() => ws.api.close("chat-3")}>
        close top chat
      </button>
      <output data-testid="wins">{JSON.stringify(ws.wins ?? [])}</output>
    </main>
  );
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

function chatIds(): string[] {
  return (JSON.parse(screen.getByTestId("wins").textContent ?? "[]") as AppWindow[])
    .filter((win) => win.type === "chat")
    .map((win) => win.id)
    .sort();
}

describe("restoring a layout at the parallel-session limit", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem(
      WORKSPACE_STORAGE_KEY,
      JSON.stringify([
        chatWindow("chat-1", 40, 1),
        chatWindow("chat-2", 600, 2),
        chatWindow("chat-3", 1200, 3),
      ]),
    );
    window.localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify([]));
    setWebdriver(true); // local-only: no server layout sync in this test
  });
  afterEach(() => {
    setWebdriver(false);
  });

  it("opens the most recent Chats up to the limit and keeps the rest restorable", async () => {
    const onTypeLimit = vi.fn();
    render(<Harness limit={2} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-2", "chat-3"]));
    expect(onTypeLimit).toHaveBeenCalledWith("chat", 2);

    fireEvent.click(screen.getByRole("button", { name: "close top chat" }));
    await waitFor(() => expect(chatIds()).toEqual(["chat-2"]));
    fireEvent.click(screen.getByRole("button", { name: "paste" }));
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2"]));
  });

  it("clamps again when the limit arrives lower than the restored layout", async () => {
    const onTypeLimit = vi.fn();
    const view = render(<Harness limit={5} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2", "chat-3"]));
    expect(onTypeLimit).not.toHaveBeenCalled();
    view.rerender(<Harness limit={2} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-2", "chat-3"]));
    expect(onTypeLimit).toHaveBeenCalledWith("chat", 2);
  });

  it("keeps one Chat when the server limit drops to 1 after hydration and brings the others back intact", async () => {
    const onTypeLimit = vi.fn();
    const view = render(<Harness limit={5} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2", "chat-3"]));
    view.rerender(<Harness limit={1} onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-3"]));
    expect(onTypeLimit).toHaveBeenCalledWith("chat", 1);
    expect(onTypeLimit).toHaveBeenCalledTimes(1);

    // Nothing is lost: closing the open Chat frees the slot and a paste restores the
    // most recent waiting Chat verbatim (its id keeps its chat record and draft).
    fireEvent.click(screen.getByRole("button", { name: "close top chat" }));
    await waitFor(() => expect(chatIds()).toEqual([]));
    fireEvent.click(screen.getByRole("button", { name: "paste" }));
    await waitFor(() => expect(chatIds()).toHaveLength(1));
    const restored = (JSON.parse(screen.getByTestId("wins").textContent ?? "[]") as AppWindow[])[0];
    expect(restored?.cfg).toEqual({ title: `Chat ${restored?.id ?? ""}` });
    expect(["chat-1", "chat-2"]).toContain(restored?.id);
  });
});
