import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useAnsweredRetry, useReturningRetryFocus } from "./CodingWorkbenchToolCheck";

function Retry({ action }: { readonly action: string }): ReactNode {
  return (
    <button type="button" {...useReturningRetryFocus(action)}>
      Retry {action}
    </button>
  );
}

function Frame({
  offered,
  answered = false,
}: {
  readonly offered: string | null;
  readonly answered?: boolean;
}): ReactNode {
  useAnsweredRetry("pairing", answered);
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
    readonly show: (offered: string | null, answered?: boolean) => void;
  }> {
    const user = userEvent.setup();
    const view = render(<Frame offered="pairing" />);
    screen.getByRole("button", { name: "Retry pairing" }).focus();
    await user.keyboard("{Enter}");
    view.rerender(<Frame offered={null} />);
    expect(screen.getByLabelText("Task")).toHaveFocus();
    return {
      user,
      show: (offered, answered) =>
        view.rerender(<Frame offered={offered} answered={answered ?? false} />),
    };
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

  it("leaves the focus in the task when a later read fails after an answer", async () => {
    const { show } = await pressAndRemove();
    show(null, true);
    show("pairing");
    expect(screen.getByLabelText("Task")).toHaveFocus();
  });

  it("gives the focus back to a button that stayed, once it can be pressed again", async () => {
    const user = userEvent.setup();
    function Staying({ busy }: { readonly busy: boolean }): ReactNode {
      return (
        <>
          <textarea id={useWorkbenchDomId()("coding-workbench-task-intent")} aria-label="Task" />
          <button type="button" disabled={busy} {...useReturningRetryFocus("tool-check", busy)}>
            Check
          </button>
        </>
      );
    }
    const view = render(<Staying busy={false} />);
    screen.getByRole("button", { name: "Check" }).focus();
    await user.keyboard("{Enter}");
    view.rerender(<Staying busy />);
    expect(screen.getByLabelText("Task")).toHaveFocus();
    view.rerender(<Staying busy={false} />);
    expect(screen.getByRole("button", { name: "Check" })).toHaveFocus();
  });

  it("does not hand the focus to another recovery", async () => {
    const { show } = await pressAndRemove();
    show("source");
    expect(screen.getByLabelText("Task")).toHaveFocus();
  });
});
