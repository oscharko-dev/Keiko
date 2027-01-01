import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_RUNTIME_STATE_NAMES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES,
  CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import {
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeState,
} from "./coding-workbench-live-state";
import {
  getCodingWorkbenchRuntimeRevertState,
  revertCodingWorkbenchRuntime,
} from "./coding-workbench-runtime-api";
import { createRevertMutation } from "./coding-workbench-runtime-mutations";

const UPDATED_AT = "2026-07-13T12:00:00.000Z";

function snapshot(
  overrides: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state: "running",
    revision: 4,
    updatedAt: UPDATED_AT,
    runId: "run-1",
    ...overrides,
  } as CodingWorkbenchRuntimeSnapshot;
}

function stateWithRun(run: CodingWorkbenchRuntimeSnapshot | null): CodingWorkbenchRuntimeState {
  return {
    ...createInitialCodingWorkbenchRuntimeState(),
    run: { status: "ready", value: run, error: null },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("turn revert API", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the closed revert body to the run's revert route and reads back the snapshot", async () => {
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(snapshot())));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      revertCodingWorkbenchRuntime("run-1", {
        requestId: "request-1",
        expectedRevision: 4,
        action: "undo",
      }),
    ).resolves.toMatchObject({ runId: "run-1", revision: 4 });

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "/api/coding-workbench/runtime/runs/run-1/revert",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ requestId: "request-1", expectedRevision: 4, action: "undo" }),
      }),
    );
  });

  it("reads the counts over the revert channel and validates them against the contract", async () => {
    const revert = { staged: true, fileCount: 2, additions: 12, deletions: 4 };
    const fetchMock = vi
      .fn()
      .mockImplementation(() => Promise.resolve(jsonResponse({ session: "active", revert })));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getCodingWorkbenchRuntimeRevertState("run-1")).resolves.toEqual({
      session: "active",
      revert,
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/coding-workbench/runtime/runs/run-1/revert");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ cache: "no-store" });
  });

  it.each([
    [
      "a path smuggled into the counts",
      {
        session: "active",
        revert: { staged: false, fileCount: 1, additions: 1, deletions: 0, path: "a.ts" },
      },
    ],
    [
      "counts on an unpaired answer",
      { session: "unpaired", revert: { staged: false, fileCount: 1, additions: 1, deletions: 0 } },
    ],
    [
      "a negative count",
      { session: "active", revert: { staged: false, fileCount: -1, additions: 0, deletions: 0 } },
    ],
    ["an unknown session facet", { session: "other" }],
  ])("rejects %s as a contract violation", async (_name, body) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(body))),
    );

    await expect(getCodingWorkbenchRuntimeRevertState("run-1")).rejects.toMatchObject({
      code: "CONTRACT_VALIDATION_FAILED",
      status: 502,
    });
  });
});

describe("createRevertMutation", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(snapshot({ revision: 5 })))),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const approvedTarget = { runId: "run-1", revision: 4 };

  it("finishes a cut-off undo on an ended run only", () => {
    const finish = { ...approvedTarget, finishes: true } as const;
    const on = (state: CodingWorkbenchRuntimeSnapshot["state"]): CodingWorkbenchRuntimeState =>
      stateWithRun(snapshot({ state, revision: 4 }));

    expect(createRevertMutation("undo", on("recovery-required"), finish).expected).toEqual(
      approvedTarget,
    );
    expect(() => createRevertMutation("undo", on("running"), finish)).toThrow();
    expect(() => createRevertMutation("undo", on("recovery-required"), approvedTarget)).toThrow();
  });

  it.each(["undo", "restore"] as const)(
    "binds a %s to the observed run and revision with a fresh request id",
    async (action) => {
      const command = createRevertMutation(
        action,
        stateWithRun(snapshot({ revision: 4 })),
        action === "undo" ? { ...approvedTarget, includePaths: ["send.ts"] } : approvedTarget,
      );

      expect(command.expected).toEqual({ runId: "run-1", revision: 4 });
      expect(command.mayInstallNewRun).toBe(false);
      await expect(command.run(new AbortController().signal)).resolves.toMatchObject({
        revision: 5,
      });

      const fetchMock = vi.mocked(fetch);
      const [url, init] = fetchMock.mock.calls[0] ?? [];
      expect(url).toBe("/api/coding-workbench/runtime/runs/run-1/revert");
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({
        requestId: command.requestId,
        expectedRevision: 4,
        action,
        ...(action === "undo" ? { includePaths: ["send.ts"] } : {}),
      });
    },
  );

  it("refuses a confirmed undo when an intervening operation changes the run or revision", () => {
    for (const moved of [snapshot({ revision: 5 }), snapshot({ runId: "run-2" })]) {
      expect(() => createRevertMutation("undo", stateWithRun(moved), approvedTarget)).toThrowError(
        expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
      );
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends a different request id for every attempt", () => {
    const state = stateWithRun(snapshot());

    expect(createRevertMutation("undo", state, approvedTarget).requestId).not.toBe(
      createRevertMutation("undo", state, approvedTarget).requestId,
    );
  });

  // #3904 AC3 (owner decision 2026-10-24): a succeeded run is admitted too; the server holds its
  // runtime for the post-completion undo window and refuses the request once that window closed.
  it.each([
    ...CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES,
    ...CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES,
  ])("is admitted against a %s run", (runState) => {
    expect(() =>
      createRevertMutation("undo", stateWithRun(snapshot({ state: runState })), approvedTarget),
    ).not.toThrow();
  });

  it.each(
    CODING_WORKBENCH_RUNTIME_STATE_NAMES.filter(
      (name) =>
        !CODING_WORKBENCH_RUNTIME_REVERT_LIVE_STATES.includes(name) &&
        !CODING_WORKBENCH_RUNTIME_REVERT_HELD_STATES.includes(name),
    ),
  )("refuses to build a request for a run that is %s", (runState) => {
    expect(() =>
      createRevertMutation("undo", stateWithRun(snapshot({ state: runState })), approvedTarget),
    ).toThrowError(expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses to build a request without a run", () => {
    expect(() => createRevertMutation("restore", stateWithRun(null), approvedTarget)).toThrowError(
      expect.objectContaining({ code: "CODING_RUNTIME_ACTION_UNAVAILABLE" }),
    );
  });
});
