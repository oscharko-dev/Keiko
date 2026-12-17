import { act, render, screen, waitFor } from "@testing-library/react";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { notifyCodingAppSessionEstablished } from "@/lib/coding-app-session-client";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CodingWorkbenchSlotScope, WORKBENCH_SLOT_UNAVAILABLE } from "./CodingWorkbenchSlotScope";

function workspaceRequests(unavailableSlot?: string): string[] {
  const activeReads: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((path: string, init?: RequestInit): Promise<Response> => {
      if (path !== "/api/task-workspaces/active") {
        return Promise.resolve(Response.json({ instances: [] }));
      }
      const slot = new Headers(init?.headers).get(WORKBENCH_SLOT_HEADER) ?? "";
      activeReads.push(slot);
      return Promise.resolve(
        slot === unavailableSlot
          ? Response.json(
              { error: { code: WORKBENCH_SLOT_UNAVAILABLE, message: "Unavailable" } },
              { status: 409 },
            )
          : Response.json({ active: null }),
      );
    }),
  );
  return activeReads;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a further Coding Workbench's slot scope", () => {
  it("renders the Workbench while the server serves its slot", async () => {
    const activeReads = workspaceRequests();
    render(
      <CodingWorkbenchSlotScope slot={2}>
        <p>workbench body</p>
      </CodingWorkbenchSlotScope>,
    );
    await waitFor(() => expect(activeReads).toEqual(["2"]));
    expect(screen.getByText("workbench body")).toBeInTheDocument();
  });

  it("refreshes a switched slot once and re-reads it once on re-pairing", async () => {
    const activeReads = workspaceRequests();
    const view = render(<CodingWorkbenchSlotScope slot={2}>workbench</CodingWorkbenchSlotScope>);
    await waitFor(() => expect(activeReads).toEqual(["2"]));

    await act(async () => {
      view.rerender(<CodingWorkbenchSlotScope slot={3}>workbench</CodingWorkbenchSlotScope>);
    });
    expect(activeReads).toEqual(["2", "3"]);

    await act(async () => {
      notifyCodingAppSessionEstablished();
    });
    expect(activeReads).toEqual(["2", "3", "3"]);
  });

  it("explains a slot above the served limit once, accessibly, instead of the Workbench", async () => {
    workspaceRequests("6");
    const { container } = render(
      <CodingWorkbenchSlotScope slot={6}>
        <p>workbench body</p>
      </CodingWorkbenchSlotScope>,
    );
    const notice = await screen.findByRole("region", {
      name: "Coding Workbench 7 is not available",
    });
    expect(screen.queryByText("workbench body")).not.toBeInTheDocument();
    expect(notice).toHaveTextContent("Close this window and continue in another Workbench.");
    expect(await axe(container)).toHaveNoViolations();
  });
});
