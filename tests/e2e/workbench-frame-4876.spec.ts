import { expect, test, type Page } from "@playwright/test";
import { cleanupEditorWorkspaces, createGitEditorWorkspace } from "./support/editorWorkspace.js";

test.afterEach(cleanupEditorWorkspaces);

async function registerCheckout(page: Page): Promise<void> {
  const { root } = createGitEditorWorkspace();
  const project = await page.request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path: root, name: "Workbench frame fixture" },
  });
  expect(project.ok(), await project.text()).toBe(true);
}

test("the first Workbench keeps its checkout controls and history reachable @smoke", async ({
  page,
}) => {
  await registerCheckout(page);
  await page.addInitScript(() => {
    localStorage.setItem("keiko.locale", "en");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const binding = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-workspaces/local" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  expect((await binding).ok()).toBe(true);

  const window = page.locator('[data-window-id="coding"]');
  await expect(
    window.getByRole("button", { name: "Restore Coding Workbench window" }),
  ).toBeVisible();
  const form = window.getByRole("form");
  const repo = form.getByRole("combobox", { name: "Choose coding repository" });
  await expect(repo).toContainText("Workbench frame fixture");
  await expect(form.getByRole("combobox", { name: "Choose coding branch" })).toContainText("main");
  await expect(form.getByRole("combobox", { name: "Work in" })).toContainText("Local");
  await expect(repo).toBeInViewport({ ratio: 1 });
  await expect(window.getByText(/The selected checkout could not be opened/u)).toHaveCount(0);
  await repo.click();
  const repositories = page.getByRole("listbox", { name: "Choose coding repository" });
  await expect(repositories.getByRole("option", { name: "Workbench frame fixture" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(repositories).toBeHidden();

  await window.getByRole("button", { name: "Changes", exact: true }).click();
  await expect(window.getByText("Start a run to inspect its workspace changes.")).toBeVisible();
  const [frame, transcript] = await Promise.all([
    window.boundingBox(),
    window.getByRole("log", { name: "Event stream" }).boundingBox(),
  ]);
  if (frame === null || transcript === null) throw new Error("Missing Workbench frame geometry.");
  expect(transcript.height).toBeGreaterThanOrEqual(frame.height * 0.75 - 2);
  await expect(window.getByRole("button", { name: "New task", exact: true })).toBeEnabled();
  await window.getByRole("button", { name: "Coding History", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search coding tasks" })).toBeVisible();
});
