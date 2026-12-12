/**
 * A further Coding Workbench opened past the parallel-session limit is refused: `add` returns no
 * id, and the layout owner stays on a window that exists.
 */
import { useRef, useState } from "react";
import type { ReactElement } from "react";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useWorkspace } from "./useWorkspace";
import { NEW_WORKBENCH_CFG_KEY } from "./codingWorkbenchSlots";

function Harness(): ReactElement {
  const wsRef = useRef<HTMLDivElement>(null);
  const ws = useWorkspace(wsRef, { parallelSessionLimit: 2 });
  const [returned, setReturned] = useState<readonly (string | null)[]>([]);
  return (
    <main ref={wsRef} className="workspace">
      <output data-testid="wins">{ws.wins?.map((win) => win.id).join(",") ?? "loading"}</output>
      <output data-testid="returned">{returned.map((id) => id ?? "null").join(",")}</output>
      <output data-testid="focused">{ws.selection.focusedWindowId ?? "none"}</output>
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
});
