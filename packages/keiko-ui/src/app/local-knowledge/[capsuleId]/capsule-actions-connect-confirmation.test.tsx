// #4335 — the "Added …" confirmation belongs to one add: a later attempt, a failure or a removal
// clears it, and the next step (Pause, since processing starts by itself) takes focus once per
// successful add, never again.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { CapsuleActions } from "./capsule-actions";
import type { CapsuleActionsProps } from "./capsule-actions";

vi.mock("@/lib/native-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/native-file-dialog")>();
  return { ...actual, nativeFileDialogSupported: vi.fn(() => Promise.resolve(false)) };
});

const ID = "cap-confirm" as KnowledgeCapsuleId;
const CONFIRMATION = /^Added /u;
// The processing run stays in flight: its first poll never answers.
const pendingDetail = (): Promise<never> => new Promise<never>(() => undefined);

function props(overrides: Partial<CapsuleActionsProps> = {}): CapsuleActionsProps {
  return {
    capsuleId: ID,
    capsuleDisplayName: "Pod",
    sourceCount: 0,
    lifecycleState: "draft",
    onActionComplete: vi.fn(),
    startIndexingImpl: vi.fn().mockResolvedValue({ ok: true, capsuleId: ID }),
    fetchCapsuleDetailImpl: vi.fn(pendingDetail),
    ...overrides,
  };
}

type User = ReturnType<typeof userEvent.setup>;

/** Path entry opens from the one Add documents button (empty pod or not). */
async function pathEntry(user: User): Promise<HTMLElement> {
  const toggle = await waitFor(() => {
    const field = screen.queryByLabelText(/folder or file/i);
    const button = screen.queryByRole("button", { name: "Add documents", expanded: false });
    if (field === null && button === null) throw new Error("no way to add documents yet");
    return field === null ? button : null;
  });
  if (toggle !== null) await user.click(toggle);
  return screen.findByLabelText(/folder or file/i);
}

async function connectTo(user: User, path: string): Promise<void> {
  const field = await pathEntry(user);
  await user.clear(field);
  await user.type(field, path);
  await user.click(screen.getByRole("button", { name: /^add$/i }));
}

/** The actions beside one other control the person can move to. */
function WithElsewhere(actionProps: CapsuleActionsProps): ReactNode {
  return (
    <>
      <button type="button">Elsewhere</button>
      <CapsuleActions {...actionProps} />
    </>
  );
}

describe("CapsuleActions connect confirmation (#4335)", () => {
  it("drops the previous confirmation when the next connect fails", async () => {
    const user = userEvent.setup();
    const connect = vi
      .fn()
      .mockResolvedValueOnce({ capsule: {} })
      .mockRejectedValueOnce(new Error("Path is outside the workspace"));
    // No search model: nothing starts processing, so Add documents stays open for the next add.
    render(
      <CapsuleActions
        {...props({ connectCapsuleSourceImpl: connect, searchModelAvailable: false })}
      />,
    );

    await connectTo(user, "/tmp/a");
    // The notice names what was added, never a summary sentence.
    expect(await screen.findByText(CONFIRMATION)).toHaveTextContent(/^Added a\.$/u);

    await connectTo(user, "/tmp/b");
    expect(await screen.findByRole("alert")).toHaveTextContent(/outside the workspace/i);
    expect(screen.queryByText(CONFIRMATION)).toBeNull();
  });

  it("focuses the next step once per add, not on later source-count changes", async () => {
    const user = userEvent.setup();
    const connect = vi.fn().mockResolvedValue({ capsule: {} });
    const { rerender } = render(
      <WithElsewhere {...props({ connectCapsuleSourceImpl: connect })} />,
    );

    await connectTo(user, "/tmp/a");
    expect(await screen.findByText(CONFIRMATION)).toBeInTheDocument();
    rerender(<WithElsewhere {...props({ connectCapsuleSourceImpl: connect, sourceCount: 1 })} />);
    const pause = await screen.findByRole("button", { name: /pause/i });
    await waitFor(() => expect(pause).toHaveFocus());

    // The person moves on; a later change of the source count must not pull focus back.
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    rerender(<WithElsewhere {...props({ connectCapsuleSourceImpl: connect, sourceCount: 2 })} />);
    expect(elsewhere).toHaveFocus();
  });

  it("clears the confirmation when a source is removed and never refocuses the next step", async () => {
    const user = userEvent.setup();
    const connect = vi.fn().mockResolvedValue({ capsule: {} });
    const { rerender } = render(
      <WithElsewhere {...props({ connectCapsuleSourceImpl: connect, sourceCount: 2 })} />,
    );
    await connectTo(user, "/tmp/a");
    expect(await screen.findByText(CONFIRMATION)).toBeInTheDocument();

    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    elsewhere.focus();
    rerender(<WithElsewhere {...props({ connectCapsuleSourceImpl: connect, sourceCount: 1 })} />);
    await waitFor(() => expect(screen.queryByText(CONFIRMATION)).toBeNull());
    expect(elsewhere).toHaveFocus();
  });
});
