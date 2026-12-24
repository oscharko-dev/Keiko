import { afterEach, describe, expect, it, vi } from "vitest";
import {
  confirmedSourceChat,
  hasPendingSourceWrite,
  SOURCE_WRITE_WAIT_MS,
  trackSourceWrite,
} from "./pending-source-writes";
import type { Chat } from "./types";

interface Reply {
  readonly chat: Chat;
}

function deferred(): {
  readonly write: Promise<Reply>;
  readonly reply: (updatedAt: number) => void;
  readonly fail: () => void;
} {
  let resolve: (reply: Reply) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const write = new Promise<Reply>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return {
    write,
    reply: (updatedAt): void => resolve({ chat: { id: "c", updatedAt } as Chat }),
    fail: (): void => reject(new Error("offline")),
  };
}

const chat = { id: "c", updatedAt: 0 } as Chat;
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
});

describe("the source state a send carries", () => {
  it("is the latest change's reply, also when the replies arrive the other way round", async () => {
    const first = deferred();
    const second = deferred();
    trackSourceWrite("c", first.write);
    trackSourceWrite("c", second.write);
    second.reply(2);
    await settle();
    expect(hasPendingSourceWrite("c")).toBe(true);
    const confirmed = confirmedSourceChat(chat);
    first.reply(1);
    expect((await confirmed).updatedAt).toBe(2);
    await settle();
    expect(hasPendingSourceWrite("c")).toBe(false);
  });

  it("keeps the earlier change's reply when the later one failed", async () => {
    const first = deferred();
    const second = deferred();
    trackSourceWrite("c", first.write);
    trackSourceWrite("c", second.write);
    const confirmed = confirmedSourceChat(chat);
    first.reply(1);
    second.fail();
    expect((await confirmed).updatedAt).toBe(1);
  });

  it("stays the chat as it was when the change failed", async () => {
    const only = deferred();
    trackSourceWrite("c", only.write);
    const confirmed = confirmedSourceChat(chat);
    only.fail();
    expect(await confirmed).toBe(chat);
  });

  it("does not wait for ever for a change that is never answered", async () => {
    vi.useFakeTimers();
    const lost = deferred();
    trackSourceWrite("lost", lost.write);
    const confirmed = confirmedSourceChat({ ...chat, id: "lost" });
    await vi.advanceTimersByTimeAsync(SOURCE_WRITE_WAIT_MS);
    expect((await confirmed).id).toBe("lost");
  });

  it("gives an unanswered change up once, so it does not hold back the next send", async () => {
    vi.useFakeTimers();
    const chat = { id: "given-up", updatedAt: 1 } as Chat;
    trackSourceWrite(chat.id, deferred().write);
    const gaveUp = vi.fn();
    const confirmed = confirmedSourceChat(chat, gaveUp);
    await vi.advanceTimersByTimeAsync(SOURCE_WRITE_WAIT_MS);

    await expect(confirmed).resolves.toBe(chat);
    expect(gaveUp).toHaveBeenCalledOnce();
    expect(hasPendingSourceWrite(chat.id)).toBe(false);
  });
});
