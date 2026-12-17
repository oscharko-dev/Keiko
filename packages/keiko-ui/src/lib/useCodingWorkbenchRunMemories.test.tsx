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
    const { result, rerender } = renderHook(() =>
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
    await waitFor(() =>
      expect(result.current).toMatchObject({ memories: [], checking: false, unpaired: true }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
    settleCodingAppSessionUnpairedReport();
    fetchMock.mockResolvedValue({ session: "active", memories: [PRETTIER] });
    redemptions.count += 1;
    rerender();
    await waitFor(() =>
      expect(result.current).toMatchObject({
        memories: [PRETTIER],
        checking: false,
        unpaired: false,
      }),
    );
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
  // #4698 review: a settled run's unknown use is a stable status, not an excerpt to keep fresh.
  it("reads a settled run's unknown use again only on its signals, and keeps its line shown", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue({ session: "active", memories: [], unavailable: true });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "completed|" }),
      );
      await vi.waitFor(() => expect(result.current.unavailable).toBe(true));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_FRESH_MS * 3);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(result.current).toMatchObject({ unavailable: true, checking: false });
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

  it("counts a list's display window from the start of the read that confirmed it (#4698)", async () => {
    vi.useFakeTimers();
    try {
      let answer: (value: unknown) => void = () => undefined;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      fetchMock.mockReturnValue(new Promise(() => undefined));
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "r0" }),
      );
      const answeredAfter = RUN_MEMORIES_READ_DEADLINE_MS - 2_000;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(answeredAfter);
      });
      await act(async () => {
        answer({ session: "active", memories: [PRETTIER] });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.memories).toEqual([PRETTIER]);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_FRESH_MS - answeredAfter);
      });
      expect(result.current.memories).toEqual([]);
    } finally {
      fetchMock.mockReset();
      vi.useRealTimers();
    }
  });

  it("keeps a healthy list shown between two slow confirmations (#4698)", async () => {
    vi.useFakeTimers();
    try {
      const slow = RUN_MEMORIES_READ_DEADLINE_MS - 1_000;
      fetchMock.mockImplementation(
        () =>
          new Promise((resolve) => {
            setTimeout(() => {
              resolve({ session: "active", memories: [PRETTIER] });
            }, slow);
          }),
      );
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "r0" }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(slow);
      });
      expect(result.current.memories).toEqual([PRETTIER]);
      // Three revalidations, each answering just inside its deadline: the list never blinks out.
      const step = 1_000;
      for (let elapsed = 0; elapsed < 3 * (RUN_MEMORIES_REVALIDATE_MS + slow); elapsed += step) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(step);
        });
        expect(result.current.memories).toEqual([PRETTIER]);
      }
    } finally {
      fetchMock.mockReset();
      vi.useRealTimers();
    }
  });

  it("refuses an answer that arrives after the read's deadline before its timer ran (#4698)", async () => {
    vi.useFakeTimers();
    const recorder = vi.fn();
    setClientDiagnosticWriter(recorder);
    try {
      let answer: (value: unknown) => void = () => undefined;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      );
      fetchMock.mockReturnValue(new Promise(() => undefined));
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "r0" }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      // The page was suspended: the clock moved past the deadline, but no timer has run yet.
      vi.setSystemTime(Date.now() + RUN_MEMORIES_READ_DEADLINE_MS + 1_000);
      await act(async () => {
        answer({ session: "active", memories: [PRETTIER] });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.memories).toEqual([]);
      await vi.waitFor(() => expect(recorder).toHaveBeenCalled());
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
      expect(result.current).toEqual({
        memories: [PRETTIER],
        partial: true,
        unavailable: false,
        checking: false,
        unpaired: false,
        withdrawn: false,
      }),
    );
  });

  it("passes on that the server no longer knows the run's memory use", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [], unavailable: true });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
    );
    await waitFor(() =>
      expect(result.current).toEqual({
        memories: [],
        partial: false,
        unavailable: true,
        checking: false,
        unpaired: false,
        withdrawn: false,
      }),
    );
  });

  // #4698 review (threads 4908988977, 4908988981, 4909747930, 4908998068, 4909220098, 4909966208).
  it("reads again when another tab announces a memory change, without any id or text", async () => {
    fetchMock.mockResolvedValue({ session: "active", memories: [] });
    renderHook(() => useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      // Any other message is ignored: the next announcement, delivered after them, reads once more.
      otherTab.postMessage({ ids: ["mem-1"] });
      otherTab.postMessage("anything else");
      otherTab.postMessage("invalidated");
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      otherTab.close();
    }
  });

  it("confirms a settled empty list once when the page becomes visible again", async () => {
    fetchMock.mockResolvedValue({ session: "active", memories: [] });
    renderHook(() => useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });

  it("keeps confirming a live run's empty list, so a recall the feed never showed still appears", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [] });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "running|", live: true }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [RECALLED] });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.current.memories).toEqual([RECALLED]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for pairing after an unpaired read: no retry and no failure report", async () => {
    vi.useFakeTimers();
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => {
      diagnostics.push(message);
    });
    try {
      fetchMock.mockResolvedValue({ session: "unpaired" });
      renderHook(() => useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS * 2);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(diagnostics.join("\n")).not.toContain("run memories read failed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the section while a shown list is confirmed again, with its excerpts hidden", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
    );
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    let answer: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValueOnce(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    expect(result.current).toMatchObject({ memories: [], checking: true, withdrawn: false });
    act(() => {
      answer({ session: "active", memories: [PRETTIER] });
    });
    await waitFor(() =>
      expect(result.current).toMatchObject({ memories: [PRETTIER], checking: false }),
    );
  });

  it("says a memory was withdrawn only once the server confirmed the shorter list", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER, RECALLED] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
    );
    await waitFor(() => expect(result.current.memories).toHaveLength(2));
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    act(() => {
      notifyMemoryVaultViewChange({ kind: "removed", ids: [PRETTIER.memoryId] });
    });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // A failed read is not a withdrawal.
    expect(result.current).toMatchObject({ checking: true, withdrawn: false });
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [RECALLED] });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() =>
      expect(result.current).toMatchObject({ memories: [RECALLED], withdrawn: true }),
    );
  });

  it("never reads an unknown use or a cut list as a withdrawal", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER, RECALLED] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
    );
    await waitFor(() => expect(result.current.memories).toHaveLength(2));
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [], unavailable: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(result.current.unavailable).toBe(true));
    expect(result.current.withdrawn).toBe(false);
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [RECALLED], partial: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(result.current.partial).toBe(true));
    expect(result.current.withdrawn).toBe(false);
    // The comparison stays the last complete list: a later complete list without one of its
    // memories is a withdrawal.
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [RECALLED] });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() =>
      expect(result.current).toMatchObject({ memories: [RECALLED], withdrawn: true }),
    );
  });

  // #4698 review threads 4916725589, 4916725612, 4916732234, 4913719663.
  it("ends the withdrawal notice once a complete list shows the memory again", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
    );
    await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [] });
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    await waitFor(() => expect(result.current).toMatchObject({ memories: [], withdrawn: true }));
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    await waitFor(() =>
      expect(result.current).toMatchObject({ memories: [PRETTIER], withdrawn: false }),
    );
  });

  it("does not poll a live run while the window is unpaired", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValue({ session: "unpaired" });
      renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "running|", live: true }),
      );
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS * 3);
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides excerpts at once when a page returns after their deadline, before any read answers", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
      );
      await waitFor(() => expect(result.current.memories).toEqual([PRETTIER]));
      // A frozen background tab: the clock moved past the deadline, no timer ran.
      vi.setSystemTime(Date.now() + RUN_MEMORIES_FRESH_MS + 1);
      fetchMock.mockReturnValueOnce(new Promise(() => undefined));
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(result.current).toMatchObject({ memories: [], checking: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a neutral checking status when a live run's status line fails to refresh", async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce({ session: "active", memories: [], unavailable: true });
      const { result } = renderHook(() =>
        useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "running|", live: true }),
      );
      await vi.waitFor(() => expect(result.current.unavailable).toBe(true));
      fetchMock.mockRejectedValueOnce(new Error("network down"));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(RUN_MEMORIES_REVALIDATE_MS);
      });
      // Not the empty view of a run that used no memory.
      expect(result.current).toMatchObject({ unavailable: false, checking: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads a later complete list against the entries a cut list showed", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER], partial: true });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-1", refresh: "succeeded|" }),
    );
    await waitFor(() => expect(result.current.partial).toBe(true));
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [] });
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    await waitFor(() => expect(result.current).toMatchObject({ memories: [], withdrawn: true }));
  });
});
