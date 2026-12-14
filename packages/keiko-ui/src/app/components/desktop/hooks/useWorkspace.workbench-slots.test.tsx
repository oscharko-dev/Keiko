/**
 * A further Coding Workbench opened past the parallel-session limit is refused: `add` returns no
 * id, and the layout owner stays on a window that exists.
 */
import { useRef, useState } from "react";
import type { ReactElement } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useWorkspace } from "./useWorkspace";
import { codingTaskHandoffCfg, NEW_WORKBENCH_CFG_KEY } from "./codingWorkbenchSlots";

function Harness(): ReactElement {
  const wsRef = useRef<HTMLDivElement>(null);
  const ws = useWorkspace(wsRef, { parallelSessionLimit: 2 });
  const [returned, setReturned] = useState<readonly (string | null)[]>([]);
  return (
    <main ref={wsRef} className="workspace">
      <output data-testid="wins">{ws.wins?.map((win) => win.id).join(",") ?? "loading"}</output>
      <output data-testid="returned">{returned.map((id) => id ?? "null").join(",")}</output>
      <output data-testid="focused">{ws.selection.focusedWindowId ?? "none"}</output>
      <output data-testid="seeds">
        {ws.wins
          ?.filter((win) => win.type === "coding")
          .map((win) => `${win.id}=${String(win.cfg["taskSeed"] ?? "")}`)
          .join(",") ?? "loading"}
      </output>
      <button
        type="button"
        onClick={() => {
          ws.api.add("coding", { draftIntent: "the running task" });
        }}
      >
        open the workbench
      </button>
      <button
        type="button"
        onClick={() => {
          const id = ws.api.add("coding", codingTaskHandoffCfg("Fix the flaky test", "seed:1"));
          setReturned((previous) => [...previous, id]);
        }}
      >
        hand a chat answer to a coding task
      </button>
      <button
        type="button"
        onClick={() => {
          const id = ws.api.add("coding", { [NEW_WORKBENCH_CFG_KEY]: true });
          setReturned((previous) => [...previous, id]);
        }}
      >
        open another workbench
      </button>
    </main>
  );
}

function setWebdriver(value: boolean): void {
  Object.defineProperty(navigator, "webdriver", { configurable: true, value });
}

describe("further Coding Workbenches at the parallel-session limit", () => {
  beforeEach(() => {
    window.localStorage.clear();
    setWebdriver(true); // local-only: no server layout sync in this test
  });
  afterEach(() => {
    cleanup();
    setWebdriver(false);
  });

  it("returns no id for a refused Workbench and keeps the selection on an existing window", async () => {
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId("wins").textContent).not.toBe("loading"));
    const open = screen.getByRole("button", { name: "open another workbench" });
    for (let index = 0; index < 3; index += 1) {
      act(() => {
        open.click();
      });
    }
    await waitFor(() =>
      expect(screen.getByTestId("returned").textContent).toBe("coding,coding-slot-1,null"),
    );
    expect(screen.getByTestId("wins").textContent).toBe("coding,coding-slot-1");
    expect(screen.getByTestId("focused").textContent).toBe("coding-slot-1");
  });

  it("hands a chat answer to a further Workbench, never into the open one's composer", async () => {
    render(<Harness />);
    await waitFor(() => expect(screen.getByTestId("wins").textContent).not.toBe("loading"));
    act(() => {
      screen.getByRole("button", { name: "open the workbench" }).click();
    });
    const handOff = screen.getByRole("button", { name: "hand a chat answer to a coding task" });
    act(() => {
      handOff.click();
    });
    await waitFor(() =>
      expect(screen.getByTestId("seeds").textContent).toBe(
        "coding=,coding-slot-1=Fix the flaky test",
      ),
    );
    expect(screen.getByTestId("focused").textContent).toBe("coding-slot-1");
    // At the limit the handoff is refused (the limit notice names the Workbenches to close) and the
    // open Workbenches' drafts stay untouched.
    act(() => {
      handOff.click();
    });
    await waitFor(() =>
      expect(screen.getByTestId("returned").textContent).toBe("coding-slot-1,null"),
    );
    expect(screen.getByTestId("seeds").textContent).toBe(
      "coding=,coding-slot-1=Fix the flaky test",
    );
  });
});
