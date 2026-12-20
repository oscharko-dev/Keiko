import { describe, expect, it } from "vitest";
import type { DocumentId, LargeDocumentJobProgress } from "@oscharko-dev/keiko-contracts";
import { currentLargeDocument, estimableStep, runSteps } from "./pod-run-model";

function progress(overrides: Partial<LargeDocumentJobProgress> = {}): LargeDocumentJobProgress {
  return {
    documentId: "doc-1" as DocumentId,
    safeDisplayName: "Annual report 2025.pdf",
    strategy: "progressive-pdf",
    phase: "extracting",
    processedPages: 320,
    extractedTextBytes: 1,
    chunkCount: 0,
    embeddedChunkCount: 0,
    retryCount: 0,
    coverage: "partial",
    resumable: true,
    ...overrides,
  };
}

describe("runSteps", () => {
  it.each([
    ["extracting", ["now", "later", "later"]],
    ["chunking", ["done", "now", "later"]],
    ["embedding", ["done", "done", "now"]],
    ["complete", ["done", "done", "done"]],
  ] as const)("maps %s to the three steps", (phase, statuses) => {
    expect(runSteps(phase).map((step) => step.status)).toEqual(statuses);
  });
});

describe("estimableStep", () => {
  it("has no estimate for Read text until the page total is known (an old checkpoint)", () => {
    expect(estimableStep(progress())).toBeUndefined();
    expect(estimableStep(progress({ totalPages: 1240 }))).toEqual({
      key: "doc-1:read",
      done: 320,
      total: 1240,
    });
  });

  it("measures Make searchable against all passages, and never Split into passages", () => {
    expect(
      estimableStep(
        progress({ phase: "embedding", chunkCount: 18_400, embeddedChunkCount: 11_420 }),
      ),
    ).toEqual({ key: "doc-1:search", done: 11_420, total: 18_400 });
    expect(estimableStep(progress({ phase: "chunking", chunkCount: 100 }))).toBeUndefined();
  });
});

describe("currentLargeDocument", () => {
  it("skips finished and stopped documents", () => {
    const done = progress({ documentId: "a" as DocumentId, phase: "complete" });
    const stopped = progress({ documentId: "b" as DocumentId, phase: "cancelled" });
    const now = progress({ documentId: "c" as DocumentId, phase: "embedding" });
    expect(currentLargeDocument([done, stopped, now])?.documentId).toBe("c");
    expect(currentLargeDocument([done, stopped])).toBeUndefined();
  });
});
