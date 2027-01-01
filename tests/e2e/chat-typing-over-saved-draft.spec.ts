// A saved draft that arrives while someone types must never take the place of the typed text. The
// draft answer is held in the page and let go by the keystroke itself, which is the earliest
// moment it can arrive.
import { expect, test } from "@playwright/test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const TITLE = "E2E typed over a draft";

interface HeldDraftWindow extends Window {
  keikoE2eHeldDrafts?: number;
  keikoE2eReleaseDrafts?: () => void;
}

test("text typed while the saved draft arrives stays in the Chat composer @smoke", async ({
  page,
  request,
}) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-typed-draft-")));
  try {
    const project = await request.post("/api/projects", {
      headers: MUTATION_HEADERS,
      data: { path: root, name: "Keiko typed draft E2E" },
    });
    expect(project.ok()).toBe(true);
    const created = await request.post("/api/chats", {
      headers: MUTATION_HEADERS,
      data: { projectPath: root, title: TITLE, selectedModel: "e2e-chat-model" },
    });
    expect(created.status()).toBe(201);
    const { chat } = (await created.json()) as { chat: { id: string } };
    await page.addInitScript(
      ({ argument: chatWindow, storageKeys }) => {
        window.localStorage.setItem("keiko.locale", "en");
        window.localStorage.setItem(storageKeys.workspace, JSON.stringify([chatWindow]));
        window.localStorage.removeItem(storageKeys.connections);
      },
      await workspaceStorageArgs(page, {
        id: "e2e-typed-draft-window",
        type: "chat",
        x: 40,
        y: 48,
        w: 900,
        h: 600,
        z: 10,
        cfg: { chatId: chat.id, title: TITLE },
        max: true,
      }),
    );
    await page.goto("/");
    const message = page.getByRole("textbox", { name: "Chat message" });
    const saved = page.waitForResponse(
      (response) => response.url().endsWith("/draft") && response.request().method() === "PUT",
    );
    await message.fill("old draft");
    expect((await saved).ok()).toBe(true);

    await page.addInitScript(() => {
      const held = window as HeldDraftWindow;
      const fetched = window.fetch.bind(window);
      const gate = new Promise<void>((resolve) => (held.keikoE2eReleaseDrafts = resolve));
      window.fetch = async (input, init): Promise<Response> => {
        const response = await fetched(input, init);
        const url = input instanceof Request ? input.url : String(input);
        if (!url.endsWith("/draft") || (init?.method ?? "GET") !== "GET") return response;
        const body = await response.text();
        held.keikoE2eHeldDrafts = (held.keikoE2eHeldDrafts ?? 0) + 1;
        await gate;
        return new Response(body, { status: response.status, headers: response.headers });
      };
    });
    await page.goto("/");
    await message.click();
    await page.waitForFunction(() => ((window as HeldDraftWindow).keikoE2eHeldDrafts ?? 0) > 0);
    await message.evaluate((element) => {
      const release = (): void => (window as HeldDraftWindow).keikoE2eReleaseDrafts?.();
      element.addEventListener("input", release, { once: true });
    });
    const joined = page.waitForResponse(
      (response) => response.url().endsWith("/draft") && response.request().method() === "PUT",
    );
    await page.keyboard.insertText("typed text");
    // A first read adds the older text at the next save. The live edit stays in the joined draft.
    expect((await joined).ok()).toBe(true);
    await expect.poll(() => message.innerText()).toBe("old draft\n\ntyped text");
    await page.reload();
    await page.evaluate(() => (window as HeldDraftWindow).keikoE2eReleaseDrafts?.());
    await expect.poll(() => message.innerText()).toBe("old draft\n\ntyped text");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
