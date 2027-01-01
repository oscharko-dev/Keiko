import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import { awaitInitialWorkspaceBinding } from "./support/workbench-initial-binding.js";

// Owner decision 2026-12-12: at peak hours a gateway answers anywhere between very fast and
// extremely slow, and Keiko keeps waiting. This journey drives the real stack (browser -> BFF ->
// gateway -> loopback provider) against a provider paced like such a gateway
// (tests/e2e/support/model-mock-server.mjs, `KEIKO_E2E_PACED` and `KEIKO_E2E_BUSY`) and proves the
// calm wait notice, the overloaded-service notice and the composer speed gauge's levels and numbers.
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

async function registerProject(request: APIRequestContext, name: string): Promise<string> {
  const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-slow-gateway-")));
  tempProjects.push(projectPath);
  mkdirSync(join(projectPath, "docs"), { recursive: true });
  writeFileSync(join(projectPath, "README.md"), "# Slow gateway fixture\n", "utf8");
  const project = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: projectPath, name },
  });
  expect(project.ok(), await project.text()).toBe(true);
  return projectPath;
}

const CHAT_GEOMETRY = { x: 64, y: 40, w: 900, h: 640 };

async function openChat(
  page: Page,
  request: APIRequestContext,
  title: string,
  geometry = CHAT_GEOMETRY,
): Promise<Locator> {
  const projectPath = await registerProject(request, "Slow gateway E2E");
  const created = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title, selectedModel: E2E_CHAT_MODEL_ID },
  });
  expect(created.status()).toBe(201);
  const { chat } = (await created.json()) as { readonly chat: { id: string; title: string } };
  await page.addInitScript(
    ({ argument: { chatId, chatTitle, box }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "e2e-slow-gateway-chat",
            type: "chat",
            ...box,
            z: 10,
            cfg: { chatId, title: chatTitle },
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { chatId: chat.id, chatTitle: chat.title, box: geometry }),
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

// The composer's speed gauge (owner decision 2026-12-18) is always there: coloured while the model
// answers, grey at rest with the last measured speed. The paced provider streams `cps` characters a
// second, which Keiko estimates at four characters a token. A live reading may lag the truth by
// one provider slice over its span (within a tenth); the reading at rest is within a twentieth.
function speedGauge(chat: Locator): Locator {
  return chat.locator("[data-model-speed]");
}

function speedButton(chat: Locator): Locator {
  return speedGauge(chat).getByRole("button");
}

async function keepHoverScreenshot(chat: Locator, name: string): Promise<void> {
  await speedButton(chat).hover();
  // The open tooltip hangs on the page, not in the gauge, so that no window clips it.
  await expect(chat.page().getByRole("tooltip")).toBeVisible();
  await keepScreenshot(chat, name);
  await chat.page().mouse.move(0, 0);
}

test("keeps an accepted question only in the conversation after Stop and immediate reload", async ({
  page,
  request,
}) => {
  const chat = await openChat(page, request, "Stopped chat reload");
  const composer = chat.getByRole("textbox", { name: "Chat message" });
  const text = "KEIKO_E2E_PACED delay=14000 cps=12 chars=360 Keep this accepted question.";
  const saved = page.waitForResponse(
    (response) =>
      response.url().endsWith("/draft") && response.request().method() === "PUT" && response.ok(),
  );
  await composer.fill(text);
  await saved;
  const sent = page.waitForRequest((outgoing) =>
    outgoing.url().endsWith("/api/desktop/chat/stream"),
  );
  await chat.getByRole("button", { name: "Send message" }).click();
  const { chatId, projectPath } = (await sent).postDataJSON() as {
    chatId: string;
    projectPath: string;
  };
  const messages = `/api/chats/messages?${new URLSearchParams({ chatId, projectPath }).toString()}`;
  await expect
    .poll(async () => {
      const response = await request.get(messages);
      const payload = (await response.json()) as { messages?: { role: string; content: string }[] };
      return payload.messages?.filter(
        (message) => message.role === "user" && message.content === text,
      ).length;
    })
    .toBe(1);
  await chat.getByRole("button", { name: "Cancel response", exact: true }).click();
  await page.reload();
  await expect(chat.getByRole("log").getByText(text, { exact: true })).toBeVisible();
  await expect(composer).toHaveText("");
  const draft = await request.get(`/api/chats/${chatId}/draft`);
  expect(await draft.json()).toMatchObject({ text: "" });
});

// Readiness can change after the composer loaded. Exercise the error notice's own
// Settings event through the application shell, including the person's explicit click.
test("opens Models from a refused Chat turn only on request @smoke", async ({ page, request }) => {
  const chat = await openChat(page, request, "Model check needed");
  const refusal = {
    status: 400,
    json: { error: { code: "CONVERSATION_MODEL_NOT_READY", message: "Model check required" } },
  };
  await page.route("**/api/desktop/chat/stream", (route) => route.fulfill(refusal));
  await page.route("**/api/desktop/chat", (route) =>
    route.request().method() === "POST" ? route.fulfill(refusal) : route.continue(),
  );
  await send(chat, "Check the selected model.");
  const verify = chat.getByRole("button", { name: "Open model verification", exact: true });
  await expect(verify).toBeVisible();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(settings).toBeHidden();
  await verify.click();
  await expect(settings.getByRole("heading", { name: "Models" })).toBeVisible();
  await expect(settings.locator(`li[data-model-row="${E2E_CHAT_MODEL_ID}"]`)).toBeVisible();
});

test("waits calmly for a slow first token, then shows the slow model's speed", async ({
  page,
  request,
}) => {
  const chat = await openChat(page, request, "Slow gateway");
  const gauge = speedGauge(chat);
  await expect(gauge).toBeVisible();
  await expect(speedButton(chat)).toHaveAttribute(
    "aria-label",
    "Model speed. No answer measured yet.",
  );
  await keepHoverScreenshot(chat, "chat-gauge-rest-empty");
  await send(chat, "KEIKO_E2E_PACED delay=14000 cps=12 chars=360 Summarize the release notes.");
  const notice = chat.getByText("The model is answering slowly right now. Keiko keeps waiting.");
  await expect(notice).toBeVisible({ timeout: 13_000 });
  await expect(chat.locator("[data-model-wait='slow']")).toContainText(/waiting 1\d s/u);
  await expect(gauge).not.toHaveAttribute("data-level");
  await keepScreenshot(chat, "chat-slow-wait");
  await expect(gauge).toHaveAttribute("data-level", "slow", { timeout: 15_000 });
  await expect(speedButton(chat)).toHaveAttribute(
    "aria-label",
    /Slow, about (2\.[7-9]|3(\.[0-3])?) tokens per second\. First output of the measured step after 1[45](\.\d)? s/u,
  );
  await keepHoverScreenshot(chat, "chat-gauge-slow");
  await expect(notice).toBeHidden();
  // 12 characters a second are 3 tokens a second; the reading at rest is the answer's last one.
  await expect(gauge).not.toHaveAttribute("data-level", { timeout: 40_000 });
  await expect(gauge).toBeVisible();
  await expect(speedButton(chat)).toHaveAttribute(
    "aria-label",
    /Last measured speed: about (2\.9|3|3\.1) tokens per second/u,
  );
  await keepHoverScreenshot(chat, "chat-gauge-rest-last");
});

test("shows a fast model's speed in green", async ({ page, request }) => {
  const chat = await openChat(page, request, "Fast gateway");
  await send(chat, "KEIKO_E2E_PACED delay=300 cps=160 chars=2400 Describe the architecture.");
  const gauge = speedGauge(chat);
  await expect(gauge).toHaveAttribute("data-level", "fast", { timeout: 10_000 });
  await expect(speedButton(chat)).toHaveAttribute(
    "aria-label",
    /Fast, about (3[6-9]|4[0-4]) tokens per second/u,
  );
  await keepHoverScreenshot(chat, "chat-gauge-fast");
  await expect(gauge).not.toHaveAttribute("data-level", { timeout: 30_000 });
  await expect(speedButton(chat)).toHaveAttribute(
    "aria-label",
    /Last measured speed: about (3[89]|4[0-2]) tokens per second/u,
  );
});

test("shows a moderate model's speed in amber", async ({ page, request }) => {
  const chat = await openChat(page, request, "Moderate gateway");
  await send(chat, "KEIKO_E2E_PACED delay=300 cps=40 chars=900 Summarize the changes.");
  const gauge = speedGauge(chat);
  await expect(gauge).toHaveAttribute("data-level", "moderate", { timeout: 10_000 });
  await expect(speedButton(chat)).toHaveAttribute(
    "aria-label",
    /Moderate, about (9(\.\d)?|10(\.\d)?|11) tokens per second/u,
  );
  await keepHoverScreenshot(chat, "chat-gauge-moderate");
  await expect(gauge).not.toHaveAttribute("data-level", { timeout: 40_000 });
});

// Codex review 2026-12-12: the gauge measures the model's own progress, so one long paragraph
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
  const gauge = speedGauge(chat);
  await expect(gauge).toHaveAttribute("data-level", "fast", { timeout: 10_000 });
  await expect(chat.getByText("Keiko waits. Keiko waits.")).toHaveCount(0);
  await expect(gauge).not.toHaveAttribute("data-level", { timeout: 30_000 });
});

test("says at once that Keiko keeps trying while the gateway is overloaded @smoke", async ({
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
  await expect(speedGauge(chat)).not.toHaveAttribute("data-level");
  await keepScreenshot(chat, "chat-gateway-busy");
  // 80 characters a second are exactly 20 tokens a second, the green bound: either level is right.
  await expect(speedGauge(chat)).toHaveAttribute("data-level", /fast|moderate/u, {
    timeout: 20_000,
  });
  await expect(notice).toBeHidden();
  // The two busy answers count against the model. Only a finished answer clears them, and the next
  // spec shares this server and its breaker.
  await expect(chat.getByRole("button", { name: "Cancel response" })).toBeHidden({
    timeout: 20_000,
  });
});

// The Coding Workbench composer carries the same quiet gauge right of its model chip, grey at rest,
// with its explanation on hover (owner decision 2026-12-18, one look for Chat and Workbench).
test("shows the same speed gauge at rest in the Coding Workbench composer", async ({
  page,
  request,
}) => {
  // The server keeps the projects of earlier runs, so each run names its own.
  const name = `Workbench speed gauge ${String(test.info().repeatEachIndex)}.${String(test.info().retry)}`;
  const projectPath = await registerProject(request, name);
  await page.goto("/");
  await page.getByRole("button", { name: "Coding Workbench", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Coding Workbench", exact: true })).toBeVisible();
  // An unbound window shows Code setup. The composer belongs to the chosen repository.
  const workbench = page.getByRole("region", { name: "Coding Workbench", exact: true });
  await awaitInitialWorkspaceBinding(page, workbench, projectPath);
  await page.getByRole("combobox", { name: "Choose coding repository" }).click();
  await page
    .getByRole("listbox", { name: "Choose coding repository" })
    .getByText(name, { exact: true })
    .click();
  await expect(workbench.getByRole("textbox", { name: "Task instructions" })).toBeVisible();
  const gauge = workbench.locator("[data-model-speed]");
  await expect(gauge).toBeVisible();
  const rest = gauge.getByRole("button", {
    name: "Model speed. No answer measured yet.",
    exact: true,
  });
  await expect(rest).toBeVisible();
  await rest.hover();
  await expect(page.getByRole("tooltip")).toBeVisible();
});

// The gauge is a button that only shows its details. These are the ways to open and close it that
// hover and focus above do not cover.
test("closes the gauge details with Escape and keeps the focus on the gauge", async ({
  page,
  request,
}) => {
  const chat = await openChat(page, request, "Gauge keys");
  const button = speedButton(chat);
  const tip = page.getByRole("tooltip");
  await chat.getByRole("textbox", { name: "Chat message" }).focus();
  // A real key press, so the browser shows the gauge as keyboard focused.
  for (let step = 0; step < 30; step += 1) {
    if (await button.evaluate((node) => node === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  await expect(button).toBeFocused();
  await expect(tip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tip).toBeHidden();
  await expect(button).toBeFocused();
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true });

  test("opens the gauge details with a tap and closes them with a second tap", async ({
    page,
    request,
  }) => {
    const chat = await openChat(page, request, "Gauge touch");
    const tip = page.getByRole("tooltip");
    await speedButton(chat).tap();
    await expect(tip).toBeVisible();
    await speedButton(chat).tap();
    await expect(tip).toBeHidden();
  });

  test.describe("at phone width", () => {
    test.use({ viewport: { width: 390, height: 700 }, isMobile: true });

    // Emulated touch only; iOS Safari and Android devices are not covered by this journey.
    test("keeps the gauge details unclipped and closes them with a tap elsewhere", async ({
      page,
      request,
    }) => {
      const chat = await openChat(page, request, "Gauge phone", { x: 0, y: 0, w: 320, h: 480 });
      const tip = page.getByRole("tooltip");
      await speedButton(chat).tap();
      await expect(tip).toBeVisible();
      // Nothing covers or cuts the details: every corner of the box hits the tooltip itself.
      await expect
        .poll(() =>
          tip.evaluate((element) => {
            const box = element.getBoundingClientRect();
            return [
              [box.left + 6, box.top + 6],
              [box.right - 6, box.top + 6],
              [box.left + 6, box.bottom - 6],
              [box.right - 6, box.bottom - 6],
            ].every(([x = 0, y = 0]) => element.contains(document.elementFromPoint(x, y)));
          }),
        )
        .toBe(true);
      // The details may lie over the composer; the top bar is outside the gauge and its details.
      await page.getByRole("banner").tap({ position: { x: 4, y: 4 } });
      await expect(tip).toBeHidden();
    });
  });
});

test("keeps the gauge's needle apart from its track in forced colours", async ({
  page,
  request,
}) => {
  await page.emulateMedia({ forcedColors: "active" });
  const chat = await openChat(page, request, "Gauge forced colours");
  await expect(speedGauge(chat)).toBeVisible();
  const [track, , needle] = await speedGauge(chat)
    .locator("svg path")
    .evaluateAll((paths) => paths.map((path) => getComputedStyle(path).stroke));
  expect(needle).not.toBe("none");
  expect(needle).not.toBe(track);
});
