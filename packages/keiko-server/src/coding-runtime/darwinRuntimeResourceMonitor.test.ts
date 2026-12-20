import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { deferred } from "../_support.js";
import type { DarwinProcessIdsReader } from "@oscharko-dev/keiko-sandbox";
import { DarwinRuntimeResourceMonitor } from "./darwinRuntimeResourceMonitor.js";
import type {
  ResourceSamplingSandboxMembership,
  SandboxMember,
  SandboxMemberSelf,
  SandboxResourceSample,
} from "@oscharko-dev/keiko-sandbox";
import type { NativeRuntimeResourceLimitReason } from "./runtimeProcessSupervisor.js";

function runMonitor(
  runId: string,
  readProcessIds: DarwinProcessIdsReader,
  sample: SandboxResourceSample,
): {
  readonly monitor: DarwinRuntimeResourceMonitor;
  readonly sampleResources: Mock<ResourceSamplingSandboxMembership["sampleResources"]>;
  readonly exhausted: Mock<(reason: NativeRuntimeResourceLimitReason) => Promise<void>>;
  readonly activityLog: ReturnType<typeof createBufferedServerLogSink>;
} {
  const activityLog = createBufferedServerLogSink();
  const sampleResources = vi.fn<ResourceSamplingSandboxMembership["sampleResources"]>(() =>
    Promise.resolve(sample),
  );
  const exhausted = vi.fn<(reason: NativeRuntimeResourceLimitReason) => Promise<void>>(() =>
    Promise.resolve(),
  );
  const monitor = new DarwinRuntimeResourceMonitor({
    runId,
    activityLog,
    readProcessIds,
    limits: { maxResidentBytes: 40, maxProcesses: 4 },
    membership: {
      sampleResources,
      members: (): Promise<readonly SandboxMember[]> => Promise.resolve([]),
      occupied: (): Promise<boolean> => Promise.resolve(false),
      killAll: (): Promise<void> => Promise.resolve(),
      self: (): Promise<SandboxMemberSelf> =>
        Promise.reject(new Error("not used by the resource monitor")),
      close: (): void => undefined,
    },
    exhausted,
  });
  return { monitor, sampleResources, exhausted, activityLog };
}

describe("macOS resource observations", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses one fresh host enumeration per round and settles only the run whose member exceeded its cap", async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<DarwinProcessIdsReader>()
      .mockResolvedValueOnce([41, 42])
      .mockResolvedValueOnce([41, 43]);
    const first = runMonitor("bound-run", read, { processes: 2, residentBytes: 41n });
    await vi.advanceTimersByTimeAsync(400);
    const peer = runMonitor("peer-run", read, { processes: 1, residentBytes: 20n });
    try {
      await vi.advanceTimersByTimeAsync(600);
      expect(read).toHaveBeenCalledTimes(1);
      expect(first.sampleResources).toHaveBeenCalledExactlyOnceWith(
        [41, 42],
        expect.any(AbortSignal),
      );
      expect(peer.sampleResources).toHaveBeenCalledExactlyOnceWith(
        [41, 42],
        expect.any(AbortSignal),
      );
      expect(first.exhausted).toHaveBeenCalledExactlyOnceWith("native-memory-bound");
      expect(peer.exhausted).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledTimes(2);
      expect(first.sampleResources).toHaveBeenCalledOnce();
      expect(peer.sampleResources).toHaveBeenLastCalledWith([41, 43], expect.any(AbortSignal));
    } finally {
      await Promise.all([first.monitor.stop(), peer.monitor.stop()]);
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a shared observation failure run-bound after a peer stops during enumeration", async () => {
    vi.useFakeTimers();
    const listing = deferred<undefined>();
    const read = vi.fn<DarwinProcessIdsReader>(async () => {
      await listing.promise;
      throw new Error("fixture process enumeration failed");
    });
    const stopped = runMonitor("stopped-run", read, { processes: 1, residentBytes: 20n });
    const peer = runMonitor("peer-run", read, { processes: 1, residentBytes: 20n });
    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(read).toHaveBeenCalledOnce();
      const drained = stopped.monitor.stop();
      listing.resolve(undefined);
      await drained;
      await vi.advanceTimersByTimeAsync(0);
      expect(stopped.sampleResources).not.toHaveBeenCalled();
      expect(stopped.exhausted).not.toHaveBeenCalled();
      expect(peer.sampleResources).not.toHaveBeenCalled();
      expect(peer.exhausted).toHaveBeenCalledExactlyOnceWith("native-resource-monitor-unavailable");
      expect(peer.activityLog.events).toContainEqual(
        expect.objectContaining({ correlationId: "peer-run", level: "error" }),
      );
    } finally {
      listing.resolve(undefined);
      await Promise.all([stopped.monitor.stop(), peer.monitor.stop()]);
    }
    expect(vi.getTimerCount()).toBe(0);
  });
});
