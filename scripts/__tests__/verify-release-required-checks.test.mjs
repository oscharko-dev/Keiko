import { URL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  applyTreeEvidence,
  checkRunsForIdenticalTree,
  CHECK_RUN_PAGE_LIMIT,
  evaluateRequiredChecks,
  fetchAllCheckRuns,
  fetchTreeIdenticalCheckRuns,
  fetchTreeSha,
  latestCheckRunsByName,
  parseRequiredChecks,
  readRequiredChecksVerdict,
  requiredChecksFromBranchProtection,
  awaitsTreeEvidence,
  mergedAsCommit,
  pullRequestEventCheckRuns,
  resolveWithTreeEvidence,
} from "../verify-release-required-checks.mjs";

// A pull request this commit is the merge of (ADR-0178 D2): only such a pull request is evidence.
function mergedPull(headSha, sha = "a".repeat(40)) {
  return { head: { sha: headSha }, merged_at: "2026-12-21T13:03:56Z", merge_commit_sha: sha };
}

/** The check suite of the merged head's `pull_request` run in the tree-evidence fixtures. */
const PR_SUITE = 5;

function pullRequestRuns(headSha, event = "pull_request") {
  return { workflow_runs: [{ check_suite_id: PR_SUITE, event, head_sha: headSha }] };
}

function actionsSuccess(name, suite = PR_SUITE) {
  return {
    app: { id: 15368, slug: "github-actions" },
    check_suite: { id: suite },
    conclusion: "success",
    name,
    status: "completed",
  };
}

describe("parseRequiredChecks", () => {
  it("accepts JSON, comma, and newline lists", () => {
    expect(parseRequiredChecks('["ci","ui"]')).toEqual(["ci", "ui"]);
    expect(parseRequiredChecks("ci, ui\nBuild")).toEqual(["ci", "ui", "Build"]);
  });

  it("deduplicates checks while preserving order", () => {
    expect(parseRequiredChecks('["ci","ui","ci"]')).toEqual(["ci", "ui"]);
  });
});

describe("requiredChecksFromBranchProtection", () => {
  it("reads legacy contexts and modern required check entries", () => {
    expect(
      requiredChecksFromBranchProtection({
        required_status_checks: {
          checks: [{ context: "ci" }, { context: "ui" }],
          contexts: ["actionlint", "ci"],
        },
      }),
    ).toEqual(["actionlint", "ci", "ui"]);
  });
});

describe("latestCheckRunsByName", () => {
  it("keeps the newest run for duplicate check names", () => {
    const latest = latestCheckRunsByName([
      { completed_at: "2026-06-22T08:00:00Z", id: 1, name: "ci" },
      { completed_at: "2026-06-22T08:01:00Z", id: 2, name: "ci" },
    ]);

    expect(latest.get("ci")?.id).toBe(2);
  });
});

describe("evaluateRequiredChecks", () => {
  const lifecycleName = (name) =>
    `(github.event_name != 'pull_request' || github.event.pull_request.state == 'open') && '${name}' || 'inactive PR - ${name}'`;

  it.each(["ui", "Build, scan, SBOM, smoke"])(
    "requires same-app tree evidence for GitHub's unevaluated skipped name: %s",
    (name) => {
      const result = evaluateRequiredChecks(
        [name],
        [
          {
            name: lifecycleName(name),
            status: "completed",
            conclusion: "skipped",
            app: { id: 42 },
          },
        ],
        [],
      );
      expect(result).toMatchObject({
        ok: false,
        missing: [],
        failed: [{ name, state: "skipped", appId: 42 }],
      });
      const evidence = (id) => [{ name, status: "completed", conclusion: "success", app: { id } }];
      expect(resolveWithTreeEvidence(result, evidence(99)).ok).toBe(false);
      expect(resolveWithTreeEvidence(result, evidence(42)).ok).toBe(true);
    },
  );

  it.each(["success", "failure", "cancelled"])(
    "does not reinterpret an unevaluated name with conclusion %s",
    (conclusion) => {
      const result = evaluateRequiredChecks(
        ["ui"],
        [{ name: lifecycleName("ui"), status: "completed", conclusion }],
        [],
      );
      expect(result).toMatchObject({ ok: false, missing: ["ui"] });
    },
  );

  it("preserves a newer canonical failure and refuses unknown or inactive names", () => {
    const result = evaluateRequiredChecks(
      ["ui"],
      [
        { id: 1, name: lifecycleName("ui"), status: "completed", conclusion: "skipped" },
        { id: 2, name: "ui", status: "completed", conclusion: "failure" },
      ],
      [],
    );
    expect(result.failed).toEqual([{ name: "ui", source: "check-run", state: "failure" }]);
    for (const name of ["inactive PR - ui", lifecycleName("ui").replace("'open'", "'closed'")]) {
      expect(
        evaluateRequiredChecks(["ui"], [{ name, status: "completed", conclusion: "skipped" }], []),
      ).toMatchObject({ ok: false, missing: ["ui"] });
    }
  });

  it("passes when every required check succeeded as a check run or commit status", () => {
    const result = evaluateRequiredChecks(
      ["ci", "external/status"],
      [{ conclusion: "success", name: "ci", status: "completed" }],
      [{ context: "external/status", state: "success" }],
    );

    expect(result).toMatchObject({
      failed: [],
      missing: [],
      ok: true,
      passed: ["ci", "external/status"],
      pending: [],
    });
  });

  it("separates pending, failed, and missing checks", () => {
    const result = evaluateRequiredChecks(
      ["ci", "ui", "actionlint", "dependency-review"],
      [
        { conclusion: "success", name: "ci", status: "completed" },
        { conclusion: "failure", name: "ui", status: "completed" },
        { conclusion: null, name: "actionlint", status: "in_progress" },
      ],
      [],
    );

    expect(result.ok).toBe(false);
    expect(result.passed).toEqual(["ci"]);
    expect(result.failed).toEqual([{ name: "ui", source: "check-run", state: "failure" }]);
    expect(result.pending).toEqual([
      { name: "actionlint", source: "check-run", state: "in_progress" },
    ]);
    expect(result.missing).toEqual(["dependency-review"]);
  });
});

// ADR-0178: an integration run may reuse the required matrix's verdict when this commit's tree is
// byte-identical to a pull-request head that matrix already proved. The reused gate then reports
// `skipped` on the release commit while its evidence binds the tree-identical head. The release
// binds a tree, not a sha, so that evidence counts for a skipped, pending or missing check (#4931),
// and only after the trees were confirmed equal. A gate that ran and FAILED here is never rescued.
describe("resolveWithTreeEvidence", () => {
  const skippedResult = () => ({
    failed: [{ name: "ui", source: "check-run", state: "skipped" }],
    missing: [],
    ok: false,
    passed: ["ci"],
    pending: [],
  });
  const green = (name) => ({ name, status: "completed", conclusion: "success" });

  it("accepts a skipped check an identical tree already proved green", () => {
    const resolved = resolveWithTreeEvidence(skippedResult(), [green("ui")]);
    expect(resolved.ok).toBe(true);
    expect(resolved.failed).toEqual([]);
    expect(resolved.passed).toContain("ui");
  });

  it("never rescues a check that ran and failed on this commit", () => {
    const failed = {
      failed: [{ name: "ui", source: "check-run", state: "failure" }],
      missing: [],
      ok: false,
      passed: [],
      pending: [],
    };
    const resolved = resolveWithTreeEvidence(failed, [green("ui")]);
    expect(resolved.ok).toBe(false);
    expect(resolved.failed).toEqual(failed.failed);
  });

  it("never rescues a check the identical tree did not prove", () => {
    const resolved = resolveWithTreeEvidence(skippedResult(), [green("Core quality")]);
    expect(resolved.ok).toBe(false);
    expect(resolved.failed).toHaveLength(1);
  });

  it("ignores tree evidence that did not itself conclude success", () => {
    for (const run of [
      { name: "ui", status: "completed", conclusion: "skipped" },
      { name: "ui", status: "completed", conclusion: "failure" },
      { name: "ui", status: "in_progress", conclusion: null },
    ]) {
      expect(resolveWithTreeEvidence(skippedResult(), [run]).ok).toBe(false);
    }
  });

  it("leaves the verdict untouched when there is no tree evidence at all", () => {
    for (const evidence of [[], undefined, null]) {
      expect(resolveWithTreeEvidence(skippedResult(), evidence)).toEqual(skippedResult());
    }
  });

  it("keeps the run red while something else is still missing or pending", () => {
    const mixed = { ...skippedResult(), missing: ["workflow hygiene"] };
    const resolved = resolveWithTreeEvidence(mixed, [green("ui")]);
    expect(resolved.ok).toBe(false);
    expect(resolved.missing).toEqual(["workflow hygiene"]);
  });
  // #4931: the release does not wait for a dev run of a check the identical tree already passed.
  const actions = (name) => ({ ...green(name), app: { id: 15368, slug: "github-actions" } });
  const waiting = () => ({
    failed: [],
    missing: ["Analyze (javascript-typescript)"],
    ok: false,
    passed: ["workflow hygiene"],
    pending: [{ name: "ci", source: "check-run", state: "in_progress", appId: 15368 }],
  });

  it("accepts a pending or not yet reported check the identical tree proved green", () => {
    const resolved = resolveWithTreeEvidence(waiting(), [
      actions("ci"),
      actions("Analyze (javascript-typescript)"),
    ]);
    expect(resolved.ok).toBe(true);
    expect(resolved.pending).toEqual([]);
    expect(resolved.missing).toEqual([]);
    expect(resolved.passed).toEqual(["workflow hygiene", "ci", "Analyze (javascript-typescript)"]);
  });

  it("resolves a pending check only from its own app and a missing one only from Actions", () => {
    const foreign = (name) => ({ ...green(name), app: { id: 99, slug: "other-app" } });
    const resolved = resolveWithTreeEvidence(waiting(), [
      foreign("ci"),
      foreign("Analyze (javascript-typescript)"),
    ]);
    expect(resolved.ok).toBe(false);
    expect(resolved.pending.map((entry) => entry.name)).toEqual(["ci"]);
    expect(resolved.missing).toEqual(["Analyze (javascript-typescript)"]);
    const noApp = resolveWithTreeEvidence(waiting(), [green("Analyze (javascript-typescript)")]);
    expect(noApp.missing).toEqual(["Analyze (javascript-typescript)"]);
  });

  it("never resolves a pending commit status or a check the tree did not pass", () => {
    const status = {
      ...waiting(),
      missing: [],
      pending: [{ name: "ci", source: "status", state: "pending" }],
    };
    expect(resolveWithTreeEvidence(status, [actions("ci")]).ok).toBe(false);
    for (const conclusion of ["failure", "cancelled", "skipped"]) {
      const run = { ...actions("ci"), conclusion };
      expect(
        resolveWithTreeEvidence(waiting(), [run, actions("Analyze (javascript-typescript)")]).ok,
      ).toBe(false);
    }
  });

  it("lets only the newest run of a check on the head prove it", () => {
    const older = { ...actions("ci"), started_at: "2026-12-21T10:00:00Z" };
    const newer = { ...older, conclusion: "failure", started_at: "2026-12-21T11:00:00Z" };
    const analyze = actions("Analyze (javascript-typescript)");
    expect(resolveWithTreeEvidence(waiting(), [older, newer, analyze]).ok).toBe(false);
    expect(resolveWithTreeEvidence(waiting(), [newer, { ...older }, analyze]).ok).toBe(false);
    const rerun = { ...newer, conclusion: "success", started_at: "2026-12-21T12:00:00Z" };
    expect(resolveWithTreeEvidence(waiting(), [older, newer, rerun, analyze]).ok).toBe(true);
  });

  it("orders attempts by start, so a long older success never outlives a newer failure", () => {
    // Attempt A starts first and succeeds last; attempt B starts later and fails earlier.
    const attemptA = {
      ...actions("ci"),
      completed_at: "2026-12-21T10:20:00Z",
      started_at: "2026-12-21T10:00:00Z",
    };
    const attemptB = {
      ...attemptA,
      completed_at: "2026-12-21T10:10:00Z",
      conclusion: "failure",
      started_at: "2026-12-21T10:05:00Z",
    };
    const analyze = actions("Analyze (javascript-typescript)");
    expect(resolveWithTreeEvidence(waiting(), [attemptA, attemptB, analyze]).ok).toBe(false);
  });

  it("keeps the newest run per name AND app, so another app's run never hides a proof", () => {
    const proof = { ...actions("ci"), started_at: "2026-12-21T10:00:00Z" };
    const otherApp = {
      ...proof,
      app: { id: 99, slug: "some-app" },
      conclusion: "failure",
      started_at: "2026-12-21T11:00:00Z",
    };
    const analyze = actions("Analyze (javascript-typescript)");
    expect(resolveWithTreeEvidence(waiting(), [proof, otherApp, analyze]).ok).toBe(true);
  });

  // A planned run reduces steps and matrix legs inside jobs that still conclude `success`.
  it("admits no job of a pull_request run that had a base plan", () => {
    const head = "b".repeat(40);
    const { workflow_runs: runs } = pullRequestRuns(head);
    const sbom = actionsSuccess("Build, scan, SBOM, smoke");
    const plan = actionsSuccess("Checks selected by the base plan");
    expect(pullRequestEventCheckRuns([sbom, plan], runs, head)).toEqual([]);
    const skipped = { ...plan, conclusion: "skipped" };
    expect(pullRequestEventCheckRuns([sbom, skipped], runs, head)).toContain(sbom);
  });

  it("admits only the jobs of a pull_request run on the merged head", () => {
    const head = "b".repeat(40);
    const prRun = actionsSuccess("ci");
    const dispatchRun = actionsSuccess("ci", 6);
    const runs = {
      workflow_runs: [
        { check_suite_id: PR_SUITE, event: "pull_request", head_sha: head },
        { check_suite_id: 6, event: "workflow_dispatch", head_sha: head },
      ],
    };
    expect(pullRequestEventCheckRuns([prRun, dispatchRun], runs.workflow_runs, head)).toEqual([
      prRun,
    ]);
    // A dispatch run alone proves nothing, even with the same name and a green conclusion.
    expect(
      pullRequestEventCheckRuns(
        [dispatchRun],
        pullRequestRuns(head, "workflow_dispatch").workflow_runs,
        head,
      ),
    ).toEqual([]);
    // A pull_request run on another head, or a non-Actions producer, proves nothing either.
    expect(
      pullRequestEventCheckRuns([prRun], pullRequestRuns("c".repeat(40)).workflow_runs, head),
    ).toEqual([]);
    expect(
      pullRequestEventCheckRuns(
        [{ ...prRun, app: { id: 99, slug: "some-app" } }],
        runs.workflow_runs,
        head,
      ),
    ).toEqual([]);
    expect(pullRequestEventCheckRuns([prRun], undefined, head)).toEqual([]);
  });

  // An edit of the merged pull request leaves a skipped run that judged nothing. A job skipped before
  // the merge, for example because one it needs had failed, still outvotes an earlier success.
  it("ignores a skipped check only when it started after the merge", () => {
    const head = "b".repeat(40);
    const mergedAt = "2026-12-21T12:00:00Z";
    const suites = pullRequestRuns(head).workflow_runs;
    const at = (time, conclusion) => ({
      ...actionsSuccess("ui"),
      conclusion,
      started_at: `2026-12-21T${time}Z`,
    });
    const proof = at("10:00:00", "success");
    const kept = (later, merged) =>
      pullRequestEventCheckRuns([proof, later], suites, head, merged).includes(later);
    expect(kept(at("13:00:00", "skipped"), mergedAt)).toBe(false);
    for (const time of ["11:00:00", "12:00:00"])
      expect(kept(at(time, "skipped"), mergedAt)).toBe(true);
    expect(kept(at("13:00:00", "failure"), mergedAt)).toBe(true);
    for (const unusable of [undefined, null, "soon"]) {
      expect(kept(at("13:00:00", "skipped"), unusable)).toBe(true);
    }
    const reused = {
      failed: [{ name: "ui", state: "skipped", appId: 15368 }],
      missing: [],
      ok: false,
      passed: [],
      pending: [],
    };
    const provesUi = (later) =>
      resolveWithTreeEvidence(
        reused,
        pullRequestEventCheckRuns([proof, later], suites, head, mergedAt),
      ).ok;
    expect(provesUi(at("13:00:00", "skipped"))).toBe(true);
    expect(provesUi(at("11:00:00", "skipped"))).toBe(false);
  });

  it("takes evidence only from the pull request merged as this commit", () => {
    const sha = "a".repeat(40);
    expect(mergedAsCommit(mergedPull("b".repeat(40)), sha)).toBe(true);
    for (const pull of [
      { ...mergedPull("b".repeat(40)), merged_at: null },
      { ...mergedPull("b".repeat(40)), merged_at: "" },
      { ...mergedPull("b".repeat(40)), merge_commit_sha: "c".repeat(40) },
      { head: { sha: "b".repeat(40) } },
      undefined,
    ]) {
      expect(mergedAsCommit(pull, sha)).toBe(false);
    }
  });

  it("asks for tree evidence only when something is skipped, pending or missing", () => {
    expect(awaitsTreeEvidence(waiting())).toBe(true);
    expect(awaitsTreeEvidence({ ...waiting(), pending: [] })).toBe(true);
    expect(awaitsTreeEvidence({ ...waiting(), missing: [] })).toBe(true);
    expect(awaitsTreeEvidence(skippedResult())).toBe(true);
    expect(
      awaitsTreeEvidence({
        failed: [{ name: "ui", source: "check-run", state: "failure" }],
        missing: [],
        ok: false,
        passed: [],
        pending: [],
      }),
    ).toBe(false);
  });
});

// `githubJson` prefers the `gh` CLI and only falls back to fetch. These tests drive the HTTP
// layer, so the CLI resolution is made to fail: that is the documented fallback path, not a
// behaviour change, and it keeps the suite hermetic (no `gh`, no network, no credentials).
vi.mock("../lib/host-executable.mjs", () => ({
  resolveHostExecutable: () => {
    throw new Error("gh unavailable in tests");
  },
}));

// ADR-0178 added the tree-identity path to this verifier: a required check that is `skipped` on the
// release commit counts when a commit carrying the IDENTICAL tree proved it green. Every step of
// that path is exercised here, because each one can only ever widen what the release accepts.
describe("tree-identity evidence lookup", () => {
  const OWNER = "owner";
  const REPO = "repo";
  const TOKEN = "t";
  const SHA = "a".repeat(40);
  const HEAD = "b".repeat(40);
  const TREE = "c".repeat(40);
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  /**
   * Route fetch by URL substring, MOST SPECIFIC FIRST. The check-runs URL also contains
   * "/commits/", so a plain first-match would answer it with the commit payload and the test would
   * fail for a reason that has nothing to do with the code under test.
   */
  function routeFetch(routes) {
    globalThis.fetch = async (url) => {
      const ordered = Object.entries(routes).toSorted(
        ([left], [right]) => right.length - left.length,
      );
      for (const [needle, value] of ordered) {
        if (String(url).includes(needle)) {
          if (value === "throw") throw new Error("network");
          return { ok: true, status: 200, json: async () => value };
        }
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };
  }

  describe("fetchTreeSha", () => {
    it("reads a well-formed tree sha", async () => {
      routeFetch({ "/commits/": { commit: { tree: { sha: TREE } } } });
      await expect(
        fetchTreeSha({ owner: OWNER, repo: REPO, sha: SHA, token: TOKEN }),
      ).resolves.toBe(TREE);
    });

    it.each([
      ["a malformed sha", { commit: { tree: { sha: "nope" } } }],
      ["a missing tree", { commit: {} }],
      ["a request failure", "throw"],
    ])("returns undefined for %s, so no evidence is inferred", async (_label, body) => {
      routeFetch({ "/commits/": body });
      await expect(
        fetchTreeSha({ owner: OWNER, repo: REPO, sha: SHA, token: TOKEN }),
      ).resolves.toBeUndefined();
    });
  });

  describe("checkRunsForIdenticalTree", () => {
    it("returns the head's check runs when its tree matches", async () => {
      routeFetch({
        "/commits/": { commit: { tree: { sha: TREE } } },
        "/check-runs": { check_runs: [{ name: "ui", status: "completed", conclusion: "success" }] },
      });
      const runs = await checkRunsForIdenticalTree({
        headSha: HEAD,
        owner: OWNER,
        repo: REPO,
        token: TOKEN,
        treeSha: TREE,
      });
      expect(runs).toHaveLength(1);
    });

    it("returns nothing when the candidate's tree differs by one byte", async () => {
      routeFetch({ "/commits/": { commit: { tree: { sha: "d".repeat(40) } } } });
      await expect(
        checkRunsForIdenticalTree({
          headSha: HEAD,
          owner: OWNER,
          repo: REPO,
          token: TOKEN,
          treeSha: TREE,
        }),
      ).resolves.toEqual([]);
    });

    it("returns nothing when the check-run request fails", async () => {
      routeFetch({ "/commits/": { commit: { tree: { sha: TREE } } }, "/check-runs": "throw" });
      await expect(
        checkRunsForIdenticalTree({
          headSha: HEAD,
          owner: OWNER,
          repo: REPO,
          token: TOKEN,
          treeSha: TREE,
        }),
      ).resolves.toEqual([]);
    });
  });

  describe("fetchTreeIdenticalCheckRuns", () => {
    it("collects evidence from a pull-request head that carries the same tree", async () => {
      globalThis.fetch = async (url) => {
        const text = String(url);
        if (text.includes("/pulls")) {
          return { ok: true, status: 200, json: async () => [mergedPull(HEAD)] };
        }
        if (text.includes("/actions/runs")) {
          return { ok: true, status: 200, json: async () => pullRequestRuns(HEAD) };
        }
        if (text.includes("/check-runs")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ check_runs: [actionsSuccess("ui")] }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ commit: { tree: { sha: TREE } } }) };
      };
      const runs = await fetchTreeIdenticalCheckRuns({
        owner: OWNER,
        repo: REPO,
        sha: SHA,
        token: TOKEN,
      });
      expect(runs.map((run) => run.name)).toEqual(["ui"]);
    });

    // The job an edit of the merged pull request leaves, as GitHub names it: unevaluated.
    it("drops only a check that was skipped after the merge", async () => {
      const lifecycle =
        "(github.event_name != 'pull_request' || github.event.pull_request.state == 'open') && 'workflow hygiene' || 'inactive PR - workflow hygiene'";
      const reused = {
        failed: [{ name: "workflow hygiene", state: "skipped", appId: 15368 }],
        missing: [],
        ok: false,
        passed: [],
        pending: [],
      };
      const proves = async (skippedAt) => {
        const checks = [
          { ...actionsSuccess("workflow hygiene"), started_at: "2026-12-21T10:00:00Z" },
          { ...actionsSuccess(lifecycle), conclusion: "skipped", started_at: skippedAt },
        ];
        routeFetch({
          [`/commits/${SHA}/pulls`]: [mergedPull(HEAD)],
          "/actions/runs": pullRequestRuns(HEAD),
          "/check-runs": { check_runs: checks },
          "/commits/": { commit: { tree: { sha: TREE } } },
        });
        const input = { owner: OWNER, repo: REPO, sha: SHA, token: TOKEN };
        return resolveWithTreeEvidence(reused, await fetchTreeIdenticalCheckRuns(input)).ok;
      };
      await expect(proves("2026-12-21T14:00:00Z")).resolves.toBe(true);
      await expect(proves("2026-12-21T12:00:00Z")).resolves.toBe(false);
    });

    it("returns nothing when this commit's own tree cannot be read", async () => {
      routeFetch({ "/commits/": "throw" });
      await expect(
        fetchTreeIdenticalCheckRuns({ owner: OWNER, repo: REPO, sha: SHA, token: TOKEN }),
      ).resolves.toEqual([]);
    });

    it("returns nothing when the pull-request lookup fails or is malformed", async () => {
      routeFetch({ "/commits/": { commit: { tree: { sha: TREE } } }, "/pulls": "throw" });
      await expect(
        fetchTreeIdenticalCheckRuns({ owner: OWNER, repo: REPO, sha: SHA, token: TOKEN }),
      ).resolves.toEqual([]);
    });

    it("skips a candidate whose head IS this commit, which is not independent evidence", async () => {
      globalThis.fetch = async (url) => {
        const text = String(url);
        if (text.includes("/pulls")) {
          return { ok: true, status: 200, json: async () => [{ head: { sha: SHA } }] };
        }
        return { ok: true, status: 200, json: async () => ({ commit: { tree: { sha: TREE } } }) };
      };
      await expect(
        fetchTreeIdenticalCheckRuns({ owner: OWNER, repo: REPO, sha: SHA, token: TOKEN }),
      ).resolves.toEqual([]);
    });
  });

  describe("applyTreeEvidence", () => {
    const config = { owner: OWNER, repo: REPO, sha: SHA, token: TOKEN };

    it("returns the verdict untouched when nothing is skipped, without any request", async () => {
      let called = false;
      globalThis.fetch = async () => {
        called = true;
        return { ok: false, status: 404, json: async () => ({}) };
      };
      const verdict = { failed: [], missing: [], ok: true, passed: ["ci"], pending: [] };
      await expect(applyTreeEvidence(config, verdict)).resolves.toBe(verdict);
      expect(called).toBe(false);
    });

    it("accepts a skipped check that an identical tree proved green", async () => {
      globalThis.fetch = async (url) => {
        const text = String(url);
        if (text.includes("/pulls")) {
          return { ok: true, status: 200, json: async () => [mergedPull(HEAD)] };
        }
        if (text.includes("/actions/runs")) {
          return { ok: true, status: 200, json: async () => pullRequestRuns(HEAD) };
        }
        if (text.includes("/check-runs")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ check_runs: [actionsSuccess("ui")] }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ commit: { tree: { sha: TREE } } }) };
      };
      const verdict = {
        failed: [{ name: "ui", source: "check-run", state: "skipped", appId: 15368 }],
        missing: [],
        ok: false,
        passed: [],
        pending: [],
      };
      const resolved = await applyTreeEvidence(config, verdict);
      expect(resolved.ok).toBe(true);
      expect(resolved.passed).toContain("ui");
    });

    // CodeRabbit on #4945: the public evaluation publisher promises every check passed on this
    // exact commit, so with `skippedOnly` a running or missing check keeps waiting.
    it("resolves only a skipped check when the caller asks for skippedOnly", async () => {
      globalThis.fetch = async (url) => {
        const text = String(url);
        if (text.includes("/pulls")) {
          return { ok: true, status: 200, json: async () => [mergedPull(HEAD)] };
        }
        if (text.includes("/actions/runs")) {
          return { ok: true, status: 200, json: async () => pullRequestRuns(HEAD) };
        }
        if (text.includes("/check-runs")) {
          const runs = ["ui", "ci", "Core quality"].map((name) => actionsSuccess(name));
          return { ok: true, status: 200, json: async () => ({ check_runs: runs }) };
        }
        return { ok: true, status: 200, json: async () => ({ commit: { tree: { sha: TREE } } }) };
      };
      const verdict = {
        failed: [{ name: "ui", source: "check-run", state: "skipped", appId: 15368 }],
        missing: ["Core quality"],
        ok: false,
        passed: [],
        pending: [{ name: "ci", source: "check-run", state: "in_progress", appId: 15368 }],
      };
      const strict = await applyTreeEvidence({ ...config, skippedOnly: true }, verdict);
      expect(strict.passed).toEqual(["ui"]);
      expect(strict.pending.map((entry) => entry.name)).toEqual(["ci"]);
      expect(strict.missing).toEqual(["Core quality"]);
      expect(strict.ok).toBe(false);
      const release = await applyTreeEvidence(config, verdict);
      expect(release.ok).toBe(true);
    });

    it("leaves a skipped check failing when no identical tree proves it", async () => {
      routeFetch({ "/commits/": "throw" });
      const verdict = {
        failed: [{ name: "ui", source: "check-run", state: "skipped" }],
        missing: [],
        ok: false,
        passed: [],
        pending: [],
      };
      const resolved = await applyTreeEvidence(config, verdict);
      expect(resolved.ok).toBe(false);
      expect(resolved.failed).toHaveLength(1);
    });
  });
});

// Reuse must come from ONE candidate and ONE producing app. Both of these widen what the release
// accepts if they are wrong, so each is pinned by the case that would exploit it.
describe("reuse evidence is bound, not aggregated", () => {
  const skipped = (appId) => ({
    failed: [{ name: "ui", source: "check-run", state: "skipped", appId }],
    missing: [],
    ok: false,
    passed: [],
    pending: [],
  });
  const success = (name, appId) => ({
    name,
    status: "completed",
    conclusion: "success",
    app: { id: appId },
  });

  it("accepts a success from the SAME app", () => {
    const resolved = resolveWithTreeEvidence(skipped(42), [success("ui", 42)]);
    expect(resolved.ok).toBe(true);
    expect(resolved.passed).toContain("ui");
  });

  it("refuses a same-named success from a DIFFERENT app", () => {
    const resolved = resolveWithTreeEvidence(skipped(42), [success("ui", 99)]);
    expect(resolved.ok).toBe(false);
    expect(resolved.failed).toHaveLength(1);
  });

  it("refuses when the evidence carries no app and the skipped check does", () => {
    const resolved = resolveWithTreeEvidence(skipped(42), [success("ui", undefined)]);
    expect(resolved.ok).toBe(false);
  });

  it("refuses when the skipped check carries no app and the evidence does", () => {
    const resolved = resolveWithTreeEvidence(skipped(undefined), [success("ui", 42)]);
    expect(resolved.ok).toBe(false);
  });

  it("takes evidence from ONE candidate, never a union across commits", async () => {
    // Two tree-identical candidates: the first proves only `ui`, the second only `Core quality`.
    // A union would satisfy both; binding to one candidate must not.
    const HEAD_A = "1".repeat(40);
    const HEAD_B = "2".repeat(40);
    const TREE = "c".repeat(40);
    const SHA = "a".repeat(40);
    const original = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const text = String(url);
      if (text.includes("/pulls")) {
        return {
          ok: true,
          status: 200,
          json: async () => [mergedPull(HEAD_A), mergedPull(HEAD_B)],
        };
      }
      if (text.includes("/actions/runs")) {
        const head = text.includes(HEAD_A) ? HEAD_A : HEAD_B;
        return { ok: true, status: 200, json: async () => pullRequestRuns(head) };
      }
      if (text.includes("/check-runs")) {
        const name = text.includes(HEAD_A) ? "ui" : "Core quality";
        return {
          ok: true,
          status: 200,
          json: async () => ({ check_runs: [actionsSuccess(name)] }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ commit: { tree: { sha: TREE } } }) };
    };
    try {
      const runs = await fetchTreeIdenticalCheckRuns({
        owner: "owner",
        repo: "repo",
        sha: SHA,
        token: "t",
      });
      // Only the first candidate's evidence, so `Core quality` is not in it.
      expect(runs.map((run) => run.name)).toEqual(["ui"]);
    } finally {
      globalThis.fetch = original;
    }
  });
});

// #3565, the 1.1.1 publish. GitHub lists a commit's check runs newest first, 100 to a page, and the
// `workflow_run` observers attach one to the default-branch head for every workflow run that
// completes anywhere in the repository. The release commit carried 125; `ui` was entry 100 of 100 and
// the five other required checks, created first, sat on page 2. The single-page read called them
// missing and the publish failed with every gate green.
describe("a release commit with more check runs than one page", () => {
  const CONFIG = { owner: "owner", repo: "repo", sha: "a".repeat(40), token: "t" };
  const REQUIRED = ["ci", "workflow hygiene", "ui"];
  const original = globalThis.fetch;
  const green = (name) => ({ conclusion: "success", id: 1, name, status: "completed" });
  const observers = Array.from({ length: 100 }, (_, index) => green(`observer ${index}`));

  afterEach(() => {
    globalThis.fetch = original;
  });

  function pagedFetch(pages) {
    const requested = [];
    globalThis.fetch = async (url) => {
      const text = String(url);
      requested.push(text);
      if (text.endsWith("/status")) return { ok: true, json: async () => ({ statuses: [] }) };
      const page = Number(new URL(text).searchParams.get("page") ?? "1");
      return { ok: true, json: async () => pages(page) };
    };
    return requested;
  }

  it("finds the required checks on the second page", async () => {
    const requested = pagedFetch((page) => ({
      check_runs: page === 1 ? observers : REQUIRED.map(green),
    }));
    const verdict = await readRequiredChecksVerdict(CONFIG, REQUIRED);
    expect(verdict).toMatchObject({ failed: [], missing: [], ok: true, pending: [] });
    expect(
      requested.filter((url) => url.includes("/check-runs")).map((url) => url.slice(-6)),
    ).toEqual(["page=1", "page=2"]);
  });

  it("stops at the first short page", async () => {
    const requested = pagedFetch(() => ({ check_runs: REQUIRED.map(green) }));
    await expect(fetchAllCheckRuns(CONFIG)).resolves.toHaveLength(3);
    expect(requested).toHaveLength(1);
  });

  it("refuses a listing it cannot read to the end instead of judging a part of it", async () => {
    const requested = pagedFetch(() => ({ check_runs: observers }));
    await expect(fetchAllCheckRuns(CONFIG)).rejects.toThrow(
      `span more than ${CHECK_RUN_PAGE_LIMIT} pages`,
    );
    expect(requested).toHaveLength(CHECK_RUN_PAGE_LIMIT);
  });

  it("refuses a malformed page", async () => {
    pagedFetch(() => ({}));
    await expect(fetchAllCheckRuns(CONFIG)).rejects.toThrow("are malformed");
  });

  it("reads the tree-identical head to the end as well", async () => {
    const TREE = "c".repeat(40);
    globalThis.fetch = async (url) => {
      const text = String(url);
      if (!text.includes("/check-runs")) {
        return { ok: true, json: async () => ({ commit: { tree: { sha: TREE } } }) };
      }
      const page = Number(new URL(text).searchParams.get("page") ?? "1");
      return {
        ok: true,
        json: async () => ({ check_runs: page === 1 ? observers : [green("ui")] }),
      };
    };
    const runs = await checkRunsForIdenticalTree({
      ...CONFIG,
      headSha: "b".repeat(40),
      treeSha: TREE,
    });
    expect(runs.map((run) => run.name)).toContain("ui");
  });
});
