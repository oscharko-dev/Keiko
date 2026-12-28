import { expect, type Locator } from "@playwright/test";

export async function assertBlockedPullRequestPolicy(panel: Locator): Promise<void> {
  const readiness = panel.getByTestId("gpr-readiness");
  await expect(readiness.locator('[data-field="policy"]')).toHaveText("Policy: blocked");
  const reason = readiness.getByText("Policy reason: policy-pack-blocked", { exact: true });
  await expect(reason).toBeHidden();
  await readiness.getByText("Technical details", { exact: true }).click();
  await expect(reason).toBeVisible();
}

export async function assertPendingMergeChecks(panel: Locator): Promise<void> {
  const readiness = panel.getByTestId("gm-readiness");
  await expect(
    readiness.getByText(
      "Keiko could not tell whether this pull request is ready to merge. Check it on GitHub, then run Preview again.",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(panel.getByTestId("gm-submit")).toBeDisabled();

  const details = readiness.locator("details");
  const reason = details.getByText(
    "blocker: required-checks-pending (blocking, wait-for-checks) → refresh-merge-readiness",
    { exact: true },
  );
  const summary = details.getByText("Technical details", { exact: true });
  await expect(reason).toBeHidden();
  await summary.click();
  await expect(reason).toBeVisible();
  await summary.click();
  await expect(reason).toBeHidden();
}
