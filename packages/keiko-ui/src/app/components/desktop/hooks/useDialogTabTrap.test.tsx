import { render, screen } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { describe, expect, it } from "vitest";

import { useDialogTabTrap } from "./useDialogTabTrap";

function TestDialog({ disabled = false }: { readonly disabled?: boolean }): ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogTabTrap(dialogRef);
  return (
    <div ref={dialogRef} tabIndex={-1} data-testid="dialog">
      <button type="button" disabled={disabled}>
        First
      </button>
      <button type="button" disabled={disabled}>
        Last
      </button>
    </div>
  );
}

function TestDialogWithFormControl(): ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogTabTrap(dialogRef);
  return (
    <div ref={dialogRef} tabIndex={-1} data-testid="dialog">
      <label>
        Name
        <input type="text" />
      </label>
      <button type="button">Submit</button>
    </div>
  );
}

function TestDialogWithHiddenBoundaries(): ReactElement {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogTabTrap(dialogRef);
  return (
    <div ref={dialogRef} tabIndex={-1} data-testid="dialog">
      <button type="button" style={{ display: "none" }}>
        Hidden Leading
      </button>
      <button type="button">Visible First</button>
      <button type="button">Visible Last</button>
      <button type="button" hidden>
        Hidden Trailing
      </button>
    </div>
  );
}

describe("useDialogTabTrap", () => {
  it("wraps Tab from the last focusable element back to the first", () => {
    render(<TestDialog />);
    const last = screen.getByRole("button", { name: "Last" });
    const first = screen.getByRole("button", { name: "First" });

    last.focus();
    fireEvent.keyDown(document, { key: "Tab" });

    expect(document.activeElement).toBe(first);
  });

  it("wraps Shift+Tab from the first focusable element back to the last", () => {
    render(<TestDialog />);
    const first = screen.getByRole("button", { name: "First" });
    const last = screen.getByRole("button", { name: "Last" });

    first.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });

    expect(document.activeElement).toBe(last);
  });

  it("wraps Shift+Tab to the last element when focus is still on the dialog container", () => {
    render(<TestDialog />);
    const dialog = screen.getByTestId("dialog");
    const last = screen.getByRole("button", { name: "Last" });

    dialog.focus();
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });

    expect(document.activeElement).toBe(last);
  });

  it("swallows Tab instead of leaking focus when every control is disabled", () => {
    render(<TestDialog disabled />);
    const dialog = screen.getByTestId("dialog");
    dialog.focus();

    const notCanceled = fireEvent.keyDown(document, { key: "Tab" });

    expect(notCanceled).toBe(false);
    expect(document.activeElement).toBe(dialog);
  });

  // Disabling the focused control drops focus to <body> — every confirm dialog in the shell does
  // exactly that while its action is in flight. Swallowing Tab in place would leave the user
  // stranded outside an aria-modal dialog, so the trap has to pull focus back in (Issue #2617).
  it("re-enters the dialog when focus has already escaped to the body", () => {
    render(<TestDialog />);
    const first = screen.getByRole("button", { name: "First" });
    const last = screen.getByRole("button", { name: "Last" });
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);

    const notCanceled = fireEvent.keyDown(document, { key: "Tab" });
    expect(notCanceled).toBe(false);
    expect(document.activeElement).toBe(first);

    first.blur();
    expect(document.activeElement).toBe(document.body);
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(last);
  });

  it("falls back to the container when focus escaped and every control is disabled", () => {
    render(<TestDialog disabled />);
    const dialog = screen.getByTestId("dialog");
    expect(document.activeElement).toBe(document.body);

    fireEvent.keyDown(document, { key: "Tab" });

    expect(document.activeElement).toBe(dialog);
  });

  it("does not intercept non-Tab keys", () => {
    render(<TestDialog />);
    const first = screen.getByRole("button", { name: "First" });
    first.focus();

    const notCanceled = fireEvent.keyDown(document, { key: "Enter" });

    expect(notCanceled).toBe(true);
    expect(document.activeElement).toBe(first);
  });

  it("treats non-button focusable controls (inputs) as part of the containment boundary", () => {
    render(<TestDialogWithFormControl />);
    const input = screen.getByRole("textbox", { name: "Name" });
    const submit = screen.getByRole("button", { name: "Submit" });

    submit.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(submit);
  });

  it("wraps Tab from the last VISIBLE element, ignoring a hidden trailing match", () => {
    render(<TestDialogWithHiddenBoundaries />);
    const visibleLast = screen.getByRole("button", { name: "Visible Last" });
    const visibleFirst = screen.getByRole("button", { name: "Visible First" });

    visibleLast.focus();
    fireEvent.keyDown(document, { key: "Tab" });

    expect(document.activeElement).toBe(visibleFirst);
  });

  it("wraps Shift+Tab from the first VISIBLE element, ignoring a hidden leading match", () => {
    render(<TestDialogWithHiddenBoundaries />);
    const visibleFirst = screen.getByRole("button", { name: "Visible First" });
    const visibleLast = screen.getByRole("button", { name: "Visible Last" });

    visibleFirst.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });

    expect(document.activeElement).toBe(visibleLast);
  });

  it("never counts an icon's sprite reference as a control", () => {
    function IconDialog(): ReactElement {
      const ref = useRef<HTMLDivElement>(null);
      useDialogTabTrap(ref);
      return (
        <div ref={ref} role="dialog" tabIndex={-1}>
          <svg aria-hidden="true">
            <use href="/assets/file-types.svg#pdf" />
          </svg>
          <button type="button">First</button>
          <button type="button">Last</button>
        </div>
      );
    }
    render(<IconDialog />);
    screen.getByRole("button", { name: "Last" }).focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "First" }));
  });
});
