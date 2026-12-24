// TEST-ONLY. A page whose Chat stream the server does not offer: every turn goes directly, so a
// test whose subject is the turn's own request and response sees exactly that request.
import { CHAT_TURN_PAGE_PATH } from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { vi } from "vitest";

type FetchDouble = (...args: Parameters<typeof fetch>) => unknown;

/** Stubs `fetch` with `answer`, except for the page's Chat stream, which is refused. */
export function stubFetchWithoutChatPage(answer: unknown): void {
  const respond = answer as FetchDouble;
  vi.stubGlobal("fetch", (...args: Parameters<typeof fetch>) =>
    args[0] === CHAT_TURN_PAGE_PATH
      ? Promise.resolve(new Response(null, { status: 404 }))
      : respond(...args),
  );
}
