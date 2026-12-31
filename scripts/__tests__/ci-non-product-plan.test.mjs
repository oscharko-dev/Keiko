import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { measuredPaths } from "../resolve-ci-version-cut.mjs";
import { describe, expect, it } from "vitest";
import { changeKind, forcedMatrix, eventPlan } from "../lib/ci-test-concept.mjs";
import { checksFor, runScope } from "../run-ci-scope.mjs";
import { sourcePlan, measuredPlan, omissions, planOutputs } from "../resolve-ci-plan.mjs";

const examples = [
  [
    4582,
    "Tests only",
    "packages/keiko-ui/src/app/components/desktop/widgets/panels/McpSettingsImport.test.tsx",
  ],
  [4776, "Documents only", "docs/planning/project-pod-north-star.md"],
  [4599, "Check scripts", "scripts/lib/release-candidate.mjs"],
  [3291, "Workflow files", ".github/workflows/codeql.yml"],
  [
    4678,
    "One product package",
    "packages/keiko-server/src/coding-runtime/opencodeNativeContext.ts",
  ],
  [5028, "Shared package", "packages/keiko-contracts/src/activity-log-failure-class-contracts.ts"],
  [
    5028,
    "User interface",
    "packages/keiko-ui/src/app/components/desktop/browser/BrowserApprovalNotice.tsx",
  ],
  [4923, "Dependency", "package-lock.json"],
  [5028, "Coding runtime", "docs/release/coding-runtime-npm-packages.json"],
];
// Codex 39 owns the measurement-only selector. Pin the current conservative
// outcome separately from a future, explicitly admitted measurement receipt.
describe("measurement replay #5030", () => {
  const base = "2480bb598ae55dd0923eba1d3e4a5531aa443495";
  const merged = "967be1bd48c6a330b1bde91956c36aee78cca438";
  const files = [
    "docs/qa/perf-evidence.md",
    "docs/release/2952-coding-runtime-calibration.json",
    "docs/release/2952-coding-runtime-perf-evidence.json",
    "docs/release/3415-tool-catalog-calibration.json",
    "docs/release/3415-tool-catalog-perf-evidence.json",
    "scripts/coding-runtime-performance-budget.json",
    "scripts/tool-catalog-performance-budget.json",
  ];
  it("binds seven real measurement inputs to the full plan pending Codex 39", () => {
    expect(files).toHaveLength(7);
    expect(files.every((path) => path.startsWith("docs/") || path.endsWith("-budget.json"))).toBe(
      true,
    );
    expect(changeKind(files)).toBe("Full");
    expect(omissions("Full")).toBe(",,");
    expect(sourcePlan([...files, "packages/keiko-server/src/server.ts"]).product).toBe(true);
    expect(readFileSync("docs/qa/test-concept.md", "utf8")).toContain(base);
    expect(readFileSync("docs/qa/test-concept.md", "utf8")).toContain(merged);
  });
});

describe("real changed-path witnesses", () => {
  it.each(examples)("routes #%i by %s", (_number, row, path) => {
    expect(changeKind([path])).toBe(row);
  });

  it.each(examples)("keeps a second product edit visible in #%i", (_number, _row, path) => {
    const changed = [path, "packages/keiko-server/src/index.ts"];
    expect(sourcePlan(changed).product).toBe(true);
  });

  it.each([
    "scripts/select-ci-tests.mjs",
    "scripts/lib/ci-test-concept.mjs",
    ".github/workflows/ci.yml",
    "scripts/resolve-ci-plan.mjs",
    "scripts/lib/ci-version-files.mjs",
    "unknown/input.data",
    "scripts/__tests__/helper.mjs",
    "package.json",
    "packages/keiko-server/src/version.ts",
  ])("will not hide %s behind a doc", (path) => {
    expect(sourcePlan(["README.md", path]).product).toBe(true);
  });

  it.each([
    ["pull_request", "PR correction"],
    ["push", "Merge to dev"],
    ["schedule", "Night"],
    ["release", "Release"],
    ["tag", "Tag"],
  ])("assigns %s its own event contract", (event, row) => {
    expect(eventPlan(event)).toBe(row);
  });

  it.each(["1", "true", "TRUE", "unclear"])(
    "honours the same override across selectors (%s)",
    (value) => {
      expect(forcedMatrix(value)).toBe(true);
    },
  );
});

describe("knowledge closeout on a documents-only change", () => {
  const base = "a".repeat(40);
  const names = (paths) =>
    checksFor(paths, "Documents only", base).map(([, args]) => args.join(" "));

  it("provisions the search runtime before the closeout gate drives it", () => {
    const checks = names(["docs/qa/knowledge-m2-wave.md"]);
    const provision = checks.indexOf("run provision:usearch");
    expect(provision).toBeGreaterThan(-1);
    expect(provision).toBeLessThan(checks.indexOf("run check:knowledge-m2-closeout"));
  });

  it("does not download it for any other document", () => {
    expect(names(["docs/planning/project-pod-north-star.md"])).not.toContain(
      "run provision:usearch",
    );
  });
});

describe("top-level non-product admission", () => {
  const sameRepo = {
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_BASE_REF: "dev",
    GITHUB_REPOSITORY: "oscharko-dev/Keiko",
    KEIKO_HEAD_REPOSITORY: "oscharko-dev/Keiko",
  };
  it.each([
    { GITHUB_BASE_REF: "release/1" },
    { GITHUB_EVENT_NAME: "push" },
    { KEIKO_CI_FULL_TESTS: "true" },
    { KEIKO_HEAD_REPOSITORY: "other/Keiko" },
    { GITHUB_REPOSITORY: undefined, KEIKO_HEAD_REPOSITORY: undefined },
  ])("rejects a changed context %j", async (extra) => {
    const result = await measuredPlan({ ...sameRepo, ...extra }, ".", () => ["README.md"]);
    expect(result.row).toBe("");
  });
  it("falls back on a failed lookup and empty or unknown change", async () => {
    for (const read of [
      () => {
        throw new Error("no lookup");
      },
      () => [],
      () => ["new.path"],
    ]) {
      expect((await measuredPlan(sameRepo, ".", read)).row).toBe("");
    }
  });
  it.each([
    "packages/keiko-server/src/coding-runtime/opencodeNativeQualification.real.test.ts",
    "tests/e2e/coding-workbench-work-in-busy.spec.ts",
    "scripts/__tests__/support/compile-c.mjs",
  ])("lets the producer matcher see #5028 on %s", async (path) => {
    const pick = async (env, cwd) => measuredPlan(env, cwd, () => [path]);
    const { fields } = await planOutputs(sameRepo, ".", pick);
    expect(fields["allow-correction"]).toBe("true");
    expect(fields["ci-plan"]).toBe("");
    for (const unknown of ["new-file.txt", "scripts/resolve-ci-plan.mjs"]) {
      const result = await measuredPlan(sameRepo, ".", () => [path, unknown]);
      expect(result.canCorrect).not.toBe(true);
    }
    const forced = await measuredPlan({ ...sameRepo, KEIKO_CI_FULL_TESTS: "true" }, ".", () => [
      path,
    ]);
    expect(forced.canCorrect).not.toBe(true);
  });

  it("conserves a product measurement and keeps the changed test", async () => {
    const [number, kind, file] = examples[0];
    const result = await measuredPlan(sameRepo, ".", () => [file]);
    expect(result.row, String(number)).toBe(kind);
    expect(omissions(kind)).toContain(",coverage-packages,");
    const steps = checksFor([file], kind);
    expect(
      steps.some(([, params]) => params.includes(file.slice("packages/keiko-ui/".length))),
    ).toBe(true);
    expect(() => checksFor([file, "src/start.ts"], kind)).toThrow("plan");
  });

  it("instruments a changed check once and enforces the changed line gates", () => {
    const steps = checksFor([examples[2][2]], "Check scripts", "base").flat(2);
    expect(steps).toContain("test:coverage:scripts:merge");
    expect(steps).not.toContain("test:coverage:scripts");
    expect(steps).toContain("--base=base");
    expect(steps).toContain("check:sonar-rules");
    expect(steps).not.toContain("scripts/__tests__/");
    expect(omissions("Check scripts")).not.toContain(",coverage-scripts,");
    expect(omissions("Tests only", "workbench-journeys")).toContain(",publish,");
    const skipped = omissions("Version cut", "portable-assets");
    expect(skipped).toContain(",assemble,");
    for (const producer of [
      "release-files",
      "stage-npm-root",
      "attest-npm-root",
      "release-packages",
    ]) {
      expect(skipped).not.toContain(`,${producer},`);
    }
  });
  it("validates the workflow and check-script contracts without running package tests", () => {
    const path = examples[3][2];
    const checks = checksFor([path], "Workflow files").flat(2);
    expect(checks).toContain("check:release-required-workflows");
    expect(checks).toContain("test:coverage:scripts:merge");
    expect(checks).not.toContain("test:coverage:packages");
    expect(checksFor(["README.md"], "Documents only").flat(2)).not.toContain("build:packages");
  });
});

describe("real changed test runners", () => {
  it("builds the registered CLI before measuring its changed lifecycle", () => {
    const file = "tests/scripts/keiko-cli.test.ts";
    const tasks = checksFor([file], "Tests only").flat(2);
    expect(tasks).toContain("provision:usearch");
    expect(tasks).toContain("build");
    expect(tasks.indexOf("build")).toBeLessThan(tasks.lastIndexOf(file));
    expect(tasks).not.toContain("test:coverage:packages");
    expect(
      sourcePlan([
        "packages/keiko-server/src/coding-runtime/opencodeNativeQualification.real.test.ts",
      ]).product,
    ).toBe(true);
  });
  it("keeps all three bounded checks on a workflow or script diff", () => {
    for (const kind of ["Check scripts", "Workflow files"]) {
      expect(omissions(kind)).not.toContain(",coverage-scripts,");
      expect(omissions(kind)).toContain(",coverage-ui,");
    }
    expect(omissions("Documents only")).toContain(",coverage-scripts,");
  });
  it("retains the platform owner of the runtime case from #5028", () => {
    const path =
      "packages/keiko-server/src/coding-runtime/opencodeNativeQualification.real.test.ts";
    expect(changeKind([path])).not.toBe("Tests only");
    expect(() => checksFor([path], "Tests only")).toThrow("plan");
  });

  it("keeps the built CLI and static UI owner when the lifecycle changes", () => {
    const cli = "tests/scripts/keiko-script.test.ts";
    expect(readFileSync(cli, "utf8")).toContain("DIST_READY");
    expect(changeKind([cli])).not.toBe("Tests only");
    expect(() => checksFor([cli], "Tests only")).toThrow("plan");
  });

  it("uses the UI configuration even beside a server test", () => {
    const ui = examples[0][2];
    const server = "packages/keiko-server/src/server.test.ts";
    for (const paths of [[ui], [server, ui]]) {
      const calls = checksFor(paths, "Tests only");
      const runs = calls.filter(
        ([, args]) => args.includes("run") && args.some((arg) => arg.includes("vitest.mjs")),
      );
      expect(runs).toHaveLength(paths.length);
      expect(JSON.stringify(runs)).toContain("packages/keiko-ui");
      expect(
        runs.find(([, args]) => args.some((arg) => arg.endsWith("Import.test.tsx")))[1],
      ).not.toContain(server);
    }
  });
  it.each([
    "packages/keiko-ui/src/services/data.test.ts",
    "tests/fixtures/example.test.ts",
    "packages/keiko-server/src/unknown.test.tsx",
    "packages/keiko-server/__tests__/login.test.ts",
    ".github/workflows/unknown.yml",
  ])("does not claim an unowned file %s", (path) => {
    expect(sourcePlan([path]).product).toBe(true);
  });
  it("has a text and generated-file contract for documentation", () => {
    const tasks = checksFor(["README.md"], "Documents only").flat(2);
    expect(tasks).toContain("verify:generated");
    expect(tasks).toContain("--check");
    expect(tasks).toContain("check:adr-index");
    expect(tasks).toContain("scripts/__tests__/stage-publish-package.test.mjs");
    expect(checksFor(["docs/qa/knowledge-m2-wave.md"], "Documents only").flat(2)).toContain(
      "check:knowledge-m2-closeout",
    );
    expect(tasks).toContain("README.md");
  });
  it("executes only the admitted diff after re-reading Git", () => {
    const event = { BASE_REV: "bad", MERGE_REV: "not-a-sha", PLAN: "Tests only" };
    expect(() => runScope(event, ".")).toThrow("invalid candidate");
  });

  it("fails closed for missing YAML jobs including deleted workflows", () => {
    expect(
      checksFor(["README.md"], "Documents only", "base", new Set(["README.md"])).flat(2),
    ).toContain("verify:generated");
    const checks = checksFor(
      [".github/workflows/codeql.yml"],
      "Workflow files",
      "base",
      new Set([".github/workflows/codeql.yml"]),
    );
    expect(checks.flat(2)).toContain("check:release-required-workflows");
    expect(checks.flat(2)).toContain("test:coverage:scripts:merge");
  });
  it("rejects a mode-only change to a document", () => {
    const cwd = mkdtempSync(join(tmpdir(), "plan-test-"));
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=CI fixture",
          "-c",
          "user.email=ci@example.test",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd, encoding: "utf8" },
      ).trim();
    try {
      git("init", "-q");
      writeFileSync(join(cwd, "README.md"), "a");
      git("add", ".");
      git("commit", "-qm", "initial");
      const base = git("rev-parse", "HEAD");
      git("config", "core.filemode", "false");
      git("update-index", "--chmod=+x", "README.md");
      git("commit", "-qm", "correction");
      const head = git("rev-parse", "HEAD");
      const tree = git("rev-parse", "HEAD^{tree}");
      const candidate = git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge");
      git("checkout", "-q", "--detach", base);
      const mode = {
        KEIKO_CHANGE_BASE_SHA: base,
        KEIKO_CHANGE_HEAD_SHA: head,
        KEIKO_CANDIDATE_SHA: candidate,
      };
      expect(() => measuredPaths(mode, cwd)).toThrow("mode");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("measures an added file and a deletion on a real candidate", () => {
    const cwd = mkdtempSync(join(tmpdir(), "plan-test-"));
    const git = (...args) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=CI fixture",
          "-c",
          "user.email=ci@example.test",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd, encoding: "utf8" },
      ).trim();
    try {
      git("init", "-q");
      writeFileSync(join(cwd, "README.md"), "a");
      git("add", ".");
      git("commit", "-qm", "initial");
      const base = git("rev-parse", "HEAD");
      git("rm", "-q", "README.md");
      writeFileSync(join(cwd, "CONTRIBUTING.md"), "b");
      git("add", ".");
      git("commit", "-qm", "correction");
      const head = git("rev-parse", "HEAD");
      const tree = git("rev-parse", "HEAD^{tree}");
      const candidate = git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge");
      git("checkout", "-q", "--detach", base);
      const event = {
        KEIKO_CHANGE_BASE_SHA: base,
        KEIKO_CHANGE_HEAD_SHA: head,
        KEIKO_CANDIDATE_SHA: candidate,
      };
      const calls = [];
      runScope(
        { BASE_REV: base, MERGE_REV: candidate, PLAN: "Documents only" },
        cwd,
        (exe, args, options) => calls.push({ exe, args, options }),
      );
      expect(calls.every(({ options }) => options.cwd === cwd)).toBe(true);
      const formatted = calls.find(({ args }) => args.includes("--check")).args;
      expect(formatted).toContain("CONTRIBUTING.md");
      expect(formatted).not.toContain("README.md");
      expect(() =>
        runScope({ BASE_REV: base, MERGE_REV: candidate, PLAN: "Tests only" }, cwd),
      ).toThrow("plan");
      expect(measuredPaths(event, cwd)).toEqual(["CONTRIBUTING.md", "README.md"]);
      expect(() => measuredPaths({ ...event, KEIKO_CANDIDATE_SHA: head }, cwd)).toThrow();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
