import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import {
  CHAT_TURN_CARRIED,
  CHAT_TURN_CARRIED_HEADER,
  CHAT_TURN_NOT_CARRIED,
} from "@oscharko-dev/keiko-contracts/runtime/chat-turn-page";
import { observeBoundaryRequests } from "../testing/release-lab/chat/message-size.mjs";

it("drops only the refused delivery before recording the retry", async () => {
  const page = new EventEmitter();
  page.url = () => "https://fixture.invalid/";
  const observation = observeBoundaryRequests({ page, chat: { id: "local" } });
  const request = () => ({
    frame: () => ({ page: () => page }),
    method: () => "POST",
    url: () => "https://fixture.invalid/api/desktop/chat/stream",
    postDataJSON: () => ({ chatId: "local", content: "sample" }),
  });
  const first = request();
  const retry = request();
  try {
    page.emit("request", first);
    page.emit("request", retry);
    expect(observation.requests.size).toBe(2);
    page.emit("response", {
      request: () => first,
      headers: () => ({ [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_NOT_CARRIED }),
    });
    expect([...observation.requests.keys()]).toEqual([retry]);

    page.emit("response", {
      request: () => retry,
      headers: () => ({ [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_CARRIED }),
    });
    // With no page observer, a carried answer cannot be attributed to this request.
    await Promise.resolve();
    expect(observation.requests.get(retry).failure).toBe("chat-turn-page-unobserved");
  } finally {
    observation.stop();
  }
});

// Vitest fails the run on the rejection a write to a missing record would leave behind.
it("ignores the failed answer of a turn sent before it watched", async () => {
  const page = new EventEmitter();
  page.url = () => "https://fixture.invalid/";
  const observation = observeBoundaryRequests({ page, chat: { id: "local" } });
  const earlier = {
    frame: () => ({ page: () => page }),
    method: () => "POST",
    url: () => "https://fixture.invalid/api/desktop/chat/stream",
  };
  try {
    page.emit("response", {
      request: () => earlier,
      headers: () => ({ [CHAT_TURN_CARRIED_HEADER]: CHAT_TURN_CARRIED }),
    });
    await Promise.resolve();
    expect(observation.requests.size).toBe(0);
  } finally {
    observation.stop();
  }
});
