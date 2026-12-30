import {
  informationWaitClock,
  chatExecutionTime,
  releaseChatExecutionTime,
  waitingForChatInformation,
} from "./execution-clock.js";

import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { openNodeUiDatabase } from "../store/db.js";
import { createUiAskHumanStore } from "./store.js";
import { createProductAskHuman } from "./product.js";
import { expect, it, vi } from "vitest";

it("charges active work again after the same information card is published twice and withdrawn once", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const db = openNodeUiDatabase(":memory:");
  const owner = createProductAskHuman({
    store: createUiAskHumanStore(db),
    log: createBufferedServerLogSink(),
    secrets: () => [],
  });
  const control = chatExecutionTime(owner, "other");

  const run = "turn-for-clock";
  try {
    const active = chatExecutionTime(owner, run);
    const origin = active();
    waitingForChatInformation(owner.store, run, "owner-card", "begin");
    vi.setSystemTime(Date.now() + 1_000);
    waitingForChatInformation(owner.store, run, "owner-card", "begin");
    vi.setSystemTime(Date.now() + 2_000);
    expect(active()).toEqual(origin);
    waitingForChatInformation(owner.store, run, "owner-card", "finish");
    vi.setSystemTime(Date.now() + 1_000);
    expect(active()).toEqual(origin + 1_000);
    expect(control()).toBe(origin + 4_000);
  } finally {
    releaseChatExecutionTime(owner, run);
    releaseChatExecutionTime(owner, "other");
    db.close();
    vi.useRealTimers();
  }
});

it("credits overlapping waits once and ignores a late release of the retired request", () => {
  let t = 100;
  const clock = informationWaitClock(() => t);
  clock.finish("never opened");
  clock.begin("first");
  t += 20;
  clock.begin("second");
  t += 40;
  clock.finish("first");
  clock.finish("first");
  t += 90;
  expect(clock.pausedMs()).toBe(150);
  clock.finish("second");
  t += 500;
  expect(clock.pausedMs()).toBe(150);
  clock.begin("third");
  t += 10;
  clock.finish("third");
  expect(clock.pausedMs()).toBe(160);
});
