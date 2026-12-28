import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { AtlassianSyncJobState, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { notifyGatewayConfigUpdated } from "@/app/components/desktop/widgets/shared/gatewaySetupBus";
import { ApiError } from "@/lib/api";
import type {
  AtlassianConnectorsClient,
  AtlassianSyncJobResult,
} from "@/lib/atlassian-connectors-api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import {
  dismissPodSyncProblem,
  observePodSync,
  pausePodSync,
  resetPodSyncs,
  startPodSync,
  usePodSyncs,
} from "./pod-sync";

const AUTH_REF = "atlassian-cred:wiki";

function job(overrides: object): { readonly job: AtlassianSyncJobState } {
  return { job: { jobId: "job-1", status: "running", ...overrides } as AtlassianSyncJobState };
}

function pendingJobReply(): {
  readonly promise: Promise<AtlassianSyncJobResult>;
  readonly resolve: (reply: AtlassianSyncJobResult) => void;
  readonly reject: (error: Error) => void;
} {
  let resolve!: (reply: AtlassianSyncJobResult) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<AtlassianSyncJobResult>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

interface FakeClient {
  readonly startSync: Mock<AtlassianConnectorsClient["startSync"]>;
  readonly getSyncJob: Mock<AtlassianConnectorsClient["getSyncJob"]>;
}

function client(first: object): FakeClient {
  return {
    startSync: vi
      .fn<AtlassianConnectorsClient["startSync"]>()
      .mockResolvedValue({ ...job(first), capsuleId: "cap-1" as KnowledgeCapsuleId }),
    getSyncJob: vi.fn<AtlassianConnectorsClient["getSyncJob"]>(),
  };
}

describe("startPodSync", () => {
  const diagnostics = vi.fn<ClientDiagnosticWriter>();

  beforeEach(() => {
    vi.useFakeTimers();
    setClientDiagnosticWriter(diagnostics);
  });
  afterEach(() => {
    vi.useRealTimers();
    resetClientDiagnosticWriter();
    diagnostics.mockReset();
    resetPodSyncs();
  });

  it("keeps a newer refused start when an older confirmation answers late", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({ status: "running" });
    const late = pendingJobReply();
    api.getSyncJob.mockReturnValueOnce(late.promise);
    api.startSync.mockRejectedValue(new ApiError("CREDENTIAL_NOT_FOUND", "gone", 404));

    act(() => void observePodSync("cap-1", "job-1", api));
    await act(() => startPodSync("cap-1", AUTH_REF, api));
    await act(async () => late.resolve(job({ status: "succeeded" })));

    expect(result.current.problems.get("cap-1")).toEqual({ kind: "no-connection" });
  });

  it("reports each outage of a followed job once", async () => {
    const api = client({ status: "running" });
    api.getSyncJob
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(job({ status: "running" }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(job({ status: "succeeded" }));

    act(() => void startPodSync("cap-1", AUTH_REF, api));
    await act(() => vi.advanceTimersByTimeAsync(3_000));
    expect(diagnostics).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(4_500));
    expect(diagnostics).toHaveBeenCalledTimes(2);
    expect(api.getSyncJob).toHaveBeenCalledTimes(5);
  });

  it("tells a failure and reloads when the job ends while it is confirmed", async () => {
    const ended = vi.fn();
    const { result } = renderHook(() => usePodSyncs(ended));
    const api = client({ status: "running" });
    api.getSyncJob.mockResolvedValue(job({ status: "failed", failureReason: "network" }));

    await act(() => observePodSync("cap-1", "job-1", api));

    expect(result.current.problems.get("cap-1")?.kind).toBe("failed");
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("sends the pod alone, follows the job to its end and tells its surfaces once", async () => {
    const ended = vi.fn();
    const { result } = renderHook(() => usePodSyncs(ended));
    const api = client({ status: "pending" });
    api.getSyncJob
      .mockResolvedValueOnce(job({ status: "running" }))
      .mockResolvedValueOnce(job({ status: "succeeded" }));

    act(() => void startPodSync("cap-1", AUTH_REF, api));
    expect(api.startSync).toHaveBeenCalledWith(AUTH_REF, { capsuleId: "cap-1" });
    // A second start while the first runs asks the server for nothing.
    act(() => void startPodSync("cap-1", AUTH_REF, api));
    expect(api.startSync).toHaveBeenCalledTimes(1);
    expect(result.current.running.has("cap-1")).toBe(true);

    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(result.current.running.has("cap-1")).toBe(true);
    expect(ended).not.toHaveBeenCalled();
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(result.current.running.size).toBe(0);
    expect(result.current.problems.size).toBe(0);
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("does not attach a still-pending status read after a later snapshot drops that job", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({ status: "running" });
    const first = pendingJobReply();
    api.getSyncJob.mockReturnValueOnce(first.promise);

    act(() => void observePodSync("cap-1", "job-1", api));
    await act(() => observePodSync("cap-1", undefined, api));
    await act(() => first.resolve(job({ status: "running" })));

    expect(result.current.running.has("cap-1")).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(api.getSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
  });

  it("retries confirmation after a dropped initial status read", async () => {
    const ended = vi.fn();
    const { result } = renderHook(() => usePodSyncs(ended));
    const api = client({ status: "running" });
    api.getSyncJob
      .mockRejectedValueOnce(new TypeError("fixture connection interrupted"))
      .mockResolvedValueOnce(job({ status: "running" }))
      .mockResolvedValueOnce(job({ status: "succeeded" }));

    await act(async () => {
      void observePodSync("cap-1", "job-1", api);
    });
    expect(result.current.running.has("cap-1")).toBe(false);
    expect(api.getSyncJob).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(result.current.running.get("cap-1")).toBe("job-1");
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(result.current.running.has("cap-1")).toBe(false);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("waits for the pending read before scheduling another and stops after the terminal answer", async () => {
    const ended = vi.fn();
    const { result } = renderHook(() => usePodSyncs(ended));
    const api = client({ status: "running" });
    const first = pendingJobReply();
    api.getSyncJob
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(job({ status: "succeeded" }));

    act(() => void startPodSync("cap-1", AUTH_REF, api));
    await act(() => vi.advanceTimersByTimeAsync(4_500));
    expect(api.getSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
    expect(result.current.running.has("cap-1")).toBe(true);

    await act(() => first.resolve(job({ status: "running" })));
    await act(() => vi.advanceTimersByTimeAsync(1_499));
    expect(api.getSyncJob).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(api.getSyncJob).toHaveBeenCalledTimes(2);
    expect(result.current.running.has("cap-1")).toBe(false);
    await act(() => vi.advanceTimersByTimeAsync(4_500));
    expect(api.getSyncJob).toHaveBeenCalledTimes(2);
    expect(ended).toHaveBeenCalledOnce();
  });

  it("keeps following when an answer does not arrive, and stops when the job is unknown", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({ status: "running" });
    const gone = new ApiError("SYNC_JOB_NOT_FOUND", "gone", 404);
    api.getSyncJob
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(gone);

    act(() => void startPodSync("cap-1", AUTH_REF, api));
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(result.current.running.has("cap-1")).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(result.current.running.size).toBe(0);
    expect(result.current.problems.get("cap-1")).toEqual({ kind: "status-unavailable" });
    expect(api.startSync).toHaveBeenCalledTimes(1);
    // The dropped answer and the unknown job are each told.
    expect(diagnostics).toHaveBeenCalledTimes(2);
    expect(diagnostics.mock.calls[0]?.[0]).toContain("Knowledge Pod sync status is unavailable.");
  });

  it("reports an unexpected start refusal with its correlation and does not poll a job", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({});
    const refused = new ApiError("INTERNAL", "Fixture sync refusal", 500);
    api.startSync.mockRejectedValue(refused);
    await act(() => startPodSync("cap-1", AUTH_REF, api));
    expect(api.getSyncJob).not.toHaveBeenCalled();
    expect(result.current.problems.get("cap-1")).toEqual({ kind: "refused", error: refused });
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith(
      "Knowledge Pod sync failed.",
      expect.objectContaining({ correlationId: expect.any(String) }),
    );
  });

  it("allows one Pause request only after the sync has an admitted job id", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({ status: "running" });
    const cancelSyncJob = vi
      .fn<AtlassianConnectorsClient["cancelSyncJob"]>()
      .mockResolvedValue(job({ status: "cancelled" }));
    api.getSyncJob.mockResolvedValue(job({ status: "cancelled" }));
    const cancel = { cancelSyncJob };
    act(() => {
      void startPodSync("cap-1", AUTH_REF, api);
      void pausePodSync("cap-1", cancel);
    });
    expect(cancelSyncJob).not.toHaveBeenCalled();
    await act(async () => Promise.resolve());
    await act(async () => {
      await Promise.all([pausePodSync("cap-1", cancel), pausePodSync("cap-1", cancel)]);
    });
    expect(cancelSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
    expect(result.current.pausing.has("cap-1")).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(result.current.pausing.has("cap-1")).toBe(false);
    expect(result.current.problems.get("cap-1")).toEqual({ kind: "paused" });
  });

  it("keeps the paused outcome when the terminal status arrives before a Pause reply fails", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({ status: "running" });
    const statusReply = pendingJobReply();
    const pauseReply = pendingJobReply();
    const cancelSyncJob = vi
      .fn<AtlassianConnectorsClient["cancelSyncJob"]>()
      .mockReturnValue(pauseReply.promise);
    api.getSyncJob.mockReturnValueOnce(statusReply.promise);
    let running!: Promise<void>;
    let pausing!: Promise<void>;

    act(() => {
      running = startPodSync("cap-1", AUTH_REF, api);
    });
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(api.getSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
    act(() => {
      pausing = pausePodSync("cap-1", { cancelSyncJob });
    });
    expect(cancelSyncJob).toHaveBeenCalledExactlyOnceWith("job-1");
    expect(result.current.pausing.has("cap-1")).toBe(true);

    await act(async () => {
      statusReply.resolve(job({ status: "cancelled" }));
      await Promise.resolve();
      pauseReply.reject(new Error("fixture Pause reply failed"));
      await Promise.all([running, pausing]);
    });

    expect(result.current.pausing.has("cap-1")).toBe(false);
    expect(result.current.problems.get("cap-1")).toEqual({ kind: "paused" });
  });

  it.each([
    [{ status: "succeeded" }, undefined],
    [{ status: "cancelled" }, undefined],
    [
      { status: "failed", failureReason: "auth-failed" },
      { kind: "failed", reasons: ["auth-failed"] },
    ],
    [
      { status: "partial", failureReasons: ["timeout", "unavailable"] },
      { kind: "incomplete", reasons: ["timeout", "unavailable"] },
    ],
  ])("leaves for %o the problem %o", async (end, problem) => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    await act(() => startPodSync("cap-1", AUTH_REF, client(end)));
    expect(result.current.problems.get("cap-1")).toEqual(problem);
  });

  it.each([
    ["SYNC_ALREADY_RUNNING", 409, "already-running"],
    ["CREDENTIAL_NOT_FOUND", 404, "no-connection"],
  ])("reads %s as a state, not as a failure", async (code, status, kind) => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({});
    api.startSync.mockRejectedValue(new ApiError(code, "server sentence", status));
    await act(() => startPodSync("cap-1", AUTH_REF, api));
    expect(result.current.problems.get("cap-1")).toEqual({ kind });
    expect(diagnostics).not.toHaveBeenCalled();
  });

  it("drops a problem when it is closed and when the pod is synced again", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const failed = client({ status: "failed", failureReason: "timeout" });
    await act(() => startPodSync("cap-1", AUTH_REF, failed));
    await act(() => startPodSync("cap-2", AUTH_REF, failed));
    act(() => dismissPodSyncProblem("cap-1"));
    expect([...result.current.problems.keys()]).toEqual(["cap-2"]);
    await act(() => startPodSync("cap-2", AUTH_REF, client({ status: "succeeded" })));
    expect(result.current.problems.size).toBe(0);
  });

  it("drops an old model refusal when the configuration changes with no pod mounted", async () => {
    const api = client({});
    api.startSync.mockRejectedValue(new ApiError("EMBEDDING_UNAVAILABLE", "server sentence", 409));
    const mounted = renderHook(() => usePodSyncs(vi.fn()));
    await act(() => startPodSync("cap-1", AUTH_REF, api));
    expect(mounted.result.current.problems.get("cap-1")).toEqual({ kind: "no-model" });
    mounted.unmount();

    notifyGatewayConfigUpdated();

    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    expect(result.current.problems.size).toBe(0);
  });

  it("ignores a model refusal that arrives after its configuration has changed", async () => {
    const { result } = renderHook(() => usePodSyncs(vi.fn()));
    const api = client({});
    let reject!: (error: Error) => void;
    api.startSync.mockReturnValue(
      new Promise((_resolve, refuse) => {
        reject = refuse;
      }),
    );
    act(() => void startPodSync("cap-1", AUTH_REF, api));
    expect(result.current.running.has("cap-1")).toBe(true);

    act(() => notifyGatewayConfigUpdated());
    await act(async () => {
      reject(new ApiError("EMBEDDING_UNAVAILABLE", "server sentence", 409));
    });

    expect(result.current.problems.size).toBe(0);
    expect(result.current.running.size).toBe(0);
    expect(result.current.ended).toBe(1);
    expect(api.startSync).toHaveBeenCalledOnce();
  });
});
