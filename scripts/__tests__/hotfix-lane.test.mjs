// quick-check: guard
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { admitHotfixLane, runHotfixLane } from "../check-hotfix-lane.mjs";
import {
  FULL_CROSS_PLATFORM_EXCLUDE,
  HOTFIX_CROSS_PLATFORM_EXCLUDE,
  HOTFIX_LANE_JOB_NAME,
  HOTFIX_SKIPPED_JOB_NAMES,
  classifyHotfixChange,
  hotfixLaneInputs,
  hotfixRefusal,
  isDerivedOnlyEvidenceChange,
  isVersionOnlyManifestChange,
  requestsHotfixLane,
} from "../lib/hotfix-lane.mjs";
import {
  REUSABLE_GATES,
  REUSED_JOB_NAMES,
  candidateProvedEveryReusedJob,
  runProvedHotfixLane,
} from "../resolve-verified-tree-evidence.mjs";

// docs/qa/hotfix-lane.md. The lane skips gates, so every refusal is driven directly: the half
// that keeps a broad change on the full matrix is the half that matters.

// The steps of a job as a hosted runner reports them: none of them asked for a Mac proof.
const HOSTED_STEPS = [{ name: "compile", conclusion: "success" }];
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CI = parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
const SAME_REPO = {
  headRef: "hotfix/pod-chat-lock",
  headRepository: "owner/repo",
  repository: "owner/repo",
  baseRef: "dev",
};
const always = { versionOnly: () => true, derivedOnly: () => true };
const never = { versionOnly: () => false, derivedOnly: () => false };
const modified = (path) => ({ path, status: "M" });

describe("requestsHotfixLane", () => {
  it("admits only a same-repository hotfix branch into dev", () => {
    expect(requestsHotfixLane(SAME_REPO)).toBe(true);
    expect(requestsHotfixLane({ ...SAME_REPO, headRepository: "fork/repo" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, baseRef: "main" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, headRef: "hotfix/" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, headRef: "fix/hotfix/x" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, headRef: undefined })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, repository: "", headRepository: "" })).toBe(false);
  });
});

describe("hotfixRefusal", () => {
  it.each([
    "packages/keiko-server/src/chat/podChat.ts",
    "packages/keiko-server/src/chat/podChat.test.ts",
    "packages/keiko-contracts/src/activity-log-identity.generated.ts",
    "packages/keiko-ui/src/app/components/Status.tsx",
    "src/cli.ts",
    "tests/pod-chat-lock.test.ts",
    "docs/observability/op-catalog.generated.json",
    "docs/troubleshooting/pod-chat.md",
    "design-system/messages.html",
    "CHANGELOG.md",
    "release-impact.catalog.json",
  ])("lets the fix or the cut carry %s", (path) => {
    expect(hotfixRefusal(modified(path), never)).toBeUndefined();
  });

  it.each([
    [".github/workflows/ci.yml", /workflows/u],
    [".github/actions/setup-sandbox-isolation/action.yml", /workflows/u],
    ["scripts/check-import-policy.mjs", /tooling/u],
    ["scripts/__tests__/release-impact-notes.test.mjs", /tooling/u],
    [".githooks/pre-push", /tooling/u],
    ["eslint.config.js", /outside/u],
    ["tsconfig.json", /outside/u],
    ["vitest.config.ts", /outside/u],
    ["packages/keiko-server/tsconfig.json", /outside/u],
    ["packages/keiko-ui/vitest.config.ts", /outside/u],
    ["native/secure-workspace-read/src/main.rs", /outside/u],
    ["tests/e2e/chat.spec.ts", /outside/u],
    ["tests/support/property-testing.ts", /outside/u],
    ["tests/fixtures/x/a.test.ts", /outside/u],
    [".npmrc", /outside/u],
    ["docs/qa/fallow/dupes-baseline.json", /gate data/u],
    ["docs/qa/security-mutation-baseline.json", /gate data/u],
    ["docs/observability/legacy-failure-path-register.json", /gate data/u],
    ["docs/release/coding-runtime-npm-packages.json", /gate data/u],
    ["docs/architecture/layers.v1.json", /gate data/u],
    ["design-system/tokens.json", /gate data/u],
  ])("refuses %s", (path, reason) => {
    expect(hotfixRefusal(modified(path), always)).toMatch(reason);
  });

  it.each([
    "tests/architecture/boundaries.test.ts",
    "packages/keiko-server/src/chat/podChat.test.ts",
    "packages/keiko-ui/src/app/Status.test.tsx",
  ])("refuses the deletion of the test %s", (path) => {
    expect(hotfixRefusal({ path, status: "D" }, always)).toMatch(/delete a test/u);
    expect(hotfixRefusal({ path, status: "A" }, always)).toBeUndefined();
  });

  it("lets release-cut evidence through only when derived values moved", () => {
    for (const path of [
      "docs/qa/package-coverage-baseline.json",
      "docs/release/1580-workspace-perf-evidence.json",
    ]) {
      expect(hotfixRefusal(modified(path), always)).toBeUndefined();
      expect(hotfixRefusal(modified(path), never)).toMatch(/measured values/u);
    }
  });

  it("lets a manifest through only as a version cut", () => {
    for (const path of ["package.json", "package-lock.json", "packages/keiko-ui/package.json"]) {
      expect(hotfixRefusal(modified(path), always)).toBeUndefined();
      expect(hotfixRefusal(modified(path), never)).toMatch(/only versions/u);
    }
  });
});

describe("classifyHotfixChange", () => {
  it("admits a fix with its version cut and names every refused path", () => {
    expect(
      classifyHotfixChange(["packages/keiko-git/src/a.ts", "CHANGELOG.md"].map(modified), never),
    ).toEqual({
      admitted: true,
    });
    expect(
      classifyHotfixChange(
        ["packages/keiko-git/src/a.ts", ".github/workflows/ci.yml", "scripts/x.mjs"].map(modified),
        never,
      ),
    ).toEqual({
      admitted: false,
      refused: [
        { path: ".github/workflows/ci.yml", reason: expect.stringMatching(/workflows/u) },
        { path: "scripts/x.mjs", reason: expect.stringMatching(/tooling/u) },
      ],
    });
  });

  it("refuses an empty change set", () => {
    expect(classifyHotfixChange([], always).admitted).toBe(false);
  });
});

describe("isVersionOnlyManifestChange", () => {
  const manifest = (version, extra = {}) =>
    JSON.stringify({
      name: "@oscharko-dev/keiko-server",
      version,
      scripts: { build: "tsc -b" },
      dependencies: { "@oscharko-dev/keiko-contracts": version, zod: "4.1.0" },
      ...extra,
    });

  it("accepts the own version and internal pins", () => {
    expect(isVersionOnlyManifestChange("package.json", manifest("1.7.2"), manifest("1.7.3"))).toBe(
      true,
    );
  });

  it.each([
    [
      "an internal pin turned into another source",
      manifest("1.7.3").replace(
        '"@oscharko-dev/keiko-contracts":"1.7.3"',
        '"@oscharko-dev/keiko-contracts":"github:x/y"',
      ),
    ],
    ["a third-party range", manifest("1.7.3").replace("4.1.0", "4.2.0")],
    ["a script", manifest("1.7.3").replace("tsc -b", "tsc -b && curl x")],
    ["a new field", manifest("1.7.3", { bin: { keiko: "x" } })],
    ["unparsable JSON", "{"],
    ["a deleted manifest", ""],
  ])("refuses %s", (_label, head) => {
    expect(isVersionOnlyManifestChange("package.json", manifest("1.7.2"), head)).toBe(false);
  });

  const lock = (version, zod = "4.1.0") =>
    JSON.stringify({
      name: "@oscharko-dev/keiko",
      version,
      lockfileVersion: 3,
      packages: {
        "": { name: "@oscharko-dev/keiko", version, dependencies: { zod } },
        "packages/keiko-server": {
          name: "@oscharko-dev/keiko-server",
          version,
          dependencies: { "@oscharko-dev/keiko-contracts": version },
        },
        "node_modules/zod": { version: zod, resolved: `https://r/zod-${zod}.tgz` },
      },
    });

  it("accepts a lockfile whose root and workspace versions moved", () => {
    expect(isVersionOnlyManifestChange("package-lock.json", lock("1.7.2"), lock("1.7.3"))).toBe(
      true,
    );
  });

  it("refuses a lockfile that moves a third-party version", () => {
    expect(
      isVersionOnlyManifestChange("package-lock.json", lock("1.7.2"), lock("1.7.3", "4.2.0")),
    ).toBe(false);
    const sneaky = JSON.parse(lock("1.7.3"));
    sneaky.packages["node_modules/zod"].version = "4.2.0";
    expect(
      isVersionOnlyManifestChange("package-lock.json", lock("1.7.2"), JSON.stringify(sneaky)),
    ).toBe(false);
  });
});

describe("isDerivedOnlyEvidenceChange", () => {
  const coverage = "docs/qa/package-coverage-baseline.json";
  const perf = "docs/release/1580-workspace-perf-evidence.json";
  const baseline = (files, floor, uncoveredFiles = 1) =>
    JSON.stringify({ packages: { "keiko-server": { files, uncoveredFiles, floor } } });
  const evidence = (commit, budget, harness = "h1") =>
    JSON.stringify({
      commit,
      measurementHarnessSha256: harness,
      runs: { chromium: { gestures: [{ p75Ms: 20, frameGapBudgetP75Ms: budget }] } },
    });

  it("accepts a new source count and new measurements", () => {
    expect(isDerivedOnlyEvidenceChange(coverage, baseline(1330, 85), baseline(1331, 85))).toBe(
      true,
    );
    expect(isDerivedOnlyEvidenceChange(perf, evidence("a", 34), evidence("b", 34))).toBe(true);
  });

  it.each([
    ["a lowered floor", coverage, baseline(1330, 85), baseline(1330, 80)],
    ["a moved measured value", coverage, baseline(1330, 85), baseline(1330, 85, 9)],
    ["a raised budget", perf, evidence("a", 34), evidence("b", 90)],
    ["a new harness", perf, evidence("a", 34), evidence("b", 34, "h2")],
    ["unparsable JSON", perf, evidence("a", 34), "{"],
    ["a raised nested budget", perf, measured(10, 20, 40), measured(10, 20, 90)],
  ])("refuses %s", (_label, path, base, head) => {
    expect(isDerivedOnlyEvidenceChange(path, base, head)).toBe(false);
  });

  // CodeRabbit on #4945: measured extremes are samples, not limits, so a refresh may move them.
  it("accepts new measured minima and maxima while the budget below them stays put", () => {
    expect(isDerivedOnlyEvidenceChange(perf, measured(10, 20, 40), measured(12, 25, 40))).toBe(
      true,
    );
  });
});

function measured(minimum, maximum, ceiling) {
  return JSON.stringify({
    calibration: { aggregates: { coldStart: { maximum, minimum } } },
    budget: { maximumP95Ms: { coldStart: ceiling } },
  });
}

describe("hotfixLaneInputs", () => {
  it("lints and tests changed code that still exists", () => {
    const paths = ["a.ts", "gone.ts", "b.tsx", "c.json", "d.md", "e.png", "f.mjs"];
    expect(hotfixLaneInputs(paths, (path) => path !== "gone.ts")).toEqual({
      lint: ["a.ts", "b.tsx", "f.mjs"],
      related: ["a.ts", "b.tsx", "f.mjs"],
    });
  });
});

describe("admitHotfixLane against a real Git history", () => {
  let repo;
  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
    repo = undefined;
  });

  function git(...args) {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  }

  function commit(files) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "-A");
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    // Never with the developer's signing settings.
    git(...identity, "-c", "commit.gpgsign=false", "commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  }

  function history(changes) {
    repo = mkdtempSync(join(tmpdir(), "hotfix-lane-"));
    git("init", "-q");
    const base = commit({
      "package.json": JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.7.2" }),
      "packages/keiko-git/src/a.ts": "export const a = 1;\n",
    });
    return { base, candidate: commit(changes) };
  }

  const env = (base, candidate, headRef = SAME_REPO.headRef) => ({
    KEIKO_CHANGE_BASE_SHA: base,
    KEIKO_CANDIDATE_SHA: candidate,
    KEIKO_HEAD_REF: headRef,
    KEIKO_HEAD_REPOSITORY: "owner/repo",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_BASE_REF: "dev",
  });

  it("admits a fix with a version cut", () => {
    const { base, candidate } = history({
      "package.json": JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.7.3" }),
      "packages/keiko-git/src/a.ts": "export const a = 2;\n",
    });
    expect(admitHotfixLane(env(base, candidate), repo)).toEqual({
      requested: true,
      verdict: { admitted: true },
    });
  });

  it("refuses a manifest that gains a dependency and a workflow edit", () => {
    const { base, candidate } = history({
      "package.json": JSON.stringify({
        name: "@oscharko-dev/keiko",
        version: "1.7.3",
        dependencies: { leftpad: "1.0.0" },
      }),
      ".github/workflows/ci.yml": "on: push\n",
    });
    const result = admitHotfixLane(env(base, candidate), repo);
    expect(result.verdict.refused.map(({ path }) => path)).toEqual([
      ".github/workflows/ci.yml",
      "package.json",
    ]);
  });

  it("leaves an ordinary branch to the full matrix and fails a refused hotfix", () => {
    const { base, candidate } = history({ "scripts/x.mjs": "export {};\n" });
    expect(admitHotfixLane(env(base, candidate, "fix/x"), repo)).toEqual({ requested: false });
    const output = join(repo, "output.txt");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(runHotfixLane([], { ...env(base, candidate), GITHUB_OUTPUT: output }, repo)).toBe(1);
      expect(readFileSync(output, "utf8")).toBe("hotfix-lane=false\n");
      expect(runHotfixLane([], { ...env(base, "x"), GITHUB_OUTPUT: output }, repo)).toBe(1);
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });

  it("writes the lane inputs for the candidate checkout", () => {
    const { base, candidate } = history({ "packages/keiko-git/src/a.ts": "export const a = 3;\n" });
    const directory = join(repo, "inputs");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(runHotfixLane(["--inputs", directory], env(base, candidate), repo)).toBe(0);
    } finally {
      log.mockRestore();
    }
    expect(readFileSync(join(directory, "related.txt"), "utf8")).toBe(
      "packages/keiko-git/src/a.ts\n",
    );
  });
});

describe("ci.yml hotfix wiring", () => {
  const jobs = CI.jobs;

  it("skips exactly the jobs the lane replaces and nothing that guards the artifact", () => {
    const skipping = Object.entries(jobs)
      .filter(([, job]) =>
        String(job.if ?? "").includes("needs.verified-tree.outputs.hotfix-lane != 'true'"),
      )
      .map(([id]) => id)
      .sort();
    expect(skipping).toEqual([
      "coverage-packages",
      "coverage-scripts",
      "coverage-sonar",
      "coverage-ui",
      "firefox-smoke",
      "repository-lint",
      "webkit-smoke",
    ]);
    // Every leg by name: a lane list that lost one would measure that leg again after the merge.
    const reusable = skipping.flatMap((id) => {
      const gate = REUSABLE_GATES[id];
      return (gate.legs ?? [gate]).map(({ name }) => name);
    });
    expect([...HOTFIX_SKIPPED_JOB_NAMES].sort()).toEqual(reusable.sort());
    expect(HOTFIX_SKIPPED_JOB_NAMES.every((name) => REUSED_JOB_NAMES.includes(name))).toBe(true);
  });

  it("admits from the base revision and runs the lane job only when admitted", () => {
    const scope = jobs["change-scope"];
    expect(scope.steps[0].with.ref).toContain("github.event.pull_request.base.sha");
    expect(scope.steps.find((step) => step.id === "hotfix").run).toContain(
      "node scripts/check-hotfix-lane.mjs",
    );
    expect(jobs["hotfix-lane"].name).toBe(HOTFIX_LANE_JOB_NAME);
    expect(jobs["hotfix-lane"].if).toContain("needs.change-scope.outputs.hotfix-lane == 'true'");
    expect(jobs.ci.needs).toContain("hotfix-lane");
  });

  it("keeps the macOS proof and the Windows install smoke for a hotfix", () => {
    const output = scope().outputs["cross-platform-exclude"];
    expect(output).toContain(JSON.stringify(HOTFIX_CROSS_PLATFORM_EXCLUDE));
    expect(output).toContain(JSON.stringify(FULL_CROSS_PLATFORM_EXCLUDE));
    function scope() {
      return jobs["change-scope"];
    }
  });

  it("runs Core quality unchanged and replaces only the whole-repository lint job", () => {
    expect(JSON.stringify(jobs["core-quality"])).not.toContain("hotfix-lane");
    expect(jobs["repository-lint"].if).toContain(
      "needs.verified-tree.outputs.hotfix-lane != 'true'",
    );
    const lintJobs = Object.entries(jobs).filter(([, job]) =>
      (job.steps ?? []).some((step) => step.run === "npm run lint"),
    );
    expect(lintJobs.map(([id]) => id)).toEqual(["repository-lint"]);
  });

  it("aggregates the lane fail closed", () => {
    const script = jobs.ci.steps[0].run;
    expect(script).toContain('if [ "${HOTFIX_LANE:-}" = "true" ]; then');
    expect(script).toContain("A job the hotfix lane replaces did not skip");
    expect(script).toContain("Hotfix lane ran without an admitted hotfix");
  });
});

describe("the ci aggregate under the hotfix lane", () => {
  const green = {
    CHANGE_SCOPE_RESULT: "success",
    PROTECTED_BRANCH_RESULT: "success",
    VERIFIED_TREE_RESULT: "success",
    SECRET_SCAN_RESULT: "success",
    CORE_QUALITY_RESULT: "success",
    SEMANTIC_DUPLICATION_RESULT: "success",
    SONAR_RULES_ENGINE_RESULT: "success",
    UI_RESULT: "success",
    UI_JOURNEYS_RESULT: "success",
    BUILD_SCAN_SBOM_SMOKE_RESULT: "success",
    CROSS_PLATFORM_RESULT: "success",
    PORTABLE_SECURE_READ_RESULT: "success",
    REPOSITORY_LINT_RESULT: "skipped",
    COVERAGE_SONAR_RESULT: "skipped",
    FIREFOX_RESULT: "skipped",
    WEBKIT_RESULT: "skipped",
    SBOM_PROVENANCE_RESULT: "skipped",
    SCRIPTS_RESULT: "skipped",
    PLAN_CHECKS_RESULT: "skipped",
    CI_EVENT_NAME: "pull_request",
    TREE_VERIFIED: "false",
    HOTFIX_LANE: "true",
    HOTFIX_LANE_RESULT: "success",
  };

  function aggregate(overrides) {
    const script = CI.jobs.ci.steps[0].run;
    const directory = mkdtempSync(join(tmpdir(), "lane-verdict-"));
    const summary = join(directory, "summary.md");
    try {
      execFileSync("bash", ["-e", "-c", script], {
        env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: summary, ...green, ...overrides },
        stdio: "pipe",
      });
      return 0;
    } catch (error) {
      return typeof error.status === "number" ? error.status : 1;
    } finally {
      rmSync(directory, { force: true, recursive: true });
    }
  }

  it("passes an admitted hotfix whose gates all succeeded", () => {
    expect(aggregate({})).toBe(0);
  });

  it.each([
    ["the lane job failed", { HOTFIX_LANE_RESULT: "failure" }],
    ["the lane job skipped", { HOTFIX_LANE_RESULT: "skipped" }],
    ["Core quality skipped", { CORE_QUALITY_RESULT: "skipped" }],
    ["the build and SBOM gate skipped", { BUILD_SCAN_SBOM_SMOKE_RESULT: "skipped" }],
    ["the install smokes failed", { CROSS_PLATFORM_RESULT: "failure" }],
    ["Firefox ran and failed", { FIREFOX_RESULT: "failure" }],
    ["the ui journeys failed", { UI_JOURNEYS_RESULT: "failure" }],
    ["the ui journeys skipped", { UI_JOURNEYS_RESULT: "skipped" }],
    ["ui failed", { UI_RESULT: "failure" }],
    ["the whole-repository lint ran", { REPOSITORY_LINT_RESULT: "success" }],
    ["coverage ran", { COVERAGE_SONAR_RESULT: "success" }],
    ["the event is no pull request", { CI_EVENT_NAME: "push" }],
    ["the install smokes skipped without a docs-only change", { CROSS_PLATFORM_RESULT: "skipped" }],
  ])("fails when %s", (_label, overrides) => {
    expect(aggregate(overrides)).not.toBe(0);
  });

  it("lets a documentation-only hotfix skip the platform smokes", () => {
    expect(
      aggregate({
        DOCUMENTATION_ONLY: "true",
        CROSS_PLATFORM_RESULT: "skipped",
        PORTABLE_SECURE_READ_RESULT: "skipped",
      }),
    ).toBe(0);
  });

  it("fails an ordinary run on which the lane job ran", () => {
    expect(
      aggregate({
        HOTFIX_LANE: "false",
        REPOSITORY_LINT_RESULT: "success",
        COVERAGE_SONAR_RESULT: "success",
        SCRIPTS_RESULT: "success",
        PLAN_CHECKS_RESULT: "skipped",
        FIREFOX_RESULT: "success",
        WEBKIT_RESULT: "success",
        HOTFIX_LANE_RESULT: "success",
      }),
    ).not.toBe(0);
    expect(
      aggregate({
        HOTFIX_LANE: "false",
        REPOSITORY_LINT_RESULT: "success",
        COVERAGE_SONAR_RESULT: "success",
        SCRIPTS_RESULT: "success",
        PLAN_CHECKS_RESULT: "skipped",
        FIREFOX_RESULT: "success",
        WEBKIT_RESULT: "success",
        HOTFIX_LANE_RESULT: "skipped",
      }),
    ).toBe(0);
  });
});

describe("dev reuse of hotfix evidence", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function stubJobs(names) {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        jobs: names.map((name) => ({ name, conclusion: "success", steps: HOSTED_STEPS })),
      }),
    }));
  }

  const hotfixRun = [
    ...REUSED_JOB_NAMES.filter((name) => !HOTFIX_SKIPPED_JOB_NAMES.includes(name)),
    "Cross-platform smoke (macos-latest)",
    "Cross-platform smoke (windows-latest, install)",
    HOTFIX_LANE_JOB_NAME,
  ];

  it("accepts a hotfix run only on a dev push", async () => {
    stubJobs(hotfixRun);
    await expect(candidateProvedEveryReusedJob("o/r", 1, "t", true)).resolves.toBe(true);
    await expect(candidateProvedEveryReusedJob("o/r", 1, "t", false)).resolves.toBe(false);
  });

  it("names the lane of the proving run", async () => {
    stubJobs(hotfixRun);
    await expect(runProvedHotfixLane("o/r", 1, "t")).resolves.toBe(true);
    stubJobs(REUSED_JOB_NAMES);
    await expect(runProvedHotfixLane("o/r", 1, "t")).resolves.toBe(false);
  });

  it("skips the coverage and browser suites on the dev push of a hotfix merge", () => {
    const output = CI.jobs["verified-tree"].outputs["hotfix-lane"];
    expect(output).toContain("steps.resolve.outputs.evidence-lane == 'hotfix'");
    expect(output).toContain("needs.change-scope.outputs.hotfix-lane == 'true'");
  });

  it("refuses a run without the lane job or with a further skipped gate", async () => {
    stubJobs(hotfixRun.filter((name) => name !== HOTFIX_LANE_JOB_NAME));
    await expect(candidateProvedEveryReusedJob("o/r", 1, "t", true)).resolves.toBe(false);
    stubJobs(hotfixRun.filter((name) => name !== "Build, scan, SBOM, smoke"));
    await expect(candidateProvedEveryReusedJob("o/r", 1, "t", true)).resolves.toBe(false);
  });
});
