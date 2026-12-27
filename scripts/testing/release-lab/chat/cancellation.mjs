import { join } from "node:path";
import { expect } from "@playwright/test";
import { arrangeChat, send } from "../desktop/chat.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { mockBarrier } from "../models/mock-barrier.mjs";
import { assertCancellation, assertCancelledHistory } from "./cancel-evidence.mjs";
import { logRows } from "./draft-evidence.mjs";

const first = "Summarize the first inventory.";
const next = "Start the next inventory.";
const reply = "KEIKO_E2E_STREAM_OK deterministic provider pong 4242.";
const partial = "Unfinished inventory.";
const stale = "RETIRED ANSWER";

// A held loopback provider allows a real Stop before headers or after the first visible delta.
// There is no timer, and only the single armed generation is intercepted.
function frame(content) {
  const token = {
    id: "lab-interrupt",
    object: "chat.completion.chunk",
    created: 0,
    model: "e2e-chat-model",
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
  };
  return "data: " + JSON.stringify(token) + "\n\n";
}

function slowResponse(visible) {
  const signal = { armed: false, interrupted: false };
  const intercept = (request, response) => {
    if (!signal.armed) return false;
    signal.armed = false;
    request.resume();
    response.once("close", () => {
      signal.interrupted = !response.writableEnded;
    });
    if (visible) {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      // A punctuated paragraph can be safely published before the stream closes.
      response.write(frame(partial + "\n\n"));
      response.write(frame("The count is still pending.\n"));
    }
    signal.arrived = true;
    return true;
  };
  return { signal, intercept };
}

async function history(page, chat) {
  const { chatId, projectPath } = chat;
  const response = await page.request.get("/api/chats/messages", {
    params: { chatId, projectPath },
  });
  check(response.ok(), "cancel-history");
  return (await response.json()).messages;
}

async function persisted(page, chat) {
  const messages = await history(page, chat);
  assertCancelledHistory(messages, first, next, reply);
  const damaged = structuredClone(messages);
  damaged.at(-1).content += stale;
  await mustReject("cancel-late-content", () =>
    assertCancelledHistory(damaged, first, next, reply),
  );
}

async function exercise(page, chat, signal, visible) {
  const { frame: region } = chat;
  const assistant = region.locator('[data-role="assistant"] .chat-msg-content');
  signal.armed = true;
  await send(region, first);
  await expect.poll(() => signal.arrived).toBe(true);
  if (visible) await expect(region).toContainText(partial);
  else await expect(assistant).toHaveCount(0);
  await region.getByRole("button", { name: "Cancel response", exact: true }).click();
  await send(region, next);
  await expect.poll(() => signal.interrupted).toBe(true);
  await Promise.all([
    expect(assistant).toHaveText(reply),
    expect.poll(async () => (await history(page, chat)).length >= 3).toBe(true),
  ]);
  await page.reload();
  await expect(assistant).toHaveText(reply);
  await persisted(page, chat);
}

async function observeCancellation(page, { root, theme }, { provider, signal, label, visible }) {
  const chat = await arrangeChat(page, root, label, theme);
  const ready = provider.state.count;
  await exercise(page, chat, signal, visible);
  check(provider.state.count === ready + 2, "cancel-provider-count");
}

async function runCheckpoint(options, trial) {
  const { artifact, theme } = options;
  const { provider, stateDir } = trial;
  const desktop = await startInstalledDesktop({
    artifact,
    stateDir,
    theme,
    configPath: provider.configPath,
  });
  return withCaseCleanup(observeCancellation(desktop.page, options, trial), () => desktop.stop());
}

async function checkpoint(options, visible) {
  const { root } = options;
  const label = visible ? "delta" : "headers";
  const { signal, intercept } = slowResponse(visible);
  const provider = await mockBarrier(join(root, label), intercept);
  const stateDir = join(root, "state-" + label);
  await withCaseCleanup(
    runCheckpoint(options, { provider, signal, stateDir, label, visible }),
    () => provider.stop(),
  );
  const rows = logRows(stateDir);
  assertCancellation(rows);
  await mustReject("cancel-terminal", () =>
    assertCancellation(rows.filter((row) => row.op !== "gateway.stream.completed")),
  );
}

export async function cancelResponse(options) {
  await checkpoint(options, false);
  await checkpoint(options, true);
  return { status: "passed", negativeControl: "passed" };
}
