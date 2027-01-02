// @vitest-environment jsdom
import { StrictMode, useLayoutEffect, type ReactNode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./ConfirmDialog";

describe("ConfirmDialog actions", () => {
  it.each(["primary", "danger"] as const)(
    "aligns Cancel and %s actions with visible frames",
    (tone) => {
      render(
        <ConfirmDialog
          title="Push this branch?"
          body="Others can see this work on the server."
          cancelLabel="Cancel"
          confirmLabel="Confirm"
          tone={tone}
          onCancel={(): void => undefined}
          onConfirm={(): void => undefined}
        />,
      );

      const cancel = screen.getByRole("button", { name: "Cancel" });
      const confirmButton = screen.getByRole("button", { name: "Confirm" });
      expect(cancel).toHaveAttribute("data-variant", "default");
      expect(confirmButton).toHaveAttribute("data-variant", tone);
      expect(cancel).toHaveAttribute("data-size", "md");
      expect(confirmButton).toHaveAttribute("data-size", "md");
    },
  );
});

describe("ConfirmDialog in a small window", () => {
  // jsdom lays nothing out: these are the three declarations that keep the actions reachable at
  // 320 x 256 (400 % zoom).
  it("scrolls its panel and wraps its actions rather than cutting them off", () => {
    render(
      <ConfirmDialog
        title="Create a Git repository?"
        body="A new repository is created in this folder."
        cancelLabel="Cancel"
        confirmLabel="Create Git repository"
        onCancel={(): void => undefined}
        onConfirm={(): void => undefined}
      />,
    );
    const actions = screen.getByRole("button", { name: "Cancel" }).parentElement;
    expect(actions).toHaveStyle({ flexWrap: "wrap" });
    const panel = actions?.parentElement;
    expect(panel?.style.maxHeight).toContain("100vh");
    expect(panel?.style.maxHeight).toContain("32px");
    expect(panel?.style.overflowY).toBe("auto");
  });
});

// A sibling observes this commit before a passive effect or a queued animation frame can run.
function Question({ revision }: { readonly revision: string | undefined }): ReactNode {
  useLayoutEffect(() => {
    const target =
      revision === undefined ? screen.getByRole("alertdialog") : screen.getByText("Cancel");
    expect(target).toHaveFocus();
  }, [revision]);
  return null;
}

function review(revision?: string): ReactNode {
  return (
    <StrictMode>
      <ConfirmDialog
        title="Push this branch?"
        body="Others can see this work on the server."
        cancelLabel="Cancel"
        confirmLabel="Confirm"
        {...(revision === undefined ? {} : { cancelFocusKey: revision })}
        onCancel={(): void => undefined}
        onConfirm={(): void => undefined}
      />
      <Question revision={revision} />
    </StrictMode>
  );
}

it("focuses the safe action before paint on each new question and restores the trigger", async () => {
  const closed = (
    <StrictMode>
      <button>Open</button>
    </StrictMode>
  );
  const view = render(closed);
  const trigger = screen.getByText("Open");
  trigger.focus();
  const question = (key: string): ReactNode => (
    <StrictMode>
      <button>Open</button>
      {review(key)}
    </StrictMode>
  );
  vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  try {
    view.rerender(question("first"));
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(screen.getByText("Cancel")).toHaveFocus();
  } finally {
    vi.useRealTimers();
  }
  const confirm = screen.getByText("Confirm");
  confirm.focus();
  view.rerender(question("first"));
  expect(confirm).toHaveFocus();
  view.rerender(question("second"));
  expect(screen.getByText("Cancel")).toHaveFocus();
  view.rerender(closed);
  await waitFor(() => expect(trigger).toHaveFocus());
});

it("focuses the dialog before paint for callers without a question key", () => {
  render(review());
  expect(screen.getByRole("alertdialog")).toHaveFocus();
});

// A low window scrolls the panel: focusing Cancel would jump past what the question is about.
it("opens at the question, not at its buttons, when the panel has to scroll", () => {
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(600);
  const visible = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(200);
  try {
    render(
      <ConfirmDialog
        title="Push this branch?"
        body="Others can see this work on the server."
        cancelLabel="Cancel"
        confirmLabel="Confirm"
        cancelFocusKey="first"
        onCancel={(): void => undefined}
        onConfirm={(): void => undefined}
      />,
    );
    const panel = screen.getByRole("alertdialog");
    expect(panel).toHaveAttribute("tabindex", "-1");
    expect(panel).toHaveFocus();
    expect(panel).toHaveStyle({ overflowY: "auto" });
    expect(panel.scrollTop).toBe(0);
    expect(screen.getByText("Cancel")).not.toHaveFocus();
  } finally {
    height.mockRestore();
    visible.mockRestore();
  }
});
