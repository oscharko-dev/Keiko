import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GitChangedFile,
  GitHistoryResponse,
  GitRepositoryDiffResponse,
  GitRepositoryStatusResponse,
} from "@oscharko-dev/keiko-contracts";

import {
  useCodingWorkbenchChanges,
  type CodingWorkbenchChangesClient,
  type UseCodingWorkbenchChangesInput,
} from "./useCodingWorkbenchChanges";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  redeemCodingAppSessionPairingNavigation,
  type CodingAppSessionPairingSeams,
} from "./coding-app-session-client";

import {
  WORKSPACE_FILE_MUTATED_EVENT,
  workspaceFileMutationRoots,
} from "@/app/components/desktop/widgets/cards/workspace-file-events";

vi.mock("./coding-app-session-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./coding-app-session-client")>()),
  codingAppSessionPairingSettled: () => Promise.resolve(true),
}));

const ROOT = "/managed/repository/workspace";
const RUN = "run-2641";

function changedFile(index = 0): GitChangedFile {
  return {
    path: `src/file-${String(index).padStart(3, "0")}.ts`,
    indexStatus: " ",
    worktreeStatus: "M",
    staged: false,
    unstaged: true,
    untracked: false,
    conflicted: false,
  };
}

function statusFixture(
  files: readonly GitChangedFile[] = [changedFile(), changedFile(1)],
  available = true,
): GitRepositoryStatusResponse {
  return {
    schemaVersion: "1",
    root: ROOT,
    state: available ? "available" : "unavailable",
    available,
    detached: false,
    clean: files.length === 0,
    stagedCount: files.filter((file) => file.staged).length,
    unstagedCount: files.filter((file) => file.unstaged).length,
    untrackedCount: files.filter((file) => file.untracked).length,
    conflictedCount: files.filter((file) => file.conflicted).length,
    changes: available ? files : [],
    truncated: false,
    maxChanges: 500,
  };
}

function historyFixture(shortSha = "aaaaaaaa", available = true): GitHistoryResponse {
  return {
    schemaVersion: "1",
    root: ROOT,
    state: available ? "available" : "unavailable",
    available,
    entries: available
      ? [
          {
            sha: shortSha.padEnd(40, "0"),
            shortSha,
            subject: "fixture",
            author: "Keiko",
            date: "2026-07-19T12:00:00.000Z",
            refs: ["HEAD -> task"],
            parentCount: 1,
            changedFileCount: 1,
          },
        ]
      : [],
    limit: 1,
    skip: 0,
    truncated: false,
  };
}

function diffFixture(path = changedFile().path, marker = "old"): GitRepositoryDiffResponse {
  return {
    schemaVersion: "1",
    root: ROOT,
    state: "available",
    available: true,
    path,
    scope: "all",
    diff: [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      "@@ -1 +1 @@",
      `-export const value = '${marker}';`,
      `+export const value = '${marker}-next';`,
      "",
    ].join("\n"),
    truncated: false,
    maxBytes: 131_072,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

interface MutableClient extends CodingWorkbenchChangesClient {
  readonly getStatus: ReturnType<typeof vi.fn<CodingWorkbenchChangesClient["getStatus"]>>;
  readonly getHistory: ReturnType<typeof vi.fn<CodingWorkbenchChangesClient["getHistory"]>>;
  readonly getDiff: ReturnType<typeof vi.fn<CodingWorkbenchChangesClient["getDiff"]>>;
}

function client(overrides: Partial<CodingWorkbenchChangesClient> = {}): MutableClient {
  const merged = {
    getStatus: vi.fn(async () => statusFixture()),
    getHistory: vi.fn(async () => historyFixture()),
    getDiff: vi.fn(async (_root: string, path: string) => diffFixture(path)),
    ...overrides,
  };
  return {
    getStatus: vi.fn(merged.getStatus),
    getHistory: vi.fn(merged.getHistory),
    getDiff: vi.fn(merged.getDiff),
  };
}

function baseInput(
  overrides: Partial<UseCodingWorkbenchChangesInput> = {},
): UseCodingWorkbenchChangesInput {
  return {
    root: ROOT,
    runId: RUN,
    changeSignal: null,
    bindingPending: false,
    runRoot: ROOT,
    ...overrides,
  };
}

async function flush(): Promise<void> {
  await act(async () => Promise.resolve());
  await act(async () => Promise.resolve());
}

describe("useCodingWorkbenchChanges", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("loads the run's status, history and initial diff of the first changed file", async () => {
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      {
        initialProps: { ...baseInput(), client: stub },
      },
    );
    await flush();

    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.files).toHaveLength(2);
    expect(view.result.current.selectedPath).toBe("src/file-000.ts");
    expect(view.result.current.head).toBe("aaaaaaaa");
    expect(view.result.current.diffStatus).toBe("ready");
    expect(view.result.current.diff?.files).toHaveLength(1);
    expect(stub.getDiff).toHaveBeenCalledWith(ROOT, "src/file-000.ts");
  });

  // The regression this issue exists to fix: on every change signal the previous implementation
  // reset state to `{status: "loading", files: []}`, which unmounted the file list and diff pane
  // and destroyed keyboard focus. Stale-while-revalidate must keep the ready state visible.
  it("keeps ready state, files and the previously rendered diff across a change-signal refresh", async () => {
    vi.useFakeTimers();
    const statusGate = deferred<GitRepositoryStatusResponse>();
    const historyGate = deferred<GitHistoryResponse>();
    const diffGate = deferred<GitRepositoryDiffResponse>();
    const initialStatus = vi.fn(async () => statusFixture());
    const initialHistory = vi.fn(async () => historyFixture("aaaaaaaa"));
    const initialDiff = vi.fn(async (_root: string, path: string) => diffFixture(path, "first"));
    const stub = client({
      getStatus: initialStatus,
      getHistory: initialHistory,
      getDiff: initialDiff,
    });
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await act(async () => Promise.resolve());
    await act(async () => Promise.resolve());
    await act(async () => Promise.resolve());
    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.diff?.files[0]?.hunks[0]?.lines).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "add" })]),
    );
    const firstDiff = view.result.current.diff;

    stub.getStatus.mockClear();
    stub.getHistory.mockClear();
    stub.getDiff.mockClear();
    stub.getStatus.mockImplementation(() => statusGate.promise);
    stub.getHistory.mockImplementation(() => historyGate.promise);
    stub.getDiff.mockImplementation(() => diffGate.promise);

    view.rerender({ ...baseInput({ changeSignal: "cursor-1" }), client: stub });
    await act(async () => vi.advanceTimersByTimeAsync(400));

    // Mid-refresh: the panel MUST still be "ready" with the previous files and diff visible.
    // A regression to the pre-fix "reset to loading" would flip status to "loading" and drop
    // both the files list and the diff pane.
    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.files).toHaveLength(2);
    expect(view.result.current.diff).toBe(firstDiff);
    expect(view.result.current.diffStatus).toBe("ready");
    expect(stub.getStatus).toHaveBeenCalledTimes(1);
    expect(stub.getDiff).toHaveBeenCalledTimes(1);

    await act(async () => {
      statusGate.resolve(statusFixture());
      historyGate.resolve(historyFixture("bbbbbbbb"));
      diffGate.resolve(diffFixture("src/file-000.ts", "second"));
      await Promise.resolve();
    });
    await flush();

    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.head).toBe("bbbbbbbb");
    expect(view.result.current.selectedPath).toBe("src/file-000.ts");
    expect(view.result.current.diffStatus).toBe("ready");
    expect(view.result.current.diff).not.toBe(firstDiff);
  });

  it("does not re-emit a loading status while a change signal is in flight", async () => {
    vi.useFakeTimers();
    const statusGate = deferred<GitRepositoryStatusResponse>();
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.status).toBe("ready");

    const seenStatuses: string[] = [];
    const dispose = { unsubscribed: false };
    const track = (): void => {
      if (dispose.unsubscribed) return;
      seenStatuses.push(view.result.current.status);
    };
    track();

    stub.getStatus.mockImplementation(() => statusGate.promise);
    view.rerender({ ...baseInput({ changeSignal: "cursor-1" }), client: stub });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    track();

    expect(seenStatuses).not.toContain("loading");

    dispose.unsubscribed = true;
    await act(async () => {
      statusGate.resolve(statusFixture());
      await Promise.resolve();
    });
  });

  // PR #4095: after a sign-out the status read is refused, and every later re-read of the same run
  // (a binding re-check, a re-pair inspection, Retry) reset the explanation to loading. The panel
  // renders nothing while loading, so the Changes disclosure unmounted and came back collapsed.
  it("keeps an unavailable explanation while the same run reads its changes again", async () => {
    const statusGate = deferred<GitRepositoryStatusResponse>();
    const stub = client({ getStatus: vi.fn(async () => statusFixture([], false)) });
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.status).toBe("unavailable");

    view.rerender({ ...baseInput({ bindingPending: true }), client: stub });
    expect(view.result.current.status).toBe("unavailable");

    stub.getStatus.mockImplementation(() => statusGate.promise);
    view.rerender({ ...baseInput(), client: stub });
    await flush();
    expect(stub.getStatus).toHaveBeenCalledTimes(2);
    expect(view.result.current.status).toBe("unavailable");

    await act(async () => {
      statusGate.resolve(statusFixture());
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.status).toBe("ready"));
  });

  it("selects the fallback file and clears the diff when the previously selected file is removed", async () => {
    vi.useFakeTimers();
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.selectedPath).toBe("src/file-000.ts");

    stub.getStatus.mockImplementation(async () => statusFixture([changedFile(1)]));
    view.rerender({ ...baseInput({ changeSignal: "cursor-1" }), client: stub });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    await flush();

    expect(view.result.current.selectedPath).toBe("src/file-001.ts");
    expect(view.result.current.diffStatus).toBe("ready");
    expect(view.result.current.diff?.files[0]?.path).toBe("src/file-001.ts");
  });

  it("empties the view honestly when the run binding is lost after a ready state", async () => {
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.status).toBe("ready");

    view.rerender({ ...baseInput({ root: "/managed/other" }), client: stub });
    expect(view.result.current.status).toBe("binding-lost");
    expect(view.result.current.files).toHaveLength(0);
    expect(view.result.current.diff).toBeNull();
  });

  // #4698 review: a recovered run whose own workspace is not yet identified used to arm from the
  // live root, so the run's Changes showed the workspace the person had selected since.
  it("reads nothing for a run whose own root is unresolved, whatever the live root", async () => {
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput({ root: "/managed/other", runRoot: null }), client: stub } },
    );
    await flush();
    expect(stub.getStatus).not.toHaveBeenCalled();
    expect(view.result.current.files).toHaveLength(0);
  });

  it("switches to error status and blanks state when the refresh fetch rejects", async () => {
    vi.useFakeTimers();
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.status).toBe("ready");

    stub.getStatus.mockImplementation(() => Promise.reject(new Error("bounded transport failure")));
    view.rerender({ ...baseInput({ changeSignal: "cursor-1" }), client: stub });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    await flush();

    expect(view.result.current.status).toBe("error");
    expect(view.result.current.files).toHaveLength(0);
    expect(view.result.current.diff).toBeNull();
  });

  it("selectPath switches to a loading diff for the new file, then renders it", async () => {
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();

    act(() => view.result.current.selectPath("src/file-001.ts"));
    expect(view.result.current.selectedPath).toBe("src/file-001.ts");
    await flush();
    expect(view.result.current.diff?.files[0]?.path).toBe("src/file-001.ts");
  });

  // Cross-run isolation: the stale-while-revalidate merge preserves the diff only WITHIN a run.
  // If runId changes while the same path is selected, the previous run's diff must not carry
  // over even for a single render — captioning run B's changes panel with run A's diff would
  // be a factual mislabel of what the run produced.
  it("does not carry the previous run's diff over when runId changes", async () => {
    const stub = client();
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.diff).not.toBeNull();

    view.rerender({ ...baseInput({ runId: "run-2641-other" }), client: stub });
    expect(view.result.current.diff).toBeNull();
    expect(view.result.current.files).toHaveLength(0);
    expect(view.result.current.selectedPath).toBeNull();
    expect(view.result.current.status).toBe("loading");
    await flush();
    expect(view.result.current.status).toBe("ready");
  });

  // A same-file refresh AFTER a failed diff must keep diffStatus non-idle across the merge so
  // the retry surfaces the error state cleanly; useSelectedDiff's own loading guard then
  // self-corrects on the next successful fetch.
  it("preserves the failed diff status across a same-selection refresh, then recovers", async () => {
    vi.useFakeTimers();
    const stub = client();
    stub.getDiff.mockRejectedValueOnce(new Error("bounded diff transport failure"));
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.diffStatus).toBe("error");
    expect(view.result.current.diff).toBeNull();

    // Refresh without changing selection — diff error state persists through the merge (still
    // "error" or, after useSelectedDiff kicks in, "loading" while it re-fetches).
    view.rerender({ ...baseInput({ changeSignal: "cursor-1" }), client: stub });
    await act(async () => vi.advanceTimersByTimeAsync(400));
    await flush();

    // The next successful diff fetch recovers.
    expect(view.result.current.diffStatus).toBe("ready");
    expect(view.result.current.diff?.files[0]?.path).toBe("src/file-000.ts");
  });

  it("keeps a structural diff refusal out of the process error path", async () => {
    const stub = client();
    stub.getDiff.mockResolvedValueOnce({
      ...diffFixture(),
      available: false,
      state: "unavailable",
      reason: "repository-root-outside-root",
      diff: "",
    });
    const view = renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: stub }));
    await flush();
    expect(view.result.current.status).toBe("unavailable");
    expect(view.result.current.selectedPath).toBeNull();
    expect(view.result.current.files).toHaveLength(0);
  });

  it("keeps the file list and retries only the diff when Git reports a process error", async () => {
    const stub = client();
    stub.getDiff.mockResolvedValueOnce({
      ...diffFixture(),
      available: false,
      state: "unavailable",
      reason: "git-error",
      diff: "",
    });
    const view = renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: stub }));
    await flush();
    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.diffStatus).toBe("error");
    expect(view.result.current.diffTimedOut).toBe(false);
    expect(view.result.current.selectedPath).toBe(changedFile().path);
    act(() => view.result.current.retryDiff());
    await flush();
    expect(view.result.current.diffStatus).toBe("ready");
    expect(stub.getStatus).toHaveBeenCalledOnce();
    expect(stub.getDiff).toHaveBeenCalledTimes(2);
  });

  it("exposes a failed Git status read as a retryable error", async () => {
    const stub = client();
    stub.getStatus.mockResolvedValueOnce({ ...statusFixture([], false), reason: "git-error" });
    const view = renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: stub }));
    await flush();
    expect(view.result.current.status).toBe("error");
    expect(view.result.current.timedOut).not.toBe(true);
    act(() => view.result.current.retry());
    await flush();
    expect(view.result.current.status).toBe("ready");
  });

  it("keeps a selected file retryable when the diff deadline expires during root resolution", async () => {
    const stub = client();
    stub.getDiff.mockResolvedValueOnce({
      ...diffFixture(),
      available: false,
      state: "unavailable",
      reason: "timeout",
      diff: "",
    });
    const view = renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: stub }));
    await flush();
    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.diffStatus).toBe("error");
    expect(view.result.current.diffTimedOut).toBe(true);
    act(() => view.result.current.retryDiff());
    await flush();
    expect(view.result.current.diffStatus).toBe("ready");
    // A diff that arrived did not time out, and the next file chosen must not inherit that it did.
    expect(view.result.current.diffTimedOut).toBe(false);
    // The same read again, with the correlation id of the person's retry.
    expect(stub.getDiff.mock.calls[1]).toEqual([
      ...(stub.getDiff.mock.calls[0] ?? []),
      { correlationId: expect.any(String) },
    ]);
  });

  it("does not carry a timed-out diff to the next file chosen", async () => {
    const stub = client();
    stub.getDiff.mockResolvedValueOnce({
      ...diffFixture(),
      available: false,
      state: "unavailable",
      reason: "timeout",
      diff: "",
    });
    const view = renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: stub }));
    await flush();
    expect(view.result.current.diffTimedOut).toBe(true);

    // The next file's read is still on its way.
    stub.getDiff.mockReturnValueOnce(new Promise(() => undefined));
    const next = view.result.current.files[1]?.path ?? "";
    act(() => view.result.current.selectPath(next));

    expect(view.result.current.selectedPath).toBe(next);
    expect(view.result.current.diffTimedOut).toBe(false);
  });

  // #3635: a transient diff-read failure left the panel `status` "ready" (files and history both
  // succeeded), so the whole-panel `retry` control never renders, and reselecting the already
  // selected file is a no-op (`selectPath` short-circuits on an unchanged path). `retryDiff` is the
  // dedicated recovery path and must re-fetch ONLY the diff, leaving the status/history reads alone.
  it("retryDiff re-fetches only the selected file's diff after a failure, without re-reading status or history", async () => {
    const stub = client();
    stub.getDiff.mockRejectedValueOnce(new Error("bounded diff transport failure"));
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();
    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.diffStatus).toBe("error");
    expect(view.result.current.diff).toBeNull();

    stub.getStatus.mockClear();
    stub.getHistory.mockClear();
    stub.getDiff.mockClear();
    act(() => view.result.current.retryDiff());
    await flush();

    expect(stub.getStatus).not.toHaveBeenCalled();
    expect(stub.getHistory).not.toHaveBeenCalled();
    expect(stub.getDiff).toHaveBeenCalledTimes(1);
    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.diffStatus).toBe("ready");
    expect(view.result.current.diff?.files[0]?.path).toBe("src/file-000.ts");
  });

  // #3648: history exists only to label the revision (`headLabel` already falls back to the
  // branch or "HEAD"), so a history-read rejection must never blank the successfully read status,
  // files or diff.
  it("keeps ready status, files and the diff when only the history read rejects", async () => {
    const stub = client({
      getHistory: vi.fn(() => Promise.reject(new Error("bounded history transport failure"))),
    });
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();

    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.files).toHaveLength(2);
    expect(view.result.current.head).toBe("HEAD");
    expect(view.result.current.diffStatus).toBe("ready");
    expect(view.result.current.diff?.files).toHaveLength(1);
  });

  // The companion case: an explicit `available: false` history response (no rejection) must be
  // just as harmless as a rejection — both name "no usable history", never "no usable changes".
  it("keeps ready status and files when the history read resolves unavailable", async () => {
    const stub = client({ getHistory: vi.fn(async () => historyFixture("aaaaaaaa", false)) });
    const view = renderHook(
      (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
      { initialProps: { ...baseInput(), client: stub } },
    );
    await flush();

    expect(view.result.current.status).toBe("ready");
    expect(view.result.current.files).toHaveLength(2);
    expect(view.result.current.head).toBe("HEAD");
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

// #4103 F3: the run's changes read tells the open windows (the Git window, Files) that the agent
// moved the working tree, so they re-read instead of showing the state from before the run.
describe("useCodingWorkbenchChanges agent change broadcast (#4103 F3)", () => {
  function listenForAgentMutations(): {
    readonly events: CustomEvent[];
    readonly stop: () => void;
  } {
    const events: CustomEvent[] = [];
    const listener = (event: Event): void => {
      if (event instanceof CustomEvent) events.push(event);
    };
    window.addEventListener(WORKSPACE_FILE_MUTATED_EVENT, listener);
    return {
      events,
      stop: (): void => window.removeEventListener(WORKSPACE_FILE_MUTATED_EVENT, listener),
    };
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("announces every fresh read of the run's changes after the first, with agent provenance", async () => {
    vi.useFakeTimers();
    const mutations = listenForAgentMutations();
    try {
      const stub = client({ getStatus: vi.fn(async () => statusFixture([])) });
      const view = renderHook(
        (input: UseCodingWorkbenchChangesInput) => useCodingWorkbenchChanges(input),
        { initialProps: { ...baseInput(), client: stub } },
      );
      await flush();
      expect(view.result.current.status).toBe("ready");
      expect(mutations.events).toHaveLength(0);

      stub.getStatus.mockImplementation(async () => statusFixture([changedFile(), changedFile(1)]));
      view.rerender({ ...baseInput({ changeSignal: "cursor-1" }), client: stub });
      await act(async () => vi.advanceTimersByTimeAsync(400));
      await flush();
      expect(view.result.current.files).toHaveLength(2);
      expect(mutations.events.map((event) => event.detail)).toEqual([
        { root: ROOT, provenance: "agent" },
      ]);

      // A second edit to a file that was already changed leaves the set alike; the fresh read is
      // still announced, because the changes read cannot tell it from no edit at all.
      view.rerender({ ...baseInput({ changeSignal: "cursor-2" }), client: stub });
      await act(async () => vi.advanceTimersByTimeAsync(400));
      await flush();
      expect(mutations.events).toHaveLength(2);

      // Selecting another file reads its diff, not the changes, and announces nothing.
      act(() => {
        view.result.current.selectPath(changedFile(1).path);
      });
      await flush();
      expect(view.result.current.selectedPath).toBe(changedFile(1).path);
      expect(stub.getDiff).toHaveBeenLastCalledWith(ROOT, changedFile(1).path);
      expect(mutations.events).toHaveLength(2);

      // A revert back to a clean tree is a change, too.
      stub.getStatus.mockImplementation(async () => statusFixture([]));
      view.rerender({ ...baseInput({ changeSignal: "cursor-3" }), client: stub });
      await act(async () => vi.advanceTimersByTimeAsync(400));
      await flush();
      expect(mutations.events).toHaveLength(3);
    } finally {
      mutations.stop();
    }
  });

  it("announces a run that already has changes on its first read, and stays quiet on a clean one", async () => {
    const mutations = listenForAgentMutations();
    try {
      const dirty = client();
      renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: dirty }));
      await flush();
      expect(mutations.events.map((event) => event.detail)).toEqual([
        { root: ROOT, provenance: "agent" },
      ]);
      const clean = client({ getStatus: vi.fn(async () => statusFixture([])) });
      renderHook(() =>
        useCodingWorkbenchChanges({ ...baseInput({ runId: "run-clean" }), client: clean }),
      );
      await flush();
      expect(mutations.events).toHaveLength(1);
    } finally {
      mutations.stop();
    }
  });

  // A run rooted in a sub-folder reports the repository that contains it; a Git window bound to that
  // repository matches roots exactly, so the event names both.
  it("names the canonical repository root the read resolved for a sub-folder run", async () => {
    const mutations = listenForAgentMutations();
    try {
      const canonicalRoot = "/managed/repository";
      const stub = client({
        getStatus: vi.fn(async () => ({ ...statusFixture(), repositoryRoot: canonicalRoot })),
      });
      renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: stub }));
      await flush();
      expect(mutations.events.map((event) => event.detail)).toEqual([
        { root: ROOT, provenance: "agent", repositoryRoot: canonicalRoot },
      ]);
      expect(mutations.events.map((event) => workspaceFileMutationRoots(event))).toEqual([
        [ROOT, canonicalRoot],
      ]);
    } finally {
      mutations.stop();
    }
  });

  it("never announces an unavailable or failed read", async () => {
    const mutations = listenForAgentMutations();
    try {
      const unavailableRead = client({
        getStatus: vi.fn(async () => statusFixture([changedFile()], false)),
      });
      const failedRead = client({
        getStatus: vi.fn(async () => {
          throw new Error("status read failed");
        }),
      });
      renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: unavailableRead }));
      renderHook(() =>
        useCodingWorkbenchChanges({
          ...baseInput({ runId: "run-failed" }),
          client: failedRead,
        }),
      );
      await flush();
      expect(mutations.events).toHaveLength(0);
    } finally {
      mutations.stop();
    }
  });
});

describe("useCodingWorkbenchChanges after a re-pair without a page load (F65)", () => {
  it("reads the run's status, history and selected diff again", async () => {
    vi.useRealTimers();
    const stub = client();
    renderHook(() => useCodingWorkbenchChanges({ ...baseInput(), client: stub }));
    await waitFor(() => expect(stub.getDiff).toHaveBeenCalled());
    const statusReads = stub.getStatus.mock.calls.length;
    const historyReads = stub.getHistory.mock.calls.length;
    const diffReads = stub.getDiff.mock.calls.length;

    await act(async () => {
      await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
    });

    await waitFor(() => expect(stub.getStatus.mock.calls.length).toBeGreaterThan(statusReads));
    expect(stub.getHistory.mock.calls.length).toBeGreaterThan(historyReads);
    // The selection and the ready snapshot survive the reload; the diff is read again all the same.
    await waitFor(() => expect(stub.getDiff.mock.calls.length).toBeGreaterThan(diffReads));
  });
});
