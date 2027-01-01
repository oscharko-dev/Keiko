import { describe, expect, it } from "vitest";
import {
  codingWorkbenchRequestDraftId,
  codingWorkbenchRequestDraftTask,
  codingWorkbenchReviewDraftId,
  codingWorkbenchReviewDraftTask,
} from "./bff-wire.js";

const TASK = "6a5fa001-22af-40d7-990f-f582b1204667";

describe("the private drafts of a saved Workbench task", () => {
  it("names its task from the id of its comments, and from no other draft", () => {
    expect(codingWorkbenchReviewDraftTask(codingWorkbenchReviewDraftId(TASK))).toBe(TASK);
    for (const other of [
      codingWorkbenchRequestDraftId(TASK, "a".repeat(64)),
      "coding-review-",
      `coding-review-${TASK}x`,
      `x-coding-review-${TASK}`,
      "coding-review-../state",
      `coding-review-${TASK}\n`,
      TASK,
    ])
      expect(codingWorkbenchReviewDraftTask(other)).toBeUndefined();
  });

  it("never reads the comments as the request of the same task", () => {
    expect(codingWorkbenchRequestDraftTask(codingWorkbenchReviewDraftId(TASK))).toBeUndefined();
    expect(
      codingWorkbenchRequestDraftTask(codingWorkbenchRequestDraftId(TASK, "a".repeat(64))),
    ).toBe(TASK);
  });
});
