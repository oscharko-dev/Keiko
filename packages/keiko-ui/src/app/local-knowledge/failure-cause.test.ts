import { describe, expect, it } from "vitest";
import { badgeState, failureCause, shownLifecycleState } from "./failure-cause";

describe("failureCause", () => {
  it("names the search model for the indexer's model codes only", () => {
    expect(failureCause("EMBEDDING_GATEWAY_UNAVAILABLE")).toBe("search-model");
    expect(failureCause("EMBEDDING_ADAPTER_FAILED")).toBe("search-model");
    expect(failureCause("INCOMPATIBLE_EMBEDDING_IDENTITY")).toBe("search-model-changed");
    expect(failureCause("SEARCH_MODEL_CHANGED")).toBe("search-model-changed");
    expect(failureCause("SEARCH_MODEL_CHANGE_RUNNING")).toBe("search-model-changed");
    expect(failureCause("READ_FAILED")).toBe("document");
    expect(failureCause("")).toBe("document");
    expect(failureCause(undefined)).toBe("document");
  });
});

describe("shownLifecycleState", () => {
  const run = (lastErrorCode: string): never =>
    ({ status: "failed", lastErrorCode }) as unknown as never;

  it("calls a pod stopped by a changed search model due for processing, never failed", () => {
    for (const code of ["SEARCH_MODEL_CHANGED", "INCOMPATIBLE_EMBEDDING_IDENTITY"]) {
      expect(shownLifecycleState({ lifecycleState: "error", latestRun: run(code) })).toBe("stale");
    }
  });

  it("keeps every other state", () => {
    expect(shownLifecycleState({ lifecycleState: "error", latestRun: run("READ_FAILED") })).toBe(
      "error",
    );
    expect(shownLifecycleState({ lifecycleState: "error" })).toBe("error");
    expect(
      shownLifecycleState({ lifecycleState: "ready", latestRun: run("SEARCH_MODEL_CHANGED") }),
    ).toBe("ready");
  });

  it("calls a ready pod on an earlier search model due for processing", () => {
    const pod = (embeddingCompatibilityStatus: string): string =>
      shownLifecycleState({
        lifecycleState: "ready",
        knowledgePod: { embeddingCompatibilityStatus },
      });
    expect(pod("incompatible")).toBe("stale");
    expect(pod("compatible")).toBe("ready");
    expect(pod("unavailable")).toBe("ready");
  });
});

describe("a pod whose run a restart cut off", () => {
  const run = {
    status: "running",
    startedAt: 1,
    totalDocuments: 1,
    processedDocuments: 0,
    failedDocuments: 0,
    skippedDocuments: 0,
    resumeJobId: "job-2",
    resumableDocuments: 1,
  } as const;

  it("is named interrupted, not processing", () => {
    expect(shownLifecycleState({ lifecycleState: "indexing", latestRun: run })).toBe("interrupted");
  });

  it("is not named failed when the run cannot be continued", () => {
    const settled = { ...run, status: "failed", lastErrorCode: "INDEXING_INTERRUPTED" } as const;
    expect(shownLifecycleState({ lifecycleState: "error", latestRun: settled })).toBe(
      "interrupted",
    );
  });

  it("names a paused first run paused, not failed", () => {
    const paused = { ...run, status: "cancelled" } as const;
    const pod = { lifecycleState: "error", sourceCount: 1, latestRun: paused } as const;
    expect(shownLifecycleState(pod)).toBe("paused");
    expect(badgeState("paused")).toBe("draft");
  });

  it("keeps the processing name while a run works on it", () => {
    const { resumeJobId: _ended, ...live } = run;
    expect(shownLifecycleState({ lifecycleState: "indexing", latestRun: live })).toBe("indexing");
  });
});
