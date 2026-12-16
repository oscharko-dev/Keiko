import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import {
  seededDraft,
  taskSeedGate,
  useCodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeedGate,
  type CodingWorkbenchTaskSeedNotice,
} from "./codingWorkbenchTaskSeed";

const reported = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: reported,
}));

afterEach(() => {
  cleanup();
  reported.mockReset();
});

describe("seededDraft", () => {
  it("uses the handed-over text alone for an empty draft", () => {
    expect(seededDraft("", "Fix the parser")).toBe("Fix the parser");
    expect(seededDraft(" \n ", "Fix the parser")).toBe("Fix the parser");
  });

  it("keeps the person's own words and appends the text after a blank line", () => {
    expect(seededDraft("My notes  \n", "Fix the parser")).toBe("My notes\n\nFix the parser");
  });
});

interface Props {
  readonly seed: CodingWorkbenchTaskSeed | undefined;
  readonly draft: string;
  readonly gate?: CodingWorkbenchTaskSeedGate;
}

function renderSeed(initial: Props): {
  readonly setDraft: ReturnType<typeof vi.fn<(value: string) => void>>;
  readonly onHandled: ReturnType<typeof vi.fn<() => void>>;
  readonly rerender: (props: Props) => void;
  readonly waiting: () => CodingWorkbenchTaskSeedNotice;
} {
  const setDraft = vi.fn<(value: string) => void>();
  const onHandled = vi.fn<() => void>();
  const { rerender, result } = renderHook(
    ({ seed, draft, gate = "apply" }: Props) =>
      useCodingWorkbenchTaskSeed(seed, draft, setDraft, onHandled, gate),
    { initialProps: initial },
  );
  return { setDraft, onHandled, rerender, waiting: () => result.current };
}

describe("useCodingWorkbenchTaskSeed", () => {
  it("fills the draft once per handoff and reports it body-free", () => {
    const seed = { id: "seed:1", text: "Fix the parser" };
    const { setDraft, onHandled, rerender } = renderSeed({ seed, draft: "" });
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Fix the parser");
    expect(onHandled).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledExactlyOnceWith({
      interaction: "task-seeded",
      appended: false,
    });
    rerender({ seed: { ...seed }, draft: "Fix the parser" });
    expect(setDraft).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("appends a second handoff to the person's draft", () => {
    const { setDraft, rerender } = renderSeed({ seed: undefined, draft: "" });
    expect(setDraft).not.toHaveBeenCalled();
    rerender({ seed: { id: "seed:2", text: "Add a test" }, draft: "Fix the parser" });
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Fix the parser\n\nAdd a test");
    expect(reported).toHaveBeenCalledExactlyOnceWith({
      interaction: "task-seeded",
      appended: true,
    });
  });

  // A closed window can leave a live run in the slot a new window receives: the handed-over text
  // must never become that run's follow-up.
  it("holds a handoff while the slot's run is unread or shown, and fills it once the person leaves", () => {
    const seed = { id: "seed:3", text: "Fix the parser" };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({
      seed,
      draft: "",
      gate: "wait",
    });
    expect(setDraft).not.toHaveBeenCalled();
    expect(waiting()).toBeNull();
    rerender({ seed, draft: "", gate: "held" });
    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
    expect(waiting()).toBe("held");
    rerender({ seed, draft: "", gate: "apply" });
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Fix the parser");
    expect(onHandled).toHaveBeenCalledTimes(1);
    rerender({ seed, draft: "Fix the parser", gate: "held" });
    expect(waiting()).toBeNull();
  });

  // A failed first read on a reused slot says nothing about the run a later read restores: the
  // handoff waits, visibly, until a read succeeds.
  it("keeps a handoff pending after a failed slot read until a read succeeds", () => {
    const seed = { id: "seed:4", text: "Fix the parser" };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({
      seed,
      draft: "",
      gate: "unread",
    });
    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
    expect(waiting()).toBe("unread");
    rerender({ seed, draft: "", gate: "held" });
    expect(setDraft).not.toHaveBeenCalled();
    expect(waiting()).toBe("held");
  });
});

describe("taskSeedGate", () => {
  it("waits for the slot's read, holds while a run or task is shown, else applies", () => {
    expect(taskSeedGate("idle", "fresh", false)).toBe("wait");
    expect(taskSeedGate("loading", "task", false)).toBe("wait");
    expect(taskSeedGate("ready", "task", false)).toBe("held");
    expect(taskSeedGate("ready", "fresh", false)).toBe("apply");
    expect(taskSeedGate("empty", "fresh", false)).toBe("apply");
    expect(taskSeedGate("error", "fresh", false)).toBe("unread");
    expect(taskSeedGate("unavailable", "fresh", false)).toBe("unread");
    expect(taskSeedGate("error", "task", false)).toBe("held");
  });

  // #4698 review: a reused slot's first render shows no task yet while its run names one the
  // history owner has not resolved; the draft waits instead of filling that task's composer.
  it("waits while the history owner has not resolved the slot's task, and says so when it fails", () => {
    expect(taskSeedGate("ready", "pending", false)).toBe("wait");
    expect(taskSeedGate("empty", "pending", false)).toBe("wait");
    expect(taskSeedGate("ready", "unread", false)).toBe("unread");
  });

  // #4698 review: applied before the saved draft is read, the handoff would race that draft into a
  // conflict; it waits for the base whatever the slot shows.
  it("waits while the window's saved draft is still being read", () => {
    expect(taskSeedGate("empty", "fresh", true)).toBe("wait");
    expect(taskSeedGate("ready", "fresh", true)).toBe("wait");
    expect(taskSeedGate("ready", "task", true)).toBe("wait");
  });
});
