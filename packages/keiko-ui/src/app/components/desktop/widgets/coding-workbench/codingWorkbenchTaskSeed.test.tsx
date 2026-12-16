import { afterEach, describe, expect, it, vi } from "vitest";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  seededDraft,
  taskSeedGate,
  useCodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeedGate,
  type CodingWorkbenchTaskSeedNotice,
  type CodingWorkbenchTaskSeedOverflow,
} from "./codingWorkbenchTaskSeed";

const reported = vi.hoisted(() => vi.fn());
const diagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", () => ({
  reportClientDiagnostic: diagnostic,
}));
vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: reported,
}));

afterEach(() => {
  cleanup();
  reported.mockReset();
  diagnostic.mockReset();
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

function pendingHandoff(
  waiting: () => CodingWorkbenchTaskSeedNotice,
): CodingWorkbenchTaskSeedOverflow {
  const notice = waiting();
  if (typeof notice !== "object" || notice === null) throw new Error("Chat handoff is not pending");
  return notice;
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

  it.each([
    { length: CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1, draft: "", reason: "seed-too-long" },
    {
      length: CODING_WORKBENCH_TASK_INTENT_MAX_CHARS,
      draft: "Keep my notes",
      reason: "draft-too-full",
    },
  ])(
    "holds a complete Chat handoff when it would exceed the shared limit: $reason",
    ({ length, draft, reason }) => {
      const seed = { id: "seed:overflow", text: "x".repeat(length) };
      const { setDraft, onHandled, waiting } = renderSeed({ seed, draft });

      expect(setDraft).not.toHaveBeenCalled();
      expect(onHandled).not.toHaveBeenCalled();
      expect(waiting()).toMatchObject({ kind: "overflow", reason, text: seed.text });
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        "[keiko] Chat handoff held at the Workbench prompt limit.",
      );
    },
  );

  it("accepts a complete handoff when the saved draft and separator fill the exact shared limit", () => {
    const seed = {
      id: "seed:at-limit",
      text: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS - "Hi  \n\n".length),
    };
    const { setDraft, onHandled } = renderSeed({ seed, draft: "Hi  " });

    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Hi  \n\n" + seed.text);
    expect(onHandled).toHaveBeenCalledOnce();
  });

  it("adds only the chosen text and preserves every byte of the existing draft", () => {
    const seed = {
      id: "seed:overflow",
      text: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1),
    };
    const { setDraft, onHandled, waiting } = renderSeed({ seed, draft: "Preserve my draft  " });
    const first = pendingHandoff(waiting);
    expect(first.canAdd).toBe(false);
    expect(first.add()).toBe(false);
    act(() => first.edit("A selected excerpt "));
    const edited = pendingHandoff(waiting);
    expect(edited.canAdd).toBe(true);
    expect(edited.add()).toBe(true);
    expect(edited.add()).toBe(false);
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Preserve my draft  \n\nA selected excerpt ");
    expect(onHandled).toHaveBeenCalledOnce();
  });

  it("holds the complete text for explicit review after shortening the draft", () => {
    const seed = {
      id: "seed:overflow",
      text: "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS),
    };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({ seed, draft: "Draft" });
    rerender({ seed, draft: "" });

    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
    expect(waiting()).toMatchObject({ reason: "ready", canAdd: true, text: seed.text });
    expect(pendingHandoff(waiting).add()).toBe(true);
    expect(setDraft).toHaveBeenCalledExactlyOnceWith(seed.text);
  });

  it("allows deliberate dismissal only while the matching handoff owns recovery", () => {
    const text = "x".repeat(CODING_WORKBENCH_TASK_INTENT_MAX_CHARS + 1);
    const seed = { id: "seed:overflow", text };
    const { setDraft, onHandled, rerender, waiting } = renderSeed({ seed, draft: "Draft" });
    const notice = pendingHandoff(waiting);
    act(() => notice.edit("Chosen text"));
    const edited = pendingHandoff(waiting);
    rerender({ seed, draft: "Draft", gate: "held" });
    expect(edited.add()).toBe(false);
    expect(edited.dismiss()).toBe(false);
    rerender({ seed, draft: "Draft", gate: "apply" });
    expect(pendingHandoff(waiting).text).toBe("Chosen text");

    rerender({ seed: { id: "seed:replacement", text }, draft: "Draft" });
    expect(edited.add()).toBe(false);
    expect(edited.dismiss()).toBe(false);
    act(() => edited.edit("Stale text"));
    expect(pendingHandoff(waiting).text).toBe(text);
    expect(pendingHandoff(waiting).dismiss()).toBe(true);
    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).toHaveBeenCalledOnce();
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
