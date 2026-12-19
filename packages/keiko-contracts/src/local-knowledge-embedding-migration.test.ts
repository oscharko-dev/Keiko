import { describe, expect, it } from "vitest";

import { validateEmbeddingMigrationStartRequest } from "./local-knowledge-embedding-migration.js";

describe("validateEmbeddingMigrationStartRequest (#4821)", () => {
  it("accepts one closed choice per pod", () => {
    expect(
      validateEmbeddingMigrationStartRequest({
        pods: [
          { capsuleId: "a", choice: "reindex" },
          { capsuleId: "b", choice: "delete" },
          { capsuleId: "c", choice: "leave" },
        ],
      }),
    ).toEqual({
      ok: true,
      value: {
        pods: [
          { capsuleId: "a", choice: "reindex" },
          { capsuleId: "b", choice: "delete" },
          { capsuleId: "c", choice: "leave" },
        ],
      },
    });
    expect(validateEmbeddingMigrationStartRequest({ pods: [] })).toEqual({
      ok: true,
      value: { pods: [] },
    });
  });

  it.each([
    ["a non-object", null],
    ["missing pods", {}],
    ["pods that are not an array", { pods: "all" }],
    ["an unknown choice", { pods: [{ capsuleId: "a", choice: "archive" }] }],
    ["an empty pod id", { pods: [{ capsuleId: "", choice: "leave" }] }],
    ["a pod entry that is not an object", { pods: ["a"] }],
    [
      "a pod listed twice",
      {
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
    expect(validateEmbeddingMigrationStartRequest({ pods }).ok).toBe(false);
  });
});
