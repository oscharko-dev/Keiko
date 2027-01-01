import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import * as knowledgeApi from "@/lib/local-knowledge-api";
import { useSourceRemoval } from "./use-source-removal";

const pod = "fixture-pod" as KnowledgeCapsuleId;

afterEach(() => {
  vi.restoreAllMocks();
});

it("keeps a successful removal inert until the document source is refreshed", async () => {
  const remove = vi.spyOn(knowledgeApi, "removeCapsuleSource");
  let finish = (): void => undefined;
  remove.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = (): void => resolve({ ok: true, capsuleId: pod });
      }),
  );
  const refresh = vi.fn();
  const { result } = renderHook(() => useSourceRemoval(pod, "fixture-source", refresh));

  act(() => result.current.ask());
  act(() => result.current.cancel());
  expect(result.current.asking).toBe(false);
  expect(remove).not.toHaveBeenCalled();
  act(() => result.current.ask());
  act(() => {
    void result.current.confirm();
    void result.current.confirm();
  });
  expect(result.current).toMatchObject({ asking: false, pending: true });
  expect(remove).toHaveBeenCalledExactlyOnceWith(pod, "fixture-source");
  expect(refresh).not.toHaveBeenCalled();

  await act(async () => finish());
  expect(result.current.pending).toBe(true);
  expect(refresh).toHaveBeenCalledOnce();
});

it("reports a refused removal and lets the person try again", async () => {
  const remove = vi
    .spyOn(knowledgeApi, "removeCapsuleSource")
    .mockRejectedValueOnce(new Error("Fixture source removal refused."))
    .mockResolvedValueOnce({ ok: true, capsuleId: pod });
  const refresh = vi.fn();
  const { result } = renderHook(() => useSourceRemoval(pod, "fixture-source", refresh));
  act(() => result.current.ask());
  await act(() => result.current.confirm());
  expect(result.current).toMatchObject({
    pending: false,
    error: "Fixture source removal refused.",
  });
  expect(refresh).toHaveBeenCalledOnce();

  act(() => result.current.ask());
  await act(() => result.current.confirm());
  expect(remove).toHaveBeenCalledTimes(2);
  expect(result.current).toMatchObject({ pending: true, error: null });
});
