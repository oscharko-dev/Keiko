import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  CODING_RUN_PAUSE_ENDED_SETTLE_MS,
  CODING_RUN_PAUSE_GATE_MAX_CALLS,
  CodingRunPauseGate,
  pauseEndedSettled,
  requestDisconnect,
  type CodingRunPauseState,
} from "./codingRunPauseHold.js";

const CALL = { kind: "tool", correlationId: "call-00001" } as const;

function pausedRun(): {
  readonly state: CodingRunPauseState;
  readonly set: (next: "paused" | "running" | "stopping") => void;
} {
  let current: "paused" | "running" | "stopping" = "paused";
  return {
    state: {
      holds: () => current === "paused",
      resumed: () => current === "running",
      deadlineMs: undefined,
      now: Date.now,
    },
    set: (next): void => {
      current = next;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("CodingRunPauseGate", () => {
  // #4698 review: a caller that saw the hold is admitted again even when Resume came before it
  // started waiting; it never goes on as if it had met no pause.
  it("answers resumed to a call that saw the pause, however quickly Resume followed", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const pass = gate.enter("run-00001", run.state, CALL);
    expect(pass.holdsNow()).toBe(true);
    run.set("running");
    await expect(pass.wait(new AbortController().signal)).resolves.toBe("resumed");
    const unseen = gate.enter("run-00001", run.state, CALL);
    await expect(unseen.wait(new AbortController().signal)).resolves.toBe("not-held");
    expect(gate.places).toBe(0);
  });

  it("ends the calls that entered before a supersede mark and lets later ones resume", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const before = gate.enter("run-00001", run.state, CALL);
    const notYetWaiting = gate.enter("run-00001", run.state, CALL);
    const mark = gate.mark();
    const after = gate.enter("run-00001", run.state, CALL);
    const heldBefore = before.wait(new AbortController().signal);
    const heldAfter = after.wait(new AbortController().signal);
    run.set("running");
    gate.supersede(mark);
    await expect(heldBefore).resolves.toBe("ended");
    await expect(heldAfter).resolves.toBe("resumed");
    expect(notYetWaiting.holdsNow()).toBe(true);
    await expect(notYetWaiting.wait(new AbortController().signal)).resolves.toBe("ended");
    expect(gate.places).toBe(0);
  });

  it("holds a paused run's call until Resume and records the hold body-free", async () => {
    vi.useFakeTimers({ now: 1_000 });
    const sink = createBufferedServerLogSink();
    const gate = new CodingRunPauseGate(() => sink);
    const run = pausedRun();
    const pass = gate.enter("run-00001", run.state, CALL);
    expect(pass.holdsNow()).toBe(true);
    const outcome = pass.wait(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(gate.held).toBe(1);
    run.set("running");
    gate.wake();
    await expect(outcome).resolves.toBe("resumed");
    expect(pass.heldMs()).toBe(5_000);
    expect(gate.places).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const [event] = sink.events;
    if (event === undefined) throw new Error("expected the hold's line");
    const line = expectActivityLogProof(
      "coding-runtime.pause-hold.emitted-line",
      formatActivityLogProofLine(event),
    );
    expect(line).toMatchObject({
      op: "coding-runtime.pause-hold",
      correlationId: "call-00001",
      parentCorrelationId: "run-00001",
      runId: "run-00001",
      callKind: "tool",
      outcome: "resumed",
      heldMs: 5_000,
    });
  });

  it("lets a running run's call through without a line, and ends a held call on Stop or when its caller leaves", async () => {
    const sink = createBufferedServerLogSink();
    const gate = new CodingRunPauseGate(() => sink);
    const run = pausedRun();
    run.set("running");
    const free = gate.enter("run-00001", run.state, CALL);
    await expect(free.wait(new AbortController().signal)).resolves.toBe("not-held");
    expect(sink.events).toHaveLength(0);

    run.set("paused");
    const stopped = gate.enter("run-00001", run.state, CALL);
    const leaving = gate.enter("run-00001", run.state, CALL);
    const caller = new AbortController();
    const left = leaving.wait(caller.signal);
    caller.abort();
    await expect(left).resolves.toBe("ended");
    const ended = stopped.wait(new AbortController().signal);
    run.set("stopping");
    gate.wake();
    await expect(ended).resolves.toBe("ended");
    expect(gate.places).toBe(0);
    expect(sink.events.map((event) => event.extra?.outcome)).toEqual(["ended", "ended"]);
  });

  it("answers a caller that already left as ended without holding it", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const pass = gate.enter("run-00001", pausedRun().state, CALL);
    await expect(pass.wait(AbortSignal.abort())).resolves.toBe("ended");
    expect(gate.held).toBe(0);
  });

  // #4698 lab audit: a call beyond the bound is never refused as busy; it waits, unread, for a
  // place, so no model or policy decision ever sees the gate's bound.
  it("lets a paused run's call beyond the bound wait for a place, never refusing it", async () => {
    const sink = createBufferedServerLogSink();
    const gate = new CodingRunPauseGate(() => sink);
    const run = pausedRun();
    const passes = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    expect(passes.some((pass) => pass.queued())).toBe(false);
    const beyond = gate.enter("run-00001", run.state, CALL);
    expect(beyond.queued()).toBe(true);
    let placed = false;
    const ready = beyond.ready(new AbortController().signal).then((value) => {
      placed = value;
      return value;
    });
    await Promise.resolve();
    expect(placed).toBe(false);
    const [first] = passes;
    if (first === undefined) throw new Error("expected a pass");
    first.release();
    first.release();
    await expect(ready).resolves.toBe(true);
    expect(beyond.queued()).toBe(false);
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    expect(sink.events.at(-1)?.extra).toMatchObject({ outcome: "queued" });
    // A caller that leaves while it waits for a place takes none.
    const leaving = new AbortController();
    const left = gate.enter("run-00001", run.state, CALL);
    const leftReady = left.ready(leaving.signal);
    leaving.abort();
    await expect(leftReady).resolves.toBe(false);
    left.release();
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    // A running run's calls are bounded by their own route, never by the pause gate.
    run.set("running");
    gate.wake();
    expect(gate.enter("run-00001", run.state, CALL).queued()).toBe(false);
  });

  // #4698 lab audit: one freed place admits exactly one waiting call, the longest waiting first,
  // so the gate never holds more than its bound while the run is paused.
  it("hands a freed place to exactly one waiting call, first come first served", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const held = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const order: number[] = [];
    const waiting = Array.from({ length: 50 }, (_, index) => {
      const pass = gate.enter("run-00001", run.state, CALL);
      void pass.ready(new AbortController().signal).then((placed) => {
        if (placed) order.push(index);
      });
      return pass;
    });
    expect(waiting.every((pass) => pass.queued())).toBe(true);
    held[0]?.release();
    await vi.waitFor(() => {
      expect(order).toEqual([0]);
    });
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    held[1]?.release();
    await vi.waitFor(() => {
      expect(order).toEqual([0, 1]);
    });
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    // A waiting call that leaves gives up its turn; the next one in line is served.
    waiting[2]?.release();
    held[2]?.release();
    await vi.waitFor(() => {
      expect(order).toEqual([0, 1, 3]);
    });
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    // Resume lets every remaining waiting call go on.
    run.set("running");
    gate.wake();
    await vi.waitFor(() => {
      expect(order).toHaveLength(49);
    });
  });

  // #4698 lab audit: the time a call waited for a place counts as held time, so a governed ask's
  // stamp and a Web Search grant move on by the whole wait.
  it("counts a wait for a place into the call's held time", async () => {
    vi.useFakeTimers({ now: 0 });
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    for (let place = 0; place < CODING_RUN_PAUSE_GATE_MAX_CALLS; place += 1)
      gate.enter("run-00001", run.state, CALL);
    const pass = gate.enter("run-00001", run.state, CALL);
    const ready = pass.ready(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
    run.set("running");
    gate.wake();
    await expect(ready).resolves.toBe(true);
    await expect(pass.wait(new AbortController().signal)).resolves.toBe("resumed");
    expect(pass.heldMs()).toBe(2 * 60 * 60_000);
  });

  it("ends a hold at the run's deadline", async () => {
    vi.useFakeTimers({ now: 0 });
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const pass = gate.enter("run-00001", { ...run.state, deadlineMs: 60_000 }, CALL);
    const outcome = pass.wait(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(gate.held).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toBe("ended");
    expect(vi.getTimerCount()).toBe(0);
  });
});

function fakeExchange(): {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
} {
  const req = Object.assign(new EventEmitter(), { destroyed: false }) as unknown as IncomingMessage;
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writableFinished: false,
  }) as unknown as ServerResponse;
  return { req, res };
}

describe("requestDisconnect", () => {
  it("is already aborted for a caller that left before it was registered", () => {
    const { req, res } = fakeExchange();
    Object.assign(req, { destroyed: true });
    expect(requestDisconnect(req, res).signal.aborted).toBe(true);
  });

  it("aborts when the caller leaves later, and not once detached", () => {
    const first = fakeExchange();
    const live = requestDisconnect(first.req, first.res);
    expect(live.signal.aborted).toBe(false);
    first.res.emit("close");
    expect(live.signal.aborted).toBe(true);

    const second = fakeExchange();
    const detached = requestDisconnect(second.req, second.res);
    detached.detach();
    second.req.emit("aborted");
    expect(detached.signal.aborted).toBe(false);
  });
});

describe("pauseEndedSettled", () => {
  it("waits for the caller to leave, at most the settle bound", async () => {
    vi.useFakeTimers({ now: 0 });
    const caller = new AbortController();
    let settled = false;
    void pauseEndedSettled(caller.signal).then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(settled).toBe(false);
    caller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);

    let bounded = false;
    void pauseEndedSettled(new AbortController().signal).then(() => {
      bounded = true;
    });
    await vi.advanceTimersByTimeAsync(CODING_RUN_PAUSE_ENDED_SETTLE_MS);
    expect(bounded).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
