import { deriveEditorStatusBar, EditorStatusBar } from "@oscharko-dev/keiko-editor";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { statusRunAction } from "./EditorStatusStrip";

function bar(tone: "error" | undefined, onDismiss: () => void): React.ReactElement {
  const viewModel = deriveEditorStatusBar({
    languageId: "typescript",
    cursor: null,
    saveStatus: "saved",
    dirty: false,
    completionsEnabled: false,
    diagnostics: null,
    run: { label: "Verification: failed", busy: false, tone },
  });
  const statusBarRun = { label: "Verification: failed", busy: false, tone };
  return (
    <EditorStatusBar
      viewModel={viewModel}
      runAction={statusRunAction({ statusBarRun, dismissStatus: onDismiss })}
    />
  );
}

describe("the status bar's run action", () => {
  it("closes the outcome beside it and leaves the focus in the status bar", async () => {
    const onDismiss = vi.fn();
    const { container } = render(bar("error", onDismiss));
    const outcome = screen.getByText("Verification: failed");
    expect(outcome).toHaveClass("ed-sb-error");
    expect(outcome.nextElementSibling).toBe(screen.getByRole("button", { name: "Dismiss" }));
    // It leads the bar, ahead of every other field.
    expect(screen.getByRole("group", { name: "Editor status" }).firstElementChild).toBe(outcome);
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(screen.getByRole("group", { name: "Editor status" })).toHaveFocus();
  });

  it("keeps the focus in the status bar when the outcome ends while its button holds it", () => {
    const view = render(bar("error", vi.fn()));
    screen.getByRole("button", { name: "Dismiss" }).focus();
    view.rerender(bar(undefined, vi.fn()));
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByRole("group", { name: "Editor status" })).toHaveFocus();
  });

  it("takes no focus when an outcome ends by itself", () => {
    const view = render(bar("error", vi.fn()));
    expect(document.body).toHaveFocus();
    view.rerender(bar(undefined, vi.fn()));
    expect(document.body).toHaveFocus();
  });

  it("offers no close control for an outcome that goes by itself", () => {
    render(bar(undefined, vi.fn()));
    expect(screen.queryByRole("button")).toBeNull();
    const group = screen.getByRole("group", { name: "Editor status" });
    expect(group.firstElementChild).toHaveTextContent("TypeScript");
  });
});
