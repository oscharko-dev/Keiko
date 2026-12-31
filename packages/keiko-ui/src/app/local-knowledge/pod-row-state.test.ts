import { describe, expect, it } from "vitest";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type { CapsuleListEntry } from "./connector-graph-types";
import type { LocalKnowledgeCapsuleRunSummary } from "@oscharko-dev/keiko-contracts";
import { capsuleNeedsNewSearchModel, capsuleRowState, capsuleSetRowLevel } from "./pod-row-state";

function run(
  overrides: Partial<LocalKnowledgeCapsuleRunSummary> = {},
): LocalKnowledgeCapsuleRunSummary {
  return {
    status: "running",
    startedAt: 1,
    totalDocuments: 5,
    processedDocuments: 2,
    failedDocuments: 0,
    skippedDocuments: 0,
    resumableDocuments: 0,
    ...overrides,
  };
}

function capsule(overrides: Partial<CapsuleListEntry> = {}): CapsuleListEntry {
  return {
    id: "cap-1" as KnowledgeCapsuleId,
    displayName: "Pod",
    lifecycleState: "ready",
    sourceCount: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("capsuleRowState", () => {
  it.each([
    [{ lifecycleState: "indexing" }, "processing", "run", "pause"],
    [
      {
        lifecycleState: "ready",
        knowledgePod: {
          readiness: "degraded",
          queryEmbeddingAllowed: false,
          reindexRecommended: false,
          counts: {
            capsuleCount: 1,
            sourceCount: 1,
            documentCount: 0,
            chunkCount: 0,
            vectorCount: 0,
          },
        },
      },
      "needs-processing",
      "warn",
      "process-now",
    ],
    [{ lifecycleState: "ready" }, "ready", "ok", "use-in-chat"],
    [{ lifecycleState: "draft" }, "needs-processing", "warn", "process-now"],
    [{ lifecycleState: "stale" }, "needs-processing", "warn", "process-now"],
    [{ lifecycleState: "error" }, "failed", "danger", "retry"],
    [{ lifecycleState: "deleting" }, "deleting", "hint", undefined],
    [{ lifecycleState: "draft", sourceCount: 0 }, "empty", "hint", "add-documents"],
  ] as const)("maps %o to %s (%s) with next step %s", (overrides, kind, tone, next) => {
    const state = capsuleRowState(capsule(overrides));
    expect(state).toMatchObject({ kind, tone, next });
  });

  it.each(["ready", "error"] as const)(
    "shows an abandoned %s Pod as Interrupted",
    (lifecycleState) => {
      const interrupted = capsule({
        lifecycleState,
        latestRun: run({ status: "failed", lastErrorCode: "INDEXING_INTERRUPTED" }),
      });
      expect(capsuleRowState(interrupted)).toMatchObject({
        kind: "interrupted",
        tone: "warn",
        next: "continue",
      });
    },
  );

  it("asks for processing again, in amber, when the search model changed under the run", () => {
    const stopped = capsule({
      lifecycleState: "error",
      latestRun: run({ status: "failed", lastErrorCode: "INCOMPATIBLE_EMBEDDING_IDENTITY" }),
    });
    expect(capsuleRowState(stopped)).toMatchObject({
      kind: "needs-processing",
      tone: "warn",
      next: "process-now",
    });
    expect(capsuleNeedsNewSearchModel(stopped)).toBe(true);
    // Any other stop without a usable index stays a failure.
    const failed = capsule({
      lifecycleState: "error",
      latestRun: run({ status: "failed", lastErrorCode: "EMBEDDING_GATEWAY_UNAVAILABLE" }),
    });
    expect(capsuleRowState(failed).kind).toBe("failed");
    expect(capsuleNeedsNewSearchModel(failed)).toBe(false);
  });

  it.each(["embedding-mismatch", "reindex-recommended"] as const)(
    "asks a ready pod to be processed again after %s",
    (code) => {
      const state = capsuleRowState(
        capsule({
          knowledgePod: {
            readiness: "degraded",
            reindexRecommended: true,
            queryEmbeddingAllowed: false,
            guidance: { code, scope: "pod", tone: "warning" },
          },
        }),
      );
      expect(state).toMatchObject({ kind: "needs-processing", tone: "warn", next: "process-now" });
    },
  );

  // The list names the model's state for every pod, a guidance only where it has one.
  it("asks a ready pod on an earlier search model to be processed again without a guidance", () => {
    const left = capsule({
      knowledgePod: {
        readiness: "ready",
        reindexRecommended: false,
        queryEmbeddingAllowed: true,
        embeddingCompatibilityStatus: "incompatible",
      },
    });
    expect(capsuleRowState(left)).toMatchObject({ kind: "needs-processing", tone: "warn" });
  });

  it("keeps red for a real failure only", () => {
    const tones = (["draft", "indexing", "ready", "stale", "deleting", "error"] as const).map(
      (lifecycleState) => [lifecycleState, capsuleRowState(capsule({ lifecycleState })).tone],
    );
    expect(tones.filter(([, tone]) => tone === "danger")).toEqual([["error", "danger"]]);
  });
});

// A pod filled from Jira or Confluence has no folder: a run over its files cannot read anything.
describe("capsuleRowState — a pod filled by a connector", () => {
  const connectorPod = (overrides: Partial<CapsuleListEntry>): CapsuleListEntry =>
    capsule({ connectorAuthRef: "atlassian-cred:wiki", ...overrides });

  it.each([
    [{ lifecycleState: "stale" }, "needs-processing", "warn"],
    [{ lifecycleState: "draft" }, "needs-processing", "warn"],
    [{ lifecycleState: "draft", sourceCount: 0 }, "empty", "hint"],
    [{ lifecycleState: "error" }, "failed", "danger"],
    [{ lifecycleState: "stale", latestRun: run({ status: "cancelled" }) }, "paused", "hint"],
    [
      { lifecycleState: "indexing", latestRun: run({ resumeJobId: "job-1" }) },
      "interrupted",
      "warn",
    ],
  ] as const)("offers the sync for %o and keeps the state %s (%s)", (overrides, kind, tone) => {
    expect(capsuleRowState(connectorPod(overrides))).toMatchObject({ kind, tone, next: "sync" });
  });

  it.each([
    [{ lifecycleState: "ready" }, "use-in-chat"],
    [{ lifecycleState: "indexing", latestRun: run() }, "pause"],
    [{ lifecycleState: "deleting" }, undefined],
  ] as const)("leaves a step that reads no folder alone for %o", (overrides, next) => {
    expect(capsuleRowState(connectorPod(overrides)).next).toBe(next);
  });
});

describe("capsuleRowState — long runs (knowledge-pods.html#mock-long-states)", () => {
  it("reads a run Keiko stopped by being closed as Interrupted, amber, with Continue", () => {
    const state = capsuleRowState(
      capsule({ lifecycleState: "indexing", latestRun: run({ resumeJobId: "job-1" }) }),
    );
    expect(state).toMatchObject({ kind: "interrupted", tone: "warn", next: "continue" });
  });

  it("keeps a live run Processing", () => {
    const state = capsuleRowState(capsule({ lifecycleState: "indexing", latestRun: run() }));
    expect(state).toMatchObject({ kind: "processing", tone: "run", next: "pause" });
  });

  it.each(["ready", "stale", "draft", "error"] as const)(
    "reads a pause a person chose as Paused, neutral, even when the pod is %s",
    (lifecycleState) => {
      const state = capsuleRowState(
        capsule({ lifecycleState, latestRun: run({ status: "cancelled", finishedAt: 2 }) }),
      );
      expect(state).toMatchObject({
        kind: "paused",
        tone: "hint",
        glyph: "pause",
        next: "continue",
      });
    },
  );

  it("reads a finished run with unreadable documents as Partly read, amber, with Show", () => {
    const state = capsuleRowState(
      capsule({ latestRun: run({ status: "succeeded", finishedAt: 2, failedDocuments: 1 }) }),
    );
    expect(state).toMatchObject({ kind: "partly-read", tone: "warn", next: "show" });
  });

  it.each([
    [0, 1, "ready", "use-in-chat"],
    [1, 0, "partly-read", "show"],
  ] as const)(
    "uses %i current unreadable documents instead of the run's count of %i",
    (failedDocuments, historicalCount, kind, next) => {
      const current = {
        ...capsule({ latestRun: run({ status: "succeeded", failedDocuments: historicalCount }) }),
        failedDocuments,
      };
      expect(capsuleRowState(current)).toMatchObject({ kind, next });
    },
  );

  it("reads a pod that still answers after a failed run with unreadable files as Partly read", () => {
    const current = {
      ...capsule({ latestRun: run({ status: "failed", failedDocuments: 1 }) }),
      failedDocuments: 1,
    };
    expect(capsuleRowState(current)).toMatchObject({ kind: "partly-read", tone: "warn" });
  });

  it("keeps a failed run red with Try again, and a clean run Ready", () => {
    expect(
      capsuleRowState(capsule({ lifecycleState: "error", latestRun: run({ status: "failed" }) })),
    ).toMatchObject({ kind: "failed", tone: "danger", next: "retry" });
    expect(
      capsuleRowState(capsule({ latestRun: run({ status: "succeeded", processedDocuments: 5 }) })),
    ).toMatchObject({ kind: "ready", tone: "ok" });
  });
});

describe("capsuleSetRowLevel", () => {
  it.each([
    ["ready", "ok"],
    ["indexing", "run"],
    ["error", "danger"],
    ["stale", "warn"],
    ["degraded", "warn"],
    ["unavailable", "warn"],
    ["draft", "hint"],
    [undefined, "hint"],
  ] as const)("maps readiness %s to tone %s", (readiness, tone) => {
    expect(capsuleSetRowLevel(readiness).tone).toBe(tone);
  });
});
