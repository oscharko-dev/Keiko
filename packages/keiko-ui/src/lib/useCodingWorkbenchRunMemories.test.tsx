import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";

import {
  RUN_MEMORIES_FRESH_MS,
  RUN_MEMORIES_READ_DEADLINE_MS,
  RUN_MEMORIES_RETRY_MS,
  RUN_MEMORIES_REVALIDATE_MS,
  runMemoriesRetryDelayMs,
  useCodingWorkbenchRunMemories,
} from "./useCodingWorkbenchRunMemories";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "./client-diagnostics";
import {
  reportCodingAppSessionUnpairedRead,
  settleCodingAppSessionUnpairedReport,
} from "./coding-app-session-client";
import { notifyMemoryVaultViewChange } from "./memory-vault-view-changes";

const fetchMock = vi.hoisted(() => vi.fn());
const pairingSettledMock = vi.hoisted(() => vi.fn());
const redemptions = vi.hoisted(() => ({ count: 0 }));

vi.mock("./coding-app-session-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./coding-app-session-client")>()),
  codingAppSessionPairingSettled: pairingSettledMock,
  useCodingAppSessionRedemptions: (): number => redemptions.count,
}));

vi.mock("./coding-workbench-runtime-api", () => ({
  fetchCodingWorkbenchRunMemories: fetchMock,
}));

const PRETTIER: CodingWorkbenchRunMemoryEntry = {
  memoryId: "mem-1",
  bodyExcerpt: "This repository formats with Prettier.",
  via: "start",
};
const RECALLED: CodingWorkbenchRunMemoryEntry = {
  memoryId: "mem-2",
  bodyExcerpt: "Releases are cut on Fridays.",
  via: "recall",
};

beforeEach(() => {
  fetchMock.mockReset();
  pairingSettledMock.mockReset();
  pairingSettledMock.mockResolvedValue(true);
  redemptions.count = 0;
});

afterEach(() => {
  resetClientDiagnosticWriter();
});

describe("useCodingWorkbenchRunMemories", () => {
  it("reads nothing without a run", () => {
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: undefined, refresh: undefined }),
    );
    expect(result.current.memories).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the run's memories and again when a recall settles, so it shows up", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    const { result, rerender } = renderHook(
      ({ refresh }: { readonly refresh: string }) =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh }),
      { initialProps: { refresh: "running|" } },
    );
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER, RECALLED] });
    rerender({ refresh: "running|call-1" });
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER, RECALLED]));
    expect(fetchMock).toHaveBeenCalledWith("run-1", expect.anything());
  });

  it("shows nothing for an unpaired window and drops the list when a read fails", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => {
      diagnostics.push(message);
    });
    fetchMock.mockResolvedValueOnce({ session: "unpaired" });
    const { result, rerender } = renderHook(
      ({ runId, refresh }: { readonly runId: string; readonly refresh: string }) =>
        useCodingWorkbenchRunMemories({ runId, refresh }),
      { initialProps: { runId: "run-1", refresh: "r1" } },
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(result.current.memories).toEqual([]);
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    rerender({ runId: "run-1", refresh: "r2" });
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    rerender({ runId: "run-1", refresh: "r3" });
    await waitFor(() => expect(diagnostics.join("\n")).toContain("run memories read failed"));
    // Text the server could not confirm again is not shown.
    expect(result.current.memories).toEqual([]);
    rerender({ runId: "run-2", refresh: "r3" });
    expect(result.current.memories).toEqual([]);
  });

  it("drops a settled run's list at once when a memory is forgotten, then reads it again", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER, RECALLED] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-settled", refresh: "r7" }),
    );
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER, RECALLED]));
    let answer: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    act(() => {
      notifyMemoryVaultViewChange({ kind: "removed", ids: [PRETTIER.memoryId] });
    });
    // The forgotten text is gone before the server answers, and the server decides what stays.
    expect(result.current.memories).toEqual([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    act(() => {
      answer({ session: "active", memories: [RECALLED] });
    });
    await waitFor(() => expect(result.current.memories).toEqual([RECALLED]));
  });

  it("drops the list when memory is switched off or the session is lost, then reads it again", async () => {
    fetchMock.mockResolvedValue({ session: "active", memories: [PRETTIER] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-settled", refresh: "r7" }),
    );
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    fetchMock.mockResolvedValue({ session: "active", memories: [] });
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    expect(result.current.memories).toEqual([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fetchMock.mockResolvedValue({ session: "active", memories: [PRETTIER] });
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    fetchMock.mockResolvedValue({ session: "unpaired" });
    act(() => {
      reportCodingAppSessionUnpairedRead();
    });
    expect(result.current.memories).toEqual([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(result.current.memories).toEqual([]);
    settleCodingAppSessionUnpairedReport();
  });

  it("hides the previous session's list at once when a new app session is established", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    const { result, rerender } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
    );
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    let answer: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    redemptions.count = 1;
    rerender();
    expect(result.current.memories).toEqual([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    act(() => {
      answer({ session: "active", memories: [RECALLED] });
    });
    await waitFor(() => expect(result.current.memories).toEqual([RECALLED]));
  });

  it("confirms a shown list again on a bounded interval, and only while one is shown", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
      );
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      // Another tab forgot the memory: nothing in this window says so but the next confirmation.
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS);
      });
      await vi.waitFor(() => expect(result.current.memories).toEqual([]));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS * 3);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // The line an unknown use shows is confirmed like a list, so it never expires from view.
  it("keeps confirming an unknown use, so its line stays shown", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue({ session: "active", memories: [], unavailable: true });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
      );
      await vi.waitFor(() => expect(result.current.unavailable).toBe(true));
      for (let pause = 0; pause < 3; pause += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS);
        });
      }
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(result.current.unavailable).toBe(true);
    } finally {
      fetchMock.mockReset();
      vi.useRealTimers();
    }
  });

  // A settled run gets no further refresh signal: a failed confirmation must not end the
  // disclosure for the rest of the session once the channel recovers.
  it("tries a failed read again after a bounded pause until the server confirms the list", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
      );
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      fetchMock.mockRejectedValueOnce(new Error("network down"));
      fetchMock.mockRejectedValueOnce(new Error("network down"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS);
      });
      // The excerpts stay cleared until the server confirms them again.
      await vi.waitFor(() => expect(result.current.memories).toEqual([]));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_RETRY_MS);
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.current.memories).toEqual([]);
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(runMemoriesRetryDelayMs(2));
      });
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  // A read that never answers must not keep an excerpt on screen: it ends at its deadline and
  // counts as unavailable, so the retry loop takes over.
  it("ends a stalled confirmation at its deadline, clears the list and retries", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
      );
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      fetchMock.mockReturnValueOnce(new Promise(() => undefined));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS);
      });
      expect(result.current.memories).toEqual([PRETTIER]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_READ_DEADLINE_MS);
      });
      expect(result.current.memories).toEqual([]);
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_RETRY_MS);
      });
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a stalled pairing at the deadline and reports it, then retries", async () => {
    vi.useFakeTimers();
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => {
      diagnostics.push(message);
    });
    try {
      pairingSettledMock.mockReturnValueOnce(new Promise(() => undefined));
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_READ_DEADLINE_MS);
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(diagnostics.join("\n")).toContain("run memories read failed");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_RETRY_MS);
      });
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports nothing for a read superseded by unmounting", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => {
      diagnostics.push(message);
    });
    fetchMock.mockReturnValueOnce(new Promise(() => undefined));
    const { unmount } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    unmount();
    await Promise.resolve();
    expect(diagnostics).toEqual([]);
  });

  // Pairing settles, then the view is superseded before the request would start: no request is
  // created with an aborted signal, so none can reject unhandled.
  it("starts no request once the read is superseded after pairing", async () => {
    const startedAborted: boolean[] = [];
    fetchMock.mockImplementation((_runId: string, init: { readonly signal: AbortSignal }) => {
      startedAborted.push(init.signal.aborted);
      return new Promise(() => undefined);
    });
    let settlePairing: (value: boolean) => void = () => undefined;
    pairingSettledMock.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        settlePairing = resolve;
      }),
    );
    const { unmount } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
    );
    await waitFor(() => expect(pairingSettledMock).toHaveBeenCalledTimes(1));
    settlePairing(true);
    await Promise.resolve();
    unmount();
    await Promise.resolve();
    await Promise.resolve();
    expect(startedAborted).not.toContain(true);
    fetchMock.mockReset();
  });

  it("enters the retry loop when the first read stalls", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockReturnValueOnce(new Promise(() => undefined));
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_READ_DEADLINE_MS);
      });
      expect(result.current.memories).toEqual([]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_RETRY_MS);
      });
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Reads superseded before they answer never confirm anything: the shown list expires a bounded
  // time after its last confirmation.
  it("stops showing a list its freshness window no longer covers", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      fetchMock.mockReturnValue(new Promise(() => undefined));
      const { result, rerender } = renderHook(
        ({ refresh }: { readonly refresh: string }) =>
          useCodingWorkbenchRunMemories({ runId: "run-1", refresh }),
        { initialProps: { refresh: "r0" } },
      );
      await vi.waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      const step = RUN_MEMORIES_READ_DEADLINE_MS / 2;
      for (let elapsed = 0; elapsed < RUN_MEMORIES_FRESH_MS - step; elapsed += step) {
        rerender({ refresh: `r${String(elapsed)}` });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(step);
        });
      }
      expect(result.current.memories).toEqual([PRETTIER]);
      rerender({ refresh: "last" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(step);
      });
      expect(result.current.memories).toEqual([]);
    } finally {
      fetchMock.mockReset();
      vi.useRealTimers();
    }
  });

  it("does not retry a confirmed empty list", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [] });
      renderHook(() => useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS * 3);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("doubles the retry pause up to the revalidation pause", () => {
    expect(runMemoriesRetryDelayMs(1)).toBe(RUN_MEMORIES_RETRY_MS);
    expect(runMemoriesRetryDelayMs(2)).toBe(RUN_MEMORIES_RETRY_MS * 2);
    expect(runMemoriesRetryDelayMs(3)).toBe(RUN_MEMORIES_RETRY_MS * 4);
    expect(runMemoriesRetryDelayMs(50)).toBe(RUN_MEMORIES_REVALIDATE_MS);
  });

  it("passes on that the server cut the run's list", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER], partial: true });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "running|" }),
    );
    await waitFor(() =>
      expect(result.current).toEqual({ memories: [PRETTIER], partial: true, unavailable: false }),
    );
  });

  it("passes on that the server no longer knows the run's memory use", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [], unavailable: true });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
    );
    await waitFor(() =>
      expect(result.current).toEqual({ memories: [], partial: false, unavailable: true }),
    );
  });
});
