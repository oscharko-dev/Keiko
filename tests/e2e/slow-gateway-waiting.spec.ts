import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";

// Owner decision 2026-12-12: at peak hours a gateway answers anywhere between very fast and
// extremely slow, and Keiko keeps waiting. This journey drives the real stack (browser -> BFF ->
// gateway -> loopback provider) against a provider paced like such a gateway
// (tests/e2e/support/model-mock-server.mjs, `KEIKO_E2E_PACED` and `KEIKO_E2E_BUSY`) and proves the
// calm wait notice, the overloaded-service notice and the speed indicator's levels.
// KEIKO_E2E_SCREENSHOT_DIR, when set, keeps review screenshots of each state.

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const tempProjects: string[] = [];

test.use({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 });
test.setTimeout(120_000);

test.beforeEach(async ({ request }): Promise<void> => {
  await activateChatModel(request);
});

test.afterEach(() => {
  for (const root of tempProjects.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function openChat(page: Page, request: APIRequestContext, title: string): Promise<Locator> {
  const projectPath = mkdtempSync(join(tmpdir(), "keiko-e2e-slow-gateway-"));
  tempProjects.push(projectPath);
  mkdirSync(join(projectPath, "docs"), { recursive: true });
  writeFileSync(join(projectPath, "README.md"), "# Slow gateway fixture\n", "utf8");
  const project = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: projectPath, name: "Slow gateway E2E" },
  });
  expect(project.ok(), await project.text()).toBe(true);
  const created = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title, selectedModel: E2E_CHAT_MODEL_ID },
  });
  expect(created.status()).toBe(201);
  const { chat } = (await created.json()) as { readonly chat: { id: string; title: string } };
  await page.addInitScript(
    ({ argument: { chatId, chatTitle }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "e2e-slow-gateway-chat",
            type: "chat",
            x: 64,
            y: 40,
            w: 900,
            h: 640,
            z: 10,
            cfg: { chatId, title: chatTitle },
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { chatId: chat.id, chatTitle: chat.title }),
  );
  await page.goto("/");
  return page.getByRole("region", { name: `Chat — ${title}` });
}

async function send(chat: Locator, text: string): Promise<void> {
  await chat.getByRole("textbox", { name: "Chat message" }).fill(text);
  await chat.getByRole("button", { name: "Send message" }).click();
}

async function keepScreenshot(chat: Locator, name: string): Promise<void> {
  const directory = process.env.KEIKO_E2E_SCREENSHOT_DIR;
  if (directory === undefined || directory === "") return;
  await chat.screenshot({ path: join(directory, `${name}.png`) });
}

test("waits calmly for a slow first token, then shows the slow model's speed", async ({
  page,
  request,
}) => {
  const chat = await openChat(page, request, "Slow gateway");
  await send(chat, "KEIKO_E2E_PACED delay=14000 cps=12 chars=360 Summarize the release notes.");
  const notice = chat.getByText("The model is answering slowly right now. Keiko keeps waiting.");
  await expect(notice).toBeVisible({ timeout: 13_000 });
  await expect(chat.locator("[data-model-wait='slow']")).toContainText(/waiting 1\d s/u);
  await keepScreenshot(chat, "chat-slow-wait");
  const pill = chat.locator("[data-model-speed]");
  await expect(pill).toHaveAttribute("data-level", "slow", { timeout: 15_000 });
  await expect(pill).toHaveAttribute("aria-label", /Slow.*First text after 1\d(\.\d)? s/u);
  await keepScreenshot(chat, "chat-speed-slow");
  await expect(notice).toBeHidden();
  await expect(pill).toBeHidden({ timeout: 40_000 });
});

test("shows a fast model's speed in green", async ({ page, request }) => {
  const chat = await openChat(page, request, "Fast gateway");
  await send(chat, "KEIKO_E2E_PACED delay=300 cps=160 chars=2400 Describe the architecture.");
  const pill = chat.locator("[data-model-speed]");
  await expect(pill).toHaveAttribute("data-level", "fast", { timeout: 10_000 });
  await keepScreenshot(chat, "chat-speed-fast");
  await expect(pill).toBeHidden({ timeout: 30_000 });
});

// Codex review 2026-12-12: the indicator measures the model's own progress, so one long paragraph
// that the BFF publishes only at its end still shows the model's speed while it streams.
test("shows the model's speed while one long paragraph is still held back", async ({
  page,
  request,
}) => {
  const chat = await openChat(page, request, "Long paragraph");
  await send(
    chat,
    "KEIKO_E2E_PACED delay=300 cps=160 chars=2400 paragraph=one Explain the module in one paragraph.",
  );
  const pill = chat.locator("[data-model-speed]");
  await expect(pill).toHaveAttribute("data-level", "fast", { timeout: 10_000 });
  await expect(chat.getByText("Keiko waits. Keiko waits.")).toHaveCount(0);
  await expect(pill).toBeHidden({ timeout: 30_000 });
});

test("says at once that Keiko keeps trying while the gateway is overloaded", async ({
  page,
  request,
}) => {
  const chat = await openChat(page, request, "Busy gateway");
  await send(
    chat,
    // A retried test gets its own id, so the provider answers its first calls busy again.
    `KEIKO_E2E_BUSY id=busy${String(test.info().repeatEachIndex)}r${String(test.info().retry)} times=2 KEIKO_E2E_PACED delay=300 cps=80 chars=480 Check the build.`,
  );
  const notice = chat.getByText("The model service is busy right now. Keiko keeps trying.");
  await expect(notice).toBeVisible({ timeout: 8_000 });
  await keepScreenshot(chat, "chat-gateway-busy");
  await expect(chat.locator("[data-model-speed]")).toBeVisible({ timeout: 20_000 });
  await expect(notice).toBeHidden();
});
