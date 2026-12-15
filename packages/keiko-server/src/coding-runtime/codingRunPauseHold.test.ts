import { EventEmitter } from "node:events";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  CODING_RUN_PAUSE_ENDED_SETTLE_MS,
  CODING_RUN_PAUSE_GATE_MAX_CALLS,
  CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES,
  CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS,
  CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS,
  CODING_RUN_PAUSE_RECEIVE_HOLD_MAX_CALLS,
  CodingRunPauseGate,
  declaredBodyBytes,
  pauseEndedSettled,
  requestDisconnect,
  type CodingRunPauseState,
} from "./codingRunPauseHold.js";
import { applyRequestReceiveDeadline } from "../runtime-loopback.js";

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

  // #4698 review: a busy retry carries its first attempt's generation, so a replaced task's retry
  // that arrives after the replacement took over is ended like its first attempt, never admitted
  // as the successor's work. A generation the gate never handed out is retired (fail closed).
  it("ends a retry that carries a superseded generation, however late it arrives", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    run.set("running");
    const first = gate.enter("run-00001", run.state, CALL);
    await expect(first.wait(new AbortController().signal)).resolves.toBe("not-held");
    gate.supersede(gate.mark());
    const retry = gate.enter("run-00001", run.state, {
      ...CALL,
      carriedGeneration: first.generation,
    });
    expect(retry.generation).toBe(first.generation);
    await expect(retry.wait(new AbortController().signal)).resolves.toBe("ended");
    const successor = gate.enter("run-00001", run.state, CALL);
    expect(successor.generation).toBeGreaterThan(first.generation);
    await expect(successor.wait(new AbortController().signal)).resolves.toBe("not-held");
    const live = gate.enter("run-00001", run.state, {
      ...CALL,
      carriedGeneration: successor.generation,
    });
    await expect(live.wait(new AbortController().signal)).resolves.toBe("not-held");
    for (const forged of [0, -1, 1.5, successor.generation + 1, Number.MAX_SAFE_INTEGER + 1]) {
      const pass = gate.enter("run-00001", run.state, { ...CALL, carriedGeneration: forged });
      await expect(pass.wait(new AbortController().signal)).resolves.toBe("ended");
    }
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

  // #4698 review: a call that waits for its place with its body unread holds its request's receive
  // deadline, within a bound per run; the hold ends with the wait, also when the run stops.
  it("holds the receive deadline of at most its bound of waiting calls, until the run stops", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const passes = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const waiting = Array.from({ length: CODING_RUN_PAUSE_RECEIVE_HOLD_MAX_CALLS + 2 }, () =>
      gate
        .enter("run-00001", run.state, CALL)
        .ready(new AbortController().signal, undefined, new EventEmitter() as IncomingMessage),
    );
    await Promise.resolve();
    expect(gate.receiveHolds).toBe(CODING_RUN_PAUSE_RECEIVE_HOLD_MAX_CALLS);
    run.set("stopping");
    gate.wake();
    await Promise.all(waiting);
    expect(gate.receiveHolds).toBe(0);
    for (const pass of passes) pass.release();
  });

  // #4698 review: reading a lane message's small body never holds the receive deadline, so a body
  // that never arrives cannot keep its socket past the deadline or the run.
  it("holds the receive deadline only while a call waits for a place, never while a lane body is read", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const passes = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const holdsWhileRead: number[] = [];
    const reading = gate.enter("run-00001", run.state, CALL).ready(
      new AbortController().signal,
      {
        declaredBytes: 10,
        settlesOnly: () => {
          holdsWhileRead.push(gate.receiveHolds);
          return Promise.resolve(true);
        },
      },
      new EventEmitter() as IncomingMessage,
    );
    await expect(reading).resolves.toBe(true);
    expect(holdsWhileRead).toEqual([0]);
    for (const pass of passes) pass.release();
  });

  // #4698 review: end to end on a listener with the receive deadline, a held call's large body is
  // not cut while the run's pause holds it, and is read whole after Resume.
  it("keeps a held call's large unread body through a long pause and reads it after Resume", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const passes = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const receiveMs = 200;
    const server = applyRequestReceiveDeadline(
      createHttpServer((req, res) => {
        const pass = gate.enter("run-00001", run.state, CALL);
        void pass.ready(new AbortController().signal, undefined, req).then((placed) => {
          let received = 0;
          req.on("data", (chunk: Buffer) => {
            received += chunk.length;
          });
          req.on("end", () => {
            pass.release();
            res.end(`${String(placed)}:${String(received)}`);
          });
        });
      }),
      receiveMs,
    );
    await new Promise<void>((listening) => {
      server.listen(0, "127.0.0.1", () => {
        listening();
      });
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const bytes = 8 * 1024 * 1024;
      const answer = fetch(`http://127.0.0.1:${String(port)}/held`, {
        method: "POST",
        body: "x".repeat(bytes),
      });
      await vi.waitFor(() => {
        expect(gate.receiveHolds).toBe(1);
      });
      await new Promise<void>((later) => setTimeout(later, receiveMs * 4));
      run.set("running");
      gate.wake();
      const response = await answer;
      await expect(response.text()).resolves.toBe(`true:${String(bytes)}`);
      expect(gate.receiveHolds).toBe(0);
    } finally {
      for (const pass of passes) pass.release();
      server.closeAllConnections();
      await new Promise<void>((closed) => {
        server.close(() => {
          closed();
        });
      });
    }
  });

  // #4698 review: a replacement retires the waiting calls of the task it replaced. They end without
  // a place, so none buffers its body, whether the replacement keeps the run paused, a freed place
  // reaches them, or they ask for a place only afterwards.
  it("ends a replaced task's waiting calls without handing them a place", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const passes = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const waiting = gate.enter("run-00001", run.state, CALL);
    const waitingReady = waiting.ready(new AbortController().signal);
    const late = gate.enter("run-00001", run.state, CALL);
    const mark = gate.mark();
    const successor = gate.enter("run-00001", run.state, CALL);
    const successorReady = successor.ready(new AbortController().signal);
    gate.supersede(mark);
    await expect(waitingReady).resolves.toBe(false);
    await expect(late.ready(new AbortController().signal)).resolves.toBe(false);
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    // The place a replaced call frees goes to the successor, never to a retired call.
    passes[0]?.release();
    await expect(successorReady).resolves.toBe(true);
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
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

  // #4698 lab audit: a release that lands between a place's hand-over and the waiting call's
  // continuation gives the handed place back instead of leaking it.
  it("gives a handed place back when its call is released before it goes on", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const full = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const waiting = gate.enter("run-00001", run.state, CALL);
    const ready = waiting.ready(new AbortController().signal);
    full[0]?.release();
    waiting.release();
    await expect(ready).resolves.toBe(false);
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS - 1);
    for (const pass of full) pass.release();
    expect(gate.places).toBe(0);
  });

  it("lets a settling message pass a full paused gate at once, in a bounded lane", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const full = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const cancel = gate.enter("run-00001", run.state, CALL);
    const settles = {
      declaredBytes: 120,
      settlesOnly: (): Promise<boolean> => Promise.resolve(true),
    };
    await expect(cancel.ready(new AbortController().signal, settles)).resolves.toBe(true);
    expect(gate.lifecyclePlaces).toBe(1);
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    cancel.release();
    expect(gate.lifecyclePlaces).toBe(0);
    // The lane is bounded: while its places are all reading, one more small message waits for one.
    const reads: (() => void)[] = [];
    const slow = {
      declaredBytes: 120,
      settlesOnly: (): Promise<boolean> =>
        new Promise<boolean>((resolve) => {
          reads.push(() => {
            resolve(true);
          });
        }),
    };
    const lane = Array.from({ length: CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS + 1 }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const ready = lane.map((pass) => pass.ready(new AbortController().signal, slow));
    await vi.waitFor(() => {
      expect(reads).toHaveLength(CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS);
    });
    expect(gate.lifecyclePlaces).toBe(CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS);
    for (const read of reads.splice(0)) read();
    await Promise.all(ready.slice(0, CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS));
    lane[0]?.release();
    await vi.waitFor(() => {
      expect(reads).toHaveLength(1);
    });
    reads[0]?.();
    await expect(ready.at(-1)).resolves.toBe(true);
    for (const pass of [...lane, ...full]) pass.release();
    expect(gate.lifecyclePlaces).toBe(0);
    expect(gate.places).toBe(0);
  });

  // #4698 review: a small message that starts work keeps its read body counted until a main place
  // holds it, so a stream of such messages never buffers more than the lane and read-body bounds.
  it("keeps every read body that waits for a main place within the lane and read-body bounds", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const full = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const bound = CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS + CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS;
    const startsWork = vi.fn(() => Promise.resolve(false));
    const work = Array.from({ length: bound + 1 }, () => gate.enter("run-00001", run.state, CALL));
    const ready = work.map((pass) =>
      pass.ready(new AbortController().signal, { declaredBytes: 120, settlesOnly: startsWork }),
    );
    await vi.waitFor(() => {
      expect(startsWork).toHaveBeenCalledTimes(bound);
    });
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
    }
    // Every read body is counted: the read-body places first, then the lane; one more stays unread.
    expect(startsWork).toHaveBeenCalledTimes(bound);
    expect(gate.readWaitPlaces).toBe(CODING_RUN_PAUSE_READ_WAIT_MAX_CALLS);
    expect(gate.lifecyclePlaces).toBe(CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS);
    // A main place that frees takes over the first read body and frees its read-body place.
    full[0]?.release();
    await expect(ready[0]).resolves.toBe(true);
    expect(gate.places).toBe(CODING_RUN_PAUSE_GATE_MAX_CALLS);
    for (const pass of [...full, ...work]) pass.release();
    await Promise.all(ready);
    expect(gate.readWaitPlaces).toBe(0);
    expect(gate.lifecyclePlaces).toBe(0);
    expect(gate.places).toBe(0);
  });

  it("sends a small message that starts work back to wait for a main place, and never reads a large one in the lane", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const full = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const work = gate.enter("run-00001", run.state, CALL);
    const startsWork = vi.fn(() => Promise.resolve(false));
    const waitsForPlace = work.ready(new AbortController().signal, {
      declaredBytes: 120,
      settlesOnly: startsWork,
    });
    await vi.waitFor(() => {
      expect(gate.held).toBe(1);
    });
    const large = gate.enter("run-00001", run.state, CALL);
    const neverRead = vi.fn(() => Promise.resolve(true));
    const largeWaits = large.ready(new AbortController().signal, {
      declaredBytes: CODING_RUN_PAUSE_LIFECYCLE_MAX_BYTES + 1,
      settlesOnly: neverRead,
    });
    await vi.waitFor(() => {
      expect(gate.held).toBe(2);
    });
    expect(startsWork).toHaveBeenCalledOnce();
    expect(neverRead).not.toHaveBeenCalled();
    expect(gate.lifecyclePlaces).toBe(0);
    full[0]?.release();
    await expect(waitsForPlace).resolves.toBe(true);
    full[1]?.release();
    await expect(largeWaits).resolves.toBe(true);
    for (const pass of [...full, work, large]) pass.release();
    expect(gate.places).toBe(0);
  });

  it("lets a cancel go on at once while small work messages wait for main places", async () => {
    const gate = new CodingRunPauseGate(() => createBufferedServerLogSink());
    const run = pausedRun();
    const full = Array.from({ length: CODING_RUN_PAUSE_GATE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const startsWork = {
      declaredBytes: 120,
      settlesOnly: (): Promise<boolean> => Promise.resolve(false),
    };
    const work = Array.from({ length: CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS }, () =>
      gate.enter("run-00001", run.state, CALL),
    );
    const waiting = work.map((pass) => pass.ready(new AbortController().signal, startsWork));
    await vi.waitFor(() => {
      expect(gate.held).toBe(CODING_RUN_PAUSE_LIFECYCLE_MAX_CALLS);
    });
    expect(gate.lifecyclePlaces).toBe(0);
    const cancel = gate.enter("run-00001", run.state, CALL);
    const settles = {
      declaredBytes: 90,
      settlesOnly: (): Promise<boolean> => Promise.resolve(true),
    };
    await expect(cancel.ready(new AbortController().signal, settles)).resolves.toBe(true);
    cancel.release();
    run.set("running");
    gate.wake();
    await expect(Promise.all(waiting)).resolves.toEqual(work.map(() => true));
    for (const pass of [...full, ...work]) pass.release();
    expect(gate.places).toBe(0);
    expect(gate.lifecyclePlaces).toBe(0);
  });

  it("reads only a declared, unchunked length as a body size", () => {
    const request = (headers: Record<string, string>): IncomingMessage =>
      ({ headers }) as unknown as IncomingMessage;
    expect(declaredBodyBytes(request({ "content-length": "120" }))).toBe(120);
    expect(declaredBodyBytes(request({}))).toBeUndefined();
    expect(declaredBodyBytes(request({ "content-length": "-1" }))).toBeUndefined();
    expect(declaredBodyBytes(request({ "content-length": "1e3" }))).toBeUndefined();
    expect(
      declaredBodyBytes(request({ "content-length": "12", "transfer-encoding": "chunked" })),
    ).toBeUndefined();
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
