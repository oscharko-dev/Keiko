import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { CodingWorkbenchSlotScope, WORKBENCH_SLOT_UNAVAILABLE } from "./CodingWorkbenchSlotScope";

const workspaceState = vi.hoisted(() => ({ errorCode: null as string | null }));
vi.mock("../../hooks/useActiveWorkspaceState", () => ({
  useActiveWorkspaceState: (): object => ({
    instances: [],
    activeBinding: null,
    activeInstance: null,
    activeRoot: null,
    loading: false,
    inventoryUnavailable: false,
    switching: false,
    error: null,
    errorCode: workspaceState.errorCode,
    readFailed: workspaceState.errorCode !== null,
    refresh: (): Promise<boolean> => Promise.resolve(workspaceState.errorCode === null),
  }),
}));

describe("a further Coding Workbench's slot scope", () => {
  it("renders the Workbench while the server serves its slot", () => {
    workspaceState.errorCode = null;
    render(
      <CodingWorkbenchSlotScope slot={2}>
        <p>workbench body</p>
      </CodingWorkbenchSlotScope>,
    );
    expect(screen.getByText("workbench body")).toBeInTheDocument();
  });

  it("explains a slot above the served limit once, accessibly, instead of the Workbench", async () => {
    workspaceState.errorCode = WORKBENCH_SLOT_UNAVAILABLE;
    const { container } = render(
      <CodingWorkbenchSlotScope slot={6}>
        <p>workbench body</p>
      </CodingWorkbenchSlotScope>,
    );
    expect(screen.queryByText("workbench body")).not.toBeInTheDocument();
    const notice = screen.getByRole("status", { name: "Coding Workbench 7 is not available" });
    expect(notice).toHaveTextContent("Close this window and continue in another Workbench.");
    expect(await axe(container)).toHaveNoViolations();
  });
});
