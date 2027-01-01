import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatConnectedScope } from "@oscharko-dev/keiko-contracts/bff-wire";
import { connectedScopeFingerprint } from "../../packages/keiko-ui/src/app/components/desktop/hooks/workspaceScopeIdentity.js";
import { activateChatModel } from "./support/chat-model-activation.js";

const HEADERS = { "X-Keiko-CSRF": "1" };
const fixtureRoots: string[] = [];
test.use({ viewport: { width: 1800, height: 1000 } });
test.beforeEach(async ({ request }): Promise<void> => {
  await activateChatModel(request);
});
test.afterEach(() => {
  for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface ScopeChat {
  readonly id: string;
  readonly title: string;
  readonly connectedScopes: readonly ChatConnectedScope[];
}

async function createScopeChat(request: APIRequestContext): Promise<{
  readonly root: string;
  readonly chat: ScopeChat;
}> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-scope-")));
  fixtureRoots.push(root);
  mkdirSync(join(root, "docs"));
  writeFileSync(join(root, "docs", "guide.ts"), "export const first = true;\n");
  writeFileSync(join(root, "docs", "other.ts"), "export const second = true;\n");
  const project = await request.post("/api/projects", {
    headers: HEADERS,
    data: { path: root, name: "Connected scope smoke" },
  });
  expect(project.ok(), await project.text()).toBe(true);
  const created = await request.post("/api/chats", {
    headers: HEADERS,
    data: { projectPath: root, title: "Scope narrowing", selectedModel: "e2e-chat-model" },
  });
  expect(created.status(), await created.text()).toBe(201);
  const { chat } = (await created.json()) as { readonly chat: ScopeChat };
  const scope: ChatConnectedScope = {
    kind: "workspace-root",
    root,
    relativePaths: [],
    connectedAtMs: 1,
  };
  const bound = await request.patch(`/api/chats?id=${encodeURIComponent(chat.id)}`, {
    headers: HEADERS,
    data: { connectedScopes: [scope] },
  });
  expect(bound.ok(), await bound.text()).toBe(true);
  return { root, chat: ((await bound.json()) as { readonly chat: ScopeChat }).chat };
}

async function seedConnectedWindows(
  page: Page,
  root: string,
  chat: ScopeChat,
  chatSize = { width: 780, height: 820 },
): Promise<void> {
  const scope = chat.connectedScopes[0];
  if (scope === undefined) throw new TypeError("Missing acknowledged fixture scope");
  const fingerprint = connectedScopeFingerprint(scope);
  await page.addInitScript(
    ({ argument: { root, chat, fingerprint, chatSize }, storageKeys }) => {
      if (localStorage.getItem(storageKeys.workspace) !== null) return;
      localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "scope-files",
            type: "files",
            x: 24,
            y: 32,
            w: 550,
            h: 820,
            z: 10,
            cfg: { root, rootBinding: "coding-repository" },
            max: false,
          },
          {
            id: "scope-chat",
            type: "chat",
            x: 980,
            y: 32,
            w: chatSize.width,
            h: chatSize.height,
            z: 11,
            cfg: { chatId: chat.id, title: chat.title, keepFilesFolder: true },
            max: false,
          },
        ]),
      );
      localStorage.setItem(
        storageKeys.connections,
        JSON.stringify([
          {
            id: "scope-edge",
            a: "scope-files",
            b: "scope-chat",
            boundChatWindowId: "scope-chat",
            boundScopeElided: true,
            boundScopeFingerprint: fingerprint,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { root, chat, fingerprint, chatSize }),
  );
}

function scopeViews(page: Page): {
  readonly files: ReturnType<Page["getByRole"]>;
  readonly chatWindow: ReturnType<Page["getByRole"]>;
  readonly pill: ReturnType<Page["locator"]>;
} {
  // A file opened from Files shows in the modal viewer, which makes the rest of the workspace inert
  // and hidden from assistive technology; the scope these views prove stays rendered behind it.
  const chatWindow = page.getByRole("region", {
    name: "Chat — Scope narrowing",
    includeHidden: true,
  });
  return {
    files: page.getByRole("region", { name: /^(?:Files|Dateien) — /u, includeHidden: true }),
    chatWindow,
    pill: chatWindow.locator("[data-source-trigger]"),
  };
}

// Refuses every read, and with `signedOut` the sign-in repair too, until the returned call.
async function lockSession(page: Page, signedOut: boolean): Promise<() => void> {
  let locked = true;
  const refusal = { error: { code: "BROWSER_SESSION_REQUIRED", message: "x" } };
  await page.route(/\/api\/(?:files|chats|skills)/u, (route) =>
    locked && route.request().method() === "GET"
      ? route.fulfill({ status: 401, json: refusal })
      : route.fallback(),
  );
  if (signedOut)
    await page.route(/\/app-session\/local-session/u, (route) =>
      locked ? route.fulfill({ status: 401, json: refusal }) : route.fallback(),
    );
  return (): void => {
    locked = false;
  };
}

for (const [name, signedOut] of [
  ["its session returns", false],
  ["a sign-in in another tab", true],
] as const) {
  test(`@smoke a window fills without a reload after ${name}`, async ({ page, request }) => {
    const fixture = await createScopeChat(request);
    await seedConnectedWindows(page, fixture.root, fixture.chat);
    const unlock = await lockSession(page, signedOut);
    await page.goto("/");
    const { files, chatWindow } = scopeViews(page);
    await expect(
      files.getByRole("button", { name: /^(?:Connect browser|Browser verbinden)$/u }),
    ).toBeVisible();
    // A reload would drop the mark.
    await page.evaluate(() => {
      document.documentElement.setAttribute("data-same-page", "");
    });
    unlock();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(files.locator('.tr-dir-enter[data-path="docs"]')).toBeVisible();
    await expect(chatWindow.getByRole("textbox")).toBeVisible();
    await expect(chatWindow.locator("[data-source-trigger]")).toHaveText(/Folder:|Ordner:/u);
    await expect(page.locator("html[data-same-page]")).toBeAttached();
  });
}

test("@smoke a window fills when the person returns while its session is still being repaired", async ({
  page,
  request,
}) => {
  const fixture = await createScopeChat(request);
  await seedConnectedWindows(page, fixture.root, fixture.chat);
  const refusal = { error: { code: "BROWSER_SESSION_REQUIRED", message: "x" } };
  let filesLocked = true;
  let podsLocked = false;
  let returned = false;
  await page.route("**/api/files/tree*", (route) =>
    filesLocked ? route.fulfill({ status: 401, json: refusal }) : route.fallback(),
  );
  await page.route("**/api/local-knowledge/capsules*", (route) =>
    podsLocked && route.request().method() === "GET"
      ? route.fulfill({ status: 401, json: refusal })
      : route.fallback(),
  );
  await page.route(/\/app-session\/local-session/u, async (route) => {
    if (podsLocked) {
      filesLocked = false;
      podsLocked = false;
      // The repair for the other window is under way when the person comes back.
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      returned = true;
    }
    await route.fallback();
  });
  await page.goto("/");
  const { files, chatWindow } = scopeViews(page);
  await expect(chatWindow.locator("[data-source-trigger]")).toHaveText(/Folder:|Ordner:/u);
  await expect(
    files.getByRole("button", { name: /^(?:Connect browser|Browser verbinden)$/u }),
  ).toBeVisible();
  // Another window's read is refused as well and starts the repair.
  podsLocked = true;
  await page.getByRole("button", { name: "Knowledge Pods", exact: true }).click();
  await expect.poll(() => returned).toBe(true);
  await expect(files.locator('.tr-dir-enter[data-path="docs"]')).toBeVisible();
});
