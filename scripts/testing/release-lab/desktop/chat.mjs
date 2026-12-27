import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { workspaceStorageArgs } from "../../../lib/workspace-storage-fixture.mjs";
import {
  activateChatModel,
  E2E_CHAT_MODEL_ID,
} from "../../../../tests/e2e/support/chat-model-activation.ts";
import { clickWindowChromeButton } from "../../../../tests/e2e/support/window-chrome.ts";
import { check } from "./proof.mjs";

export async function assertTheme(page, theme) {
  check((await page.locator("html").getAttribute("data-theme")) === theme, "desktop-theme");
}

export async function navigateSettings(page) {
  // The old tab can bring back the Settings window that was open during the update.
  const rail = page.getByRole("button", { name: "Settings", exact: true });
  if ((await rail.getAttribute("aria-pressed")) !== "true") await rail.click();
  const settings = page.getByRole("region", { name: /^Settings/u });
  await expect(rail).toHaveAttribute("aria-pressed", "true");
  await settings.getByRole("heading", { name: "Connection" }).waitFor();
  await settings.getByRole("button", { name: "Close Settings window" }).click();
  await settings.waitFor({ state: "hidden" });
}

async function createChat(request, projectPath, title) {
  const headers = { "X-Keiko-CSRF": "1" };
  const project = await request.post("/api/projects", {
    headers,
    data: { path: projectPath, name: title },
  });
  check(project.ok(), "desktop-project");
  const response = await request.post("/api/chats", {
    headers,
    data: { projectPath, title, selectedModel: E2E_CHAT_MODEL_ID },
  });
  check(response.status() === 201, "desktop-chat");
  const { chat } = await response.json();
  check(typeof chat.id === "string" && chat.id.length > 0, "desktop-chat-id");
  return chat.id;
}

export async function readLayout(page, key) {
  return page.evaluate((name) => JSON.parse(globalThis.localStorage.getItem(name) ?? "[]"), key);
}

function arrangement({ chatId, title, label, projectPath, includeFiles }) {
  const windows = [
    {
      id: "chat-" + label,
      type: "chat",
      x: label === "B" ? 166 : 36,
      y: 48,
      w: 775,
      h: 680,
      z: 2,
      cfg: { chatId, title },
      max: false,
    },
  ];
  if (includeFiles)
    windows.push({
      id: "files-" + label,
      type: "files",
      x: 810,
      y: label === "B" ? 180 : 30,
      w: 410,
      h: 600,
      z: 1,
      cfg: { root: projectPath },
      max: false,
    });
  return windows;
}

// The one-time arrangement is removed before any reload. Saving a later full-screen
// change and re-observing it is a separate production UI operation.
export async function arrangeChat(page, root, label, theme, includeFiles = false) {
  const path = join(root, "project-" + label);
  mkdirSync(path, { mode: 0o700 });
  const projectPath = realpathSync(path);
  writeFileSync(join(projectPath, "README.md"), "# Desktop release lab\n");
  if (!includeFiles) await activateChatModel(page.request);
  const title = "Desktop " + label;
  const chatId = await createChat(page.request, projectPath, title);
  const windows = arrangement({ chatId, title, label, projectPath, includeFiles });
  const { storageKeys } = await workspaceStorageArgs(page, null);
  const init = await page.addInitScript(
    ({ key, value }) => {
      globalThis.localStorage.setItem(key, JSON.stringify(value));
    },
    { key: storageKeys.workspace, value: windows },
  );
  await page.goto("/");
  await init.dispose();
  const frame = page.locator(`[data-window-id="chat-${label}"]`);
  await frame.getByRole("textbox", { name: "Chat message" }).waitFor();
  await assertTheme(page, theme);
  await clickWindowChromeButton(frame, "Full screen Chat window");
  await expect
    .poll(async () =>
      (await readLayout(page, storageKeys.workspace)).some(
        (item) => item.cfg.chatId === chatId && item.max === true,
      ),
    )
    .toBe(true);
  return { frame, title, projectPath, chatId, key: storageKeys.workspace };
}

export async function send(frame, prompt) {
  await frame.getByRole("textbox", { name: "Chat message" }).fill(prompt);
  await frame.getByRole("button", { name: "Send message" }).click();
}
