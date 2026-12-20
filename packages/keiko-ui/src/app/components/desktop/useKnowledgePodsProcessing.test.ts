import { describe, expect, it } from "vitest";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type { CapsuleListEntry } from "@/lib/local-knowledge-api";
import { knowledgePodsProcessing } from "./useKnowledgePodsProcessing";

function pod(overrides: Partial<CapsuleListEntry>): CapsuleListEntry {
  return {
    id: "cap" as KnowledgeCapsuleId,
    displayName: "Pod",
    lifecycleState: "ready",
    sourceCount: 1,
    updatedAt: 1,
    ...overrides,
  };
}

const run = {
  status: "running",
  startedAt: 1,
  totalDocuments: 4,
  processedDocuments: 1,
  failedDocuments: 0,
  skippedDocuments: 1,
  resumableDocuments: 0,
} as const;

describe("knowledgePodsProcessing", () => {
  it("is at rest without a processing pod", () => {
    expect(knowledgePodsProcessing([pod({})])).toEqual({ processing: false, share: undefined });
  });

  it("adds the documents of every processing pod into one share", () => {
    expect(
      knowledgePodsProcessing([
        pod({ lifecycleState: "indexing", latestRun: run }),
        pod({ lifecycleState: "indexing", latestRun: { ...run, totalDocuments: 6 } }),
      ]),
    ).toEqual({ processing: true, share: 4 / 10 });
  });

  it("does not count a run Keiko stopped by being closed", () => {
    expect(
      knowledgePodsProcessing([
        pod({ lifecycleState: "indexing", latestRun: { ...run, resumeJobId: "job-1" } }),
      ]).processing,
    ).toBe(false);
  });

  it("still shows a processing pod whose run is not listed yet, without a share", () => {
    expect(knowledgePodsProcessing([pod({ lifecycleState: "indexing" })])).toEqual({
      processing: true,
      share: undefined,
    });
  });
});
