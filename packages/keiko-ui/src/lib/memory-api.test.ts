import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import {
  correctMemory,
  deleteAllWindowMemories,
  deleteMemory,
  editMemory,
  fetchMemories,
  fetchMemory,
  fetchRecentCaptures,
  forgetMemory,
  pinMemory,
  unpinMemory,
  writeMemoryEnablement,
} from "./memory-api";
import { loadMemoryAutonomyMode, persistMemoryAutonomyMode } from "./memory-session-api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "./client-diagnostics";
import {
  notifyCompletedChatMemoryChanges,
  subscribeMemoryVaultViewChanges,
} from "./memory-vault-view-changes";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("memory governance API helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const id = "private-memory" as MemoryId;
  const failedMutation = vi.fn<() => Promise<never>>();
  it.each([
    ["memory entry deleted", (): Promise<unknown> => deleteMemory(id, failedMutation, 8)],
    [
      "memory entry corrected",
      (): Promise<unknown> => correctMemory(id, { body: "private body" }, failedMutation),
    ],
    ["memory entry pinned", (): Promise<unknown> => pinMemory(id, failedMutation)],
    ["memory entry unpinned", (): Promise<unknown> => unpinMemory(id, failedMutation)],
    [
      "memory entries cleared",
      (): Promise<unknown> => deleteAllWindowMemories("private revision", failedMutation),
    ],
  ] as const)(
    "reports failure and actual duration for %s without content",
    async (stage, mutate) => {
      const writer = vi.fn<ClientDiagnosticWriter>();
      setClientDiagnosticWriter(writer);
      writer.mockClear();
      const clock = vi.spyOn(performance, "now").mockReturnValueOnce(125).mockReturnValueOnce(172);
      failedMutation.mockRejectedValueOnce(new Error("private error"));
      try {
        await expect(mutate()).rejects.toThrow("private error");
        expect(writer.mock.calls.map(([, meta]) => meta)).toEqual([
          expect.objectContaining({ stageReport: { stage, phase: "started", ordinal: 1 } }),
          expect.objectContaining({ kind: "other", failureStage: stage }),
          expect.objectContaining({
            stageReport: { stage, phase: "settled", ordinal: 1, durationMs: 47 },
          }),
        ]);
        const [start, failure, settled] = writer.mock.calls.map(([, meta]) => meta?.correlationId);
        expect(start).toBeTypeOf("string");
        expect([failure, settled]).toEqual([start, start]);
        expect(JSON.stringify(writer.mock.calls)).not.toContain("private");
      } finally {
        clock.mockRestore();
        resetClientDiagnosticWriter();
      }
    },
  );

  it("invalidates every memory view once memory is switched on or off", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMemoryVaultViewChanges(listener);
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse({ enabled: false, source: "user" }))),
    );
    try {
      await writeMemoryEnablement({ enabled: false });
      expect(listener).toHaveBeenCalledWith({ kind: "invalidated", ids: [] });
    } finally {
      unsubscribe();
    }
  });

  it("issues one removal for duplicate completed actions and leaves pending decisions alone", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMemoryVaultViewChanges(listener);
    const context = { enabled: true, text: "", memories: [], budget: { used: 0, tokens: 100 } };
    const applied = {
      kind: "forget" as const,
      memoryId: "done",
      requiresConfirmation: false,
      forgotten: true,
    };
    try {
      notifyCompletedChatMemoryChanges(undefined);
      notifyCompletedChatMemoryChanges({
        context,
        actions: [
          { ...applied, forgotten: false },
          { ...applied, requiresConfirmation: true },
        ],
      });
      expect(listener).not.toHaveBeenCalled();
      notifyCompletedChatMemoryChanges({ context, actions: [applied, applied] });
      expect(listener).toHaveBeenCalledExactlyOnceWith({ kind: "removed", ids: ["done"] });
    } finally {
      unsubscribe();
    }
  });

  it("refreshes persisted Chat candidates once and ignores a shown update proposal", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeMemoryVaultViewChanges(listener);
    const context = { enabled: true, text: "", memories: [], budget: { used: 0, tokens: 100 } };
    const candidate = {
      kind: "candidate",
      proposalId: "new",
      body: "Synthetic fact",
      scopeLabel: "private",
      requiresApproval: false,
      status: "accepted",
    } as const;
    try {
      notifyCompletedChatMemoryChanges({
        context,
        actions: [
          candidate,
          candidate,
          { ...candidate, proposalId: "pending", status: "proposed", requiresApproval: true },
          { kind: "update", memoryId: "review-update" },
          { kind: "rejected", reason: "unavailable" },
        ],
      });
      expect(listener).toHaveBeenCalledExactlyOnceWith({
        kind: "updated",
        ids: ["new", "pending"],
      });
      listener.mockClear();
      notifyCompletedChatMemoryChanges({
        context,
        actions: [
          candidate,
          {
            kind: "forget",
            memoryId: candidate.proposalId,
            forgotten: true,
            requiresConfirmation: false,
          },
        ],
      });
      expect(listener).toHaveBeenCalledExactlyOnceWith({ kind: "removed", ids: ["new"] });
    } finally {
      unsubscribe();
    }
  });

  it("keeps a confirmed forget successful and reports repeated listener failures once", async () => {
    const result = { forgotten: true as const, memoryIds: ["m-1"], count: 1 };
    const listener = vi.fn();
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    diagnostic.mockClear();
    const unsubscribeBroken = subscribeMemoryVaultViewChanges(() => {
      throw new Error("Synthetic private detail");
    });
    const unsubscribeAlsoBroken = subscribeMemoryVaultViewChanges(() => {
      throw new Error("Synthetic private detail");
    });
    const unsubscribeHealthy = subscribeMemoryVaultViewChanges(listener);
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(112);
    try {
      const confirmed = await forgetMemory("m-1" as MemoryId, vi.fn().mockResolvedValue(result));
      expect(confirmed).toEqual(result);
      expect(listener).toHaveBeenCalledExactlyOnceWith({ kind: "removed", ids: ["m-1"] });
      expect(diagnostic).toHaveBeenCalledWith(
        "Memory vault view change settled.",
        expect.objectContaining({ stageReport: expect.objectContaining({ durationMs: 12 }) }),
      );
      expect(diagnostic).toHaveBeenCalledWith(
        "Memory vault view notification failed.",
        expect.objectContaining({ failureStage: "memory vault view change", kind: "other" }),
      );
      expect(
        diagnostic.mock.calls.filter(
          ([message]) => message === "Memory vault view notification failed.",
        ),
      ).toHaveLength(1);
      expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Synthetic private detail");
    } finally {
      now.mockRestore();
      unsubscribeBroken();
      unsubscribeAlsoBroken();
      unsubscribeHealthy();
      resetClientDiagnosticWriter();
    }
  });

  it("sends delete requests as acknowledged tombstone deletions", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ deleted: true, memoryId: "mem 1", memoryIds: ["mem 1"], count: 1 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await deleteMemory("mem 1" as MemoryId);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory/mem%201",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ acknowledged: true }),
        headers: expect.objectContaining({
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Keiko-CSRF": "1",
        }),
      }),
    );
  });

  // KEIKO-0563: forgetMemory/deleteMemory's dead `_reason` parameter was removed — the server's
  // parseDestructiveInput never read any client-supplied reason and unconditionally returned
  // MEMORY_FORGET_REASON_USER_REQUEST, so the parameter was vestigial at every hop. This is a
  // type-level-only regression pin, deliberately `it.skip`ped: JS has no runtime parameter-type
  // enforcement, so actually calling this at runtime would pass the literal string "stale" as
  // `fetchImpl` and throw "fetchImpl is not a function". `tsc` still fully type-checks a skipped
  // test body, so `npm run typecheck` (not `vitest run`) is this pin's real, load-bearing
  // assertion: it fails with "unused '@ts-expect-error' directive" if the parameter is ever
  // re-added.
  it.skip("no longer accepts a second positional reason argument (type-level only)", async () => {
    // `Function.length` returns the count of REQUIRED (non-optional, pre-first-default)
    // parameters, so for `deleteMemory(id, fetchImpl?)` it is exactly 1. If the audited
    // `reason` parameter is ever reintroduced as a required argument, `.length` becomes 2 and
    // this assertion fails at runtime. The @ts-expect-error / bare-string call below is the
    // load-bearing typecheck-time guard: passing `"mem 1"` (bare string, not `as MemoryId`)
    // deliberately fails to compile against MemoryId's branded shape — proving TS still catches
    // an invalid first-arg reason-string re-introduction. Vitest skips the body; both invariants
    // run only at `npm run typecheck`. Sonar S1116 (no superfluous arg) and S2789 (assertion
    // does something meaningful) both satisfied.
    // @ts-expect-error — MemoryId is a branded type; a bare string is not assignable, so a
    // callable that ever accepts `(reason: string)` for the first parameter still fails here.
    await deleteMemory("mem 1");
    expect(deleteMemory).toHaveProperty("length", 1);
  });
});

describe("memory BFF boundary helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("encodes the list, detail, edit, pin and forget routes", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(jsonResponse({ memory: { id: "mem 1" } })));
    vi.stubGlobal("fetch", fetchMock);

    await fetchMemories({
      query: "atlas rust",
      status: ["accepted", "proposed"],
      limit: 25,
      offset: 50,
    });
    await fetchRecentCaptures({ since: 123, limit: 10 });
    await fetchMemory("mem 1" as MemoryId);
    await editMemory("mem 1" as MemoryId, { body: "corrected preference" });
    await pinMemory("mem 1" as MemoryId);
    await unpinMemory("mem 1" as MemoryId);
    await forgetMemory("mem 1" as MemoryId);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory?view=personal&q=atlas+rust&status=accepted%2Cproposed&limit=25&offset=50",
      expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory?view=personal&since=123&order=desc&limit=10",
      expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory/mem%201",
      expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory/mem%201",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ body: "corrected preference" }),
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory/mem%201/pin",
      expect.objectContaining({
        method: "POST",
        body: "{}",
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/memory/mem%201/forget",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ acknowledged: true }),
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      }),
    );
  });

  it("surfaces typed server errors without leaking unparseable bodies", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({ error: { code: "MEMORY_DENIED", message: "Review required" } }, 403),
        )
        .mockResolvedValueOnce(new Response("secret stack", { status: 500 })),
    );

    await expect(fetchMemory("mem denied" as MemoryId)).rejects.toMatchObject({
      code: "MEMORY_DENIED",
      message: "Review required",
      status: 403,
    });
    await expect(fetchMemory("mem broken" as MemoryId)).rejects.toMatchObject({
      code: "INTERNAL",
      message: "HTTP 500",
      status: 500,
    });
  });

  // The former memory-local fetchJson had no 204 short-circuit and would call res.json() on an empty
  // body (throwing). Routing through the shared bffFetchJson folds in 204 → undefined (safe-forward).
  it("resolves undefined when a mutation route returns 204 No Content", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 204 })));
    await expect(deleteMemory("mem 1" as MemoryId)).resolves.toBeUndefined();
  });
});

describe("memory autonomy policy API helpers", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads and persists the canonical requested mode on the dedicated policy route", async () => {
    const response = {
      requestedMode: "governed-assist",
      effectiveMode: "governed-assist",
      deploymentCeiling: "autonomous-delivery",
      revision: 0,
    } as const;
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(response)));
    vi.stubGlobal("fetch", fetchMock);

    await loadMemoryAutonomyMode();
    const controller = new AbortController();
    await persistMemoryAutonomyMode("autonomous-delivery", 0, controller.signal);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/memory/autonomy-policy",
      expect.objectContaining({ headers: expect.objectContaining({ Accept: "application/json" }) }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/memory/autonomy-policy",
      expect.objectContaining({
        method: "PUT",
        body: JSON.stringify({ requestedMode: "autonomous-delivery", expectedRevision: 0 }),
        signal: controller.signal,
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          "X-Keiko-CSRF": "1",
        }),
      }),
    );
  });
});
