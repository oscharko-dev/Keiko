// FU-1221-27.1. A direct, installed-product diagnostic. One page and one origin per theme.
// The release lab owns installation verification, pairing, the native runner and loopback model.
// Run on the qualification Mac after its owner releases the browser and build gates:
// node scripts/testing/installed-stream-overlap.mjs <private-candidate>/artifact.json
// Exit 0 requires both themes and rejection of the late and parked trace mutations.
import { createHash, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { setInterval as frames } from "node:timers/promises";
import { URL, URLSearchParams } from "node:url";
import { codingWorkbenchWindowId } from "@oscharko-dev/keiko-contracts/bff-wire";
import { expect } from "@playwright/test";
import { recordDelta, verifyProgress } from "./installed-stream-overlap-proof.mjs";
import { activateWindow } from "../../tests/e2e/support/window-chrome.ts";
import { createChatRecord } from "./release-lab/chat/session.mjs";
import { check, failureCode, withCaseCleanup } from "./release-lab/desktop/proof.mjs";
import {
  installed,
  requireUnchangedInstallations,
  scratch,
} from "./release-lab/qualification/installed.mjs";
import {
  fixtureRunSnapshot,
  openInstalledWorkbenchSession,
  startFixtureRun,
} from "./release-lab/workbench/chaos.mjs";
import {
  chooseCodingRepository,
  matchesRepositoryStart,
} from "./release-lab/workbench/repository.mjs";

const slots = [0, 1, 2, 3, 4];
const period = 250;
const deltas = 480;
const folders = slots.map((slot) => "stream-chat-" + String(slot));
const workspaces = slots.map((slot) => "stream-project-" + String(slot));

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function chunk(stream, delta, finish = null) {
  const part = {
    id: stream.id,
    object: "chat.completion.chunk",
    created: 0,
    model: stream.model,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(finish === null
      ? {}
      : { usage: { prompt_tokens: 80, completion_tokens: deltas, total_tokens: deltas + 80 } }),
  };
  stream.reply.write("data: " + JSON.stringify(part) + "\n\n");
}

// Each response has its own clock. Waiting for the tenth request before producing any bytes
// would turn an admission limit into a fixture deadlock. No provider timestamp counts as UI progress.
function startStream(lane, reply, body) {
  check(lane.turn.attempts === 1 && body.stream === true, "stream-admission");
  check(body.model === lane.modelId, "stream-model");
  const stream = { id: "chatcmpl-" + lane.turn.marker, reply, model: body.model };
  reply.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  chunk(stream, { role: "assistant" });
  lane.reply = reply;
  lane.opened = performance.now();
  let timer;
  function tick() {
    // Node timers may wake slightly early. Measure deadlines on the same monotonic clock as
    // the UI samples. Never catch up by emitting a burst after a pause.
    const now = performance.now();
    const remaining = lane.next - now;
    if (remaining > 0) {
      timer = setTimeout(tick, Math.ceil(remaining));
      return;
    }
    if (lane.sent === deltas) {
      lane.finished = now;
      chunk(stream, {}, "stop");
      reply.end("data: [DONE]\n\n");
      return;
    }
    chunk(stream, { content: lane.parts[lane.sent] });
    lane.sent++;
    lane.next = now + period;
    timer = setTimeout(tick, period);
  }
  lane.next = lane.opened;
  reply.once("close", () => clearTimeout(timer));
  tick();
}

function operation(session, frame, kind, slot) {
  const turn = session.provider.turn(true);
  // Response identity is independent of the marker in the user's prompt. No prompt echo
  // or user transcript can be accepted as evidence that an assistant advanced.
  const nonce = randomBytes(8).toString("hex");
  const parts = Array.from(
    { length: deltas },
    (_, i) => (i === 0 ? nonce : "") + " x" + String(i).padStart(3, "0"),
  );
  let answer = "";
  const prefixes = new Map();
  for (const [index, part] of parts.entries()) {
    answer += part;
    prefixes.set(answer, index + 1);
  }
  const lane = {
    answer,
    prefixes,
    kind,
    slot,
    frame,
    turn,
    parts,
    modelId: session.provider.modelId,
    sent: 0,
    progress: [],
  };
  turn.respond = (reply, body) => startStream(lane, reply, body);
  return lane;
}

// The New Chat dialog inherits the active folder. Create each empty conversation through
// the installed service first, then open the five saved rows in the same desktop.
async function chatRecords(session) {
  const { page, provider, repositories } = session;
  const chats = [];
  for (const [slot, label] of folders.entries()) {
    const projectPath = repositories.get(label);
    check(projectPath, "chat-folder");
    const title = "Overlap " + String(slot);
    const chat = await createChatRecord({ page, projectPath, modelId: provider.modelId }, title);
    check(
      chat.title === title &&
        typeof chat.id === "string" &&
        chat.id.length > 0 &&
        chat.projectPath === projectPath &&
        chat.selectedModel === provider.modelId,
      "chat-binding",
    );
    chats.push(chat);
  }
  const rail = page.getByRole("navigation", { name: "Primary workspace navigation" });
  await rail.getByRole("button", { name: "Chat History", exact: true }).click();
  return chats;
}

async function newChat(session, slot, chat) {
  const { page } = session;
  const { title } = chat;
  const history = page.getByRole("region", { name: /^Chat History/u });
  await activateWindow(history);
  const row = history
    .getByRole("article", { name: title, exact: true })
    .and(history.locator(`[data-chat-id=${JSON.stringify(chat.id)}][data-state="active"]`));
  await row
    .getByRole("button")
    .filter({ has: page.getByText(title, { exact: true }) })
    .click();
  const region = page.getByRole("region", { name: "Chat — " + title });
  const frame = region.and(page.locator('[data-window-type="chat"][data-top="true"]'));
  await expect(frame.getByRole("textbox", { name: "Chat message" })).toBeVisible();
  const lane = operation(session, await pin(frame), "chat", slot);
  lane.chat = chat;
  return lane;
}

// Window order and Chat titles can change when a window is raised or a reply arrives.
async function pin(frame) {
  await expect(frame).toHaveCount(1);
  const id = await frame.getAttribute("data-window-id");
  check(id, "window-id");
  return frame.page().locator(`[data-window-id=${JSON.stringify(id)}]`);
}

async function newWorkbench(session, label, slot) {
  const { page, repositories } = session;
  const windows = page.locator('[data-window-type="coding"]');
  const launch =
    slot === 0
      ? page.getByRole("button", { name: "Coding Workbench", exact: true })
      : page
          .locator('[data-window-type="coding"][data-top="true"]')
          .getByRole("button", { name: "Open another Workbench" });
  await launch.click();
  await expect(windows).toHaveCount(slot + 1);
  const frame = await pin(page.locator('[data-window-type="coding"][data-top="true"]'));
  await expect(frame).toHaveAttribute("data-window-id", codingWorkbenchWindowId(slot));
  const panel = frame.locator('section[aria-label="Coding Workbench"][data-state]');
  const repository = repositories.get(label);
  check(repository, "repository");
  await chooseCodingRepository(panel, repository);
  await expect(panel.getByRole("textbox", { name: "Task instructions" })).toBeEditable();
  const lane = operation(session, frame, "workbench", slot);
  lane.repository = repository;
  return lane;
}

async function windows(session) {
  const lanes = [];
  const chats = await chatRecords(session);
  for (const slot of slots) lanes.push(await newChat(session, slot, chats[slot]));
  for (const [slot, label] of workspaces.entries()) {
    lanes.push(await newWorkbench(session, label, slot));
  }
  for (const lane of lanes) lane.windowId = await lane.frame.getAttribute("data-window-id");
  check(
    lanes.every((lane) => lane.windowId),
    "window-replaced",
  );
  check(new Set(lanes.map((lane) => lane.windowId)).size === 10, "ten-windows");
  check(new Set(lanes.map((lane) => lane.answer)).size === 10, "independent-answers");
  return lanes;
}

async function dispatch(page, lane) {
  await activateWindow(lane.frame);
  if (lane.kind === "workbench") {
    const panel = lane.frame.locator('section[aria-label="Coding Workbench"][data-state]');
    const scope = { baseURL: new URL(page.url()).origin, slot: lane.slot };
    const [posted, runId] = await Promise.all([
      page.waitForRequest((request) => matchesRepositoryStart(request, scope)),
      startFixtureRun(panel, lane.turn),
    ]);
    const intent = posted.postDataJSON();
    check(
      intent.taskIntent === lane.turn.task &&
        intent.expectedWorkspace?.root === lane.repository &&
        (intent.modelId === undefined || intent.modelId === lane.modelId),
      "workbench-binding",
    );
    lane.runId = runId;
    lane.selection = intent.modelId;
    return;
  }
  await lane.frame.getByRole("textbox", { name: "Chat message" }).fill(lane.turn.task);
  const [posted] = await Promise.all([
    page.waitForRequest(
      (request) =>
        new URL(request.url()).pathname === "/api/desktop/chat/stream" &&
        request.method() === "POST",
    ),
    lane.frame.getByRole("button", { name: "Send message", exact: true }).click(),
  ]);
  const body = posted.postDataJSON();
  check(
    body.chatId === lane.chat.id &&
      body.content === lane.turn.task &&
      body.projectPath === lane.chat.projectPath &&
      (body.modelId ?? lane.chat.selectedModel) === lane.modelId,
    "chat-turn",
  );
}

// Sample the rendered text for all ten immutable frame identities in ONE browser evaluation.
// A background frame may be covered by another window. Hidden elements and clocks never count.
function sampleWindows(ids) {
  const windows = [...globalThis.document.querySelectorAll("[data-window-id][data-window-type]")];
  return ids.map(({ windowId, kind }) => {
    const matches = windows.filter((frame) => frame.dataset.windowId === windowId);
    const type = kind === "workbench" ? "coding" : "chat";
    if (matches.length !== 1 || matches[0].dataset.windowType !== type) return null;
    const selector =
      kind === "chat"
        ? '[data-role="assistant"] .chat-msg-content .sm-root'
        : 'article[data-message-role="assistant"] > div:first-of-type .sm-root';
    const replies = [...matches[0].querySelectorAll(selector)];
    if (replies.length === 0) return "";
    if (replies.length !== 1 || !replies[0].checkVisibility({ visibilityProperty: true })) {
      return null;
    }
    return replies[0].innerText.trim();
  });
}

async function observe(page, lanes, origin) {
  const ids = lanes.map(({ windowId, kind }) => ({ windowId, kind }));
  await expect.poll(() => lanes.some((lane) => lane.reply !== undefined)).toBe(true);
  for await (const start of frames(period, origin)) {
    const visible = await page.evaluate(sampleWindows, ids);
    const at = Math.floor(performance.now() - start);
    for (const [index, lane] of lanes.entries()) {
      if (lane.turn.attempts === 0) {
        check(visible[index] === "" && !lanes.some((peer) => peer.finished), "late-admission");
        continue;
      }
      check(lane.turn.attempts === 1 && lane.reply, "provider-admission");
      if (lane.finished === undefined) check(!lane.reply.destroyed, "stream-disconnected");
      recordDelta(lane, visible[index], at);
    }
    if (lanes.every((lane) => lane.finished !== undefined)) break;
  }
}

async function savedMessages(page, lane) {
  if (lane.kind === "chat") {
    const { id, projectPath } = lane.chat;
    const query = new URLSearchParams({ chatId: id, projectPath });
    const saved = await page.request.get("/api/chats/messages?" + query.toString());
    check(saved.ok(), "chat-history");
    return (await saved.json()).messages;
  }
  const snapshot = await fixtureRunSnapshot(page, lane.runId);
  if (snapshot.state !== "succeeded" || !snapshot.conversationId) return [];
  // An unpinned Start uses the active coding profile. The inference request still has to
  // reach this operation's loopback model exactly once with its own model id.
  check(snapshot.modelId === lane.selection, "run-model");
  const path = "/api/coding-workbench/history/" + encodeURIComponent(snapshot.conversationId);
  const saved = await page.request.get(path);
  if (saved.status() === 404) return [];
  check(saved.ok(), "workbench-history");
  const { task, messages, truncated } = await saved.json();
  if (task.latestRunId !== lane.runId) return [];
  check(
    truncated === false &&
      task.id === snapshot.conversationId &&
      task.projectPath === lane.repository &&
      task.modelId === (lane.selection ?? "coding"),
    "workbench-history-identity",
  );
  return messages;
}

function transcriptMatches(lane, messages) {
  const users = messages.filter((row) => row.role === "user");
  const answers = messages.filter((row) => row.role === "assistant");
  if (users.length !== 1 || answers.length !== 1) return false;
  const [user] = users;
  const [assistant] = answers;
  if (lane.kind === "chat" && !completedTurn(lane.chat.id, user, assistant)) return false;
  return user.content === lane.turn.task && assistant.content === lane.answer;
}

function completedTurn(id, user, assistant) {
  return (
    user.turnState === "completed" &&
    typeof user.canonicalTurnRef === "string" &&
    /^[a-f0-9]{64}$/u.test(user.canonicalTurnRef) &&
    assistant.canonicalTurnRef === user.canonicalTurnRef &&
    user.chatId === id &&
    assistant.chatId === id &&
    assistant.turnState === undefined &&
    assistant.toolTranscript?.turnEnd === undefined
  );
}

async function settled(page, lane, origin) {
  if (lane.kind === "workbench") {
    const panel = lane.frame.locator('section[aria-label="Coding Workbench"][data-state]');
    await expect(panel).toHaveAttribute("data-state", "succeeded");
  } else {
    const send = lane.frame.getByRole("button", { name: "Send message", exact: true });
    await expect(send).toBeVisible();
  }
  await expect
    .poll(async () => transcriptMatches(lane, await savedMessages(page, lane)))
    .toBe(true);
  const [rendered] = await page.evaluate(sampleWindows, [
    { windowId: lane.windowId, kind: lane.kind },
  ]);
  check(rendered === lane.answer && lane.turn.attempts === 1, "rendered-answer");
  check(lane.sent === deltas && lane.finished - lane.opened >= period * deltas, "fixture-cadence");
  return {
    kind: lane.kind,
    slot: lane.slot,
    operation: digest(lane.turn.marker),
    session: digest(lane.runId ?? lane.chat.id),
    response: digest(lane.answer),
    model: digest(lane.modelId),
    progress: lane.progress.filter(([time]) => time < Math.floor(lane.finished - origin)),
    openMs: Math.floor(lane.opened - origin),
    endMs: Math.floor(lane.finished - origin),
    deltas: lane.sent,
    answer: true,
    terminal: true,
    history: true,
    provider: true,
  };
}

async function round(session) {
  const { page } = session;
  const lanes = await windows(session);
  const origin = performance.now();
  // Each response starts on admission. Dispatch never waits for a completed reply.
  for (const lane of lanes) await dispatch(page, lane);
  await observe(page, lanes, origin);
  const rows = await Promise.all(lanes.map((lane) => settled(page, lane, origin)));
  return verifyProgress(rows);
}

async function capture(artifact, theme) {
  return scratch(async (root) => {
    const session = await openInstalledWorkbenchSession({ root, artifact, theme }, [
      ...folders,
      ...workspaces,
    ]);
    return withCaseCleanup(round(session), session.close);
  });
}

async function main(record) {
  check(process.platform === "darwin" && process.arch === "arm64", "mac-arm64-required");
  const binding = installed(resolve(record));
  check(binding.subject.from === "npm", "installed-npm-required");
  const light = await capture(binding.artifact, "light");
  const dark = await capture(binding.artifact, "dark");
  requireUnchangedInstallations(binding);
  return {
    finding: "FU-1221-27.1",
    verdict: "PASS",
    platform: "darwin-arm64",
    build: binding.subject.sha256,
    version: binding.subject.version,
    installed: true,
    rounds: { light, dark },
  };
}

try {
  check(process.argv.length === 3, "one-artifact-record-required");
  process.stdout.write(JSON.stringify(await main(process.argv[2])) + "\n");
} catch (error) {
  // Driver failures can include locators, product text and temporary paths. Emit only a closed code.
  process.stdout.write(JSON.stringify({ verdict: "FAIL", reason: failureCode(error) }) + "\n");
  process.exitCode = 1;
}
