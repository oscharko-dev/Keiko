import { describe, expect, it } from "vitest";
import type { CodingWorkbenchRunMemoriesUsed } from "@oscharko-dev/keiko-contracts";
import { retainedCodingRunOperations } from "./codingRunHost.js";
import type { CodingRetainedRunRecords } from "./codingRuntimeOrchestrator.js";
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
