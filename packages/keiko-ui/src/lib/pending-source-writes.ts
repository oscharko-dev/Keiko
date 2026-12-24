// The source changes of each chat that are still unanswered, so that a send can carry the state the
// person just chose instead of the one before it. A leaf module: the API client and the source
// mutations both register here.
import type { Chat } from "./types";

/** A source mutation's answer: the committed chat where the server returned one. */
type SourceWriteReply = { readonly chat?: Chat | undefined } | { readonly status: "blocked" };

// A change that is never answered must not keep a question from being sent; the server judges it.
export const SOURCE_WRITE_WAIT_MS = 30_000;

// Each entry settles once it and every earlier one of its chat did, with the latest-started reply.
const pendingSourceWrites = new Map<string, Promise<Chat | undefined>>();

export function trackSourceWrite(chatId: string, write: Promise<SourceWriteReply>): void {
  const earlier = pendingSourceWrites.get(chatId) ?? Promise.resolve(undefined);
  const settled: Promise<Chat | undefined> = earlier.then(async (before) => {
    const reply = await write.then(
      (response) => ("chat" in response ? response.chat : undefined),
      () => undefined,
    );
    return reply ?? before;
  });
  pendingSourceWrites.set(chatId, settled);
  void settled.then(() => {
    if (pendingSourceWrites.get(chatId) === settled) pendingSourceWrites.delete(chatId);
  });
}

export function hasPendingSourceWrite(chatId: string): boolean {
  return pendingSourceWrites.has(chatId);
}

/** The chat a send should carry: the reply of its own change still on the way, if it arrives. */
export async function confirmedSourceChat(chat: Chat): Promise<Chat> {
  const pending = pendingSourceWrites.get(chat.id);
  if (pending === undefined) return chat;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, SOURCE_WRITE_WAIT_MS, undefined);
  });
  const confirmed = await Promise.race([pending, gaveUp]);
  clearTimeout(timer);
  return confirmed ?? chat;
}
