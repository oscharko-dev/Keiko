import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import {
  seededDraft,
  taskSeedGate,
  useCodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeed,
  type CodingWorkbenchTaskSeedGate,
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
  readonly waiting: () => boolean;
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
    expect(waiting()).toBe(false);
    rerender({ seed, draft: "", gate: "held" });
    expect(setDraft).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
    expect(waiting()).toBe(true);
    rerender({ seed, draft: "", gate: "apply" });
    expect(setDraft).toHaveBeenCalledExactlyOnceWith("Fix the parser");
    expect(onHandled).toHaveBeenCalledTimes(1);
    rerender({ seed, draft: "Fix the parser", gate: "held" });
    expect(waiting()).toBe(false);
  });
});

describe("taskSeedGate", () => {
  it("waits for the slot's read, holds while a run or task is shown, else applies", () => {
    expect(taskSeedGate("idle", false)).toBe("wait");
    expect(taskSeedGate("loading", true)).toBe("wait");
    expect(taskSeedGate("ready", true)).toBe("held");
    expect(taskSeedGate("ready", false)).toBe("apply");
    expect(taskSeedGate("empty", false)).toBe("apply");
    expect(taskSeedGate("error", false)).toBe("apply");
  });
});
