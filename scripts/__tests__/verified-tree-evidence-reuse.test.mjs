// quick-check: guard
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

import {
  acceptMergedPullCandidate,
  REUSED_JOB_NAMES,
  REUSED_JOB_PREFIXES,
} from "../resolve-verified-tree-evidence.mjs";
import { expressionScope } from "../lib/ci-local/expressions.mjs";
import { expandMatrix } from "../lib/ci-local/plan.mjs";
import { pullRequestJobNames } from "../lib/workflow-trigger-scenarios.mjs";
import { describe, expect, it } from "vitest";

// ADR-0178. `dev` is protected with linear history and signed squash merges, so the commit that
// lands carries a new sha but the IDENTICAL tree as the pull-request head the required matrix
// already measured. Re-running that matrix cannot discover anything the pull-request run missed —
// it only re-rolls per-job infrastructure flake against a proven tree. Measured before this change:
// 100 of 100 `dev` runs carried an already-proven tree, 15 of them went red anyway (~1% flake
// across ~18 jobs), at ~48 minutes each.
//
// Two halves are pinned here, and both must hold for the reuse to stay safe:
//   1. every expensive job is actually gated, and can resolve the gate it is asked about;
//   2. the aggregator still fails closed — reuse is accepted ONLY with complete evidence, and
//      never covers a gate that ran and failed on this run.

function writeBlobs(directory, count, content) {
  mkdirSync(directory);
  for (let index = 1; index <= count; index++)
    writeFileSync(join(directory, `blob-${index}-6.json`), content);
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflow = YAML.parse(readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8"));
const jobs = workflow.jobs;
const nightly = YAML.parse(
  readFileSync(join(repoRoot, ".github", "workflows", "nightly-test-control.yml"), "utf8"),
);
const portableTargets = [
  { platform_target: "linux-x64", runner: "ubuntu-latest" },
  { platform_target: "windows-x64", runner: "windows-latest" },
  { platform_target: "macos-arm64", runner: "macos-26" },
];
const intelTarget = { platform_target: "macos-x64", runner: "macos-15-intel" };

/** Every job whose verdict a verified tree lets this run reuse. */
const GATED_JOBS = Object.freeze([
  "semantic-duplication",
  "core-quality",
  "repository-lint",
  "sonar-rules-engine",
  "coverage-packages",
  "coverage-ui",
  "coverage-scripts",
  "coverage-sonar",
  "build-scan-sbom-smoke",
  "cross-platform-smoke",
  "portable-secure-read",
  "firefox-smoke",
  "webkit-smoke",
  "ui",
  "ui-journeys",
]);

/** The guard names the job it stands on, so that no job can be left out on another one's proof. */
const guard = (job) => `!contains(needs.verified-tree.outputs.proven-gates, ',${job},')`;

/** Default job results for one aggregator case: everything green, no reuse. */
const AGGREGATOR_DEFAULTS = Object.freeze({
  GITHUB_STEP_SUMMARY: "/dev/null",
  CHANGE_SCOPE_RESULT: "success",
  PROTECTED_BRANCH_RESULT: "success",
  CORE_QUALITY_RESULT: "success",
  REPOSITORY_LINT_RESULT: "success",
  SCRIPTS_RESULT: "success",
  COVERAGE_SONAR_RESULT: "success",
  SECRET_SCAN_RESULT: "success",
  SEMANTIC_DUPLICATION_RESULT: "success",
  SONAR_RULES_ENGINE_RESULT: "success",
  UI_RESULT: "success",
  UI_JOURNEYS_RESULT: "success",
  BUILD_SCAN_SBOM_SMOKE_RESULT: "success",
  CROSS_PLATFORM_RESULT: "success",
  FIREFOX_RESULT: "success",
  WEBKIT_RESULT: "success",
  PORTABLE_SECURE_READ_RESULT: "success",
  SBOM_PROVENANCE_RESULT: "skipped",
  DOCUMENTATION_ONLY: "false",
  EDITOR_FAST_PR: "false",
  VERIFIED_TREE_RESULT: "success",
  TREE_VERIFIED: "false",
  PROVEN_GATES: "",
  TREE_EVIDENCE_RUN_ID: "",
  TREE_EVIDENCE_HEAD_SHA: "",
  TREE_EVIDENCE_TREE_SHA: "",
  HOTFIX_LANE: "false",
  HOTFIX_LANE_RESULT: "skipped",
});

/** A fully populated reuse claim: tree proven, every gated job skipped by the guard. */
const REUSING = Object.freeze({
  TREE_VERIFIED: "true",
  PROVEN_GATES: `,${GATED_JOBS.join(",")},`,
  TREE_EVIDENCE_RUN_ID: "35494673014",
  TREE_EVIDENCE_HEAD_SHA: "ff5c58ea61685b4de7b9546c8ae7fe48fa75c77d",
  TREE_EVIDENCE_TREE_SHA: "a2847b68a9c436c015dd07e6e542169c1eb56470",
  CORE_QUALITY_RESULT: "skipped",
  REPOSITORY_LINT_RESULT: "skipped",
  SCRIPTS_RESULT: "skipped",
  COVERAGE_SONAR_RESULT: "skipped",
  SEMANTIC_DUPLICATION_RESULT: "skipped",
  SONAR_RULES_ENGINE_RESULT: "skipped",
  UI_RESULT: "skipped",
  UI_JOURNEYS_RESULT: "skipped",
  BUILD_SCAN_SBOM_SMOKE_RESULT: "skipped",
  CROSS_PLATFORM_RESULT: "skipped",
  FIREFOX_RESULT: "skipped",
  WEBKIT_RESULT: "skipped",
  PORTABLE_SECURE_READ_RESULT: "skipped",
});

/**
 * Run the aggregator's real shell body under one environment and report its exit code.
 * @param {Record<string, string>} overrides
 * @returns {number}
 */
function runAggregator(overrides) {
  const script = jobs.ci.steps.find((step) => typeof step.run === "string").run;
  try {
    execFileSync("bash", ["-e", "-c", script], {
      env: { ...process.env, ...AGGREGATOR_DEFAULTS, ...overrides },
      stdio: "pipe",
    });
    return 0;
  } catch (error) {
    return typeof error.status === "number" ? error.status : 1;
  }
}

describe("verified-tree resolver job", () => {
  it("exists and publishes the identity the aggregator verifies", () => {
    expect(jobs["verified-tree"]).toBeDefined();
    expect(Object.keys(jobs["verified-tree"].outputs)).toEqual(
      expect.arrayContaining([
        "tree-verified",
        "evidence-run-id",
        "evidence-head-sha",
        "evidence-tree-sha",
      ]),
    );
  });

  it("reads no secrets and cannot write anything", () => {
    const permissions = jobs["verified-tree"].permissions;
    expect(permissions).toEqual({ actions: "read", contents: "read", "pull-requests": "read" });
    expect(JSON.stringify(jobs["verified-tree"])).not.toContain("secrets.");
  });
});

// `!cancelled()`, never `always()` (ADR-0157): both run a job after a failed need, but GitHub keeps
// a running job whose `if:` is still true when the run is cancelled, so `always()` left superseded
// pull-request runs alive and holding the concurrency group the new head's run waits on.
const LIVE_PR =
  "(github.event_name != 'pull_request' || github.event.pull_request.state == 'open')";
const COND = (job, extra) =>
  "${{ !cancelled() && " + LIVE_PR + " && " + (extra ? extra + " && " : "") + guard(job) + " }}";
const EDITOR_CLAUSE =
  "(github.event_name != 'pull_request' || github.base_ref != 'feat/keiko-editor')";
const DOC_ONLY_CLAUSE = "needs.change-scope.outputs.documentation-only != 'true'";
// The ONE sanctioned escape from the guard (ADR-0178 D1, amended 2026-09-25): the coverage chain
// runs on every push to `dev` even for a proven tree, because SonarCloud
// files an analysis under the branch or pull request the scanner names — the pull-request analysis
// measures the same bytes but never advances `dev`'s branch history. Only a `push` to exactly
// `refs/heads/dev` qualifies; a pull request, a merge group or another branch keeps the plain guard.
const DEV_PUSH_CLAUSE = "(github.event_name == 'push' && github.ref == 'refs/heads/dev')";
const COND_OR_DEV_PUSH = (job) =>
  "${{ !cancelled() && " + LIVE_PR + " && (" + guard(job) + " || " + DEV_PUSH_CLAUSE + ") }}";
// The coverage suites themselves take no escape: on a proven `dev` tree the coverage resolver names
// them only while the proving run's files are still there (ADR-0178 D1, amended for #4796, and D9).
const WITH_NEW_PACKAGES = "needs.verified-tree.outputs.coverage-complement != '[]'";
const WITH_NEW_UI = "needs.verified-tree.outputs.coverage-pr-ui != 'true'";
const WITH_SELECTED_UI = "needs.change-scope.outputs.test-ui != 'false'";
const WITH_SELECTED_SCRIPTS = "needs.change-scope.outputs.test-packages == ''";
const COND_COVERAGE = (job, scope) =>
  "${{ !cancelled() && " + LIVE_PR + " && " + guard(job) + " && " + scope + " }}";

/**
 * The EXACT condition each gated job must carry. A substring check would also accept a
 * contradictory or weakened expression (`false && <guard>`, or an added `||` escape hatch), so
 * every condition is compared whole, including its job-specific clauses.
 */
// docs/qa/hotfix-lane.md: an admitted hotfix, and the dev push of its merge, skip exactly the
// coverage chain and the Firefox and WebKit smokes. The clause is appended last, so it can only
// narrow when these jobs run; it never adds an escape from the guard.
const WITHOUT_HOTFIX = (condition) =>
  condition.replace(/ \}\}$/u, " && needs.verified-tree.outputs.hotfix-lane != 'true' }}");

const EXPECTED_CONDITIONS = Object.freeze({
  "semantic-duplication": COND("semantic-duplication"),
  "core-quality": COND("core-quality"),
  "repository-lint": WITHOUT_HOTFIX(COND("repository-lint")),
  "sonar-rules-engine": COND("sonar-rules-engine"),
  "coverage-packages": WITHOUT_HOTFIX(COND_COVERAGE("coverage-packages", WITH_NEW_PACKAGES)),
  "coverage-ui": WITHOUT_HOTFIX(
    COND_COVERAGE("coverage-ui", `${WITH_SELECTED_UI} && ${WITH_NEW_UI}`),
  ),
  "coverage-scripts": WITHOUT_HOTFIX(COND_COVERAGE("coverage-scripts", WITH_SELECTED_SCRIPTS)),
  "coverage-sonar": WITHOUT_HOTFIX(COND_OR_DEV_PUSH("coverage-sonar")),
  "build-scan-sbom-smoke": COND("build-scan-sbom-smoke", EDITOR_CLAUSE),
  "cross-platform-smoke": COND("cross-platform-smoke", DOC_ONLY_CLAUSE),
  "portable-secure-read": COND("portable-secure-read", DOC_ONLY_CLAUSE),
  "firefox-smoke": WITHOUT_HOTFIX(COND("firefox-smoke", EDITOR_CLAUSE)),
  "webkit-smoke": WITHOUT_HOTFIX(COND("webkit-smoke", EDITOR_CLAUSE)),
  ui: COND("ui"),
  "ui-journeys": COND("ui-journeys"),
});

/**
 * Run the resolver for real under one environment and report what it published AND why.
 *
 * The reason matters: a resolver whose event condition was weakened still ends at
 * `tree-verified=false` here, because it walks on and fails against the unusable token. Asserting
 * only the value would pass over exactly the regression this suite exists to catch.
 * @param {Record<string, string>} env
 * @returns {{ verified: string, reason: string }}
 */
function runResolver(env) {
  const outputFile = join(mkdtempSync(join(tmpdir(), "keiko-resolver-")), "out");
  writeFileSync(outputFile, "");
  // Both branches below assign it, so an initialiser here would be dead (no-useless-assignment).
  let stdout;
  try {
    stdout = execFileSync(
      process.execPath,
      [join(repoRoot, "scripts", "resolve-verified-tree-evidence.mjs")],
      { env: { ...process.env, ...env, GITHUB_OUTPUT: outputFile }, encoding: "utf8" },
    );
  } catch (error) {
    stdout = String(error.stdout ?? "");
  }
  return {
    verified: /^tree-verified=(.*)$/mu.exec(readFileSync(outputFile, "utf8"))?.[1] ?? "",
    reason: stdout.trim(),
  };
}

describe("every expensive job is gated on proven-tree evidence", () => {
  it.each(GATED_JOBS)("%s carries EXACTLY the approved condition", (name) => {
    const plan = `!contains(needs.verified-tree.outputs.ci-out, ',${name},')`;
    const expected = EXPECTED_CONDITIONS[name].replace("!cancelled()", `${plan} && !cancelled()`);
    expect(String(jobs[name].if)).toBe(
      expected.replace(" }}", " && needs.verified-tree.outputs.measurements-only != 'true' }}"),
    );
  });

  it("names an expected condition for every gated job, so none is added unchecked", () => {
    expect(Object.keys(EXPECTED_CONDITIONS).sort()).toEqual([...GATED_JOBS].sort());
  });

  it.each(GATED_JOBS)("%s can resolve the guard it is asked about", (name) => {
    expect([].concat(jobs[name].needs ?? [])).toContain("verified-tree");
  });

  it("aggregates the resolver itself, which is never reusable evidence", () => {
    expect([].concat(jobs.ci.needs)).toContain("verified-tree");
  });
});

// Asserted by RUNNING the resolver, not by matching its source: a weakened event condition would
// still contain the same text fragment. Hermetic — the event is refused before any network call.
describe("the resolver refuses every event that may not reuse", () => {
  // An EMPTY event name is refused one step earlier, by the required-variable check, so it is
  // asserted separately below rather than here.
  // A pull-request run produces the evidence and never reuses any (ADR-0178 D6).
  it.each(["pull_request", "workflow_dispatch", "schedule", "pushy", "Push", "MERGE_GROUP"])(
    "refuses event %s on the event itself, before any lookup",
    (event) => {
      const outcome = runResolver({
        KEIKO_EVENT_NAME: event,
        KEIKO_REPOSITORY: "oscharko-dev/Keiko",
        KEIKO_HEAD_SHA: "0".repeat(40),
        KEIKO_TOKEN: "unused-the-event-is-refused-first",
      });
      expect(outcome.verified).toBe("false");
      // The REASON pins that the event gate is what stopped it. Without this, a weakened event
      // condition still reads as `false` here because the run dies on the unusable token instead.
      expect(outcome.reason).toContain(`event ${event} always runs the full matrix`);
    },
  );

  it.each([
    ["an empty event name", { KEIKO_EVENT_NAME: "" }],
    ["a missing repository", { KEIKO_EVENT_NAME: "push", KEIKO_REPOSITORY: "" }],
    ["a missing head sha", { KEIKO_EVENT_NAME: "push", KEIKO_HEAD_SHA: "" }],
    ["a missing token", { KEIKO_EVENT_NAME: "push", KEIKO_TOKEN: "" }],
  ])("refuses, and says so, on %s", (_description, env) => {
    const outcome = runResolver({
      KEIKO_REPOSITORY: "oscharko-dev/Keiko",
      KEIKO_HEAD_SHA: "0".repeat(40),
      KEIKO_TOKEN: "unused",
      ...env,
    });
    expect(outcome.verified).toBe("false");
    expect(outcome.reason).toContain("missing required environment variable");
  });
});

// A candidate run is only evidence if it EXECUTED every job this run skips, which holds only while
// the resolver's inventory covers all of them. A job gated in the workflow but missing from the
// resolver would let an unmeasured gate pass itself off as proven.
function gatedDisplayNames(job) {
  const definition = jobs[job];
  const name = pullRequestJobNames(definition.name)?.admitted ?? String(definition.name);
  if (name.includes("${{ matrix.shard }}")) {
    return definition.strategy.matrix.shard.map((shard) =>
      name.replace("${{ matrix.shard }}", String(shard)),
    );
  }
  if (!name.includes("${{ matrix.platform_target }}")) return [name];
  const context = expressionScope({
    github: { event_name: "pull_request" },
    inputs: {},
    needs: { "verified-tree": { outputs: {} } },
  });
  return expandMatrix(definition.strategy, context).map((target) =>
    name.replace("${{ matrix.platform_target }}", target.platform_target),
  );
}

describe("the resolver inventory covers every gated job", () => {
  const names = REUSED_JOB_NAMES;
  const prefixes = REUSED_JOB_PREFIXES;

  it("reads a non-empty inventory, so a parsing regression cannot pass this vacuously", () => {
    expect(names.length).toBeGreaterThan(0);
    expect(prefixes.length).toBeGreaterThan(0);
  });

  it.each(GATED_JOBS)("%s is covered by the resolver inventory", (job) => {
    for (const displayName of gatedDisplayNames(job)) {
      const covered =
        names.includes(displayName) || prefixes.some((prefix) => displayName.startsWith(prefix));
      expect(covered, `${displayName} is gated but the resolver requires no evidence for it`).toBe(
        true,
      );
    }
  });

  it("carries no inventory entry that matches no gated job", () => {
    const displayNames = GATED_JOBS.flatMap(gatedDisplayNames);
    for (const entry of [...names, ...prefixes]) {
      expect(
        displayNames.some((name) => name === entry || name.startsWith(entry)),
        `resolver inventory entry "${entry}" matches no gated job`,
      ).toBe(true);
    }
  });
});

// Firefox and, since the quality-gate hardening plan's P5, WebKit each run the complete @smoke
// selection in their own two-shard job, joined in required ci. Both are held to the same pins.
const BROWSER_SMOKE_JOBS = [
  {
    browser: "Firefox",
    job: "firefox-smoke",
    env: "FIREFOX_RESULT",
    script: "test:e2e:smoke:firefox",
    project: "firefox",
    referenceTests: "",
    step: "Release smoke E2E (Firefox)",
    upload: "Upload Firefox smoke traces on failure",
    artifact: "playwright-firefox-smoke-traces-${{ matrix.shard }}",
  },
  {
    browser: "WebKit",
    job: "webkit-smoke",
    env: "WEBKIT_RESULT",
    script: "test:e2e:smoke:webkit",
    project: "webkit",
    // The design reference's WebKit cases run here, before Playwright so `--shard` still reaches it.
    referenceTests: "node design-system/run-tests.js webkit && ",
    step: "Release smoke E2E (WebKit Safari proxy)",
    upload: "Upload WebKit smoke traces on failure",
    artifact: "playwright-webkit-smoke-traces-${{ matrix.shard }}",
  },
];

describe.each(BROWSER_SMOKE_JOBS)("complete $browser smoke shards", (browser) => {
  it("distributes the full selection without increasing workers or the smoke deadline", () => {
    const job = jobs[browser.job];
    expect(job.strategy).toEqual({
      "fail-fast": false,
      matrix: {
        shard: [1, 2],
        exclude: `\${{ fromJSON(needs.verified-tree.outputs.proven-legs || '{}')['${browser.job}'] || fromJSON('[]') }}`,
      },
    });
    expect(job.permissions).toEqual({ contents: "read" });
    const smoke = job.steps.find((step) => step.name === browser.step);
    // #4810: the smoke runs whenever the fail-open classifier cannot prove that no changed path
    // reaches a browser engine; the job itself always runs, so ADR-0178 reuse keeps its evidence.
    expect(smoke).toEqual({
      name: browser.step,
      if: "${{ needs.change-scope.outputs.browser-engines-relevant != 'false' }}",
      "timeout-minutes": 20,
      run: `npm run ${browser.script} -- --shard=\${{ matrix.shard }}/2`,
    });
    const manifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(manifest.scripts[browser.script]).toBe(
      "npm run build:packages && npm run build:ui && " +
        browser.referenceTests +
        `playwright test --config tests/e2e/config/playwright.config.ts --project=${browser.project} --grep @smoke`,
    );
    expect(readFileSync(join(repoRoot, "tests/e2e/config/playwright.config.ts"), "utf8")).toMatch(
      /workers: 1,/u,
    );
    const upload = job.steps.find((step) => step.name === browser.upload);
    expect(upload.if).toBe("${{ failure() }}");
    expect(upload.with.name).toBe(browser.artifact);
    expect(jobs.ui.steps.some((step) => step.name === smoke.name)).toBe(false);
  });

  it("runs ui independently while required ci joins both browser results", () => {
    expect(jobs.ui.needs).toEqual(["verified-tree"]);
    expect(pullRequestJobNames(jobs.ui.name)?.admitted).toBe("ui");
    expect(jobs.ci.needs).toEqual(expect.arrayContaining(["ui", browser.job]));
    expect(jobs.ci.steps[0].env[browser.env]).toBe(`\${{ needs.${browser.job}.result }}`);
    expect(jobs.ui.steps[0]).toMatchObject({
      name: "Require verified-tree resolution",
      env: { VERIFIED_TREE_RESULT: "${{ needs.verified-tree.result }}" },
    });
    expect(jobs.ui.steps[0].if).toBeUndefined();
    expect(jobs.ui.steps[0]["continue-on-error"]).toBeUndefined();
  });

  it("guards the ui journeys like ui and lets neither job swallow a failed step", () => {
    expect(jobs["ui-journeys"].steps[0]).toEqual(jobs.ui.steps[0]);
    for (const id of ["ui", "ui-journeys"]) {
      expect(jobs[id]["continue-on-error"]).toBeUndefined();
      expect(jobs[id].steps.filter((step) => step["continue-on-error"] !== undefined)).toEqual([]);
    }
  });

  it.each(["success", "failure", "cancelled", "skipped", "", "unknown"])(
    "executes the required ci verdict for result %j",
    (result) => {
      expect(runAggregator({ [browser.env]: result })).toBe(result === "success" ? 0 : 1);
      expect(runAggregator({ ...REUSING, [browser.env]: result })).toBe(
        result === "success" || result === "skipped" ? 0 : 1,
      );
      expect(runAggregator({ EDITOR_FAST_PR: "true", [browser.env]: result })).toBe(
        result === "success" || result === "skipped" ? 0 : 1,
      );
      const guard = jobs.ui.steps[0].run;
      const verified = spawnSync("/bin/sh", ["-eu", "-c", guard], {
        env: { VERIFIED_TREE_RESULT: result },
        encoding: "utf8",
      });
      expect(verified.status).toBe(result === "success" ? 0 : 1);
    },
  );
});

describe("complete test coverage on the sole Node 26 baseline", () => {
  it("uses the four required coverage jobs for both ordinary and editor fast-path PRs", () => {
    expect(jobs["node-26-compatibility"]).toBeUndefined();
    expect(jobs["runtime-qualification"]).toBeUndefined();
    const job = jobs["coverage-packages"];
    expect(job.strategy).toEqual({
      "fail-fast": false,
      matrix: {
        shard: [1, 2, 3, 4, 5, 6],
        exclude: "${{ fromJSON(needs.verified-tree.outputs.proven-package-shards || '[]') }}",
      },
    });
    expect(job["timeout-minutes"]).toBe(45);
    expect(job["continue-on-error"]).toBeUndefined();
    const coverage = job.steps.find((step) => step.name === "Measure package coverage shard");
    const plain = job.steps.find(
      (step) => step.name === "Run complete test shard for editor fast-path PRs",
    );
    expect(coverage.run).toBe(
      "npm run test:coverage:packages:shard -- --shard=${{ matrix.shard }}/6 --reporter=github-actions --reporter=./scripts/lib/ci-test-failure-reporter.mjs",
    );
    expect(coverage.if).toBe(
      "${{ steps.mac-proof.outputs.restored != 'true' && (github.event_name != 'pull_request' || github.base_ref != 'feat/keiko-editor') }}",
    );
    expect(plain.run).toBe("npm test -- --shard=${{ matrix.shard }}/6");
    expect(plain.if).toBe(
      "${{ steps.mac-proof.outputs.restored != 'true' && github.event_name == 'pull_request' && github.base_ref == 'feat/keiko-editor' }}",
    );
    for (const step of [coverage, plain]) expect(step["continue-on-error"]).toBeUndefined();
    expect(
      job.steps.find((step) => step.uses === "./.github/actions/setup-sandbox-isolation"),
    ).toBeDefined();
    expect(job.steps.find((step) => step.run === "npm run provision:usearch")).toBeDefined();
    expect(jobs["coverage-sonar"].needs).toContain("coverage-packages");
    expect(jobs.ci.needs).toContain("coverage-sonar");
    expect(gatedDisplayNames("coverage-packages")).toEqual([
      "Coverage shard (packages 1/6)",
      "Coverage shard (packages 2/6)",
      "Coverage shard (packages 3/6)",
      "Coverage shard (packages 4/6)",
      "Coverage shard (packages 5/6)",
      "Coverage shard (packages 6/6)",
    ]);
  });

  it.each([
    ["[]", 0, 6, true],
    ['["unit"]', 6, 6, true],
    ["[]", 1, 6, false],
    ["[]", 0, 5, false],
    ['["unit"]', 5, 6, false],
    ['["unit"]', 6, 7, false],
  ])(
    "checks %s with %i supplement blobs (%i from PR, accepted %s)",
    (plan, count, proven, valid) => {
      const work = mkdtempSync(join(tmpdir(), "keiko-merge-coverage-"));
      const target = join(work, ".vitest-reports");
      const scoped = join(work, ".vitest-reports-pr");
      try {
        if (count > 0) writeBlobs(target, count, "supplement");
        writeBlobs(scoped, proven, "scoped");
        const steps = jobs["coverage-sonar"].steps;
        const check = steps.find(
          (step) => step.name === "Verify every package coverage shard delivered its evidence",
        );
        const merge = steps.find(
          (step) => step.name === "Add proven scoped package blobs to the complement",
        );
        expect(check).toBeDefined();
        expect(merge).toBeDefined();
        const outcome = spawnSync("bash", ["-eu", "-c", [check.run, merge.run].join("\n")], {
          cwd: work,
          env: { PATH: process.env.PATH, TEST_PACKAGE_COMPLEMENT: plan },
        });
        expect(outcome.status).toBe(valid ? 0 : 1);
        if (valid) {
          expect(readdirSync(target)).toHaveLength(count + proven);
          for (let index = 1; index <= proven; index++) {
            expect(readFileSync(join(target, `pr-blob-${index}-6.json`), "utf8")).toBe("scoped");
            if (count > 0)
              expect(readFileSync(join(target, `blob-${index}-6.json`), "utf8")).toBe("supplement");
          }
        }
      } finally {
        rmSync(work, { force: true, recursive: true });
      }
    },
  );

  it("covers exactly the same package and integration files with a scoped PR and its complement", () => {
    const code = `
      import { readdirSync } from "node:fs";
      import { createVitest } from "vitest/node";
      const chosen = ["keiko-cli", "keiko-editor", "keiko-server", "keiko-ui"];
      const complement = readdirSync("packages").filter((name) => !chosen.includes(name));
      const inventories = [];
      for (const [packages, remainder] of [["", ""], [JSON.stringify(chosen), ""], ["", JSON.stringify(complement)]]) {
        process.env.KEIKO_CI_TEST_PACKAGES = packages;
        process.env.KEIKO_CI_COMPLEMENT_PACKAGES = remainder;
        const ctx = await createVitest("test", { watch: false, run: true, config: "vitest.coverage.packages.config.ts" });
        try {
          inventories.push((await ctx.globTestSpecifications()).map(({ moduleId }) => moduleId));
        } finally { await ctx.close(); }
      }
      process.stdout.write(JSON.stringify(inventories));
    `;
    const [full, selected, remainder] = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        timeout: 10_000,
      }),
    );
    expect(selected.length).toBeGreaterThan(0);
    expect(remainder.length).toBeGreaterThan(0);
    const combined = [...selected, ...remainder];
    expect(new Set(combined).size).toBe(combined.length);
    expect(combined.toSorted()).toEqual(full.toSorted());
  });

  it("partitions the actual root inventory across package and script coverage exactly once", () => {
    const code = `
      import { createVitest, parseCLI } from "vitest/node";
      const inventories = [];
      for (const [config, shardCount] of [
        ["vitest.config.ts", ${jobs["coverage-packages"].strategy.matrix.shard.length}],
        ["vitest.coverage.packages.config.ts", ${jobs["coverage-packages"].strategy.matrix.shard.length}],
        ["vitest.coverage.scripts.config.ts", ${jobs["coverage-scripts"].strategy.matrix.shard.length}],
      ]) {
        const ctx = await createVitest("test", { watch: false, run: true, config });
        try {
          const specs = await ctx.globTestSpecifications();
          const Sequencer = ctx.config.sequence.sequencer;
          const shards = [];
          const matrix = Array.from({ length: shardCount }, (_, index) => index + 1);
          for (const index of matrix) {
            const cli = parseCLI("vitest run --shard=" + index + "/" + matrix.length);
            if (cli.options.shard !== index + "/" + matrix.length) throw new Error("Shard forwarding failed");
            ctx.config.shard = { index, count: matrix.length };
            shards.push((await new Sequencer(ctx).shard(Array.from(specs))).map(s => s.moduleId));
          }
          inventories.push({ full: specs.map(s => s.moduleId), shards });
        } finally { await ctx.close(); }
      }
      process.stdout.write(JSON.stringify(inventories));
    `;
    const inventories = JSON.parse(
      execFileSync(process.execPath, ["--input-type=module", "-e", code], {
        cwd: repoRoot,
        encoding: "utf8",
        // Both configs report each path twice (full inventory plus its assigned shard), so the output
        // grows with the checkout path: a deep worktree path exceeds the 1 MiB default.
        maxBuffer: 64 * 1024 * 1024,
        timeout: 10_000,
        killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
    expect(inventories).toHaveLength(3);
    const [root, packages, scripts] = inventories;
    const combined = [...packages.full, ...scripts.full];
    expect(new Set(combined).size).toBe(combined.length);
    expect(root.full.toSorted()).toEqual(combined.toSorted());
    for (const proof of inventories) {
      const selected = proof.shards.flat();
      expect(proof.full.length).toBeGreaterThan(0);
      expect(proof.shards.every((shard) => shard.length > 0)).toBe(true);
      expect(new Set(selected).size).toBe(selected.length);
      expect(selected.toSorted()).toEqual(proof.full.toSorted());
    }
  });
});

describe("the aggregator still fails closed", () => {
  it("never reuses a tree while the repository lint failed or did not report", () => {
    for (const result of ["failure", "cancelled", ""]) {
      expect(runAggregator({ REPOSITORY_LINT_RESULT: result })).toBe(1);
      expect(runAggregator({ ...REUSING, REPOSITORY_LINT_RESULT: result })).toBe(1);
    }
    expect(runAggregator({ REPOSITORY_LINT_RESULT: "skipped" })).toBe(1);
  });

  it.each(["failure", "cancelled", "skipped", "", "unknown"])(
    "rejects unsuccessful required coverage/test result %s for a code change",
    (result) => {
      expect(runAggregator({ COVERAGE_SONAR_RESULT: result })).toBe(1);
      if (result !== "skipped") {
        expect(runAggregator({ ...REUSING, COVERAGE_SONAR_RESULT: result })).toBe(1);
      }
    },
  );
  it.each(["failure", "cancelled", "", "unknown"])(
    "rejects portable secure-read result %s with and without tree reuse",
    (result) => {
      expect(runAggregator({ PORTABLE_SECURE_READ_RESULT: result })).toBe(1);
      expect(runAggregator({ ...REUSING, PORTABLE_SECURE_READ_RESULT: result })).toBe(1);
    },
  );

  it("refuses to skip portable secure-read proof for a code change", () => {
    expect(runAggregator({ PORTABLE_SECURE_READ_RESULT: "skipped" })).toBe(1);
  });

  it("lets the nightly caller opt in to Intel through a default-off boolean", () => {
    expect(workflow.on.workflow_call?.inputs?.["run-intel-secure-read"]).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(nightly.jobs["full-control"]).toMatchObject({
      uses: "./.github/workflows/ci.yml",
      with: { "run-intel-secure-read": true },
    });
    expect(Object.keys(nightly.on)).toEqual(["schedule", "workflow_dispatch"]);
  });

  it.each([
    ["pull_request", {}, portableTargets],
    ["merge_group", {}, portableTargets],
    ["push", {}, portableTargets],
    ["workflow_dispatch", {}, portableTargets],
    ["schedule", {}, portableTargets],
    ["pull_request", { "run-intel-secure-read": true }, portableTargets],
    ["merge_group", { "run-intel-secure-read": true }, portableTargets],
    ["push", { "run-intel-secure-read": true }, portableTargets],
    ["schedule", nightly.jobs["full-control"].with, [...portableTargets, intelTarget]],
    ["workflow_dispatch", nightly.jobs["full-control"].with, [...portableTargets, intelTarget]],
  ])("selects portable secure-read legs for %s with inputs %j", (event, inputs, targets) => {
    const context = expressionScope({
      github: { event_name: event },
      inputs: inputs ?? {},
      needs: { "verified-tree": { outputs: {} } },
    });
    expect(expandMatrix(jobs["portable-secure-read"].strategy, context)).toEqual(targets);
  });

  it("uses only the fresh portable rows from a correction and still refuses a red measurement", () => {
    const remaining = portableTargets.filter((row) => row.platform_target === "macos-arm64");
    const context = expressionScope({
      github: { event_name: "pull_request" },
      inputs: {},
      needs: { "verified-tree": { outputs: { "secure-rows": JSON.stringify(remaining) } } },
    });
    expect(expandMatrix(jobs["portable-secure-read"].strategy, context)).toEqual(remaining);
    expect(
      runAggregator({ CI_EVENT_NAME: "pull_request", PORTABLE_SECURE_READ_RESULT: "failure" }),
    ).toBe(1);
  });
  it.each(["schedule", "workflow_dispatch"])(
    "refuses an unsuccessful portable matrix in nightly %s",
    (event) => {
      for (const result of ["failure", "cancelled", "skipped", ""]) {
        expect(runAggregator({ CI_EVENT_NAME: event, PORTABLE_SECURE_READ_RESULT: result })).toBe(
          1,
        );
      }
    },
  );

  it("keeps every selected native portable secure-read leg required", () => {
    const job = jobs["portable-secure-read"];
    const qualify = job.steps.filter(
      (step) =>
        step.run === "node scripts/qualify-portable-secure-read.mjs ${{ matrix.platform_target }}",
    );
    expect(qualify).toHaveLength(1);
    // A leg the pull-request run proved is left out on `dev` (ADR-0178 D9). Where our Mac answers the
    // macOS arm64 leg it is left out too: there a step demands the signed proof and is red without it.
    expect(qualify[0].if).toBe("env.PROVEN != 'true' && env.OURS != 'true'");
    expect(job.env.PROVEN).toBe(
      "${{ contains(needs.verified-tree.outputs.proven-gates, format(',portable-secure-read/{0},', matrix.platform_target)) }}",
    );
    expect(job.env.OURS).toBe(
      "${{ matrix.platform_target == 'macos-arm64' && (needs.mac-proof.outputs.ours == 'true' || (!startsWith(github.run_id, '0') && (github.event_name == 'pull_request' && github.base_ref == 'dev' || github.event_name == 'push' && github.ref == 'refs/heads/dev'))) }}",
    );
    const demand = job.steps.find((step) => step.name === "Require the signed proof of our Mac");
    expect(demand.if).toBe("env.OURS == 'true' && needs.mac-proof.outputs.ours == 'true'");
    expect(demand["continue-on-error"]).toBeUndefined();
    expect(demand.run).toContain("--require mac-arm64-secure-read");
    expect(jobs.ci.needs).toContain("portable-secure-read");
    expect(jobs.ci.steps[0].env.PORTABLE_SECURE_READ_RESULT).toBe(
      "${{ needs.portable-secure-read.result }}",
    );
  });
  it("accepts a complete reuse claim whose gates were skipped by the guard", () => {
    expect(runAggregator(REUSING)).toBe(0);
  });

  // ADR-0178 D9: a gate the resolver does not name must have run and passed here.
  it.each(GATED_JOBS.filter((job) => jobs.ci.needs.includes(job)))(
    "refuses a skipped %s that no proof names",
    (job) => {
      const variable = Object.entries(jobs.ci.steps[0].env).find(
        ([, value]) => value === `\${{ needs.${job}.result }}`,
      )[0];
      const unproven = {
        ...REUSING,
        PROVEN_GATES: `,${GATED_JOBS.filter((name) => name !== job).join(",")},`,
      };
      expect(runAggregator({ ...unproven, [variable]: "skipped" })).toBe(1);
      expect(runAggregator({ ...unproven, [variable]: "failure" })).toBe(1);
      expect(runAggregator({ ...unproven, [variable]: "success" })).toBe(0);
    },
  );

  it.each(["CHANGE_SCOPE_RESULT", "PROTECTED_BRANCH_RESULT", "SECRET_SCAN_RESULT"])(
    "never accepts a skipped %s, which every run measures itself",
    (variable) => {
      expect(runAggregator({ ...REUSING, [variable]: "skipped" })).toBe(1);
    },
  );

  // A push to `dev` reuses the other gates but runs the coverage chain and the Sonar analysis
  // (ADR-0178 D1, 2026-09-25): a passed analysis is an always-on gate that ran, a failed one is
  // exactly the red `dev` verdict the branch analysis exists to produce.
  it("accepts a reuse claim on which the dev Sonar analysis ran and passed", () => {
    expect(runAggregator({ ...REUSING, COVERAGE_SONAR_RESULT: "success" })).toBe(0);
  });

  it.each([
    ["the dev Sonar analysis ran and failed", { ...REUSING, COVERAGE_SONAR_RESULT: "failure" }],
    ["provenance ran and failed", { ...REUSING, SBOM_PROVENANCE_RESULT: "failure" }],
    ["provenance was cancelled", { ...REUSING, SBOM_PROVENANCE_RESULT: "cancelled" }],
    ["provenance result is missing", { ...REUSING, SBOM_PROVENANCE_RESULT: "" }],
    ["the evidence run id is missing", { ...REUSING, TREE_EVIDENCE_RUN_ID: "" }],
    ["the evidence tree sha is missing", { ...REUSING, TREE_EVIDENCE_TREE_SHA: "" }],
    ["the evidence head sha is missing", { ...REUSING, TREE_EVIDENCE_HEAD_SHA: "" }],
    ["the resolver did not succeed", { ...REUSING, VERIFIED_TREE_RESULT: "failure" }],
    ["the resolver was skipped", { ...REUSING, VERIFIED_TREE_RESULT: "skipped" }],
    ["a gate ran and failed anyway", { ...REUSING, SECRET_SCAN_RESULT: "failure" }],
    ["a gated job failed rather than skipping", { ...REUSING, UI_RESULT: "failure" }],
    ["a gated job was cancelled", { ...REUSING, UI_RESULT: "cancelled" }],
    ["a gated job reports an empty result", { ...REUSING, UI_RESULT: "" }],
    ["a gated job reports an unknown state", { ...REUSING, UI_RESULT: "unknown" }],
  ])("rejects a run where %s", (_description, overrides) => {
    expect(runAggregator(overrides)).toBe(1);
  });

  it.each([
    ["all gates green", {}, 0],
    ["push provenance passed", { CI_EVENT_NAME: "push", SBOM_PROVENANCE_RESULT: "success" }, 0],
    ["push provenance failed", { CI_EVENT_NAME: "push", SBOM_PROVENANCE_RESULT: "failure" }, 1],
    ["push provenance skipped", { CI_EVENT_NAME: "push", SBOM_PROVENANCE_RESULT: "skipped" }, 1],
    ["push provenance missing", { CI_EVENT_NAME: "push", SBOM_PROVENANCE_RESULT: "" }, 1],
    ["pull request provenance skipped", { CI_EVENT_NAME: "pull_request" }, 0],
    ["ui failed", { UI_RESULT: "failure" }, 1],
    ["ui journeys failed", { UI_JOURNEYS_RESULT: "failure" }, 1],
    ["ui journeys skipped without reuse", { UI_JOURNEYS_RESULT: "skipped" }, 1],
    ["ui skipped without reuse", { UI_RESULT: "skipped" }, 1],
    [
      "cross-platform skipped without a documentation-only change",
      { CROSS_PLATFORM_RESULT: "skipped" },
      1,
    ],
    [
      "cross-platform skipped for a documentation-only change",
      {
        CROSS_PLATFORM_RESULT: "skipped",
        DOCUMENTATION_ONLY: "true",
      },
      0,
    ],
    [
      "build-scan skipped outside an editor fast-path PR",
      { BUILD_SCAN_SBOM_SMOKE_RESULT: "skipped" },
      1,
    ],
  ])("keeps the non-reuse verdict for %s", (_description, overrides, expected) => {
    expect(runAggregator(overrides)).toBe(expected);
  });
});

// The commit-association endpoint returns every pull request ASSOCIATED with a commit, including
// ones that merely contain it and ones that were never merged. Reuse hangs off picking exactly the
// pull request this commit IS the squash of, so each rejection is proven directly here rather than
// through a network round trip.
describe("acceptMergedPullCandidate", () => {
  const SHA = "e93e1c5d76c06f911bd99c91e461f7312e861786";
  const valid = Object.freeze({
    number: 3561,
    merged_at: "2026-09-20T07:16:40Z",
    merge_commit_sha: SHA,
    head: { sha: "ff5c58ea61685b4de7b9546c8ae7fe48fa75c77d" },
    base: { ref: "dev" },
  });

  it("accepts the pull request this commit is the squash of", () => {
    expect(acceptMergedPullCandidate(valid, SHA)).toEqual({
      number: 3561,
      headSha: "ff5c58ea61685b4de7b9546c8ae7fe48fa75c77d",
      base: "dev",
    });
  });

  it.each([
    ["merged_at is absent", { ...valid, merged_at: undefined }],
    ["merged_at is null", { ...valid, merged_at: null }],
    ["merged_at is empty", { ...valid, merged_at: "" }],
    ["merged_at is not a string", { ...valid, merged_at: 1758351400 }],
    ["merged_at is an object", { ...valid, merged_at: {} }],
  ])("refuses an unmerged candidate where %s", (_description, candidate) => {
    expect(acceptMergedPullCandidate(candidate, SHA)).toBeNull();
  });

  it.each([
    ["it merely contains the commit", { ...valid, merge_commit_sha: "f".repeat(40) }],
    ["merge_commit_sha is absent", { ...valid, merge_commit_sha: undefined }],
    ["merge_commit_sha is null", { ...valid, merge_commit_sha: null }],
  ])("refuses a candidate whose merge commit is not this commit (%s)", (_d, candidate) => {
    expect(acceptMergedPullCandidate(candidate, SHA)).toBeNull();
  });

  it.each([
    ["the number is missing", { ...valid, number: undefined }],
    ["the number is a string", { ...valid, number: "3561" }],
    ["the head sha is missing", { ...valid, head: {} }],
    ["the head is missing", { ...valid, head: undefined }],
    ["the head sha is empty", { ...valid, head: { sha: "" } }],
    ["the base is missing", { ...valid, base: undefined }],
    ["the base name is empty", { ...valid, base: { ref: "" } }],
  ])("refuses a candidate with no usable identity (%s)", (_d, candidate) => {
    expect(acceptMergedPullCandidate(candidate, SHA)).toBeNull();
  });

  it.each([[null], [undefined], ["not an object"], [42], [[]]])(
    "refuses a malformed payload (%s)",
    (candidate) => {
      expect(acceptMergedPullCandidate(candidate, SHA)).toBeNull();
    },
  );
});

// ADR-0178 D1 (#4796): a proven `dev` tree merges the proving run's coverage. The analysis job must
// download from exactly that run only when reuse was established, download its own run's blobs in
// every other case, and accept skipped suites only under the same claim.
describe("Coverage and SonarCloud reuses the proving run's coverage only when it was established", () => {
  const REUSED =
    "github.event_name == 'push' && github.ref == 'refs/heads/dev' && needs.verified-tree.outputs.tree-verified == 'true' && needs.verified-tree.outputs.coverage-reusable == 'true'";
  const steps = jobs["coverage-sonar"].steps;
  const downloads = steps.filter(
    (step) =>
      String(step.uses ?? "").startsWith("actions/download-artifact@") &&
      step.with?.path !== "${{ runner.temp }}/ci-test-failures" &&
      step.with?.path !== ".vitest-reports-pr",
  );

  it("publishes coverage-reusable from the verified-tree job, resolved only on a proven dev push", () => {
    expect(jobs["verified-tree"].outputs["coverage-reusable"]).toBe(
      "${{ steps.coverage.outputs.coverage-reusable }}",
    );
    const step = jobs["verified-tree"].steps.find((candidate) => candidate.id === "coverage");
    expect(step.run).toBe("node scripts/resolve-reusable-coverage.mjs");
    // An unreadable answer means "run the suites"; it must never turn a proven merge red.
    expect(step["continue-on-error"]).toBe(true);
    expect(step.if).toBe(
      "${{ github.event_name == 'push' && github.ref == 'refs/heads/dev' && steps.resolve.outputs.tree-verified == 'true' }}",
    );
  });

  it("restores failure inventories only through the two recorded routes under the required aggregate", () => {
    const reports = steps.filter(
      (step) => step.with?.path === "${{ runner.temp }}/ci-test-failures" && step.with?.["run-id"],
    );
    expect(reports.map((step) => step.with.pattern)).toEqual([
      "${{ needs.verified-tree.outputs.failure-reports }}",
      "ci-test-failures-ui",
    ]);
    for (const step of reports) {
      expect(step.with["run-id"]).toBe("${{ needs.verified-tree.outputs.evidence-run-id }}");
      expect(step["continue-on-error"]).toBeUndefined();
      expect(step.with["github-token"]).toBe("${{ github.token }}");
    }
  });

  it("pairs every download with a twin from the proving run under the exact reuse claim", () => {
    const fromRun = downloads.filter((step) => step.with?.["run-id"] !== undefined);
    const local = downloads.filter((step) => step.with?.["run-id"] === undefined);
    expect(fromRun).toHaveLength(3);
    expect(local).toHaveLength(3);
    for (const step of fromRun) {
      // ADR-0178 D9: single shards come from the proving run too, named by an exact pattern.
      const single = {
        ".vitest-reports": "coverage-package-blobs != ''",
        ".vitest-reports-scripts": "coverage-script-blobs != ''",
        "packages/keiko-ui/coverage": "coverage-pr-ui == 'true'",
      }[step.with.path];
      expect(step.if).toBe("${{ (" + REUSED + ") || needs.verified-tree.outputs." + single + " }}");
      expect(step.with["run-id"]).toBe("${{ needs.verified-tree.outputs.evidence-run-id }}");
      expect(step.with.repository).toBe("${{ github.repository }}");
    }
    for (const [step, scope] of [
      [local[0], " && " + WITH_NEW_PACKAGES],
      [local[1], " && " + WITH_SELECTED_UI + " && " + WITH_NEW_UI],
      [local[2], " && " + WITH_SELECTED_SCRIPTS],
    ]) {
      expect(step.if).toBe("${{ " + EDITOR_CLAUSE + " && !(" + REUSED + ")" + scope + " }}");
    }
    expect(jobs["coverage-sonar"].permissions).toEqual({
      actions: "read",
      contents: "read",
      "pull-requests": "read",
    });
  });

  it("records fresh green controls only after measuring the whole suite in this run", () => {
    const receipt = steps.find((step) => step.name === "Record a complete green full-test control");
    expect(receipt.if).toContain("needs.verified-tree.outputs.coverage-pr-packages != 'true'");
    expect(receipt.if).toContain("needs.verified-tree.outputs.coverage-partial != 'true'");
    for (const suite of ["packages", "ui", "scripts"]) {
      expect(receipt.if).toContain(`needs.coverage-${suite}.result == 'success'`);
    }
  });

  it("accepts skips only for an explicitly omitted suite or proven reuse", () => {
    const gate = steps.find(
      (step) => step.name === "Require every coverage suite to have executed",
    );
    expect(gate.env.COVERAGE_REUSED).toBe("${{ " + REUSED + " }}");
    const run = (env) =>
      spawnSync("bash", ["-c", gate.run], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, ...env },
      }).status;
    const reused = {
      COVERAGE_REUSED: "true",
      EVIDENCE_RUN_ID: "44954604344",
      PACKAGES_RESULT: "skipped",
      SCRIPTS_RESULT: "skipped",
      UI_RESULT: "skipped",
      VERIFIED_TREE_RESULT: "success",
    };
    expect(run(reused)).toBe(0);
    for (const broken of [
      { PACKAGES_RESULT: "success" },
      { UI_RESULT: "failure" },
      { SCRIPTS_RESULT: "cancelled" },
      { VERIFIED_TREE_RESULT: "failure" },
      { EVIDENCE_RUN_ID: "" },
      { EVIDENCE_RUN_ID: "12; echo" },
      { COVERAGE_REUSED: "false" },
    ]) {
      expect(run({ ...reused, ...broken }), JSON.stringify(broken)).toBe(1);
    }
    const executed = {
      ...reused,
      COVERAGE_REUSED: "false",
      PACKAGES_RESULT: "success",
      SCRIPTS_RESULT: "success",
      UI_RESULT: "success",
    };
    expect(run(executed)).toBe(0);
    expect(
      run({
        ...executed,
        TEST_PACKAGE_COMPLEMENT: '["keiko-cli"]',
        TEST_PR_UI: "true",
        UI_RESULT: "skipped",
      }),
    ).toBe(0);
    expect(run({ ...executed, TEST_PACKAGE_COMPLEMENT: "[]", PACKAGES_RESULT: "skipped" })).toBe(0);

    const scoped = {
      ...executed,
      TEST_PACKAGES: '["keiko-editor"]',
      TEST_UI: "false",
      SCRIPTS_RESULT: "skipped",
      UI_RESULT: "skipped",
    };
    expect(run(scoped)).toBe(0);
    expect(run({ ...scoped, PACKAGES_RESULT: "skipped" })).toBe(1);
    expect(run({ ...scoped, TEST_UI: "true" })).toBe(1);
    expect(run({ ...scoped, UI_RESULT: "failure" })).toBe(1);
    for (const result of ["skipped", "failure", "cancelled"]) {
      expect(run({ ...executed, SCRIPTS_RESULT: result }), result).toBe(1);
    }
  });
});

const MEASUREMENT_ONLY_RUN = {
  ...REUSING,
  TREE_VERIFIED: "false",
  PROVEN_GATES: "",
  MEASUREMENTS_ONLY: "true",
  MEASUREMENTS_RESULT: "success",
};

describe("measurement record admission", () => {
  it("requires the readers, scope, branch, resolver and scan on both events", () => {
    const results = MEASUREMENT_ONLY_RUN;
    for (const CI_EVENT_NAME of ["push", "pull_request"]) {
      const lane = { ...results, CI_EVENT_NAME };
      expect(runAggregator(lane)).toBe(0);
      for (const key of [
        "MEASUREMENTS_RESULT",
        "CHANGE_SCOPE_RESULT",
        "VERIFIED_TREE_RESULT",
        "SECRET_SCAN_RESULT",
        "PROTECTED_BRANCH_RESULT",
        "UI_RESULT",
      ])
        expect(runAggregator({ ...lane, [key]: "failure" })).not.toBe(0);
      expect(runAggregator({ ...lane, MEASUREMENTS_ONLY: "false" })).not.toBe(0);
    }
  });
  it("never lets two reasons to skip turn one run green", () => {
    const planStep = jobs["change-scope"].steps.find((step) => step.id === "plan");
    expect(planStep.if).toContain("steps.select.outputs.measurements-only != 'true'");
    const lane = { ...MEASUREMENT_ONLY_RUN, CI_EVENT_NAME: "pull_request" };
    expect(
      runAggregator({ ...lane, PLAN_CHECKS_RESULT: "skipped", SCRIPTS_RESULT: "skipped" }),
    ).toBe(0);
    expect(runAggregator({ ...lane, CI_PLAN: "Documents only" })).not.toBe(0);
    for (const key of ["PLAN_CHECKS_RESULT", "SCRIPTS_RESULT"])
      for (const state of ["success", "failure", "cancelled"])
        expect(runAggregator({ ...lane, [key]: state }), `${key} ${state}`).not.toBe(0);
  });
  it("routes the product jobs through the selector and verifies records on both events", () => {
    for (const [id, job] of Object.entries(jobs)) {
      if (
        [
          "protected-branch-gate",
          "change-scope",
          "verified-tree",
          "secret-scan",
          "ci",
          "measurement-records",
          // Gated on a base plan, which is never selected for measurement records.
          "plan-checks",
          "hotfix-lane",
          "sbom-provenance",
        ].includes(id)
      )
        continue;
      expect(job.if, id).toContain("needs.verified-tree.outputs.measurements-only != 'true'");
    }
    const lane = jobs["measurement-records"];
    expect(lane.if).toContain("needs.change-scope.outputs.measurements-only == 'true'");
    expect(
      lane.steps.filter((step) => step.run?.startsWith("npm run check:")).map((step) => step.if),
    ).toEqual(Array(3).fill("github.event_name == 'push'"));
    expect(
      lane.steps.find((step) => step.run === "node scripts/check-release-pr-evidence.mjs").if,
    ).toBe("github.event_name == 'pull_request'");
    expect(
      lane.steps.find((step) => step.name === "Check committed measurement readers").run,
    ).toMatch(/^node node_modules\/vitest\/vitest[.]mjs run /u);
    const commands = lane.steps.map((step) => step.run).join("\n");
    for (const check of [
      "check:tool-catalog-performance",
      "check:perf-evidence:coding-runtime",
      "check-release-pr-evidence.mjs",
      ...[
        "scripts/__tests__/coding-issue-journey-functional-evidence.test.mjs",
        "scripts/__tests__/coding-runtime-performance-reference.test.mjs",
        "scripts/__tests__/instrument-msa.test.mjs",
        "scripts/__tests__/tool-catalog-conformance.test.mjs",
        "scripts/__tests__/tool-catalog-portable-evidence.test.mjs",
      ],
    ])
      expect(commands).toContain(check);
  });
});
