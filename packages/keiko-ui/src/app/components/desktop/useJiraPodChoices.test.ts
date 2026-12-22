import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { listAtlassianConnectors } from "@/lib/atlassian-connectors-api";
import * as clientDiagnostics from "@/lib/client-diagnostics";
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

it("waits for the newest read when a superseded request settles", async () => {
  type Listing = Awaited<ReturnType<typeof listAtlassianConnectors>>;
  let finishSuperseded!: (pods: Listing) => void;
  let failNewest!: (error: Error) => void;
  const read = vi
    .fn<typeof listAtlassianConnectors>()
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finishSuperseded = resolve;
      }),
    )
    .mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failNewest = reject;
      }),
    );
  const { result } = renderHook(() => usePodChoices(read, true));
  act(() => result.current.reload());
  expect(read).toHaveBeenCalledTimes(2);

  await act(async () => finishSuperseded([]));
  expect(result.current.loading).toBe(true);

  await act(async () => failNewest(new Error("synthetic read failure")));
  expect(result.current.loading).toBe(false);
  expect(result.current.failed).toBe(true);
});

it("records a failure of a superseded read, but keeps what the newer one found", async () => {
  let failSuperseded!: (error: Error) => void;
  const read = vi
    .fn<typeof listAtlassianConnectors>()
    .mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        failSuperseded = reject;
      }),
    )
    .mockResolvedValue([]);
  const { result } = renderHook(() => usePodChoices(read, true));
  await act(async () => result.current.reload());
  expect(result.current).toMatchObject({ loading: false, failed: false });
  const report = vi.spyOn(clientDiagnostics, "reportClientDiagnostic");
  await act(async () => failSuperseded(new Error("synthetic late failure")));
  expect(result.current).toMatchObject({ loading: false, failed: false });
  expect(report).toHaveBeenCalledExactlyOnceWith(
    "Jira Pods could not be loaded.",
    expect.objectContaining({ kind: "other" }),
  );
  report.mockRestore();
});
