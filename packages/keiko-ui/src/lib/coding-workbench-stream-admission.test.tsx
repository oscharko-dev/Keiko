import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOriginLocksFixture } from "../test-utils/origin-locks-fixture";
import {
  openWorkbenchConnections,
  serveWorkbenchStreamConnections,
  type ServedWorkbenchConnection,
} from "../test-utils/workbench-stream-connection-fixture";
import {
  admitDirectBrowserStream,
  resetBrowserStreamCapacityForTests,
} from "./browser-stream-capacity";
import { useCodingWorkbenchRuntimeEventStream } from "./coding-workbench-event-retention";
import { resetWorkbenchStreamMultiplexerForTests } from "./workbench-stream-multiplexer";

// #4573: the Workbench run stream is the main surface. When other streams hold every origin slot at
// the moment it starts, it must still open eventually: the page's Workbench connection keeps asking
// for a slot on a bounded backoff instead of failing once, and background streams yield to it.
// Parallel Workbenches (owner decision 2026-12-12): every run stream of the page rides that one
// connection, so five running Workbenches take one slot, never five.

let served: ServedWorkbenchConnection[] = [];

function runStream(
  runId: string,
  onError: () => void,
  onCapacityWaiting?: (waiting: boolean) => void,
  onReconnecting?: () => void,
): { unmount: () => void } {
  return renderHook(() =>
    useCodingWorkbenchRuntimeEventStream(runId, 0, {
      onOpen: vi.fn(),
      onEvents: vi.fn(),
      onError,
      ...(onCapacityWaiting === undefined ? {} : { onCapacityWaiting }),
      ...(onReconnecting === undefined ? {} : { onReconnecting }),
      onReset: vi.fn(() => Promise.resolve()),
    }),
  );
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  Reflect.deleteProperty(document, "visibilityState");
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: createOriginLocksFixture(),
  });
  resetBrowserStreamCapacityForTests();
  served = serveWorkbenchStreamConnections();
});

afterEach(() => {
  Reflect.deleteProperty(document, "visibilityState");
  Reflect.deleteProperty(navigator, "locks");
  resetWorkbenchStreamMultiplexerForTests();
  resetBrowserStreamCapacityForTests();
  vi.useRealTimers();
});

describe("the Workbench run stream under full stream occupancy", () => {
  it("says it waits for a connection, then opens once a holder frees a slot, without an error", async () => {
    const onError = vi.fn();
    const onWaiting = vi.fn();
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await advance(0);
    const view = runStream("run-1", onError, onWaiting);
    await advance(60_000);
    expect(served).toHaveLength(0);
    expect(onWaiting.mock.calls).toEqual([[true, false]]);
    held[0]?.release();
    await advance(5_000);
    expect(openWorkbenchConnections(served)).toHaveLength(1);
    expect(onWaiting.mock.calls).toEqual([
      [true, false],
      [false, false],
    ]);
    expect(onError).not.toHaveBeenCalled();
    view.unmount();
    held.forEach((admission) => admission.release());
  });

  it("takes a slot from background streams that hold all four", async () => {
    const yielded = vi.fn();
    const held = Array.from({ length: 4 }, () =>
      admitDirectBrowserStream(() => undefined, { priority: "background", onYield: yielded }),
    );
    await advance(0);
    const view = runStream("run-1", vi.fn());
    await advance(10_000);
    expect(openWorkbenchConnections(served)).toHaveLength(1);
    expect(yielded).toHaveBeenCalledTimes(1);
    view.unmount();
    held.forEach((admission) => admission.release());
  });

  it("closes a hidden tab's run stream for a visible tab's essential stream and reopens it later", async () => {
    const held = Array.from({ length: 3 }, () => admitDirectBrowserStream(() => undefined));
    const reconnecting = vi.fn();
    const view = runStream("run-1", vi.fn(), undefined, reconnecting);
    await advance(0);
    expect(served).toHaveLength(1);
    expect(reconnecting).not.toHaveBeenCalled();
    // Another tab's run stream queues for a slot while this document goes into the background.
    const admitted = vi.fn();
    const otherTab = admitDirectBrowserStream(admitted);
    await advance(0);
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    await advance(10_000);
    expect(served[0]?.signal?.aborted).toBe(true);
    // The run is shown as reconnecting the moment its stream closes, not after the wait threshold.
    expect(reconnecting).toHaveBeenCalledOnce();
    expect(admitted).toHaveBeenCalledOnce();
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "visible",
    });
    otherTab.release();
    await advance(5_000);
    expect(served).toHaveLength(2);
    expect(served[1]?.streams).toEqual(["run:run-1"]);
    view.unmount();
    held.forEach((admission) => admission.release());
  });

  it("stops asking for a slot once the view unmounts", async () => {
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await advance(0);
    const view = runStream("run-1", vi.fn());
    await advance(20_000);
    view.unmount();
    held[0]?.release();
    await advance(120_000);
    expect(served).toHaveLength(0);
    held.forEach((admission) => admission.release());
  });

  // Mac lab 2026-12-12: five running Workbenches, three slots taken elsewhere, all five live.
  it("carries five Workbenches' run streams on the one connection the origin has left", async () => {
    const held = Array.from({ length: 3 }, () => admitDirectBrowserStream(() => undefined));
    const onWaiting = vi.fn();
    const views = Array.from({ length: 5 }, (_, index) =>
      runStream(`run-${String(index)}`, vi.fn(), onWaiting),
    );
    await advance(20_000);
    const open = openWorkbenchConnections(served);
    expect(open).toHaveLength(1);
    expect(open[0]?.streams).toEqual([
      "run:run-0",
      "run:run-1",
      "run:run-2",
      "run:run-3",
      "run:run-4",
    ]);
    expect(onWaiting).not.toHaveBeenCalled();
    views.forEach((view) => view.unmount());
    await advance(0);
    expect(openWorkbenchConnections(served)).toHaveLength(0);
    held.forEach((admission) => admission.release());
  });
});
