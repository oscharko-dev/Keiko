import { describe, expect, it } from "vitest";

import { validateEmbeddingMigrationStartRequest } from "./local-knowledge-embedding-migration.js";

describe("validateEmbeddingMigrationStartRequest (#4821)", () => {
  it("accepts one closed choice per pod", () => {
    expect(
      validateEmbeddingMigrationStartRequest({
        targetModelId: "qwen3-embedding-8b",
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
        pods: [
          { capsuleId: "a", choice: "reindex" },
          { capsuleId: "b", choice: "delete" },
          { capsuleId: "c", choice: "leave" },
        ],
      },
    });
    expect(validateEmbeddingMigrationStartRequest({ targetModelId: "m", pods: [] })).toEqual({
      ok: true,
      value: { targetModelId: "m", pods: [] },
    });
  });

  it.each([
    ["a non-object", null],
    ["missing pods", { targetModelId: "m" }],
    ["a missing target model", { pods: [] }],
    ["an empty target model", { targetModelId: "", pods: [] }],
    ["a target model that is not a string", { targetModelId: 7, pods: [] }],
    ["a target model longer than the bound", { targetModelId: "m".repeat(513), pods: [] }],
    ["pods that are not an array", { targetModelId: "m", pods: "all" }],
    ["an unknown choice", { targetModelId: "m", pods: [{ capsuleId: "a", choice: "archive" }] }],
    ["an empty pod id", { targetModelId: "m", pods: [{ capsuleId: "", choice: "leave" }] }],
    ["a pod entry that is not an object", { targetModelId: "m", pods: ["a"] }],
    [
      "a pod listed twice",
      {
        targetModelId: "m",
        pods: [
          { capsuleId: "a", choice: "leave" },
          { capsuleId: "a", choice: "reindex" },
        ],
      },
    ],
  ])("refuses %s", (_label, body) => {
    expect(validateEmbeddingMigrationStartRequest(body).ok).toBe(false);
  });

  it("refuses more choices than the bound", () => {
    const pods = Array.from({ length: 10_001 }, (_, index) => ({
      capsuleId: `pod-${String(index)}`,
      choice: "leave",
    }));
    expect(validateEmbeddingMigrationStartRequest({ targetModelId: "m", pods }).ok).toBe(false);
  });
});
