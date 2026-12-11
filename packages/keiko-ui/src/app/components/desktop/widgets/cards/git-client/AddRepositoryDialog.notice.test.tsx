import { useState, type ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AddRepositoryDialog } from "./AddRepositoryDialog";
import { DEFAULT_GIT_CLIENT, type GitClientSeam } from "./git-client-seam";

const PROJECT = {
  path: "/repos/alpha",
  name: "alpha",
  favorite: false,
  createdAt: 0,
  lastOpenedAt: 0,
  available: true,
  workspaceAvailable: true,
};

const client: GitClientSeam = {
  ...DEFAULT_GIT_CLIENT,
  cloneRepository: (() =>
    Promise.resolve({
      project: PROJECT,
      notice: "filters-skipped" as const,
    })) as unknown as GitClientSeam["cloneRepository"],
};

// The real consumers act on `onAdded` by remounting the owner of the dialog (the Git window is
// keyed by the project path, the Workbench first-run view is replaced): the dialog is gone at once.
function Consumer({ onActivated }: { readonly onActivated: () => void }): ReactNode {
  const [activated, setActivated] = useState(false);
  if (activated) return <p>window for the new repository</p>;
  return (
    <AddRepositoryDialog
      client={client}
      onAdded={() => {
        onActivated();
        setActivated(true);
      }}
      onClose={vi.fn()}
    />
  );
}

async function cloneWithNotice(onActivated: () => void): Promise<void> {
  render(<Consumer onActivated={onActivated} />);
  fireEvent.change(screen.getByLabelText("Repository URL"), {
    target: { value: "https://example.test/private/repo.git" },
  });
  fireEvent.change(screen.getByLabelText("Clone to folder"), { target: { value: PROJECT.path } });
  fireEvent.click(screen.getAllByRole("button", { name: "Clone repository" }).at(-1)!);
  await screen.findByText(/pointer files/u);
}

describe("AddRepositoryDialog notice with a consumer that unmounts it on onAdded", () => {
  it("keeps the notice readable until it is dismissed, with focus on Done", async () => {
    const activated = vi.fn();
    await cloneWithNotice(activated);
    expect(activated).not.toHaveBeenCalled();
    const done = screen.getByRole("button", { name: "Done" });
    await waitFor(() => {
      expect(done).toHaveFocus();
    });
  });

  it("keeps focus on Done when the dialog's first frame comes only after the notice", async () => {
    // A clone can finish before the browser paints the dialog's first frame; the frame that moves
    // the initial focus into the form must not take it back from Done.
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const requestFrame = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((callback) => {
        nextFrame += 1;
        frames.set(nextFrame, callback);
        return nextFrame;
      });
    const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
      frames.delete(id);
    });
    try {
      await cloneWithNotice(vi.fn());
      // Done takes focus in a passive effect, which can still be pending when the notice text is
      // found; the precondition is that it has landed before the late frame arrives.
      const done = screen.getByRole("button", { name: "Done" });
      await waitFor(() => {
        expect(done).toHaveFocus();
      });
      act(() => {
        for (const callback of [...frames.values()]) callback(0);
      });
      expect(done).toHaveFocus();
    } finally {
      requestFrame.mockRestore();
      cancelFrame.mockRestore();
    }
  });

  it("describes Done by the notice, so the filled notice is read when focus lands", async () => {
    await cloneWithNotice(vi.fn());
    const done = screen.getByRole("button", { name: "Done" });
    expect(done).toHaveAccessibleDescription(/pointer files/u);
    const noticeId = done.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(noticeId)?.tagName).toBe("OUTPUT");
  });

  it("activates the repository when Done is pressed", async () => {
    const activated = vi.fn();
    await cloneWithNotice(activated);
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(activated).toHaveBeenCalledOnce();
    expect(screen.getByText("window for the new repository")).toBeInTheDocument();
  });

  it("dismisses on Escape and then activates the repository", async () => {
    const activated = vi.fn();
    await cloneWithNotice(activated);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(activated).toHaveBeenCalledOnce();
  });
});
