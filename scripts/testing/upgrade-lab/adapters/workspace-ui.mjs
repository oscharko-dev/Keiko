// Upgrade lab (#4956): the Keiko workspace as a person drives it, for the version ranges whose
// workspace looks like 1.5.15 to 1.7.x. Every function goes through the interface only: windows
// from the left rail, real buttons, real fields. A read returns a small canonical record of what the
// window shows (no timestamps), so the same record taken in the old and in the new version can be
// compared. A version range whose workspace differs overrides single functions in its adapter.
//
// The only thing replaced is the operating system's file dialog: a headless browser cannot show
// one, so `installNativeDialog` answers the dialog route with the bench's own files, as the e2e
// suites do. Everything after the pick is the product's own path.
import { performance } from "node:perf_hooks";

const WINDOW_TIMEOUT_MS = 60_000;
const ANSWER_TIMEOUT_MS = 120_000;
const INDEX_TIMEOUT_MS = 180_000;
// A list or text loads after its window opens: an item that has not appeared by then is missing.
const PRESENCE_TIMEOUT_MS = 30_000;

const DEFAULT_LABELS = Object.freeze({
  rail: "Primary workspace navigation",
  setupDialog: "Connect Keiko to your internal LLMs",
  chatModel: "e2e-chat-model",
});

/** Answers the product's native file dialog route with `picks()` (absolute file paths). */
export async function installNativeDialog(context, picks) {
  await context.route("**/api/native-file-dialog/capability", (route) =>
    route.fulfill({ json: { supported: true } }),
  );
  await context.route("**/api/native-file-dialog/open", (route) =>
    route.fulfill({
      json: { cancelled: false, selections: picks().map((path) => ({ path, kind: "file" })) },
    }),
  );
}

function rail(page) {
  return page.getByRole("navigation", { name: DEFAULT_LABELS.rail });
}

function windowRegion(page, title) {
  return page.getByRole("region", { name: new RegExp(`^${title}(?: —|$)`, "u") });
}

async function openWindow(page, railLabel, title = railLabel) {
  const region = windowRegion(page, title);
  if ((await region.count()) === 0)
    await rail(page).getByRole("button", { name: railLabel }).click();
  await region.first().waitFor({ timeout: WINDOW_TIMEOUT_MS });
  return region.first();
}

/** Closes the topmost window it can reach: a window restored below another cannot be clicked. */
async function closeOneWindow(closers, count) {
  for (let index = count - 1; index >= 0; index -= 1) {
    const closed = await closers // NOSONAR typescript:S9382 -- one window after another
      .nth(index)
      .click({ timeout: 2_000 })
      .then(
        () => true,
        () => false,
      );
    if (closed) return true;
  }
  return false;
}

/**
 * Closes every open workspace window, so each step starts from the same empty workspace. A window
 * that is still moving or re-rendering is tried again until the deadline.
 */
export async function closeAllWindows(page) {
  const closers = page.getByRole("button", { name: /^Close .+ window$/u });
  const deadline = Date.now() + WINDOW_TIMEOUT_MS;
  for (let count = await closers.count(); count > 0; count = await closers.count()) {
    if (Date.now() > deadline) throw new Error("a workspace window did not close");
    if (!(await closeOneWindow(closers, count))) await page.waitForTimeout(250); // NOSONAR typescript:S9382 -- windows close one after another
  }
}

export async function waitForWorkspace(page) {
  await page
    .getByRole("heading", { name: "Keiko workspace" })
    .waitFor({ timeout: WINDOW_TIMEOUT_MS });
}

export async function setupGateway(page, { baseUrl, token }) {
  const dialog = page.getByRole("dialog", { name: DEFAULT_LABELS.setupDialog });
  await dialog.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  await dialog.getByRole("textbox", { name: "Base URL" }).fill(baseUrl);
  await dialog.getByRole("textbox", { name: "API token" }).fill(token);
  await dialog.getByRole("button", { name: "Test & save" }).click();
  // Versions before the Continue step close the dialog themselves; later ones keep the result.
  const next = dialog.getByRole("button", { name: "Continue", exact: true });
  const waits = { timeout: ANSWER_TIMEOUT_MS };
  const offered = await Promise.any([
    dialog.waitFor({ state: "hidden", ...waits }).then(() => false),
    next.waitFor(waits).then(() => true),
  ]);
  if (offered) await next.click();
  await dialog.waitFor({ state: "hidden", ...waits });
}

/**
 * True when the page shows the gateway setup (a version that lost its gateway connection shows it
 * instead of the workspace's rail, once its session has loaded).
 */
export function gatewaySetupShown(page) {
  return appears(page.getByRole("dialog", { name: DEFAULT_LABELS.setupDialog }));
}

export async function settingsTab(page, tab) {
  const settings = await openWindow(page, "Settings");
  await settings.getByRole("button", { name: tab, exact: true }).click();
  return settings;
}

/**
 * True once `locator` is there, false when it has not appeared within the presence time. Any other
 * failure (a closed or crashed page) is thrown, so it ends as unreadable and never as a loss.
 */
export function appears(locator, timeoutMs = PRESENCE_TIMEOUT_MS) {
  return locator.waitFor({ timeout: timeoutMs }).then(
    () => true,
    (error) => {
      if (error?.name === "TimeoutError") return false;
      throw error;
    },
  );
}

/** Polls `probe` until it answers true; false when it did not within `timeoutMs`. */
export async function settles(page, probe, timeoutMs = WINDOW_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (await probe()) return true; // NOSONAR typescript:S9382 -- a poll is sequential by design
    await page.waitForTimeout(200); // NOSONAR typescript:S9382 -- a poll is sequential by design
  }
  return false;
}

export async function settled(page, probe, what, timeoutMs = WINDOW_TIMEOUT_MS) {
  if (!(await settles(page, probe, timeoutMs))) throw new Error(`${what} did not settle`);
}

// ---------------------------------------------------------------- settings stored by the server

// The field shows the typed value at once. A value the seed sets is stored once its "Source: user"
// line appears; a value that was the user's already shows that line before, so a use proves its
// store by reading the value back from a reopened window (useServerSettings).
async function setSpin(page, settings, name, value) {
  const field = settings.getByRole("spinbutton", { name });
  await field.fill(value);
  await field.press("Enter");
  await settled(page, async () => (await field.inputValue()) === value, name);
  await settings
    .getByRole("article", { name })
    .getByText("Source: user", { exact: true })
    .waitFor({ timeout: WINDOW_TIMEOUT_MS });
}

async function editorSettings(page) {
  const settings = await settingsTab(page, "Editor");
  const field = settings.getByRole("spinbutton", { name: "Font size" });
  await field.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  await settled(page, async () => (await field.inputValue()) !== "", "the editor settings");
  return settings;
}

async function spinState(settings, name) {
  const article = settings.getByRole("article", { name });
  const value = await article.getByRole("spinbutton", { name }).inputValue();
  const user = (await article.getByText("Source: user", { exact: true }).count()) > 0;
  return { value, scope: user ? "user" : "default" };
}

export async function seedServerSettings(page, { fontSize, tabSize }) {
  const settings = await editorSettings(page);
  await setSpin(page, settings, "Font size", fontSize);
  await setSpin(page, settings, "Tab size", tabSize);
  await closeAllWindows(page);
}

export async function readServerSettings(page) {
  const settings = await editorSettings(page);
  const record = {
    fontSize: await spinState(settings, "Font size"),
    tabSize: await spinState(settings, "Tab size"),
  };
  await closeAllWindows(page);
  return record;
}

async function storedTabSize(page, value) {
  const settings = await editorSettings(page);
  await setSpin(page, settings, "Tab size", value);
  await closeAllWindows(page);
  return (await readServerSettings(page)).tabSize.value === value;
}

/** The store still works: a changed value is read back from a reopened window, then put back. */
export async function useServerSettings(page, { tabSize }) {
  const probe = tabSize === "3" ? "5" : "3";
  let usable = false;
  try {
    usable = await storedTabSize(page, probe);
  } finally {
    // Put the seeded value back even when the probe failed, so a later start reads the seed.
    usable = (await storedTabSize(page, tabSize)) && usable;
  }
  return usable;
}

// ---------------------------------------------------------------- settings stored by the browser

async function gridSlider(page) {
  const settings = await settingsTab(page, "General");
  const slider = settings.getByRole("slider", { name: "Workspace grid strength" });
  await slider.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  return slider;
}

export async function seedBrowserSettings(page, { gridSteps }) {
  const slider = await gridSlider(page);
  const before = await slider.inputValue();
  await slider.focus();
  for (let step = 0; step < gridSteps; step += 1) await slider.press("ArrowRight"); // NOSONAR typescript:S9382 -- key presses are sequential
  // A seed that leaves the default in place could not tell a lost value from a kept one.
  await settled(page, async () => (await slider.inputValue()) !== before, "the grid strength");
  await closeAllWindows(page);
  await rail(page).getByRole("button", { name: "Light mode" }).click();
  await rail(page)
    .getByRole("button", { name: "Dark mode" })
    .waitFor({ timeout: WINDOW_TIMEOUT_MS });
}

/** Loads the page again on the same profile and session: what survives was stored. */
export async function reloadWorkspace(page) {
  await page.reload();
  await waitForWorkspace(page);
  await closeAllWindows(page);
}

export async function readBrowserSettings(page) {
  // The page applies its stored theme in an effect after the first paint: the theme is read once
  // the Settings window stands, not at once.
  const slider = await gridSlider(page);
  const theme =
    (await rail(page).getByRole("button", { name: "Dark mode" }).count()) > 0 ? "light" : "dark";
  const grid = await slider.inputValue();
  await closeAllWindows(page);
  return { theme, grid };
}

/** The stored theme is the one the page applies. */
export async function useBrowserSettings(page, { theme }) {
  const applied = await page.evaluate(() => {
    const root = globalThis.document.documentElement;
    return `${root.className} ${root.dataset.theme ?? ""}`;
  });
  return applied.split(/\s+/u).includes(theme);
}

// ---------------------------------------------------------------- model connection

function modelRow(settings) {
  return settings
    .getByRole("region", { name: "Models" })
    .getByRole("listitem")
    .filter({ hasText: DEFAULT_LABELS.chatModel });
}

// The row's state once the restore has settled: active, not active, or offering activation.
const MODEL_STATE = /\b(Active|Not active|Activate)\b/u;

export async function readModelConnection(page) {
  const settings = await settingsTab(page, "Models");
  const connection = settings.getByRole("region", { name: "Connection" });
  await connection.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  // Only the status label itself: "Gateway connected, but none of the models …" is not connected.
  const connectedLabel = connection.getByText("Connected", { exact: true }).first();
  const row = modelRow(settings);
  if (!(await appears(row.first()))) {
    // Without the model there is nothing to wait for: the label is read as it stands.
    return {
      connected: (await connectedLabel.count()) > 0,
      model: undefined,
      active: false,
      tools: false,
    };
  }
  let text = "";
  // A row whose state never settles is read as it stands: that is what a person sees.
  await settles(page, async () => {
    text = (await row.first().innerText()).replaceAll(/\s+/gu, " ");
    return MODEL_STATE.test(text);
  });
  return {
    // The section reads "Configured" while models load and the readiness is unknown; "Connected"
    // follows once both are there, so it is waited for, not counted once.
    connected: await appears(connectedLabel),
    model: DEFAULT_LABELS.chatModel,
    active: /\bActive\b/u.test(text) && !/\bNot active\b/u.test(text),
    tools: /\bUses tools\b/u.test(text),
  };
}

/** A person whose model is no longer active activates it again; later checks need a model. */
export async function activateModel(page) {
  const settings = await settingsTab(page, "Models");
  const row = modelRow(settings).first();
  const activate = row.getByRole("button", { name: /^(Activate|Check again)/u });
  if ((await activate.count()) > 0) await activate.first().click();
  await row.getByText(/\bActive\b/u).waitFor({ timeout: ANSWER_TIMEOUT_MS });
  await closeAllWindows(page);
}

// ---------------------------------------------------------------- chat

async function newChat(page, title) {
  await closeAllWindows(page);
  await rail(page).getByRole("button", { name: "New chat" }).click();
  const dialog = page.getByRole("dialog", { name: /New Chat window/u });
  await dialog.getByRole("textbox").fill(title);
  await dialog.getByRole("button", { name: "Open Chat" }).click();
  const chat = windowRegion(page, `Chat — ${title}`).first();
  await chat.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  return chat;
}

async function send(chat, text) {
  const log = chat.getByRole("log", { name: "Conversation" });
  const before = await log.getByRole("article").count();
  await chat.getByRole("textbox", { name: "Chat message" }).fill(text);
  await chat.getByRole("button", { name: "Send message" }).click();
  // An answer offers "Copy answer" while it still streams; it is complete once the send button
  // reads "Send message" again. Closing the window before that cancels the turn, and the product
  // then stores it as cancelled without its answer.
  await log
    .getByRole("article")
    .nth(before + 1)
    .getByRole("button", { name: "Copy answer" })
    .waitFor({ timeout: ANSWER_TIMEOUT_MS });
  await chat
    .getByRole("button", { name: "Send message", exact: true })
    .waitFor({ timeout: ANSWER_TIMEOUT_MS });
}

/** Since the composer's one-row bar, Attach stands behind the plus; before, it was the plus. */
async function pressAttach(page, chat) {
  const attach = page.getByRole("button", { name: "Attach file", exact: true });
  const plus = chat.locator("[data-composer-plus]");
  await attach.or(plus).first().waitFor({ timeout: WINDOW_TIMEOUT_MS });
  if (await plus.isVisible()) await plus.click();
  await attach.click();
}

/** A new chat with the attachment and `turns`; `afterTurn()` runs once each turn is answered. */
export async function seedChat(
  page,
  { title, attachment, turns, beforeFirstTurn = () => undefined, afterTurn = () => undefined },
) {
  const chat = await newChat(page, title);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), pressAttach(page, chat)]);
  await chooser.setFiles(attachment);
  await chat
    .getByText(/upgrade-lab-notes\.txt/u)
    .first()
    .waitFor({ timeout: WINDOW_TIMEOUT_MS });
  // Counted once the file is attached: a request the attaching itself made is not the first turn's.
  await beforeFirstTurn();
  for (const turn of turns) {
    await send(chat, turn); // NOSONAR typescript:S9382 -- turns are sequential
    await afterTurn(); // NOSONAR typescript:S9382 -- counted between the turns
  }
  await closeAllWindows(page);
}

async function openChatFromHistory(page, title) {
  await closeAllWindows(page);
  const history = await openWindow(page, "Chat History");
  const entry = history.getByRole("button", { name: new RegExp(`^${title}\\b`, "u") });
  await history.getByRole("tabpanel").first().waitFor({ timeout: WINDOW_TIMEOUT_MS });
  if (!(await appears(entry.first()))) return undefined;
  await entry.first().click();
  const chat = windowRegion(page, `Chat — ${title}`).first();
  await chat.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  // A chat whose messages are gone still opens: it is then read with no turns, a changed record.
  await appears(chat.getByRole("log", { name: "Conversation" }).getByRole("article").first());
  return chat;
}

// One entry per turn: its text, and the turn's own status when it shows one ("Turn cancelled").
// The time of day is left out; it is not what a person's data is.
function conversationRecord(log) {
  return log.evaluate((element) => ({
    turns: [...element.querySelectorAll("article")].map((article) => {
      const text = [...article.querySelectorAll("p")]
        .filter((p) => p.closest("[role=region],[role=alert],[role=group],[role=note]") === null)
        .map((p) => p.textContent.trim())
        .join("\n");
      const status = [...article.querySelectorAll("[role=status], output")]
        .map((node) => node.textContent.trim())
        .filter(Boolean);
      return status.length === 0 ? text : `${text} [${status.join(", ")}]`;
    }),
  }));
}

export async function readChat(page, { title }) {
  const chat = await openChatFromHistory(page, title);
  if (chat === undefined) return undefined;
  const record = await conversationRecord(chat.getByRole("log", { name: "Conversation" }));
  await closeAllWindows(page);
  return { title, ...record };
}

/** Continues the chat; returns the conversation it then shows, or undefined when it did not answer. */
export async function useChat(page, { title, text }) {
  const chat = await openChatFromHistory(page, title);
  if (chat === undefined) return undefined;
  await send(chat, text);
  const record = await conversationRecord(chat.getByRole("log", { name: "Conversation" }));
  await closeAllWindows(page);
  const answered = record.turns.at(-2) === text && record.turns.at(-1).length > 0;
  return answered ? { title, ...record } : undefined;
}

/** A fresh chat that sends one turn: the model connection carries an answer. */
export async function useModelConnection(page, { title, text }) {
  const chat = await newChat(page, title);
  await send(chat, text);
  const record = await conversationRecord(chat.getByRole("log", { name: "Conversation" }));
  await closeAllWindows(page);
  return record.turns.length >= 2 && record.turns.at(-1).length > 0;
}

// ---------------------------------------------------------------- repository

// How long the picker may still take to replace a connect panel whose list has loaded.
const PICKER_SETTLE_MS = 5_000;

/**
 * The Git window with its repository picker, or with its connect panel (`connect: true`): a window
 * whose remembered repository cannot be opened any more shows that panel instead of the picker.
 * Every fresh window shows the panel while it loads its list and then selects a repository, so the
 * panel counts only once the list has loaded and the picker has stayed away.
 */
async function gitWindow(page) {
  const git = await openWindow(page, "Git");
  const combo = git.getByRole("combobox", { name: "Repository" });
  const panel = git.getByRole("heading", { name: "No repository connected" });
  const panelFirst = await Promise.any([
    combo.waitFor({ timeout: WINDOW_TIMEOUT_MS }).then(() => false),
    panel.waitFor({ timeout: WINDOW_TIMEOUT_MS }).then(() => true),
  ]);
  if (!panelFirst) return { git, combo, connect: false };
  await git
    .getByText("Loading repositories…")
    .waitFor({ state: "hidden", timeout: WINDOW_TIMEOUT_MS });
  const connect = !(await appears(combo, PICKER_SETTLE_MS));
  return { git, combo, connect };
}

/**
 * On the connect panel a person opens the repository from its Recent list; one not listed there,
 * one shown as unavailable (a disabled entry) or one that does not open is not there for the person.
 */
async function openFromRecent(git, name) {
  const entry = git.getByRole("button", { name: new RegExp(`^${name}\\s`, "u") }).first();
  if (!(await appears(entry)) || !(await entry.isEnabled())) return undefined;
  await entry.click();
  const branch = git.getByRole("button", { name: /^Branch: /u });
  return (await appears(branch, WINDOW_TIMEOUT_MS)) ? git : undefined;
}

async function clickConnectRepository(git) {
  try {
    await git
      .getByRole("button", { name: "Connect repository", exact: true })
      .click({ timeout: PICKER_SETTLE_MS });
    return true;
  } catch (error) {
    if (error?.name !== "TimeoutError") throw error;
    return false;
  }
}

export async function seedRepository(page, { path }) {
  await closeAllWindows(page);
  const { git, combo, connect } = await gitWindow(page);
  const deadline = performance.now() + WINDOW_TIMEOUT_MS;
  // The picker can replace the panel before the connect button is actionable.
  if (!connect || !(await clickConnectRepository(git))) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new Error("the Git repository picker did not become available");
    await combo.waitFor({ timeout: remaining });
    await combo.click();
    await page.getByRole("option", { name: "Add repository" }).click();
  }
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.getByRole("textbox", { name: "Local repository path" }).fill(path);
  await dialog.getByRole("button", { name: "Open repository" }).click();
  await dialog.waitFor({ state: "hidden", timeout: WINDOW_TIMEOUT_MS });
  await closeAllWindows(page);
}

const LOADING_BRANCHES = "Loading branches";

async function selectRepository(page, name) {
  const { git, combo, connect } = await gitWindow(page);
  if (connect) return openFromRecent(git, name);
  await combo.click();
  // A repository listed as unavailable (a disabled option) is not there for a person either.
  const option = page.getByRole("option", { name: new RegExp(`^${name},`, "u") });
  if (!(await appears(option.first())) || !(await option.first().isEnabled())) {
    await page.keyboard.press("Escape");
    return undefined;
  }
  await option.first().click();
  await git.getByRole("button", { name: /^Branch: /u }).waitFor({ timeout: WINDOW_TIMEOUT_MS });
  return git;
}

export async function readRepository(page, { name }) {
  await closeAllWindows(page);
  const git = await selectRepository(page, name);
  if (git === undefined) return undefined;
  // The panel re-mounts once more after the repository loads and falls back to Changes: select
  // History again until its commit list is really there.
  const history = git.getByRole("tab", { name: "History" });
  const commit = git.getByRole("list", { name: "Commit history" }).getByRole("button").first();
  const listed = await settles(page, async () => {
    // A click that misses a panel still re-mounting is simply tried again on the next poll.
    if ((await history.getAttribute("aria-selected")) !== "true")
      await history.click({ timeout: 5_000 }).catch(() => false);
    return appears(commit, 2_000);
  });
  // The branch is read once it has loaded; one that never loads reads "Loading branches", and one
  // that never shows "No branch": both a changed record.
  const branchButton = git.getByRole("button", { name: /^Branch: /u });
  let branch = "";
  await settles(page, async () => {
    branch = ((await branchButton.getAttribute("aria-label")) ?? "")
      .replace(/^Branch: /u, "")
      .trim();
    return branch !== LOADING_BRANCHES;
  });
  // The commit's subject and short id; the author's initials and the date around them are left out.
  // A history that never lists a commit reads as no head: a changed record, not a failed read.
  const head = listed
    ? (/(\S+)\s+([0-9a-f]{7,40})\b/u
        .exec(await commit.innerText())
        ?.slice(1)
        .join(" ") ?? "")
    : "";
  await closeAllWindows(page);
  return { name, branch, head };
}

export async function useRepository(page, { name, file, marker }) {
  await closeAllWindows(page);
  const git = await selectRepository(page, name);
  if (git === undefined) return false;
  await git.getByRole("button", { name: "Open Files" }).click();
  const files = windowRegion(page, "Files").first();
  const [folder, leaf] = file.split("/");
  await files.getByRole("treeitem", { name: folder, exact: true }).click();
  await files
    .getByRole("treeitem", { name: new RegExp(`^${leaf.replace(".", "\\.")}`, "u") })
    .click();
  const preview = page.getByRole("dialog", { name: leaf });
  await preview.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  const shown = await appears(preview.getByText(marker).first());
  await preview.getByRole("button", { name: "Close preview" }).click();
  await closeAllWindows(page);
  return shown;
}

// ---------------------------------------------------------------- Knowledge Pod

async function podsWindow(page) {
  await closeAllWindows(page);
  const pods = await openWindow(page, "Knowledge Pods");
  await pods
    .getByRole("status")
    .filter({ hasText: /Knowledge Pods?$/u })
    .first()
    .waitFor({ timeout: WINDOW_TIMEOUT_MS });
  return pods;
}

export async function seedPod(page, { name, documents }) {
  const pods = await podsWindow(page);
  await pods.getByRole("button", { name: "Create pod" }).click();
  await page.getByRole("menuitem", { name: /^Documents/u }).click();
  const dialog = page.getByRole("dialog", { name: /^(New|Create) Knowledge Pod$/u });
  await dialog.getByRole("textbox", { name: /^(Name|Knowledge Pod display name)$/u }).fill(name);
  await dialog.getByRole("button", { name: /^(Create pod|Create Knowledge Pod)$/u }).click();
  await pods.getByRole("button", { name: "Add documents", exact: true }).click();
  await page.getByRole("menuitem", { name: "Files…", exact: true }).click();
  await pods
    .getByText(new RegExp(`^Ready · ${String(documents)} documents`, "u"))
    .waitFor({ timeout: INDEX_TIMEOUT_MS });
  await closeAllWindows(page);
}

async function openPod(page, name) {
  const pods = await podsWindow(page);
  const open = pods.getByRole("button", { name: `Open Knowledge Pod ${name}` });
  // The list loads after the window opens: a Pod that has not appeared by then is missing.
  if (!(await appears(open))) return undefined;
  await open.click();
  await pods.getByRole("heading", { name, level: 1 }).waitFor({ timeout: WINDOW_TIMEOUT_MS });
  return pods;
}

/**
 * The Pod's name and how many documents it holds, ready to search. The same record in every version
 * range, whatever its window looks like; a Pod that is not ready reports no documents.
 */
export async function readPod(page, { name }) {
  const pods = await openPod(page, name);
  if (pods === undefined) return undefined;
  // A Pod still processing after the start is waited for: only a settled state counts. One that
  // never settles counts no ready documents, a changed record.
  const state = pods.getByText(/^(Ready|Empty|Needs)/u).first();
  const shown = await appears(state, INDEX_TIMEOUT_MS);
  const match = shown ? /^Ready · (\d+) documents?/u.exec((await state.innerText()).trim()) : null;
  await closeAllWindows(page);
  return { name, documents: match === null ? 0 : Number(match[1]) };
}

/** Asks the Pod in a chat; the answer must arrive and name the Pod's documents as references. */
export async function usePod(page, { name, question }) {
  const pods = await openPod(page, name);
  if (pods === undefined) return { answered: false, references: 0 };
  await pods.getByRole("button", { name: `Use in chat: ${name}` }).click();
  const chat = windowRegion(page, "Chat").last();
  await chat.waitFor({ timeout: WINDOW_TIMEOUT_MS });
  // The Pod joins the chat once its pill offers to disconnect it; a question sent before that is
  // asked without the Pod.
  await chat
    .getByRole("button", { name: `Disconnect ${name} from chat`, exact: true })
    .first()
    .waitFor({ timeout: WINDOW_TIMEOUT_MS });
  await send(chat, question);
  const evidence = chat
    .getByRole("group")
    .filter({ hasText: /Knowledge evidence/u })
    .last();
  const text = (await appears(evidence, 10_000)) ? await evidence.innerText() : "";
  const match = /(\d+)\s*\/\s*\d+\s+references/u.exec(text);
  await closeAllWindows(page);
  return { answered: true, references: match === null ? 0 : Number(match[1]) };
}
