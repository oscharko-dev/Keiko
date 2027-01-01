import { describe, expect, it, vi } from "vitest";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  currentEdit,
  hasWords,
  mayHaveChanged,
  reviewDraftKey,
  reviewDraftLines,
  reviewDraftText,
  reviewTask,
  type MarkedLines,
  type ReviewLine,
} from "./codingWorkbenchReviewNotes";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const mark = (comment: string, reference = "`a.ts:1`"): ReviewLine => ({
  reference,
  comment,
  runId: "run-1",
});
const line = (comment: string): MarkedLines => ({ items: [mark(comment)] });

describe("the review comments of a task", () => {
  it("counts the saved words beneath a blank edit", () => {
    const edit = { reference: "`a.ts:1`", previous: "Saved", typed: "" };
    expect(hasWords({ ...line(""), edit })).toBe(true);
    expect(hasWords({ ...line(""), edit: { ...edit, previous: undefined } })).toBe(false);
  });

  it("names one task across its runs", () => {
    expect(reviewTask({ conversationId: "task-1" }, undefined)).toBe("task-1");
    expect(reviewTask({}, "task-1")).toBe("task-1");
    expect(reviewTask(null, undefined)).toBeUndefined();
    expect(reviewDraftKey("task-1")).toBe("coding-review-task-1");
    expect(reviewDraftKey("Not a task")).toBeUndefined();
    expect(reviewDraftKey(undefined)).toBeUndefined();
  });

  it("doubts a line read in another run, or in one that is no longer known", () => {
    expect(mayHaveChanged(line("x"), "run-1")).toBe(false);
    expect(mayHaveChanged(line("x"), "run-2")).toBe(true);
    expect(mayHaveChanged(line(""), undefined)).toBe(true);
    expect(mayHaveChanged({ items: [] }, undefined)).toBe(false);
  });

  it("reads back what it wrote, blank lines inside a comment included", () => {
    const items = [mark("First\n\nSecond"), mark("", "`b.ts:2`")];
    expect(reviewDraftLines(reviewDraftText(items))).toEqual(items);
    expect(reviewDraftText([])).toBe("");
    expect(reviewDraftLines("")).toEqual([]);
  });

  it("keeps the comments of a saved draft and of one written before it was read", () => {
    const both = [
      [mark("Earlier"), mark("Same", "`b.ts:2`"), mark("Only saved", "`c.ts:3`")],
      [mark("Later"), mark("Same", "`b.ts:2`"), mark("", "`c.ts:3`")],
    ];
    expect(reviewDraftLines(both.map(reviewDraftText).join("\n\n"))).toEqual([
      mark("Earlier\nLater"),
      mark("Same", "`b.ts:2`"),
      mark("Only saved", "`c.ts:3`"),
    ]);
  });

  it("keeps the earlier run of a joined line, and a short earlier word inside a later one", () => {
    const saved = reviewDraftText([mark("no")]);
    const later = reviewDraftText([{ ...mark("Do not"), runId: "run-2" }]);
    expect(reviewDraftLines(`${saved}\n\n${later}`)).toEqual([mark("no\nDo not")]);
  });

  it("lets Cancel bring back words that arrived while the field was open", () => {
    const edit = { reference: "`a.ts:1`", previous: undefined, typed: "" };
    expect(currentEdit([mark("")], edit)).toEqual(edit);
    expect(currentEdit([mark("Earlier")], edit)?.previous).toBe("Earlier");
    expect(currentEdit([mark("Earlier\nMine")], { ...edit, typed: "Mine" })?.previous).toBe(
      "Earlier",
    );
    expect(currentEdit([mark("Other window")], { ...edit, typed: "Mine" })?.previous).toBe(
      "Other window",
    );
    expect(currentEdit([], edit)).toBeUndefined();
    expect(currentEdit([mark("x")], undefined)).toBeUndefined();
  });

  it("shows nothing for a draft it did not write", () => {
    const broken = ["{}", "not json", "[1, null]", '[{"reference":1,"comment":"x"}]'];
    for (const text of broken) expect(reviewDraftLines(text)).toEqual([]);
    expect(reviewDraftLines('[{"reference":"a","comment":"x","runId":7}]')).toEqual([]);
  });

  it("reports a draft it cannot read without its text, and never an empty one", () => {
    vi.mocked(reportClientDiagnostic).mockClear();
    reviewDraftLines("");
    reviewDraftLines(reviewDraftText([mark("Readable")]));
    expect(reportClientDiagnostic).not.toHaveBeenCalled();

    reviewDraftLines("private words, not JSON");
    expect(vi.mocked(reportClientDiagnostic).mock.calls).toEqual([
      ["[keiko] Saved review comments could not be read."],
    ]);
  });
});
