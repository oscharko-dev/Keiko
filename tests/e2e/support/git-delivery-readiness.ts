import { expect, type Locator } from "@playwright/test";

export async function assertBlockedPullRequestPolicy(panel: Locator): Promise<void> {
  const readiness = panel.getByTestId("gpr-readiness");
  await expect(readiness.locator('[data-field="policy"]')).toHaveText("Policy: blocked");
  const reason = readiness.getByText("Policy reason: policy-pack-blocked", { exact: true });
  await expect(reason).toBeHidden();
  await readiness.getByText("Technical details", { exact: true }).click();
  await expect(reason).toBeVisible();
}
