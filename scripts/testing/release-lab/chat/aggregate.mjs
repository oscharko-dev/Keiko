import { expect } from "@playwright/test";
import { activeSession, completedReply, openChat } from "./session.mjs";
import { stagePicker } from "./attachments.mjs";
import {
  byteScenario,
  countScenario,
  exactBudget,
  marker,
  utf8EdgeScenario,
} from "./document-budget.mjs";
import { mustReject, withCaseCleanup } from "../desktop/proof.mjs";

export async function inspectBudget(chat, scenario) {
  await stagePicker(chat, scenario.files);
  const last = scenario.files.at(-1);
  await expect(chat.region.getByText(last.name, { exact: true }).first()).toBeVisible();
  await chat.composer.fill("Return only the word RECEIVED to confirm delivery.");
  const [request] = await Promise.all([
    chat.page.waitForRequest(
      (item) => item.method() === "POST" && item.url().endsWith("/api/desktop/chat/stream"),
    ),
    chat.send.click(),
  ]);
  const { documentContext } = request.postDataJSON();
  exactBudget(documentContext, scenario);
  if (scenario.files.length > scenario.expected.length) {
    const message =
      '"' +
      last.name +
      "\" won't be sent — only the first " +
      String(scenario.expected.length) +
      " documents are included.";
    await expect(chat.region.getByText(message, { exact: false })).toBeVisible();
  }
  await completedReply(chat, 1, "RECEIVED");
  return documentContext;
}

export async function rejectDamagedBudget(documents, scenario) {
  await mustReject("document-order", () => exactBudget(documents.toReversed(), scenario));
  await mustReject("document-count", () => exactBudget(documents.slice(1), scenario));
  if (scenario.truncated) {
    const altered = structuredClone(documents);
    altered.at(-1).truncationMarker = marker + marker;
    await mustReject("document-marker", () => exactBudget(altered, scenario));
  }
}

export async function aggregate(options) {
  const session = await activeSession(options);
  return withCaseCleanup(checkBudgets(session), () => session.stop());
}

async function checkBudgets(session) {
  for (const offset of [-1, 0, 1]) {
    await verifyBudget(session, countScenario(offset), "Count " + String(offset));
    await verifyBudget(session, byteScenario(offset), "Bytes " + String(offset));
  }
  await verifyBudget(session, utf8EdgeScenario(), "UTF-8 boundary");
  return { status: "passed", negativeControl: "passed", modelSha256: session.modelSha256 };
}

async function verifyBudget(session, scenario, title) {
  const chat = await openChat(session, title);
  return withCaseCleanup(checkBudget(chat, scenario), () => chat.page.close());
}

async function checkBudget(chat, scenario) {
  const documents = await inspectBudget(chat, scenario);
  await rejectDamagedBudget(documents, scenario);
}
