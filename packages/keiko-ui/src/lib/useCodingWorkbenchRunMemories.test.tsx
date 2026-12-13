import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRunMemoryEntry } from "@oscharko-dev/keiko-contracts";

import { useCodingWorkbenchRunMemories } from "./useCodingWorkbenchRunMemories";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "./client-diagnostics";
import {
  reportCodingAppSessionUnpairedRead,
  settleCodingAppSessionUnpairedReport,
} from "./coding-app-session-client";
import { notifyMemoryVaultViewChange } from "./memory-vault-view-changes";

const fetchMock = vi.hoisted(() => vi.fn());
const pairingSettledMock = vi.hoisted(() => vi.fn());

vi.mock("./coding-app-session-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./coding-app-session-client")>()),
  codingAppSessionPairingSettled: pairingSettledMock,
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
});

afterEach(() => {
  resetClientDiagnosticWriter();
});

describe("useCodingWorkbenchRunMemories", () => {
  it("reads nothing without a run", () => {
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: undefined, revision: undefined }),
    );
    expect(result.current).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the run's memories and again at the next revision, so a recall shows up", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    const { result, rerender } = renderHook(
      ({ revision }: { readonly revision: number }) =>
        useCodingWorkbenchRunMemories({ runId: "run-1", revision }),
      { initialProps: { revision: 1 } },
    );
    await waitFor(() => expect(result.current).toEqual([PRETTIER]));
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER, RECALLED] });
    rerender({ revision: 2 });
    await waitFor(() => expect(result.current).toEqual([PRETTIER, RECALLED]));
    expect(fetchMock).toHaveBeenCalledWith("run-1", expect.anything());
  });

  it("shows nothing for an unpaired window and drops the list when a read fails", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => {
      diagnostics.push(message);
    });
    fetchMock.mockResolvedValueOnce({ session: "unpaired" });
    const { result, rerender } = renderHook(
      ({ runId, revision }: { readonly runId: string; readonly revision: number }) =>
        useCodingWorkbenchRunMemories({ runId, revision }),
      { initialProps: { runId: "run-1", revision: 1 } },
    );
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(result.current).toEqual([]);
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER] });
    rerender({ runId: "run-1", revision: 2 });
    await waitFor(() => expect(result.current).toEqual([PRETTIER]));
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    rerender({ runId: "run-1", revision: 3 });
    await waitFor(() => expect(diagnostics.join("\n")).toContain("run memories read failed"));
    // Text the server could not confirm again is not shown.
    expect(result.current).toEqual([]);
    rerender({ runId: "run-2", revision: 3 });
    expect(result.current).toEqual([]);
  });

  it("drops a settled run's list at once when a memory is forgotten, then reads it again", async () => {
    fetchMock.mockResolvedValueOnce({ session: "active", memories: [PRETTIER, RECALLED] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-settled", revision: 7 }),
    );
    await waitFor(() => expect(result.current).toEqual([PRETTIER, RECALLED]));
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
    expect(result.current).toEqual([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    act(() => {
      answer({ session: "active", memories: [RECALLED] });
    });
    await waitFor(() => expect(result.current).toEqual([RECALLED]));
  });

  it("drops the list when memory is switched off or the session is lost, then reads it again", async () => {
    fetchMock.mockResolvedValue({ session: "active", memories: [PRETTIER] });
    const { result } = renderHook(() =>
      useCodingWorkbenchRunMemories({ runId: "run-settled", revision: 7 }),
    );
    await waitFor(() => expect(result.current).toEqual([PRETTIER]));
    fetchMock.mockResolvedValue({ session: "active", memories: [] });
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    expect(result.current).toEqual([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    fetchMock.mockResolvedValue({ session: "active", memories: [PRETTIER] });
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    await waitFor(() => expect(result.current).toEqual([PRETTIER]));
    fetchMock.mockResolvedValue({ session: "unpaired" });
    act(() => {
      reportCodingAppSessionUnpairedRead();
    });
    expect(result.current).toEqual([]);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(result.current).toEqual([]);
    settleCodingAppSessionUnpairedReport();
  });
});
