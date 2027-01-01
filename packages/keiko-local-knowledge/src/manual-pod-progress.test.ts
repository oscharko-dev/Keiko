import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";
import type {
  ManualCrawlDeniedTally,
  ManualCrawlResult,
  ManualCrawlStatus,
} from "./crawl/index.js";
import type { IndexingResult } from "./indexing/index.js";
import { buildHtmlManualIndexingProgress } from "./manual-pod-progress.js";

function crawlResult(
  status: ManualCrawlStatus,
  denied: readonly ManualCrawlDeniedTally[] = [],
  accepted = 3,
): ManualCrawlResult {
  const deniedCount = denied.reduce((sum, tally) => sum + tally.count, 0);
  return {
    status,
    pages: [],
    denied,
    stats: {
      discovered: accepted + deniedCount,
      fetched: accepted,
      accepted,
      deniedCount,
      bytesFetched: 4096,
    },
  };
}

function indexingResult(overrides: Partial<IndexingResult> = {}): IndexingResult {
  return {
    jobId: "job-1",
    capsuleId: "cap-1" as KnowledgeCapsuleId,
    status: "succeeded",
    totalDocuments: 3,
    processedDocuments: 3,
    failedDocuments: 0,
    skippedDocuments: 0,
    vectorsPersisted: 6,
    startedAt: 0,
    finishedAt: 1,
    ...overrides,
  };
}

describe("buildHtmlManualIndexingProgress", () => {
  it("reports a fully indexed manual as ready with safe counts", () => {
    const progress = buildHtmlManualIndexingProgress(crawlResult("completed"), indexingResult());
    expect(progress.phase).toBe("ready");
    expect(progress.indexing).toMatchObject({ processedDocuments: 3, vectorsPersisted: 6 });
    expect(progress.crawl.accepted).toBe(3);
    expect(progress.remediations).toEqual([]);
  });

  it("surfaces remediation guidance for denied-link reason codes only", () => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("completed", [
        { reason: "cross-origin", count: 2 },
        { reason: "action-link", count: 1 },
      ]),
      indexingResult(),
    );
    const reasons = progress.remediations.map((entry) => entry.reason);
    expect(reasons).toContain("cross-origin");
    expect(reasons).toContain("action-link");
    expect(progress.deniedLinks).toHaveLength(2);
  });

  it("reports a cancelled crawl as cancelled, never ready", () => {
    const progress = buildHtmlManualIndexingProgress(crawlResult("cancelled"));
    expect(progress.phase).toBe("cancelled");
    expect(progress.indexing).toBeNull();
  });

  it("reports partial indexing failure as degraded, not ready", () => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("completed"),
      indexingResult({ status: "succeeded", processedDocuments: 2, failedDocuments: 1 }),
    );
    expect(progress.phase).toBe("degraded");
  });

  it("reports an empty crawl as empty", () => {
    const progress = buildHtmlManualIndexingProgress(crawlResult("empty", [], 0));
    expect(progress.phase).toBe("empty");
  });

  it("reports a limit-reached (truncated) crawl as degraded, never ready, even when indexing fully succeeded", () => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("limit-reached", [{ reason: "page-limit", count: 1 }]),
      indexingResult(),
    );
    expect(progress.phase).toBe("degraded");
  });

  it("reports a limit-reached refresh with no indexing run as degraded, not crawling (Epic #1856 fail-closed skip)", () => {
    // refreshHtmlManualPod's shouldApply skips indexing entirely on a limit-reached crawl, so
    // `indexing` is undefined for an already-finished, already-failed-closed refresh. Unlike pod
    // creation (where indexing===undefined only ever means "still in progress"), this specific
    // combination is terminal and must never read as an in-flight "crawling" phase.
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("limit-reached", [{ reason: "page-limit", count: 1 }]),
      undefined,
    );
    expect(progress.phase).toBe("degraded");
    expect(progress.indexing).toBeNull();
  });

  // Audit regression (0.3.0): a crawl that DROPPED pages of the approved manual — a page that could
  // not be fetched, a page over the per-page byte cap, a page with no indexable content, a page that
  // redirected — completed with `status: "completed"`, and indexing over the pages that DID arrive
  // succeeded with zero failures. The phase therefore read "ready": a demonstrably incomplete import
  // reported as a clean one. Only scope exclusions (a link outside the approved origin/prefix, a
  // non-document asset, an action link) may leave the phase "ready".
  it.each([
    "fetch-failed" as const,
    "oversized-page" as const,
    "empty-page" as const,
    "redirect" as const,
  ])("reports a crawl that dropped pages (%s) as degraded, never ready", (reason) => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("completed", [{ reason, count: 1 }]),
      indexingResult(),
    );
    expect(progress.phase).toBe("degraded");
  });

  it.each([
    "cross-origin" as const,
    "outside-path-prefix" as const,
    "unsupported-scheme" as const,
    "credentialed-url" as const,
    "path-traversal" as const,
    "action-link" as const,
    "non-html" as const,
  ])("keeps a scope-excluded link (%s) out of the coverage verdict", (reason) => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("completed", [{ reason, count: 2 }]),
      indexingResult(),
    );
    expect(progress.phase).toBe("ready");
  });

  it("offers a retry and support report for an internal indexing failure without its details", () => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("completed"),
      indexingResult({
        status: "failed",
        processedDocuments: 0,
        vectorsPersisted: 0,
        lastError: { code: "INDEXING_INTERNAL_ERROR", message: "private parser detail" },
      }),
    );
    expect(progress.phase).toBe("degraded");
    expect(progress.remediations.map((entry) => entry.reason)).toEqual(["INDEXING_INTERNAL_ERROR"]);
    expect(progress.remediations[0]?.guidance).toMatch(/retry indexing.*support report/u);
    expect(JSON.stringify(progress)).not.toContain("private parser detail");
  });

  it("maps an indexing policy denial to remediation guidance", () => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("completed"),
      indexingResult({
        status: "failed",
        processedDocuments: 0,
        failedDocuments: 0,
        vectorsPersisted: 0,
        lastError: { code: "POLICY_DENIED", message: "denied" },
      }),
    );
    expect(progress.phase).toBe("degraded");
    expect(progress.remediations.map((entry) => entry.reason)).toContain("POLICY_DENIED");
  });

  it("keeps the progress projection body-free", () => {
    const progress = buildHtmlManualIndexingProgress(
      crawlResult("completed", [{ reason: "path-traversal", count: 1 }]),
      indexingResult(),
    );
    const serialized = JSON.stringify(progress);
    expect(serialized).not.toMatch(/https?:\/\//u);
    expect(serialized).not.toMatch(/\/(?:keiko|Users|home|var|etc)/u);
    expect(serialized).not.toContain("<");
  });
});
