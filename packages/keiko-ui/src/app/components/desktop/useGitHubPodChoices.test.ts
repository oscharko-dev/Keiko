import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { ApiError } from "@/lib/api";
import { GITHUB_CONNECTORS_CHANGED_EVENT } from "@/lib/github-pods-api";
import { useGitHubPodsCatalog } from "./useGitHubPodChoices";

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// A production bundle may turn the default reader into a new function on every render. Its
// identity is no reason to read again: one mount reads once, a failure is not retried by itself,
// and only `reload` reads again.
it.for([
  ["answers", (): Promise<readonly GitHubPodView[]> => Promise.resolve([])],
  [
    "fails",
    (): Promise<readonly GitHubPodView[]> =>
      Promise.reject(new ApiError("STATIC_EVIDENCE_UNEXPECTED_API", "Not served.", 501)),
  ],
] as const)(
  "reads the Pods once when its reader is a new function on every render and the server %s",
  async ([, answer]) => {
    const read = vi.fn((_signal?: AbortSignal) => answer());
    const { result, rerender } = renderHook(() =>
      useGitHubPodsCatalog(true, (signal) => read(signal)),
    );
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    rerender();
    expect(result.current.loading).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    act(() => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
  },
);

it("recovers a picker without a Retry control on the next focus", async () => {
  const read = vi
    .fn<() => Promise<readonly GitHubPodView[]>>()
    .mockRejectedValueOnce(new ApiError("SYNTHETIC", "Not served.", 503))
    .mockResolvedValueOnce([POD]);
  const { result } = renderHook(() => useGitHubPodsCatalog(true, read));
  await waitFor(() => expect(result.current.failed).toBe(true));
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
  await waitFor(() => expect(result.current.pods).toEqual([POD]));
  expect(result.current.failed).toBe(false);
});

it("says that a new read runs after a failed one instead of still showing the failure", async () => {
  const read = vi
    .fn<() => Promise<readonly GitHubPodView[]>>()
    .mockRejectedValueOnce(new ApiError("SYNTHETIC", "Not served.", 503))
    .mockResolvedValueOnce([]);
  const { result } = renderHook(() => useGitHubPodsCatalog(true, read));
  await waitFor(() => expect(result.current.failed).toBe(true));
  act(() => result.current.reload());
  expect(result.current).toMatchObject({ loading: true, failed: false });
  await waitFor(() => expect(result.current).toMatchObject({ loading: false, failed: false }));
});

type Read = readonly GitHubPodView[];
const POD = { id: "gh-1", displayName: "Synthetic", connectionCurrent: true } as GitHubPodView;

function controlledReads(): {
  readonly read: () => Promise<Read>;
  readonly answer: (index: number, outcome: Read | Error) => Promise<void>;
  readonly settle: (index: number, outcome: Read | Error) => Promise<void>;
} {
  const waiting: ReturnType<typeof deferred<Read>>[] = [];
  const answer = async (index: number, outcome: Read | Error): Promise<void> => {
    const pending = waiting[index];
    if (pending === undefined) throw new Error("Missing catalog read");
    if (outcome instanceof Error) {
      pending.reject(outcome);
      await expect(pending.promise).rejects.toBe(outcome);
    } else {
      pending.resolve(outcome);
      await pending.promise;
    }
  };
  return {
    read: (): Promise<Read> => {
      const pending = deferred<Read>();
      waiting.push(pending);
      return pending.promise;
    },
    answer,
    settle: async (index, outcome): Promise<void> => {
      await act(async () => answer(index, outcome));
    },
  };
}

it("admits nothing from a list whose refresh failed, and says that Retry reads it again", async () => {
  const { read, settle } = controlledReads();
  const { result } = renderHook(() => useGitHubPodsCatalog(true, read));
  await settle(0, [POD]);
  expect(result.current.admitPick(POD.id)).toBe(true);
  act(() => result.current.reload());
  // A refresh of a confirmed list stays quiet and keeps its rows usable.
  expect(result.current.loading).toBe(false);
  await settle(1, new Error("Synthetic listing failure"));
  expect(result.current).toMatchObject({ failed: true, pods: [POD] });
  expect(result.current.admitPick(POD.id)).toBe(false);
  act(() => result.current.reload());
  expect(result.current.loading).toBe(true);
});

it("takes no answer that was asked for before the connectors changed", async () => {
  const { read, answer, settle } = controlledReads();
  const { result } = renderHook(() => useGitHubPodsCatalog(true, read));
  // The old answer arrives before React has shown the change and ended the old read.
  await act(async () => {
    window.dispatchEvent(new Event(GITHUB_CONNECTORS_CHANGED_EVENT));
    await answer(0, [POD]);
  });
  expect(result.current).toMatchObject({ loading: true, pods: [] });
  expect(result.current.admitPick(POD.id)).toBe(false);
  await settle(1, []);
  expect(result.current).toMatchObject({ loading: false, failed: false, pods: [] });
});

it("shares parallel catalog reads until the last window leaves or the connectors change", () => {
  const pending = deferred<readonly GitHubPodView[]>();
  const read = vi.fn((_signal?: AbortSignal) => pending.promise);
  const first = renderHook(() => useGitHubPodsCatalog(true, read));
  const other = renderHook(() => useGitHubPodsCatalog(true, read));
  expect(read).toHaveBeenCalledTimes(1);
  first.unmount();
  expect(read.mock.calls[0]?.[0]?.aborted).toBe(false);
  act(() => {
    window.dispatchEvent(new Event(GITHUB_CONNECTORS_CHANGED_EVENT));
  });
  expect(read.mock.calls[0]?.[0]?.aborted).toBe(true);
  expect(read).toHaveBeenCalledTimes(2);
  other.unmount();
  expect(read.mock.calls[1]?.[0]?.aborted).toBe(true);
  pending.resolve([]);
});
