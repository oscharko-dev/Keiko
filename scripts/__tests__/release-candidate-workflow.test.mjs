import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// ADR-0177 D8 and D9 pins. The release candidate and the release button are the only places a
// workflow may write a release tag, and release-advance.yml is the one place that may start a
// publish, so their triggers, grants, secrets and step order are fixed here.

const workflows = resolve(import.meta.dirname, "../../.github/workflows");
const candidateSource = readFileSync(resolve(workflows, "release-candidate.yml"), "utf8");
const candidate = parse(candidateSource);
const portable = parse(readFileSync(resolve(workflows, "portable-assets.yml"), "utf8"));
const release = parse(readFileSync(resolve(workflows, "release.yml"), "utf8"));
const advance = parse(readFileSync(resolve(workflows, "release-advance.yml"), "utf8"));

function stepIndex(job, predicate, label) {
  const index = job.steps.findIndex(predicate);
  expect(index, label).toBeGreaterThanOrEqual(0);
  return index;
}

describe("release candidate workflow", () => {
  it("runs on every dev push, or on a manual dispatch", () => {
    expect(candidate.on).toStrictEqual({ push: { branches: ["dev"] }, workflow_dispatch: null });
    expect(candidate.permissions).toStrictEqual({});
    expect(candidate.concurrency).toStrictEqual({
      "cancel-in-progress": true,
      group: "release-candidate",
    });
  });

  it("plans only on dev, with read grants and no secrets", () => {
    const { plan } = candidate.jobs;
    expect(plan.if).toBe("${{ github.ref == 'refs/heads/dev' }}");
    expect(plan.permissions).toStrictEqual({
      actions: "read",
      checks: "read",
      contents: "read",
      "pull-requests": "read",
    });
    expect(plan.environment).toBeUndefined();
    expect(JSON.stringify(plan)).not.toContain("secrets.");
    expect(plan.steps.find((step) => step.id === "plan").run).toBe(
      "node scripts/release-candidate.mjs --plan",
    );
    expect(plan.steps.at(-1)).toMatchObject({
      run: "node scripts/verify-release-required-checks.mjs",
      env: { RELEASE_REQUIRE_MERGED_PR: "true" },
    });
  });

  it("hands both tag-writing plans the owner allowlist, so only an owner's request holds the tag", () => {
    const allowlist = "${{ vars.KEIKO_RELEASE_OWNER_GITHUB_LOGINS }}";
    expect(
      candidate.jobs.plan.steps.find((step) => step.id === "plan").env
        .KEIKO_RELEASE_OWNER_GITHUB_LOGINS,
    ).toBe(allowlist);
    expect(candidate.jobs.tag.steps.at(-1).env.KEIKO_RELEASE_OWNER_GITHUB_LOGINS).toBe(allowlist);
  });

  it("writes the tag at once, with a contents-only App token from its environment", () => {
    // The tag build runs beside the commit's CI; the release-required checks gate the read-only
    // human handoff at the end of that build.
    const { tag } = candidate.jobs;
    expect(tag.needs).toBe("plan");
    // Explicit !cancelled() guard added in Epic #3495 (#3502): the tag job needs the plan job,
    // and plan is legitimately skipped on any non-dev ref. Without an explicit status function
    // GitHub's implicit success() gate silently skips the tag job too. The `!cancelled() &&`
    // prefix makes the intent visible and satisfies the implicit-success-trap regression pin.
    expect(tag.if).toBe(
      "${{ !cancelled() && needs.plan.result == 'success' && (needs.plan.outputs.action == 'create' || needs.plan.outputs.action == 'move') }}",
    );
    expect(tag.environment).toStrictEqual({ name: "release-tagging", deployment: false });
    expect(tag.permissions).toStrictEqual({ actions: "read", contents: "read" });

    const token = stepIndex(
      tag,
      (step) => String(step.uses).startsWith("actions/create-github-app-token@"),
      "token",
    );
    const apply = stepIndex(
      tag,
      (step) => step.run === "node scripts/release-candidate.mjs --apply",
      "apply",
    );
    expect(token).toBeLessThan(apply);
    expect(tag.steps[token].uses).toBe(
      "actions/create-github-app-token@f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc",
    );
    expect(tag.steps[token].with).toStrictEqual({
      "client-id": "${{ vars.KEIKO_RELEASE_TAG_APP_CLIENT_ID }}",
      "permission-contents": "write",
      "private-key": "${{ secrets.KEIKO_RELEASE_TAG_APP_PRIVATE_KEY }}",
    });
    expect(tag.steps[apply].env.KEIKO_RELEASE_TAG_TOKEN).toBe(
      "${{ steps.tag-token.outputs.token }}",
    );
  });

  it("references exactly one secret, the App key, in exactly one place", () => {
    expect(candidateSource.match(/secrets\.[A-Z_]+/gu)).toStrictEqual([
      "secrets.KEIKO_RELEASE_TAG_APP_PRIVATE_KEY",
    ]);
  });
});

describe("release workflow commit binding", () => {
  it.each(["publish"])(
    "checks out exactly the commit %s was started for and proves it",
    (jobName) => {
      // An explicit ref followed a tag moved after dispatch, so an approval given for one commit
      // could publish another (review finding on #3488).
      const job = release.jobs[jobName];
      const checkout = stepIndex(
        job,
        (step) => String(step.uses).startsWith("actions/checkout@"),
        "checkout",
      );
      expect(job.steps[checkout].with.ref).toBeUndefined();
      expect(job.steps[checkout + 1]).toMatchObject({
        name: "Verify checked-out commit",
        run: 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
      });
    },
  );

  it("re-verifies the required checks in the publish job without waiting for CI", () => {
    const { publish } = release.jobs;
    const verify = publish.steps.find(
      (step) => step.name === "Verify required checks for release SHA",
    );
    const budget = Number(verify.env.RELEASE_CHECK_TIMEOUT_SECONDS);
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThan(publish["timeout-minutes"] * 60);
  });
});

describe("release button", () => {
  it("writes the tag only for an owner's dev dispatch, through the release-tagging App", () => {
    const { request } = release.jobs;
    expect(request.environment).toStrictEqual({ name: "release-tagging", deployment: false });
    expect(request.permissions).toStrictEqual({
      actions: "read",
      checks: "read",
      contents: "read",
      "pull-requests": "read",
    });
    const mint = stepIndex(
      request,
      (step) => String(step.uses).startsWith("actions/create-github-app-token@"),
      "tag token",
    );
    expect(request.steps[mint].with).toStrictEqual({
      "client-id": "${{ vars.KEIKO_RELEASE_TAG_APP_CLIENT_ID }}",
      // Tag writes only. The App token carried pull-requests: write while the button could open a
      // version-bump pull request; that path is gone (#3565) and the token is narrowed with it.
      "permission-contents": "write",
      "private-key": "${{ secrets.KEIKO_RELEASE_TAG_APP_PRIVATE_KEY }}",
    });
    expect(mint).toBe(request.steps.length - 2);
    expect(request.steps[mint - 1].run).toBe("node scripts/verify-release-required-checks.mjs");
    expect(request.steps.at(-1)).toMatchObject({
      env: {
        CANDIDATE_SHA: "${{ github.sha }}",
        GITHUB_TOKEN: "${{ github.token }}",
        KEIKO_RELEASE_TAG_TOKEN: "${{ steps.tag-token.outputs.token }}",
      },
      run: "node scripts/release-candidate.mjs --request",
    });
  });
});

describe("event-driven publish start", () => {
  it("wakes on the request and on the tag build", () => {
    expect(advance.on).toStrictEqual({
      workflow_run: {
        types: ["completed"],
        workflows: ["Release", "Portable assets"],
      },
    });
    expect(advance.permissions).toStrictEqual({});
    // Workflow-level concurrency binds every run, a skipped one included. A pull-request completion
    // sharing the group would cancel the pending evaluation of the last prerequisite and leave a
    // built, green request waiting for an unrelated event, so only push and dispatch completions
    // share it; the evaluator's own condition admits exactly the same events.
    const relevant =
      "((github.event.workflow_run.name == 'Portable assets' && github.event.workflow_run.event == 'push') || (github.event.workflow_run.name == 'Release' && github.event.workflow_run.event == 'workflow_dispatch'))";
    expect(advance.concurrency).toStrictEqual({
      "cancel-in-progress": false,
      group: `\${{ ${relevant} && 'release-advance' || format('release-advance-ignored-{0}', github.run_id) }}`,
    });
    expect(`(${advance.jobs.advance.if})`).toBe(relevant);
  });

  it("skips pull-request runs, runs trusted default-branch code, and holds no credential", () => {
    const job = advance.jobs.advance;
    expect(job.if).toBe(
      "(github.event.workflow_run.name == 'Portable assets' && github.event.workflow_run.event == 'push') || (github.event.workflow_run.name == 'Release' && github.event.workflow_run.event == 'workflow_dispatch')",
    );
    expect(job.permissions).toStrictEqual({
      actions: "write",
      checks: "read",
      contents: "read",
      statuses: "read",
      "pull-requests": "read",
    });
    expect(job.environment).toBeUndefined();
    expect(JSON.stringify(job)).not.toContain("secrets.");
    expect(JSON.stringify(job)).not.toMatch(/workflow_run\.(head_sha|head_branch|id)/u);
    // CodeRabbit finding on #3551: a branch ref binds the tip when the job starts, not the commit
    // whose definition of this workflow is running; GITHUB_SHA is that default-branch commit.
    expect(job.steps[0].with).toStrictEqual({
      "persist-credentials": false,
      ref: "${{ github.sha }}",
    });
    expect(job.steps[1].run).toBe('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
    expect(job.steps.some((step) => /npm (ci|install)/u.test(String(step.run)))).toBe(false);
    expect(job.steps.at(-1)).toMatchObject({
      env: {
        GITHUB_TOKEN: "${{ github.token }}",
        KEIKO_RELEASE_OWNER_GITHUB_LOGINS: "${{ vars.KEIKO_RELEASE_OWNER_GITHUB_LOGINS }}",
      },
      run: "node scripts/release-advance.mjs",
    });
  });

  it("no longer ends the stable build in a handoff an owner has to copy", () => {
    expect(portable.jobs["publish-handoff"]).toBeUndefined();
    expect(JSON.stringify(portable)).not.toContain("release-publish-handoff");
  });
});
