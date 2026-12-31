import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useReturningRetryFocus } from "./CodingWorkbenchToolCheck";

function Retry({ action }: { readonly action: string }): ReactNode {
  return (
    <button type="button" {...useReturningRetryFocus(action)}>
      Retry {action}
    </button>
  );
}

function Frame({ offered }: { readonly offered: string | null }): ReactNode {
  const id = useWorkbenchDomId()("coding-workbench-task-intent");
  return (
    <>
      <textarea id={id} aria-label="Task" />
      <button type="button">Elsewhere</button>
      {offered === null ? null : <Retry action={offered} />}
    </>
  );
}

// Shared by every recovery that leaves while it runs: the run status, the model list and the browser
// session.
describe("useReturningRetryFocus", () => {
  async function pressAndRemove(): Promise<{
    readonly user: ReturnType<typeof userEvent.setup>;
    readonly show: (offered: string | null) => void;
  }> {
    const user = userEvent.setup();
    const view = render(<Frame offered="pairing" />);
    screen.getByRole("button", { name: "Retry pairing" }).focus();
    await user.keyboard("{Enter}");
    view.rerender(<Frame offered={null} />);
    expect(screen.getByLabelText("Task")).toHaveFocus();
    return { user, show: (offered) => view.rerender(<Frame offered={offered} />) };
  }

  it("gives the focus back to the same recovery when it returns", async () => {
    const { show } = await pressAndRemove();
    show("pairing");
    expect(screen.getByRole("button", { name: "Retry pairing" })).toHaveFocus();
  });

  it("leaves the focus to a person who has moved on, also back to the task", async () => {
    const { user, show } = await pressAndRemove();
    await user.click(screen.getByRole("button", { name: "Elsewhere" }));
    await user.click(screen.getByLabelText("Task"));
    show("pairing");
    expect(screen.getByLabelText("Task")).toHaveFocus();
  });

  it("does not hand the focus to another recovery", async () => {
    const { show } = await pressAndRemove();
    show("source");
    expect(screen.getByLabelText("Task")).toHaveFocus();
  });
});
