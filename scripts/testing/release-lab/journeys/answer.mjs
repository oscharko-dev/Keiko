import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { activeSession, completedReply, openChat, waitForRenderedReply } from "../chat/session.mjs";
import { logRows } from "../chat/draft-evidence.mjs";
import { startInstalledDesktop } from "../desktop/installed-desktop.mjs";
import { arrangeChat, send } from "../desktop/chat.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import { assertAnswer, liveOnly, streamEvents } from "./observations.mjs";
import { observePage, assertBrokenDialogIsCaught, assertPageErrorIsCaught } from "./surface.mjs";

async function renderedReplyText(reply) {
  const contents = await reply.allInnerTexts();
  check(contents.length === 1, "chat-rendered-reply-count");
  return contents[0].trim();
}

async function replyWitness(chat, reply, submit) {
  const answer = chat.region.locator('[data-role="assistant"] .chat-msg-content');
  await submit();
  const messages = await completedReply(chat, 1, reply);
  const rendered = await renderedReplyText(answer);
  const saved = messages.filter((item) => item.role === "assistant");
  await chat.page.reload();
  await waitForRenderedReply(answer, reply, 30000);
  const reloaded = await renderedReplyText(answer);
  const persisted = saved[0].content.trim();
  assertAnswer({ reply, persisted, rendered, reloaded });
}

async function runLiveJourney(session, options, health) {
  if (health) session.context.on("page", options.track);
  const chat = await openChat(session, "Response proof");
  if (health) await options.scan();
  const reply = randomBytes(6).toString("hex").toUpperCase();
  await sendAndRestore(chat, reply);
  if (health) {
    await options.scan();
    await assertBrokenDialogIsCaught(chat.page, options.scan);
    await assertPageErrorIsCaught(chat.page, options.scan);
  }
}

async function live(options, health) {
  const session = await activeSession(options);
  await withCaseCleanup(runLiveJourney(session, options, health), session.stop);
  const lines = logRows(join(options.root, "state"));
  const { events } = streamEvents(lines);
  await mustReject("stream-lifecycle", () =>
    streamEvents(lines.filter((item) => item.op !== "chat.response.streamed")),
  );
  return { model: "local-profile", modelSha256: session.modelSha256, events, replyVerified: true };
}

async function runSubstitutedJourney(page, root, theme) {
  const { frame, chatId, projectPath } = await arrangeChat(page, root, "Scripted", theme);
  const messages = async () => {
    const response = await page.request.get("/api/chats/messages", {
      params: { chatId, projectPath },
    });
    check(response.ok(), "scripted-history-missing");
    return (await response.json()).messages;
  };
  await replyWitness(
    { page, region: frame, messages },
    "KEIKO_E2E_STREAM_OK deterministic provider pong 4242.",
    () => send(frame, "Reply once"),
  );
}

async function substituted({ root, artifact, theme }) {
  const stateDir = join(root, "substituted");
  const desktop = await startInstalledDesktop({ stateDir, artifact, theme });
  await withCaseCleanup(runSubstitutedJourney(desktop.page, root, theme), desktop.stop);
  return { model: "mock-loopback", ...streamEvents(logRows(stateDir)), replyVerified: true };
}

export async function comparePaths(options) {
  const scripted = await substituted(options);
  await mustReject("unverified-model-path", () => liveOnly(scripted));
  const result = await live(options, false);
  liveOnly(result);
  return { status: "passed", negativeControl: "passed", modelSha256: result.modelSha256 };
}

export async function healthCheck(options) {
  let scan;
  const result = await live(
    {
      ...options,
      track: (page) => {
        scan = observePage(page);
      },
      scan: () => scan(),
    },
    true,
  );
  liveOnly(result);
  return { status: "passed", negativeControl: "passed", modelSha256: result.modelSha256 };
}

// Disable only the first click at the button. The title, input, server and model stay identical.
export async function suppressSend(chat, requests, prompt) {
  await expect(chat.send).toBeEnabled();
  await chat.send.evaluate((button) => {
    button.addEventListener(
      "click",
      (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        button.dataset.labCancelled = "once";
      },
      { capture: true, once: true },
    );
  });
  await chat.send.click();
  await expect(chat.send).toHaveAttribute("data-lab-cancelled", "once");
  await expect
    .poll(async () => {
      const contents = await chat.composer.allTextContents();
      return contents.length === 1 && contents[0] === prompt;
    })
    .toBe(true);
  const messages = await chat.messages();
  check(requests.length === 0 && messages.length === 0, "send-control-invalid");
  await mustReject("missing-send", () => assertSent(requests, messages, prompt));
}

export function assertSent(requests, messages, prompt) {
  const turns = messages.filter((row) => row.role === "user");
  check(requests.length === 1 && requests[0] === prompt, "missing-send");
  check(turns.length === 1 && turns[0].content === prompt, "missing-saved-prompt");
}

export async function sendAndRestore(chat, reply) {
  const prompt = "Return only the following code, without punctuation or formatting. " + reply;
  const requests = [];
  chat.page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith("/api/desktop/chat/stream")) {
      requests.push(request.postDataJSON()?.content);
    }
  });
  await chat.composer.fill(prompt);
  await suppressSend(chat, requests, prompt);
  await replyWitness(chat, reply, () => chat.send.click());
  const messages = await chat.messages();
  assertSent(requests, messages, prompt);
  const replies = messages.filter((row) => row.role === "assistant");
  check(replies.length === 1 && replies[0].content.trim() === reply, "stale-answer");
  await mustReject("missing-saved-prompt", () => assertSent(requests, replies, prompt));
}
