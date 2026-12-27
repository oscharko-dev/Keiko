import { describe, expect, it, vi } from "vitest";
import { PausePlacePool, type PlaceTicket } from "./codingRunPausePlaces.js";

const ticket = (): PlaceTicket => ({ held: false, released: false });
const BOUNDED = { unbounded: (): boolean => false, retired: (): boolean => false };

describe("PausePlacePool (#4698 lab audit)", () => {
  it("records a handed place on the waiting ticket in the same step it frees", async () => {
    const pool = new PausePlacePool(1);
    const first = ticket();
    expect(pool.tryTake(first, false)).toBe(true);
    const second = ticket();
    expect(pool.tryTake(second, false)).toBe(false);
    const waiting = pool.wait(second, new AbortController().signal, () => 60_000, BOUNDED);
    pool.release(first);
    expect(second.held).toBe(true);
    pool.release(second);
    await waiting;
    expect(pool.places).toBe(0);
    expect(pool.queued).toBe(0);
  });

  it("keeps a queued call waiting when a pause moves its run's end (#4883)", async () => {
    vi.useFakeTimers();
    try {
      const pool = new PausePlacePool(1);
      const holder = ticket();
      pool.tryTake(holder, false);
      const queued = ticket();
      let endsAtMs = Date.now() + 1_000;
      const waiting = pool.wait(
        queued,
        new AbortController().signal,
        () => endsAtMs - Date.now(),
        BOUNDED,
      );
      endsAtMs += 5_000;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(pool.queued).toBe(1);
      pool.release(holder);
      await waiting;
      expect(queued.held).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets nobody overtake a waiting call while the bound holds", () => {
    const pool = new PausePlacePool(2);
    const holder = ticket();
    pool.tryTake(holder, false);
    pool.tryTake(ticket(), false);
    const queued = ticket();
    void pool.wait(queued, new AbortController().signal, () => 60_000, BOUNDED);
    pool.release(holder);
    expect(queued.held).toBe(true);
    expect(pool.tryTake(ticket(), false)).toBe(false);
    expect(pool.places).toBe(2);
  });

  it("gives a turn up without a place when the caller leaves, and grants unbounded waiters", async () => {
    const pool = new PausePlacePool(1);
    pool.tryTake(ticket(), false);
    const leaving = ticket();
    const controller = new AbortController();
    const left = pool.wait(leaving, controller.signal, () => 60_000, BOUNDED);
    controller.abort();
    await left;
    expect(leaving.held).toBe(false);
    expect(pool.queued).toBe(0);
    let open = false;
    const freed = ticket();
    const granted = pool.wait(freed, new AbortController().signal, () => 60_000, {
      unbounded: () => open,
      retired: () => false,
    });
    open = true;
    pool.wakeUnbounded();
    await granted;
    expect(freed.held).toBe(true);
    expect(pool.places).toBe(2);
  });

  // #4698 review: a retired call ends without a place, whether a place frees or the pool opens.
  it("never hands a place to a retired call, and passes a freed one to the next live call", async () => {
    const pool = new PausePlacePool(1);
    const holder = ticket();
    pool.tryTake(holder, false);
    let isRetired = false;
    const retired = ticket();
    const retiredWait = pool.wait(retired, new AbortController().signal, () => 60_000, {
      unbounded: () => true,
      retired: () => isRetired,
    });
    const live = ticket();
    const liveWait = pool.wait(live, new AbortController().signal, () => 60_000, BOUNDED);
    isRetired = true;
    pool.release(holder);
    await retiredWait;
    await liveWait;
    expect(retired.held).toBe(false);
    expect(live.held).toBe(true);
    const late = ticket();
    pool.tryTake(ticket(), true);
    const lateWait = pool.wait(late, new AbortController().signal, () => 60_000, {
      unbounded: () => true,
      retired: () => true,
    });
    pool.wakeUnbounded();
    await lateWait;
    expect(late.held).toBe(false);
    expect(pool.queued).toBe(0);
  });

  it("keeps a call able to take a place again after it gave a lane place back", () => {
    const pool = new PausePlacePool(1);
    const lane = ticket();
    pool.tryTake(lane, false);
    pool.giveBack(lane);
    expect(lane).toEqual({ held: false, released: false });
    expect(pool.places).toBe(0);
    expect(pool.tryTake(lane, false)).toBe(true);
  });
});
