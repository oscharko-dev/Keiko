import { expect, type Locator, type Page } from "@playwright/test";
import type { GitPersonPushReview } from "@oscharko-dev/keiko-contracts/runtime/git-person-send";

export const REVIEW_DIGEST = "d".repeat(64);

export function pushReview(
  branch: string,
  details: Pick<GitPersonPushReview, "refusal" | "targetState">,
): GitPersonPushReview {
  return {
    digest: REVIEW_DIGEST,
    destination: "git.example.invalid/team/fixture",
    sourceBranch: branch,
    targetBranch: branch,
    ...details,
    commitCount: 1,
    commits: [{ id: "a".repeat(40), subject: "Update fixture" }],
    uncommittedCount: 0,
    localPushStepsSkipped: false,
  };
}

export async function reviewedPushButton(page: Page, branch: string): Promise<Locator> {
  const review = page.getByRole("alertdialog", { name: "Push 1 commit?" });
  await expect(review).toContainText(branch);
  return review.getByRole("button", { name: "Push", exact: true });
}
