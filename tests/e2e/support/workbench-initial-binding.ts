import { expect, type Locator, type Page } from "@playwright/test";

// Unless it has to ask where to work, a Workbench binds its selected repository by itself,
// moments after it opened. While that write is pending the composer's pickers are busy and an
// open menu closes, so a journey that opens one too early waits for an option that is gone
// (nightly run 51424267472). A journey waits for the binding first. A server that refuses that
// first binding fails here, not at a later click.
export async function awaitInitialWorkspaceBinding(
  page: Page,
  workbench: Locator,
  root: string,
): Promise<void> {
  await expect
    .poll(async () => {
      const response = await page.request.get("/api/task-workspaces/active", { maxRetries: 2 });
      if (!response.ok()) return `HTTP ${String(response.status())}`;
      return JSON.stringify(await response.json());
    })
    .toContain(JSON.stringify(root));
  for (const name of ["Choose coding repository", "Work in"]) {
    await expect(workbench.getByRole("combobox", { name })).not.toHaveAttribute(
      "aria-busy",
      "true",
    );
  }
}
