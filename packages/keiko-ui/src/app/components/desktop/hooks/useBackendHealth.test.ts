import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchHealth, type HealthSnapshot } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { notePageServerVersion } from "@/lib/server-version-reload";
import { HEALTH_POLL_INTERVAL_MS, useBackendHealth } from "./useBackendHealth";

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  fetchHealth: vi.fn(),
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));
vi.mock("@/lib/server-version-reload", () => ({ notePageServerVersion: vi.fn() }));
const fetch = vi.mocked(fetchHealth);
const ready: HealthSnapshot = { status: "ok", version: "1.2.3" };

beforeEach(() => {
  vi.useFakeTimers();
  fetch.mockReset();
  fetch.mockResolvedValue(ready);
});
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe("useBackendHealth", () => {
  it("keeps polling without counting an aborted read as an outage", async () => {
    fetch.mockRejectedValueOnce(new DOMException("Navigation", "AbortError"));
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    expect(view.result.current.state).toBe("loading");
    expect(reportClientDiagnostic).not.toHaveBeenCalled();
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toEqual({ state: "loaded", health: ready });
  });

  // #4103 F1: the page remembers the server version it loaded with, so a re-pair after an upgrade
  // can tell that this tab still runs the previous build.
  it("hands every loaded server version to the page's version memory", async () => {
    renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    expect(notePageServerVersion).toHaveBeenCalledWith("1.2.3");
  });

  it("keeps a previously loaded snapshot through one failed poll followed by recovery", async () => {
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    const loaded = view.result.current;
    fetch.mockRejectedValueOnce(new TypeError("private-loopback-url"));
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toBe(loaded);
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toEqual({ state: "loaded", health: ready });
    expect(reportClientDiagnostic).toHaveBeenCalledOnce();
  });

  it("reports a credential custody value outside the closed states once, without the value", async () => {
    fetch.mockResolvedValue({ ...ready, credentialCustodyInvalid: true });
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current.state).toBe("loaded");
    expect(reportClientDiagnostic).toHaveBeenCalledOnce();
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] health credential custody failed validation",
      expect.objectContaining({ errorKind: "validation-failed" }),
    );
  });

  it("immediately joins a failed initial read and its report to the actual request and caught failure", async () => {
    const failure = new DOMException("private-provider-url", "TimeoutError");
    fetch.mockRejectedValue(failure);
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    const correlationId = fetch.mock.calls[0]?.[0];
    expect(correlationId).toEqual(expect.any(String));
    expect(view.result.current).toMatchObject({
      state: "unavailable",
      report: {
        correlationId,
        failure: {
          errorKind: "timeout",
          errorEvidence: { errorClass: "TimeoutError", frames: [], causeChain: [] },
          context: [],
        },
      },
    });
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      "[keiko] health read failed: TimeoutError",
      expect.objectContaining({ correlationId, errorKind: "timeout" }),
    );
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.stringify(view.result.current)).not.toContain("private-provider-url");
  });

  it("requires two consecutive failed reads after a loaded snapshot", async () => {
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    const loaded = view.result.current;
    fetch.mockRejectedValue(new TypeError("offline"));
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toBe(loaded);
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toMatchObject({
      state: "unavailable",
      report: { correlationId: fetch.mock.calls[1]?.[0] },
    });
    expect(reportClientDiagnostic).toHaveBeenCalledOnce();
  });

  it("keeps the same snapshot identity for unchanged successful and failed polls", async () => {
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    const loaded = view.result.current;
    fetch.mockResolvedValueOnce({ ...ready });
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toBe(loaded);
    fetch.mockRejectedValue(new TypeError("offline"));
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 2));
    const unavailable = view.result.current;
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toBe(unavailable);
  });

  it("polls once per interval and clears the timer on unmount", async () => {
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    expect(view.result.current).toEqual({ state: "loaded", health: ready });
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(fetch).toHaveBeenCalledTimes(2);
    view.unmount();
    await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("reports a failure once per streak and resumes after recovery", async () => {
    fetch.mockRejectedValue(new TypeError("private endpoint"));
    const view = renderHook(useBackendHealth);
    await act(async () => await Promise.resolve());
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toEqual({
      state: "unavailable",
      report: {
        correlationId: fetch.mock.calls[0]?.[0],
        failure: {
          errorKind: "unavailable",
          errorEvidence: { errorClass: "TypeError", frames: [], causeChain: [] },
          context: [],
        },
      },
    });
    expect(reportClientDiagnostic).toHaveBeenCalledOnce();
    expect(vi.mocked(reportClientDiagnostic).mock.calls[0]?.[0]).toBe(
      "[keiko] health read failed: TypeError",
    );
    expect(vi.mocked(reportClientDiagnostic).mock.calls[0]?.[0]).not.toContain("private endpoint");
    fetch.mockResolvedValueOnce(ready);
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(view.result.current).toEqual({ state: "loaded", health: ready });
    await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(2);
  });

  it("does not publish a late failure after the workspace has unmounted", async () => {
    let rejectPending: ((error: unknown) => void) | undefined;
    fetch.mockReturnValueOnce(
      new Promise<HealthSnapshot>((_resolve, reject) => {
        rejectPending = reject;
      }),
    );
    const view = renderHook(useBackendHealth);
    view.unmount();
    await act(async () => {
      rejectPending?.(new TypeError("offline"));
      await Promise.resolve();
    });
    expect(reportClientDiagnostic).not.toHaveBeenCalled();
  });
});

it("reports invalid diagnostics once without discarding the installed version", async () => {
  fetch.mockResolvedValue({ ...ready, diagnosticsInvalid: true });
  const view = renderHook(useBackendHealth);
  await act(async () => await Promise.resolve());
  await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
  expect(view.result.current).toEqual({
    state: "loaded",
    health: { ...ready, diagnosticsInvalid: true },
    report: {
      correlationId: fetch.mock.calls[0]?.[0],
      failure: {
        errorKind: "validation-failed",
        context: [],
      },
    },
  });
  expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
    "[keiko] health diagnostics failed validation",
    {
      correlationId: fetch.mock.calls[0]?.[0],
      errorKind: "validation-failed",
      healthDiagnosticsInvalidReason: "snapshot-shape",
    },
  );
});

it("shows verified degraded readiness immediately without inventing an exception", async () => {
  const health: HealthSnapshot = {
    ...ready,
    diagnostics: {
      readiness: "degraded",
      reasons: ["sink-unwritable"],
      writer: "production-file",
      lostEvents: 1,
      retainedDiagnosticCount: 1,
      diagnosticCapacity: 32,
    },
  };
  fetch.mockResolvedValue(health);
  const view = renderHook(useBackendHealth);
  await act(async () => await Promise.resolve());
  expect(view.result.current).toEqual({
    state: "loaded",
    health,
    report: {},
  });
  fetch.mockResolvedValueOnce(ready);
  await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
  expect(view.result.current).toEqual({ state: "loaded", health: ready });
  await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
  expect(view.result.current).toEqual({
    state: "loaded",
    health,
    report: {},
  });
  expect(fetch.mock.calls[2]?.[0]).not.toBe(fetch.mock.calls[0]?.[0]);
  expect(reportClientDiagnostic).not.toHaveBeenCalled();
});

it("does not overlap health polls or allow an older response to replace a newer snapshot", async () => {
  let finish: ((value: HealthSnapshot) => void) | undefined;
  fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const view = renderHook(useBackendHealth);
  await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 2));
  expect(fetch).toHaveBeenCalledOnce();
  await act(async () => finish?.(ready));
  await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(view.result.current).toEqual({ state: "loaded", health: ready });
});

it("keeps invalid diagnostic evidence joined across a transient read failure until valid recovery", async () => {
  const invalid: HealthSnapshot = { ...ready, diagnosticsInvalid: true };
  fetch.mockResolvedValue(invalid);
  const view = renderHook(useBackendHealth);
  await act(async () => await Promise.resolve());
  const first = view.result.current;
  fetch.mockRejectedValueOnce(new TypeError("private transient endpoint"));
  await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 2));
  expect(view.result.current).toBe(first);
  const diagnostics = vi.mocked(reportClientDiagnostic).mock.calls;
  expect(diagnostics.filter((call) => call[1]?.errorKind === "validation-failed")).toHaveLength(1);
  expect(diagnostics[0]?.[1]?.correlationId).toBe(fetch.mock.calls[0]?.[0]);
  expect(diagnostics[1]?.[1]?.correlationId).toBe(fetch.mock.calls[1]?.[0]);
  expect(JSON.stringify(diagnostics)).not.toContain("private transient endpoint");
  fetch.mockResolvedValueOnce(ready);
  await act(async () => await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS * 2));
  expect(diagnostics.filter((call) => call[1]?.errorKind === "validation-failed")).toHaveLength(2);
  expect(view.result.current).toMatchObject({
    report: { correlationId: fetch.mock.calls[4]?.[0] },
  });
});
