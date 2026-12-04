import { workspaceStorageArgs } from "./support/workspace-storage.js";
import { activateChatModel } from "./support/chat-model-activation.js";
import { repetitionTag } from "./support/repetition.js";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHAT_MODEL_ID = "e2e-chat-model";
const REPLY_MARKER = "KEIKO_E2E_STREAM_OK";
const CAPTURE_MARKER = "KEIKO_E2E_JOURNAL_CAPTURE";
const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const temporaryProjects: string[] = [];

interface ChatResponse {
  readonly chat: { readonly id: string; readonly title: string };
}

interface RecentCapture {
  readonly outcome: "captured" | "proposed" | "auto-accepted" | "rejected" | "forgotten";
  readonly occurredAt: number;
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
  // names no mode, because no approval was asked for.
  await expect(row.getByText("Auto-captured")).toBeVisible();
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

async function keepCapture(
  context: JournalJourneyContext,
  memoryId: string,
  row: Locator,
): Promise<void> {
  const keep = row.getByRole("button", { name: "Keep" });
  await keep.click();
  await expect(keep).toHaveAttribute("aria-pressed", "true");
  await expect(row.getByText("Kept")).toBeVisible();
  await expect
    .poll(async () => retrieveMemoryIds(context.request, context.chat, context.projectPath))
    .toContain(memoryId);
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
  const forget = row.getByRole("button", { name: "Forget" });
  // Safari/WebKit intentionally does not focus a button merely because a pointer clicked it.
  // Exercise the keyboard path so the focus-retention assertion is portable and still proves
  // that the failed operation leaves the initiating control active and reusable.
  await forget.focus();
  await forget.press("Enter");
  await expect(memoryWindow.getByRole("alert")).toContainText("could not be forgotten");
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
  await expect(forgotten.getByText("Forgotten", { exact: true })).toBeVisible();
  await expect(
    forgotten.getByText("You asked Keiko to forget a memory. It was deleted."),
  ).toBeVisible();
  await expect(forgotten.getByRole("button")).toHaveCount(0);
  await expect(refusal.getByText("Refused", { exact: true })).toBeVisible();
  await expect(refusal).toBeFocused();
  await expect.poll(async () => rowCountSince(rows, context.since)).toBe(2);
  await expect(memoryWindow.locator(`[data-memory-id="${memoryId}"]`)).toHaveCount(0);
  await expect(memoryWindow.getByText(/deterministic release window/i)).toHaveCount(0);
  await expect(memoryWindow.getByRole("status")).toHaveText("Memory forgotten");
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

test("disabled capture stays empty; secret input stays absent; a captured fact is newest, legible and in use at once; Keep acknowledges it; failed Forget is closed; successful Forget removes it from Journal and retrieval @smoke", async ({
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
  await keepCapture(context, memoryId, row);
  const forget = await exerciseFailedForget(context, memoryWindow, row, memoryId);
  await completeForget(context, memoryWindow, forget, memoryId);
});
