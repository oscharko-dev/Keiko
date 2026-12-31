import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { activateChatModel, E2E_CHAT_MODEL_ID } from "./support/chat-model-activation.js";
import { workspaceStorageArgs } from "./support/workspace-storage.js";

// Chat turns through the real stack (browser -> BFF -> gateway -> loopback provider), with no
// mocked route: five parallel answers leave the page's other requests their connections
// (ADR-0114 D9), and a conversation longer than its first page can be read to its beginning (D5).
// KEIKO_E2E_SCREENSHOT_DIR, when set, keeps review screenshots.

const MUTATION_HEADERS = { "X-Keiko-CSRF": "1" };
const PARALLEL_CHATS = 5;
const PARALLEL_TABS = 4;
// Measured 0.3 to 0.8 s. A wait for a connection took up to 9 s; the unit tests of
// browser-stream-capacity pin the notice that ends it.
const FIRST_WORD_MS = 4_000;
const TURN_PAGE_PATH = "/api/desktop/chat/turns";
const TURN_PATH = "/api/desktop/chat/stream";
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

async function createProject(request: APIRequestContext): Promise<string> {
  const path = mkdtempSync(join(tmpdir(), "keiko-e2e-chat-turns-"));
  projects.push(path);
  writeFileSync(join(path, "README.md"), "# Chat turns fixture\n", "utf8");
  const project = await request.post("/api/projects", {
    headers: MUTATION_HEADERS,
    data: { path, name: "Chat turns E2E" },
  });
  expect(project.ok(), await project.text()).toBe(true);
  return path;
}

async function createChat(
  request: APIRequestContext,
  projectPath: string,
  title: string,
): Promise<OpenedChat> {
  const created = await request.post("/api/chats", {
    headers: MUTATION_HEADERS,
    data: { projectPath, title, selectedModel: E2E_CHAT_MODEL_ID },
  });
  expect(created.status()).toBe(201);
  return ((await created.json()) as { readonly chat: OpenedChat }).chat;
}

async function openChats(page: Page, chats: readonly OpenedChat[]): Promise<readonly Locator[]> {
  const windows = chats.map(({ id, title }, index) => ({
    id: `e2e-chat-turns-${String(index)}`,
    type: "chat",
    x: 60 + (index % 3) * 500,
    y: 20 + Math.floor(index / 3) * 470,
    w: 490,
    h: 460,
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

async function send(chat: Locator, text: string): Promise<void> {
  const composer = chat.getByRole("textbox", { name: "Chat message" });
  await composer.fill(text);
  await composer.press("Enter");
}

/** The question itself, not its entry in the question map. */
function question(transcript: Locator, turn: number): Locator {
  return transcript
    .locator("[data-chat-question-id]")
    .getByText(`Question number ${String(turn)}.`, { exact: true });
}

/** Hidden turns render as the reader comes near them, so the top is reached in several steps. */
async function scrollUpTo(transcript: Locator, target: Locator): Promise<void> {
  await expect(async () => {
    await transcript.evaluate((element) => {
      element.scrollTop = 0;
    });
    await expect(target).toBeInViewport({ timeout: 500 });
  }).toPass();
}

async function keepScreenshot(page: Page, name: string): Promise<void> {
  const directory = process.env.KEIKO_E2E_SCREENSHOT_DIR;
  if (directory === undefined || directory === "") return;
  await page.screenshot({ path: join(directory, `${name}.png`) });
}

test("sends a plain chat turn with hidden memory disabled @smoke", async ({ page, request }) => {
  const chat = await createChat(request, await createProject(request), "Memory disabled");
  const [region] = await openChats(page, [chat]);
  if (region === undefined) throw new Error("Missing Chat fixture");
  const sent = page.waitForRequest(
    (turn) => turn.method() === "POST" && new URL(turn.url()).pathname === TURN_PATH,
  );
  await region.getByRole("textbox", { name: "Chat message" }).fill("Summarize the release notes.");
  await region.getByRole("button", { name: "Send message" }).click();
  expect((await sent).postDataJSON()).toMatchObject({
    chatId: chat.id,
    memory: { enabled: false },
  });
});

test("five parallel answers share one connection and leave the page responsive @smoke", async ({
  page,
  request,
}) => {
  const projectPath = await createProject(request);
  const created: OpenedChat[] = [];
  for (let index = 1; index <= PARALLEL_CHATS; index += 1)
    created.push(await createChat(request, projectPath, `Parallel ${String(index)}`));
  const requests: string[] = [];
  page.on("request", (sent) => requests.push(new URL(sent.url()).pathname));
  const chats = await openChats(page, created);

  for (const chat of chats)
    await send(chat, "KEIKO_E2E_PACED delay=200 cps=60 chars=900 Summarize the release notes.");
  for (const chat of chats)
    await expect(chat.getByText("Keiko waits.").first()).toBeVisible({ timeout: FIRST_WORD_MS });
  await keepScreenshot(page, "five-parallel-answers");

  // Every answer is still open here. On connections of their own they left one of the six.
  const settled = await page.evaluate(async (count) => {
    const reads = Array.from({ length: count }, () =>
      fetch("/api/models", { cache: "no-store", signal: AbortSignal.timeout(3_000) }),
    );
    return (await Promise.all(reads)).map((response) => response.status);
  }, 12);
  expect(settled).toEqual(Array.from({ length: 12 }, () => 200));
  for (const chat of chats) await expect(chat.getByText("Receiving response")).toBeVisible();

  for (const chat of chats)
    await expect(chat.getByText("Receiving response")).toHaveCount(0, {
      timeout: 40_000,
    });
  expect(requests.filter((path) => path === TURN_PATH)).toHaveLength(PARALLEL_CHATS);
  expect(requests.filter((path) => path === TURN_PAGE_PATH)).toHaveLength(1);
});

// #71: the tabs of a browser share its few connections, and every tab holds some of its own.
test("four tabs answer at the same time, and none waits for another @smoke", async ({
  page,
  context,
  request,
}) => {
  const projectPath = await createProject(request);
  const created: OpenedChat[] = [];
  for (let index = 1; index <= PARALLEL_TABS; index += 1)
    created.push(await createChat(request, projectPath, `Tab ${String(index)}`));
  // Every tab shows the same windows (#4667); each one asks in a chat of its own.
  const chats: Locator[] = [];
  for (let index = 0; index < PARALLEL_TABS; index += 1) {
    const tab = index === 0 ? page : await context.newPage();
    const own = (await openChats(tab, created))[index];
    if (own === undefined) throw new Error("The conversation window did not open.");
    await own.getByRole("textbox", { name: "Chat message" }).waitFor();
    chats.push(own);
  }
  for (const chat of chats) {
    await chat.page().bringToFront();
    await send(chat, "KEIKO_E2E_PACED delay=200 cps=60 chars=2400 Summarize the release notes.");
    // The other answers are still running for half a minute; the first word comes all the same.
    await expect(chat.getByText("Keiko waits.").first()).toBeVisible({ timeout: FIRST_WORD_MS });
  }
  for (const chat of chats) await expect(chat.getByText("Receiving response")).toBeVisible();
});

test("a long conversation can be read back to its first message @smoke", async ({
  page,
  request,
}) => {
  const projectPath = await createProject(request);
  const long = await createChat(request, projectPath, "Long conversation");
  for (let turn = 1; turn <= 110; turn += 1) {
    const sent = await request.post("/api/desktop/chat", {
      headers: MUTATION_HEADERS,
      data: { chatId: long.id, projectPath, content: `Question number ${String(turn)}.` },
    });
    expect(sent.ok(), await sent.text()).toBe(true);
  }
  const [chat] = await openChats(page, [long]);
  if (chat === undefined) throw new Error("The conversation window did not open.");
  const transcript = chat.getByRole("log");
  await expect(question(transcript, 110)).toBeVisible();
  const earlier = chat.getByRole("button", { name: "Show earlier messages" });
  await scrollUpTo(transcript, earlier);
  await keepScreenshot(page, "earlier-messages-button");
  const anchor = question(transcript, 11);
  const before = await anchor.boundingBox();
  await earlier.press("Enter");
  await expect(earlier).toHaveCount(0);
  const after = await anchor.boundingBox();
  // What the person was reading stays where it was.
  expect(Math.abs((after?.y ?? Number.NaN) - (before?.y ?? Number.NaN))).toBeLessThanOrEqual(2);
  await expect(transcript).toBeFocused();
  await scrollUpTo(transcript, question(transcript, 1));
  await keepScreenshot(page, "earlier-messages-first");
});
