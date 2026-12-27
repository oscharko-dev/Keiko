/**
 * Hook tests for useCodingWorkbenchEditorBridge.
 *
 * Regression context: before this hook existed, a Code task run had no way to register a live
 * editor-agent bridge session for its workspace root, so every `applyChangeset` tool call timed
 * out waiting for a session that never appeared — the run kept re-requesting file-edit approval
 * and never wrote anything. These tests prove the headless bridge registers a session for the
 * run's workspace root, auto-confirms a non-review changeset, and routes a review-required
 * changeset through `pendingReview`/`approve`/`deny` instead of silently discarding it.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  _resetEditorAgentBridgeStateForTests,
  EDITOR_SNAPSHOT_DEBOUNCE_MS,
} from "@/app/components/desktop/widgets/cards/editorAgentBridge";
import { ApiError } from "./api";
import type { ClientDiagnosticMeta } from "./client-diagnostics";
import { useCodingWorkbenchEditorBridge } from "./useCodingWorkbenchEditorBridge";

const postSnapshotSpy = vi.fn();
const postResultSpy = vi.fn();
const reportDiagnosticSpy = vi.fn<(message: string, meta?: ClientDiagnosticMeta) => void>();

vi.mock("./client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./client-diagnostics")>()),
  reportClientDiagnostic: (message: string, meta?: ClientDiagnosticMeta): void => {
    if (meta === undefined) reportDiagnosticSpy(message);
    else reportDiagnosticSpy(message, meta);
  },
}));

// `editorAgentBridge.ts` imports this same file via a different relative specifier
// (`../../../../../lib/api`); Vitest's mock registry keys by resolved module id, so mocking it
// once here from this file's own `./api` specifier intercepts both call sites. `ApiError` is the
// REAL class: the hook narrows on it to lift a failed decision's machine error code and correlation
// id, so a stubbed stand-in would make that narrowing untestable (and `instanceof undefined` throw).
vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  postEditorAgentSessionSnapshot: (snapshot: unknown, capability: string | undefined): unknown =>
    postSnapshotSpy(snapshot, capability),
  postEditorAgentActionResult: (body: unknown): unknown => postResultSpy(body),
}));

class FakeEventSource {
  public readonly listeners = new Map<string, EventListener[]>();
  public constructor(public readonly url: string) {}
  public addEventListener(type: string, listener: EventListener): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(listener);
    this.listeners.set(type, arr);
  }
  public removeEventListener(): void {
    // no-op for tests
  }
  public close(): void {
    // no-op for tests
  }
  public emit(type: string, data: unknown): void {
    const event = new MessageEvent(type, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

const createSourceSpy = vi.fn((url: string) => new FakeEventSource(url));

vi.mock("./safe-event-source", () => ({
  createSameOriginApiEventSource: (url: string): unknown => createSourceSpy(url),
}));

function latestSource(): FakeEventSource {
  const source = createSourceSpy.mock.results.at(-1)?.value;
  if (source === undefined) throw new Error("expected an authenticated event source");
  return source;
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
}

function emitApplyChangeset(
  source: FakeEventSource,
  sessionId: string,
  overrides: {
    readonly actionId?: string;
    readonly requiresReview?: boolean;
    readonly patch?: string;
  } = {},
): void {
  source.emit("editor-agent:action", {
    schemaVersion: "1",
    eventId: overrides.actionId ?? "event-1",
    type: "action",
    action: {
      schemaVersion: "1",
      actionId: overrides.actionId ?? "action-1",
      idempotencyKey: overrides.actionId ?? "key-1",
      sessionId,
      type: "applyChangeset",
      ...(overrides.requiresReview === undefined
        ? {}
        : { requiresReview: overrides.requiresReview }),
      changeset: {
        patch: overrides.patch ?? "diff --git a/x.ts b/x.ts\n",
        files: [{ file: "x.ts", expectedContentHash: "a".repeat(64) }],
      },
    },
  });
}

beforeEach(() => {
  _resetEditorAgentBridgeStateForTests();
  postSnapshotSpy
    .mockReset()
    .mockResolvedValue({ snapshot: null, bridgeDecisionCapability: "A".repeat(43) });
  postResultSpy.mockReset().mockResolvedValue({ result: { status: "succeeded" } });
  reportDiagnosticSpy.mockReset();
  createSourceSpy.mockClear();
  (globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;
});

afterEach(() => {
  _resetEditorAgentBridgeStateForTests();
  delete (globalThis as { EventSource?: unknown }).EventSource;
});

describe("useCodingWorkbenchEditorBridge — registration", () => {
  it("registers a session bound to the workspace root while a run is active", async () => {
    renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    expect(postSnapshotSpy).toHaveBeenCalled();
    const [snapshot] = postSnapshotSpy.mock.calls[0] as [{ workspaceRoot: string }];
    expect(snapshot.workspaceRoot).toBe("/repo/task-1");
  });

  it("never registers a session when no workspace is bound", async () => {
    renderHook(() =>
      useCodingWorkbenchEditorBridge({ root: null, runRoot: null, runId: "run-1", active: true }),
    );
    await flushMicrotasks();
    expect(postSnapshotSpy).not.toHaveBeenCalled();
  });

  it("never registers a session when the run is not active", async () => {
    renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: false,
      }),
    );
    await flushMicrotasks();
    expect(postSnapshotSpy).not.toHaveBeenCalled();
  });
});

describe("useCodingWorkbenchEditorBridge — applyChangeset", () => {
  it("auto-confirms a changeset that does not require review, without exposing pendingReview", async () => {
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "", { requiresReview: false });
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).toBeNull();
    expect(postResultSpy).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ status: "succeeded" }) }),
    );
  });

  it("exposes a review-required changeset as pendingReview with the parsed diff", async () => {
    const patch = [
      "diff --git a/x.ts b/x.ts",
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
    ].join("\n");
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "", { patch });
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).not.toBeNull();
    expect(result.current.pendingReview?.diff.files).toHaveLength(1);
    expect(postResultSpy).not.toHaveBeenCalled();
  });

  // Owner decision 2026-10-28: a governed changeset may carry 8 MiB. The operator is deciding about
  // the whole of it, so the review parses all of it: the shared parser's 512 KB display cut would
  // silently hide most of a large changeset the operator is about to approve.
  it("reviews a changeset larger than the 512 KB display cut in full, never truncated", async () => {
    const added = 20_000;
    const patch = [
      "--- /dev/null",
      "+++ b/data/rows.csv",
      `@@ -0,0 +1,${String(added)} @@`,
      ...Array.from(
        { length: added },
        (_, index) => `+${String(index).padStart(8, "0")},${"x".repeat(60)}`,
      ),
    ].join("\n");
    expect(patch.length).toBeGreaterThan(1_000_000);
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "", { patch });
    });
    await flushMicrotasks();
    const diff = result.current.pendingReview?.diff;
    expect(diff?.truncated).toBe(false);
    expect(diff?.files).toHaveLength(1);
    expect(diff?.files[0]?.addedLines).toBe(added);
    expect(diff?.files[0]?.truncated).toBe(false);
  });

  it("approve() posts a succeeded result and clears pendingReview", async () => {
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();
    act(() => {
      result.current.approve();
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).toBeNull();
    expect(postResultSpy).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ status: "succeeded" }) }),
    );
    expect(postResultSpy.mock.calls[0]?.[0]).not.toHaveProperty("reviewDecision");
  });

  it("deny() posts a failed result and clears pendingReview", async () => {
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();
    act(() => {
      result.current.deny();
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).toBeNull();
    // PR #3625 review: the Reject says so, so the server reads it as the human's decision.
    expect(postResultSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        reviewDecision: "rejected",
        result: expect.objectContaining({ status: "failed" }),
      }),
    );
  });

  it("retries a decision that hits a transient bridge-lease race instead of losing it", async () => {
    postResultSpy
      .mockRejectedValueOnce(new Error("BRIDGE_LEASE_INACTIVE"))
      .mockResolvedValue({ result: { status: "succeeded" } });
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();

    act(() => {
      result.current.approve();
    });
    await flushMicrotasks();
    // The first attempt rejected; the review must stay visible (marked deciding), not vanish.
    expect(result.current.pendingReview).not.toBeNull();
    expect(result.current.pendingReview?.deciding).toBe(true);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    await flushMicrotasks();

    expect(result.current.pendingReview).toBeNull();
    expect(postResultSpy).toHaveBeenCalledTimes(2);
  });

  it("forces a fresh bridge reconnect and retries once more when every attempt keeps failing", async () => {
    // Every attempt in the normal retry budget fails (a stale, silently-dead SSE stream that
    // never self-heals within that window); only the attempt made after a forced reconnect
    // succeeds. Proves the escalation path actually re-registers the session rather than giving
    // up once the bounded retry budget is spent.
    postResultSpy.mockRejectedValue(new Error("BRIDGE_LEASE_INACTIVE"));
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();
    const registrationsBeforeDecision = postSnapshotSpy.mock.calls.length;

    act(() => {
      result.current.approve();
    });

    // Drain the bounded retry budget (150 + 400 + 900ms) while every attempt keeps rejecting.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_600));
    });
    await flushMicrotasks();
    // Still deciding: the forced-reconnect escalation has not resolved yet.
    expect(result.current.pendingReview?.deciding).toBe(true);

    // Let the reconnect cycle's success settle: the next attempt after reconnect uses the base
    // (non-rejecting) resolved value queued in beforeEach once the "always reject" mock is cleared.
    postResultSpy.mockResolvedValue({ result: { status: "succeeded" } });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await flushMicrotasks();

    expect(result.current.pendingReview).toBeNull();
    // The forced reconnect re-registered a fresh snapshot for the same session.
    expect(postSnapshotSpy.mock.calls.length).toBeGreaterThan(registrationsBeforeDecision);
  });

  it("marks the review deliveryFailed instead of silently clearing it when every attempt fails", async () => {
    postResultSpy.mockRejectedValue(new Error("BRIDGE_LEASE_INACTIVE"));
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();

    act(() => {
      result.current.approve();
    });
    // Drain the full retry budget plus the forced-reconnect escalation, all still rejecting.
    await waitFor(
      () => {
        expect(result.current.pendingReview?.deciding).toBe(false);
      },
      { timeout: 5_000 },
    );

    expect(result.current.pendingReview).not.toBeNull();
    expect(result.current.pendingReview?.deliveryFailed).toBe(true);
    // F-09a: a rejection that is not an ApiError still gets ONE stable machine code — never an
    // absent reason. The bare `catch { return false }` this replaces discarded the error entirely.
    expect(result.current.pendingReview?.deliveryFailure).toEqual({
      code: "EDITOR_CHANGESET_DECISION_FAILED",
    });
  });

  // F-09a: the transport already carries a machine error code and, for a server-issued failure, a
  // correlation id. Both were thrown away in a bare catch, so the review could only say "could not
  // confirm this decision" — nothing to act on and nothing to report, on the one decision that
  // gates the run's file write.
  it("carries the machine error code and correlation id of an undelivered decision", async () => {
    const refused = new ApiError("BRIDGE_LEASE_INACTIVE", "Lease inactive.", 409);
    refused.correlationId = "ui-correlation-7";
    postResultSpy.mockRejectedValue(refused);
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();

    act(() => {
      result.current.approve();
    });
    await waitFor(
      () => {
        expect(result.current.pendingReview?.deliveryFailed).toBe(true);
      },
      { timeout: 5_000 },
    );

    expect(result.current.pendingReview?.deliveryFailure).toEqual({
      code: "BRIDGE_LEASE_INACTIVE",
      correlationId: "ui-correlation-7",
    });
    // The review stays actionable: the decision is still the operator's to repeat.
    expect(result.current.pendingReview?.deciding).toBe(false);

    // A request that never reached the BFF at all (bare `fetch` rejects with a TypeError, and
    // nothing wraps it) is a different operator problem from a BFF that answered and refused, so
    // it must not borrow the refusal's code.
    postResultSpy.mockRejectedValue(new TypeError("Failed to fetch"));
    act(() => {
      result.current.retry();
    });
    await waitFor(
      () => {
        expect(result.current.pendingReview?.deliveryFailure).toEqual({
          code: "EDITOR_CHANGESET_DECISION_UNREACHABLE",
        });
      },
      { timeout: 5_000 },
    );
  });

  it("retry() resubmits the same decision after a deliveryFailed review", async () => {
    postResultSpy.mockRejectedValue(new Error("BRIDGE_LEASE_INACTIVE"));
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();

    act(() => {
      result.current.deny();
    });
    await waitFor(
      () => {
        expect(result.current.pendingReview?.deliveryFailed).toBe(true);
      },
      { timeout: 5_000 },
    );

    const expiredRetry = result.current.retry;
    postResultSpy.mockReset().mockResolvedValue({ result: { status: "failed" } });
    act(() => {
      result.current.retry();
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).toBeNull();
    // The retried decision is the original one (deny → "failed"), not a fresh approve.
    expect(postResultSpy).toHaveBeenCalledWith(
      expect.objectContaining({ result: expect.objectContaining({ status: "failed" }) }),
    );
    postResultSpy.mockClear();
    const next = latestSource();
    act(() => {
      emitApplyChangeset(next, sessionId ?? "", { actionId: "action-2" });
      expiredRetry();
    });
    await flushMicrotasks();
    expect(postResultSpy).not.toHaveBeenCalled();
    expect(result.current.pendingReview?.actionId).toBe("action-2");
  });

  it("ignores a second approve() while the first decision is still in flight", async () => {
    let releasePost: (() => void) | undefined;
    postResultSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePost = () => resolve({ result: { status: "succeeded" } });
        }),
    );
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");
    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();

    act(() => {
      result.current.approve();
      result.current.approve();
      result.current.deny();
    });
    await flushMicrotasks();
    expect(postResultSpy).toHaveBeenCalledTimes(1);

    releasePost?.();
    await flushMicrotasks();
    expect(result.current.pendingReview).toBeNull();
  });
});

// Workbench audit, 2026-09-03: before this lock, the headless bridge re-registered its session against
// whatever workspace the shell's active binding happened to point at, so an unrelated workspace
// switch mid-run silently re-targeted a still-live run's file edits at the wrong root.
describe("useCodingWorkbenchEditorBridge — run-bound root", () => {
  it("keeps the session bound to the run's original root when the active workspace switches mid-run", async () => {
    const { rerender } = renderHook(
      (props: { root: string }) =>
        useCodingWorkbenchEditorBridge({
          root: props.root,
          runId: "run-1",
          active: true,
          runRoot: "/repo/task-1",
        }),
      { initialProps: { root: "/repo/task-1" } },
    );
    await flushMicrotasks();
    expect(postSnapshotSpy).toHaveBeenCalledTimes(1);
    const [firstSnapshot] = postSnapshotSpy.mock.calls[0] as [{ workspaceRoot: string }];
    expect(firstSnapshot.workspaceRoot).toBe("/repo/task-1");

    // The operator switches the desktop's active workspace to an unrelated repository while this
    // run is still live — an ordinary, reachable action nothing warns them not to take.
    rerender({ root: "/repo/other-workspace" });
    await flushMicrotasks();
    // The re-registration this new (unlocked) `root` would otherwise trigger is itself debounced
    // (EDITOR_SNAPSHOT_DEBOUNCE_MS, a REAL 300ms timer) — flushing only microtasks would let this
    // assertion pass even without the fix, since that timer never gets to fire. Wait past it for
    // real so a still-unlocked root has every chance to prove itself.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    // The invariant this pin exists for: no registration EVER names the workspace the operator
    // switched to. It now also pins the other half (#3381 review) — the session keeps being
    // maintained for the run's own root instead of going inert. The earlier
    // `toHaveBeenCalledTimes(1)` recorded that inertness (the switch tore the session down, which
    // cancelled the mount-time debounced refresh), and inertness is the defect: a run whose
    // `applyChangeset` calls have no session to reach cannot land a single governed edit, however
    // valid its server-side authority still is. Counting is therefore replaced by the stronger
    // statement — every root ever registered is the run's — which no wrong-root regression can pass.
    const registeredRoots = postSnapshotSpy.mock.calls.map(
      ([snapshot]) => (snapshot as { workspaceRoot: string }).workspaceRoot,
    );
    expect(registeredRoots).not.toContain("/repo/other-workspace");
    expect(new Set(registeredRoots)).toStrictEqual(new Set(["/repo/task-1"]));
  });

  // #3381 review: the server binds a new run to the workspace pointer it reads SYNCHRONOUSLY when
  // Start arrives, and only then awaits runtime startup — so the response carrying `runId` can land
  // long after the operator moved that pointer. Locking onto the live root at that moment binds the
  // session to a workspace this run has no authority over, and leaves the run's real root with no
  // session at all, so every governed edit it makes fails.
  it("locks a delayed Start onto its submission-time root, not the live one", async () => {
    const { rerender } = renderHook(
      (props: { root: string; runId: string | undefined }) =>
        useCodingWorkbenchEditorBridge({
          root: props.root,
          runId: props.runId,
          active: true,
          runRoot: "/repo/task-1",
        }),
      { initialProps: { root: "/repo/task-1", runId: undefined as string | undefined } },
    );
    await flushMicrotasks();
    expect(postSnapshotSpy).not.toHaveBeenCalled();

    // The operator switches the singleton workspace pointer while Start is still in flight.
    rerender({ root: "/repo/other-workspace", runId: undefined });
    await flushMicrotasks();

    // The delayed Start response lands: the run id appears while the live pointer names B.
    rerender({ root: "/repo/other-workspace", runId: "run-1" });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(postSnapshotSpy).toHaveBeenCalled();
    for (const call of postSnapshotSpy.mock.calls) {
      const [snapshot] = call as [{ workspaceRoot: string }];
      expect(snapshot.workspaceRoot).toBe("/repo/task-1");
    }
  });

  // The consequence half of the same finding: a run whose session was torn down by an unrelated
  // pointer move cannot land the edit it is asking the operator to approve.
  it("still serves the run's changeset review after the pointer moves to another workspace", async () => {
    const { result, rerender } = renderHook(
      (props: { root: string }) =>
        useCodingWorkbenchEditorBridge({
          root: props.root,
          runId: "run-1",
          active: true,
          runRoot: "/repo/task-1",
        }),
      { initialProps: { root: "/repo/task-1" } },
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId = new URL(source.url, "https://example.test").searchParams.get("sessionId");

    rerender({ root: "/repo/other-workspace" });
    await flushMicrotasks();

    act(() => {
      emitApplyChangeset(source, sessionId ?? "");
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).not.toBeNull();
  });

  // #4698 review: a recovered run whose own workspace is not yet identified used to arm from the
  // live root, so the session served the workspace the person had selected since.
  it("registers no session while the run's own root is unresolved, whatever the live root", async () => {
    renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/other-workspace",
        runRoot: null,
        runId: "run-1",
        active: true,
      }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(postSnapshotSpy).not.toHaveBeenCalled();
  });

  it("re-registers a fresh session once a new run starts after a workspace switch", async () => {
    const { rerender } = renderHook(
      (props: { root: string; runId: string }) =>
        useCodingWorkbenchEditorBridge({
          root: props.root,
          runId: props.runId,
          active: true,
          runRoot: props.root,
        }),
      { initialProps: { root: "/repo/task-1", runId: "run-1" } },
    );
    await flushMicrotasks();

    // Workspace switch mid-run: the session must not follow it (asserted above). A brand new run
    // starting in the now-active workspace is a different story — it re-arms the lock from scratch.
    rerender({ root: "/repo/other-workspace", runId: "run-2" });
    await flushMicrotasks();

    const [latestSnapshot] = postSnapshotSpy.mock.calls.at(-1) as [{ workspaceRoot: string }];
    expect(latestSnapshot.workspaceRoot).toBe("/repo/other-workspace");
  });
});

// Epic #3384 cascade, end-to-end run 2026-09-05: a run this window observed as active whose
// headless bridge session could not be registered used to stay that way forever — nothing in the
// ordinary prop-driven (re)subscribe (keyed on `enabled`/`agentSessionId`, neither of which changes
// merely because a registration attempt failed) ever retried it, so every `keiko_changeset_edit`
// kept being refused NO_ACTIVE_SESSION until the operator reloaded the page. These tests hold the
// hook to actually retrying via the existing `forceReconnect` lever for as long as the run stays
// active and registration keeps failing — including a SECOND consecutive failure, which a naive
// "retry once on failure" implementation would miss.
describe("useCodingWorkbenchEditorBridge — registration retry", () => {
  it("does not force a reconnect cycle while registration keeps succeeding", async () => {
    renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await flushMicrotasks();
    expect(createSourceSpy).toHaveBeenCalledTimes(1);
    // Give any (wrongly triggered) retry cycle every chance to run — it must not, since nothing
    // ever failed.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    expect(createSourceSpy).toHaveBeenCalledTimes(1);
  });

  it("retries registration via a forced reconnect after a failed attempt without any external trigger", async () => {
    postSnapshotSpy.mockRejectedValueOnce(new Error("network unreachable"));
    postSnapshotSpy.mockResolvedValue({
      snapshot: null,
      bridgeDecisionCapability: "A".repeat(43),
    });
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    // The first registration attempt fails and is surfaced.
    await waitFor(
      () => {
        expect(result.current.bridgeUnavailable).toBe(true);
      },
      { timeout: 2_000 },
    );
    // Nothing about `root`/`runId`/`active` changed and nothing external retried it — only the
    // hook's own forced reconnect can make a second attempt happen, and it does. Wait for the
    // (monotonic, never-regressing) call count rather than `bridgeUnavailable` itself, which dips
    // transiently to `false` mid-cycle (`enabled` goes false for the ~120ms the reconnect is
    // suspended, and `bridgeUnavailable` is defined as `enabled && registrationFailed`).
    await waitFor(
      () => {
        expect(postSnapshotSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 2_000 },
    );
    const lastSnapshot = postSnapshotSpy.mock.calls.at(-1)?.[0] as { workspaceRoot: string };
    expect(lastSnapshot.workspaceRoot).toBe("/repo/task-1");
    await waitFor(() => {
      expect(result.current.bridgeUnavailable).toBe(false);
    });
    // The now-registered session actually forms a live bridge — the shared registry never opens
    // a stream for a session that never registered a capability.
    await waitFor(() => {
      expect(createSourceSpy).toHaveBeenCalled();
    });

    // Recovery holds: it does not flip back to unavailable once healthy.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    expect(result.current.bridgeUnavailable).toBe(false);
  });

  it("keeps retrying across a second consecutive failure instead of giving up after the first retry", async () => {
    postSnapshotSpy
      .mockRejectedValueOnce(new Error("network unreachable"))
      .mockRejectedValueOnce(new Error("network unreachable"))
      .mockResolvedValue({ snapshot: null, bridgeDecisionCapability: "A".repeat(43) });
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    // A naive "retry exactly once" implementation would get stuck after the second failure and
    // never reach a third attempt. `bridgeUnavailable` dips transiently to `false` mid-cycle
    // (`enabled` itself goes false for the ~120ms the reconnect is suspended), so the call count
    // — monotonic, never regresses — is the reliable signal that a genuine THIRD attempt was made.
    await waitFor(
      () => {
        expect(postSnapshotSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
      },
      { timeout: 3_000 },
    );
    await waitFor(() => {
      expect(result.current.bridgeUnavailable).toBe(false);
    });
  });
});

// Lab 2026-09-26: a stopped run kept its change review card and "Waiting for your approval" footer.
// The server cancels the queued action and reports it on the bridge; a run that is no longer live
// has nothing left to review either.
describe("useCodingWorkbenchEditorBridge — settled review", () => {
  function emitResult(
    source: FakeEventSource,
    sessionId: string,
    actionId: string,
    outcome: "CANCELLED" | "TIMED_OUT" | "approved" | "denied" = "CANCELLED",
  ): void {
    source.emit("editor-agent:result", {
      schemaVersion: "1",
      eventId: `event-${actionId}-cancelled`,
      type: "result",
      result: {
        schemaVersion: "1",
        actionId,
        sessionId,
        status: outcome === "approved" ? "succeeded" : "failed",
        ...(outcome === "CANCELLED" || outcome === "TIMED_OUT"
          ? { failure: { code: outcome, message: "Review closed." } }
          : {}),
      },
    });
  }

  async function reviewing(active = true): Promise<{
    readonly result: { readonly current: ReturnType<typeof useCodingWorkbenchEditorBridge> };
    readonly rerender: (props: { readonly active: boolean; readonly runId?: string }) => void;
    readonly source: FakeEventSource;
    readonly sessionId: string;
  }> {
    const hook = renderHook(
      (props: { readonly active: boolean; readonly runId?: string }) =>
        useCodingWorkbenchEditorBridge({
          root: "/repo/task-1",
          runRoot: "/repo/task-1",
          runId: props.runId ?? "run-1",
          active: props.active,
        }),
      { initialProps: { active } },
    );
    await flushMicrotasks();
    const source = latestSource();
    const sessionId =
      new URL(source.url, "https://example.test").searchParams.get("sessionId") ?? "";
    act(() => {
      emitApplyChangeset(source, sessionId);
    });
    await flushMicrotasks();
    expect(hook.result.current.pendingReview).not.toBeNull();
    return { result: hook.result, rerender: hook.rerender, source, sessionId };
  }

  it.each(["action-1", "action-2"])(
    "uses the last queued action when a result for %s immediately follows",
    async (actionId) => {
      const { result, source, sessionId } = await reviewing();
      act(() => {
        emitApplyChangeset(source, sessionId, { actionId: "action-2" });
        emitResult(source, sessionId, actionId);
      });
      await flushMicrotasks();
      if (actionId === "action-2") expect(result.current.pendingReview).toBeNull();
      else expect(result.current.pendingReview?.actionId).toBe("action-2");
      expect(postResultSpy).not.toHaveBeenCalled();
    },
  );

  it.each(["approve", "deny", "retry"] as const)(
    "never lets a rendered card's %s decide a newer review",
    async (method) => {
      const { result, source, sessionId } = await reviewing();
      const previous = result.current[method];
      act(() => {
        emitResult(source, sessionId, "action-1");
        emitApplyChangeset(source, sessionId, { actionId: "action-2" });
        previous();
      });
      await flushMicrotasks();
      expect(postResultSpy).not.toHaveBeenCalled();
      expect(result.current.pendingReview?.actionId).toBe("action-2");
      act(() => {
        result.current.approve();
      });
      await flushMicrotasks();
      expect(postResultSpy).toHaveBeenCalledOnce();
      expect(postResultSpy.mock.calls[0]?.[0]).toMatchObject({
        result: { actionId: "action-2", status: "succeeded" },
      });
    },
  );

  it.each(["CANCELLED", "TIMED_OUT", "approved", "denied"] as const)(
    "reports only expired reviews when the editor replies %s",
    async (outcome) => {
      const { result, source, sessionId, rerender } = await reviewing();
      act(() => emitResult(source, sessionId, "action-1", outcome));
      await flushMicrotasks();
      expect(result.current.pendingReview).toBeNull();
      const expired = outcome === "CANCELLED" || outcome === "TIMED_OUT";
      expect(result.current.reviewExpired).toBe(expired);
      rerender({ active: false });
      expect(result.current.reviewExpired).toBe(expired);
      rerender({ active: true, runId: "run-2" });
      expect(result.current.reviewExpired).toBe(false);
      expect(postResultSpy).not.toHaveBeenCalled();
    },
  );

  it.each(["approve", "deny"] as const)(
    "closes %s once when the server no longer has the request and its result event was lost",
    async (method) => {
      const { result, source, sessionId } = await reviewing();
      const stale = new ApiError("ACTION_RESULT_NOT_PENDING", "No pending action.", 409);
      postResultSpy.mockRejectedValue(stale);
      const decide = result.current[method];
      act(decide);
      await flushMicrotasks();
      expect(result.current.pendingReview).toBeNull();
      expect(result.current.reviewExpired).toBe(false);
      expect(result.current.reviewUnconfirmed).toBe(true);
      act(() => {
        decide();
        result.current.retry();
      });
      expect(postResultSpy).toHaveBeenCalledOnce();
      act(() => emitApplyChangeset(source, sessionId, { actionId: "action-2" }));
      await flushMicrotasks();
      expect(result.current.reviewUnconfirmed).toBe(false);
      expect(result.current.pendingReview?.actionId).toBe("action-2");
    },
  );

  it("retries an inactive bridge lease and leaves no unknown decision on success", async () => {
    const { result } = await reviewing();
    vi.useFakeTimers();
    try {
      postResultSpy.mockRejectedValueOnce(
        new ApiError("BRIDGE_LEASE_INACTIVE", "Lease inactive.", 409),
      );
      act(result.current.approve);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      expect(postResultSpy).toHaveBeenCalledTimes(2);
      expect(result.current.pendingReview).toBeNull();
      expect(result.current.reviewExpired).toBe(false);
      expect(result.current.reviewUnconfirmed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retires the old notice before showing a different edit on the same run", async () => {
    const { result, source, sessionId } = await reviewing();
    act(() => emitResult(source, sessionId, "action-1", "TIMED_OUT"));
    await flushMicrotasks();
    expect(result.current.reviewExpired).toBe(true);
    act(() => emitApplyChangeset(source, sessionId, { actionId: "action-2" }));
    await flushMicrotasks();
    expect(result.current.pendingReview?.actionId).toBe("action-2");
    expect(result.current.reviewExpired).toBe(false);
  });

  it("does not move the card or its decision to a different live run", async () => {
    const { result, rerender } = await reviewing();
    const approve = result.current.approve;
    rerender({ active: true, runId: "run-2" });
    act(approve);
    expect(result.current.pendingReview).toBeNull();
    expect(result.current.reviewExpired).toBe(false);
    expect(postResultSpy).not.toHaveBeenCalled();
  });

  it.each(["succeeded", "failed", "CANCELLED", "TIMED_OUT"] as const)(
    "settles an in-flight reply of %s after the run ends without a false expiry",
    async (status) => {
      const { result, rerender, sessionId } = await reviewing();
      let reply: ((response: unknown) => void) | undefined;
      postResultSpy.mockReturnValueOnce(
        new Promise((resolve) => {
          reply = resolve;
        }),
      );
      act(status === "failed" ? result.current.deny : result.current.approve);
      rerender({ active: false });
      expect(result.current.pendingReview).toBeNull();
      expect(result.current.reviewExpired).toBe(false);
      const expired = status === "CANCELLED" || status === "TIMED_OUT";
      reply?.({
        result: {
          schemaVersion: "1",
          sessionId,
          actionId: "action-1",
          status: expired ? "failed" : status,
          ...(expired ? { failure: { code: status, message: "Review closed." } } : {}),
        },
      });
      await flushMicrotasks();
      expect(result.current.reviewExpired).toBe(expired);
      expect(postResultSpy).toHaveBeenCalledOnce();
    },
  );

  it("stops scheduled review delivery retries after the run ends", async () => {
    const { result, rerender } = await reviewing();
    vi.useFakeTimers();
    try {
      postResultSpy.mockRejectedValue(new Error("Cannot submit."));
      await act(async () => {
        result.current.approve();
        await Promise.resolve();
      });
      rerender({ active: false });
      await act(async () => {
        await vi.runAllTimersAsync();
      });
      expect(postResultSpy).toHaveBeenCalledOnce();
      expect(result.current.reviewExpired).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears the change review when the server cancels its action", async () => {
    const { result, source, sessionId } = await reviewing();
    act(() => {
      emitResult(source, sessionId, "action-1");
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).toBeNull();
    expect(postResultSpy).not.toHaveBeenCalled();
    // PR #3625 review: a settled review is routine, never a failure report; the server records how
    // it settled on the run's timeline.
    expect(reviewClosureReports()).toEqual([]);
  });

  it("keeps the change review when a result names another action", async () => {
    const { result, source, sessionId } = await reviewing();
    act(() => {
      emitResult(source, sessionId, "action-other");
    });
    await flushMicrotasks();
    expect(result.current.pendingReview).not.toBeNull();
  });

  it("clears the change review once the run is no longer live", async () => {
    const { result, rerender } = await reviewing();
    rerender({ active: false });
    await flushMicrotasks();
    expect(result.current.pendingReview).toBeNull();
    expect(result.current.reviewExpired).toBe(true);
    expect(postResultSpy).not.toHaveBeenCalled();
    expect(reviewClosureReports()).toEqual([]);
  });
});

function reviewClosureReports(): unknown[] {
  return reportDiagnosticSpy.mock.calls.filter(([message]) => message.includes("review closed"));
}

// Lab 2026-09-26: a second tab on the same run was refused the run's bridge lease on every attempt
// and re-registered about four times a second while the run stayed active. Failures in a row now
// double the wait before the next attempt, so a refused tab keeps trying without hammering.
describe("useCodingWorkbenchEditorBridge — registration backoff", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("backs off between failed registrations instead of retrying at a fixed pace", async () => {
    vi.useFakeTimers();
    const attemptTimes: number[] = [];
    postSnapshotSpy.mockImplementation(() => {
      attemptTimes.push(Date.now());
      return Promise.reject(leaseRefusal());
    });
    renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    // In steps, so React commits each failure's state and runs the retry effect it schedules.
    for (let elapsedMs = 0; elapsedMs < 110_000; elapsedMs += 50) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
    // PR #3625 review: pin the schedule, not an attempt count a fixed pace could also meet. Each
    // reconnect registers twice, on subscribe and on the snapshot debounce 300 ms later, and every
    // failure doubles the next wait. The pause before the next pair therefore grows fourfold — 240,
    // 960, 3 840 and 15 360 ms plus the 120 ms reconnect settle — until the 30-second ceiling holds.
    const intervals = attemptTimes.slice(1).map((time, index) => time - (attemptTimes[index] ?? 0));
    const debounced = intervals.filter((_, index) => index % 2 === 0);
    const pauses = intervals.filter((_, index) => index % 2 === 1);
    for (const interval of debounced) {
      expect(Math.abs(interval - EDITOR_SNAPSHOT_DEBOUNCE_MS)).toBeLessThanOrEqual(50);
    }
    const expectedPauses = [360, 1_080, 3_960, 15_480, 30_120, 30_120];
    expect(pauses.length).toBeGreaterThanOrEqual(expectedPauses.length);
    expectedPauses.forEach((expected, index) => {
      expect(Math.abs((pauses[index] ?? Number.NaN) - expected)).toBeLessThanOrEqual(50);
    });
    // One line per streak of failures, not one per attempt. PR #3625 review: it names the closed
    // kind of the refusal, the refused request's own id and the run, so a lease held by another tab
    // reads apart from a lost connection. #4117: a held lease is a closed outcome, so it is the
    // `lease` refusal on the info interaction line, not a warn browser failure.
    expect(reportDiagnosticSpy.mock.calls).toEqual([
      [
        "[keiko] coding workbench interaction: bridge-registration-refused",
        {
          codingWorkbenchInteraction: {
            interaction: "bridge-registration-refused",
            refusal: "lease",
          },
          correlationId: "corr-lease-refused",
          parentCorrelationId: "run-1",
        },
      ],
    ]);
  });

  it("stops re-registering a root the server's boundary refuses (#4117)", async () => {
    vi.useFakeTimers();
    const refused = new ApiError(
      "EDITOR_AGENT_ROOT_BINDING_INVALID",
      "The editor agent request is not authorized for this workspace root.",
      403,
    );
    refused.correlationId = "corr-root-refused";
    postSnapshotSpy.mockRejectedValue(refused);
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    for (let elapsedMs = 0; elapsedMs < 110_000; elapsedMs += 50) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
    }
    // The registration on subscribe and the debounced one, then nothing until the run or its root
    // changes: the lab showed 52 refused posts in one session before this.
    expect(postSnapshotSpy.mock.calls.length).toBeLessThanOrEqual(2);
    expect(result.current.bridgeUnavailable).toBe(true);
    expect(reportDiagnosticSpy.mock.calls).toEqual([
      [
        "[keiko] coding workbench interaction: bridge-registration-refused",
        {
          codingWorkbenchInteraction: {
            interaction: "bridge-registration-refused",
            refusal: "root-boundary",
          },
          correlationId: "corr-root-refused",
          parentCorrelationId: "run-1",
        },
      ],
    ]);
  });

  it("classifies a registration that never reached the server as unavailable", async () => {
    postSnapshotSpy.mockRejectedValue(new TypeError("Failed to fetch"));
    renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    await waitFor(() => {
      expect(reportDiagnosticSpy).toHaveBeenCalledWith(
        "[keiko] coding workbench bridge registration failed; retrying with backoff",
        expect.objectContaining({ errorKind: "unavailable", parentCorrelationId: "run-1" }),
      );
    });
  });
});

function leaseRefusal(): ApiError {
  const error = new ApiError("BRIDGE_CAPABILITY_INVALID", "The bridge lease is held.", 403);
  error.correlationId = "corr-lease-refused";
  return error;
}

describe("useCodingWorkbenchEditorBridge — bridgeUnavailable", () => {
  it("reports bridgeUnavailable while the run is active but registration keeps failing, and clears once it succeeds", async () => {
    postSnapshotSpy.mockRejectedValue(new Error("network unreachable"));
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: true,
      }),
    );
    expect(result.current.bridgeUnavailable).toBe(false);

    await waitFor(() => {
      expect(result.current.bridgeUnavailable).toBe(true);
    });

    postSnapshotSpy.mockResolvedValue({ snapshot: null, bridgeDecisionCapability: "A".repeat(43) });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await waitFor(() => {
      expect(result.current.bridgeUnavailable).toBe(false);
    });
  });

  it("never reports bridgeUnavailable while the run is not active", async () => {
    postSnapshotSpy.mockRejectedValue(new Error("network unreachable"));
    const { result } = renderHook(() =>
      useCodingWorkbenchEditorBridge({
        root: "/repo/task-1",
        runRoot: "/repo/task-1",
        runId: "run-1",
        active: false,
      }),
    );
    await flushMicrotasks();
    expect(result.current.bridgeUnavailable).toBe(false);
  });

  it("clears a stale registration failure for a new run rather than carrying the prior session's outcome", async () => {
    postSnapshotSpy.mockRejectedValue(new Error("network unreachable"));
    const { result, rerender } = renderHook(
      (props: { runId: string }) =>
        useCodingWorkbenchEditorBridge({
          root: "/repo/task-1",
          runRoot: "/repo/task-1",
          ...props,
          active: true,
        }),
      { initialProps: { runId: "run-1" } },
    );
    await waitFor(() => {
      expect(result.current.bridgeUnavailable).toBe(true);
    });

    postSnapshotSpy.mockResolvedValue({ snapshot: null, bridgeDecisionCapability: "A".repeat(43) });
    rerender({ runId: "run-2" });
    expect(result.current.bridgeUnavailable).toBe(false);
  });
});
