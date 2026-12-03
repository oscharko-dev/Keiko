import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GitHubConnectionListResponse } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { ApiError } from "@/lib/api";
import { notifyGitHubConnectorsChanged } from "@/lib/github-pods-api";
import { useGitHubConnections } from "./useGitHubConnections";

// A production bundle may turn the default reader into a new function on every render. Its
// identity is no reason to read again: one mount reads once, a failure is not retried by itself,
// and only a change event or `reload` reads again.
describe("useGitHubConnections", () => {
  it.for([
    ["answers", (): Promise<GitHubConnectionListResponse> => Promise.resolve({ connections: [] })],
    [
      "fails",
      (): Promise<GitHubConnectionListResponse> =>
        Promise.reject(new ApiError("STATIC_EVIDENCE_UNEXPECTED_API", "Not served.", 501)),
    ],
  ] as const)(
    "reads once when its reader is a new function on every render and the server %s",
    async ([, answer]) => {
      const read = vi.fn((_signal?: AbortSignal) => answer());
      const { result } = renderHook(() => useGitHubConnections((signal) => read(signal)));
      await waitFor(() => {
        expect(result.current.loading).toBe(false);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(read).toHaveBeenCalledOnce();
      act(() => {
        notifyGitHubConnectorsChanged();
      });
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(2);
      });
      act(() => {
        result.current.reload();
      });
      await waitFor(() => {
        expect(read).toHaveBeenCalledTimes(3);
      });
    },
  );
});
