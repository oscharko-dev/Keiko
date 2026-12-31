import { URL } from "node:url";
import { expect } from "@playwright/test";
import { activeSession, completedReply, openChat, waitForRenderedReply } from "./session.mjs";
import { check, mustReject, withCaseCleanup } from "../desktop/proof.mjs";
import {
  boundaryInputWitness,
  boundaryReplyFailureClass,
  draftBoundary,
  intact,
} from "./draft-boundaries.mjs";
import { onChatTurnAnswer } from "./turn-answer.mjs";

export function observeBoundaryRequests(chat) {
  const { page } = chat;
  const routes = new Map([
    [new URL("/api/desktop/chat/stream", page.url()).href, "stream"],
    [new URL("/api/desktop/chat", page.url()).href, "buffered"],
  ]);
  const requests = new Map();
  const onRequest = (request) => {
    const route = routes.get(request.url());
    if (request.method() !== "POST" || !route) return;
    try {
      const body = request.postDataJSON();
      requests.set(request, {
        route,
        content: body?.content,
        sameChat: body?.chatId === chat.chat.id,
      });
    } catch (error) {
      requests.set(request, { route, sameChat: false, malformed: error instanceof SyntaxError });
    }
  };
  const answered = (answer) => {
    const observed = requests.get(answer.request());
    if (observed) {
      observed.status = answer.status();
      observed.eventStream = /^text\/event-stream(?:;|$)/u.test(
        answer.headers()["content-type"] ?? "",
      );
    }
  };
  page.on("request", onRequest);
  const stopAnswers = onChatTurnAnswer(page, {
    answered,
    refused: (request) => requests.delete(request),
    failed: (request, error) => {
      const observed = requests.get(request);
      if (observed) observed.failure = error.message;
    },
  });
  return {
    requests,
    stop() {
      page.off("request", onRequest);
      stopAnswers();
    },
  };
}

function acceptedReceipt(row, requests) {
  return {
    encoding: row.encoding,
    expectedBytes: row.bytes,
    requests: [...requests.values()].map(
      ({ route, content, sameChat, status, eventStream, malformed, failure }) => ({
        route,
        sameChat,
        ...boundaryInputWitness(row.input, content),
        status: status ?? null,
        eventStream: eventStream ?? null,
        malformed: malformed === true,
        failure: failure ?? null,
      }),
    ),
  };
}

async function readBoundaryHistory(chat, stage) {
  try {
    return await chat.messages();
  } catch (cause) {
    const observation = boundaryReplyFailureClass(cause);
    check(false, stage, { cause: new Error(observation) });
  }
}

async function assertAccepted(chat, row, requests) {
  await chat.send.click();
  const assistant = chat.region.locator('[data-role="assistant"] .chat-msg-content');
  try {
    await completedReply(chat, 1, "RECEIVED");
  } catch (cause) {
    const observation = boundaryReplyFailureClass(cause);
    check(false, "message-size-accepted-reply", {
      cause: new Error(JSON.stringify({ ...acceptedReceipt(row, requests), observation })),
    });
  }
  const [submitted] = requests.values();
  check(
    requests.size === 1 &&
      submitted.sameChat &&
      submitted.route === "stream" &&
      submitted.status === 200 &&
      submitted.eventStream === true,
    "send-cardinality",
  );
  intact(row.input, submitted.content);
  await chat.page.reload();
  await waitForRenderedReply(assistant, "RECEIVED", 30000);
  const messages = await readBoundaryHistory(chat, "message-size-accepted-history");
  const prompts = messages.filter((item) => item.role === "user");
  check(prompts.length === 1, "history-cardinality");
  intact(row.input, prompts[0].content);
}

async function assertRefused(chat, row, requests) {
  if (row.encoding === "ascii") {
    await expect(
      chat.region.getByText("The message is too long. Shorten it before adding more content."),
    ).toBeVisible();
    await expect(chat.send).toBeDisabled();
  } else {
    await chat.send.click();
    await expect(
      chat.region.getByText(
        "The message is outside the supported size limit. Shorten it and try again.",
      ),
    ).toBeVisible();
    intact(row.input, await chat.composer.innerText());
  }
  await expect(chat.composer).toBeEditable();
  const messages = await readBoundaryHistory(chat, "message-size-refused-history");
  check(requests.size === 0 && messages.length === 0, "oversize-accepted");
}

async function exerciseDraft(chat, row, requests) {
  await chat.composer.focus();
  await chat.page.keyboard.insertText(row.input);
  if (!row.accepted) return assertRefused(chat, row, requests);
  intact(row.input, await chat.composer.innerText());
  // Delete one character in the real editor, then restore it before the live send.
  await chat.page.keyboard.press("Backspace");
  await mustReject("draft-changed", async () => intact(row.input, await chat.composer.innerText()));
  await chat.page.keyboard.insertText(row.input.slice(-1));
  intact(row.input, await chat.composer.innerText());
  await assertAccepted(chat, row, requests);
}

async function exercise(session, row) {
  const chat = await openChat(session, row.encoding + " " + String(row.bytes));
  const observation = observeBoundaryRequests(chat);
  await withCaseCleanup(exerciseDraft(chat, row, observation.requests), async () => {
    observation.stop();
    await chat.page.close();
  });
}

export async function messageSize(options) {
  const session = await activeSession(options);
  return withCaseCleanup(exerciseAllBoundaries(session), () => session.stop());
}

async function exerciseAllBoundaries(session) {
  for (const encoding of ["ascii", "utf8"]) {
    for (const offset of [1, -1, 0]) await exercise(session, draftBoundary(encoding, offset));
  }
  return { status: "passed", negativeControl: "passed", modelSha256: session.modelSha256 };
}
