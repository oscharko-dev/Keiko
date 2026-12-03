import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { listAtlassianConnectors } from "@/lib/atlassian-connectors-api";
import { usePodChoices } from "./useJiraPodChoices";

// A production bundle may turn a caller's default reader into a new function on every render. Its
// identity is no reason to read again: one mount reads once, and only `reload` reads again.
it("reads once when its reader is a new function on every render", async () => {
  const read = vi.fn((): ReturnType<typeof listAtlassianConnectors> => Promise.resolve([]));
  const { result } = renderHook(() => usePodChoices(() => read(), true));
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
});
