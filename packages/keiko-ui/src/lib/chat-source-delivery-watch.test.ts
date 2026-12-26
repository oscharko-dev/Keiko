import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchChatSourceDeliveries } from "./chat-source-delivery-watch";
import { subscribeChatSourceDeliveries } from "./chat-source-flow";
import { bffFetchJson } from "./http";

vi.mock("./http", async (original) => ({
  ...(await original<typeof import("./http")>()),
  bffFetchJson: vi.fn(),
}));

const read = vi.mocked(bffFetchJson);
const entry = (sequence: number): object => ({
  sequence,
  passages: 2,
  source: { kind: "capsule", id: "cap-a" },
});

const seen: number[] = [];
let unsubscribe: () => void = () => undefined;

beforeEach(() => {
  vi.useFakeTimers();
  seen.length = 0;
  read.mockReset();
  unsubscribe = subscribeChatSourceDeliveries(
    (_chat, delivery) => void seen.push(delivery.sequence),
  );
});

afterEach(() => {
  unsubscribe();
  vi.useRealTimers();
});

describe("watching what the sources of a request deliver", () => {
  it("publishes each delivery once, ignores malformed ones and reads once more at the end", async () => {
    read.mockResolvedValue({ deliveries: [entry(1), { sequence: "x" }] });
    const stop = watchChatSourceDeliveries(new AbortController().signal, "chat-1");
    await vi.advanceTimersByTimeAsync(300);
    expect(seen).toEqual([1]);

    read.mockResolvedValue({ deliveries: [entry(1), entry(2)] });
    stop();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(seen).toEqual([1, 2]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("asks calmly once a source has answered", async () => {
    read.mockResolvedValue({ deliveries: [entry(1)] });
    const stop = watchChatSourceDeliveries(new AbortController().signal, "chat-1");
    await vi.advanceTimersByTimeAsync(300);
    await vi.advanceTimersByTimeAsync(1_900);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(2);
    stop();
  });

  it("moves nothing after the person stopped the request", async () => {
    const controller = new AbortController();
    read.mockImplementation(() => {
      controller.abort();
      return Promise.resolve({ deliveries: [entry(1)] });
    });
    const stop = watchChatSourceDeliveries(controller.signal, "chat-1");
    await vi.advanceTimersByTimeAsync(5_000);
    stop();

    expect(seen).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
