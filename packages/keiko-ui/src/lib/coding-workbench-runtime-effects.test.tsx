import { StrictMode, useCallback, useReducer, useState } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  codingWorkbenchStreamRunId,
  useCodingWorkbenchRuntimeStream,
  useCodingWorkbenchPairingEffect,
  useCodingWorkbenchSessionRenewalEffect,
  useCodingWorkbenchWorkspaceEffect,
  useCodingWorkbenchRuntimeRefreshEffects,
  POST_RUN_DESCRIPTION_POLL_MAX_MS,
  POST_RUN_DESCRIPTION_POLL_MS,
  RUNTIME_READINESS_RETRY_DELAYS_MS,
  awaitingPostRunDescription,
} from "./coding-workbench-runtime-effects";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  notifyCodingAppSessionChanged,
  notifyCodingAppSessionEstablished,
  redeemCodingAppSessionPairingNavigation,
  requestCodingAppSessionReinspection,
  type CodingAppSessionPairingSeams,
} from "./coding-app-session-client";
import { STREAMABLE_RUNTIME_STATES } from "./useCodingWorkbenchRuntime";
import {
  codingWorkbenchRuntimeReducer,
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeState,
} from "./coding-workbench-live-state";
import {
  GATEWAY_CONFIG_UPDATED_EVENT,
  GATEWAY_MODEL_READINESS_UPDATED_EVENT,
} from "@/app/components/desktop/widgets/shared/gatewaySetupBus";
import {
  admitDirectBrowserStream,
  resetBrowserStreamCapacityForTests,
  STREAM_WAITING_THRESHOLD_MS,
} from "./browser-stream-capacity";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "./client-diagnostics";
import { createOriginLocksFixture } from "../test-utils/origin-locks-fixture";
import { serveWorkbenchStreamConnections } from "../test-utils/workbench-stream-connection-fixture";
import { resetWorkbenchStreamMultiplexerForTests } from "./workbench-stream-multiplexer";
import { fetchCodingWorkbenchSidecarGatewayProfile } from "./coding-workbench-provider-api";

// This suite drives the document-local admission path: the stream opens synchronously. Origin-wide
// admission through Web Locks is pinned in browser-stream-capacity.test.ts.
beforeEach(() => {
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
});

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

const manifestAccessMock = vi.hoisted(() => vi.fn());
vi.mock("./workspace-manifest-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workspace-manifest-api")>();
  return { ...actual, fetchWorkspaceManifestAccess: manifestAccessMock };
});

describe("codingWorkbenchStreamRunId", () => {
  // #2386 regression: pausing must NOT tear down the run's event stream. With "paused" missing
  // from the streamable set, Pause silently closed the EventSource and the follow-up's
  // task-submitted event (and any later question signal) never reached the timeline.
  it("keeps the stream attached across the paused state", () => {
    const stateFor = (state: string): CodingWorkbenchRuntimeState =>
      ({
        run: { status: "ready", value: { runId: "run-1", state }, error: null },
      }) as unknown as CodingWorkbenchRuntimeState;
    expect(codingWorkbenchStreamRunId(stateFor("running"), STREAMABLE_RUNTIME_STATES)).toBe(
      "run-1",
    );
    expect(codingWorkbenchStreamRunId(stateFor("paused"), STREAMABLE_RUNTIME_STATES)).toBe("run-1");
    expect(
      codingWorkbenchStreamRunId(stateFor("cancelled"), STREAMABLE_RUNTIME_STATES),
    ).toBeUndefined();
  });
});

// A launcher re-pair that arrives without a page load (F65): a fragment, and a pair endpoint that
// acknowledges it.
const REPAIR_SEAMS: CodingAppSessionPairingSeams = {
  readFragment: (): string =>
    encodeCodingAppSessionPairingFragment({
      requestId: "req_re-pair",
      issuedAtMs: 1,
      claim: "e".repeat(64),
    }),
  stripFragment: (): void => undefined,
  postPairing: (): Promise<unknown> => Promise.resolve({ schemaVersion: "1" }),
};

describe("useCodingWorkbenchPairingEffect (release-audit F-08/RG-12)", () => {
  it("projects the honest workspaces session answer into the pairing dimension", async () => {
    manifestAccessMock.mockResolvedValue({ session: "unpaired", manifests: [] });
    const dispatch = vi.fn();
    renderHook(() => {
      useCodingWorkbenchPairingEffect(dispatch);
    });
    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({ kind: "pairing-set", pairing: "unpaired" });
    });
  });

  it("resolves the dimension again after a re-pair without a page load (F65)", async () => {
    manifestAccessMock
      .mockResolvedValueOnce({ session: "unpaired", manifests: [] })
      .mockResolvedValue({ session: "paired", manifests: [] });
    const dispatch = vi.fn();
    renderHook(() => {
      useCodingWorkbenchPairingEffect(dispatch);
    });
    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({ kind: "pairing-set", pairing: "unpaired" });
    });

    await act(async () => {
      await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
    });

    await waitFor(() => {
      expect(dispatch).toHaveBeenLastCalledWith({ kind: "pairing-set", pairing: "paired" });
    });
  });

  it("stays fail-closed on unknown when the workspaces read cannot answer", async () => {
    manifestAccessMock.mockRejectedValue(new Error("redacted transport failure"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dispatch = vi.fn();
    renderHook(() => {
      useCodingWorkbenchPairingEffect(dispatch);
    });
    await waitFor(() => {
      expect(dispatch).toHaveBeenCalledWith({ kind: "pairing-set", pairing: "unknown" });
    });
    // A BFF or validation outage must stay diagnosable rather than look like an initial boot.
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  // #4630: after the machine slept, one failed read left "still checking whether this session is
  // paired" on screen for good. The read is repeated, bounded, and stops at the first answer.
  it("reads the pairing again after a failed read and stops once it is answered", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      manifestAccessMock.mockReset();
      manifestAccessMock
        .mockRejectedValueOnce(new Error("redacted transport failure"))
        .mockResolvedValue({ session: "paired", manifests: [] });
      const dispatch = vi.fn();
      const { unmount } = renderHook(() => useCodingWorkbenchPairingEffect(dispatch));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(dispatch).toHaveBeenLastCalledWith({ kind: "pairing-set", pairing: "unknown" });
      await act(() => vi.advanceTimersByTimeAsync(RUNTIME_READINESS_RETRY_DELAYS_MS[0]!));
      expect(dispatch).toHaveBeenLastCalledWith({ kind: "pairing-set", pairing: "paired" });
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(manifestAccessMock).toHaveBeenCalledTimes(2);
      unmount();

      manifestAccessMock.mockReset().mockRejectedValue(new Error("redacted transport failure"));
      const failing = renderHook(() => useCodingWorkbenchPairingEffect(dispatch));
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(manifestAccessMock).toHaveBeenCalledTimes(
        RUNTIME_READINESS_RETRY_DELAYS_MS.length + 1,
      );
      expect(dispatch).toHaveBeenLastCalledWith({ kind: "pairing-set", pairing: "failed" });
      manifestAccessMock.mockResolvedValueOnce({ session: "paired", manifests: [] });
      act(() => requestCodingAppSessionReinspection());
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(dispatch).toHaveBeenLastCalledWith({ kind: "pairing-set", pairing: "paired" });
      failing.unmount();

      manifestAccessMock.mockClear();
      const left = renderHook(() => useCodingWorkbenchPairingEffect(dispatch));
      await act(() => vi.advanceTimersByTimeAsync(0));
      left.unmount();
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(manifestAccessMock).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  // #2843 review: both cleanup guards. A settled read after unmount must dispatch nothing, or a
  // late answer would revive the pairing dimension of a destroyed workbench.
  it.each(["resolve", "reject"] as const)(
    "dispatches nothing when the workspaces read %ss after unmount",
    async (settle) => {
      let settleRead: () => void = () => undefined;
      manifestAccessMock.mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            settleRead =
              settle === "resolve"
                ? (): void => resolve({ session: "paired", manifests: [] })
                : (): void => reject(new Error("redacted transport failure"));
          }),
      );
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const dispatch = vi.fn();
      const { unmount } = renderHook(() => {
        useCodingWorkbenchPairingEffect(dispatch);
      });

      unmount();
      settleRead();
      await Promise.resolve();
      await Promise.resolve();

      expect(dispatch).not.toHaveBeenCalled();
      warn.mockRestore();
    },
  );
});

describe("useCodingWorkbenchWorkspaceEffect", () => {
  it("projects a workspace load error as a retryable resource failure", () => {
    const dispatch = vi.fn();
    renderHook(() => {
      useCodingWorkbenchWorkspaceEffect({
        activeBinding: null,
        activeInstance: null,
        error: "workspace offline",
        loading: false,
        switching: false,
        dispatch,
      });
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({
      kind: "resource-failed",
      resource: "workspace",
      status: "error",
      error: {
        code: "TASK_WORKSPACE_UNAVAILABLE",
        message: "workspace offline",
        retryable: true,
      },
    });
  });

  it("clears the workspace projection when no task workspace is bound", () => {
    const dispatch = vi.fn();
    renderHook(() => {
      useCodingWorkbenchWorkspaceEffect({
        activeBinding: null,
        activeInstance: null,
        error: null,
        loading: false,
        switching: false,
        dispatch,
      });
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ kind: "workspace-set", workspace: null });
  });

  it("reports a loading workspace before any binding truth exists", () => {
    const dispatch = vi.fn();
    renderHook(() => {
      useCodingWorkbenchWorkspaceEffect({
        activeBinding: null,
        activeInstance: null,
        error: null,
        loading: true,
        switching: false,
        dispatch,
      });
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ kind: "resource-loading", resource: "workspace" });
  });
});

describe("useCodingWorkbenchRuntimeRefreshEffects", () => {
  // U-37: an answer anchored to a live run is stale once that run has ended and is read again.
  it("re-reads an anchored readiness once the run is no longer active", () => {
    const refreshRuntime = vi.fn(async () => undefined);
    const stateFor = (runState: string, anchored: boolean): CodingWorkbenchRuntimeState => ({
      ...createInitialCodingWorkbenchRuntimeState(),
      runtime: {
        status: "ready",
        value: { liveRunAnchored: anchored ? true : undefined },
        error: null,
      } as never,
      run: { status: "ready", value: { runId: "run-1", state: runState }, error: null } as never,
    });
    const { rerender } = renderHook(
      ({ state }: { readonly state: CodingWorkbenchRuntimeState }) => {
        useCodingWorkbenchRuntimeRefreshEffects({
          state,
          refreshSource: vi.fn(async () => undefined),
          refreshRuntime,
          refreshRun: vi.fn(async () => undefined),
          intent: { current: { pickedModelId: null } },
        });
      },
      { initialProps: { state: stateFor("running", true) } },
    );
    refreshRuntime.mockClear();
    rerender({ state: stateFor("running", true) });
    expect(refreshRuntime).not.toHaveBeenCalled();
    rerender({ state: stateFor("succeeded", true) });
    expect(refreshRuntime).toHaveBeenCalledOnce();
    // The fresh answer is not anchored: nothing reads again.
    rerender({ state: stateFor("succeeded", false) });
    expect(refreshRuntime).toHaveBeenCalledOnce();
  });

  // Activity Log 2026-12-12: five open windows sent 2,863 readiness reads in 12 s. Their own runs had
  // ended while the server still answered with the posture of another live run, and each read cleared
  // the value that the next answer set again.
  it("spaces out its readiness reads while the answer stays anchored to another live run", async () => {
    vi.useFakeTimers();
    // One act per second, so React commits each answer before the next wait is due.
    const pass = async (seconds: number): Promise<void> => {
      for (let second = 0; second < seconds; second += 1) {
        await act(() => vi.advanceTimersByTimeAsync(1_000));
      }
    };
    try {
      let serverAnchored = true;
      let reads = 0;
      const refreshRun = vi.fn(async () => undefined);
      const { result } = renderHook(() => {
        const [runtime, setRuntime] = useState<{ status: string; value: unknown }>({
          status: "ready",
          value: { liveRunAnchored: true },
        });
        // As the real read does: loading drops the value, the answer sets it.
        const refreshRuntime = useCallback(async (): Promise<void> => {
          reads += 1;
          // A regression would otherwise never let this test end.
          if (reads > 200) return;
          setRuntime({ status: "loading", value: null });
          await Promise.resolve();
          setRuntime({
            status: "ready",
            value: { liveRunAnchored: serverAnchored ? true : undefined },
          });
        }, []);
        const refreshSource = useCallback(async () => undefined, []);
        useCodingWorkbenchRuntimeRefreshEffects({
          state: {
            ...createInitialCodingWorkbenchRuntimeState(),
            runtime: { ...runtime, error: null } as never,
            run: {
              status: "ready",
              value: { runId: "run-1", state: "succeeded" },
              error: null,
            } as never,
          },
          refreshSource,
          refreshRuntime,
          refreshRun,
          intent: { current: { pickedModelId: null } },
        });
        return runtime;
      });
      await pass(1);
      // The mount's own read and the one immediate re-read.
      expect(reads).toBe(2);
      refreshRun.mockClear();
      await pass(60);
      // 2 s, 8 s and 30 s after the previous answer, never faster.
      expect(reads).toBe(5);
      // The finished run stays on screen: nothing reads the other run in its place.
      expect(refreshRun).not.toHaveBeenCalled();
      // The other run ends: the next answer is current, and the reads end with it.
      serverAnchored = false;
      await pass(30);
      expect(reads).toBe(6);
      expect(result.current.value).toEqual({ liveRunAnchored: undefined });
      await pass(120);
      expect(reads).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });

  // U-37: every retry attempt, the recovery and the exhaustion leave closed, body-free evidence, and
  // a pending retry never fires after the window is gone.
  it("reports each readiness retry, the recovery and the exhaustion, and stops on unmount", () => {
    vi.useFakeTimers();
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      const refreshRuntime = vi.fn(async () => undefined);
      const withStatus = (status: "error" | "loading" | "ready"): CodingWorkbenchRuntimeState => ({
        ...createInitialCodingWorkbenchRuntimeState(),
        runtime: { status, value: null, error: null },
      });
      const { rerender, unmount } = renderHook(
        ({ state }: { readonly state: CodingWorkbenchRuntimeState }) => {
          useCodingWorkbenchRuntimeRefreshEffects({
            state,
            refreshSource: vi.fn(async () => undefined),
            refreshRuntime,
            refreshRun: vi.fn(async () => undefined),
            intent: { current: { pickedModelId: null } },
          });
        },
        { initialProps: { state: withStatus("error") } },
      );
      const reported = (): unknown[] =>
        writer.mock.calls.map(
          ([, meta]) =>
            (meta as { codingWorkbenchInteraction?: unknown } | undefined)
              ?.codingWorkbenchInteraction,
        );
      const delays = RUNTIME_READINESS_RETRY_DELAYS_MS;
      act(() => vi.advanceTimersByTime(delays[0] ?? 0));
      expect(reported()).toContainEqual({
        interaction: "runtime-readiness-retry",
        readinessRetryOutcome: "started",
        attempt: 1,
      });
      rerender({ state: withStatus("ready") });
      expect(reported()).toContainEqual({
        interaction: "runtime-readiness-retry",
        readinessRetryOutcome: "recovered",
        attempt: 1,
      });
      // A new failure streak runs to exhaustion.
      for (const delay of delays) {
        rerender({ state: withStatus("error") });
        act(() => vi.advanceTimersByTime(delay));
        rerender({ state: withStatus("loading") });
      }
      rerender({ state: withStatus("error") });
      expect(reported()).toContainEqual({
        interaction: "runtime-readiness-retry",
        readinessRetryOutcome: "exhausted",
        attempt: delays.length,
      });
      // Unmount while a retry is pending: it never fires.
      rerender({ state: withStatus("ready") });
      rerender({ state: withStatus("error") });
      const before = refreshRuntime.mock.calls.length;
      unmount();
      act(() => vi.advanceTimersByTime(10 * 60_000));
      expect(refreshRuntime.mock.calls).toHaveLength(before);
    } finally {
      resetClientDiagnosticWriter();
      vi.useRealTimers();
    }
  });

  // U-37: a failed readiness read stayed on screen for good because nothing re-read it, although
  // every later read of the same server succeeded.
  it("re-reads a failed runtime readiness with backoff, ends at success and gives up after the last delay", () => {
    vi.useFakeTimers();
    try {
      const refreshRuntime = vi.fn(async () => undefined);
      const failed = (status: "error" | "loading" | "ready"): CodingWorkbenchRuntimeState => ({
        ...createInitialCodingWorkbenchRuntimeState(),
        runtime: { status, value: null, error: null },
      });
      const { rerender } = renderHook(
        ({ state }: { readonly state: CodingWorkbenchRuntimeState }) => {
          useCodingWorkbenchRuntimeRefreshEffects({
            state,
            refreshSource: vi.fn(async () => undefined),
            refreshRuntime,
            refreshRun: vi.fn(async () => undefined),
            intent: { current: { pickedModelId: null } },
          });
        },
        { initialProps: { state: failed("error") } },
      );
      refreshRuntime.mockClear();
      const [first = 0, second = 0] = RUNTIME_READINESS_RETRY_DELAYS_MS;
      act(() => vi.advanceTimersByTime(first - 1));
      expect(refreshRuntime).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(1));
      expect(refreshRuntime).toHaveBeenCalledOnce();
      // The retry fails again: the next, longer delay applies.
      rerender({ state: failed("loading") });
      rerender({ state: failed("error") });
      act(() => vi.advanceTimersByTime(second - 1));
      expect(refreshRuntime).toHaveBeenCalledOnce();
      act(() => vi.advanceTimersByTime(1));
      expect(refreshRuntime).toHaveBeenCalledTimes(2);
      // A success ends it.
      rerender({ state: failed("ready") });
      act(() => vi.advanceTimersByTime(10 * 60_000));
      expect(refreshRuntime).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
  // A later refresh the person started (a mode change) that fails again earns its own retries, and
  // an exhausted streak is reported once, not on every effect re-run.
  it("retries a failure that follows a person-started refresh and reports exhaustion once", () => {
    vi.useFakeTimers();
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      const refreshRuntime = vi.fn(async () => undefined);
      const withStatus = (status: "error" | "loading" | "ready"): CodingWorkbenchRuntimeState => ({
        ...createInitialCodingWorkbenchRuntimeState(),
        runtime: { status, value: null, error: null },
      });
      const { rerender } = renderHook(
        ({
          state,
          refresh,
        }: {
          readonly state: CodingWorkbenchRuntimeState;
          readonly refresh: () => Promise<void>;
        }) => {
          useCodingWorkbenchRuntimeRefreshEffects({
            state,
            refreshSource: vi.fn(async () => undefined),
            refreshRuntime: refresh,
            refreshRun: vi.fn(async () => undefined),
            intent: { current: { pickedModelId: null } },
          });
        },
        { initialProps: { state: withStatus("error"), refresh: refreshRuntime } },
      );
      const outcomes = (): unknown[] =>
        writer.mock.calls
          .map(
            ([, meta]) =>
              (meta as { codingWorkbenchInteraction?: { readinessRetryOutcome?: string } })
                .codingWorkbenchInteraction?.readinessRetryOutcome,
          )
          .filter((outcome) => outcome !== undefined);
      for (const delay of RUNTIME_READINESS_RETRY_DELAYS_MS) {
        act(() => vi.advanceTimersByTime(delay));
        rerender({ state: withStatus("loading"), refresh: refreshRuntime });
        rerender({ state: withStatus("error"), refresh: refreshRuntime });
      }
      // The effect runs again (a new refresh callback) while exhausted: still one exhaustion line.
      rerender({ state: withStatus("error"), refresh: vi.fn(async () => undefined) });
      expect(outcomes().filter((outcome) => outcome === "exhausted")).toHaveLength(1);
      // The person changes the mode: a refresh the retry did not start, and it fails.
      rerender({ state: withStatus("loading"), refresh: refreshRuntime });
      rerender({ state: withStatus("error"), refresh: refreshRuntime });
      refreshRuntime.mockClear();
      act(() => vi.advanceTimersByTime(RUNTIME_READINESS_RETRY_DELAYS_MS[0] ?? 0));
      expect(refreshRuntime).toHaveBeenCalledOnce();
    } finally {
      resetClientDiagnosticWriter();
      vi.useRealTimers();
    }
  });

  it("refreshes an open Workbench after a background catalog change without invalidating the catalog", () => {
    const refreshSource = vi.fn(async () => undefined);
    const refreshRuntime = vi.fn(async () => undefined);
    const { unmount } = renderHook(() =>
      useCodingWorkbenchRuntimeRefreshEffects({
        state: createInitialCodingWorkbenchRuntimeState(),
        refreshSource,
        refreshRuntime,
        refreshRun: vi.fn(async () => undefined),
        intent: { current: { pickedModelId: null } },
      }),
    );
    refreshSource.mockClear();
    refreshRuntime.mockClear();
    act(() => window.dispatchEvent(new Event("keiko:gateway-model-catalog-updated")));
    expect(refreshSource).toHaveBeenCalledExactlyOnceWith(true);
    expect(refreshRuntime).toHaveBeenCalledOnce();
    unmount();
    refreshSource.mockClear();
    act(() => window.dispatchEvent(new Event("keiko:gateway-model-catalog-updated")));
    expect(refreshSource).not.toHaveBeenCalled();
  });
  // U-45: Start is not the first place the person may learn the model is inactive. A start the server
  // refused as "model unavailable" re-reads the source, which also asks for the catalog, so the
  // in-place activation notice appears right after the refusal.
  // U-45: a page that stays open across a Keiko restart and is paired again in place (a fragment
  // navigation, no reload) holds a source that said "admitted" for a server whose models are all
  // inactive again (ADR-0171 D2). The new session re-reads source and runtime and asks for the
  // catalog once; a mount reads nothing extra.
  it("re-reads source, runtime and catalog once when a new app session is established in place", () => {
    const refreshSource = vi.fn(async () => undefined);
    const refreshRuntime = vi.fn(async () => undefined);
    const catalogRequested = vi.fn();
    window.addEventListener("keiko:gateway-model-catalog-refresh-requested", catalogRequested);
    const intent = { current: { pickedModelId: null } };
    try {
      renderHook(() => {
        useCodingWorkbenchRuntimeRefreshEffects({
          state: createInitialCodingWorkbenchRuntimeState(),
          refreshSource,
          refreshRuntime,
          refreshRun: vi.fn(async () => undefined),
          intent,
        });
      });
      expect(refreshSource).toHaveBeenCalledOnce();
      expect(refreshRuntime).toHaveBeenCalledOnce();
      expect(catalogRequested).not.toHaveBeenCalled();
      act(() => notifyCodingAppSessionEstablished());
      expect(refreshSource).toHaveBeenCalledTimes(2);
      expect(refreshSource).toHaveBeenLastCalledWith(false, undefined, "use");
      expect(refreshRuntime).toHaveBeenCalledTimes(2);
      expect(catalogRequested).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener("keiko:gateway-model-catalog-refresh-requested", catalogRequested);
    }
  });

  it("re-reads the source once per start refused as model-unavailable", () => {
    const refreshSource = vi.fn(async () => undefined);
    const initial = createInitialCodingWorkbenchRuntimeState();
    const intent = { current: { pickedModelId: null } };
    const refused = (message: string, reason?: "model-verification-pending"): never =>
      ({
        ...initial,
        mutation: {
          status: "error",
          kind: "start",
          requestId: "r",
          error: {
            code: "CODING_RUNTIME_MODEL_UNAVAILABLE",
            message,
            retryable: true,
            ...(reason === undefined ? {} : { modelRefusalReason: reason }),
          },
        },
      }) as never;
    const { rerender } = renderHook(
      ({ state }: { readonly state: CodingWorkbenchRuntimeState }) => {
        useCodingWorkbenchRuntimeRefreshEffects({
          state,
          refreshSource,
          refreshRuntime: vi.fn(async () => undefined),
          refreshRun: vi.fn(async () => undefined),
          intent,
        });
      },
      { initialProps: { state: initial } },
    );
    refreshSource.mockClear();
    rerender({ state: refused("not admitted") });
    expect(refreshSource).toHaveBeenCalledOnce();
    expect(refreshSource).toHaveBeenCalledWith(false, undefined, "use");
    // A model that is still being checked is not an inactive one: nothing to re-read.
    rerender({ state: refused("checking", "model-verification-pending") });
    expect(refreshSource).toHaveBeenCalledOnce();
  });

  // Customer 1.3.4: the source describes the model chosen in the picker, so choosing another model
  // reads its profile again (the server then checks exactly that model).
  it("re-reads the source when the picker selects another model", () => {
    const refreshSource = vi.fn(async () => undefined);
    const initial = createInitialCodingWorkbenchRuntimeState();
    const intent = { current: { pickedModelId: null } };
    const { rerender } = renderHook(
      ({ state }: { readonly state: CodingWorkbenchRuntimeState }) => {
        useCodingWorkbenchRuntimeRefreshEffects({
          state,
          refreshSource,
          refreshRuntime: vi.fn(async () => undefined),
          refreshRun: vi.fn(async () => undefined),
          intent,
        });
      },
      { initialProps: { state: initial } },
    );
    expect(refreshSource).toHaveBeenCalledOnce();
    rerender({ state: { ...initial, selectedModelId: "gpt-coding" } });
    expect(refreshSource).toHaveBeenCalledTimes(2);
    rerender({ state: { ...initial, selectedModelId: "gpt-coding", reasoningEffort: "high" } });
    expect(refreshSource).toHaveBeenCalledTimes(2);
    rerender({ state: { ...initial, selectedModelId: "sonnet-coding" } });
    expect(refreshSource).toHaveBeenCalledTimes(3);
  });

  // #4351: only the person's own pick is an explicit check. A model adopted from a run, a changed
  // runtime preference and a double run of the effect read passively (`check=use`).
  it("reads with check=use unless the selected model is the one the person just picked", () => {
    const refreshSource = vi.fn(async () => undefined);
    const intent = { current: { pickedModelId: null as string | null } };
    const initial = createInitialCodingWorkbenchRuntimeState();
    const { rerender } = renderHook(
      ({ state }: { readonly state: CodingWorkbenchRuntimeState }) => {
        useCodingWorkbenchRuntimeRefreshEffects({
          state,
          refreshSource,
          refreshRuntime: vi.fn(async () => undefined),
          refreshRun: vi.fn(async () => undefined),
          intent,
        });
      },
      { initialProps: { state: initial } },
    );
    expect(refreshSource).toHaveBeenLastCalledWith(false, undefined, "use");
    // A model adopted from a run changes the selection without a pick.
    rerender({ state: { ...initial, selectedModelId: "adopted-model" } });
    expect(refreshSource).toHaveBeenLastCalledWith(false, undefined, "use");
    // A changed runtime preference is not a pick either.
    rerender({
      state: {
        ...initial,
        selectedModelId: "adopted-model",
        runtimePreference: "codex-subscription",
      },
    });
    expect(refreshSource).toHaveBeenLastCalledWith(false, undefined, "use");
    // The person's pick is the one explicit check, and only once.
    intent.current.pickedModelId = "picked-model";
    rerender({ state: { ...initial, selectedModelId: "picked-model" } });
    expect(refreshSource).toHaveBeenLastCalledWith(false, undefined, true);
    expect(intent.current.pickedModelId).toBeNull();
  });

  it("asks for no explicit check when React runs the effect twice", () => {
    const refreshSource = vi.fn(
      async (_a?: boolean, _b?: string, _c?: boolean | "use"): Promise<void> => undefined,
    );
    renderHook(
      () => {
        useCodingWorkbenchRuntimeRefreshEffects({
          state: createInitialCodingWorkbenchRuntimeState(),
          refreshSource,
          refreshRuntime: vi.fn(async () => undefined),
          refreshRun: vi.fn(async () => undefined),
          intent: { current: { pickedModelId: null } },
        });
      },
      { wrapper: StrictMode },
    );
    expect(refreshSource.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of refreshSource.mock.calls) expect(call[2]).toBe("use");
  });

  // Settings replaces the gateway configuration and records readiness verdicts without this
  // window knowing; the source stayed "unavailable" after tool calling had just been verified
  // until a reload (workbench end-to-end run, 2026-09-03).
  it("re-reads the source and the runtime posture when Settings announces a gateway change", async () => {
    const refreshRuntime = vi.fn(() => Promise.resolve());
    const refreshSource = vi.fn(() => Promise.resolve());
    const refreshRun = vi.fn(() => Promise.resolve());
    const { unmount } = renderHook(() => {
      useCodingWorkbenchRuntimeRefreshEffects({
        state: createInitialCodingWorkbenchRuntimeState(),
        refreshRuntime,
        refreshSource,
        refreshRun,
        intent: { current: { pickedModelId: null } },
      });
    });
    await waitFor(() => {
      expect(refreshSource).toHaveBeenCalledTimes(1);
    });

    window.dispatchEvent(new CustomEvent(GATEWAY_MODEL_READINESS_UPDATED_EVENT));
    window.dispatchEvent(new CustomEvent(GATEWAY_CONFIG_UPDATED_EVENT));

    await waitFor(() => {
      expect(refreshSource).toHaveBeenCalledTimes(3);
      expect(refreshRuntime).toHaveBeenCalledTimes(3);
    });
    unmount();
    window.dispatchEvent(new CustomEvent(GATEWAY_CONFIG_UPDATED_EVENT));
    expect(refreshSource).toHaveBeenCalledTimes(3);
  });

  it("keeps an unverified source read-only without recursive runtime refresh", async () => {
    window.dispatchEvent(new CustomEvent(GATEWAY_CONFIG_UPDATED_EVENT));
    const unavailable = { status: "unavailable", reason: "no-tool-calling" };
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(unavailable));
    vi.stubGlobal("fetch", fetchMock);
    const refreshSource = vi.fn(async (): Promise<void> => {
      await fetchCodingWorkbenchSidecarGatewayProfile();
    });
    const { unmount } = renderHook(() => {
      useCodingWorkbenchRuntimeRefreshEffects({
        intent: { current: { pickedModelId: null } },
        state: createInitialCodingWorkbenchRuntimeState(),
        refreshRuntime: vi.fn(() => Promise.resolve()),
        refreshSource,
        refreshRun: vi.fn(() => Promise.resolve()),
      });
    });

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(refreshSource).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/coding-sidecar/gateway/profile",
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(fetchMock.mock.calls.filter(([path]) => path === "/api/gateway/readiness")).toHaveLength(
      0,
    );
    unmount();
    vi.unstubAllGlobals();
    window.dispatchEvent(new CustomEvent(GATEWAY_CONFIG_UPDATED_EVENT));
  });
});

it("quietly re-reads an ended run a few times until its programs are proven to be gone", async () => {
  vi.useFakeTimers();
  try {
    const refreshRun = vi.fn<(quiet?: boolean) => Promise<void>>().mockResolvedValue(undefined);
    const refresh = vi.fn(() => Promise.resolve());
    const ended = (processEnd?: "unconfirmed"): CodingWorkbenchRuntimeState => ({
      ...createInitialCodingWorkbenchRuntimeState(),
      run: {
        status: "ready",
        error: null,
        value: {
          schemaVersion: "1",
          runId: "run-1",
          state: "succeeded",
          revision: 1,
          updatedAt: "2026-07-13T12:00:00.000Z",
          ...(processEnd === undefined ? {} : { processEnd }),
        },
      },
    });
    const { rerender, unmount } = renderHook(
      (state: CodingWorkbenchRuntimeState) =>
        useCodingWorkbenchRuntimeRefreshEffects({
          state,
          intent: { current: { pickedModelId: null } },
          refreshRun,
          refreshSource: refresh,
          refreshRuntime: refresh,
        }),
      { initialProps: ended("unconfirmed") },
    );
    refreshRun.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(refreshRun).toHaveBeenCalledExactlyOnceWith(true);
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(refreshRun).toHaveBeenCalledTimes(3);

    rerender(ended());
    rerender(ended("unconfirmed"));
    rerender(ended());
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expect(refreshRun).toHaveBeenCalledTimes(3);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

// ADR-0043 D21: a start the person has not answered for has no run to find.
it("reads no run while a start waits for the person's answer, and reads again after it", async () => {
  vi.useFakeTimers();
  try {
    const refreshRun = vi.fn<(quiet?: boolean) => Promise<void>>().mockResolvedValue(undefined);
    const refresh = vi.fn(() => Promise.resolve());
    const initial = createInitialCodingWorkbenchRuntimeState();
    const pending = codingWorkbenchRuntimeReducer(initial, {
      kind: "mutation-start",
      mutation: "start",
      requestId: "request-1",
    });
    const held = codingWorkbenchRuntimeReducer(pending, {
      kind: "mutation-unprotected",
      requestId: "request-1",
      reason: "blocked",
    });
    const { rerender, unmount } = renderHook(
      (state: CodingWorkbenchRuntimeState) =>
        useCodingWorkbenchRuntimeRefreshEffects({
          state,
          intent: { current: { pickedModelId: null } },
          refreshRun,
          refreshSource: refresh,
          refreshRuntime: refresh,
        }),
      { initialProps: held },
    );
    refreshRun.mockClear();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(refreshRun).not.toHaveBeenCalled();
    rerender(
      codingWorkbenchRuntimeReducer(held, { kind: "mutation-unprotected", requestId: "request-1" }),
    );
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(refreshRun).toHaveBeenCalledExactlyOnceWith(true);
    unmount();
  } finally {
    vi.useRealTimers();
  }
});

// #3390: the description job is dispatched AT the terminal transition and generates a few seconds
// later -- after the run's event stream (live states only) has delivered its last re-snapshot. The
// card an operator was watching kept the pre-generation state for good while a freshly opened
// window showed "Review exact draft" at once (rehearsal run-04). The settled run is re-read, on a
// bounded cadence, exactly while that generation is pending.
describe("post-run description refresh (#3390)", () => {
  const settled = (overrides: Record<string, unknown> = {}): CodingWorkbenchRuntimeState =>
    ({
      mutation: createInitialCodingWorkbenchRuntimeState().mutation,
      runtime: { status: "ready", value: null, error: null },
      run: {
        status: "ready",
        value: {
          runId: "run-1",
          state: "succeeded",
          draftDelivery: { phase: "draft-created" },
          ...overrides,
        },
        error: null,
      },
    }) as unknown as CodingWorkbenchRuntimeState;

  it("is pending only for a succeeded run with a draft pull request and no description yet", () => {
    expect(awaitingPostRunDescription(settled().run.value)).toBe(true);
    expect(awaitingPostRunDescription(settled({ state: "running" }).run.value)).toBe(false);
    expect(
      awaitingPostRunDescription(settled({ draftDelivery: { phase: "pushed" } }).run.value),
    ).toBe(false);
    expect(
      awaitingPostRunDescription(
        settled({ descriptionStatus: { state: "current", reason: "generated" } }).run.value,
      ),
    ).toBe(false);
    expect(awaitingPostRunDescription(null)).toBe(false);
  });

  it("re-reads the settled run on the poll cadence until the description arrives, then stops", () => {
    vi.useFakeTimers();
    try {
      const refreshRun = vi.fn(() => Promise.resolve());
      const noop = vi.fn(() => Promise.resolve());
      const { rerender, unmount } = renderHook(
        ({ state }: { state: CodingWorkbenchRuntimeState }) => {
          useCodingWorkbenchRuntimeRefreshEffects({
            intent: { current: { pickedModelId: null } },
            state,
            refreshRuntime: noop,
            refreshSource: noop,
            refreshRun,
          });
        },
        { initialProps: { state: settled() } },
      );
      const mountReads = refreshRun.mock.calls.length;
      vi.advanceTimersByTime(POST_RUN_DESCRIPTION_POLL_MS * 3);
      expect(refreshRun.mock.calls.length - mountReads).toBe(3);

      rerender({
        state: settled({ descriptionStatus: { state: "current", reason: "generated" } }),
      });
      const afterArrival = refreshRun.mock.calls.length;
      vi.advanceTimersByTime(POST_RUN_DESCRIPTION_POLL_MS * 3);
      expect(refreshRun.mock.calls).toHaveLength(afterArrival);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after the bounded window so a job that never settles cannot poll forever", () => {
    vi.useFakeTimers();
    try {
      const refreshRun = vi.fn(() => Promise.resolve());
      const noop = vi.fn(() => Promise.resolve());
      const { unmount } = renderHook(() => {
        useCodingWorkbenchRuntimeRefreshEffects({
          intent: { current: { pickedModelId: null } },
          state: settled(),
          refreshRuntime: noop,
          refreshSource: noop,
          refreshRun,
        });
      });
      vi.advanceTimersByTime(POST_RUN_DESCRIPTION_POLL_MAX_MS);
      const atLimit = refreshRun.mock.calls.length;
      vi.advanceTimersByTime(POST_RUN_DESCRIPTION_POLL_MS * 5);
      expect(refreshRun.mock.calls).toHaveLength(atLimit);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });
});

it("forwards only the actual validated catalog parent into the profile refresh", () => {
  const refreshSource = vi.fn().mockResolvedValue(undefined);
  const refreshRuntime = vi.fn().mockResolvedValue(undefined);
  const { unmount } = renderHook(() =>
    useCodingWorkbenchRuntimeRefreshEffects({
      intent: { current: { pickedModelId: null } },
      state: createInitialCodingWorkbenchRuntimeState(),
      refreshSource,
      refreshRuntime,
      refreshRun: vi.fn().mockResolvedValue(undefined),
    }),
  );
  refreshSource.mockClear();
  act(() =>
    window.dispatchEvent(
      new CustomEvent("keiko:gateway-model-catalog-updated", {
        detail: { correlationId: "actual-catalog-123" },
      }),
    ),
  );
  expect(refreshSource).toHaveBeenCalledWith(true, "actual-catalog-123");
  unmount();
});

// Stability audit item 12: an interrupted EventSource that the browser is already reconnecting must
// not raise the assertive "event stream could not be refreshed" failure.
describe("useCodingWorkbenchRuntimeStream reconnect reporting", () => {
  function mountStream(): { readonly dispatch: ReturnType<typeof vi.fn> } {
    const dispatch = vi.fn();
    const stateRef = { current: createInitialCodingWorkbenchRuntimeState() };
    renderHook(() => {
      useCodingWorkbenchRuntimeStream({
        runId: "run-1",
        streamEpoch: 0,
        stateRef,
        refreshRun: () => Promise.resolve(),
        dispatch,
        setStreamEpoch: vi.fn(),
      });
    });
    return { dispatch };
  }

  it("projects a dropped connection as a reconnect status and a refused stream as a failure", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: createOriginLocksFixture(),
    });
    resetBrowserStreamCapacityForTests();
    const served = serveWorkbenchStreamConnections();
    const advance = async (ms: number): Promise<void> => {
      await act(async () => {
        for (let tick = 0; tick < 6; tick += 1) await Promise.resolve();
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    try {
      const { dispatch } = mountStream();
      await advance(0);
      served[0]?.send("run:run-1", ": open\n\n");
      await advance(0);
      served[0]?.drop();
      await advance(0);
      expect(dispatch).toHaveBeenCalledWith({ kind: "stream-reconnecting" });
      expect(dispatch).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: "resource-failed", resource: "stream" }),
      );

      await advance(1_000);
      served[1]?.end("run:run-1", { status: 404 });
      await advance(0);
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ kind: "resource-failed", resource: "stream" }),
      );
    } finally {
      resetWorkbenchStreamMultiplexerForTests();
      resetBrowserStreamCapacityForTests();
      Reflect.deleteProperty(navigator, "locks");
      vi.useRealTimers();
    }
  });
});

describe("useCodingWorkbenchRuntimeStream capacity wait reporting", () => {
  it("projects a long wait for a free connection as a status and clears it once admitted", async () => {
    vi.useFakeTimers();
    resetBrowserStreamCapacityForTests();
    serveWorkbenchStreamConnections();
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    try {
      const dispatch = vi.fn();
      const stateRef = { current: createInitialCodingWorkbenchRuntimeState() };
      renderHook(() => {
        useCodingWorkbenchRuntimeStream({
          runId: "run-1",
          streamEpoch: 0,
          stateRef,
          refreshRun: () => Promise.resolve(),
          dispatch,
          setStreamEpoch: vi.fn(),
        });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(STREAM_WAITING_THRESHOLD_MS);
      });
      expect(dispatch).toHaveBeenCalledWith({
        kind: "stream-capacity-waiting",
        waiting: true,
        heldElsewhere: false,
      });
      expect(dispatch).not.toHaveBeenCalledWith({
        kind: "stream-capacity-waiting",
        waiting: false,
        heldElsewhere: false,
      });
      held[0]?.release();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(dispatch).toHaveBeenCalledWith({
        kind: "stream-capacity-waiting",
        waiting: false,
        heldElsewhere: false,
      });
    } finally {
      held.forEach((admission) => admission.release());
      resetWorkbenchStreamMultiplexerForTests();
      resetBrowserStreamCapacityForTests();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe("useCodingWorkbenchSessionRenewalEffect", () => {
  function refusedWindow(): { readonly mutation: () => CodingWorkbenchRuntimeState["mutation"] } {
    const refused = codingWorkbenchRuntimeReducer(createInitialCodingWorkbenchRuntimeState(), {
      kind: "mutation-failed",
      error: {
        code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
        message: "redacted",
        retryable: false,
        correlationId: "corr-previous-session",
      },
    });
    const view = renderHook(() => {
      const [state, dispatch] = useReducer(codingWorkbenchRuntimeReducer, refused);
      useCodingWorkbenchSessionRenewalEffect(dispatch);
      return state;
    });
    return { mutation: () => view.result.current.mutation };
  }

  it("keeps a refusal while the same session is only inspected again", () => {
    const window_ = refusedWindow();
    act(() => requestCodingAppSessionReinspection());
    expect(window_.mutation()).toMatchObject({
      status: "error",
      error: { correlationId: "corr-previous-session" },
    });
  });

  it("keeps a refusal when a browser approval changes the session without a new one", () => {
    const window_ = refusedWindow();
    act(() => notifyCodingAppSessionChanged());
    expect(window_.mutation()).toMatchObject({
      status: "error",
      error: { correlationId: "corr-previous-session" },
    });
  });

  it("drops the refusal of the previous session once a new session arrives", async () => {
    const window_ = refusedWindow();
    act(() => notifyCodingAppSessionEstablished());
    await waitFor(() => expect(window_.mutation()).toMatchObject({ status: "idle", error: null }));
  });
});

describe("run status re-read on return to the window (U-14)", () => {
  it("reads quietly on focus, so what the window shows stays in place", () => {
    const refreshRun = vi.fn(() => Promise.resolve());
    const done = vi.fn(() => Promise.resolve());
    const state = createInitialCodingWorkbenchRuntimeState();
    renderHook(() => {
      useCodingWorkbenchRuntimeRefreshEffects({
        state,
        intent: { current: { pickedModelId: null } },
        refreshRuntime: done,
        refreshSource: done,
        refreshRun,
      });
    });
    refreshRun.mockClear();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(refreshRun.mock.calls).toEqual([[true]]);
  });
});
