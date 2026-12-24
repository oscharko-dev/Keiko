import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GitBranchListEntry } from "@/lib/api";
import { NewBranchDialog } from "./NewBranchDialog";

const BRANCHES = [
  { name: "main", current: true, headRefHash: "a".repeat(40) },
] as unknown as readonly GitBranchListEntry[];

function dialog(
  props: Partial<Parameters<typeof NewBranchDialog>[0]>,
  onCreate = vi.fn(),
): ReturnType<typeof NewBranchDialog> {
  return (
    <NewBranchDialog
      branches={BRANCHES}
      currentBranch="main"
      busy={false}
      outcome={null}
      error={null}
      onCreate={onCreate}
      onClose={vi.fn()}
      {...props}
    />
  );
}

describe("NewBranchDialog (#4659)", () => {
  it("wraps its actions rather than cutting them off", () => {
    render(dialog({}));
    const create = screen.getByRole("button", { name: "Create branch" });
    expect(create.parentElement).toHaveStyle({ flexWrap: "wrap" });
  });

  it("starts at the current branch once a detached HEAD attached again", () => {
    const onCreate = vi.fn();
    const detached = "c".repeat(40);
    const { rerender } = render(dialog({ detachedCommit: detached }, onCreate));
    rerender(dialog({ detachedCommit: undefined }, onCreate));
    fireEvent.change(screen.getByLabelText("Branch name"), { target: { value: "topic" } });
    const create = screen.getByRole("button", { name: "Create branch" });
    expect(create).toBeEnabled();
    fireEvent.click(create);
    expect(onCreate).toHaveBeenCalledWith({ branchName: "topic", baseBranchName: "main" });
  });

  it("keeps Create off and says why while a Git operation is unfinished", () => {
    render(dialog({ blockedReason: "A rebase is in progress." }));
    fireEvent.change(screen.getByLabelText("Branch name"), { target: { value: "topic" } });
    expect(screen.getByRole("button", { name: "Create branch" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("A rebase is in progress.");
  });
});
