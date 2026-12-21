import { describe, expect, it } from "vitest";
import { DEV_CHECKS, resolveVerifiedDevTree } from "../lib/verified-dev-tree.mjs";

const repository = "owner/repo";
const root = `repos/${repository}`;
const sha = "1".repeat(40);
const head = "2".repeat(40);
const base = "3".repeat(40);
const tree = "4".repeat(40);
const greenAt = "2026-12-21T12:00:00Z";
const mergedAt = "2026-12-21T12:01:00Z";
const workflows = ["ci.yml", "codeql.yml", "workflow-hygiene.yml", "dependency-review.yml"];

function fixture() {
  const checks = Object.entries(DEV_CHECKS).map(([name, [id, workflow]], index) => ({
    id: index + 10,
    name,
    app: { id },
    head_sha: head,
    status: "completed",
    conclusion: "success",
    completed_at: greenAt,
    details_url: `https://github.com/${repository}/actions/runs/${workflows.indexOf(workflow) + 1}/job/${index + 1}`,
  }));
  const artifacts = new Map([
    [`1/ci-candidate-tree-${tree}-base-${base}`, "1"],
    [`1/release-pr-inputs-${tree}`, "1"],
    [`2/codeql-candidate-actions-${tree}`, "2"],
    [`2/codeql-candidate-javascript-typescript-${tree}`, "2"],
    [`3/workflow-hygiene-candidate-${tree}-base-${base}`, "3"],
    [`4/dependency-review-candidate-${tree}-base-${base}`, "4"],
  ]);
  const pull = {
    number: 31,
    merge_commit_sha: sha,
    merged_at: mergedAt,
    head: { sha: head },
    base: { ref: "dev", sha: base, repo: { full_name: repository } },
  };
  const reads = new Map([
    [`${root}/commits/${sha}/pulls?per_page=100`, [pull]],
    [`${root}/commits/${sha}`, { commit: { tree: { sha: tree } }, parents: [{ sha: base }] }],
    [`${root}/commits/${head}`, { commit: { tree: { sha: tree } } }],
    [
      `${root}/commits/${head}/check-runs?filter=latest&per_page=100&page=1`,
      { check_runs: checks },
    ],
    [
      `${root}/actions/workflows/ci.yml/runs?head_sha=${head}&event=pull_request&status=success&per_page=20`,
      { workflow_runs: [] },
    ],
  ]);
  const read = (path) => {
    if (reads.has(path)) return reads.get(path);
    const [, id, artifactName] =
      /\/actions\/runs\/(\d+)\/artifacts\?name=([^&]+)/u.exec(path) ?? [];
    if (artifactName) {
      const artifactRun = artifacts.get(`${id}/${artifactName}`);
      return artifactRun === undefined
        ? { total_count: 0, artifacts: [] }
        : {
            total_count: 1,
            artifacts: [
              { name: artifactName, expired: false, workflow_run: { id: Number(artifactRun) } },
            ],
          };
    }
    const [, runId] = /\/actions\/runs\/(\d+)$/u.exec(path) ?? [];
    if (!runId) throw new Error(`unexpected API call ${path}`);
    return {
      id: Number(runId),
      event: "pull_request",
      path: `.github/workflows/${workflows[Number(runId) - 1]}`,
      head_sha: head,
      repository: { full_name: repository },
    };
  };
  return {
    artifacts,
    checks,
    pull,
    reads,
    verify: (release = false) => resolveVerifiedDevTree({ repository, sha, release, read }),
  };
}

describe("proof of the exact dev squash tree", () => {
  it("reuses one fully green PR head for dev and release without inspecting dev check runs", () => {
    expect(fixture().verify(true)).toEqual({
      verified: true,
      number: 31,
      headSha: head,
      treeSha: tree,
    });
  });

  it.each(["skipped", "failure", "cancelled"])("rejects a %s required check", (conclusion) => {
    const input = fixture();
    input.checks.find((check) => check.name === "ui").conclusion = conclusion;
    expect(input.verify()).toMatchObject({
      verified: false,
      reason: expect.stringContaining("ui"),
    });
  });

  it("rejects checks that became green after merge", () => {
    const input = fixture();
    input.checks[0].completed_at = "2026-12-21T12:02:00Z";
    expect(input.verify()).toMatchObject({
      verified: false,
      reason: expect.stringContaining("at merge for ci"),
    });
  });

  it("requires a success from the protection rule's app", () => {
    const input = fixture();
    input.checks.find((check) => check.name.startsWith("Socket Security")).app.id = 1;
    expect(input.verify()).toMatchObject({
      verified: false,
      reason: expect.stringContaining("Socket Security"),
    });
  });

  it("rejects a green run from another workflow and a receipt for another tree", () => {
    const input = fixture();
    input.checks.find((check) => check.name === "ci").details_url =
      `https://github.com/${repository}/actions/runs/2/job/1`;
    input.artifacts.delete(`2/codeql-candidate-actions-${tree}`);
    expect(input.verify()).toMatchObject({
      verified: false,
      reason: expect.stringContaining("ci, Analyze (actions)"),
    });
  });

  it("refuses an associated PR whose squash SHA or base does not match", () => {
    const input = fixture();
    input.pull.base.sha = "5".repeat(40);
    expect(input.verify().reason).toContain("single parent");
    input.pull.merge_commit_sha = head;
    expect(input.verify().reason).toContain("no unique merged PR");
  });

  it("refuses a different PR head tree even if all the check names are green", () => {
    const input = fixture();
    input.reads.set(`${root}/commits/${head}`, { commit: { tree: { sha: base } } });
    expect(input.verify().reason).toContain("trees differ");
  });

  it("requires the successful release-pin receipt for publication", () => {
    const input = fixture();
    input.artifacts.delete(`1/release-pr-inputs-${tree}`);
    expect(input.verify()).toMatchObject({ verified: true });
    expect(input.verify(true).reason).toContain("did not prove the release evidence pins");
  });
});
