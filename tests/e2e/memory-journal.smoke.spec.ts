import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { activateChatModel } from "./support/chat-model-activation.js";
import { repetitionTag } from "./support/repetition.js";
import { formatViolations, runAxe, seriousOrCritical } from "./support/axe.js";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowMemory, skipUnlessMemoriaVivaOffered } from "./support/memory-enablement.js";

skipUnlessMemoriaVivaOffered();

const CHAT_MODEL_ID = "e2e-chat-model";
const REPLY_MARKER = "KEIKO_E2E_STREAM_OK";
const CAPTURE_MARKER = "KEIKO_E2E_JOURNAL_CAPTURE";
// The model mock labels a sentence with this marker a preference, which the standing profile shows.
const PREFERENCE_MARKER = "KEIKO_E2E_JOURNAL_PREFERENCE";
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const temporaryProjects: string[] = [];

interface ChatResponse {
  readonly chat: { readonly id: string; readonly title: string };
}

interface RecentCapture {
  readonly outcome: "captured" | "proposed" | "auto-accepted" | "rejected" | "forgotten";
  readonly occurredAt: number;
  readonly reason?: string;
  readonly memoryId?: string;
}

interface RecentResponse {
  readonly captures: readonly RecentCapture[];
}

function createProjectFixture(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-e2e-memory-journal-"));
  temporaryProjects.push(root);
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(root, "README.md"), "# Memory Journal smoke fixture\n", "utf8");
  return root;
}

async function createChat(
  request: APIRequestContext,
): Promise<{ readonly chat: ChatResponse["chat"]; readonly projectPath: string }> {
  await allowMemory(request);
  const projectPath = createProjectFixture();
  const project = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path: projectPath, name: "Memory Journal E2E" },
  });
  expect(project.ok(), await project.text().catch(() => "")).toBe(true);
  const response = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title: "Memory Journal E2E", selectedModel: CHAT_MODEL_ID },
  });
  expect(response.status(), await response.text().catch(() => "")).toBe(201);
  const created = (await response.json()) as ChatResponse;
  return { chat: created.chat, projectPath };
}

async function seedChatWindow(page: Page, chat: ChatResponse["chat"]): Promise<void> {
  await page.addInitScript(
    ({ argument: { chatId, title }, storageKeys }) => {
      window.localStorage.setItem(
        storageKeys.workspace,
        JSON.stringify([
          {
            id: "memory-journal-chat",
            type: "chat",
            x: 42,
            y: 36,
            w: 900,
            h: 780,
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

async function sendTurn(chatWindow: Locator, text: string): Promise<void> {
  const replies = chatWindow.getByText(new RegExp(REPLY_MARKER));
  const previousCount = await replies.count();
  const composer = chatWindow.getByRole("textbox", { name: "Chat message" });
  await composer.fill(text);
  await chatWindow.getByRole("button", { name: "Send message" }).click();
  await expect(replies).toHaveCount(previousCount + 1, { timeout: 30_000 });
}

async function fetchRecent(request: APIRequestContext, since: number): Promise<RecentResponse> {
  const params = new URLSearchParams({ since: String(since), order: "desc" });
  const response = await request.get(`/api/memory?${params.toString()}`);
  expect(response.ok(), await response.text().catch(() => "")).toBe(true);
  return (await response.json()) as RecentResponse;
}

function persistedCaptures(response: RecentResponse): readonly RecentCapture[] {
  return response.captures.filter(
    (capture) => capture.outcome !== "rejected" && capture.memoryId !== undefined,
  );
}

async function expectPersistedCount(
  request: APIRequestContext,
  since: number,
  count: number,
): Promise<void> {
  await expect
    .poll(async () => persistedCaptures(await fetchRecent(request, since)).length, {
      timeout: 15_000,
    })
    .toBe(count);
}

async function openMemoryWindow(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "MemoriaViva", exact: true }).click();
  const window = page.getByRole("region", { name: "MemoriaViva" });
  await expect(window.getByRole("heading", { name: "MemoriaViva" })).toBeVisible();
  return window;
}

async function retrieveMemoryIds(
  request: APIRequestContext,
  chat: ChatResponse["chat"],
  projectPath: string,
): Promise<readonly string[]> {
  const response = await request.post("/api/memory/context", {
    headers: MUTATION_HEADERS,
    data: {
      projectPath,
      chatId: chat.id,
      queryText: "deterministic release windows",
      budgetTokens: 1_200,
    },
  });
  expect(response.ok(), await response.text().catch(() => "")).toBe(true);
  const body = (await response.json()) as {
    readonly included: readonly { readonly memoryId: string }[];
  };
  return body.included.map(({ memoryId }) => memoryId);
}

interface JournalJourneyContext {
  readonly page: Page;
  readonly request: APIRequestContext;
  readonly chatWindow: Locator;
  readonly chat: ChatResponse["chat"];
  readonly projectPath: string;
  readonly since: number;
  readonly round: string;
}

async function exerciseDeniedCaptures(context: JournalJourneyContext): Promise<void> {
  const memoryControl = context.chatWindow.locator(".chat-memory-activation-toggle");
  await expect(memoryControl).toHaveAccessibleName("Enable MemoriaViva for this chat");
  await expect(memoryControl).toHaveAttribute("aria-pressed", "false");
  await sendTurn(context.chatWindow, "This disabled-memory turn must not create a Journal entry.");
  await expectPersistedCount(context.request, context.since, 0);

  // The Journal lists every decision the server kept, and decisions outlive a test: a repeated run
  // on the same server (the stability lane's --repeat-each) opens it on its earlier repetitions'
  // rows. The expectation is the list the Journal itself received: on a server with no earlier
  // decision the empty state shows, and in every run the disabled turn added no row.
  const memoryWindow = await openMemoryWindow(context.page);
  const journalRead = context.page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      response.request().method() === "GET" &&
      url.pathname === "/api/memory" &&
      url.searchParams.has("since")
    );
  });
  await memoryWindow.getByRole("button", { name: "Journal", exact: true }).click();
  const earlierDecisions = ((await (await journalRead).json()) as RecentResponse).captures.length;
  const status = memoryWindow.getByRole("status");
  await expect(status).toHaveCount(1);
  await expect(status).toHaveText(`${String(earlierDecisions)} recent captures loaded`);
  const visibleEmptyState = memoryWindow
    .getByTestId("memory-journal-empty")
    .filter({ visible: true });
  await expect(visibleEmptyState).toHaveCount(earlierDecisions === 0 ? 1 : 0);
  const rows = memoryWindow.getByTestId("memory-journal-row");
  await expect(rows).toHaveCount(earlierDecisions);
  expect(await rowCountSince(rows, context.since)).toBe(0);
  await memoryWindow.getByRole("button", { name: "Back" }).click();
  await context.page.getByRole("button", { name: "Close MemoriaViva window" }).click();
  await memoryControl.click();
  await expect(memoryControl).toHaveAttribute("aria-pressed", "true");

  await sendTurn(
    context.chatWindow,
    "Use password=FAKE-JOURNAL-SECRET-PLACEHOLDER for this fixture.",
  );
  await expectPersistedCount(context.request, context.since, 0);
}

// The Journal lists every recent decision in the scopes the chat reaches, and a refusal is recorded
// in the person's own scope (#4212), which outlives this test's chat: the other browser's run of
// this journey on the same server leaves its own "Refused" row there. The journey counts only the
// rows it produced, by their capture time.
async function rowCountSince(rows: Locator, since: number): Promise<number> {
  return rows.evaluateAll(
    (elements, from) =>
      elements.filter((element) => {
        // A row without a readable time counts as new, so a row that lost its timestamp cannot hide.
        const time = element.querySelector("time")?.getAttribute("datetime");
        if (time === null || time === undefined) return true;
        const at = Date.parse(time);
        return Number.isNaN(at) || at >= from;
      }).length,
    since,
  );
}

async function captureAndOpenJournal(
  context: JournalJourneyContext,
): Promise<{ readonly memoryId: string; readonly memoryWindow: Locator; readonly row: Locator }> {
  // A forgotten fact stays forgotten, so each repetition captures its own (see repetitionTag).
  await sendTurn(
    context.chatWindow,
    `${CAPTURE_MARKER}: I keep a deterministic release window for round ${context.round}.`,
  );
  await expectPersistedCount(context.request, context.since, 1);
  const recent = await fetchRecent(context.request, context.since);
  const memoryId = persistedCaptures(recent)[0]?.memoryId;
  expect(memoryId).toBeDefined();

  const memoryWindow = await openMemoryWindow(context.page);
  await memoryWindow.getByRole("button", { name: "Journal", exact: true }).click();
  const rows = memoryWindow.getByTestId("memory-journal-row");
  // Two rows: the just-captured fact, plus a content-free "Refused" row for the earlier
  // secret-content turn from exerciseDeniedCaptures() — #2551 made denied/secret captures
  // visible-but-content-free in the Journal for transparency (certified by
  // tests/e2e/memoriaviva-m1-certification.spec.ts's certifyContentFreeJournalRefusal), so a
  // refused turn is no longer literally absent from the Journal, only its content is withheld.
  await expect.poll(async () => rowCountSince(rows, context.since)).toBe(2);
  const row = memoryWindow.locator(
    `[data-testid="memory-journal-row"][data-memory-id="${memoryId ?? ""}"]`,
  );
  await expect(row).toHaveAttribute("data-memory-id", memoryId ?? "");
  // #4206: a routine fact is used at once in every mode. Nothing waits for review, and the row
  // names no mode, because no approval was asked for. #4214: it is not marked as unused either.
  // The positive facts: the row is a kept entry (not unused) and offers Delete as its one action.
  await expect(row).toHaveAttribute("data-unused", "false");
  await expect(row.getByRole("button")).toHaveCount(1);
  await expect(row.getByRole("button", { name: "Delete" })).toBeVisible();
  await expect(row.getByText(/Keiko does not use this/)).toHaveCount(0);
  await expect(row.getByRole("button", { name: "Keep" })).toHaveCount(0);
  await expect(row.getByText("Awaiting review")).toHaveCount(0);
  await expect(row.getByText("Ask for approval")).toHaveCount(0);
  await expect(row.getByText(/^Why: /)).toBeVisible();
  await expect
    .poll(async () => retrieveMemoryIds(context.request, context.chat, context.projectPath))
    .toContain(memoryId);
  // Newest first: this journey's refusal is the first refused row.
  const refusedRows = rows.filter({ hasText: "Refused" });
  await expect.poll(async () => rowCountSince(refusedRows, context.since)).toBe(1);
  const refusedRow = refusedRows.first();
  await expect(refusedRow.getByText("Refused", { exact: true })).toBeVisible();
  await expect(
    refusedRow.getByText("Capture refused by policy. No content was retained."),
  ).toBeVisible();
  return { memoryId: memoryId ?? "", memoryWindow, row };
}

async function exerciseFailedForget(
  context: JournalJourneyContext,
  memoryWindow: Locator,
  row: Locator,
  memoryId: string,
): Promise<Locator> {
  const { page, since } = context;
  const forgetUrl = `**/api/memory/${encodeURIComponent(memoryId)}/forget`;
  await page.route(forgetUrl, async (route) => {
    await route.fulfill({
      status: 500,
      contentType: "application/json",
      body: JSON.stringify({ error: { code: "INTERNAL", message: "redacted" } }),
    });
  });
  const forget = row.getByRole("button", { name: "Delete" });
  // Safari/WebKit intentionally does not focus a button merely because a pointer clicked it.
  // Exercise the keyboard path so the focus-retention assertion is portable and still proves
  // that the failed operation leaves the initiating control active and reusable.
  await forget.focus();
  await forget.press("Enter");
  await expect(memoryWindow.getByRole("alert")).toContainText("could not be deleted");
  await expect(row).toBeVisible();
  await expect(forget).toBeFocused();
  const failedForgetRows = memoryWindow.locator(
    '[data-testid="memory-journal-row"][data-outcome="forgotten"]',
  );
  await expect.poll(async () => rowCountSince(failedForgetRows, since)).toBe(0);
  await page.unroute(forgetUrl);
  return forget;
}

async function completeForget(
  context: JournalJourneyContext,
  memoryWindow: Locator,
  forget: Locator,
  memoryId: string,
): Promise<void> {
  await forget.click();
  // The capture row disappears. The Journal then shows the person's record-free decision and
  // the prior policy refusal. Focus stays on the previous neighboring row through the refresh.
  const rows = memoryWindow.getByTestId("memory-journal-row");
  const forgotten = rows.and(memoryWindow.locator('[data-outcome="forgotten"]')).first();
  const refusal = rows.and(memoryWindow.locator('[data-outcome="rejected"]')).first();
  await expect(forgotten.getByText("Deleted", { exact: true })).toBeVisible();
  await expect(forgotten.getByText("You deleted an entry.")).toBeVisible();
  await expect(forgotten.getByRole("button")).toHaveCount(0);
  await expect(refusal.getByText("Refused", { exact: true })).toBeVisible();
  await expect(refusal).toBeFocused();
  await expect.poll(async () => rowCountSince(rows, context.since)).toBe(2);
  await expect(memoryWindow.locator(`[data-memory-id="${memoryId}"]`)).toHaveCount(0);
  await expect(memoryWindow.getByText(/deterministic release window/i)).toHaveCount(0);
  await expect(memoryWindow.getByRole("status")).toHaveText("Entry deleted");
  const { captures } = await fetchRecent(context.request, context.since);
  expect(captures.map(({ outcome }) => outcome)).toEqual(["forgotten", "rejected"]);
  for (const decision of captures) {
    expect(decision).not.toHaveProperty("memoryId");
    expect(decision).not.toHaveProperty("bodyExcerpt");
  }
  await expect
    .poll(async () => retrieveMemoryIds(context.request, context.chat, context.projectPath))
    .not.toContain(memoryId);
}

test.afterEach(() => {
  for (const root of temporaryProjects.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

test.use({ viewport: { width: 1440, height: 1000 } });

test("disabled capture stays empty; secret input stays absent; a captured fact is newest, legible and in use at once; failed Delete is closed; successful Delete removes it from Journal and retrieval @smoke", async ({
  page,
  request,
}, testInfo) => {
  const since = Date.now() - 1_000;
  const { chat, projectPath } = await createChat(request);
  await activateChatModel(request);
  await seedChatWindow(page, chat);
  await page.goto("/");
  const chatWindow = page.getByRole("region", { name: "Chat — Memory Journal E2E" });
  await expect(chatWindow).toBeVisible();
  const round = repetitionTag(testInfo);
  const context = { page, request, chatWindow, chat, projectPath, since, round };
  await exerciseDeniedCaptures(context);
  const { memoryId, memoryWindow, row } = await captureAndOpenJournal(context);
  const forget = await exerciseFailedForget(context, memoryWindow, row, memoryId);
  await completeForget(context, memoryWindow, forget, memoryId);
});

async function openChatWithMemory(page: Page, request: APIRequestContext): Promise<Locator> {
  const { chat } = await createChat(request);
  await activateChatModel(request);
  await seedChatWindow(page, chat);
  await page.addInitScript({ path: createRequire(import.meta.url).resolve("axe-core/axe.min.js") });
  await page.goto("/");
  const chatWindow = page.getByRole("region", { name: "Chat — Memory Journal E2E" });
  await chatWindow.getByRole("button", { name: "Enable MemoriaViva for this chat" }).click();
  return chatWindow;
}

test("find, correct and delete a fact from the memory window and suppress relearning @smoke", async ({
  page,
  request,
}, testInfo) => {
  const chat = await openChatWithMemory(page, request);
  const tag = repetitionTag(testInfo);
  const original = `I catalogue amber looms for workshop ${tag} ${CAPTURE_MARKER}.`;
  const corrected = `I catalogue violet looms for workshop ${tag} ${CAPTURE_MARKER}.`;
  await sendTurn(chat, original);
  const window = await openMemoryWindow(page);
  await findAndCorrect(page, window, original, corrected);
  await window.getByRole("button", { name: "Back", exact: true }).click();
  await window.getByRole("searchbox", { name: "Search" }).fill("violet looms");
  await window
    .getByRole("listitem")
    .filter({ hasText: corrected })
    .getByRole("button", { name: /^Delete/ })
    .click();
  await expect(window.getByText(corrected, { exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Close MemoriaViva window" }).click();
  const since = Date.now();
  await sendTurn(chat, corrected);
  await expect
    .poll(async () => (await fetchRecent(request, since)).captures.map((capture) => capture.reason))
    .toContain("suppressed-by-forget");
  const replaySince = Date.now();
  await sendTurn(chat, original);
  await expect
    .poll(async () =>
      (await fetchRecent(request, replaySince)).captures.map(({ reason }) => reason),
    )
    .toContain("suppressed-by-forget");
  await openMemoryWindow(page);
  await window.getByRole("searchbox", { name: "Search" }).fill("violet looms");
  await expect(window.getByText("Nothing matches your search.").first()).toBeVisible();
  await expect(window.getByText(corrected, { exact: true })).toHaveCount(0);
});

test("reclassifies an existing private memory and keeps its tags and wording @smoke", async ({
  page,
  request,
}, testInfo) => {
  const chat = await openChatWithMemory(page, request);
  const fact = `I prefer linen aprons for workshop ${repetitionTag(testInfo)} ${PREFERENCE_MARKER}`;
  await sendTurn(chat, fact);
  const window = await openMemoryWindow(page);
  const profile = window.getByRole("region", { name: "What Keiko knows about you" });
  await profile.getByRole("button", { name: fact, exact: true }).click();
  await window.getByRole("button", { name: "Correct this memory" }).click();

  const dialog = page.getByRole("dialog", { name: "Correct memory" });
  await expect(dialog.getByRole("textbox", { name: "What Keiko knows" })).toHaveValue(fact);
  await expect(dialog.getByRole("combobox", { name: "Sensitivity" })).toHaveCount(0);
  await dialog.getByText("Tags and sensitivity", { exact: true }).click();
  await dialog.getByRole("combobox", { name: "Sensitivity" }).selectOption("confidential");
  await dialog.getByRole("textbox", { name: "Tags" }).fill("workshop");
  const saved = page.waitForResponse((response) => {
    return (
      response.request().method() === "PATCH" &&
      new URL(response.url()).pathname.startsWith("/api/memory/")
    );
  });
  await dialog.getByRole("button", { name: "Save" }).click();
  const result = await saved;
  expect(result.ok()).toBe(true);
  const read = await request.get(new URL(result.url()).pathname);
  expect(read.ok()).toBe(true);
  expect(await read.json()).toMatchObject({
    memory: {
      body: fact,
      status: "accepted",
      provenance: { sensitivity: "confidential" },
      tags: expect.arrayContaining(["workshop"]),
    },
  });
  await expect(dialog).toHaveCount(0);
  await window.getByRole("button", { name: "Back", exact: true }).click();
  await expect(window.getByText(fact, { exact: true })).toBeVisible();
  await expect(profile.getByRole("button", { name: fact, exact: true })).toHaveCount(0);
});

async function reconcileUnpinFromAnotherSession(
  page: Page,
  request: APIRequestContext,
  row: Locator,
  unpinPath: string,
): Promise<void> {
  const alreadyUnpinned = await request.post(unpinPath, { headers: MUTATION_HEADERS, data: {} });
  expect(alreadyUnpinned.ok()).toBe(true);
  const staleButton = row.getByRole("button", { name: /^Unpin / });
  await expect(staleButton).toBeVisible();
  const conflict = page.waitForResponse(
    (response) => new URL(response.url()).pathname === unpinPath && response.status() === 409,
  );
  await staleButton.click();
  expect(await (await conflict).json()).toMatchObject({ error: { code: "CONFLICT" } });
  await expect(row).toHaveCount(0);
  await expect(
    page
      .getByRole("heading", { name: "MemoriaViva" })
      .or(page.getByRole("button", { name: /^(Pin|Unpin) / }))
      .and(page.locator(":focus")),
  ).toHaveCount(1);
}

test("pinning and unpinning in the memory window change the next answer's profile @smoke", async ({
  page,
  request,
}, testInfo) => {
  const chat = await openChatWithMemory(page, request);
  const fact = `I prefer copper shawls for workshop ${repetitionTag(testInfo)} ${PREFERENCE_MARKER}`;
  await sendTurn(chat, fact);
  const window = await openMemoryWindow(page);
  const profile = window.getByRole("region", { name: "What Keiko knows about you" });
  const row = profile.getByRole("listitem").filter({ hasText: fact });
  await expect(row.getByText(fact, { exact: true })).toBeVisible();
  const pin = page.waitForResponse((response) =>
    /\/api\/memory\/[^/]+\/pin$/u.test(new URL(response.url()).pathname),
  );
  await row.getByRole("button", { name: `Pin ${fact.slice(0, 60)}`, exact: true }).click();
  const unpinPath = new URL((await pin).url()).pathname.replace(/\/pin$/u, "/unpin");
  await expect(
    row.getByRole("button", { name: `Unpin ${fact.slice(0, 60)}`, exact: true }),
  ).toBeVisible();
  const afterPin = await profile.locator(".mc-row").allTextContents();
  await verifyWindowThemes(page);
  await page.getByRole("button", { name: "Close MemoriaViva window" }).click();
  await verifyProfileAnswer(chat, afterPin);
  await openMemoryWindow(page);
  const unpin = row.getByRole("button", { name: `Unpin ${fact.slice(0, 60)}`, exact: true });
  await unpin.focus();
  await unpin.press("Enter");
  await expect(
    window
      .getByRole("listitem")
      .filter({ hasText: fact })
      .getByRole("button", { name: /^Delete/ }),
  ).toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(
    window
      .getByRole("heading", { name: "MemoriaViva" })
      .or(profile.getByRole("button", { name: /^(Pin|Unpin) / }))
      .and(window.locator(":focus")),
  ).toHaveCount(1);
  const afterUnpin = await profile.locator(".mc-row").allTextContents();
  expect(afterUnpin).not.toContain(fact);
  await page.getByRole("button", { name: "Close MemoriaViva window" }).click();
  await verifyProfileAnswer(chat, afterUnpin);
  await openMemoryWindow(page);
  await window.getByText(fact, { exact: true }).click();
  await window.getByRole("button", { name: `Pin ${fact.slice(0, 60)}`, exact: true }).click();
  await expect(
    window.getByRole("button", { name: `Unpin ${fact.slice(0, 60)}`, exact: true }),
  ).toBeVisible();
  await window.getByRole("button", { name: "Back", exact: true }).click();
  await expect(row).toBeVisible();
  const repinned = await profile.locator(".mc-row").allTextContents();
  await page.getByRole("button", { name: "Close MemoriaViva window" }).click();
  await verifyProfileAnswer(chat, repinned);
  await openMemoryWindow(page);
  await reconcileUnpinFromAnotherSession(page, request, row, unpinPath);
  await window.getByText(fact, { exact: true }).click();
  await window.getByRole("button", { name: "Delete this memory" }).click();
  await expect(window.getByText("Memory removed", { exact: true })).toBeVisible();
});

async function findAndCorrect(
  page: Page,
  window: Locator,
  original: string,
  corrected: string,
): Promise<void> {
  const search = window.getByRole("searchbox", { name: "Search" });
  await search.fill("a workshop without a match");
  await expect(window.getByText("Nothing matches your search.").first()).toBeVisible();
  await search.fill("amber looms");
  await window.getByText(original, { exact: true }).click();
  await expect(
    window
      .getByRole("region", { name: "Where this comes from" })
      .getByText("Chat · Memory Journal E2E ·", { exact: false }),
  ).toBeVisible();
  await window.getByRole("button", { name: "Show what you said" }).click();
  await expect(window.getByRole("blockquote")).toHaveText(original);
  await window.getByRole("button", { name: "Correct this memory" }).click();
  const dialog = page.getByRole("dialog", { name: "Correct memory" });
  const input = dialog.getByRole("textbox", { name: "What Keiko knows" });
  await expect(input).toBeFocused();
  await input.fill(corrected);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(window.getByText(corrected, { exact: true })).toBeVisible();
}

async function verifyProfileAnswer(chat: Locator, expected: readonly string[]): Promise<void> {
  await sendTurn(chat, "Profile dispatch probe: calculate twelve squared.");
  const answer = chat.getByText(/^KEIKO_E2E_STREAM_OK profile:/).last();
  await expect(answer).toHaveText(`${REPLY_MARKER} profile: ${expected.join(" | ") || "empty"}`);
}

async function verifyWindowThemes(page: Page): Promise<void> {
  const modes = [
    { colorScheme: "light" },
    { colorScheme: "dark" },
    { colorScheme: "light", contrast: "more" },
    { colorScheme: "dark", contrast: "more" },
    { colorScheme: "dark", forcedColors: "active" },
    { colorScheme: "dark", reducedMotion: "reduce" },
  ] as const;
  for (const mode of modes) {
    await page.emulateMedia({
      contrast: "no-preference",
      forcedColors: "none",
      reducedMotion: "no-preference",
      ...mode,
    });
    await page.evaluate((value) => {
      window.dispatchEvent(new CustomEvent("keiko:theme-change", { detail: value }));
    }, mode.colorScheme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", mode.colorScheme);
    const violations = seriousOrCritical(await runAxe(page, ".memoria-window"));
    expect(violations, formatViolations(violations)).toEqual([]);
  }
}
