/**
 * STEP 07 cluster B — GEN-PERF-RENDER-005.
 *
 * The capsule-detail job poller (2s setInterval while a capsule is indexing/queued/
 * running) must PAUSE while the tab is hidden and resume with a single immediate
 * catch-up load on return to visible — it previously kept fetching every 2s in a
 * background tab for the whole (minutes-long) ingestion.
 */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCapsuleDetail } from "./capsule-detail-state";
import { defaultAtlassianConnectorsClient } from "@/lib/atlassian-connectors-api";
import { ApiError } from "@/lib/api";
import { resetPodSyncs } from "../pod-sync";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import type { CapsuleDetail, fetchCapsuleDetail } from "@/lib/local-knowledge-api";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

function capsuleId(): KnowledgeCapsuleId {
  return "cap-poll-1" as KnowledgeCapsuleId;
}

// A minimal indexing detail — only the fields the poller's isActive gate reads
// matter (capsule.lifecycleState + indexingJobs[0].status).
function indexingDetail(): CapsuleDetail {
  return {
    capsule: { lifecycleState: "indexing" },
    indexingJobs: [{ status: "running" }],
  } as unknown as CapsuleDetail;
}

function readyDetail(): CapsuleDetail {
  const detail = indexingDetail();
  return {
    ...detail,
    capsule: { ...detail.capsule, id: capsuleId(), lifecycleState: "ready" },
    sources: [],
    indexingJobs: [],
  };
}

function deferredDetail(): {
  readonly promise: Promise<CapsuleDetail>;
  readonly resolve: (detail: CapsuleDetail) => void;
  readonly reject: (error: Error) => void;
} {
  let resolve!: (detail: CapsuleDetail) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<CapsuleDetail>((finish, fail) => {
    resolve = finish;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setHidden(hidden: boolean): void {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
}

describe("Knowledge Pod selection evidence", () => {
  afterEach(() => {
    cleanup();
    resetClientDiagnosticWriter();
  });

  it("records a failed detail load without claiming the selection was applied", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const fetchImpl = vi.fn(() => Promise.reject(new Error("PRIVATE detail unavailable")));
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.loadStatus).toBe("error"));
    expect(diagnostic).toHaveBeenCalledWith(
      "Knowledge Pod selection settled.",
      expect.objectContaining({
        stageReport: expect.objectContaining({ navigationOutcome: "failed" }),
      }),
    );
    expect(
      diagnostic.mock.calls.some(([, meta]) => {
        const stage = meta?.stageReport;
        return stage?.phase === "settled" && stage.navigationOutcome === "applied";
      }),
    ).toBe(false);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("PRIVATE detail unavailable");
  });

  it("records the source refresh and its retry on separate body-free correlations", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const base = indexingDetail();
    const detail: CapsuleDetail = {
      ...base,
      capsule: { ...base.capsule, id: capsuleId(), lifecycleState: "ready" },
      indexingJobs: [],
    };
    const fetchImpl = vi
      .fn<() => Promise<CapsuleDetail>>()
      .mockResolvedValueOnce(detail)
      .mockRejectedValueOnce(new Error("PRIVATE source refresh failed"))
      .mockResolvedValueOnce({ ...detail });
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.loadStatus).toBe("ready"));

    diagnostic.mockClear();
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.refreshError).not.toBeNull());
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.refreshError).toBeNull());

    const [first, failed, second, applied] = diagnostic.mock.calls.map(([, meta]) => meta);
    expect(diagnostic).toHaveBeenCalledTimes(4);
    expect(first?.stageReport).toMatchObject({
      stage: "knowledge pod selection",
      phase: "started",
    });
    expect(failed?.stageReport).toMatchObject({ phase: "settled", navigationOutcome: "failed" });
    expect(failed?.correlationId).toBe(first?.correlationId);
    expect(second?.correlationId).not.toBe(first?.correlationId);
    expect(applied?.stageReport).toMatchObject({ phase: "settled", navigationOutcome: "applied" });
    expect(applied?.correlationId).toBe(second?.correlationId);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("PRIVATE source refresh failed");
  });

  it("settles selection only after its actual detail request resolves", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    let finish: ((value: CapsuleDetail) => void) | undefined;
    const pending = new Promise<CapsuleDetail>((resolve) => {
      finish = resolve;
    });
    const fetchImpl = vi.fn(() => pending);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    expect(diagnostic).toHaveBeenCalledWith("Knowledge Pod selection started.", expect.any(Object));
    expect(
      diagnostic.mock.calls.some(([message]) => message === "Knowledge Pod selection settled."),
    ).toBe(false);
    const base = indexingDetail();
    const detail: CapsuleDetail = {
      ...base,
      capsule: { ...base.capsule, id: capsuleId(), lifecycleState: "ready" },
      indexingJobs: [],
    };
    await act(async () => {
      finish?.(detail);
      await pending;
    });
    expect(result.current.data).toBe(detail);
    expect(diagnostic).toHaveBeenCalledWith(
      "Knowledge Pod selection settled.",
      expect.objectContaining({
        stageReport: expect.objectContaining({ navigationOutcome: "applied" }),
      }),
    );
  });
});

describe("useCapsuleDetail scope ownership", () => {
  afterEach(() => {
    cleanup();
    resetClientDiagnosticWriter();
  });

  it("publishes only the newer same-Pod refresh and records the late snapshot as stale", async () => {
    const diagnostic = vi.fn<ClientDiagnosticWriter>();
    setClientDiagnosticWriter(diagnostic);
    const initial = readyDetail();
    const newerDetail: CapsuleDetail = {
      ...initial,
      sources: [
        {
          sourceId: "new-source",
          displayName: "Added documents",
          scope: { kind: "folder", rootPath: "/synthetic/docs", recursive: false },
          indexedCount: 1,
          failedCount: 0,
          skippedCount: 0,
        },
      ],
    };
    const earlier = deferredDetail();
    const later = deferredDetail();
    const fetchImpl = vi
      .fn<typeof fetchCapsuleDetail>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(earlier.promise)
      .mockReturnValueOnce(later.promise);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.data).toBe(initial));

    diagnostic.mockClear();
    act(() => {
      result.current.refresh();
      result.current.refresh();
    });
    await act(async () => later.resolve(newerDetail));
    expect(result.current.data?.sources).toEqual(newerDetail.sources);
    await act(async () => earlier.resolve(readyDetail()));
    expect(result.current.data?.sources).toEqual(newerDetail.sources);
    expect(diagnostic).toHaveBeenCalledWith(
      "Knowledge Pod selection settled.",
      expect.objectContaining({
        stageReport: expect.objectContaining({ navigationOutcome: "stale" }),
      }),
    );
  });

  it("keeps the active reload pending when a superseded request fails", async () => {
    const initial = readyDetail();
    const earlier = deferredDetail();
    const later = deferredDetail();
    const fetchImpl = vi
      .fn<typeof fetchCapsuleDetail>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(earlier.promise)
      .mockReturnValueOnce(later.promise);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.loadStatus).toBe("ready"));

    act(() => {
      result.current.reload();
      result.current.reload();
    });
    await act(async () => earlier.reject(new Error("Earlier request failed")));
    expect(result.current.loadStatus).toBe("loading");
    expect(result.current.loadError).toBeNull();
    await act(async () => later.resolve(initial));
    expect(result.current.loadStatus).toBe("ready");
  });

  it("preserves a completed mutation when a read from before the mutation returns", async () => {
    const initial = readyDetail();
    const olderRead = deferredDetail();
    const fetchImpl = vi
      .fn<typeof fetchCapsuleDetail>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(olderRead.promise);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.data).toBe(initial));

    const saved = readyDetail();
    act(() => {
      result.current.refresh();
      const finish = result.current.beginReplacement();
      expect(finish(saved)).toBe(true);
    });
    expect(result.current.data).toBe(saved);
    await act(async () => olderRead.resolve(initial));
    expect(result.current.data).toBe(saved);
  });

  it("preserves the latest mutation snapshot and refuses a superseded receipt", async () => {
    const initial = readyDetail();
    const earlier = deferredDetail();
    const later = deferredDetail();
    const fetchImpl = vi.fn<typeof fetchCapsuleDetail>().mockResolvedValue(initial);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.data).toBe(initial));

    const finishEarlier = earlier.promise.then(result.current.beginReplacement());
    const finishLater = later.promise.then(result.current.beginReplacement());
    const saved = readyDetail();
    await act(async () => {
      later.resolve(saved);
      await expect(finishLater).resolves.toBe(true);
      earlier.resolve(readyDetail());
      await expect(finishEarlier).resolves.toBe(false);
    });
    expect(result.current.data).toBe(saved);
  });

  it.each([false, true])(
    "ignores a previous selection's late mutation result, including a return to the same pod: %s",
    async (returnToFirst) => {
      const firstId = "cap-first" as KnowledgeCapsuleId;
      const secondId = "cap-second" as KnowledgeCapsuleId;
      const detailFor = (id: KnowledgeCapsuleId): CapsuleDetail =>
        ({
          capsule: { id, lifecycleState: "ready" },
          indexingJobs: [],
        }) as unknown as CapsuleDetail;
      const firstDetail = detailFor(firstId);
      const secondDetail = detailFor(secondId);
      const fetchImpl = vi.fn((id: KnowledgeCapsuleId) =>
        Promise.resolve(id === firstId ? firstDetail : secondDetail),
      );
      const { result, rerender } = renderHook(({ id }) => useCapsuleDetail(id, fetchImpl), {
        initialProps: { id: firstId },
      });
      await waitFor(() => expect(result.current.data).toBe(firstDetail));
      const previousSave = result.current.beginReplacement();
      rerender({ id: secondId });
      await waitFor(() => expect(result.current.data).toBe(secondDetail));
      if (returnToFirst) {
        rerender({ id: firstId });
        await waitFor(() => expect(result.current.data).toBe(firstDetail));
      }
      const current = result.current.data;
      act(() => previousSave(detailFor(firstId)));
      expect(result.current.data).toBe(current);
      act(() => result.current.beginReplacement()(detailFor(returnToFirst ? secondId : firstId)));
      expect(result.current.data).toBe(current);
      const updated = detailFor(returnToFirst ? firstId : secondId);
      act(() => result.current.beginReplacement()(updated));
      expect(result.current.data).toBe(updated);
    },
  );

  it("ignores a previous pod's late detail response after switching the selected pod", async () => {
    const firstId = "cap-first" as KnowledgeCapsuleId;
    const secondId = "cap-second" as KnowledgeCapsuleId;
    const firstDetail = {
      capsule: { id: firstId, lifecycleState: "ready" },
      indexingJobs: [],
    } as unknown as CapsuleDetail;
    const secondDetail = {
      capsule: { id: secondId, lifecycleState: "draft" },
      indexingJobs: [],
    } as unknown as CapsuleDetail;
    let finishFirst: (value: CapsuleDetail) => void = () => undefined;
    const first = new Promise<CapsuleDetail>((resolve) => {
      finishFirst = resolve;
    });
    const fetchImpl = vi.fn((id: KnowledgeCapsuleId) =>
      id === firstId ? first : Promise.resolve(secondDetail),
    );
    const { result, rerender } = renderHook(({ id }) => useCapsuleDetail(id, fetchImpl), {
      initialProps: { id: firstId },
    });
    rerender({ id: secondId });
    await waitFor(() => expect(result.current.data).toBe(secondDetail));
    await act(async () => {
      finishFirst(firstDetail);
      await first;
    });
    expect(result.current.data).toBe(secondDetail);
  });
});

describe("recovering the current connector job on the Pod page", () => {
  afterEach(() => {
    cleanup();
    resetPodSyncs();
    vi.restoreAllMocks();
  });

  it("catches up after an in-flight detail read when focus returns more than once", async () => {
    const initial = readyDetail();
    const held = deferredDetail();
    const recent = { ...initial, connectorAuthRef: "atlassian-cred:wiki" };
    const fetchImpl = vi
      .fn<typeof fetchCapsuleDetail>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(held.promise)
      .mockResolvedValue(recent);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.loadStatus).toBe("ready"));

    act(() => {
      result.current.refresh();
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await act(() => held.resolve(initial));

    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(result.current.data).toBe(recent);
  });

  it("confirms the job from an accepted mutation snapshot without starting a Sync", async () => {
    const getSyncJob = vi
      .spyOn(defaultAtlassianConnectorsClient, "getSyncJob")
      .mockRejectedValue(new ApiError("SYNC_JOB_NOT_FOUND", "Fixture job already ended.", 404));
    const startSync = vi.spyOn(defaultAtlassianConnectorsClient, "startSync");
    const initial = readyDetail();
    const fetchImpl = vi.fn<typeof fetchCapsuleDetail>().mockResolvedValue(initial);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await waitFor(() => expect(result.current.loadStatus).toBe("ready"));

    await act(async () => {
      const finish = result.current.beginReplacement();
      expect(
        finish({
          ...initial,
          connectorAuthRef: "atlassian-cred:wiki",
          activeSyncJobId: "job-current",
        }),
      ).toBe(true);
    });

    expect(getSyncJob).toHaveBeenCalledExactlyOnceWith("job-current");
    expect(startSync).not.toHaveBeenCalled();
  });
});

describe("useCapsuleDetail poll visibility gate (GEN-PERF-RENDER-005)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setHidden(false);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not start a background poll while an interactive refresh is pending", async () => {
    const initial = indexingDetail();
    const refresh = deferredDetail();
    const fetchImpl = vi
      .fn<typeof fetchCapsuleDetail>()
      .mockResolvedValueOnce(initial)
      .mockReturnValueOnce(refresh.promise);
    const { result } = renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));
    await act(async () => {
      await Promise.resolve();
    });

    act(() => result.current.refresh());
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await act(async () => refresh.reject(new Error("Current refresh failed")));
    expect(result.current.refreshError).not.toBeNull();
  });

  it("stops polling while hidden and does one immediate catch-up on return to visible", async () => {
    const fetchImpl = vi.fn(async () => Promise.resolve(indexingDetail()));
    renderHook(() => useCapsuleDetail(capsuleId(), fetchImpl));

    // Let the initial load resolve and the active-state poller effect commit.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // One poll tick while visible.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const beforeHidden = fetchImpl.mock.calls.length;

    // Hide the tab → the interval must stop; advancing time produces no new fetch.
    act(() => {
      setHidden(true);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000 * 5);
    });
    expect(fetchImpl).toHaveBeenCalledTimes(beforeHidden);

    // Return to visible → exactly one immediate catch-up load.
    act(() => {
      setHidden(false);
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchImpl).toHaveBeenCalledTimes(beforeHidden + 1);
  });
});
