import { setTimeout as delay } from "node:timers/promises";
import { URLSearchParams } from "node:url";
import { selectAccessMode } from "../jira-chat-lab/browser-connections.mjs";
import {
  enterComposerText,
  focusWorkflowChat,
  isChatSendRequest,
} from "../jira-chat-lab/browser-workflow-turn.mjs";
import { LabError, requireLab } from "./lab-session.mjs";
import { chatMessages } from "./reads-browser.mjs";
import {
  CSRF_HEADERS,
  minimizeLocalKnowledge,
  privateWorkFolder,
  withProductBrowser,
} from "./release2-walk-support.mjs";

/**
 * A Chat connected to one repository folder as a whole, in one access mode, driven the way a person
 * drives it: typed prompts, the Git confirmation card, Approve or Decline.
 */

const CARD_TITLES = new Set(["Approve MCP action", "Confirm Git change"]);
const TERMINAL_TURN = new Set(["completed", "failed", "cancelled"]);
const CARD_TEXT_LIMIT = 4000;
const TURN_TIMEOUT_MS = 8 * 60_000;

async function createRepositoryChat(page, projectPath, modelId) {
  const creation = await page.request.post("/api/chats", {
    headers: CSRF_HEADERS,
    data: { projectPath, title: "Repository work", selectedModel: modelId },
  });
  requireLab(creation.status() === 201, "chat-setup-refused");
  const { chat } = await creation.json();
  const scope = await page.request.patch(`/api/chats?id=${encodeURIComponent(chat.id)}`, {
    headers: CSRF_HEADERS,
    data: {
      connectedScopes: [{ kind: "workspace-root", relativePaths: [], connectedAtMs: Date.now() }],
    },
  });
  requireLab(scope.ok(), "repository-connection-refused");
  return chat;
}

async function openChatInMode(page, ctx, chat, mode) {
  await page.reload();
  await minimizeLocalKnowledge(page);
  const { region } = await focusWorkflowChat(page, ctx, chat.id);
  await selectAccessMode(page, region, mode);
  const query = new URLSearchParams({ projectPath: ctx.projectPath, id: chat.id });
  const listed = await page.request.get(`/api/chats?${query.toString()}`).then((r) => r.json());
  requireLab(listed.chats?.[0]?.effectiveToolMode === mode, "chat-access-mode-mismatch");
  return region;
}

/**
 * Starts the product on one project, opens a Chat connected to that folder as a whole and sets the
 * mode. `run` gets the page, the pairing context, the chat, its region, the product's state
 * folder, the phase tracker and a `hooks` object whose `beforeDecide(card, approval)` runs just
 * before a card is decided.
 */
export async function withGitChat(options, projectPath, mode, run) {
  const { root, tracker, config, modelId, prefix } = options;
  const directory = privateWorkFolder(root, prefix);
  return await withProductBrowser(
    {
      tracker,
      directory,
      projectPath,
      config,
      modelId,
      activationCode: "chat-model-not-active",
      product: options.product,
    },
    async ({ page, ctx }) => {
      tracker.phase = "chat";
      const chat = await createRepositoryChat(page, projectPath, modelId);
      const region = await openChatInMode(page, ctx, chat, mode);
      return run({ page, ctx, chat, region, directory, tracker, hooks: {} });
    },
  );
}

async function sendPrompt(run, prompt) {
  const before = await chatMessages(run.page, run.ctx, run.chat.id);
  const prior = new Set(before.map(({ id }) => id));
  await enterComposerText(
    run.page,
    run.region.getByRole("textbox", { name: "Chat message", exact: true }),
    prompt,
  );
  const sent = run.page.waitForRequest(isChatSendRequest);
  await run.region.getByRole("button", { name: "Send message", exact: true }).click();
  requireLab((await sent).postDataJSON().chatId === run.chat.id, "turn-wrong-chat");
  return prior;
}

/** Decides the card of one pending approval and records what it showed. */
async function decideCard(run, approval, decline, cards) {
  const caption = decline ? "Decline this action" : "Approve this action";
  const card = run.region
    .getByRole("region")
    .filter({ has: run.page.getByRole("button", { name: caption, exact: true }) })
    .last();
  await card.waitFor({ timeout: 30_000 });
  const title = await card.getAttribute("aria-label");
  cards.push({
    operation: approval.gitWrite?.operation ?? approval.operation ?? "unknown",
    title: CARD_TITLES.has(title) ? title : "other",
    text: (await card.innerText()).slice(0, CARD_TEXT_LIMIT),
  });
  await run.hooks.beforeDecide?.(card, approval);
  await card.getByRole("button", { name: caption, exact: true }).click();
}

function settledTurn(rows, index, exchanges, decided, cards) {
  const user = rows[index];
  const reply = rows.slice(index + 1).find((row) => row.role === "assistant")?.content ?? "";
  const writes = exchanges
    .filter((entry) => entry.result?.data?.operation?.startsWith?.("git."))
    .map((entry) => entry.result.data);
  const reads = exchanges
    .filter((entry) => typeof entry.call?.arguments?.view === "string")
    .map((entry) => ({
      view: entry.call.arguments.view,
      outcome: entry.result?.data?.outcome ?? "none",
    }));
  return {
    turnState: user.turnState,
    reply: typeof reply === "string" ? reply : JSON.stringify(reply),
    writes,
    reads,
    decisions: decided.size,
    cards,
  };
}

/** Decides every approval of the turn that is pending and not decided yet. */
async function decidePending(run, exchanges, decided, cards, decline) {
  for (const { approval } of exchanges) {
    if (approval?.state !== "pending" || decided.has(approval.approvalId)) continue;
    await decideCard(run, approval, decline, cards);
    decided.add(approval.approvalId);
  }
}

/** Sends one prompt the way a person types it, decides each Git card, and returns the settled turn. */
export async function gitChatTurn(
  run,
  prompt,
  { decline = false, timeoutMs = TURN_TIMEOUT_MS } = {},
) {
  const prior = await sendPrompt(run, prompt);
  const decided = new Set();
  const cards = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await chatMessages(run.page, run.ctx, run.chat.id);
    const index = rows.findIndex((row) => row.role === "user" && !prior.has(row.id));
    const exchanges = rows[index]?.toolTranscript?.exchanges ?? [];
    await decidePending(run, exchanges, decided, cards, decline);
    if (index >= 0 && TERMINAL_TURN.has(rows[index].turnState))
      return settledTurn(rows, index, exchanges, decided, cards);
    await delay(500);
  }
  throw new LabError("chat-git-turn-timeout");
}
