import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { ViewerDialog, viewerActionClassName } from "./ViewerDialog";

function renderViewer(onClose = vi.fn()): { readonly onClose: ReturnType<typeof vi.fn> } {
  render(
    <>
      <button type="button">Opener</button>
      <ViewerDialog
        title="guide.ts"
        meta={<span>TypeScript</span>}
        actions={
          <button type="button" className={viewerActionClassName} aria-label="Copy file name">
            C
          </button>
        }
        closeLabel="Close preview"
        onClose={onClose}
        testId="viewer"
      >
        <section aria-label="File preview: guide.ts">content</section>
      </ViewerDialog>
    </>,
  );
  return { onClose };
}

describe("ViewerDialog", () => {
  it("is a modal named by its title with its actions before the close button", async () => {
    renderViewer();
    const viewer = screen.getByRole("dialog", { name: "guide.ts" });
    expect(viewer).toHaveAttribute("aria-modal", "true");
    expect(within(viewer).getByRole("heading", { level: 2, name: "guide.ts" })).toBeVisible();
    expect(within(viewer).getByText("TypeScript")).toBeVisible();
    const buttons = within(viewer).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "Copy file name",
      "Close preview",
    ]);
    await waitFor(() => {
      expect(viewer).toHaveFocus();
    });
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("closes on the close button, on Escape and on a click beside the window", async () => {
    const { onClose } = renderViewer();
    const viewer = screen.getByRole("dialog", { name: "guide.ts" });
    await userEvent.click(within(viewer).getByRole("button", { name: "Close preview" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
    // A click inside the window does not close it; one on the backdrop does.
    fireEvent.click(within(viewer).getByText("content"));
    expect(onClose).toHaveBeenCalledTimes(2);
    const backdrop = viewer.parentElement;
    if (backdrop === null) throw new TypeError("The viewer has no backdrop");
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("keeps the keyboard focus inside the window", async () => {
    renderViewer();
    const viewer = screen.getByRole("dialog", { name: "guide.ts" });
    await waitFor(() => {
      expect(viewer).toHaveFocus();
    });
    for (let step = 0; step < 4; step += 1) {
      await userEvent.tab();
      expect(viewer.contains(document.activeElement)).toBe(true);
    }
  });
});
