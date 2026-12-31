import { expect, test, type Locator, type Page } from "@playwright/test";
import type { CodingWorkbenchRuntimeReadiness } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { openChatComposerHere } from "./support/chat-composer.js";
import { activateChatModel } from "./support/chat-model-activation.js";
import { cleanupEditorWorkspaces, createGitEditorWorkspace } from "./support/editorWorkspace.js";

const MODEL_CHECK_NOTICE = /^The tool-calling check found no tool calling, which coding needs\./u;

test.afterEach(cleanupEditorWorkspaces);

test("the frame prototype translates its state selector in German @smoke", async ({ page }) => {
  const url = new URL("../../design-system/coding-workbench-frame.html?lang=de", import.meta.url);
  await page.goto(url.href);
  const labels = page.locator("#target .wf-switch button > span");
  await expect(labels).toHaveText(["Läuft", "Braucht dich", "Fertig, zur Prüfung"]);
  for (const label of await labels.all()) await expect(label).toHaveAttribute("lang", "de");
  const mismatches = await page
    .locator("main [data-de]")
    .evaluateAll(
      (nodes) =>
        nodes.filter(
          (node) =>
            node.textContent !== node.getAttribute("data-de") ||
            node.closest("[lang]")?.getAttribute("lang") !== "de",
        ).length,
    );
  expect(mismatches).toBe(0);
});

/** One server serves every retry and repeat, so each registers a checkout under its own name. */
async function registerCheckout(page: Page, label: string): Promise<string> {
  const { retry, repeatEachIndex } = test.info();
  const name = `${label} ${String(repeatEachIndex)}-${String(retry)}`;
  const { root } = createGitEditorWorkspace();
  const project = await page.request.post("/api/projects", {
    headers: { "X-Keiko-CSRF": "1" },
    data: { path: root, name },
  });
  expect(project.ok(), await project.text()).toBe(true);
  return name;
}

function waitForLocalBinding(page: Page): ReturnType<Page["waitForResponse"]> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-workspaces/local" &&
      response.request().method() === "POST",
  );
}

/** The draft lives on the server and outlives a test, so each test starts from an empty one. */
function waitForSavedDraft(page: Page): ReturnType<Page["waitForResponse"]> {
  return page.waitForResponse(
    (response) =>
      response.request().method() === "GET" &&
      new URL(response.url()).pathname.startsWith("/api/coding-workbench/drafts/"),
  );
}

function composerSpacing(input: Locator): Promise<{
  readonly cardPadding: string;
  readonly inputToFooterGap: string;
  readonly footerInset: string;
}> {
  return input.evaluate((node) => {
    const card = node.closest(".cmp-box");
    const stack = node.closest(".cmp-input-stack");
    const layer = stack?.parentElement;
    const footer = layer?.querySelector(":scope > .cmp-footer-row");
    if (!card || !layer || !footer) throw new Error("Missing composer layout.");
    return {
      cardPadding: getComputedStyle(card).padding,
      inputToFooterGap: getComputedStyle(layer).rowGap,
      footerInset: getComputedStyle(footer).paddingBlockStart,
    };
  });
}

test("the first Workbench keeps its checkout controls and history reachable @smoke", async ({
  page,
}) => {
  const checkout = await registerCheckout(page, "Workbench frame fixture");
  await activateChatModel(page.request);
  // The frame is measured with a functional runtime on every host. The registered checkout and
  // its task-workspace binding still come from the real BFF.
  const readiness: CodingWorkbenchRuntimeReadiness = {
    schemaVersion: "1",
    requestedMode: "governed-assist",
    deploymentCeiling: "autonomous-delivery",
    effectiveMode: "governed-assist",
    runtimeAvailable: true,
    runtimeEvidenceClass: "functional-not-platform-qualified",
    selectableAgents: ["build"],
  };
  await page.route("**/api/coding-workbench/runtime/readiness*", (route) =>
    route.fulfill({ json: readiness }),
  );
  await page.addInitScript(() => {
    localStorage.setItem("keiko.locale", "en");
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const binding = waitForLocalBinding(page);
  const savedDraft = waitForSavedDraft(page);
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  expect((await binding).ok()).toBe(true);

  const window = page.locator('[data-window-id="coding"]');
  await expect(
    window.getByRole("button", { name: "Restore Coding Workbench window" }),
  ).toBeVisible();
  const form = window.getByRole("form");
  const taskInstructions = form.getByRole("textbox", { name: "Task instructions" });
  const repo = form.getByRole("combobox", { name: "Choose coding repository" });
  await expect(repo).toContainText(checkout);
  await expect(form.getByRole("combobox", { name: "Choose coding branch" })).toContainText("main");
  await expect(form.getByRole("combobox", { name: "Work in" })).toContainText("Local");
  await (await savedDraft).finished();
  await taskInstructions.fill("");
  await expect(repo).toBeInViewport({ ratio: 1 });
  await expect(window.getByText(/The selected checkout could not be opened/u)).toHaveCount(0);
  await repo.click();
  const repositories = page.getByRole("listbox", { name: "Choose coding repository" });
  await expect(repositories.getByRole("option", { name: checkout })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(repositories).toBeHidden();

  const changes = window.getByRole("button", { name: "Changes", exact: true });
  await changes.click();
  const review = page.getByRole("dialog", { name: "Changes" });
  await expect(review.getByText("Start a run to inspect its workspace changes.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(review).toBeHidden();
  await expect(changes).toBeFocused();
  // The fixture model may add its tool-calling notice above the transcript.
  // The header and the dock leave three quarters of the frame to both together. The line with
  // project, location and branch belongs to a new task only and leaves with the first message
  // (composer-one-row.spec.ts proves that it is gone while a task runs).
  const notice = window.getByRole("alert");
  await expect(notice.filter({ hasNotText: MODEL_CHECK_NOTICE })).toHaveCount(0);
  const [frame, transcript, place, noticeBox] = await Promise.all([
    window.boundingBox(),
    window.getByRole("log", { name: "Event stream" }).boundingBox(),
    repo.boundingBox(),
    notice.count().then((count) => (count === 0 ? null : notice.first().boundingBox())),
  ]);
  if (frame === null || transcript === null || place === null)
    throw new Error("Missing Workbench frame geometry.");
  expect(noticeBox?.height ?? 0).toBeLessThanOrEqual(48);
  const top = noticeBox?.y ?? transcript.y;
  expect(transcript.y + transcript.height - top + place.height).toBeGreaterThanOrEqual(
    frame.height * 0.75 - 2,
  );
  await expect(window.getByRole("button", { name: "New task", exact: true })).toBeEnabled();
  await window.getByRole("button", { name: "Coding History", exact: true }).click();
  await expect(page.getByRole("searchbox", { name: "Search coding tasks" })).toBeVisible();
  const workbenchSpacing = await composerSpacing(taskInstructions);

  // Compare both composers on the same desktop. A second navigation would
  // bootstrap a new session and restore the saved layout between measurements.
  await openChatComposerHere(page);
  expect(await composerSpacing(page.getByRole("textbox", { name: "Chat message" }))).toEqual(
    workbenchSpacing,
  );
});

test("keeps the empty Workbench input to one visible line on a narrow window @smoke", async ({
  page,
}) => {
  const checkout = await registerCheckout(page, "Keyboard checkout");
  await page.addInitScript(() => {
    localStorage.setItem("keiko.locale", "de");
  });
  await page.setViewportSize({ width: 390, height: 860 });
  await page.emulateMedia({ forcedColors: "active" });
  await page.goto("/");

  const launcher = page.getByRole("button", { name: /^(Coding Workbench|Coding-Workbench)$/u });
  const binding = waitForLocalBinding(page);
  const savedDraft = waitForSavedDraft(page);
  await launcher.press("Enter");
  expect((await binding).ok()).toBe(true);
  // The keyboard launcher brings its new Workbench to the front even if another slot was restored.
  const window = page
    .locator('.window[data-top="true"]')
    .filter({ has: page.getByRole("heading", { name: "Coding Workbench", exact: true }) });
  await expect(window.getByRole("button", { name: "Coding-Verlauf" })).toHaveText("Verlauf");
  const repository = window.getByRole("combobox", { name: "Coding-Repository auswählen" });
  await expect(repository).toHaveText(checkout);
  await expect(repository).toBeEnabled();
  await repository.press("Enter");
  const menu = page.getByRole("listbox", { name: "Coding-Repository auswählen" });
  await expect(menu.getByRole("option", { name: checkout })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(repository).toBeFocused();

  const input = window.getByRole("textbox", { name: "Aufgabenanweisungen" });
  await (await savedDraft).finished();
  await input.fill("");
  await expect(input).toHaveValue("");
  await input.focus();
  const singleLineHeight = await input.evaluate((node) => {
    const style = getComputedStyle(node);
    return Math.ceil(
      parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom),
    );
  });
  await expect
    .poll(async () => (await input.boundingBox())?.height)
    .toBeLessThanOrEqual(singleLineHeight);
  await expect(input).toBeInViewport({ ratio: 1 });
  await input.fill("First line\nSecond line\nThird line");
  await expect
    .poll(async () => (await input.boundingBox())?.height)
    .toBeGreaterThan(singleLineHeight);
  await input.clear();
  await expect
    .poll(async () => (await input.boundingBox())?.height)
    .toBeLessThanOrEqual(singleLineHeight);
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport({ ratio: 1 });
});
