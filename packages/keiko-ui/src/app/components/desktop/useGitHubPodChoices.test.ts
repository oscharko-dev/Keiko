import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { ApiError } from "@/lib/api";
import { useGitHubPodsCatalog } from "./useGitHubPodChoices";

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
    const { result } = renderHook(() => useGitHubPodsCatalog(true, (signal) => read(signal)));
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(read).toHaveBeenCalledOnce();
    act(() => {
      result.current.reload();
    });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
  },
);
