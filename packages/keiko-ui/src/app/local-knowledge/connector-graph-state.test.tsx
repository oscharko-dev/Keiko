import { act, cleanup, renderHook, type RenderHookResult } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type { fetchCapsules, fetchCapsuleSets } from "@/lib/local-knowledge-api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import type {
  CapsuleListEntry,
  ConnectorGraphProps,
  ConnectorGraphState,
} from "./connector-graph-types";
import { useConnectorGraph } from "./connector-graph-state";

vi.mock("next/navigation", () => ({
  useRouter: (): { readonly push: (href: string) => void } => ({ push: vi.fn() }),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetClientDiagnosticWriter();
});

function pod(id: string, lifecycleState: CapsuleListEntry["lifecycleState"]): CapsuleListEntry {
  return {
    id: id as KnowledgeCapsuleId,
    displayName: "Synthetic Pod",
    lifecycleState,
    sourceCount: 1,
    updatedAt: 1,
  };
}
interface GraphFixture {
  readonly capsules: Mock<typeof fetchCapsules>;
  readonly sets: Mock<typeof fetchCapsuleSets>;
  readonly hook: RenderHookResult<ConnectorGraphState, unknown>;
}
function mountGraph(
  capsules: readonly CapsuleListEntry[],
  actions: Pick<ConnectorGraphProps, "startIndexingImpl" | "deleteCapsuleImpl"> = {},
): GraphFixture {
  const fetchCapsulesImpl = vi.fn<typeof fetchCapsules>().mockResolvedValue({ capsules });
  const fetchCapsuleSetsImpl = vi
    .fn<typeof fetchCapsuleSets>()
    .mockResolvedValue({ capsuleSets: [] });
  const hook = renderHook(() =>
    useConnectorGraph({ fetchCapsulesImpl, fetchCapsuleSetsImpl, ...actions }),
  );
  return { capsules: fetchCapsulesImpl, sets: fetchCapsuleSetsImpl, hook };
}
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}
async function advance(milliseconds = 2_000): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });
}
function visibility(state: DocumentVisibilityState): void {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

it("forgets a deletion only after a catalog confirms the pod is gone", async () => {
  const entry = pod("restored", "ready");
  const f = mountGraph([entry], {
    deleteCapsuleImpl: (capsuleId) => Promise.resolve({ ok: true, capsuleId }),
  });
  await flush();
  expect(f.hook.result.current.capsules).toEqual([entry]);

  // A stale read still lists the deleted pod.
  await act(async () => {
    f.hook.result.current.handleDeleteCapsule(entry.id);
    await Promise.resolve();
  });
  expect(f.hook.result.current.capsules).toEqual([]);

  f.capsules.mockRejectedValueOnce(new Error("offline"));
  act(() => f.hook.result.current.reload());
  await flush();
  expect(f.hook.result.current.loadStatus).toBe("error");

  act(() => f.hook.result.current.reload());
  await flush();
  expect(f.hook.result.current.capsules).toEqual([]);

  f.capsules.mockResolvedValueOnce({ capsules: [] });
  act(() => f.hook.result.current.reload());
  await flush();
  expect(f.hook.result.current.capsules).toEqual([]);

  // A later restore of the same catalog must be visible.
  act(() => f.hook.result.current.reload());
  await flush();
  expect(f.hook.result.current.capsules).toEqual([entry]);
});

it.each(["draft", "ready", "stale", "error"] as const)(
  "does not poll a catalog containing only %s Pods",
  async (state) => {
    const f = mountGraph([pod("synthetic", state)]);
    await flush();
    await advance(10_000);
    expect(f.capsules).toHaveBeenCalledOnce();
    expect(f.sets).toHaveBeenCalledOnce();
  },
);

it("keeps refreshing while any Pod indexes and stops when the final Pod settles", async () => {
  const f = mountGraph([pod("first", "indexing"), pod("second", "indexing")]);
  await flush();
  f.capsules.mockResolvedValue({ capsules: [pod("first", "ready"), pod("second", "indexing")] });
  await advance();
  expect(f.capsules).toHaveBeenCalledTimes(2);
  f.capsules.mockResolvedValue({ capsules: [pod("first", "ready"), pod("second", "error")] });
  await advance();
  expect(f.hook.result.current.capsules.map((capsule) => capsule.lifecycleState)).toEqual([
    "ready",
    "error",
  ]);
  await advance(10_000);
  act(() => visibility("visible"));
  expect(f.capsules).toHaveBeenCalledTimes(3);
  expect(f.sets).toHaveBeenCalledTimes(3);
  const signal = f.capsules.mock.lastCall?.[0]?.signal;
  expect(signal).toBeInstanceOf(AbortSignal);
  expect(signal?.aborted).toBe(false);
  expect(f.capsules).toHaveBeenLastCalledWith({ includeKnowledgePods: true, signal });
  expect(f.sets).toHaveBeenLastCalledWith({ includeKnowledgePods: true, signal });
  expect(f.sets.mock.lastCall?.[0]?.signal).toBe(signal);
});

it("pauses indexing refresh while hidden and catches up immediately when visible", async () => {
  const f = mountGraph([pod("synthetic", "indexing")]);
  await flush();
  await advance();
  act(() => visibility("hidden"));
  await advance(10_000);
  expect(f.capsules).toHaveBeenCalledTimes(2);
  f.capsules.mockResolvedValue({ capsules: [pod("synthetic", "ready")] });
  await act(async () => {
    visibility("visible");
    await Promise.resolve();
  });
  expect(f.capsules).toHaveBeenCalledTimes(3);
  expect(f.hook.result.current.capsules[0]?.lifecycleState).toBe("ready");
  await advance(10_000);
  expect(f.capsules).toHaveBeenCalledTimes(3);
});

it("does not arm indexing refresh in an initially hidden document", async () => {
  act(() => visibility("hidden"));
  const f = mountGraph([pod("synthetic", "indexing")]);
  await flush();
  await advance(10_000);
  expect(f.capsules).toHaveBeenCalledOnce();
  await act(async () => {
    visibility("visible");
    await Promise.resolve();
  });
  expect(f.capsules).toHaveBeenCalledTimes(2);
});

it("does not overlap a held refresh with another tick or visibility catch-up", async () => {
  const f = mountGraph([pod("synthetic", "indexing")]);
  await flush();
  let settle: ((response: Awaited<ReturnType<typeof fetchCapsules>>) => void) | undefined;
  const held = new Promise<Awaited<ReturnType<typeof fetchCapsules>>>((resolve) => {
    settle = resolve;
  });
  f.capsules.mockReturnValue(held);
  await advance();
  expect(f.hook.result.current.loadStatus).toBe("ready");
  await advance(10_000);
  act(() => visibility("visible"));
  expect(f.capsules).toHaveBeenCalledTimes(2);
  if (settle === undefined) throw new TypeError("Missing held catalog resolver");
  const resolve = settle;
  await act(async () => {
    resolve({ capsules: [pod("synthetic", "ready")] });
    await held;
  });
  await advance(10_000);
  expect(f.capsules).toHaveBeenCalledTimes(2);
});

it("removes the poll and visibility listener when the overview unmounts", async () => {
  const f = mountGraph([pod("synthetic", "indexing")]);
  await flush();
  f.hook.unmount();
  await advance(10_000);
  act(() => visibility("visible"));
  expect(f.capsules).toHaveBeenCalledOnce();
});

// The UI's library stops at ES2022, which has no Promise.withResolvers.
function pendingStart(): {
  readonly promise: Promise<{ ok: true; capsuleId: KnowledgeCapsuleId }>;
  readonly reject: (reason: Error) => void;
} {
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<{ ok: true; capsuleId: KnowledgeCapsuleId }>((_resolve, fail) => {
    reject = fail;
  });
  return { promise, reject };
}

it("keeps overlapping Pod actions and their failures independent", async () => {
  const pods = [pod("first", "draft"), pod("second", "draft")] as const;
  const [{ id: first }, { id: second }] = pods;
  const a = pendingStart();
  const b = pendingStart();
  const startIndexingImpl = vi
    .fn<NonNullable<ConnectorGraphProps["startIndexingImpl"]>>()
    .mockReturnValueOnce(a.promise)
    .mockReturnValueOnce(b.promise)
    .mockResolvedValue({ ok: true, capsuleId: first });
  const { hook } = mountGraph(pods, { startIndexingImpl });
  await flush();
  act(() => {
    hook.result.current.handleStartIndexing(first);
    hook.result.current.handleStartIndexing(second);
  });
  expect(hook.result.current.pendingActions.get(first)).toBe("index");
  expect(hook.result.current.pendingActions.get(second)).toBe("index");

  await act(async () => b.reject(new Error("second failed")));
  expect(hook.result.current.pendingActions).toEqual(new Map([[first, "index"]]));
  expect(hook.result.current.actionErrors.has(second)).toBe(true);
  await act(async () => a.reject(new Error("first failed")));
  expect(hook.result.current.pendingActions.size).toBe(0);
  expect(hook.result.current.actionErrors.size).toBe(2);

  await act(async () => hook.result.current.handleStartIndexing(first));
  expect(hook.result.current.actionErrors.has(first)).toBe(false);
  expect(hook.result.current.actionErrors.has(second)).toBe(true);
  act(() => hook.result.current.clearActionError(second));
  expect(hook.result.current.actionErrors.size).toBe(0);
});

it("starts refreshing after an accepted indexing action reloads an indexing Pod", async () => {
  const id = "synthetic" as KnowledgeCapsuleId;
  const startIndexingImpl = vi
    .fn<NonNullable<ConnectorGraphProps["startIndexingImpl"]>>()
    .mockResolvedValue({ ok: true, capsuleId: id });
  const f = mountGraph([pod(id, "draft")], { startIndexingImpl });
  await flush();
  f.capsules.mockResolvedValue({ capsules: [pod(id, "indexing")] });
  await act(async () => {
    f.hook.result.current.handleStartIndexing(id);
    await Promise.resolve();
  });
  expect(startIndexingImpl).toHaveBeenCalledWith(id);
  f.capsules.mockResolvedValue({ capsules: [pod(id, "ready")] });
  await advance();
  expect(f.hook.result.current.capsules[0]?.lifecycleState).toBe("ready");
  expect(f.capsules).toHaveBeenCalledTimes(3);
});

it("reports a failed refresh without its body and recovers on the next visible tick", async () => {
  const writer = vi.fn<ClientDiagnosticWriter>();
  setClientDiagnosticWriter(writer);
  const f = mountGraph([pod("synthetic", "indexing")]);
  await flush();
  const privateMessage = "Private document /private/operator@example.invalid";
  const correlationId = "a53ebd46-3100-4d33-9e1d-77282d977c30";
  f.capsules.mockRejectedValueOnce(Object.assign(new TypeError(privateMessage), { correlationId }));
  await advance();
  expect(f.hook.result.current.loadStatus).toBe("error");
  expect(f.hook.result.current.capsules[0]?.lifecycleState).toBe("indexing");
  expect(writer).toHaveBeenCalledWith(
    "Knowledge Pod catalog load failed.",
    expect.objectContaining({ correlationId }),
  );
  expect(JSON.stringify(writer.mock.calls)).not.toContain(privateMessage);
  f.capsules.mockResolvedValue({ capsules: [pod("synthetic", "ready")] });
  await advance();
  expect(f.hook.result.current.loadStatus).toBe("ready");
  expect(f.hook.result.current.loadError).toBeNull();
  await advance(10_000);
  expect(f.capsules).toHaveBeenCalledTimes(3);
});

it("keeps the failure while a later refresh is still reading, until one succeeds", async () => {
  const f = mountGraph([pod("synthetic", "indexing")]);
  await flush();
  f.capsules.mockRejectedValueOnce(new Error("list offline"));
  await advance();
  expect(f.hook.result.current.loadError).toBe("list offline");
  // Without the message its notice, and a focus on its Retry, would leave with every tick.
  let answer: ((response: Awaited<ReturnType<typeof fetchCapsules>>) => void) | undefined;
  f.capsules.mockReturnValue(
    new Promise((resolve) => {
      answer = resolve;
    }),
  );
  await advance();
  expect(f.capsules).toHaveBeenCalledTimes(3);
  expect(f.hook.result.current.loadError).toBe("list offline");
  await act(async () => answer?.({ capsules: [pod("synthetic", "ready")] }));
  expect(f.hook.result.current.loadError).toBeNull();
  expect(f.hook.result.current.loadStatus).toBe("ready");
});
