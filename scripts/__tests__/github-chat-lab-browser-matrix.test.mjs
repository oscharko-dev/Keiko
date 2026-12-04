import { describe, expect, it } from "vitest";
import { projectGitHubOperation } from "../../packages/keiko-connectors/src/github-provider/projections.ts";
import { verifySummary } from "../testing/github-chat-lab/browser-read-matrix.mjs";

// GitHub's own pull-request answer, as the lab reads it natively. The browser matrix compares it
// with what the product projected, so the projection comes from the product's entry point: a
// renamed result field turns this red instead of failing the live lab later.
const RAW = Object.freeze({
  id: 5_622_158_844,
  number: 26,
  title: "Keiko synthetic fixture: reviewed",
  state: "open",
  body: "Synthetic qualification pull request for reviewed.",
  user: { login: "fixture-author" },
  head: { sha: "a".repeat(40) },
  base: { sha: "b".repeat(40) },
  draft: false,
  merged: false,
  changed_files: 1,
  comments: 1,
  review_comments: 2,
  commits: 1,
  author_association: "NONE",
});

function project(raw) {
  return projectGitHubOperation("github.pull-request", raw, {
    baseURL: "https://github.com",
    repository: { id: 33, owner: "fixture", name: "lab" },
    accountId: 7,
    arguments: { number: raw.number },
    maxTextBytes: 48_000,
  });
}

describe("browser matrix pull-request summary", () => {
  it("accepts the product's projection of the native answer, review comments included", () => {
    expect(() => verifySummary(project(RAW), { raw: RAW }, false)).not.toThrow();
  });

  it("refuses a projection whose review-comment count differs from GitHub's", () => {
    const native = { ...RAW, review_comments: 3 };
    expect(() => verifySummary(project(RAW), { raw: native }, false)).toThrow(
      /browser-matrix-pull-mismatch/u,
    );
  });

  it("refuses a projection whose conversation-comment count differs from GitHub's", () => {
    const native = { ...RAW, comments: 0 };
    expect(() => verifySummary(project(RAW), { raw: native }, false)).toThrow(
      /browser-matrix-pull-mismatch/u,
    );
  });
});
