import { describe, expect, it, vi } from "vitest";
import {
  createReviewNotes,
  hasWords,
  NO_MARKED_LINES,
  predatesRun,
  reviewTask,
  type MarkedLines,
} from "./codingWorkbenchReviewNotes";

const line = (comment: string, runId: string | undefined = "run-1"): MarkedLines => ({
  items: [{ reference: "`a.ts:1`", comment, runId }],
});

describe("the review comments of a Workbench window", () => {
  it("keeps each task's comments apart and forgets a task without marked lines", () => {
    const notes = createReviewNotes();
    const heard = vi.fn();
    const stop = notes.subscribe(heard);
    notes.write("one", line("First"));
    notes.write("two", line("  "));
    expect(notes.read("one")).toEqual(line("First"));
    expect(notes.read("three")).toBe(NO_MARKED_LINES);
    const words = notes.unsent();
    expect(words).toBeDefined();
    notes.write("one", line("Second"));
    expect(notes.unsent()).not.toBe(words);
    notes.write("one", NO_MARKED_LINES);
    expect(notes.unsent()).toBeUndefined();
    stop();
    notes.write("one", line("Unheard"));
    expect(heard).toHaveBeenCalledTimes(4);
  });

  it("counts the saved words beneath a blank edit", () => {
    const edit = { reference: "`a.ts:1`", previous: "Saved" };
    expect(hasWords({ ...line(""), edit })).toBe(true);
    expect(hasWords({ ...line(""), edit: { ...edit, previous: undefined } })).toBe(false);
  });

  it("names one task across its runs, and falls back to what is known", () => {
    const run = { runId: "run-1", conversationId: "task-1" };
    expect(reviewTask(run, undefined, "/repo")).toBe("task-1");
    expect(reviewTask({ ...run, runId: "run-2" }, "task-1", null)).toBe("task-1");
    expect(reviewTask(null, "task-1", null)).toBe("task-1");
    expect(reviewTask({ runId: "run-1" }, undefined, "/repo")).toBe("run-1");
    expect(reviewTask(null, undefined, "/repo")).toBe("/repo");
    expect(reviewTask(null, undefined, null)).toBe("");
  });

  it("knows a comment written before the run on screen", () => {
    expect(predatesRun(line("x"), "run-1")).toBe(false);
    expect(predatesRun(line("x"), "run-2")).toBe(true);
    expect(predatesRun(line("x"), undefined)).toBe(false);
  });
});
