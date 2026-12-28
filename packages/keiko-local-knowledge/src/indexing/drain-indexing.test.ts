import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";

import { drainIndexingRun } from "./drain-indexing.js";
import type { IndexingEvent, IndexingResult } from "./types.js";

const POD = "cap-drain" as KnowledgeCapsuleId;

const RESULT: IndexingResult = {
  jobId: "job",
  capsuleId: POD,
  status: "succeeded",
  totalDocuments: 1,
  processedDocuments: 1,
  failedDocuments: 0,
  skippedDocuments: 0,
  vectorsPersisted: 1,
  startedAt: 0,
  finishedAt: 1,
};

const STARTED: IndexingEvent = {
  kind: "job-started",
  jobId: "job",
  capsuleId: POD,
  sourceIds: ["src-drain" as KnowledgeSourceId],
  startedAt: 0,
};

async function* run(
  events: readonly IndexingEvent[],
  order: string[],
): AsyncGenerator<IndexingEvent> {
  try {
    for (const event of events) yield await Promise.resolve(event);
  } finally {
    order.push("pod released");
  }
}

describe("drainIndexingRun", () => {
  it("publishes after the terminal event was reported and before the run gives its pod back", async () => {
    const order: string[] = [];

    const published = await drainIndexingRun(
      run([STARTED, { kind: "job-completed", jobId: "job", result: RESULT }], order),
      (event) => order.push(event.kind),
      ({ result }) => {
        order.push("published");
        return result;
      },
    );

    expect(published).toBe(RESULT);
    expect(order).toStrictEqual(["job-started", "job-completed", "published", "pod released"]);
  });

  it("publishes a run without a terminal event as one without a result", async () => {
    await expect(
      drainIndexingRun(run([STARTED], []), undefined, ({ result }) => ({ result })),
    ).resolves.toStrictEqual({ result: undefined });
  });

  it("closes the run and passes the error on when publishing fails", async () => {
    const order: string[] = [];

    await expect(
      drainIndexingRun(
        run([{ kind: "job-completed", jobId: "job", result: RESULT }], order),
        undefined,
        () => {
          throw new Error("store is locked");
        },
      ),
    ).rejects.toThrow("store is locked");

    expect(order).toStrictEqual(["pod released"]);
  });
});
