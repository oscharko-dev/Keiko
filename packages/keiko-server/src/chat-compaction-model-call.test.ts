import { describe, expect, it, vi } from "vitest";
import type { NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  callChatCompactionModel,
  cancelScheduledChatSummary,
  claimChatSummarySlot,
  beginChatCompactionWork,
  chatCompactionWorkStopped,
  stopChatCompactionWork,
} from "./chat-compaction-model-call.js";

const request = {
  modelId: "fixture",
  messages: [{ role: "user" as const, content: "Synthetic data" }],
};

describe("bounded compaction model calls", () => {
  it("cancels and drains only its own graph and refuses subsequent queued work", async () => {
    const first = {},
      second = {};
    const work = beginChatCompactionWork(first);
    const peer = beginChatCompactionWork(second);
    if (work === undefined || peer === undefined) throw new Error("Missing initial work scope");
    let drained = false;
    const stopped = stopChatCompactionWork(first).then(() => {
      drained = true;
    });
    expect(work.signal.aborted).toBe(true);
    expect(peer.signal.aborted).toBe(false);
    expect(chatCompactionWorkStopped(first)).toBe(true);
    expect(chatCompactionWorkStopped(second)).toBe(false);
    expect(beginChatCompactionWork(first)).toBeUndefined();
    await Promise.resolve();
    expect(drained).toBe(false);
    work.finish();
    work.finish();
    await stopped;
    expect(drained).toBe(true);
    peer.finish();
    await stopChatCompactionWork(second);
    await stopChatCompactionWork(first);
  });

  it("times out even when a provider ignores its abort signal", async () => {
    const call: ModelPort["call"] = () => new Promise<NormalizedResponse>(() => undefined);
    await expect(
      callChatCompactionModel(call, request, new AbortController().signal, 10),
    ).rejects.toMatchObject({ code: "GATEWAY_CALLER_DEADLINE" });
  });

  it("propagates caller cancellation to a stalled provider", async () => {
    const controller = new AbortController();
    let observed: AbortSignal | undefined;
    const call: ModelPort["call"] = (_request, signal) => {
      observed = signal;
      return new Promise<NormalizedResponse>(() => undefined);
    };
    const result = callChatCompactionModel(call, request, controller.signal, 30_000);
    controller.abort();
    await expect(result).rejects.toMatchObject({ code: "GATEWAY_CANCELLED" });
    expect(observed?.aborted).toBe(true);
  });

  it("does not call the provider for a previously aborted request", async () => {
    const controller = new AbortController();
    controller.abort();
    const call = vi.fn<ModelPort["call"]>();
    await expect(
      callChatCompactionModel(call, request, controller.signal, 30_000),
    ).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });
});

describe("scheduled chat summaries", () => {
  const chats = ["a", "b", "c", "d"];
  const slot = (chat: string): Exclude<ReturnType<typeof claimChatSummarySlot>, string> => {
    const claimed = claimChatSummarySlot(chat);
    if (typeof claimed === "string") throw new Error(`no slot: ${claimed}`);
    return claimed;
  };
  const cancelAll = (): void => {
    for (const chat of [...chats, "e"]) cancelScheduledChatSummary(chat);
  };

  it("leaves a running summary alone when its chat gets a newer turn", () => {
    const running = slot("a");
    expect(claimChatSummarySlot("a")).toBe("running");
    expect(running.signal.aborted).toBe(false);
    running.release();
    expect(slot("a").signal.aborted).toBe(false);
    cancelAll();
  });

  it("replaces a running summary once the history was edited", () => {
    const outdated = claimChatSummarySlot("a", 1);
    if (typeof outdated === "string") throw new Error(outdated);
    expect(claimChatSummarySlot("a", 1)).toBe("running");
    const current = claimChatSummarySlot("a", 2);
    expect(outdated.signal.aborted).toBe(true);
    outdated.release();
    expect(current).not.toBeTypeOf("string");
    expect(claimChatSummarySlot("a", 2)).toBe("running");
    cancelAll();
  });

  it("holds one slot per chat and reports when all are taken", () => {
    for (const chat of chats) slot(chat);
    expect(claimChatSummarySlot("e")).toBe("full");
    cancelAll();
  });

  it("frees the slot and stops the call when the chat is gone", () => {
    const claimed = chats.map(slot);
    cancelScheduledChatSummary("b");
    expect(claimed[1]?.signal.aborted).toBe(true);
    expect(slot("e").signal.aborted).toBe(false);
    cancelAll();
  });
});
