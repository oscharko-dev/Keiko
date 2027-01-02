import { expect, test, type Locator, type Page } from "@playwright/test";
import type { CodingWorkbenchRuntimeReadiness } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { openChatComposerHere } from "./support/chat-composer.js";
import { activateChatModel } from "./support/chat-model-activation.js";
import { cleanupEditorWorkspaces, createGitEditorWorkspace } from "./support/editorWorkspace.js";
import { savedDraftRead } from "./support/saved-draft.js";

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

function gate(): { readonly passed: Promise<void>; readonly release: () => void } {
  let release = (): void => undefined;
  const passed = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    passed,
    release: (): void => {
      release();
    },
  };
}

function waitForLocalBinding(page: Page): ReturnType<Page["waitForResponse"]> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-workspaces/local" &&
      response.request().method() === "POST",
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
  const draftRead = savedDraftRead(page);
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
  // The draft lives on the server and outlives a test, so each test starts from an empty one.
  await draftRead();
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
  // The header and the dock leave three quarters of the frame to both together, with the gap
  // above the notice, so the measure starts where the header ends. The strip with location,
  // project and branch counts with the transcript, as it says where the task works.
  const notice = window.getByRole("alert");
  await expect(notice.filter({ hasNotText: MODEL_CHECK_NOTICE })).toHaveCount(0);
  const header = window
    .locator("header")
    .filter({ has: page.getByRole("button", { name: "New task", exact: true }) });
  const [frame, headerBox, transcript, place, noticeBox] = await Promise.all([
    window.boundingBox(),
    header.boundingBox(),
    window.getByRole("log", { name: "Event stream" }).boundingBox(),
    repo.boundingBox(),
    notice.count().then((count) => (count === 0 ? null : notice.first().boundingBox())),
  ]);
  if (frame === null || headerBox === null || transcript === null || place === null)
    throw new Error("Missing Workbench frame geometry.");
  expect(noticeBox?.height ?? 0).toBeLessThanOrEqual(48);
  const top = headerBox.y + headerBox.height;
  expect((noticeBox?.y ?? transcript.y) - top).toBeLessThanOrEqual(8);
  // The field rests at three lines (components.html#composer); the two beyond the first are the
  // composer's own room, and everything else still leaves three quarters to the transcript.
  const restingLines = await taskInstructions.evaluate(
    (node) => 2 * parseFloat(getComputedStyle(node).lineHeight),
  );
  expect(
    transcript.y + transcript.height - top + place.height + restingLines,
  ).toBeGreaterThanOrEqual(frame.height * 0.75 - 2);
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

test("a project chosen while the workspace is still being bound counts @smoke", async ({
  page,
}) => {
  const other = await registerCheckout(page, "Chosen early");
  const own = await registerCheckout(page, "Bound first");
  await page.addInitScript(() => {
    localStorage.setItem("keiko.locale", "en");
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  const window = page.locator('[data-window-id="coding"]');
  const repo = window.getByRole("combobox", { name: "Choose coding repository" });
  const option = (name: string): Locator =>
    page.getByRole("listbox", { name: "Choose coding repository" }).getByRole("option", { name });
  await expect(repo).toBeEnabled();
  await repo.click();
  await option(own).click();
  await expect(repo).toContainText(own);
  await expect(repo).toHaveAttribute("aria-expanded", "false");
  await expect(repo).not.toHaveAttribute("aria-busy", "true");

  // A new task reads the branches and then the workspace again. Each read waits for its moment: the
  // first until the list is open, the second until the person has chosen.
  const open = gate();
  const chosen = gate();
  await page.route("**/api/git/branches*", async (route) => {
    await open.passed;
    await route.continue();
  });
  await page.route("**/api/task-workspaces/active*", async (route) => {
    await chosen.passed;
    await route.continue();
  });
  await window.getByRole("button", { name: "New task", exact: true }).click();
  await repo.click();
  await expect(option(other)).toBeVisible();
  open.release();
  await expect(repo).toHaveAttribute("aria-busy", "true");
  await option(other).click();
  await expect(repo).toHaveAttribute("aria-expanded", "false");
  await expect(repo).toContainText(other);
  const projects = await page.request.get("/api/projects");
  const listed = (await projects.json()) as { projects: { name: string; path: string }[] };
  const root = listed.projects.find((project) => project.name === other)?.path;
  expect(root).toBeDefined();
  const bound = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/task-workspaces/local" &&
      (response.request().postData() ?? "").includes(JSON.stringify(root)),
  );
  chosen.release();
  expect((await bound).ok()).toBe(true);
  // The read that ends now belongs to the project chosen before, and must not bring it back.
  await expect(repo).not.toHaveAttribute("aria-busy", "true");
  await expect(repo).toContainText(other);
});

test("keeps the empty Workbench input at its resting height on a narrow window @smoke", async ({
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
  const draftRead = savedDraftRead(page);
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
  // The draft lives on the server and outlives a test, so each test starts from an empty one.
  await draftRead();
  await input.fill("");
  await expect(input).toHaveValue("");
  await input.focus();
  // Three lines at rest in a window of this height (components.html#composer).
  const restingHeight = await input.evaluate((node) => {
    const style = getComputedStyle(node);
    return Math.ceil(
      3 * parseFloat(style.lineHeight) +
        parseFloat(style.paddingTop) +
        parseFloat(style.paddingBottom) +
        2,
    );
  });
  await expect
    .poll(async () => (await input.boundingBox())?.height)
    .toBeLessThanOrEqual(restingHeight);
  expect((await input.boundingBox())?.height).toBeGreaterThan(restingHeight - 6);
  await expect(input).toBeInViewport({ ratio: 1 });
  await input.fill("One\nTwo\nThree\nFour\nFive");
  await expect.poll(async () => (await input.boundingBox())?.height).toBeGreaterThan(restingHeight);
  await input.clear();
  await expect
    .poll(async () => (await input.boundingBox())?.height)
    .toBeLessThanOrEqual(restingHeight);
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport({ ratio: 1 });
});
