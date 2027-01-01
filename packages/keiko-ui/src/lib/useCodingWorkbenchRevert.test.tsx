import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRuntimeRevertChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import { GIT_REPOSITORY_STATE_INVALIDATED_EVENT } from "@/app/components/desktop/widgets/cards/git-repository-state-events";
import { notifyWorkspaceFileMutated } from "@/app/components/desktop/widgets/cards/workspace-file-events";
import {
  CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS,
  useCodingWorkbenchRevert,
  type UseCodingWorkbenchRevertInput,
} from "./useCodingWorkbenchRevert";

const getRevertStateMock = vi.hoisted(() => vi.fn());
const pairingSettledMock = vi.hoisted(() => vi.fn());

vi.mock("./coding-app-session-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./coding-app-session-client")>()),
  codingAppSessionPairingSettled: pairingSettledMock,
}));

vi.mock("./coding-workbench-runtime-api", () => ({
  getCodingWorkbenchRuntimeRevertState: getRevertStateMock,
}));

const STATE = { staged: false, fileCount: 2, additions: 12, deletions: 4 } as const;

const LIVE: UseCodingWorkbenchRevertInput = {
  runId: "run-1",
  live: true,
  revision: 4,
  changeSignal: null,
};

function active(
  revert: CodingWorkbenchRuntimeRevertChannelPayload["revert"] = STATE,
): CodingWorkbenchRuntimeRevertChannelPayload {
  return { session: "active", revert };
}

async function elapse(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS);
  });
}

describe("useCodingWorkbenchRevert", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    pairingSettledMock.mockResolvedValue(undefined);
    getRevertStateMock.mockResolvedValue(active());
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("shows the counts of a live run once the debounced read answers", async () => {
    const { result } = renderHook(() => useCodingWorkbenchRevert(LIVE));
    expect(result.current.revert).toBeNull();

    await elapse();

    expect(result.current.revert).toEqual(STATE);
    expect(getRevertStateMock).toHaveBeenCalledExactlyOnceWith("run-1", expect.any(AbortSignal));
  });

  it("reads nothing, and shows nothing, for a run that is not live or not known", async () => {
    for (const input of [
      { ...LIVE, live: false },
      { ...LIVE, runId: undefined },
    ]) {
      const { result } = renderHook(() => useCodingWorkbenchRevert(input));
      await elapse();
      expect(result.current.revert).toBeNull();
    }
    expect(getRevertStateMock).not.toHaveBeenCalled();
  });

  it("keeps a damaged Undo notice on an ended run until it is dismissed", async () => {
    const ended = { ...LIVE, live: false, settled: true };
    getRevertStateMock.mockResolvedValue(
      active({ ...STATE, fileCount: 0, unavailable: "undo-record-damaged" }),
    );
    const { result } = renderHook(() => useCodingWorkbenchRevert(ended));
    await elapse();
    expect(result.current.revert?.unavailable).toBe("undo-record-damaged");
  });

  it("tells what a crash left of an undo however the run ended, but offers no new one", async () => {
    const interrupted = {
      action: "undo",
      written: { count: 1, paths: ["a.txt"] },
      outstanding: { count: 1, paths: ["b.txt"] },
      byHand: { count: 0, paths: [] },
      unclear: { count: 0, paths: [] },
    } as const;
    const ended = { ...LIVE, live: false, settled: true };
    getRevertStateMock.mockResolvedValue(active({ ...STATE, interrupted }));
    const { result } = renderHook(() => useCodingWorkbenchRevert(ended));
    await elapse();
    expect(result.current.revert?.interrupted).toEqual(interrupted);

    getRevertStateMock.mockResolvedValue(active());
    const other = renderHook(() => useCodingWorkbenchRevert(ended));
    await elapse();
    expect(other.result.current.revert).toBeNull();
  });

  // Where the system has no Undo (#74), the card needs the reason also after the run settled.
  it.each([true, false])("passes on why there is no Undo (live: %s)", async (live) => {
    getRevertStateMock.mockResolvedValue({ session: "active", unavailable: "windows" });
    const { result } = renderHook(() =>
      useCodingWorkbenchRevert({ ...LIVE, live, settled: !live }),
    );
    await elapse();

    expect(result.current.unavailable).toBe("windows");
  });

  it("reads what Git holds for a settled run without offering an undo", async () => {
    const git = {
      state: "read",
      changed: true,
      uncommittedCount: 1,
      uncommittedBeforeCount: 0,
    } as const;
    getRevertStateMock.mockResolvedValue({ ...active(), git });
    const { result, rerender } = renderHook(
      (input: UseCodingWorkbenchRevertInput) => useCodingWorkbenchRevert(input),
      { initialProps: { ...LIVE, live: false, settled: true } },
    );
    await elapse();

    expect(result.current).toMatchObject({ revert: null, git, refreshing: false });

    // The next state of the run is not described by the answer read for this one.
    rerender({ ...LIVE, live: false, settled: true, revision: 5 });
    expect(result.current.git).toBeNull();
  });

  it("reads Git again after the person's own change and keeps the last answer meanwhile", async () => {
    const git = {
      state: "read",
      changed: true,
      uncommittedCount: 1,
      uncommittedBeforeCount: 0,
    } as const;
    getRevertStateMock.mockResolvedValue({ ...active(), git });
    const { result } = renderHook(() =>
      useCodingWorkbenchRevert({ ...LIVE, live: false, settled: true }),
    );
    await elapse();
    getRevertStateMock.mockResolvedValue({ ...active(), git: { ...git, uncommittedCount: 0 } });

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(result.current.git).toEqual(git);
    await elapse();

    expect(result.current.git).toEqual({ ...git, uncommittedCount: 0 });
    expect(getRevertStateMock).toHaveBeenCalledTimes(2);
    expect(result.current.returns).toBe(1);

    getRevertStateMock.mockRejectedValue(new Error("offline"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await elapse();

    expect(result.current.git).toEqual({ ...git, uncommittedCount: 0 });
  });

  it.each([
    [
      "a Git change",
      (): boolean => window.dispatchEvent(new Event(GIT_REPOSITORY_STATE_INVALIDATED_EVENT)),
      2,
    ],
    [
      "the person's file save",
      (): void => notifyWorkspaceFileMutated("/p", { provenance: "local" }),
      2,
    ],
    ["an agent's write", (): void => notifyWorkspaceFileMutated("/p", { provenance: "agent" }), 1],
  ])("reads a settled run again only for what is the person's: %s", async (_name, emit, reads) => {
    renderHook(() => useCodingWorkbenchRevert({ ...LIVE, live: false, settled: true }));
    await elapse();

    act(() => {
      emit();
    });
    await elapse();

    expect(getRevertStateMock).toHaveBeenCalledTimes(reads);
  });

  it("does not read a live run again when the person returns", async () => {
    renderHook(() => useCodingWorkbenchRevert(LIVE));
    await elapse();

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await elapse();

    expect(getRevertStateMock).toHaveBeenCalledOnce();
  });

  it("coalesces a burst of revisions and settled tools into one read", async () => {
    const { rerender } = renderHook(
      (input: UseCodingWorkbenchRevertInput) => useCodingWorkbenchRevert(input),
      { initialProps: LIVE },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS - 50);
    });
    rerender({ ...LIVE, changeSignal: "a|1" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS - 50);
    });
    rerender({ ...LIVE, changeSignal: "a|2", revision: 5 });
    await elapse();

    expect(getRevertStateMock).toHaveBeenCalledOnce();
  });

  it("reads again when the revision moves, which is how an undo or restore shows up", async () => {
    const { result, rerender } = renderHook(
      (input: UseCodingWorkbenchRevertInput) => useCodingWorkbenchRevert(input),
      { initialProps: LIVE },
    );
    await elapse();
    expect(result.current.revert).toEqual(STATE);

    getRevertStateMock.mockResolvedValue(active({ ...STATE, staged: true }));
    rerender({ ...LIVE, revision: 5 });
    await elapse();

    expect(result.current.revert).toEqual({ ...STATE, staged: true });
    expect(getRevertStateMock).toHaveBeenCalledTimes(2);
  });

  // Review of #4923: the undo bar vanished on every revision until the next read landed.
  it("keeps the last counts, marked as being read again, until the new read lands", async () => {
    const { result, rerender } = renderHook(
      (input: UseCodingWorkbenchRevertInput) => useCodingWorkbenchRevert(input),
      { initialProps: LIVE },
    );
    await elapse();
    expect(result.current.refreshing).toBe(false);
    const { scope } = result.current;

    getRevertStateMock.mockResolvedValue(active({ ...STATE, fileCount: 3 }));
    rerender({ ...LIVE, revision: 5 });
    expect(result.current).toMatchObject({ revert: STATE, refreshing: true });
    expect(result.current.scope).not.toBe(scope);

    await elapse();
    expect(result.current).toMatchObject({ revert: { fileCount: 3 }, refreshing: false });
  });

  it("takes the last counts away when the new read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { result, rerender } = renderHook(
      (input: UseCodingWorkbenchRevertInput) => useCodingWorkbenchRevert(input),
      { initialProps: LIVE },
    );
    await elapse();
    getRevertStateMock.mockRejectedValue(new Error("unreachable"));
    rerender({ ...LIVE, revision: 5 });
    await elapse();
    expect(result.current).toMatchObject({ revert: null, refreshing: false });
  });

  it.each([
    ["an unpaired window", { session: "unpaired" } as const],
    ["a run that offers no undo", { session: "active" } as const],
  ])("shows no control for %s", async (_name, payload) => {
    getRevertStateMock.mockResolvedValue(payload);
    const { result } = renderHook(() => useCodingWorkbenchRevert(LIVE));

    await elapse();

    expect(result.current.revert).toBeNull();
  });

  it("shows no control and records a body-free diagnostic when the read fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    getRevertStateMock.mockRejectedValue(new Error("private failure text"));
    const { result } = renderHook(() => useCodingWorkbenchRevert(LIVE));

    await elapse();

    expect(result.current.revert).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.[0])).toContain("revert channel refresh failed");
  });

  it("never shows another run's counts, nor those of a run that stopped being live", async () => {
    const { result, rerender } = renderHook(
      (input: UseCodingWorkbenchRevertInput) => useCodingWorkbenchRevert(input),
      { initialProps: LIVE },
    );
    await elapse();
    expect(result.current.revert).toEqual(STATE);

    getRevertStateMock.mockReturnValue(new Promise(() => undefined));
    rerender({ ...LIVE, runId: "run-2", revision: 1 });
    expect(result.current.revert).toBeNull();

    rerender({ ...LIVE, runId: "run-2", live: false, revision: 2 });
    expect(result.current.revert).toBeNull();
  });

  it("drops an answer that arrives after the run changed", async () => {
    let settle: ((payload: CodingWorkbenchRuntimeRevertChannelPayload) => void) | undefined;
    getRevertStateMock.mockReturnValueOnce(
      new Promise<CodingWorkbenchRuntimeRevertChannelPayload>((resolve) => {
        settle = resolve;
      }),
    );
    const { result, rerender } = renderHook(
      (input: UseCodingWorkbenchRevertInput) => useCodingWorkbenchRevert(input),
      { initialProps: LIVE },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CODING_WORKBENCH_REVERT_REFRESH_DEBOUNCE_MS);
    });
    rerender({ ...LIVE, runId: "run-2" });
    await act(async () => {
      settle?.(active({ ...STATE, fileCount: 9 }));
      await Promise.resolve();
    });

    expect(result.current.revert).toBeNull();
  });
});
