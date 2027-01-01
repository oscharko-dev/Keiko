import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ChatSessionApi } from "../hooks/useChatSession";
import { useChatFileIntake, type ComposerTurn } from "./useChatFileIntake";
import { useReadingFiles } from "./useReadingFiles";

type Outcome = Awaited<ReturnType<ChatSessionApi["addPendingAttachment"]>>;

const FIRST: ComposerTurn = { chatId: "chat-1", userTurns: 1 };

function file(name: string): File {
  return new File(["x"], name, { type: "text/plain" });
}

/** An intake whose files are ready only when the test says so. */
function intake(): {
  readonly view: ReturnType<typeof renderHook<ReturnType<typeof useBoth>, ComposerTurn>>;
  readonly started: string[];
  readonly finish: (name: string, outcome: Outcome) => Promise<void>;
  readonly removed: ReturnType<typeof vi.fn>;
} {
  const started: string[] = [];
  const waiting = new Map<string, (outcome: Outcome) => void>();
  const removed = vi.fn();
  const session = {
    removePendingAttachment: removed,
    addPendingAttachment: vi.fn(({ name }: File) => {
      started.push(name);
      return new Promise<Outcome>((resolve) => waiting.set(name, resolve));
    }),
  };
  sharedSession = session;
  return {
    view: renderHook(useBoth, { initialProps: FIRST }),
    started,
    removed,
    finish: async (name, outcome): Promise<void> => {
      await act(async () => {
        waiting.get(name)?.(outcome);
        await Promise.resolve();
      });
    },
  };
}

let sharedSession: Parameters<typeof useChatFileIntake>[0];

function useBoth(turn: ComposerTurn): {
  readonly names: readonly (string | undefined)[];
  readonly ids: readonly string[];
  readonly intake: ReturnType<typeof useChatFileIntake>;
} {
  const { files, cards } = useReadingFiles();
  return {
    names: files.map(({ name }) => name),
    ids: files.map(({ id }) => id),
    intake: useChatFileIntake(sharedSession, cards, turn),
  };
}

it("goes on with the next file when a card is taken away whose upload never ends", async () => {
  const { view, started, finish, removed } = intake();
  act(() => {
    view.result.current.intake.add([file("stuck.txt"), file("next.txt")]);
  });
  await waitFor(() => {
    expect(started).toEqual(["stuck.txt"]);
  });
  const [stuck = ""] = view.result.current.ids;
  act(() => {
    view.result.current.intake.remove(stuck);
  });
  await waitFor(() => {
    expect(started).toEqual(["stuck.txt", "next.txt"]);
  });
  await finish("next.txt", { ok: true });
  expect(view.result.current.names).toEqual([]);
  expect(removed).not.toHaveBeenCalled();
  // The upload answers after all: its file is given back at once.
  await finish("stuck.txt", { ok: true });
  expect(removed).toHaveBeenCalledExactlyOnceWith(stuck);
});

it("lets another chat's files wait behind nothing of the chat before", async () => {
  const { view, started } = intake();
  act(() => {
    view.result.current.intake.add([file("one.txt")]);
  });
  await waitFor(() => {
    expect(started).toEqual(["one.txt"]);
  });
  view.rerender({ chatId: "chat-2", userTurns: 0 });
  act(() => {
    view.result.current.intake.add([file("two.txt")]);
  });
  await waitFor(() => {
    expect(started).toEqual(["one.txt", "two.txt"]);
  });
});

it.each([
  ["text-only-model", "delivery-refused"],
  ["delivery-refused", "text-only-model"],
] as const)("keeps %s distinct from %s in one batch", async (first, second) => {
  const { view, started, finish } = intake();
  act(() => {
    view.result.current.intake.add([file("a.png"), file("b.png")]);
  });
  await waitFor(() => expect(started).toContain("a.png"));
  await finish("a.png", { ok: false, reason: first });
  await waitFor(() => expect(started).toContain("b.png"));
  await finish("b.png", { ok: false, reason: second });
  expect(view.result.current.intake.refusals).toMatchObject([
    { reason: first, refused: ["a.png"] },
    { reason: second, refused: ["b.png"] },
  ]);
});

it("names a turn's refused files together, and none of the turn before", async () => {
  const { view, started, finish } = intake();
  act(() => {
    view.result.current.intake.add([file("a.txt"), file("b.txt"), file("c.txt"), file("d.txt")]);
  });
  for (const name of ["a.txt", "b.txt"]) {
    await waitFor(() => {
      expect(started).toContain(name);
    });
    await finish(name, { ok: false, reason: "empty" });
  }
  expect(view.result.current.intake.refusals[0]?.refused).toEqual(["a.txt", "b.txt"]);
  // A spoken turn goes out while the last files are still being read.
  view.rerender({ chatId: "chat-1", userTurns: 2 });
  expect(view.result.current.intake.refusals).toEqual([]);
  for (const name of ["c.txt", "d.txt"]) {
    await waitFor(() => {
      expect(started).toContain(name);
    });
    await finish(name, { ok: false, reason: "empty" });
  }
  expect(view.result.current.intake.refusals[0]?.refused).toEqual(["c.txt", "d.txt"]);
});
