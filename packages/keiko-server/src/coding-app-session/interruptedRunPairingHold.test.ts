import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { resetServerLogFailureNotices } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  createInterruptedRunPairingHold,
  type InterruptedRunPairingHold,
} from "./interruptedRunPairingHold.js";
import { createPairingHold, type PairingHold } from "./pairingHold.js";

const BOUND_MS = 60_000;

function fixture(log = createBufferedServerLogSink()): {
  readonly pairing: PairingHold;
  readonly holds: InterruptedRunPairingHold;
  readonly lines: () => readonly unknown[];
} {
  const pairing = createPairingHold();
  const holds = createInterruptedRunPairingHold({
    pairingHold: pairing,
    activityLog: log,
    boundMs: BOUND_MS,
  });
  const lines = (): readonly unknown[] =>
    log.events.map(({ op, correlationId, extra }) => ({ op, correlationId, ...extra }));
  return { pairing, holds, lines };
}

const line = (runId: string, reason: string, heldMs: number): unknown =>
  expect.objectContaining({
    op: "coding-app-session.pairing-hold.released",
    correlationId: `correlation-${runId}`,
    runId,
    reason,
    heldMs,
  });

describe("pairing hold after an interrupted run (ADR-0141 D2)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    resetServerLogFailureNotices();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(["proven-ended", "not-proven"] as const)(
    "releases as soon as the look is over (%s), and the bound then changes nothing",
    (result) => {
      const { pairing, holds, lines } = fixture();
      holds.begin("run-a", "correlation-run-a");
      expect(pairing.held()).toBe(true);
      vi.advanceTimersByTime(1_500);
      holds.end("run-a", result);
      expect(pairing.held()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(lines()).toEqual([line("run-a", result, 1_500)]);
    },
  );

  it("releases at the bound when the look never ends, and a late result changes nothing", () => {
    const { pairing, holds, lines } = fixture();
    holds.begin("run-a", "correlation-run-a");
    vi.advanceTimersByTime(BOUND_MS - 1);
    expect(pairing.held()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(pairing.held()).toBe(false);
    holds.end("run-a", "proven-ended");
    expect(lines()).toEqual([line("run-a", "bound-passed", BOUND_MS)]);
  });

  it("stays held until the last of several runs, and never past the one bound", () => {
    const { pairing, holds, lines } = fixture();
    holds.begin("run-a", "correlation-run-a");
    holds.begin("run-b", "correlation-run-b");
    holds.end("run-a", "proven-ended");
    expect(pairing.held()).toBe(true);
    vi.advanceTimersByTime(BOUND_MS);
    expect(pairing.held()).toBe(false);
    expect(lines()).toEqual([
      line("run-a", "proven-ended", 0),
      line("run-b", "bound-passed", BOUND_MS),
    ]);
  });

  it("neither prolongs a hold that begins twice nor touches a live run's hold", () => {
    const { pairing, holds, lines } = fixture();
    pairing.hold("run-a");
    holds.begin("run-a", "correlation-run-a");
    vi.advanceTimersByTime(BOUND_MS / 2);
    holds.begin("run-a", "correlation-run-a");
    vi.advanceTimersByTime(BOUND_MS / 2);
    expect(lines()).toHaveLength(1);
    expect(pairing.held()).toBe(true);
    pairing.release("run-a");
    expect(pairing.held()).toBe(false);
  });

  it("leaves no timer and no hold behind when the server closes", () => {
    const { pairing, holds, lines } = fixture();
    holds.begin("run-a", "correlation-run-a");
    holds.begin("run-b", "correlation-run-b");
    holds.close();
    expect(vi.getTimerCount()).toBe(0);
    expect(pairing.held()).toBe(false);
    expect(lines()).toEqual([line("run-a", "shutdown", 0), line("run-b", "shutdown", 0)]);
  });

  it.each(["completion", "expiry", "shutdown"] as const)(
    "releases every hold and reports a dropped log line during %s",
    (trigger) => {
      const log = createBufferedServerLogSink();
      const write = vi.spyOn(log, "write").mockImplementation(() => {
        throw new Error("private incident detail");
      });
      const diagnostic = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      const { pairing, holds } = fixture(log);
      holds.begin("run-a", "correlation-run-a");
      holds.begin("run-b", "correlation-run-b");
      if (trigger === "completion") {
        holds.end("run-a", "proven-ended");
        holds.end("run-b", "not-proven");
      } else if (trigger === "expiry") vi.advanceTimersByTime(BOUND_MS);
      else holds.close();
      expect(pairing.held()).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      expect(write).toHaveBeenCalledTimes(2);
      const evidence = diagnostic.mock.calls.map(([line]) => String(line)).join("");
      expect(evidence).toContain("coding-app-session.pairing-hold.released");
      expect(evidence).toContain("correlation-run-a");
      expect(evidence).toContain("event-dropped");
      expect(evidence).not.toContain("private incident detail");
    },
  );

  it("persists its line with the run, the cause and the duration alone", () => {
    const log = createBufferedServerLogSink();
    const { holds } = fixture(log);
    holds.begin("run-a", "correlation-run-a");
    holds.end("run-a", "proven-ended");
    const [event] = log.events;
    if (event === undefined) throw new Error("expected a release line");
    expect(
      expectActivityLogProof(
        "coding-app-session.pairing-hold.released.emitted-line",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({ runId: "run-a", reason: "proven-ended", heldMs: 0 });
  });

  it("starts no timer and writes nothing without a pairing hold", () => {
    const log = createBufferedServerLogSink();
    const holds = createInterruptedRunPairingHold({
      pairingHold: undefined,
      activityLog: log,
      boundMs: BOUND_MS,
    });
    holds.begin("run-a", "correlation-run-a");
    holds.end("run-a", "proven-ended");
    expect(vi.getTimerCount()).toBe(0);
    expect(log.events).toEqual([]);
  });
});
