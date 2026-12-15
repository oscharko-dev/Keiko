import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { useEffect, useState, type ReactNode } from "react";
import { WindowContentZoomProvider } from "../windows/windowContentZoom";
import { VIEWER_SCROLL_REGION, ViewerDialog, viewerActionClassName } from "./ViewerDialog";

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

  it("moves the focus into a scroll region that mounts after the window opened", async () => {
    let finish: () => void = () => undefined;
    function LatePreview(): ReactNode {
      const [loaded, setLoaded] = useState(false);
      useEffect(() => {
        finish = (): void => {
          setLoaded(true);
        };
      }, []);
      return loaded ? (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        <section aria-label="File preview: late.ts" tabIndex={0} {...VIEWER_SCROLL_REGION}>
          content
        </section>
      ) : (
        <p>Loading</p>
      );
    }
    render(
      <ViewerDialog title="late.ts" closeLabel="Close preview" onClose={vi.fn()}>
        <LatePreview />
      </ViewerDialog>,
    );
    const viewer = screen.getByRole("dialog", { name: "late.ts" });
    await waitFor(() => {
      expect(viewer).toHaveFocus();
    });
    finish();
    await waitFor(() => {
      expect(screen.getByRole("region", { name: "File preview: late.ts" })).toHaveFocus();
    });
  });

  it("leaves a focus the person already moved when the scroll region mounts late", async () => {
    let finish: () => void = () => undefined;
    function LatePreview(): ReactNode {
      const [loaded, setLoaded] = useState(false);
      useEffect(() => {
        finish = (): void => {
          setLoaded(true);
        };
      }, []);
      return loaded ? (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        <section aria-label="File preview: late.ts" tabIndex={0} {...VIEWER_SCROLL_REGION}>
          content
        </section>
      ) : null;
    }
    render(
      <ViewerDialog title="late.ts" closeLabel="Close preview" onClose={vi.fn()}>
        <LatePreview />
      </ViewerDialog>,
    );
    const viewer = screen.getByRole("dialog", { name: "late.ts" });
    await waitFor(() => {
      expect(viewer).toHaveFocus();
    });
    const close = within(viewer).getByRole("button", { name: "Close preview" });
    close.focus();
    finish();
    await screen.findByRole("region", { name: "File preview: late.ts" });
    expect(close).toHaveFocus();
  });

  it("never pulls a focus back into the region on a later content change", async () => {
    let grow: () => void = () => undefined;
    function GrowingPreview(): ReactNode {
      const [rows, setRows] = useState(0);
      useEffect(() => {
        grow = (): void => {
          setRows((count) => count + 1);
        };
      }, []);
      return rows === 0 ? null : (
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        <section aria-label="File preview: late.ts" tabIndex={0} {...VIEWER_SCROLL_REGION}>
          {Array.from({ length: rows }, (_, row) => (
            <p key={row}>row {row}</p>
          ))}
        </section>
      );
    }
    render(
      <ViewerDialog title="late.ts" closeLabel="Close preview" onClose={vi.fn()}>
        <GrowingPreview />
      </ViewerDialog>,
    );
    const viewer = screen.getByRole("dialog", { name: "late.ts" });
    await waitFor(() => {
      expect(viewer).toHaveFocus();
    });
    grow();
    const region = await screen.findByRole("region", { name: "File preview: late.ts" });
    await waitFor(() => {
      expect(region).toHaveFocus();
    });
    // The person clicks blank space in the window: focus returns to the frame and stays there.
    viewer.focus();
    grow();
    await screen.findByText("row 1");
    expect(viewer).toHaveFocus();
  });

  // #4698 review: the viewer is portaled outside the window's scaled frame, so a person who enlarged
  // a window's text read its file or diff at the base size.
  it("shows its content at the reading scale of the window that opened it", () => {
    const { unmount } = render(
      <WindowContentZoomProvider value={1.5}>
        <ViewerDialog title="guide.ts" closeLabel="Close preview" onClose={vi.fn()}>
          <section aria-label="File preview: guide.ts">content</section>
        </ViewerDialog>
      </WindowContentZoomProvider>,
    );
    const scale = screen.getByTestId("viewer-reading-scale");
    expect(scale.style.getPropertyValue("--viewer-reading-zoom")).toBe("1.5");
    expect(within(scale).getByText("content")).toBeInTheDocument();
    unmount();
    renderViewer();
    expect(screen.queryByTestId("viewer-reading-scale")).toBeNull();
  });
});
