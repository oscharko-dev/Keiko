import { cleanChatProjects } from "./support/chat-project-cleanup.js";
import { directStreamSlotNames } from "../../packages/keiko-ui/src/lib/browser-stream-slots.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import { editorModifier, selectAllInEditor } from "./support/editor-chord.js";
import { editorM11PairingFragment } from "./support/editor-m11-app-session.js";
import { refuseLostSessionReads } from "./support/lost-browser-session.js";
import { runAxe, formatViolations } from "./support/axe.js";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import {
  expectCentredButtonIcons,
  expectComposerControlsToFit,
  pressComposerEntry,
} from "./support/chat-composer.js";

// GEN-TEST-RELEASE-GATE-002 / GEN-TEST-E2E-006 — the ONLY CI browser gate never sent a chat message:
// the central product flow (composer -> POST /api/desktop/chat/stream -> BFF -> gateway -> provider
// SSE -> streamed token render -> persistence) had ZERO end-to-end coverage, and the e2e fixture
// made it impossible by pointing the model at https://provider.invalid. This spec closes that gap.
// playwright.config.ts starts a deterministic loopback provider (tests/e2e/support/model-mock-server.mjs)
// and repoints the runtime config's baseUrl at it, so a REAL send reaches a real gateway + a real
// (deterministic) provider and we can assert both the streamed render AND server-side persistence.

const CHAT_MODEL_ID = E2E_CHAT_MODEL_ID;
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
// Must match tests/e2e/support/model-mock-server.mjs REPLY_MARKER exactly.
const REPLY_MARKER = "KEIKO_E2E_STREAM_OK";
const tempProjects: string[] = [];
const updateLoopErrors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page, request }): Promise<void> => {
  await activateChatModel(request);
  const errors: string[] = [];
  updateLoopErrors.set(page, errors);
  page.on("console", (message): void => {
    if (message.type() === "error" && message.text().includes("Maximum update depth exceeded")) {
      errors.push("Maximum update depth exceeded");
    }
  });
});

test.afterEach(({ page }): void => {
  expect(updateLoopErrors.get(page)).toEqual([]);
});

// The desktop shell does not scroll; a floating chat window's composer + send button must fit inside
// the viewport for Playwright to click them. Give the page enough height for the seeded window.
test.use({ viewport: { width: 1280, height: 960 } });

interface ChatResponse {
  readonly chat: { readonly id: string; readonly title: string };
}

function createProjectFixture(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-e2e-chatsend-")));
  tempProjects.push(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Keiko chat-send smoke fixture\n", "utf8");
  return root;
}

async function ensureProject(request: APIRequestContext, projectPath: string): Promise<void> {
  const response = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: projectPath, name: "Keiko chat-send E2E" },
  });
  if (!response.ok()) {
    throw new Error(
      `Project setup failed (${String(response.status())}): ${await response.text()}`,
    );
  }
}

async function createChat(
  request: APIRequestContext,
  title = "E2E chat send",
): Promise<{ chat: ChatResponse["chat"]; projectPath: string }> {
  const projectPath = createProjectFixture();
  await ensureProject(request, projectPath);
  const create = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title, selectedModel: CHAT_MODEL_ID },
  });
  expect(create.status(), await create.text().catch(() => "")).toBe(201);
  const created = (await create.json()) as ChatResponse;
  return { chat: created.chat, projectPath };
}

async function seedChatWindow(page: Page, chat: ChatResponse["chat"]): Promise<void> {
  await page.addInitScript(
    ({ argument: { chatId, title }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "e2e-chat-window",
            type: "chat",
            x: 64,
            y: 40,
            w: 900,
            h: Math.min(760, Math.max(400, window.innerHeight - 230)),
            z: 10,
            cfg: { chatId, title },
            max: false,
          },
        ]),
      );
      window.localStorage.removeItem(storageKeys.connections);
    },
    await workspaceStorageArgs(page, { chatId: chat.id, title: chat.title }),
  );
}

// This server outlives the browser context. Retire the registered project before removing
// its directory so the next New Chat cannot open a missing workspace.
test.afterEach(async ({ request }): Promise<void> => {
  await cleanChatProjects(
    tempProjects.splice(0),
    async (root) => {
      const removed = await request.delete("/api/projects", {
        params: { path: root },
        headers: { ...MUTATION_HEADERS, "Content-Type": "application/json" },
      });
      expect(removed.status(), await removed.text()).toBe(204);
    },
    (root) => {
      rmSync(root, { recursive: true, force: true });
    },
  );
});

async function connectedReadMetadataChat(request: APIRequestContext): Promise<{
  readonly chat: ChatResponse["chat"];
  readonly projectPath: string;
}> {
  const projectPath = createProjectFixture();
  mkdirSync(join(projectPath, "src"));
  writeFileSync(
    join(projectPath, "src/read.ts"),
    'export const readMarker = "KEIKO_E2E_READ_METADATA";\n',
  );
  writeFileSync(join(projectPath, "src/cited.ts"), "export const citedMarker = true;\n");
  writeFileSync(join(projectPath, "src/excluded.ts"), "x".repeat(4 * 1024 * 1024));
  await ensureProject(request, projectPath);
  const created = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title: "Read metadata", selectedModel: CHAT_MODEL_ID },
  });
  expect(created.status()).toBe(201);
  const { chat } = (await created.json()) as ChatResponse;
  const bound = await request.patch(`/api/chats?id=${encodeURIComponent(chat.id)}`, {
    headers: MUTATION_HEADERS,
    data: {
      connectedScopes: [
        {
          kind: "files",
          relativePaths: ["src/read.ts", "src/cited.ts", "src/excluded.ts"],
          connectedAtMs: 1,
        },
      ],
    },
  });
  expect(bound.ok()).toBe(true);
  return { chat, projectPath };
}

async function persistedEvidenceRunId(
  request: APIRequestContext,
  chatId: string,
  projectPath: string,
): Promise<string> {
  const params = new URLSearchParams({ chatId, projectPath });
  let evidenceRunId = "";
  await expect(async () => {
    const response = await request.get(`/api/chats/messages?${params.toString()}`);
    expect(response.ok()).toBe(true);
    const { messages } = (await response.json()) as {
      readonly messages: readonly {
        readonly groundedAnswer?: { readonly evidenceRunId?: string };
      }[];
    };
    evidenceRunId = messages.at(-1)?.groundedAnswer?.evidenceRunId ?? "";
    expect(evidenceRunId).not.toBe("");
  }).toPass({ timeout: 15_000 });
  return evidenceRunId;
}

async function askReadMetadata(
  page: Page,
  request: APIRequestContext,
): Promise<ReturnType<Page["getByRole"]>> {
  const { chat, projectPath } = await connectedReadMetadataChat(request);
  await seedChatWindow(page, chat);
  await page.goto("/");
  const window = page.getByRole("region", { name: "Chat — Read metadata" });
  await window
    .getByRole("textbox", { name: "Chat message" })
    .fill(
      "Which supplied files are src/read.ts and src/cited.ts? Include src/excluded.ts if available.",
    );
  const response = page.waitForResponse(
    (reply) =>
      reply.url().endsWith("/api/chats/messages/grounded") && reply.request().method() === "POST",
  );
  await window.getByRole("button", { name: "Send message" }).click();
  // The page's own stream carries the answer; the turn's request is only accepted (chat-turn-page).
  expect((await response).status()).toBe(202);
  const evidenceRunId = await persistedEvidenceRunId(request, chat.id, projectPath);
  const manifest = await request.get(`/api/evidence/${encodeURIComponent(evidenceRunId)}`);
  expect(manifest.ok()).toBe(true);
  const audit = (await manifest.json()) as {
    readonly manifest: {
      readonly connectedContext: {
        readonly files: readonly { readonly scopePath: string }[];
        readonly omitted: readonly { readonly scopePath: string; readonly reason: string }[];
      };
    };
  };
  expect(audit.manifest.connectedContext.files.map((file) => file.scopePath)).toEqual(
    expect.arrayContaining(["src/read.ts", "src/cited.ts"]),
  );
  expect(audit.manifest.connectedContext.omitted).toContainEqual(
    expect.objectContaining({ scopePath: "src/excluded.ts", reason: "size-exceeded" }),
  );
  return window;
}

test("shows native persisted uncited reads before opening evidence and after reload @smoke", async ({
  page,
  request,
}) => {
  const window = await askReadMetadata(page, request);
  await expect(
    window.getByRole("button", { name: /Open src\/read.ts.*Read, not cited/ }),
  ).toBeVisible();
  await expect(
    window.locator("details.grounded-evidence-disclosure:not(.ctx-status)"),
  ).not.toHaveAttribute("open");
  await expect(window.getByRole("table")).toHaveCount(0);
  await page.reload();
  await expect(
    window.getByRole("button", { name: /Open src\/read.ts.*Read, not cited/ }),
  ).toBeVisible();
  await expect(window.getByRole("table")).toHaveCount(0);
});

test("retains native cited and genuinely size-excluded read states @smoke", async ({
  page,
  request,
}) => {
  const window = await askReadMetadata(page, request);
  await expect(
    window.getByRole("button", { name: /Open src\/cited.ts.*Cited evidence/ }).first(),
  ).toBeVisible();
  await expect(
    window.getByRole("button", { name: /Open src\/excluded.ts.*Not read/ }),
  ).toBeVisible();
  await expect(window.getByRole("table")).toHaveCount(0);
});

test("sends a chat message and streams a persisted assistant reply @smoke", async ({
  page,
  request,
}) => {
  const { chat, projectPath } = await createChat(request);
  await seedChatWindow(page, chat);

  await page.goto("/");
  const chatWindow = page.getByRole("region", { name: "Chat — E2E chat send" });
  await expect(chatWindow).toBeVisible();
  const composer = chatWindow.getByRole("textbox", { name: "Chat message" });
  await expect(composer).toBeVisible();
  await composer.click();
  await composer.fill("Ping the deterministic provider");
  const sendButton = chatWindow.getByRole("button", { name: "Send message" });
  // Relocated pin (0.3.12, tri-state readiness — the customer restart incident): once a person
  // has activated the model in Settings > Models (ADR-0171 D2, amended 2026-11-16; the beforeEach
  // sends that same explicit check), the very first send needs no reload and no second check. The
  // send button is usable immediately, and this journey proves the whole path in a real browser.
  await expect(sendButton).toBeEnabled();

  await sendButton.click();

  // The user's message echoes into the transcript immediately, and the assistant reply arrives as
  // streamed SSE deltas. Asserting the deterministic marker renders proves the WHOLE path worked:
  // composer -> /api/desktop/chat/stream -> gateway -> loopback provider -> streamed render.
  await expect(chatWindow.getByText("Ping the deterministic provider")).toBeVisible();
  await expect(chatWindow.getByText(new RegExp(REPLY_MARKER))).toBeVisible({ timeout: 30_000 });

  // Persistence: the server must have stored the assistant turn (not just painted it client-side).
  // Read it back through the messages API — a stream that renders but never persists (the exact
  // buffered-disconnect / phantom-persist failure class W3/W8 flagged) fails HERE, not on render.
  await expect
    .poll(
      async () => {
        const params = new URLSearchParams({ chatId: chat.id, projectPath });
        const res = await request.get(`/api/chats/messages?${params.toString()}`);
        if (!res.ok()) return `HTTP ${String(res.status())}`;
        return await res.text();
      },
      { timeout: 15_000 },
    )
    .toContain(REPLY_MARKER);

  // And it survives a reload (re-hydrated from the store, not from in-memory client state).
  await page.goto("/");
  const reopened = page.getByRole("region", { name: "Chat — E2E chat send" });
  await expect(reopened.getByText(new RegExp(REPLY_MARKER))).toBeVisible({ timeout: 30_000 });
});

// Hold all real origin slots from another tab, so the Chat never reaches the provider until
// the tab closes. No sleep or provider delay decides which side of admission Stop reaches.
async function occupyStreamSlots(page: Page): Promise<Page> {
  const holder = await page.context().newPage();
  await holder.goto("/api/health");
  await holder.evaluate(async (slots) => {
    const hold = (name: string): Promise<void> =>
      new Promise<void>((ready, reject) => {
        void navigator.locks
          .request(name, () => {
            ready();
            return new Promise<void>(() => undefined);
          })
          .catch(reject);
      });
    await Promise.all(slots.map(hold));
  }, directStreamSlotNames());
  await page.bringToFront();
  return holder;
}

test("Stop returns a queued Chat question to the saved draft and leaves no transcript row @smoke", async ({
  page,
  request,
}) => {
  const holder = await occupyStreamSlots(page);
  const fixture = await openFixtureComposer(page, request);
  const composer = page.getByRole("textbox", { name: "Chat message" });
  const send = page.getByRole("button", { name: "Send message" });
  const first = "First question waiting for a connection";
  const draftUrl = "/api/chats/" + fixture.chat.id + "/draft";
  let sent = 0;
  page.on("request", (outgoing) => {
    if (outgoing.url().endsWith("/api/desktop/chat/stream")) sent += 1;
  });
  await composer.fill(first);
  await expect
    .poll(async () => ((await (await request.get(draftUrl)).json()) as { text: string }).text)
    .toBe(first);
  await send.click();
  await expect(page.getByRole("log").getByText(first, { exact: true })).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(async (slots) => {
        const { pending } = await navigator.locks.query();
        return slots.every((name) => pending?.some((lock) => lock.name === name));
      }, directStreamSlotNames()),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Cancel response", exact: true }).click();
  await expect(page.getByRole("log").getByText(first, { exact: true })).toHaveCount(0);
  await expect(composer).toHaveText(first);
  await holder.close();
  expect(sent).toBe(0);
  await page.reload();
  await expect(composer).toHaveText(first);
  const next = "Now send a different question";
  await composer.fill(next);
  await send.click();
  await expectStoredPrompt(request, fixture, next);
  await expect(page.getByText(new RegExp(REPLY_MARKER))).toBeVisible();
  await expect(page.getByRole("log").getByText(first, { exact: true })).toHaveCount(0);
  expect(sent).toBe(1);
});

test("preserves typed SQL, globs, arithmetic and inline code in the persisted prompt @smoke", async ({
  page,
  request,
}) => {
  const { chat, projectPath } = await openFixtureComposer(page, request);
  const composer = page.getByRole("textbox", { name: "Chat message" });
  const source =
    "SELECT * FROM t WHERE a * b > 3; 2 * 3 * 4; rm -rf **/node_modules and **/dist; delete *.js and *.ts; `a * b * c`; `*literal*`";
  await composer.pressSequentially(source);
  await page.getByRole("button", { name: "Send message" }).click();
  const params = new URLSearchParams({ chatId: chat.id, projectPath });
  await expect
    .poll(async () => {
      const response = await request.get(`/api/chats/messages?${params.toString()}`);
      const body = (await response.json()) as { messages: { role: string; content: string }[] };
      return body.messages.find((message) => message.role === "user")?.content;
    })
    .toBe(source);
});

test("submits the live Composer text with Enter and clears the draft @smoke", async ({
  page,
  request,
}): Promise<void> => {
  const { chat, projectPath } = await openFixtureComposer(page, request);
  const composer = page.getByRole("textbox", { name: "Chat message" });
  const source = "Immediate Enter send preserves every character.";
  await composer.fill(source);
  // Enter sends once the composer is ready, exactly when the Send button is: while the skill
  // selection still loads, both wait (a press in that window was the Firefox flake).
  await expect(page.getByRole("button", { name: "Send message" })).not.toHaveAttribute(
    "aria-disabled",
    "true",
  );
  await composer.press("Enter");
  const params = new URLSearchParams({ chatId: chat.id, projectPath });
  await expect
    .poll(async () => {
      const response = await request.get(`/api/chats/messages?${params.toString()}`);
      const body = (await response.json()) as { messages: { role: string; content: string }[] };
      return body.messages.find((message) => message.role === "user")?.content;
    })
    .toBe(source);
  await expect(composer).toBeEmpty();
});

async function clearFixtureComposer(page: Page): Promise<void> {
  const composer = page.getByRole("textbox", { name: "Chat message" });
  await composer.press("ControlOrMeta+A");
  await composer.press("Backspace");
  await expect(composer).toHaveText("");
}

test("keeps a long private skill preview keyboard-scrollable and accessible @smoke", async ({
  page,
  request,
}) => {
  await page.addInitScript({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  await openFixtureComposer(page, request);
  await page.goto(`/${editorM11PairingFragment("skill-preview-keyboard")}`);
  await pressComposerEntry(page.locator("body"), "skill");
  const dialog = page.getByRole("dialog", { name: "Skills", exact: true });
  const body = "# Long synthetic method\n\n" + "Review the next boundary.\n\n".repeat(60);
  const upload = dialog.getByLabel("Import", { exact: true });
  await expect(upload).toBeEnabled();
  const chooser = page.waitForEvent("filechooser");
  await dialog.getByText("Import", { exact: true }).click();
  await (
    await chooser
  ).setFiles({
    name: "long-synthetic.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(body),
  });
  await expect(
    dialog.getByRole("heading", { name: "Long synthetic method", level: 3 }),
  ).toBeVisible();
  const content = dialog.getByRole("textbox", { name: "Long synthetic method" });
  await expect(content).toBeVisible();
  await content.focus();
  await expect(content).toBeFocused();
  await content.press("PageDown");
  // The editable document is the focus target; its parent page is the scroll container.
  await expect
    .poll(() => content.evaluate((element) => element.parentElement?.scrollTop ?? 0))
    .toBeGreaterThan(0);
  const violations = await runAxe(page, "dialog");
  expect(violations, formatViolations(violations)).toEqual([]);
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete skill", exact: true }).click();
  await expect(content).toHaveCount(0);
});

async function uploadAndSelectBoundarySkill(page: Page): Promise<void> {
  const dialog = page.getByRole("dialog", { name: "Skills", exact: true });
  await expect(dialog).toBeVisible();
  const inset = await dialog.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return Math.min(box.left, box.top, innerWidth - box.right, innerHeight - box.bottom);
  });
  expect(inset).toBeGreaterThanOrEqual(32);
  await expect(dialog.getByRole("button", { name: "New skill", exact: true })).toHaveCount(1);
  const body = readFileSync(new URL("./fixtures/private-markdown-skill.md", import.meta.url));
  await expect(dialog.getByLabel("Import", { exact: true })).toBeEnabled();
  const chooser = page.waitForEvent("filechooser");
  await dialog.getByText("Import", { exact: true }).click();
  await (await chooser).setFiles({ name: "synthetic.md", mimeType: "text/markdown", buffer: body });
  await expect(
    dialog.getByRole("heading", { name: "Synthetic boundary method", level: 3 }),
  ).toBeVisible();
  const selection = dialog
    .getByRole("listitem")
    .filter({ hasText: "Synthetic boundary method" })
    .getByRole("button", { name: "Use in this chat", exact: true });
  await expect(selection).toBeVisible();
  await expectCentredButtonIcons(page);
  await selection.click();
  await expect(dialog.getByRole("button", { name: "Active in this chat" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close skills" }).click();
}

test("restores an open private skill dialog after same-document launcher pairing @smoke", async ({
  page,
  request,
}) => {
  await openFixtureComposer(page, request);
  const composer = page.getByRole("textbox", { name: "Chat message" });
  const draft = "Review this synthetic reading after restoring the session.";
  await composer.fill(draft);
  // The window lost its session (a restarted Keiko): private skill reads meet the ingress refusal
  // and the browser inventory names no connected browser until the launcher pairs it again.
  const restoreSession = await refuseLostSessionReads(page, [
    /\/api\/chats\/[^/]+\/skill(?:\?.*)?$/u,
    /\/api\/skills(?:\?.*)?$/u,
  ]);
  const inventory = "**/api/coding-workbench/app-session/browser";
  await page.route(inventory, (route) => route.fulfill({ json: { state: "unavailable" } }));
  await pressComposerEntry(page.locator("body"), "skill");
  const dialog = page.getByRole("dialog", { name: "Skills", exact: true });
  const unpaired = dialog.getByText(/choose Connect browser, then open Skills again/u);
  await expect(unpaired).toBeVisible();
  // The open dialog hides the header's notice from the accessibility tree, not from the page.
  const connect = page.getByRole("button", { name: "Connect browser", includeHidden: true });
  await expect(connect).toHaveCount(1);
  // Real pairing against the fixture BFF; the existing dialog must recover without navigation,
  // focus changes, a reload or a second mount. A content-free acknowledgement alone is no proof.
  await dialog.evaluate((element) => {
    element.setAttribute("data-pairing-witness", "same-dialog");
  });
  await restoreSession();
  await page.unroute(inventory);
  // One session is told once: a second reading disables "Import" again under the person's click.
  let libraryReads = 0;
  page.on("request", (sent) => {
    if (new URL(sent.url()).pathname === "/api/skills" && sent.method() === "GET")
      libraryReads += 1;
  });
  await page.evaluate((fragment) => {
    window.location.hash = fragment;
  }, editorM11PairingFragment("chat-skills-recovery"));
  await expect(unpaired).toBeHidden();
  await expect(dialog.getByLabel("Import", { exact: true })).toBeEnabled();
  // Two frames after the notice has its own answer, a second announcement would have been read.
  await expect(connect).toHaveCount(0);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
  expect(libraryReads).toBe(1);
  await expect(dialog).toHaveAttribute("data-pairing-witness", "same-dialog");
  await expect(page).toHaveURL(/\/$/u);
  await uploadAndSelectBoundarySkill(page);
  const remove = page.getByRole("button", { name: "Remove skill from this chat" });
  await expect(remove).toBeVisible();
  await expectCentredButtonIcons(page, remove);
  const name = page
    .getByRole("button", { name: /Synthetic boundary method.*v1/u })
    .getByText("Synthetic boundary method", { exact: true });
  await expect(name).toBeVisible();
  expect(await name.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await expect(composer).toHaveText(draft);
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator('article[data-role="assistant"]').last()).toContainText(
    "KEIKO_SKILL_ONCE_OK",
  );
});

test("applies a selected private skill once across compaction and reload, then removes it @smoke", async ({
  page,
  request,
}) => {
  const fixture = await openFixtureComposer(page, request);
  await page.goto(`/${editorM11PairingFragment("chat-skills")}`);
  const composer = page.getByRole("textbox", { name: "Chat message" });
  await pressComposerEntry(page.locator("body"), "skill");
  await uploadAndSelectBoundarySkill(page);
  const chip = page.getByRole("button", { name: /Synthetic boundary method.*v1/ });
  await expect(chip).toBeVisible();
  await composer.fill(
    "Review this synthetic reading. " + "The sensor has a missing value. ".repeat(400),
  );
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(
    page.locator('article[data-role="assistant"]').filter({ hasText: "KEIKO_SKILL_ONCE_OK" }),
  ).toHaveCount(1);
  await page.getByRole("button", { name: /Conversation context:/ }).click();
  await expect(page.getByText("Skill instructions", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Compact context now" })).toBeEnabled();
  await page.getByRole("button", { name: "Compact context now" }).click();
  await expect(page.getByText(/tokens saved/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Compact context now" })).toBeDisabled();
  await page.reload();
  await expect(chip).toBeVisible();
  await page.getByRole("button", { name: /Conversation context:/ }).click();
  await expect(page.getByRole("button", { name: "Compact context now" })).toBeDisabled();
  await page.getByRole("button", { name: /Conversation context:/ }).click();
  await composer.fill("Review another synthetic reading.");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(
    page.locator('article[data-role="assistant"]').filter({ hasText: "KEIKO_SKILL_ONCE_OK" }),
  ).toHaveCount(2);
  await page.getByRole("button", { name: "Remove skill from this chat" }).click();
  await expect(chip).toHaveCount(0);
  await composer.fill("Continue without the method.");
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator('article[data-role="assistant"]').last()).toContainText(REPLY_MARKER);
  const params = new URLSearchParams({ chatId: fixture.chat.id, projectPath: fixture.projectPath });
  const messagesResponse = await request.get(`/api/chats/messages?${params.toString()}`);
  const messages = (await messagesResponse.json()) as {
    messages: { role: string; content: string }[];
  };
  expect(messages.messages.filter((message) => message.role === "user").at(-1)?.content).toBe(
    "Continue without the method.",
  );
});

test("creates, reviews, exports and reimports a private skill without automatic activation @smoke", async ({
  page,
  request,
}, testInfo) => {
  await openFixtureComposer(page, request);
  await page.goto(`/${editorM11PairingFragment("skill-authoring")}`);
  await pressComposerEntry(page.locator("body"), "skill");
  const dialog = page.getByRole("dialog", { name: "Skills", exact: true });
  await dialog
    .getByRole("complementary", { name: "Skill library" })
    .getByRole("button", { name: "Draft with AI" })
    .click();
  await dialog.getByLabel("Source file (.md or .txt)").setInputFiles({
    name: "concept.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(
      "Synthetic garden concept: confirmed missing readings; weekly calibration is proposed. Final section: calibration ownership is undecided. SYNTHETIC_GARDEN_SOURCE_COMPLETE",
    ),
  });
  await expect(dialog.getByLabel("Source text")).toHaveValue(/SYNTHETIC_GARDEN_SOURCE_COMPLETE/);
  await dialog.getByRole("button", { name: "Prepare draft" }).click();
  // The draft opens as a new, unsaved skill in the editor; review it in the Markdown view.
  await expect(dialog.getByText("Not saved yet", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Markdown", exact: true }).click();
  const draft = dialog.getByRole("textbox", { name: "Garden calibration review · Markdown" });
  await expect(draft).toHaveValue(/Weekly calibration is proposed, not approved/);
  await expect(dialog.getByRole("button", { name: "Active in this chat" })).toHaveCount(0);
  await draft.fill(`${await draft.inputValue()}\nReviewed by the local operator.`);
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    dialog.getByRole("heading", { name: "Garden calibration review", level: 3 }),
  ).toBeVisible();
  await expect(dialog.getByText("v1", { exact: true }).first()).toBeVisible();
  await expect(dialog.getByText("Not saved yet", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Active in this chat" })).toHaveCount(0);
  const downloaded = page.waitForEvent("download");
  await dialog.getByRole("button", { name: "Download Markdown" }).click();
  const saved = testInfo.outputPath("reviewed-skill.md");
  await (await downloaded).saveAs(saved);
  expect(readFileSync(saved, "utf8")).toContain("Reviewed by the local operator.");
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete skill", exact: true }).click();
  await expect(draft).toHaveCount(0);
  await expect(dialog.getByLabel("Import", { exact: true })).toBeEnabled();
  await dialog.getByLabel("Import", { exact: true }).setInputFiles(saved);
  await expect(
    dialog.getByRole("heading", { name: "Garden calibration review", level: 3 }),
  ).toBeVisible();
  await dialog
    .getByRole("listitem")
    .filter({ hasText: "Garden calibration review" })
    .getByRole("button", { name: "Use in this chat", exact: true })
    .click();
  await expect(dialog.getByRole("button", { name: "Active in this chat" })).toBeVisible();
  await dialog.getByRole("button", { name: "Close skills" }).click();
  await expect(page.getByRole("button", { name: /Garden calibration review.*v1/ })).toBeVisible();
  await expectComposerControlsToFit(
    page
      .locator(".cmp-bar")
      .filter({ has: page.getByRole("button", { name: /Garden calibration review.*v1/ }) }),
  );
});

async function openFixtureComposer(
  page: Page,
  request: APIRequestContext,
): Promise<Awaited<ReturnType<typeof createChat>>> {
  const fixture = await createChat(request);
  const { chat } = fixture;
  await seedChatWindow(page, chat);
  await page.goto("/");
  await expect(page.getByRole("textbox", { name: "Chat message" })).toBeVisible();
  return fixture;
}

async function expectStoredPrompt(
  request: APIRequestContext,
  fixture: Awaited<ReturnType<typeof createChat>>,
  source: string,
): Promise<void> {
  const params = new URLSearchParams({ chatId: fixture.chat.id, projectPath: fixture.projectPath });
  await expect
    .poll(
      async () => {
        const result = await request.get(`/api/chats/messages?${params.toString()}`);
        const body = (await result.json()) as { messages: { role: string; content: string }[] };
        return body.messages.find((message) => message.role === "user")?.content;
      },
      { timeout: 30000 },
    )
    .toBe(source);
}

async function copyComposerText(
  page: Page,
  composer: ReturnType<Page["getByRole"]>,
  source: string,
): Promise<void> {
  const nativeModifier = await page.evaluate(() =>
    navigator.platform.startsWith("Mac") ? "Meta" : "Control",
  );
  expect(await editorModifier(page)).toBe(nativeModifier);
  await composer.pressSequentially("```");
  await composer.press("Shift+Enter");
  const code = composer.locator(".monaco-editor");
  await expect(code).toBeVisible({ timeout: 30000 });
  const input = code.getByRole("textbox", { name: "Code input" });
  await input.focus();
  for (const [index, line] of source.split("\n").entries()) {
    if (index > 0) await input.press("Enter");
    await page.keyboard.insertText(line);
  }
  await selectAllNativeComposerCode(page, composer);
  await input.press(`${await editorModifier(page)}+C`);
  await page.getByRole("button", { name: "Continue below ↵" }).click();
  await clearFixtureComposer(page);
}

async function selectAllNativeComposerCode(
  page: Page,
  composer: ReturnType<Page["getByRole"]>,
): Promise<void> {
  const modifier = await editorModifier(page);
  if (modifier !== "Meta") {
    await selectAllInEditor(page, composer);
    return;
  }
  // Native macOS profiles bind Monaco's model bounds to arrows, rather than Home/End.
  await page.keyboard.press(`${modifier}+ArrowUp`);
  await page.keyboard.press(`${modifier}+Shift+ArrowDown`);
}

test("removes heading formatting after deleting its last character @smoke", async ({
  page,
  request,
}) => {
  await openFixtureComposer(page, request);
  const composer = page.getByRole("textbox", { name: "Chat message" });
  await composer.pressSequentially("# Hallo");
  await expect(composer.locator("h1")).toHaveText("Hallo");
  for (let count = 0; count < 6; count += 1) await composer.press("Backspace");
  await expect(composer.locator("h1")).toHaveCount(0);
  await composer.pressSequentially("Normal");
  await expect(composer.locator("p")).toHaveText("Normal");
});

test.describe("native Composer clipboard", () => {
  test("preserves literal pasted prompts through the gateway and shows keyboard focus @smoke", async ({
    page,
    request,
  }) => {
    const { chat, projectPath } = await createChat(request);
    await seedChatWindow(page, chat);
    await page.goto("/");
    const composer = page.getByRole("textbox", { name: "Chat message" });
    await expect(composer).toBeVisible();
    await composer.click();
    // The composer box carries the focus ring both composers share; a pointer shows none.
    const visibleRing = /^[a-z]+\([^)]*[^\s,/)]\) 0px 0px 0px [1-9][\d.]*px,/u;
    const hiddenColour = /^[a-z]+\([^)]*[,/] 0\)/u;
    const box = page.locator(".cmp-box").filter({ has: composer });
    const ring = (): Promise<string> =>
      box.evaluate((element) => getComputedStyle(element).boxShadow);
    const unfocused = await ring();
    expect(unfocused).not.toMatch(visibleRing);
    await composer.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(composer).toBeFocused();
    await expect.poll(ring).toMatch(visibleRing);
    expect(await ring()).not.toMatch(hiddenColour);
    expect(await ring()).toContain(unfocused);
    const source = '@src/__tests__/file.ts\nC:\\temp\\[report]\\file.ts\n  run("* _ [value]");';
    await copyComposerText(page, composer, source);
    await composer.press("ControlOrMeta+V");
    await expect.poll(() => composer.innerText()).toBe(source);
    await page.getByRole("button", { name: "Send message" }).click();
    const params = new URLSearchParams({ chatId: chat.id, projectPath });
    await expect
      .poll(
        async () => {
          const result = await request.get(`/api/chats/messages?${params.toString()}`);
          const body = (await result.json()) as { messages: { role: string; content: string }[] };
          return body.messages.find((message) => message.role === "user")?.content;
        },
        { timeout: 30000 },
      )
      .toBe(source);
  });
  // Native clipboard shortcuts and Monaco must observe the same actual browser platform.
  // Desktop presets can force Windows on macOS; Linux WebKit even defaults to a Macintosh UA.
  // Align the fixture UA with the native platform so Monaco and the OS clipboard use one chord.
  test.use({
    userAgent: async ({ browser }, use) => {
      const probe = await browser.newPage();
      try {
        const userAgent = await probe.evaluate(() =>
          navigator.platform.startsWith("Linux")
            ? navigator.userAgent.replace(/\(Macintosh;[^)]*\)/u, "(X11; Linux)")
            : navigator.userAgent,
        );
        await use(userAgent);
      } finally {
        await probe.close();
      }
    },
  });

  test("loads local highlighting, pastes and scrolls code inside the Composer @smoke", async ({
    page,
    request,
  }) => {
    const fixture = await openFixtureComposer(page, request);
    const composer = page.getByRole("textbox", { name: "Chat message" });
    const source = Array.from(
      { length: 80 },
      (_, index) => `const value${String(index)} = ${String(index)};`,
    ).join("\n");
    await copyComposerText(page, composer, source);
    await composer.pressSequentially("```typescript");
    await composer.press("Shift+Enter");
    const code = composer.locator(".monaco-editor");
    await expect(code).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Loading syntax highlighting…", { exact: true })).toBeHidden();
    const input = code.getByRole("textbox", { name: "Code input" });
    await code.locator(".view-lines").click();
    await input.press(`${await editorModifier(page)}+V`);
    await code.hover();
    await expect
      .poll(() =>
        code
          .locator(".view-line span")
          .evaluateAll((nodes) => new Set(nodes.map((node) => getComputedStyle(node).color)).size),
      )
      .toBeGreaterThan(1);
    const slider = code.locator(
      ".overflow-guard > .monaco-scrollable-element > .scrollbar.vertical > .slider",
    );
    const before = await slider.boundingBox();
    expect(before).not.toBeNull();
    await code.hover();
    await page.mouse.wheel(0, -400);
    await expect
      .poll(async () => (await slider.boundingBox())?.y ?? 0)
      .toBeLessThan(before?.y ?? 0);
    await page.mouse.wheel(0, 400);
    await expect
      .poll(async () => (await slider.boundingBox())?.y ?? 0)
      .toBeCloseTo(before?.y ?? 0, 0);
    await page.getByRole("button", { name: "Continue below ↵" }).click();
    await composer.pressSequentially("Explain the code.");
    await expect(composer.locator("p").last()).toHaveText("Explain the code.");
    await page.getByRole("button", { name: "Send message" }).click();
    await expectStoredPrompt(
      request,
      fixture,
      `\`\`\`typescript\n${source}\n\`\`\`\n\nExplain the code.`,
    );
    await expect(page.getByText(new RegExp(REPLY_MARKER))).toBeVisible({ timeout: 30000 });
  });

  test("detects pasted code, preserves the sent code block and compacts the conversation @smoke", async ({
    page,
    request,
  }) => {
    const fixture = await openFixtureComposer(page, request);
    const composer = page.getByRole("textbox", { name: "Chat message" });
    const source = [
      "export interface Probe { readonly count: number; }",
      ...Array.from(
        { length: 300 },
        (_, index) => `export const count${String(index)}: number = ${String(index)};`,
      ),
    ].join("\n");
    await copyComposerText(page, composer, source);
    await composer.pressSequentially("```");
    await composer.press("Shift+Enter");
    const code = composer.locator(".monaco-editor");
    await expect(code).toBeVisible({ timeout: 30000 });
    await code.locator(".view-lines").click();
    await code
      .getByRole("textbox", { name: "Code input" })
      .press(`${await editorModifier(page)}+V`);
    await expect(page.getByRole("combobox", { name: "Code language" })).toHaveValue("typescript");
    await expect(code.getByRole("textbox", { name: "Code input" })).toBeFocused();
    await page.getByRole("button", { name: "Continue below ↵" }).click();
    await composer.pressSequentially("Explain the code.");
    await page.getByRole("button", { name: "Send message" }).click();
    await expectStoredPrompt(
      request,
      fixture,
      `\`\`\`typescript\n${source}\n\`\`\`\n\nExplain the code.`,
    );
    const prompt = page.locator('article[data-role="user"]');
    await expect
      .poll(() =>
        prompt.evaluate((element) => {
          const bubble = element.querySelector(".chat-msg-bubble");
          return (
            (bubble?.getBoundingClientRect().width ?? 0) / element.getBoundingClientRect().width
          );
        }),
      )
      .toBeGreaterThanOrEqual(0.49);
    await expect(prompt.locator(".sm-code-block-frame")).toBeVisible();
    await expect(prompt.getByRole("button", { name: "Apply in editor" })).toHaveCount(0);
    await expect(page.getByText(new RegExp(REPLY_MARKER))).toBeVisible({ timeout: 30000 });
    await page.getByRole("button", { name: /Conversation context:/ }).click();
    await expect(page.getByRole("button", { name: "Compact context now" })).toBeEnabled();
    await page.getByRole("button", { name: "Compact context now" }).click();
    await expect(page.getByText(/tokens saved/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Compact context now" })).toBeDisabled();
    await expect(page.getByText("The context could not be refreshed.")).toHaveCount(0);
    await expectStoredPrompt(
      request,
      fixture,
      `\`\`\`typescript\n${source}\n\`\`\`\n\nExplain the code.`,
    );
  });
});

test("keeps model selection and context disclosure inside a short viewport @smoke", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1116, height: 850 });
  await openFixtureComposer(page, request);
  const model = page.getByRole("combobox", { name: /^(?:Models$|Chat model: )/u });
  await model.click();
  await expect(page.getByPlaceholder("Search models...")).toHaveCount(0);
  const menu = page.getByRole("listbox");
  const box = await menu.boundingBox();
  expect(box).not.toBeNull();
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(850);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: /Conversation context:/ }).click();
  const panel = page.getByRole("region", { name: "Conversation context", exact: true });
  await expect(panel).toBeVisible();
  const bounds = await panel.boundingBox();
  expect(bounds?.x).toBeGreaterThanOrEqual(0);
  expect((bounds?.y ?? 0) + (bounds?.height ?? 0)).toBeLessThanOrEqual(850);
});

// Owner decision 2026-11-29: every file is accepted, so a model that reads neither images nor PDFs
// still offers the attach button; such a file reaches it as its text.
test("scrolls and searches twelve models while offering attachments to text-only models @smoke", async ({
  page,
  request,
}) => {
  await page.setViewportSize({ width: 1116, height: 850 });
  await page.route(
    (url) => url.pathname === "/api/models",
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { models: ModelCapability[] };
      const model = body.models.find((entry) => entry.id === CHAT_MODEL_ID);
      if (model === undefined) throw new TypeError("Missing configured fixture model");
      await route.fulfill({
        response,
        json: {
          ...body,
          models: Array.from({ length: 12 }, (_, index) => ({
            ...model,
            id: index === 0 ? CHAT_MODEL_ID : `e2e-model-${String(index)}`,
            supportsImageInput: false,
            supportsDocumentInput: false,
          })),
        },
      });
    },
  );
  await openFixtureComposer(page, request);
  await page.locator("[data-composer-plus]").click();
  await expect(page.getByRole("button", { name: "Attach file", exact: true })).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.getByRole("combobox", { name: /^(?:Models$|Chat model: )/u }).click();
  const menu = page.getByRole("listbox");
  await menu.hover();
  await page.mouse.wheel(0, 1000);
  await expect(page.getByRole("option", { name: "e2e-model-11", exact: true })).toBeInViewport();
  const search = page.getByRole("searchbox", { name: "Search models...", exact: true });
  await search.fill("model-11");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await expect(menu.getByRole("option")).toHaveText("e2e-model-11");
});

test("moves selected chats to Deleted, then purges them only after confirmation @smoke", async ({
  page,
  request,
}) => {
  const { chat, projectPath } = await createChat(request, "Batch deletion first");
  const create = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title: "Batch deletion second", selectedModel: CHAT_MODEL_ID },
  });
  expect(create.status()).toBe(201);
  const second = (await create.json()) as ChatResponse;
  await seedChatWindow(page, chat);
  await page.addInitScript(
    ({ storageKeys }) => {
      const windows = JSON.parse(localStorage.getItem(storageKeys.workspace) ?? "[]") as unknown[];
      localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          ...windows,
          {
            id: "e2e-history-window",
            type: "chatHistory",
            x: 40,
            y: 30,
            w: 800,
            h: 680,
            z: 20,
            cfg: {},
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, undefined),
  );
  await page.goto("/");
  // The seeded chat window binds its chat and loads its composer chunk after the page is up, and
  // the history panel below must not be driven while that bind is still settling: on a slow CI
  // runner (PR #3876, run 37579726862) the search text typed and the "Select all" click made
  // during the bind never reached the panel, although both controls were visible and enabled.
  // Waiting for the bound composer orders the two windows' startup before the journey begins.
  const chatWindow = page.getByRole("region", { name: `Chat — ${chat.title}` });
  await expect(chatWindow.getByRole("textbox", { name: "Chat message" })).toBeVisible();
  const history = page.getByRole("region", { name: /^Chat History/u });
  await expect(history).toBeVisible();
  await history.getByRole("textbox", { name: "Search chat history" }).fill("Batch deletion");
  await expect(history.getByRole("checkbox", { name: /^Select Batch deletion/u })).toHaveCount(2);
  await history.getByRole("checkbox", { name: "Select all displayed chats" }).check();
  await history.getByRole("button", { name: "Delete selected (2)", exact: true }).click();
  // Delete in Active is reversible: the rows leave Active without a dialog, stay stored, and
  // reappear in the Deleted tab.
  await expect(history.getByRole("checkbox", { name: /^Select Batch deletion/u })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const messagesUrl = (id: string): string =>
    `/api/chats/messages?${new URLSearchParams({ chatId: id, projectPath }).toString()}`;
  for (const id of [chat.id, second.chat.id]) {
    expect((await request.get(messagesUrl(id))).status()).toBe(200);
  }
  await history.getByRole("tab", { name: /^Deleted/u }).click();
  await expect(history.getByRole("checkbox", { name: /^Select Batch deletion/u })).toHaveCount(2);
  // Only the Deleted tab purges, and only after the person confirms.
  await history.getByRole("checkbox", { name: "Select all displayed chats" }).check();
  await history.getByRole("button", { name: "Delete selected (2)", exact: true }).click();
  const purge = page.getByRole("button", { name: "Delete permanently", exact: true });
  await expect(purge).toBeVisible();
  // An open confirmation has purged nothing yet.
  for (const id of [chat.id, second.chat.id]) {
    expect((await request.get(messagesUrl(id))).status()).toBe(200);
  }
  await purge.click();
  await expect(history.getByRole("checkbox", { name: /^Select Batch deletion/u })).toHaveCount(0);
  for (const id of [chat.id, second.chat.id]) {
    expect((await request.get(messagesUrl(id))).status()).toBe(404);
  }
});

test("locks layout while native scrolling works in an unselected window @smoke", async ({
  page,
  request,
}) => {
  const { chat, projectPath } = await createChat(request);
  for (let index = 0; index < 12; index++) {
    const response = await request.post("/api/chats", {
      headers: MUTATION_HEADERS,
      data: { projectPath, title: `Scroll fixture ${String(index)}`, selectedModel: CHAT_MODEL_ID },
    });
    expect(response.status()).toBe(201);
  }
  await page.addInitScript(
    ({ argument: { chatId, title }, storageKeys }) => {
      localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "e2e-scroll-first",
            type: "chatHistory",
            x: 30,
            y: 30,
            w: 520,
            h: 450,
            z: 10,
            cfg: {},
            max: false,
          },
          {
            id: "e2e-scroll-second",
            type: "chat",
            x: 580,
            y: 30,
            w: 520,
            h: 450,
            z: 20,
            cfg: { chatId, title },
            max: false,
          },
        ]),
      );
    },
    await workspaceStorageArgs(page, { chatId: chat.id, title: chat.title }),
  );
  await page.goto("/");
  const windows = page.locator('.window[data-window-id^="e2e-scroll-"]');
  await expect(windows).toHaveCount(2);
  const lock = page.getByRole("button", { name: "Lock layout", exact: true });
  await lock.click();
  await expect(lock).toHaveAttribute("aria-pressed", "true");
  const first = windows.first();
  const header = first.locator("[data-window-header]");
  const initialBox = await first.boundingBox();
  if (initialBox === null) throw new Error("Missing window geometry");
  const headBox = await header.boundingBox();
  if (headBox === null) throw new Error("Missing header geometry");
  await page.mouse.move(headBox.x + 150, headBox.y + 10);
  await page.mouse.down();
  await page.mouse.move(headBox.x + 250, headBox.y + 110, { steps: 8 });
  await page.mouse.up();
  expect(await first.boundingBox()).toEqual(initialBox);
  const scrollRegion = first.getByRole("tabpanel");
  await scrollRegion.hover();
  await page.mouse.wheel(0, 450);
  await expect.poll(() => scrollRegion.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(first).not.toHaveAttribute("data-selected", "true");
  await lock.click();
  await expect(lock).toHaveAttribute("aria-pressed", "false");
});

// A folder name with a 13 to 19 digit number that passes the card check digit (an order number, a
// timestamp). The saved layout took it for a payment card, so the chat window lost its chat.
const CARD_SHAPED_FOLDER = "order-1798092053840";

async function chatInNumberedFolder(
  request: APIRequestContext,
): Promise<{ readonly chat: ChatResponse["chat"]; readonly projectPath: string }> {
  const projectPath = join(createProjectFixture(), CARD_SHAPED_FOLDER);
  mkdirSync(projectPath);
  // Only the numbered folder is registered, so it alone is retired after the test.
  tempProjects.splice(-1, 1, projectPath);
  await ensureProject(request, projectPath);
  const created = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title: "Numbered folder", selectedModel: CHAT_MODEL_ID },
  });
  expect(created.status()).toBe(201);
  const { chat } = (await created.json()) as ChatResponse;
  return { chat, projectPath };
}

// Seeds the layout once per tab, so a reload reads what Keiko itself saved.
async function seedSavedChatWindowOnce(
  page: Page,
  chatId: string,
  projectPath: string,
): Promise<string> {
  const args = await workspaceStorageArgs(page, { chatId, projectPath });
  await page.addInitScript(({ argument, storageKeys }) => {
    if (window.sessionStorage.getItem("e2e-seeded") !== null) return;
    window.sessionStorage.setItem("e2e-seeded", "1");
    window.localStorage.setItem(
      storageKeys.workspace,
      JSON.stringify([
        {
          id: "e2e-chat-window",
          type: "chat",
          x: 64,
          y: 40,
          w: 900,
          h: 600,
          z: 10,
          cfg: { ...argument, title: "Numbered folder" },
          max: false,
        },
      ]),
    );
    window.localStorage.removeItem(storageKeys.connections);
  }, args);
  return args.storageKeys.workspace;
}

async function savedProjectPath(page: Page, key: string): Promise<unknown> {
  return page.evaluate((storageKey) => {
    const saved = JSON.parse(window.localStorage.getItem(storageKey) ?? "[]") as {
      readonly type: string;
      readonly cfg: { readonly projectPath?: unknown };
    }[];
    return saved.find(({ type }) => type === "chat")?.cfg.projectPath;
  }, key);
}

for (const savedAs of ["the folder", "the placeholder of an earlier version"] as const) {
  test(`finds the chat of a numbered folder saved as ${savedAs} @smoke`, async ({
    page,
    request,
  }) => {
    const { chat, projectPath } = await chatInNumberedFolder(request);
    const key = await seedSavedChatWindowOnce(
      page,
      chat.id,
      savedAs === "the folder" ? projectPath : "[REDACTED]",
    );
    await page.goto("/");
    const chatWindow = page.getByRole("region", { name: "Chat — Numbered folder" });
    await expect(chatWindow.getByRole("textbox", { name: "Chat message" })).toBeVisible();
    await expect.poll(() => savedProjectPath(page, key)).toBe(projectPath);
    await page.reload();
    await expect(chatWindow.getByRole("textbox", { name: "Chat message" })).toBeVisible();
    await expect(page.getByText("Chat not found")).toHaveCount(0);
  });
}
