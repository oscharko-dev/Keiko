import { describe, expect, it } from "vitest";
import type { GitHubReviewConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { confirmationText } from "./github-reviews.js";

const HEAD = "a".repeat(40);
type Comment = GitHubReviewConfirmation["comments"][number];

function review(comment: Comment): GitHubReviewConfirmation {
  return {
    repository: "team/project",
    repositoryId: 2,
    number: 2,
    head: HEAD,
    event: "COMMENT",
    body: "Synthetic review",
    comments: [comment],
    digest: "d".repeat(64),
  };
}

const LINES = (text: string): string | undefined =>
  text.split("\n").find((line) => line.startsWith("src/a.ts"));

describe("the inline comments of the standalone review confirmation", () => {
  it("names the side of both ends when a range crosses from the old to the new version", () => {
    const text = confirmationText(
      review({
        path: "src/a.ts",
        body: "Why?",
        side: "RIGHT",
        line: 12,
        startLine: 40,
        startSide: "LEFT",
      }),
    );
    expect(LINES(text)).toBe("src/a.ts · LEFT line 40 to RIGHT line 12");
  });

  it.each([
    [{ side: "RIGHT", line: 12 }, "src/a.ts · RIGHT line 12"],
    [{ side: "LEFT", line: 12, startLine: 8 }, "src/a.ts · LEFT lines 8 to 12"],
    [
      { side: "RIGHT", line: 12, startLine: 8, startSide: "RIGHT" },
      "src/a.ts · RIGHT lines 8 to 12",
    ],
  ])("keeps a single-side comment as %j", (shape, expected) => {
    const text = confirmationText(review({ path: "src/a.ts", body: "Why?", ...shape } as Comment));
    expect(LINES(text)).toBe(expected);
  });
});
