/**
 * A cut window restored by paste opens like any other window: a Chat past the parallel-session
 * limit is refused with the type-limit notice and stays in the cut buffer until there is room.
 */
import { useRef, type ReactElement } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspace } from "./useWorkspace";
import type { AppWindow } from "../windows/types";

const WORKSPACE_STORAGE_KEY = "keiko.workspace.v4";
const CONNECTION_STORAGE_KEY = "keiko.conns.v1";

function chatWindow(id: string, x: number): AppWindow {
  return { id, type: "chat", x, y: 40, w: 500, h: 360, z: 1, cfg: {}, max: false, zoom: 1 };
}

function Harness({
  onTypeLimit,
}: {
  readonly onTypeLimit: (type: string, limit: number) => void;
}): ReactElement {
  const wsRef = useRef<HTMLDivElement>(null);
  const ws = useWorkspace(wsRef, {
    parallelSessionLimit: 2,
    onWindowTypeLimitReached: onTypeLimit,
  });
  return (
    <main ref={wsRef} data-testid="workspace" className="workspace">
      <button type="button" onClick={() => ws.api.replaceSelection(["chat-2"])}>
        select second chat
      </button>
      <button type="button" onClick={() => void ws.api.cutSelectedWindows().settled}>
        cut
      </button>
      <button type="button" onClick={() => ws.api.add("chat")}>
        open chat
      </button>
      <button type="button" onClick={() => ws.api.pasteCopiedWindows()}>
        paste
      </button>
      <button type="button" onClick={() => ws.api.close("chat-1")}>
        close first chat
      </button>
      <output data-testid="wins">{JSON.stringify(ws.wins ?? [])}</output>
    </main>
  );
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

function readWins(): AppWindow[] {
  return JSON.parse(screen.getByTestId("wins").textContent ?? "[]") as AppWindow[];
}

function chatIds(): string[] {
  return readWins()
    .filter((win) => win.type === "chat")
    .map((win) => win.id);
}

function click(name: string): void {
  fireEvent.click(screen.getByRole("button", { name }));
}

describe("restoring cut windows at the parallel-session limit", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.localStorage.setItem(
      WORKSPACE_STORAGE_KEY,
      JSON.stringify([chatWindow("chat-1", 40), chatWindow("chat-2", 600)]),
    );
    window.localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify([]));
    setWebdriver(true); // local-only: no server layout sync in this test
  });
  afterEach(() => {
    setWebdriver(false);
  });

  it("keeps a cut Chat buffered past the limit and restores it once a Chat closes", async () => {
    const onTypeLimit = vi.fn();
    render(<Harness onTypeLimit={onTypeLimit} />);
    await waitFor(() => expect(chatIds()).toEqual(["chat-1", "chat-2"]));

    click("select second chat");
    click("cut");
    await waitFor(() => expect(chatIds()).toEqual(["chat-1"]));
    click("open chat");
    await waitFor(() => expect(chatIds()).toHaveLength(2));

    click("paste");
    expect(onTypeLimit).toHaveBeenCalledWith("chat", 2);
    expect(chatIds()).toHaveLength(2);
    expect(chatIds()).not.toContain("chat-2");

    click("close first chat");
    await waitFor(() => expect(chatIds()).toHaveLength(1));
    click("paste");
    await waitFor(() => expect(chatIds()).toContain("chat-2"));
    const restored = readWins().find((win) => win.id === "chat-2");
    expect(restored).toMatchObject({ x: 600, y: 40 });
    expect(chatIds()).toHaveLength(2);
  });
});
