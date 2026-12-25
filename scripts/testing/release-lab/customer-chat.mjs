// One ordinary Chat turn through the installed product, as the desktop Chat sends it.
import { CUSTOMER_SHAPE_MODEL } from "../../lib/customer-shape-litellm-twin.mjs";

/** "answered" when the answer is stored in the Chat, otherwise the HTTP status that stopped it. */
export async function chatTurn(session) {
  const created = await session.request("POST", "/api/desktop/chats", {
    modelId: CUSTOMER_SHAPE_MODEL,
  });
  const { chat, project } = created.json ?? {};
  if (chat === undefined) return `no-chat-${created.status}`;
  const sent = await session.request("POST", "/api/desktop/chat", {
    chatId: chat.id,
    projectPath: project.path,
    modelId: CUSTOMER_SHAPE_MODEL,
    content: "Say in one sentence that you are there.",
  });
  const query = new globalThis.URLSearchParams({ chatId: chat.id, projectPath: project.path });
  const stored = await session.request("GET", `/api/chats/messages?${query}`);
  const answered = stored.json?.messages?.some(
    ({ role, content }) => role === "assistant" && content.trim() !== "",
  );
  return sent.status === 200 && answered ? "answered" : `unanswered-${sent.status}`;
}
