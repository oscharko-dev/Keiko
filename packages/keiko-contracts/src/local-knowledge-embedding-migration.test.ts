import { describe, expect, it } from "vitest";

import {
  validateEmbeddingMigrationCancelRequest,
  validateEmbeddingMigrationStartRequest,
} from "./local-knowledge-embedding-migration.js";

describe("validateEmbeddingMigrationStartRequest (#4821)", () => {
  it("accepts one closed choice per pod", () => {
    expect(
      validateEmbeddingMigrationStartRequest({
        targetModelId: "qwen3-embedding-8b",
        targetRevision: "r",
        pods: [
          { capsuleId: "a", choice: "reindex" },
          { capsuleId: "b", choice: "delete" },
          { capsuleId: "c", choice: "leave" },
        ],
      }),
    ).toEqual({
      ok: true,
      value: {
        targetModelId: "qwen3-embedding-8b",
        targetRevision: "r",
        pods: [
          { capsuleId: "a", choice: "reindex" },
          { capsuleId: "b", choice: "delete" },
          { capsuleId: "c", choice: "leave" },
        ],
      },
    });
    expect(
      validateEmbeddingMigrationStartRequest({ targetModelId: "m", targetRevision: "r", pods: [] }),
    ).toEqual({
      ok: true,
      value: { targetModelId: "m", targetRevision: "r", pods: [] },
    });
  });

  it.each([
    ["a non-object", null],
    ["missing pods", { targetModelId: "m", targetRevision: "r" }],
    ["a missing target model", { targetRevision: "r", pods: [] }],
    ["a missing target revision", { targetModelId: "m", pods: [] }],
    ["an empty target revision", { targetModelId: "m", targetRevision: "", pods: [] }],
    ["an empty target model", { targetModelId: "", targetRevision: "r", pods: [] }],
    ["a target model that is not a string", { targetModelId: 7, targetRevision: "r", pods: [] }],
    [
      "a target model longer than the bound",
      { targetModelId: "m".repeat(513), targetRevision: "r", pods: [] },
    ],
    [
      "a target revision longer than the bound",
      { targetModelId: "m", targetRevision: "r".repeat(129), pods: [] },
    ],
    ["pods that are not an array", { targetModelId: "m", targetRevision: "r", pods: "all" }],
    [
      "an unknown choice",
      { targetModelId: "m", targetRevision: "r", pods: [{ capsuleId: "a", choice: "archive" }] },
    ],
    [
      "an empty pod id",
      { targetModelId: "m", targetRevision: "r", pods: [{ capsuleId: "", choice: "leave" }] },
    ],
    ["a pod entry that is not an object", { targetModelId: "m", targetRevision: "r", pods: ["a"] }],
    [
      "a pod listed twice",
      {
        targetModelId: "m",
        targetRevision: "r",
        pods: [
          { capsuleId: "a", choice: "leave" },
          { capsuleId: "a", choice: "reindex" },
        ],
      },
    ],
  ])("refuses %s", (_label, body) => {
    expect(validateEmbeddingMigrationStartRequest(body).ok).toBe(false);
  });

  it("accepts a target revision at the bound", () => {
    const body = { targetModelId: "m", targetRevision: "r".repeat(128), pods: [] };
    expect(validateEmbeddingMigrationStartRequest(body).ok).toBe(true);
  });

  it("refuses more choices than the bound", () => {
    const pods = Array.from({ length: 10_001 }, (_, index) => ({
      capsuleId: `pod-${String(index)}`,
      choice: "leave",
    }));
    expect(
      validateEmbeddingMigrationStartRequest({ targetModelId: "m", targetRevision: "r", pods }).ok,
    ).toBe(false);
  });
});

describe("validateEmbeddingMigrationCancelRequest", () => {
  it("accepts the id of the run the person saw", () => {
    expect(validateEmbeddingMigrationCancelRequest({ runId: "run-1" })).toEqual({
      ok: true,
      value: { runId: "run-1" },
    });
  });

  it.each([[null], [{}], [{ runId: "" }], [{ runId: 7 }], [{ runId: "r".repeat(129) }]])(
    "refuses %j",
    (body) => {
      expect(validateEmbeddingMigrationCancelRequest(body).ok).toBe(false);
    },
  );
});
