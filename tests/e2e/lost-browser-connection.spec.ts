import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import { refuseLostSessionReads } from "./support/lost-browser-session.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

// After a restart Keiko refuses every request of the still open page (ADR-0141). One banner in
// the header says so and offers the way back; a window says something only where something of the
// person waits, as the shared warning card under its input. Nothing turns red or prints a code
// (design-system/messages.html#composer). The refusal is the BFF's own answer, served for every API
// request. KEIKO_E2E_SCREENSHOT_DIR keeps review screenshots.

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const RAW_REFUSAL = /BROWSER_SESSION_REQUIRED|Connect a browser to use this route/u;
const SEND_WAIT = "Connect the browser to send";
const DRAFT_KEPT = "Your draft stays in this window.";
const APP_SESSION_READ = /\/api\/coding-workbench\/app-session\/browser$/u;
const projects: string[] = [];

interface OpenedChat {
  readonly id: string;
  readonly title: string;
}

test.use({ viewport: { width: 1600, height: 1000 } });
test.setTimeout(120_000);

test.beforeEach(async ({ request }): Promise<void> => {
  await activateChatModel(request);
});

test.afterEach(() => {
  for (const root of projects.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function createChats(
  request: APIRequestContext,
  titles: readonly string[],
): Promise<readonly OpenedChat[]> {
  const path = mkdtempSync(join(tmpdir(), "keiko-e2e-lost-browser-"));
  projects.push(path);
  writeFileSync(join(path, "README.md"), "# Lost browser connection fixture\n", "utf8");
  const project = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path, name: "Lost browser E2E" },
  });
  expect(project.ok(), await project.text()).toBe(true);
  const chats: OpenedChat[] = [];
  for (const title of titles) {
    const created = await request.post("/api/chats", {
      headers: MUTATION_HEADERS,
      data: { projectPath: path, title, selectedModel: E2E_CHAT_MODEL_ID },
    });
    expect(created.status()).toBe(201);
    chats.push(((await created.json()) as { readonly chat: OpenedChat }).chat);
  }
  return chats;
}

async function openChats(page: Page, chats: readonly OpenedChat[]): Promise<readonly Locator[]> {
  const windows = chats.map(({ id, title }, index) => ({
    id: `e2e-lost-browser-${String(index)}`,
    type: "chat",
    x: 60 + index * 500,
    y: 20,
    w: 490,
    h: 620,
    z: 10 + index,
    cfg: { chatId: id, title },
    max: false,
  }));
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      window.localStorage.setItem(storageKeys.workspace, JSON.stringify(argument));
    },
    await workspaceStorageArgs(page, windows),
  );
  await page.goto("/");
  return chats.map(({ title }) =>
    page.getByRole("region", { name: new RegExp(`^Chat — ${title}( — selected)?$`, "u") }),
  );
}

for (const titles of [["One"], ["One", "Two", "Three"]]) {
  test(`a lost browser connection is told once with ${String(titles.length)} open chat(s) @smoke`, async ({
    page,
  }) => {
    const windows = await openChats(page, await createChats(page.request, titles));
    for (const chat of windows) {
      await expect(chat.getByRole("textbox", { name: "Chat message" })).toBeVisible({
        timeout: 30_000,
      });
    }

    const restore = await refuseLostSessionReads(page, [/\/api\//u]);
    // The one read a disconnected page is still answered: it says that this browser is not connected.
    await page.route(APP_SESSION_READ, (route) =>
      route.fulfill({ json: { state: "unavailable" } }),
    );
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    // Opening the source picker asks for the Knowledge Pods again, in every chat; the first opening
    // right after the load is answered from it.
    for (const chat of [...windows, ...windows]) {
      await chat.getByRole("combobox", { name: "Grounding mode" }).click();
      await page.keyboard.press("Escape");
    }

    const connect = page.getByRole("button", { name: "Connect browser" });
    await expect(connect).toHaveCount(1);
    for (const chat of windows) {
      await expect(chat.getByRole("alert")).toHaveCount(0);
    }
    await expect(page.locator("body")).not.toContainText(RAW_REFUSAL);

    // With text typed, the chat says one thing under its input, with the way back beside it, and
    // keeps what the person typed.
    const [first] = windows;
    if (first === undefined) throw new Error("No chat window was opened.");
    const message = first.getByRole("textbox", { name: "Chat message" });
    await message.click();
    await page.keyboard.type("A draft that must survive");
    const card = first.getByRole("status").filter({ hasText: SEND_WAIT });
    await expect(card).toBeVisible();
    await expect(card).toContainText(DRAFT_KEPT);
    await expect(card).toHaveAttribute("data-tone", "warn");
    await expect(card.getByRole("button", { name: "Connect browser" })).toBeVisible();
    await page.keyboard.press("Enter");
    // The button is aria-disabled, which Playwright would wait on; a person can still click it.
    await first.getByRole("button", { name: "Send message" }).click({ force: true });
    await expect(card).toHaveCount(1);
    // The banner's button and the card's button; no other window repeats either.
    await expect(connect).toHaveCount(2);
    await expect(first.getByRole("alert")).toHaveCount(0);
    await expect(message).toContainText("A draft that must survive");

    // Once the browser is connected again the card goes by itself, and the draft is still there.
    await restore();
    await page.unroute(APP_SESSION_READ);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(card).toHaveCount(0);
    await expect(connect).toHaveCount(0);
    await expect(message).toContainText("A draft that must survive");
    const directory = process.env.KEIKO_E2E_SCREENSHOT_DIR;
    if (directory !== undefined) {
      await page.screenshot({ path: join(directory, `lost-browser-${String(titles.length)}.png`) });
    }
  });
}
