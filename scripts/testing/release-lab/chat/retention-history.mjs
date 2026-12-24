import { URLSearchParams } from "node:url";
import { check } from "../desktop/proof.mjs";

const headers = { "X-Keiko-CSRF": "1" };
const sample = "This inventory rehearsal uses a synthetic audit record. ";

export async function storeHistoryMessage(page, chatId, projectPath, message) {
  const { role, content, timestamp } = message;
  const response = await page.request.post("/api/chats/messages", {
    headers,
    data: { chatId, projectPath, role, content, timestamp },
  });
  check(response.status() === 201, "compaction-history-create");
  const { message: saved } = await response.json();
  check(
    saved.chatId === chatId &&
      saved.role === role &&
      saved.content === content &&
      saved.timestamp === timestamp,
    "compaction-history-stored",
  );
}

export async function contextHistoryStatus(page, { chatId, projectPath, modelId }) {
  const params = new URLSearchParams({ chatId, projectPath, modelId });
  const response = await page.request.get("/api/chats/context?" + String(params));
  check(response.ok(), "compaction-status-read");
  return response.json();
}

async function addHistory(page, chatIds, projectPath, index, timestamp) {
  const messages = [
    { role: "user", content: "Review rehearsal " + String(index) + ". " + sample.repeat(320) },
    { role: "assistant", content: "Rehearsal complete. " + sample.repeat(320) },
  ];
  for (const [offset, message] of messages.entries()) {
    const row = {
      ...message,
      timestamp: timestamp + index * 2 + offset,
    };
    for (const id of chatIds) await storeHistoryMessage(page, id, projectPath, row);
  }
}

// Use the installed store's public message route for the long historical fixture. The document
// and its initial reply entered through the real composer before any setup rows were written.
export async function fillHistory(chat, { projectPath, modelId }, controlId) {
  const { page } = chat;
  const chatIds = [chat.chat.id, controlId];
  const timestamp = Date.now();
  for (let index = 0; index <= 40; index++) {
    const statuses = await Promise.all(
      chatIds.map((chatId) => contextHistoryStatus(page, { chatId, projectPath, modelId })),
    );
    if (statuses.every(({ canCompact }) => canCompact === true)) return index;
    if (index < 40) await addHistory(page, chatIds, projectPath, index, timestamp);
  }
  check(false, "compaction-history-under-bound");
}
