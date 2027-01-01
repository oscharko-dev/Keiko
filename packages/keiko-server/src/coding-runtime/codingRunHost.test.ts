import { describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRunMemoriesUsed } from "@oscharko-dev/keiko-contracts";
import { retainedCodingRunOperations } from "./codingRunHost.js";
import type { CodingRetainedRunRecords } from "./codingRuntimeOrchestrator.js";
import type { CodingRuntimeRevertState } from "./codingRuntimeRevert.js";
import type { InterruptedRevertPort } from "./interruptedRevert.js";
import type { CodingRuntimeSnapshot } from "./codingRuntimeSnapshotStore.js";

const RUN_ID = "run-retained-memories";
const USED: CodingWorkbenchRunMemoriesUsed = {
  memories: [{ memoryId: "memory-1", bodyExcerpt: "Use Prettier.", via: "start" }],
  partial: true,
  unavailable: false,
};

function retained(
  record: CodingRuntimeSnapshot | undefined,
  memoriesUsed?: (runId: string) => CodingWorkbenchRunMemoriesUsed,
): ReturnType<typeof retainedCodingRunOperations> {
  return retainedCodingRunOperations({
    runId: RUN_ID,
    read: () => record,
    records: {} as CodingRetainedRunRecords,
    retry: () => Promise.resolve({ ok: false, failureCode: "invalid-intent" }),
    interruptedRevert: undefined,
    ...(memoriesUsed === undefined ? {} : { memoriesUsed }),
  });
}

describe("retainedCodingRunOperations memoriesUsed", () => {
  const record = { runId: RUN_ID } as CodingRuntimeSnapshot;

  it("lists a retired run's memories from the shared ledger, for that run only", () => {
    const asked: string[] = [];
    const operations = retained(record, (runId) => {
      asked.push(runId);
      return USED;
    });

    expect(operations.memoriesUsed(RUN_ID)).toEqual(USED);
    expect(operations.memoriesUsed("run-other")).toEqual({
      memories: [],
      partial: false,
      unavailable: false,
    });
    expect(asked).toEqual([RUN_ID]);
  });

  it("lists nothing once an actor claimed the run or without a ledger", () => {
    expect(retained(undefined, () => USED).memoriesUsed(RUN_ID)).toEqual({
      memories: [],
      partial: false,
      unavailable: false,
    });
    expect(retained(record).memoriesUsed(RUN_ID)).toEqual({
      memories: [],
      partial: false,
      unavailable: false,
    });
  });
});

describe("retainedCodingRunOperations after a cut-off undo", () => {
  const record = { runId: RUN_ID, revision: 7 } as CodingRuntimeSnapshot;
  const LEFT = {
    action: "undo",
    written: { count: 1, paths: ["a.txt"] },
    outstanding: { count: 1, paths: ["b.txt"] },
    byHand: { count: 0, paths: [] },
    unclear: { count: 0, paths: [] },
  } as const;
  const ASK = { requestId: "request-1", expectedRevision: 7, action: "undo" };
  const REASON = {
    staged: false,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    unavailable: "turn-not-recorded",
  } as const;

  function host(
    port: InterruptedRevertPort | undefined,
    undoUnavailable: () => CodingRuntimeRevertState = () => REASON,
  ): ReturnType<typeof retainedCodingRunOperations> {
    return retainedCodingRunOperations({
      runId: RUN_ID,
      read: () => record,
      records: {
        undoUnavailable,
        snapshot: () => ({ runId: RUN_ID }),
      } as unknown as CodingRetainedRunRecords,
      retry: () => Promise.resolve({ ok: false, failureCode: "invalid-intent" }),
      interruptedRevert: port,
    });
  }

  function port(finish: Awaited<ReturnType<InterruptedRevertPort["finish"]>>): {
    readonly [Name in keyof InterruptedRevertPort]: ReturnType<
      typeof vi.fn<InterruptedRevertPort[Name]>
    >;
  } {
    return {
      state: vi.fn<InterruptedRevertPort["state"]>(() => Promise.resolve(LEFT)),
      finish: vi.fn<InterruptedRevertPort["finish"]>(() => Promise.resolve(finish)),
      dismiss: vi.fn<InterruptedRevertPort["dismiss"]>(() => finish),
    };
  }

  it("shows a quarantined record before the restart reason without inventing file counts", async () => {
    const damaged = port({ ok: false, reason: "nothing-to-undo" });
    damaged.state.mockResolvedValue("damaged");
    await expect(host(damaged).revertState(RUN_ID)).resolves.toMatchObject({
      unavailable: "undo-record-damaged",
    });
  });

  it("asks about interrupted Undo before reporting a restart", async () => {
    const undoUnavailable = vi.fn(() => ({ ...REASON, unavailable: "keiko-restarted" as const }));
    const retained = host(
      port({ ok: true, fileCount: 0, additions: 0, deletions: 0 }),
      undoUnavailable,
    );
    await expect(retained.revertState(RUN_ID)).resolves.toMatchObject({ interrupted: LEFT });
    expect(undoUnavailable).not.toHaveBeenCalled();
  });

  it("tells what is left, and the reason for no undo only when nothing is", async () => {
    const left = port({ ok: true, fileCount: 1, additions: 0, deletions: 0 });
    await expect(host(left).revertState(RUN_ID)).resolves.toEqual({
      staged: false,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      interrupted: LEFT,
    });
    left.state.mockResolvedValue(undefined);
    await expect(host(left).revertState(RUN_ID)).resolves.toEqual(REASON);
    await expect(host(undefined).revertState(RUN_ID)).resolves.toEqual(REASON);
    await expect(host(left).revertState("run-other")).resolves.toBeUndefined();
  });

  it("finishes exactly the action asked for at the run's own revision", async () => {
    const left = port({ ok: true, fileCount: 1, additions: 0, deletions: 0 });
    await expect(host(left).submitRevert(RUN_ID, ASK, "corr-1")).resolves.toEqual({
      ok: true,
      snapshot: { runId: RUN_ID },
    });
    expect(left.finish).toHaveBeenCalledExactlyOnceWith(RUN_ID, "undo", "corr-1");
  });

  it("drops the notice when the person closes it, without a write", async () => {
    const left = port({ ok: true, fileCount: 0, additions: 0, deletions: 0 });
    await expect(
      host(left).submitRevert(RUN_ID, { ...ASK, action: "dismiss" }, "corr-2"),
    ).resolves.toMatchObject({ ok: true });
    expect(left.dismiss).toHaveBeenCalledExactlyOnceWith(RUN_ID, "corr-2");
    expect(left.finish).not.toHaveBeenCalled();
  });

  it.each([
    ["no object", null],
    ["another revision", { ...ASK, expectedRevision: 6 }],
    ["another action", { ...ASK, action: "commit" }],
    ["no request id", { ...ASK, requestId: 1 }],
    ["a field of its own", { ...ASK, includePaths: ["a.txt"] }],
  ])("refuses %s without a write", async (_name, input) => {
    const left = port({ ok: true, fileCount: 1, additions: 0, deletions: 0 });
    await expect(host(left).submitRevert(RUN_ID, input)).resolves.toEqual({
      ok: false,
      failureCode: "invalid-intent",
    });
    expect(left.finish).not.toHaveBeenCalled();
  });

  it("names why nothing was finished", async () => {
    await expect(
      host(port({ ok: false, reason: "workspace-changed" })).submitRevert(RUN_ID, ASK),
    ).resolves.toEqual({
      ok: false,
      failureCode: "invalid-intent",
      revertRefusalReason: "files-changed",
    });
    await expect(
      host(port({ ok: false, reason: "revert-failed" })).submitRevert(RUN_ID, ASK),
    ).resolves.toEqual({ ok: false, failureCode: "runtime-failed" });
    await expect(host(undefined).submitRevert(RUN_ID, ASK)).resolves.toMatchObject({ ok: false });
    await expect(
      host(port({ ok: false, reason: "revert-failed" })).submitRevert("run-other", ASK),
    ).resolves.toMatchObject({ ok: false });
  });
});
