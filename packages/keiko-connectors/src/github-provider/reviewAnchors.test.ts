import { describe, expect, it } from "vitest";
import type { GitHubReviewInlineComment } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { GitHubHttpReadResult } from "./provider.js";
import { validateGitHubReviewAnchors } from "./reviewAnchors.js";
import type { GitHubReviewPull } from "./reviewPull.js";

const HEAD = "a".repeat(40);
const pull = {
  repository: { id: 7, owner: "acme", name: "shop" },
  number: 3,
  snapshot: { head: HEAD, base: "b".repeat(40) },
} as unknown as GitHubReviewPull;

// Two hunks: old 1-4 / new 1-5 and a later one at old 20-21 / new 21-22.
const PATCH = [
  "@@ -1,4 +1,5 @@",
  " one",
  "-two",
  "+two changed",
  "+two added",
  " three",
  " four",
  "@@ -20,2 +21,2 @@",
  " twenty",
  "-twenty-one",
  "+twenty-one changed",
].join("\n");

function filesRead(files: readonly Record<string, unknown>[]): () => Promise<GitHubHttpReadResult> {
  return (): Promise<GitHubHttpReadResult> =>
    Promise.resolve({ kind: "response", status: 200, headers: new Headers(), body: files });
}

function check(
  comment: GitHubReviewInlineComment,
  file: Record<string, unknown> = {},
): ReturnType<typeof validateGitHubReviewAnchors> {
  return validateGitHubReviewAnchors(
    filesRead([{ filename: "src/a.ts", patch: PATCH, ...file }]),
    [comment],
    pull,
  );
}

const base = { path: "src/a.ts", body: "Remark.", side: "RIGHT" } as const;

describe("inline comment anchors", () => {
  it("accepts a single line on either side", async () => {
    await expect(check({ ...base, line: 3 })).resolves.toBeUndefined();
    await expect(check({ ...base, side: "LEFT", line: 2 })).resolves.toBeUndefined();
  });

  it("refuses a line that is not in the patch", async () => {
    await expect(check({ ...base, line: 9 })).resolves.toBe("inline-anchor-invalid");
    await expect(check({ ...base, side: "LEFT", line: 5 })).resolves.toBe("inline-anchor-invalid");
  });

  it("accepts a range inside one hunk", async () => {
    await expect(
      check({ ...base, startLine: 1, startSide: "RIGHT", line: 4 }),
    ).resolves.toBeUndefined();
    await expect(
      check({ ...base, startLine: 21, startSide: "RIGHT", line: 22 }),
    ).resolves.toBeUndefined();
  });

  it("accepts a range from a removed line to an added line of the same hunk", async () => {
    await expect(
      check({ ...base, startLine: 2, startSide: "LEFT", line: 3 }),
    ).resolves.toBeUndefined();
  });

  it("refuses a range that spans two hunks", async () => {
    await expect(check({ ...base, startLine: 4, startSide: "RIGHT", line: 22 })).resolves.toBe(
      "inline-anchor-invalid",
    );
  });

  it("refuses a range whose start is outside the patch or not before its end", async () => {
    await expect(check({ ...base, startLine: 9, startSide: "RIGHT", line: 3 })).resolves.toBe(
      "inline-anchor-invalid",
    );
    await expect(check({ ...base, startLine: 4, startSide: "RIGHT", line: 2 })).resolves.toBe(
      "inline-anchor-invalid",
    );
  });

  it("gives a closed reason for a file GitHub sends no patch for", async () => {
    await expect(check({ ...base, line: 3 }, { patch: undefined })).resolves.toBe(
      "inline-file-without-diff",
    );
    await expect(
      check({ ...base, startLine: 1, startSide: "RIGHT", line: 3 }, { patch: undefined }),
    ).resolves.toBe("inline-file-without-diff");
  });

  it("keeps the generic reason for a file the pull request does not change", async () => {
    await expect(check({ ...base, path: "other.ts", line: 3 })).resolves.toBe(
      "inline-anchor-invalid",
    );
  });
});
