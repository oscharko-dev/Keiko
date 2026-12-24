import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

const CSRF = { "X-Keiko-CSRF": "1" };
const PICTURE = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC",
  "base64",
);

let root = "";
test.beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-files-")));
});
test.afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function createChat(request: APIRequestContext): Promise<string> {
  await activateChatModel(request);
  await request.post("/api/projects", { headers: CSRF, data: { path: root, name: "Files" } });
  const response = await request.post("/api/chats", {
    headers: CSRF,
    data: { projectPath: root, title: "Files", selectedModel: E2E_CHAT_MODEL_ID },
  });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { chat: { id: string } }).chat.id;
}

async function openChat(page: Page, chatId: string): Promise<void> {
  await page.addInitScript(
    ({ argument, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "files-chat",
            type: "chat",
            x: 64,
            y: 40,
            w: 900,
            h: 560,
            z: 10,
            cfg: { chatId: argument.chatId, title: "Files" },
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { chatId }),
  );
}

async function painted(picture: Locator): Promise<void> {
  await expect(picture).toBeVisible();
  await expect
    .poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0);
}

test("a file looks the same before and after it is sent, and a picture opens large @smoke", async ({
  page,
  request,
}) => {
  const refused: string[] = [];
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) refused.push(message.text());
  });
  await openChat(page, await createChat(request));
  const answer = await page.goto("/");
  // The journey proves nothing under the relaxed policy of the development server.
  expect(answer?.headers()["content-security-policy"]).toContain("default-src 'none'");

  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles([
      { name: "Umsatz.png", mimeType: "image/png", buffer: PICTURE },
      { name: "format.js", mimeType: "text/javascript", buffer: Buffer.from("let a = 1;\n") },
    ]);
  const attached = page.getByRole("list", { name: "Attached files" });
  await painted(attached.locator("img"));
  await expect(attached.getByText("JavaScript · 11 B")).toBeVisible();

  await page.getByRole("textbox", { name: "Chat message" }).fill("What is this?");
  await page.keyboard.press("Enter");
  const sent = page.getByRole("group", { name: "Sent with this message" });
  await painted(sent.locator("img"));
  await expect(attached).toHaveCount(0);
  await expect(page.getByText("KEIKO_E2E_STREAM_OK")).toBeVisible();

  // A new page has no preview of its own: the picture comes from the server.
  await page.reload();
  await painted(sent.locator("img"));
  await expect(sent.locator("img")).toHaveAttribute("src");
  expect(await sent.locator("img").getAttribute("src")).toContain("/api/desktop/chat/images?");
  await expect(sent.getByText("JavaScript · 11 B")).toBeVisible();

  await sent.getByRole("button", { name: "Open Umsatz.png large" }).click();
  const viewer = page.getByRole("dialog", { name: /Umsatz\.png/u });
  await painted(viewer.getByRole("img", { name: "Umsatz.png" }));
  await expect(viewer.getByText("Image · 10 × 10", { exact: false })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await expect(sent.getByRole("button")).toBeFocused();
  expect(refused).toEqual([]);
});
