// quick-check: guard
import { RELEASE_PR_CHECKS } from "../check-release-pr-evidence.mjs";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { crossPlatformOsForEvent } from "../check-documentation-only-change.mjs";
import { NO_VERDICT_STEP } from "../lib/process-control-sources.mjs";
import { NOT_MEASURED } from "../run-security-mutation-suite.mjs";

const root = resolve(import.meta.dirname, "..", "..");
const mutation = readFileSync(resolve(root, ".github/workflows/mutation-security.yml"), "utf8");
const ci = readFileSync(resolve(root, ".github/workflows/ci.yml"), "utf8");
const nightlyPerfEvidence = readFileSync(
  resolve(root, ".github/workflows/nightly-perf-evidence.yml"),
  "utf8",
);
const visualRegression = readFileSync(
  resolve(root, "docs/design-system/visual-regression.md"),
  "utf8",
);
const ciWorkflow = parse(ci, { maxAliasCount: 0 });
const sonarDev = readFileSync(resolve(root, ".github/workflows/sonar-dev-analysis.yml"), "utf8");
const sonarDevWorkflow = parse(sonarDev, { maxAliasCount: 0 });
/** Windows-only proofs of the cross-platform matrix run in its `full` leg alone (#4855). */
const WINDOWS_FULL_LEG = "runner.os == 'Windows' && matrix.leg == 'full'";
const mutationWorkflow = parse(mutation, { maxAliasCount: 0 });
const nightlyPerfEvidenceWorkflow = parse(nightlyPerfEvidence, { maxAliasCount: 0 });
const mutationScope = readFileSync(resolve(root, "scripts/check-mutation-scope.mjs"), "utf8");
const localSonar = readFileSync(resolve(root, "docker/gates/run-sonar.sh"), "utf8");
const localSonarCompose = readFileSync(resolve(root, "docker/gates/sonar-compose.yml"), "utf8");
const packageJson = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
function runCiAggregate(overrides = {}) {
  const aggregateStep = ciWorkflow.jobs.ci.steps.find(
    (step) => step.name === "Aggregate required CI results fail closed",
  );
  return spawnSync("bash", ["-euo", "pipefail", "-c", aggregateStep.run], {
    encoding: "utf8",
    env: {
      ...process.env,
      BUILD_SCAN_SBOM_SMOKE_RESULT: "success",
      CHANGE_SCOPE_RESULT: "success",
      CORE_QUALITY_RESULT: "success",
      REPOSITORY_LINT_RESULT: "success",
      COVERAGE_SONAR_RESULT: "success",
      CROSS_PLATFORM_RESULT: "success",
      FIREFOX_RESULT: "success",
      WEBKIT_RESULT: "success",
      DOCUMENTATION_ONLY: "false",
      EDITOR_FAST_PR: "false",
      PORTABLE_SECURE_READ_RESULT: "success",
      PROTECTED_BRANCH_RESULT: "success",
      SECRET_SCAN_RESULT: "success",
      SEMANTIC_DUPLICATION_RESULT: "success",
      SONAR_RULES_ENGINE_RESULT: "success",
      UI_RESULT: "success",
      UI_JOURNEYS_RESULT: "success",
      VERIFIED_TREE_RESULT: "success",
      ...overrides,
    },
  });
}

describe("dev quality workflows", () => {
  it("hands the aggregate the real result of every job it needs", () => {
    const { needs, steps } = ciWorkflow.jobs.ci;
    const { env } = steps.find((step) => step.name === "Aggregate required CI results fail closed");
    const results = Object.entries(env).filter(([name]) => name.endsWith("_RESULT"));
    const wired = results.map(
      ([, value]) => /^\$\{\{ needs\.([\w-]+)\.result \}\}$/u.exec(value)?.[1],
    );
    expect(wired.sort()).toEqual([...needs].sort());
    expect(env.REPOSITORY_LINT_RESULT).toBe("${{ needs.repository-lint.result }}");
    expect(env.CORE_QUALITY_RESULT).toBe("${{ needs.core-quality.result }}");
  });

  it("runs the Windows native toolchain canary on relevant dev pull requests and daily", () => {
    const workflow = parse(
      readFileSync(resolve(root, ".github/workflows/windows-native-toolchain.yml"), "utf8"),
      { maxAliasCount: 0 },
    );
    expect(Object.keys(workflow.on).sort()).toEqual(["pull_request", "schedule"]);
    expect(workflow.on.pull_request.branches).toEqual(["dev"]);
    expect(workflow.on.pull_request.paths).toEqual(
      expect.arrayContaining([
        "native/**",
        "package-lock.json",
        "packages/keiko-server/src/coding-runtime/npmLaneRuntimeApprovals.ts",
        "scripts/build-packages.mjs",
        "scripts/build-secure-workspace-read.mjs",
        "scripts/build-runtime-supervisor.mjs",
        "scripts/lib/windows-msvc.mjs",
        "scripts/lib/windows-runtime-toolchain.json",
        "scripts/install-windows-runtime-toolchain.ps1",
        "scripts/__tests__/windows-runtime-toolchain-installer-fixtures.ps1",
        "scripts/verify-windows-runtime-helper-build.mjs",
        ".github/workflows/windows-native-toolchain.yml",
      ]),
    );
    expect(workflow.on.schedule).toEqual([{ cron: "27 4 * * *" }]);
  });

  it("gives the Windows native toolchain canary one read-only, exact-checkout proof job", () => {
    const workflow = parse(
      readFileSync(resolve(root, ".github/workflows/windows-native-toolchain.yml"), "utf8"),
      { maxAliasCount: 0 },
    );
    expect(workflow.permissions).toEqual({});
    expect(Object.keys(workflow.jobs)).toEqual(["input-plan", "verify"]);
    expect(workflow.jobs["input-plan"].permissions).toEqual({
      contents: "read",
      actions: "read",
      "pull-requests": "read",
    });
    expect(workflow.jobs.verify.needs).toBe("input-plan");
    const job = workflow.jobs.verify;
    expect(job).toMatchObject({
      "runs-on": "windows-2025",
      permissions: { contents: "read" },
    });
    expect(job.permissions).toEqual({ contents: "read" });
    expect(job.environment).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
    const actionSteps = job.steps.filter((step) => step.uses !== undefined);
    expect(actionSteps.map(({ uses }) => uses)).toEqual([
      expect.stringMatching(/^actions\/checkout@[0-9a-f]{40}$/u),
      expect.stringMatching(/^actions\/setup-node@[0-9a-f]{40}$/u),
    ]);
    const head = "${{ github.event.pull_request.head.sha || github.sha }}";
    expect(actionSteps[0].with).toEqual({ ref: head, "persist-credentials": false });
    expect(actionSteps[1].with["package-manager-cache"]).toBe(false);
    const proofSteps = job.steps.filter((step) => step.run !== undefined);
    expect(job.steps).toEqual([
      actionSteps[0],
      proofSteps[0],
      actionSteps[1],
      ...proofSteps.slice(1),
    ]);
    expect(proofSteps[0].env.KEIKO_CANDIDATE_SHA).toBe(head);
    expect(proofSteps[0].run).toContain("git rev-parse HEAD");
    expect(proofSteps[0].run).toContain(
      "$LASTEXITCODE -ne 0 -or $actual -ne $env:KEIKO_CANDIDATE_SHA",
    );
    expect(proofSteps.slice(1).map(({ run }) => run)).toEqual([
      "node scripts/check-runtime-toolchain.mjs --exact",
      "npm ci --ignore-scripts --no-audit --no-fund",
      "npm run build:packages",
      "pwsh -NoLogo -NoProfile -NonInteractive -File scripts/__tests__/windows-runtime-toolchain-installer-fixtures.ps1",
      "pwsh -File scripts/install-windows-runtime-toolchain.ps1",
      "node scripts/verify-windows-runtime-helper-build.mjs",
    ]);
    for (const step of job.steps) {
      expect(step.if).toBeUndefined();
      expect(step["continue-on-error"]).toBeUndefined();
    }
  });

  // ADR-0178 D6 (#4931): run 50964411597 measured the whole matrix a second time because somebody
  // edited the description. GitHub also judges a head by the newest run of a workflow, so a run for
  // an edit would replace the head's real verdict (#4513). Neither can happen while ci.yml does not
  // listen to edits.
  it("starts no CI run for an edit of the title or the description", () => {
    expect(ciWorkflow.on.pull_request.types).toEqual(["opened", "reopened", "synchronize"]);
    expect(ciWorkflow.concurrency.group).toBe(
      "ci-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id }}",
    );
    expect(ciWorkflow.concurrency["cancel-in-progress"]).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
  });

  // PR #3679: a body edit 48 s after a push put two scans of one pull request in flight, SonarCloud
  // refused the push run's older report, and the required `SonarCloud Code Analysis` check on the
  // unchanged head ended `cancelled` with the quality gate OK. ADR-0157 D5 serializes the analysis.
  it("serializes every SonarCloud analysis of one pull request across its runs", () => {
    const { concurrency } = ciWorkflow.jobs["coverage-sonar"];
    expect(concurrency).toEqual({
      group:
        "ci-sonar-${{ github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || github.run_id }}",
      "cancel-in-progress": false,
    });
    // One group for every run of a pull request: never keyed on the event action or a head, as a
    // superseded run's scan files under the same SonarCloud pull request as the current one.
    expect(concurrency.group).not.toContain("github.event.action");
    expect(concurrency.group).not.toContain("sha");
    // Outside the workflow-level namespace: a job-level group equal to a run's group would queue the
    // job behind runs, its own included.
    expect(concurrency.group.startsWith("ci-sonar-")).toBe(true);
    // One pending slot holds only while a pull request has at most one live workflow-level run, so
    // at most one scan can wait. A second contender in the group would make GitHub cancel the older
    // pending one, and that run's required `ci` would turn red. The workflow-level group is ONE per
    // pull request, never keyed on the event action.
    expect(ciWorkflow.concurrency.group).not.toContain("github.event.action");
    expect(ciWorkflow.concurrency.group).toContain(
      "format('pr-{0}', github.event.pull_request.number)",
    );
  });

  // ADR-0131 amendment (2026-11-21): the whole-project SonarCloud scan needs most of a hosted
  // runner's memory and was the one gate whose verdict depended on the runner. It runs after
  // integration only. Amendment 2026-12-05: a pull request targeting dev runs the same scanner
  // bounded to the files it changed, because 11 of 18 red dev runs failed on something only that
  // scanner reports. Every condition is pinned exactly: a pull request reaches the scanner only
  // through the scope step's verdict, and the full-analysis proof stays with dev.
  it("runs the full SonarCloud analysis after integration only and a changed-file analysis on every PR to dev", () => {
    const steps = ciWorkflow.jobs["coverage-sonar"].steps;
    const sonarSteps = steps.filter(
      (step) =>
        /Sonar/u.test(step.name ?? "") && !/Verify governed Sonar analysis scope/u.test(step.name),
    );
    const afterIntegration =
      "github.event_name == 'workflow_dispatch' || (github.event_name == 'push' && github.ref == 'refs/heads/dev')";
    const scans =
      "${{ github.event_name == 'pull_request' && github.base_ref == 'dev' && steps.sonar-pull-request-scope.outputs.scan == 'true' }}";
    expect(sonarSteps.map((step) => [step.name, step.if])).toEqual([
      [
        "Scope the SonarCloud pull-request analysis to the changed files",
        "${{ github.event_name == 'pull_request' && github.base_ref == 'dev' }}",
      ],
      ["Resolve project version for SonarCloud", scans],
      ["Restore the pinned Sonar Scanner CLI archive", scans],
      ["Download Sonar Scanner CLI", scans],
      ["Build the packages for the SonarCloud scanner", scans],
      ["SonarCloud CI-based analysis (ADR-0131 / ADR-0134)", scans],
      [
        "Verify Sonar changed-file analysis log",
        "${{ always() && steps.sonar-scan.outcome != 'skipped' && github.event_name == 'pull_request' }}",
      ],
      [
        "Verify SonarCloud Banking Grade pull-request evidence",
        "${{ always() && steps.sonar-scan.outcome != 'skipped' && github.event_name == 'pull_request' }}",
      ],
      ["Hand the merged coverage to the dev SonarCloud analysis", `\${{ ${afterIntegration} }}`],
    ]);
    expect(steps.find((step) => step.id === "sonar-scan").name).toBe(
      "SonarCloud CI-based analysis (ADR-0131 / ADR-0134)",
    );

    const stepNamed = (name) => steps.find((step) => step.name === name);
    expect(stepNamed("Scope the SonarCloud pull-request analysis to the changed files")).toEqual({
      name: "Scope the SonarCloud pull-request analysis to the changed files",
      if: "${{ github.event_name == 'pull_request' && github.base_ref == 'dev' }}",
      id: "sonar-pull-request-scope",
      env: {
        KEIKO_CI_TEST_PACKAGES: "${{ needs.change-scope.outputs.test-packages }}",
        BASE_SHA: "${{ github.event.pull_request.base.sha }}",
        HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        SONAR_TOKEN_AVAILABLE: "${{ secrets.SONAR_TOKEN != '' }}",
        // Only Dependabot and fork pull requests may lack the credential and skip.
        SONAR_TOKEN_EXPECTED:
          "${{ github.event.pull_request.head.repo.full_name == github.repository && github.event.pull_request.user.login != 'dependabot[bot]' }}",
      },
      run:
        'node scripts/sonar-pull-request-scope.mjs --base "$BASE_SHA" --head "$HEAD_SHA" ' +
        '--directory "$RUNNER_TEMP/sonar-pull-request-scope"',
    });
    // The scope reduces the merged LCOV reports, so it runs after the merges and after the check
    // that every changed production source is mapped into them, and before the scanner.
    const order = (predicate) => steps.findIndex(predicate);
    const scopeAt = order((step) => step.id === "sonar-pull-request-scope");
    expect(scopeAt).toBeGreaterThan(
      order((step) => step.run === "npm run test:coverage:packages:merge"),
    );
    expect(scopeAt).toBeGreaterThan(
      order((step) => step.run === "npm run test:coverage:scripts:merge"),
    );
    expect(scopeAt).toBeGreaterThan(
      order((step) => step.name === "Verify changed production sources are mapped into LCOV"),
    );
    expect(scopeAt).toBeLessThan(order((step) => step.id === "sonar-scan"));
    // The pull-request log is held to the warning rule only: it is deliberately not a full
    // analysis, so it must never be presented to the full-analysis proof.
    expect(stepNamed("Verify Sonar changed-file analysis log").run).toBe(
      'node scripts/check-sonar-analysis-log.mjs --log "$RUNNER_TEMP/sonar-scanner.log"',
    );
    expect(stepNamed("Verify SonarCloud Banking Grade pull-request evidence")).toMatchObject({
      env: {
        SONAR_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
        SONAR_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        SONAR_PULL_REQUEST: "${{ github.event.pull_request.number }}",
        SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}",
      },
      run: "node scripts/check-sonar-pr-quality-gate.mjs",
    });

    // #4812: the whole-project analysis of dev left CI. `coverage-sonar` hands the merged coverage
    // on, and nothing in CI scans dev or waits for its verdict.
    expect(stepNamed("Hand the merged coverage to the dev SonarCloud analysis")).toMatchObject({
      uses: expect.stringMatching(/^actions\/upload-artifact@[0-9a-f]{40}$/u),
      with: {
        name: "sonar-dev-coverage",
        "if-no-files-found": "error",
        overwrite: true,
      },
    });
    expect(
      stepNamed("Hand the merged coverage to the dev SonarCloud analysis")
        .with.path.trim()
        .split("\n"),
    ).toEqual([
      "coverage/packages/lcov.info",
      "coverage/scripts/lcov.info",
      "packages/keiko-ui/coverage/lcov.info",
    ]);
    expect(ci).not.toContain("check-sonar-main-quality-gate.mjs");
    expect(ci).not.toContain("--require-full-analysis\n");

    const rules = ciWorkflow.jobs["core-quality"].steps.find(
      (step) => step.name === "SonarJS rules on the changed files",
    );
    expect(rules).toEqual({
      name: "SonarJS rules on the changed files",
      if: "${{ github.event_name == 'pull_request' }}",
      env: { KEIKO_NEW_CODE_BASE_REF: "${{ github.event.pull_request.base.sha }}" },
      run: "npm run check:sonar-rules -- --scope=changed",
    });

    // A rule engine change is checked over every source file in its own job, beside Core quality,
    // whose bound the whole-tree analysis outlasted (#4667); the aggregate requires its success.
    const engine = ciWorkflow.jobs["sonar-rules-engine"];
    expect(engine.needs).toEqual(["verified-tree", "coverage-first"]);
    expect(engine["timeout-minutes"]).toBe(75);
    // The type-aware rules read keiko-ui's imports of the shared packages through their built
    // declarations, so the packages are built first, as Core quality's typecheck builds them.
    expect(engine.steps.at(-2)).toEqual({
      run: "npm run build:packages",
      if: "${{ github.event_name == 'pull_request' }}",
    });
    expect(engine.steps.at(-1)).toEqual({
      name: "SonarJS rules over every source file after a rule engine change",
      if: "${{ github.event_name == 'pull_request' }}",
      env: { KEIKO_NEW_CODE_BASE_REF: "${{ github.event.pull_request.base.sha }}" },
      run: "npm run check:sonar-rules -- --scope=engine",
    });
    expect(ciWorkflow.jobs.ci.needs).toContain("sonar-rules-engine");
  });

  it("runs full mutation on a daily or explicit bounded lane, never on the PR critical path", () => {
    expect(mutation).not.toContain("pull_request:");
    expect(mutation).toContain('cron: "37 15 * * *"');
    expect(mutation).toContain("workflow_dispatch:");
    expect(mutation).toContain("name: Full mutation regression");
    // The machine that ran everything was lost after 73 minutes: a part ends before that.
    expect(mutationWorkflow.jobs.mutation["timeout-minutes"]).toBeLessThan(73);
    expect(mutation).toContain("group: mutation-security-full");
    expect(mutation).toContain("cancel-in-progress: false");
    expect(mutation).toContain('node-version: "26.13.1"');
    expect(mutation).toContain("node scripts/check-runtime-toolchain.mjs --exact");
    expect(mutation).toContain("node scripts/run-security-mutation-suite.mjs --part");
    expect(mutation).toContain("node scripts/run-security-mutation-suite.mjs --verdict");
    expect(mutation).toContain("second-order mutation proof");
    expect(mutation).not.toContain("release-blocking");
    expect(mutation).not.toContain("check-mutation-scope.mjs");
    // KEIKO-0588: the mutation step now runs with continue-on-error so a failure files a
    // tracking issue (mirrors nightly-perf-evidence.yml). The lane must STILL fail — assert
    // the companion `Fail the lane after reporting` step exists and fires on the same outcome.
    expect(mutation).toContain("continue-on-error: true");
    expect(mutation).toMatch(/Fail the lane after reporting/u);
    expect(mutation).toMatch(/steps\.mutation\.outcome == 'failure'/u);
    expect(packageJson.scripts["test:mutation:security"]).toBe(
      "node scripts/run-security-mutation-suite.mjs",
    );
    expect(packageJson.scripts["check:mutation:debug-launch"]).toContain("--strict");
    expect(packageJson.scripts["check:mutation:debug-launch"]).toContain("--minimum-score 100");
    expect(packageJson.scripts["test:mutation:debug-launch-security"]).toContain(
      "stryker.debug-launch.security.conf.json",
    );

    expect(mutationScope).toContain('"--diff-filter=ACMR"');
    expect(mutationScope).toContain('"packages/keiko-server/src/editor/dap/"');
    expect(mutationScope).toContain('"packages/keiko-server/src/editor/processHardening.ts"');
  });

  it("wires mutation failure reporting and the terminal failure to the judged parts", () => {
    const { mutation: part, "mutation-quality-gate": gate } = mutationWorkflow.jobs;
    const at = (steps, matches) => {
      const index = steps.findIndex(matches);
      expect(index).toBeGreaterThan(-1);
      return index;
    };
    const installAt = at(part.steps, ({ run }) => run === "npm ci --ignore-scripts");
    const buildAt = at(part.steps, ({ run }) => run === "npm run build:packages");
    const measureAt = at(part.steps, ({ run }) => run?.includes("--part"));
    const keepAt = at(part.steps, ({ uses }) => uses?.startsWith("actions/upload-artifact@"));
    expect([installAt, buildAt, measureAt, keepAt]).toEqual(
      [installAt, buildAt, measureAt, keepAt].toSorted((left, right) => left - right),
    );
    // A part that measured nothing is red by itself, and no report may be missing in silence.
    expect(part.steps.some((step) => "continue-on-error" in step)).toBe(false);
    expect(part.steps[keepAt].with["if-no-files-found"]).toBe("error");

    // The verdict needs a machine of its own: a lost one cannot report that it was lost.
    expect(gate.needs).toBe("mutation");
    expect(gate.if).toBe("${{ !cancelled() }}");
    const fetchAt = at(gate.steps, ({ uses }) => uses?.startsWith("actions/download-artifact@"));
    const judgeAt = at(gate.steps, ({ id }) => id === "mutation");
    const reportAt = at(
      gate.steps,
      ({ name }) => name === "Report mutation failure as a tracking issue",
    );
    const failureAt = at(gate.steps, ({ name }) => name === "Fail the lane after reporting");
    expect(fetchAt).toBeLessThan(judgeAt);
    expect(judgeAt).toBeLessThan(reportAt);
    expect(reportAt).toBeLessThan(failureAt);
    expect(gate.steps[fetchAt]["continue-on-error"]).toBe(true);
    expect(gate.steps[judgeAt]["continue-on-error"]).toBe(true);
    expect(gate.steps[judgeAt].run).toContain('exit "${status}"');
    expect(gate.steps[reportAt].if).toBe("${{ steps.mutation.outcome == 'failure' }}");
    expect(gate.steps[reportAt].run).toContain("gh issue");
    expect(gate.steps[failureAt].if).toBe(gate.steps[reportAt].if);
    // The process control counts a run with this red step as missing, so its name and exit code are shared.
    const silentAt = at(gate.steps, ({ name }) => name === NO_VERDICT_STEP);
    expect([reportAt, silentAt, failureAt]).toEqual([reportAt, reportAt + 1, reportAt + 2]);
    expect(gate.steps[silentAt].if).toBe(
      `\${{ !cancelled() && steps.mutation.outcome == 'failure' && steps.mutation.outputs.status == '${String(NOT_MEASURED)}' }}`,
    );
    expect(gate.steps[silentAt].run).toContain("exit 1");
    expect(gate.steps[judgeAt].run).toContain('echo "status=${status}" >> "${GITHUB_OUTPUT}"');
    expect(gate.steps[failureAt].run).toContain("exit 1");
  });

  it("checks out complete history before validating immutable editor evidence", () => {
    const uiJob = ci.match(/ {2}ui:\n[\s\S]*$/u)?.[0];
    const checkoutStep = uiJob?.match(
      /- uses: actions\/checkout@[^\n]+\n[\s\S]*?(?=\n\s+- uses: actions\/setup-node)/u,
    )?.[0];
    expect(checkoutStep).toBeDefined();
    expect(checkoutStep).toContain("fetch-depth: 0");
    expect(uiJob).toContain("run: npm run check:perf-evidence\n");
  });

  // #4808: a dev push reuses the pull request's `ui` evidence (ADR-0178), so the release tarball
  // stage is the one place where every committed-evidence pin blocks.
  it("reports performance drift nightly and blocks the release tarball on every pin", () => {
    expect(nightlyPerfEvidence).toContain("npm run --silent check:tool-catalog-performance");
    expect(nightlyPerfEvidence).toContain("steps.tool-catalog-drift.outcome == 'failure'");
    expect(packageJson.scripts["arch:check"]).not.toContain("check:tool-catalog-performance");
    for (const script of ["prepack", "prepublishOnly"]) {
      for (const pin of [
        "npm run check:tool-catalog-performance",
        "npm run check:perf-evidence:editor",
        "npm run check:perf-evidence:workspace",
        "npm run check:perf-evidence:coding-runtime",
      ]) {
        expect(packageJson.scripts[script]).toContain(pin);
      }
    }
    // The release PR supplies the only staged archive. Its evidence gate
    // must judge every release-only performance pin before tag promotion.
    const gate = ciWorkflow.jobs.ui.steps.find(
      (step) => step.run === "node scripts/check-release-pr-evidence.mjs",
    );
    expect(gate.if).toBe("${{ github.event_name == 'pull_request' }}");
    expect(gate.env.KEIKO_PR_BASE_SHA).toBe("${{ github.event.pull_request.base.sha }}");
    const versionGate = ciWorkflow.jobs["plan-checks"].steps.find(
      (step) => step.if === "needs.change-scope.outputs.ci-plan == 'Version cut'",
    );
    expect(versionGate.run.split("\n")).toContain("node scripts/check-release-pr-evidence.mjs");
    expect(versionGate.env.KEIKO_PR_BASE_SHA).toBe(gate.env.KEIKO_PR_BASE_SHA);
    for (const pin of RELEASE_PR_CHECKS)
      expect(packageJson.scripts.prepack).toContain("npm run " + pin);
    const tagBuild = parse(
      readFileSync(resolve(root, ".github/workflows/portable-assets.yml"), "utf8"),
      { maxAliasCount: 0 },
    );
    const stage = tagBuild.jobs["stage-npm-root"];
    const producers = stage.steps.filter((step) => step.run?.includes("--stage-release-root"));
    expect(producers).toHaveLength(1);
    expect(producers[0].if).toContain("github.event_name == 'pull_request'");
    expect(tagBuild.jobs["release-files"].steps.at(-1).run).toContain("exit 1");
    const native = parse(
      readFileSync(resolve(root, ".github/workflows/npm-qualification.yml"), "utf8"),
    );
    expect(
      native.jobs["stage-npm-root"].steps.find(
        (step) =>
          step.with?.["artifact-ids"] === "${{ needs.release-files.outputs.npm-artifact-id }}",
      ).with["run-id"],
    ).toBe("${{ needs.release-files.outputs.run-id }}");
    expect(native.jobs["qualify-npm-runtime"].needs).toContain("stage-npm-root");
    expect(native.jobs["release-files"].steps.find((step) => step.id === "verify").run).toContain(
      " --verify-root ",
    );
  });

  it("checks both committed performance documents nightly without running a hosted measurement", () => {
    expect(nightlyPerfEvidence).toContain("npm run --silent check:perf-evidence --");
    expect(nightlyPerfEvidence).not.toContain("check:perf-evidence:editor --");
    expect(nightlyPerfEvidence).toContain("performance-evidence-drift:");
    expect(nightlyPerfEvidence).toContain("d12-drift:");
    expect(nightlyPerfEvidence).toContain("Performance evidence versus");
  });

  // #3453: the native coding-runtime evidence harness imports a validator from the BUILT contracts
  // package, and this lane installed with `--ignore-scripts` and never built. The step died on
  // ERR_MODULE_NOT_FOUND before checking anything, and the lane filed its generic "evidence drift"
  // issue for what was actually a missing build -- three nights running. Order is the assertion:
  // a build that ran after the check would be just as useless as none.
  it("builds the packages its evidence harness imports before checking them", () => {
    const steps = nightlyPerfEvidenceWorkflow.jobs["detect-drift"].steps;
    const installAt = steps.findIndex((step) => step.run === "npm ci --ignore-scripts");
    const buildAt = steps.findIndex((step) => step.run === "npm run build:packages");
    const codingDriftAt = steps.findIndex((step) => step.id === "coding-drift");

    expect(installAt).toBeGreaterThanOrEqual(0);
    expect(codingDriftAt).toBeGreaterThanOrEqual(0);
    expect(buildAt).toBeGreaterThan(installAt);
    expect(codingDriftAt).toBeGreaterThan(buildAt);
  });

  it("does not represent migration-era design equivalence evidence as a standing gate", () => {
    expect(visualRegression).toContain("All twelve browser equivalence harnesses");
    expect(visualRegression).toContain("not standing CI or pull-request gates");
  });

  it("keeps functional UI checks blocking and moves hosted performance to post-merge evidence", () => {
    const uiJob = ci.match(/ {2}ui:\n[\s\S]*$/u)?.[0];
    const evidenceStep = uiJob?.match(
      /- name: Build internal packages[\s\S]*?(?=\n\s+- name: Security audit UI dependencies)/u,
    )?.[0];
    const performanceStep = uiJob?.match(
      /- name: Refresh workspace performance evidence\n[\s\S]*?(?=\n\s+- name: Performance evidence freshness)/u,
    )?.[0];
    const freshnessStep = uiJob?.match(
      /- name: Performance evidence freshness \+ budget gate\n[\s\S]*?(?=\n\s+# The packaged payload and its \/api\/health smoke)/u,
    )?.[0];
    expect(uiJob).toBeDefined();
    expect(uiJob).toContain("Release smoke E2E");
    // Issue #2705 / ADR-0158 D4: the two jsdom coverage steps this job used to own were the second,
    // discarded execution of a suite `coverage-ui` already measures for the whole lane. Their
    // enforcement is asserted at its new home in the block below; here the pin is inverted, so the
    // duplicate execution cannot quietly come back.
    expect(uiJob).not.toContain("npm run test:coverage:ui");
    expect(uiJob).not.toContain("npm run check:coverage");
    // ADR-0139 D7: hosted workspace-perf refresh and the freshness gate run post-merge only
    // (push/dispatch), while the immutable editor D12 evidence is validated on PRs and merge groups.
    expect(performanceStep).toContain(
      "if: ${{ github.event_name == 'push' || github.event_name == 'workflow_dispatch' }}",
    );
    expect(performanceStep).not.toContain("npm run test:e2e:editor-perf");
    expect(performanceStep).not.toContain("rm -f docs/release/1209-perf-evidence.json");
    expect(performanceStep).toContain("rm -f docs/release/1580-workspace-perf-evidence.json");
    expect(performanceStep).toContain("npm run test:e2e:workspace-perf");
    // #4808: no committed-evidence pin runs in this job before its functional checks; prepack
    // blocks the release on all four instead.
    expect(evidenceStep).not.toContain("check:tool-catalog-performance");
    expect(evidenceStep).not.toContain("check:perf-evidence:");
    expect(freshnessStep).toContain(
      "if: ${{ github.event_name == 'push' || github.event_name == 'workflow_dispatch' }}",
    );
    expect(freshnessStep).toContain("Upload redacted performance evidence");
    expect(freshnessStep).not.toContain("always()");
    expect(freshnessStep).toContain("docs/release/1209-perf-evidence.json");
    expect(freshnessStep).toContain("docs/release/1580-workspace-perf-evidence.json");
    expect(freshnessStep).toContain("if-no-files-found: warn");
    expect(freshnessStep.indexOf("npm run check:perf-evidence")).toBeLessThan(
      freshnessStep.indexOf("Upload redacted performance evidence"),
    );
  });

  // #4812 (owner decision 2026-12-17) and #4947: the whole-project analysis of dev is a signal, not
  // a gate. It runs once a night, never after a merge, so no merge and no release waits for it.
  it("analyzes dev once a night, never after a merge", () => {
    expect(sonarDevWorkflow.on).toEqual({
      schedule: [{ cron: expect.stringMatching(/^\d+ \d+ \* \* \*$/u) }],
      workflow_dispatch: null,
    });
    expect(sonarDevWorkflow.permissions).toEqual({});
    const job = sonarDevWorkflow.jobs.analyze;
    const gate = sonarDevWorkflow.jobs.coverage;
    expect(job.needs).toBe("coverage");
    expect(gate.permissions).toEqual({ actions: "read" });
    expect(gate.if).toBe("github.ref == 'refs/heads/dev'");
    // The job holding the Sonar token repeats the guard itself, never only through `needs`.
    expect(job.if).toBe("needs.coverage.outputs.run-id != '' && github.ref == 'refs/heads/dev'");
    expect(job.permissions).toEqual({ actions: "read", contents: "read" });
    expect(sonarDevWorkflow.concurrency).toEqual({
      group: "sonar-dev-analysis",
      "cancel-in-progress": false,
    });
    const find = gate.steps[0].run;
    // Only this repository's green dev runs of ci.yml lend their coverage and their commit.
    expect(find).toContain('.workflow_run.head_branch == "dev"');
    expect(find).toContain(".workflow_run.head_repository_id");
    expect(find).toContain('".github/workflows/ci.yml push success"');
    expect(find).toContain('".github/workflows/ci.yml workflow_dispatch success"');
    // The newest commit, not the newest upload, and a re-run never skips.
    expect(find).toContain("sort_by(.workflow_run.id) | reverse");
    expect(find).toContain(
      '[ "$last" = "success" ] && [ "$open" = "0" ] && [ "$GITHUB_RUN_ATTEMPT" = "1" ]',
    );
    const steps = job.steps;
    const checkout = steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    // The commit of the run that measured the coverage, so both describe one tree.
    expect(checkout.with).toEqual({
      "fetch-depth": 0,
      "persist-credentials": false,
      ref: "${{ needs.coverage.outputs.sha }}",
    });
    expect(sonarDev).not.toContain("github.event.workflow_run");
    const stepNamed = (name) => steps.find((step) => step.name === name);
    expect(stepNamed("Download the coverage the CI run merged").with).toMatchObject({
      "run-id": "${{ needs.coverage.outputs.run-id }}",
      name: "sonar-dev-coverage",
    });
    const order = (name) => steps.findIndex((step) => step.name === name);
    expect(order("Require every merged coverage report")).toBeGreaterThan(
      order("Download the coverage the CI run merged"),
    );
    expect(order("SonarCloud whole-project analysis (ADR-0131 / ADR-0134)")).toBeGreaterThan(
      order("Verify governed Sonar analysis scope"),
    );
    // The whole-project analysis carries no changed-file scope.
    expect(stepNamed("SonarCloud whole-project analysis (ADR-0131 / ADR-0134)").run).not.toContain(
      "sonar.inclusions",
    );
    expect(stepNamed("Verify SonarCloud Banking Grade dev evidence")).toEqual({
      name: "Verify SonarCloud Banking Grade dev evidence",
      if: "${{ always() && steps.sonar-scan.outcome != 'skipped' }}",
      env: {
        SONAR_HEAD_SHA: "${{ needs.coverage.outputs.sha }}",
        SONAR_TOKEN: "${{ secrets.SONAR_TOKEN }}",
      },
      run: "node scripts/check-sonar-main-quality-gate.mjs",
    });
    // Amendment 2026-12-05: the pull-request evidence is read after the scan that produced it.
    const scanner = ci.indexOf("SonarCloud CI-based analysis");
    expect(scanner).toBeGreaterThan(-1);
    expect(ci.indexOf("Verify SonarCloud Banking Grade pull-request evidence")).toBeGreaterThan(
      scanner,
    );
    expect(ci).toContain("Verify changed production sources are mapped into LCOV");
    // A dispatched run, the nightly control started by hand included, measures one commit too: `dev`
    // can move while it runs.
    expect(ci).not.toMatch(/ref: .*'dev'/u);
  });

  it("binds every full-tree quality lane to the same immutable merge candidate", () => {
    const candidateJobs = [
      "core-quality",
      "repository-lint",
      "coverage-packages",
      "coverage-ui",
      "coverage-scripts",
      "coverage-sonar",
      "build-scan-sbom-smoke",
      "cross-platform-smoke",
      "firefox-smoke",
      "webkit-smoke",
      "ui",
      "ui-journeys",
    ];

    for (const jobName of candidateJobs) {
      const job = ciWorkflow.jobs[jobName];
      const steps = job.steps;
      const checkoutAt = steps.findIndex((step) => step.uses?.startsWith("actions/checkout@"));
      const setupNodeAt = steps.findIndex((step) => step.uses?.startsWith("actions/setup-node@"));
      const candidateCheckAt = steps.findIndex(
        (step) => step.name === "Verify pull-request merge candidate consistency",
      );
      const checkout = steps[checkoutAt];
      const candidateCheck = steps[candidateCheckAt];

      if (jobName === "cross-platform-smoke") {
        expect(job["timeout-minutes"]).toBe("${{ startsWith(matrix.os, 'windows') && 105 || 75 }}");
      } else {
        expect(job["timeout-minutes"], `${jobName} must have a bounded timeout`).toBeGreaterThan(0);
      }
      expect(checkout, `${jobName} checkout must exist`).toBeDefined();
      expect(checkout.with.ref, `${jobName} must pin the run revision`).toBe("${{ github.sha }}");
      // A coverage job our Mac proved runs nothing of the candidate but the restore, whose files are
      // bound to the tree by a signed statement; without them it verifies and measures as always.
      const provable = ["coverage-packages", "coverage-ui", "coverage-scripts"].includes(jobName);
      const unproven = provable ? "steps.mac-proof.outputs.restored != 'true' && " : "";
      // The macOS smoke leg our Mac proved runs nothing of the candidate at all.
      const proven = jobName === "cross-platform-smoke" ? "env.OURS != 'true' && " : unproven;
      expect(candidateCheck, `${jobName} must verify its candidate`).toMatchObject({
        if: `\${{ ${proven}github.event_name == 'pull_request' }}`,
        env: {
          KEIKO_CANDIDATE_BASE_SHA: "${{ github.event.pull_request.base.sha }}",
          KEIKO_CANDIDATE_HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        },
        run: "node scripts/check-ci-merge-candidate.mjs",
      });
      expect(setupNodeAt, `${jobName} must set up the trusted action runtime`).toBeGreaterThan(
        checkoutAt,
      );
      expect(
        candidateCheckAt,
        `${jobName} must verify before another action or candidate command runs`,
      ).toBe(setupNodeAt + (provable ? 3 : 1));
      if (provable) {
        expect(steps.slice(setupNodeAt + 1, candidateCheckAt).map((step) => step.name)).toEqual([
          "Restore what our Mac measured",
          "Fetch the history after a failed restore",
        ]);
      }
      expect(steps.some((step) => step.name === "Verify candidate tree remains immutable")).toBe(
        false,
      );
    }

    const sonarEvidence = sonarDevWorkflow.jobs.analyze.steps.find(
      (step) => step.name === "Verify Sonar full-analysis evidence",
    );
    expect(sonarEvidence).toMatchObject({
      if: "${{ always() && steps.sonar-scan.outcome != 'skipped' }}",
      run:
        'node scripts/check-sonar-analysis-log.mjs --log "$RUNNER_TEMP/sonar-scanner.log" ' +
        "--require-full-analysis --require-runner-memory-budget " +
        `--runner-swap-mb "$(awk '/^SwapTotal:/ { print int($2 / 1024) }' /proc/meminfo)"`,
    });
    expect(ci).not.toContain("oscharko-dev/Keiko/.github/actions/verify-");
    // Strengthened 2026-12-11: three 45-minute attempts plus backoff and setup must fit the job.
    expect(ciWorkflow.jobs["coverage-sonar"]["timeout-minutes"]).toBe(150);
    expect(sonarDevWorkflow.jobs.analyze["timeout-minutes"]).toBe(150);
    expect(ci).toContain('timeout --kill-after=60s 45m "$SONAR_SCANNER_HOME/bin/sonar-scanner"');
    expect(sonarDev).toContain('timeout --kill-after=60s 45m "$scanner_home/bin/sonar-scanner"');
    expect(sonarDev).toContain('if [ "$scanner_status" -eq 124 ]; then');
    expect(ci).toContain('if [ "$scanner_status" -eq 124 ]; then');
  });

  it("isolates local rule analysis from mutable coverage while retaining CI coverage inputs", () => {
    // The scanner invocation starts at the compose `run --rm --no-deps` call that carries the token.
    // A moved or reworded line must fail here, never turn into an empty or wrong slice.
    const start = localSonar.indexOf(
      'KEIKO_LOCAL_SONAR_TOKEN="${token}" "${compose[@]}" run --rm --no-deps',
    );
    const end = localSonar.indexOf("# SonarQube Community carries no shell analyzer");
    expect(start, "the local scanner invocation was not found").toBeGreaterThanOrEqual(0);
    expect(end, "the end of the scanner invocation was not found").toBeGreaterThan(start);
    const scannerInvocation = localSonar.slice(start, end);
    expect(scannerInvocation).toContain('-Dsonar.javascript.lcov.reportPaths=""');
    const properties = readFileSync(resolve(root, "sonar-project.properties"), "utf8");
    expect(properties).toMatch(/^sonar\.javascript\.lcov\.reportPaths=.+$/mu);
  });

  it("isolates local Sonar state by repository and selectable loopback port", () => {
    expect(localSonar).toContain('sonar_port="${KEIKO_LOCAL_SONAR_PORT:-9234}"');
    expect(localSonar).toContain("--path-format=absolute --git-common-dir");
    expect(localSonar).toContain(
      'compose_project="${COMPOSE_PROJECT_NAME:-keiko-sonar-${repository_id}-${sonar_port}}"',
    );
    expect(localSonar).toContain(
      'credentials="${git_common_dir}/keiko-local-sonar-${instance_id}"',
    );
    expect(localSonar).toContain('--stop) action="stop"');
    expect(localSonar).toContain(
      'git -C "${repo_root}" diff -z --name-only --diff-filter=ACMR HEAD',
    );
    expect(localSonar).toContain('git -C "${repo_root}" ls-files -z --others --exclude-standard');
    expect(localSonar).toContain("--needs-full-scan");
    // The analyzer heap defaults to 4608 MiB (never the old 4096) and reaches the scanner through the
    // validated override (PR #3678).
    expect(localSonar).not.toMatch(/node\.maxspace=4096|NODE_MAXSPACE:-4096/u);
    expect(localSonar).toContain('node_maxspace="${KEIKO_LOCAL_SONAR_NODE_MAXSPACE:-4608}"');
    expect(localSonar).toContain('-Dsonar.javascript.node.maxspace="${node_maxspace}"');
    expect(localSonar).toContain("--partition-inclusions");
    expect(localSonar).toContain(
      '"-Dsonar.inclusions=${source_inclusions:-${empty_source_inclusion}}"',
    );
    expect(localSonar).toContain(
      '"-Dsonar.test.inclusions=${test_inclusions:-${empty_test_inclusion}}"',
    );
    expect(localSonar).toContain(
      'empty_source_inclusion=".keiko/local-sonar-empty-source-${checkout_id}"',
    );
    expect(localSonar).toContain(
      'empty_test_inclusion=".keiko/local-sonar-empty-test-${checkout_id}"',
    );
    expect(localSonar).not.toContain('"-Dsonar.test.inclusions=${inclusions}"');
    // `--no-deps` keeps the scanner on the already verified server; the optional node_modules volume
    // arguments sit between that flag and the service name.
    expect(localSonar).toMatch(/"\$\{compose\[@\]\}" run --rm --no-deps \\\n[^\n]*scanner \\\n/u);
    expect(localSonar).not.toContain('"${compose[@]}" run --rm scanner');
    expect(localSonarCompose).toContain('"127.0.0.1:${KEIKO_LOCAL_SONAR_PORT:-9234}:9000"');
    expect(localSonarCompose).toContain('SONAR_SCANNER_OPTS: "-Xmx768m"');
    expect(packageJson.scripts["gates:sonar:stop"]).toBe("./docker/gates/run-sonar.sh --stop");
  });

  it("keeps the changed-file verdict when a dynamic [capsuleId] route needs a full scan", () => {
    const unsafePathFallback = localSonar.match(
      /elif \[\[ "\$\{unsafe_path\}" == "yes" \]\]; then[\s\S]*?\n {2}else/u,
    )?.[0];

    expect(localSonar).toContain('readonly changed_scope="changed"');
    expect(localSonar).toContain('analysis_scope="${changed_scope}"');
    expect(localSonar).toContain('report_scope="${changed_scope}"');
    expect(localSonar).toContain('analysis_scope="all"');
    expect(localSonar).toContain(
      'KEIKO_SONAR_SCOPE="${report_scope}" KEIKO_SONAR_CHANGED_JSON="${changed_json}"',
    );
    expect(localSonar).toContain("analysis covers the whole project; verdict remains filtered to");
    expect(localSonar).toContain(
      'if [[ "${report_scope}" == "${changed_scope}" && "${changed_count}" != "0" ]]',
    );
    expect(localSonar).toContain('while IFS= read -r -d "" file');
    expect(unsafePathFallback).toContain('analysis_scope="all"');
    expect(unsafePathFallback).not.toContain('report_scope="all"');
  });

  // #2360 capped SONAR_SCANNER_OPTS, which sizes only the CLI bootstrapper; the provisioned engine
  // JVM stayed at a quarter of the runner and the runner was lost mid-scan (#4481). Pin the engine
  // cap itself and the log check that proves both heaps fit the runner on every analysis.
  it("caps the scanner engine JVM and proves the runner memory budget (#2360, #4481)", () => {
    for (const workflow of [ci, sonarDev]) {
      const scanAt = workflow.search(/- name: SonarCloud (CI-based|whole-project) analysis/u);
      const scanStep = workflow.slice(scanAt, workflow.indexOf("- name:", scanAt + 1));
      expect(scanStep).toMatch(/^\s+SONAR_SCANNER_OPTS: "-Xmx512m"$/mu);
      expect(scanStep).toMatch(/^\s+SONAR_SCANNER_JAVA_OPTS: "-Xmx6144m"$/mu);
      expect(scanStep).toMatch(/^\s+sudo swapon \/sonar-extra\.swap$/mu);
    }
    const verifyAt = sonarDev.indexOf("- name: Verify Sonar full-analysis evidence");
    const verifyStep = sonarDev.slice(verifyAt, sonarDev.indexOf("- name:", verifyAt + 1));
    expect(verifyStep).toContain("--require-full-analysis");
    expect(verifyStep).toContain("--require-runner-memory-budget");
    expect(verifyStep).toContain("--runner-swap-mb");
    expect(localSonarCompose).toContain(
      'SONAR_SCANNER_JAVA_OPTS: "${KEIKO_LOCAL_SONAR_ENGINE_JAVA_OPTS:--Xmx2048m}"',
    );
  });

  // The selector is executed with a stand-in GitHub: which run lends its coverage, and whether an
  // unchanged commit is analyzed again (#4947).
  describe.skipIf(process.platform === "win32")("the nightly analysis picks its input", () => {
    const find = sonarDevWorkflow.jobs.coverage.steps[0].run;
    const artifact = (id, extra = {}) => ({
      expired: false,
      workflow_run: { id, head_sha: `sha-${id}`, head_branch: "dev", head_repository_id: 7 },
      ...extra,
    });
    const ci = (conclusion) => ({
      path: ".github/workflows/ci.yml",
      event: "push",
      conclusion,
    });
    const answers = (artifacts, runs, nights) => ({
      "actions/artifacts": { artifacts },
      ...Object.fromEntries(Object.entries(runs).map(([id, run]) => [`actions/runs/${id}`, run])),
      "actions/workflows": { workflow_runs: nights },
    });
    const select = (world, analyzed = "", open = "0") => {
      const temp = mkdtempSync(join(tmpdir(), "keiko-sonar-select-"));
      try {
        writeFileSync(join(temp, "world.json"), JSON.stringify(world));
        // `gh api <path> --jq <filter>`: the answer of the longest matching path, filtered by jq.
        const gh = `gh() { local key; key="$(jq -r --arg url "$2" '[keys[] | select(. as $k | $url | contains($k))] | max_by(length)' "$W")"; jq --arg key "$key" '.[$key]' "$W" | jq -r "$4"; }`;
        const curl = `curl() { case "\${!#}" in *issues/search*) printf '{"total":%s}' "$OPEN" ;; *) printf '{"analyses":[{"revision":"%s"}]}' "$ANALYZED" ;; esac; }`;
        const output = join(temp, "output");
        writeFileSync(output, "");
        const ran = spawnSync("bash", ["-c", `${gh}\n${curl}\n${find}`], {
          encoding: "utf8",
          env: {
            ...process.env,
            W: join(temp, "world.json"),
            ANALYZED: analyzed,
            OPEN: open,
            GITHUB_OUTPUT: output,
            GITHUB_REPOSITORY: "o/r",
            GITHUB_RUN_ATTEMPT: "1",
            REPOSITORY_ID: "7",
          },
        });
        return { status: ran.status, output: readFileSync(output, "utf8") };
      } finally {
        rmSync(temp, { force: true, recursive: true });
      }
    };
    const night = (conclusion, updated_at) => ({ conclusion, updated_at });
    const eligible = answers(
      [
        artifact(9, { expired: true }),
        artifact(8, {
          workflow_run: { id: 8, head_sha: "x", head_branch: "other", head_repository_id: 7 },
        }),
        artifact(6),
        artifact(5),
      ],
      // Runs 9 and 8 are green: only the expiry and the branch may rule their coverage out.
      { 9: ci("success"), 8: ci("success"), 6: ci("failure"), 5: ci("success") },
      [night("success", "2026-01-02T00:00:00Z")],
    );

    it("takes the newest green dev run whose coverage is still there", () => {
      expect(select(eligible)).toEqual({ status: 0, output: "run-id=5\nsha=sha-5\n" });
    });

    it("fails without an eligible run", () => {
      expect(select(answers([artifact(6)], { 6: ci("failure") }, [])).status).toBe(1);
    });

    it("skips an analyzed commit only while the run that ended last is green", () => {
      expect(select(eligible, "sha-5")).toEqual({ status: 0, output: "" });
      // Created before the green night, run again and red afterwards: listed second, ended last.
      const again = {
        ...eligible,
        "actions/workflows": {
          workflow_runs: [
            night("success", "2026-01-02T00:00:00Z"),
            night("failure", "2026-01-03T00:00:00Z"),
          ],
        },
      };
      expect(select(again, "sha-5").output).toBe("run-id=5\nsha=sha-5\n");
    });

    it("analyzes an unchanged commit again while dev has an open issue or no readable count", () => {
      for (const open of ["1", "null"]) {
        expect(select(eligible, "sha-5", open).output).toBe("run-id=5\nsha=sha-5\n");
      }
    });
  });

  // ADR-0131 amendment 2026-12-05: the changed-file scope is the only thing that keeps a
  // pull-request analysis from being the whole-project scan the 2026-11-21 amendment removed. The
  // guard is executed, not read: a missing, empty or foreign scope file must stop the step.
  describe("the pull-request scan refuses to run without its changed-file scope", () => {
    const scanRun = ciWorkflow.jobs["coverage-sonar"].steps.find(
      (step) => step.id === "sonar-scan",
    ).run;
    const guard = scanRun.slice(scanRun.indexOf("scope_args=()"), scanRun.indexOf("# ADR-0139 D6"));
    const runGuard = (eventName, scopeLines) => {
      const temp = mkdtempSync(join(tmpdir(), "keiko-sonar-scope-guard-"));
      try {
        if (scopeLines !== undefined) {
          mkdirSync(join(temp, "sonar-pull-request-scope"));
          writeFileSync(
            join(temp, "sonar-pull-request-scope", "scanner.args"),
            scopeLines.map((line) => `${line}\n`).join(""),
          );
        }
        return spawnSync(
          "bash",
          ["-eo", "pipefail", "-c", `${guard}\nprintf '<%s>' "\${scope_args[@]:-none}"`],
          {
            encoding: "utf8",
            env: { ...process.env, GITHUB_EVENT_NAME: eventName, RUNNER_TEMP: temp },
          },
        );
      } finally {
        rmSync(temp, { force: true, recursive: true });
      }
    };

    it("cuts the guard out of the scan step before the scanner starts", () => {
      expect(guard).toContain('if [ "$GITHUB_EVENT_NAME" = "pull_request" ]; then');
      expect(scanRun.indexOf("scope_args=()")).toBeLessThan(scanRun.indexOf('sonar-scanner"'));
      expect(scanRun).toContain('${scope_args[@]+"${scope_args[@]}"} \\\n');
    });

    it.each([
      ["no scope file", undefined],
      ["an empty scope file", []],
      ["a scope without changed-file inclusions", ["-Dsonar.typescript.tsconfigPaths=a.json"]],
      ["an empty inclusion list", ["-Dsonar.inclusions="]],
    ])("stops a pull-request scan with %s", (_label, scopeLines) => {
      const result = runGuard("pull_request", scopeLines);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("refusing a whole-project scan");
      expect(result.stdout).not.toContain("<");
    });

    it("hands the scanner every scope argument unsplit on a pull request", () => {
      const result = runGuard("pull_request", [
        "-Dsonar.inclusions=src/a file.ts,src/b.ts",
        "-Dsonar.test.inclusions=.keiko/sonar-pull-request-empty-test-0123456789ab",
      ]);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(
        "<-Dsonar.inclusions=src/a file.ts,src/b.ts>" +
          "<-Dsonar.test.inclusions=.keiko/sonar-pull-request-empty-test-0123456789ab>",
      );
    });

    it("adds no scope to the full analysis of dev, even when a scope file is present", () => {
      const result = runGuard("push", ["-Dsonar.inclusions=src/a.ts"]);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("<none>");
    });
  });

  it("keeps scanner files, logs, and working data outside the repository", () => {
    for (const workflow of [ci, sonarDev]) {
      expect(workflow).toContain('scanner_zip="$RUNNER_TEMP/sonar-scanner-cli.zip"');
      expect(workflow).toContain("$RUNNER_TEMP/sonar-scanner-8.1.0.6389-linux-x64");
      expect(workflow).toContain('-Dsonar.projectBaseDir="$GITHUB_WORKSPACE"');
      expect(workflow).toContain('-Dsonar.working.directory="$RUNNER_TEMP/sonar-work"');
      expect(workflow).toContain('-Dsonar.scm.revision="${SONAR_HEAD_SHA}"');
      expect(workflow).toContain("-Dsonar.analysisCache.enabled=false");
      expect(workflow).toContain("-Dsonar.sensor.cache.enable=false");
      expect(workflow).toContain('tee "$RUNNER_TEMP/sonar-scanner.log"');
      expect(workflow).toContain("scanner_status=${PIPESTATUS[0]}");
      expect(workflow).toContain('exit "$scanner_status"');
      expect(workflow).toContain("node scripts/check-sonar-analysis-log.mjs");
      expect(workflow).toContain('--log "$RUNNER_TEMP/sonar-scanner.log"');
      expect(workflow).not.toContain("SONAR_SCANNER_STATUS:");
    }
    // Pin the pull-request analysis revision to the head so the merge-ref checkout does not trip
    // the SonarCloud "detected as changed but without having changed lines" SCM warning.
    expect(ci).toContain("SONAR_HEAD_SHA: ${{ github.event.pull_request.head.sha }}");
    // The dev analysis names the commit it checked out: the head of the green run it takes the
    // coverage from.
    expect(sonarDev).toContain("SONAR_HEAD_SHA: ${{ needs.coverage.outputs.sha }}");
    expect(sonarDev).toContain("--require-full-analysis");
  });

  // A SonarCloud outage answered the report upload with "503 Service Temporarily Unavailable",
  // while the retry allowlist matched only the adjacent-word "Service Unavailable". The loop broke
  // and a vendor outage failed the whole dev lane closed - the exact class ADR-0139 D6 exists to
  // absorb. Pin the BEHAVIOUR against the wording that actually took dev down, not its spelling.
  it("retries the vendor 503 wording that failed dev closed, and never a quality-gate verdict", () => {
    const allowlist = /if ! grep -qE "([^"]+)" "\$RUNNER_TEMP\/sonar-scanner\.log"/u.exec(ci)?.[1];
    expect(typeof allowlist).toBe("string");
    // The dev analysis retries exactly the same classes (#4812).
    expect(/if ! grep -qE "([^"]+)" "\$RUNNER_TEMP\/sonar-scanner\.log"/u.exec(sonarDev)?.[1]).toBe(
      allowlist,
    );
    const retryable = new RegExp(allowlist, "u");

    expect(
      retryable.test(
        "Failed to upload report - HTTP code 503: 503 Service Temporarily Unavailable",
      ),
    ).toBe(true);
    expect(retryable.test("503 Service Unavailable")).toBe(true);
    expect(retryable.test("ERROR: Quality Gate check timeout exceeded")).toBe(true);
    // The two lines that failed dev closed on 2026-11-27 and 2026-12-04 with a clean analysis.
    expect(
      retryable.test(
        "WARN  Failed to send the architecture analysis report: POST https://api.sonarcloud.io/architecture/analysis failed with HTTP 500: Internal Server error",
      ),
    ).toBe(true);
    expect(retryable.test("Caused by: java.net.http.HttpTimeoutException: request timed out")).toBe(
      true,
    );

    // A genuine verdict must never be retried into a green run.
    expect(retryable.test("QUALITY GATE STATUS: FAILED")).toBe(false);
    expect(retryable.test("You are not authorized to run analysis")).toBe(false);
    // Running out of heap repeats on every attempt; it is a sizing defect, not a vendor outage.
    expect(
      retryable.test(
        "ERROR The analysis will stop due to the Node.js process running out of memory (heap size limit 10432 MB)",
      ),
    ).toBe(false);
  });

  // Issue #2704 / ADR-0157 moved the three coverage suites into their own jobs, so `coverage-sonar`
  // finalizes them and necessarily declares `needs:`. What ADR-0131 D1 actually protects — Sonar
  // never queuing behind the unrelated package, retrieval, editor and architecture gates — is now
  // asserted directly instead of through the proxy "this job has no dependencies at all".
  it("keeps Sonar off the unrelated gate queue and fails closed on every coverage suite", () => {
    // Sliced to the next top-level key, not to `ci:` by name: a job inserted between the two
    // would otherwise be pulled into this block and the ordering assertions would hold over it.
    const coverageJob = ci.match(/ {2}coverage-sonar:\n[\s\S]*?(?=\n {2}\S)/u)?.[0];
    expect(coverageJob).toBeDefined();
    // Set equality, not a denylist: a job added to this `needs:` later must fail here rather than
    // slip through because nobody thought to enumerate it.
    const declaredNeeds = (coverageJob.match(/\n {4}needs:\n((?: {6}- \S+\n)+)/u)?.[1] ?? "")
      .split("\n")
      .map((line) => line.replace(/^ {6}- /u, "").trim())
      .filter(Boolean)
      .sort();
    // ADR-0178 adds `verified-tree`, and the invariant this pin protects is unchanged: Sonar still
    // queues behind nothing but its own three coverage suites. `verified-tree` is not a gate — it is
    // the ~20-second resolver that answers whether this exact tree was already proven, and the job
    // cannot read `needs.verified-tree.outputs` without declaring it. Set equality is kept so the
    // NEXT addition still has to be justified here rather than slipping through.
    expect(declaredNeeds).toEqual([
      "change-scope",
      "coverage-packages",
      "coverage-scripts",
      "coverage-ui",
      "verified-tree",
    ]);
    // !cancelled() plus an explicit per-suite success check: failure, cancelled AND skipped must all
    // turn this context red, so a silently skipped shard can never pass it with a suite unexecuted.
    // ADR-0157: `!cancelled()` runs this job after a failed need exactly as `always()` did, and
    // unlike `always()` it lets the cancellation of a superseded run stop it. The reuse guard is
    // pinned alongside it, exactly, so that neither the status function nor the guard can be
    // altered without failing here.
    // ADR-0178 D1 amendment (2026-09-25): on a push to `dev` the analysis runs even for a proven
    // tree, so SonarCloud's branch history keeps moving. The clause is pinned exactly together with
    // `!cancelled()` and the guard, so none of the three can be altered without failing here.
    expect(coverageJob).toContain(
      "if: ${{ !contains(needs.verified-tree.outputs.ci-out, ',coverage-sonar,') && !cancelled() && (github.event_name != 'pull_request' || github.event.pull_request.state == 'open') && (!contains(needs.verified-tree.outputs.proven-gates, ',coverage-sonar,') || (github.event_name == 'push' && github.ref == 'refs/heads/dev')) && needs.verified-tree.outputs.hotfix-lane != 'true' && needs.verified-tree.outputs.measurements-only != 'true' }}",
    );
    expect(coverageJob).toContain('if [ "${entry#*:}" != "$expected" ]');
    expect(coverageJob).toContain("needs.coverage-packages.result");
    expect(coverageJob).toContain("needs.coverage-scripts.result");
    expect(coverageJob).toContain("needs.coverage-ui.result");
    // Reassembly must precede every evaluation: a per-file floor read off a shard-local summary
    // under-reports.
    // Issue #2705 / ADR-0158 D4: with the `ui` job's duplicate execution removed, this download is
    // the ONLY way keiko-ui's summary reaches the ratchet, the strict 88 release target and Sonar.
    // If it is dropped, the consolidated evaluation loses its keiko-ui input entirely.
    expect(coverageJob).toContain("Download keiko-ui coverage evidence");
    const mergeAt = coverageJob.indexOf("npm run test:coverage:packages:merge");
    const judgeAt = coverageJob.indexOf("npm run check:coverage:quality");
    const scanAt = coverageJob.indexOf("SonarCloud CI-based analysis");
    expect(mergeAt).toBeGreaterThan(-1);
    expect(judgeAt).toBeGreaterThan(mergeAt);
    expect(scanAt).toBeGreaterThan(mergeAt);
  });

  it("keeps every package shard, its command and the complete-blob guard aligned", () => {
    const job = ciWorkflow.jobs["coverage-packages"];
    const shards = job.strategy.matrix.shard;
    const measure = job.steps.find((step) => step.name === "Measure package coverage shard");
    const guard = ciWorkflow.jobs["coverage-sonar"].steps.find(
      (step) => step.name === "Verify every package coverage shard delivered its evidence",
    );
    expect(shards).toEqual(Array.from({ length: shards.length }, (_, index) => index + 1));
    expect(job.name).toBe(`Coverage shard (packages \${{ matrix.shard }}/${shards.length})`);
    expect(measure.run).toContain(`--shard=\${{ matrix.shard }}/${shards.length} `);
    expect(guard.run).toMatch(new RegExp(`^expected=${shards.length}$`, "mu"));
    expect(job["timeout-minutes"]).toBe(45);
    expect(job.strategy["fail-fast"]).toBe(false);
    expect(measure.env.NODE_OPTIONS).toBe("--max-old-space-size=3072");
  });

  it.each(["empty", "missing", "complete", "extra"])(
    "runs the actual package shard evidence guard against a %s blob set",
    (kind) => {
      const shards = ciWorkflow.jobs["coverage-packages"].strategy.matrix.shard;
      const guard = ciWorkflow.jobs["coverage-sonar"].steps.find(
        (step) => step.name === "Verify every package coverage shard delivered its evidence",
      );
      const counts = {
        empty: 0,
        missing: shards.length - 1,
        complete: shards.length,
        extra: shards.length + 1,
      };
      const scratch = mkdtempSync(join(tmpdir(), "keiko-coverage-shards-"));
      try {
        const reports = join(scratch, ".vitest-reports");
        mkdirSync(reports);
        for (let index = 1; index <= counts[kind]; index += 1) {
          writeFileSync(join(reports, `blob-${index}-${shards.length}.json`), "{}");
        }
        const result = spawnSync("bash", ["-euo", "pipefail", "-c", guard.run], {
          cwd: scratch,
          encoding: "utf8",
        });
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(kind === "complete" ? 0 : 1);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  // #4288: the whole `scripts/__tests__` suite ran in ONE 30-minute job and was cancelled at the
  // limit (about 2475 s of test time plus about 4 min of setup). It is sharded exactly like the
  // package suite, and the timeout is NOT raised: the shards buy distance to the unchanged limit.
  describe("script coverage shards (#4288)", () => {
    const SCRIPT_SHARDS = 3;
    const job = ciWorkflow.jobs["coverage-scripts"];
    const sonarSteps = ciWorkflow.jobs["coverage-sonar"].steps;
    const stepNamed = (name) => sonarSteps.find((step) => step.name === name);
    const guardName = "Verify every script coverage shard delivered its evidence";

    it("splits the suite across a three-shard matrix without raising the 30-minute limit", () => {
      expect(job.strategy["fail-fast"]).toBe(false);
      expect(job.strategy.matrix.shard).toEqual([1, 2, 3]);
      expect(job.name).toBe(`Coverage shard (scripts \${{ matrix.shard }}/${SCRIPT_SHARDS})`);
      expect(job["timeout-minutes"]).toBe(30);
      const measure = job.steps.find((step) => step.name === "Measure script coverage shard");
      expect(measure.run).toBe(
        `npm run test:coverage:scripts:shard -- --shard=\${{ matrix.shard }}/${SCRIPT_SHARDS} --reporter=github-actions --reporter=./scripts/lib/ci-test-failure-reporter.mjs`,
      );
    });

    it("uploads each shard blob under its own artifact name", () => {
      const upload = job.steps.find(
        (step) => step.name === "Upload script coverage shard evidence",
      );
      expect(upload.with.name).toBe("coverage-blob-scripts-${{ matrix.shard }}");
      expect(upload.with.path).toBe(".vitest-reports/");
      expect(upload.with["include-hidden-files"]).toBe(true);
      expect(upload.with["if-no-files-found"]).toBe("error");
      expect(upload.with["retention-days"]).toBe(1);
    });

    it("keeps the shard scripts blob-based, with no explicit blob output path", () => {
      expect(packageJson.scripts["test:coverage:scripts"]).toContain(
        "vitest.coverage.scripts.config.ts",
      );
      const shard = packageJson.scripts["test:coverage:scripts:shard"];
      expect(shard).toContain("--config vitest.coverage.scripts.config.ts");
      expect(shard).toContain("--reporter=blob");
      expect(shard).not.toContain("--outputFile");
      expect(packageJson.scripts["test:coverage:scripts:merge"]).toContain(
        "--config vitest.coverage.scripts.config.ts --coverage --mergeReports=.vitest-reports-scripts",
      );
    });

    it("merges script blobs from a directory the package merge can never absorb", () => {
      const download = stepNamed("Download script coverage shard evidence");
      expect(download.with.path).toBe(".vitest-reports-scripts");
      expect(download.with.pattern).toBe("coverage-blob-scripts-*");
      expect(download.with["merge-multiple"]).toBe(true);
      const packages = stepNamed("Download package coverage shard evidence");
      expect(packages.with.path).toBe(".vitest-reports");
      expect(packages.with.pattern).toBe("coverage-blob-packages-*");
      expect(download.with.path).not.toBe(packages.with.path);
      expect(JSON.stringify(sonarSteps)).not.toContain("coverage-report-scripts");
      const merge = sonarSteps.find((step) => step.run === "npm run test:coverage:scripts:merge");
      expect(merge, "the scripts merge step must exist").toBeDefined();
      const order = (name) => sonarSteps.findIndex((step) => step.name === name);
      expect(order(guardName)).toBeGreaterThan(order(download.name));
      expect(sonarSteps.indexOf(merge)).toBeGreaterThan(order(guardName));
      expect(sonarSteps.indexOf(merge)).toBeLessThan(
        sonarSteps.findIndex((step) => step.run === "npm run check:coverage:quality"),
      );
    });

    it.each(["empty", "missing", "complete", "extra"])(
      "runs the actual script shard evidence guard against a %s blob set",
      (kind) => {
        const guard = stepNamed(guardName);
        expect(guard.run).toMatch(new RegExp(`^expected=${SCRIPT_SHARDS}$`, "mu"));
        const counts = {
          empty: 0,
          missing: SCRIPT_SHARDS - 1,
          complete: SCRIPT_SHARDS,
          extra: SCRIPT_SHARDS + 1,
        };
        const scratch = mkdtempSync(join(tmpdir(), "keiko-script-shards-"));
        try {
          const reports = join(scratch, ".vitest-reports-scripts");
          mkdirSync(reports);
          // A package blob must never count toward the script guard.
          mkdirSync(join(scratch, ".vitest-reports"));
          writeFileSync(join(scratch, ".vitest-reports", "blob-1-4.json"), "{}");
          for (let index = 1; index <= counts[kind]; index += 1) {
            writeFileSync(join(reports, `blob-${index}-${SCRIPT_SHARDS}.json`), "{}");
          }
          const result = spawnSync("bash", ["-euo", "pipefail", "-c", guard.run], {
            cwd: scratch,
            encoding: "utf8",
          });
          expect(result.error).toBeUndefined();
          expect(result.status).toBe(kind === "complete" ? 0 : 1);
        } finally {
          rmSync(scratch, { recursive: true, force: true });
        }
      },
    );

    it("discards both blob directories so the Sonar scope never sees them", () => {
      const discard = stepNamed("Discard the shard blobs now that the merged coverage exists");
      expect(discard.run).toContain(".vitest-reports");
      expect(discard.run).toContain(".vitest-reports-scripts");
      expect(discard.run).toMatch(/^rm -rf /u);
      const order = (name) => sonarSteps.findIndex((step) => step.name === name);
      const merge = sonarSteps.find((step) => step.run === "npm run test:coverage:scripts:merge");
      expect(order(discard.name)).toBeGreaterThan(sonarSteps.indexOf(merge));
    });

    it("still fails closed on the script matrix result", () => {
      const gate = stepNamed("Require every coverage suite to have executed");
      expect(gate.env.SCRIPTS_RESULT).toBe("${{ needs.coverage-scripts.result }}");
      expect(gate.run).toContain('"scripts:${SCRIPTS_RESULT}"');
      expect(gate.run).toContain('if [ "${entry#*:}" != "$expected" ]');
    });
  });

  // The live isolation proof the coverage run depends on moved with the suites. Asserting it on all
  // three jobs is stricter than the single assertion it replaces.
  // KEIKO-1020: the identical `Install sandbox isolation backend (bubblewrap)` + AppArmor-relax
  // block that was previously inlined 7 times was extracted into
  // `.github/actions/setup-sandbox-isolation`. The invariant this test pins is unchanged:
  // every coverage suite job must call for the sandbox backend before running its coverage
  // command; the assertion targets the composite-action invocation rather than the inline shell.
  it("gives every coverage suite job a real bubblewrap isolation backend", () => {
    // Sliced to the NEXT top-level job key rather than to a named follower, so reordering jobs in
    // ci.yml cannot silently change what each iteration asserts.
    for (const job of ["coverage-packages", "coverage-ui", "coverage-scripts"]) {
      const block = ci.match(new RegExp(` {2}${job}:\\n[\\s\\S]*?(?=\\n {2}\\S)`, "u"))?.[0];
      const steps = ciWorkflow.jobs[job].steps;
      const sandboxAt = steps.findIndex(
        (step) => step.uses === "./.github/actions/setup-sandbox-isolation",
      );
      const provisionAt = steps.findIndex((step) => step.run === "npm run provision:usearch");
      const measureAt = steps.findIndex((step) => step.run?.startsWith("npm run test:coverage:"));
      expect(block, `${job} job block must exist`).toBeDefined();
      expect(block).toContain("uses: ./.github/actions/setup-sandbox-isolation");
      expect(block).toContain("npm run provision:usearch");
      expect(sandboxAt).toBeGreaterThan(-1);
      expect(provisionAt).toBeGreaterThan(sandboxAt);
      expect(measureAt).toBeGreaterThan(provisionAt);
    }
    // The composite action itself must still install bubblewrap AND relax AppArmor — this pin
    // moved from the caller to the callee, and losing it defeats the whole isolation proof.
    const compositeAction = readFileSync(
      resolve(root, ".github/actions/setup-sandbox-isolation/action.yml"),
      "utf8",
    );
    expect(compositeAction).toContain("sudo apt-get install -y bubblewrap");
    expect(compositeAction).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
  });

  it("removes only dedicated one-line Google and Microsoft apt files before any Linux apt refresh", () => {
    const action = parse(
      readFileSync(resolve(root, ".github/actions/setup-sandbox-isolation/action.yml"), "utf8"),
    );
    const removal = action.runs.steps[0];
    expect(removal.name).toBe("Remove unused third-party apt sources");
    const sources = mkdtempSync(join(tmpdir(), "keiko-apt-sources-"));
    try {
      const files = {
        "google-chrome.list":
          "deb [arch=amd64] https://dl.google.com/linux/chrome/deb/ stable main\n",
        "microsoft-prod.list":
          "deb [arch=amd64] https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n",
        "microsoft-prod.sources":
          "Types: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod\n",
        "ubuntu.sources": "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\nSigned-By: x.gpg\n",
        "ppa.list": "deb https://ppa.launchpadcontent.net/git-core/ppa/ubuntu resolute main\n",
        "mixed.sources":
          "Types: deb\nURIs: http://archive.ubuntu.com/ubuntu/\n\nTypes: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod\n",
        "commented.list":
          "# mirrors once pointed at https://packages.microsoft.com\ndeb http://archive.ubuntu.com/ubuntu resolute main\n",
        "comment-only.list":
          "# deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n",
        "folded.sources":
          "Types: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod\n http://archive.ubuntu.com/ubuntu/\nSuites: resolute\n",
        "lowercase-field.sources":
          "Types: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod\n\nTypes: deb\nUris: http://archive.ubuntu.com/ubuntu/\n",
        "file-mirror.list":
          "deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\ndeb file:/srv/mirror resolute main\n",
        "uppercase-scheme.list":
          "deb HTTPS://packages.microsoft.com/ubuntu/26.04/prod resolute main\n",
        "vendor-unspaced.sources":
          "Types: deb\nURIs:https://packages.microsoft.com/ubuntu/26.04/prod\n",
        "vendor-inline-comment.list":
          "deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main # see https://learn.microsoft.com/linux\n",
        "fragment-mixed.sources":
          "Types: deb\nURIs: https://packages.microsoft.com/ubuntu/26.04/prod#x http://archive.ubuntu.com/ubuntu/\n",
        "cdrom.list":
          "deb cdrom:[Ubuntu 26.04 LTS]/ resolute main\ndeb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n",
        // The official entry first and enough vendor entries to outgrow a pipe buffer.
        "large-mixed.list": `deb http://archive.ubuntu.com/ubuntu resolute main\n${"deb https://packages.microsoft.com/ubuntu/26.04/prod resolute main\n".repeat(4000)}`,
      };
      for (const [name, body] of Object.entries(files)) writeFileSync(join(sources, name), body);
      const script = removal.run
        .replaceAll("/etc/apt/sources.list.d", sources)
        .replaceAll("sudo ", "");
      const result = spawnSync("bash", ["-euo", "pipefail", "-c", script], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const removed = Object.keys(files).filter((name) => !existsSync(join(sources, name)));
      expect(removed).toEqual(["google-chrome.list", "microsoft-prod.list"]);
    } finally {
      rmSync(sources, { recursive: true, force: true });
    }
  });

  // #4810: the prepack chain runs step by step, each gate once, so both smokes pack the payload
  // those steps judged instead of re-running the chain.
  it("judges every prepack gate once before packing the payload for both install smokes", () => {
    const job = ciWorkflow.jobs["build-scan-sbom-smoke"];
    const runs = job.steps.map((step) => step.run ?? "");
    const at = (command) => runs.findIndex((run) => run.split("\n").includes(command));
    const ordinaryAt = at("npm run smoke:install");
    const optionalAt = at("npm run smoke:install:optional");
    expect(ordinaryAt).toBeGreaterThan(-1);
    expect(optionalAt).toBe(ordinaryAt + 1);
    expect(job.env?.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS).toBeUndefined();
    expect(job.steps[ordinaryAt].env?.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS).toBe("1");
    expect(job.steps[optionalAt].env?.KEIKO_SMOKE_PACK_IGNORE_SCRIPTS).toBe("1");
    const seedAt = at("npm run provision:smoke");
    const pruneAt = at("npm run prune:package-native-optionals");
    expect(seedAt).toBeGreaterThan(-1);
    expect(pruneAt).toBeGreaterThan(seedAt);
    for (const gate of [
      "npm run check:package-surface",
      "npm run check:shell-spawn-guardrails",
      "npm run check:security-regression-matrix",
      "npm run check:publish-manifests",
      "npm run check:portable-manifest",
    ]) {
      expect(at(gate), gate).toBeGreaterThan(pruneAt);
      expect(at(gate), gate).toBeLessThan(ordinaryAt);
    }
    for (const index of [ordinaryAt, optionalAt]) {
      expect(job.steps[index].if).toBe("needs.verified-tree.outputs.ci-plan != 'Version cut'");
      expect(job.steps[index]["continue-on-error"]).toBeUndefined();
    }
  });

  it("aggregates required CI fail closed", () => {
    // Sliced to the NEXT top-level key rather than to the `actionlint:` job, which ADR-0159 moved
    // into the `workflow hygiene` context. Same idiom as the coverage-suite test above, and it can
    // no longer be silently re-scoped by removing or reordering whatever job happens to follow.
    const aggregateJob = ci.match(/ {2}ci:\n[\s\S]*?(?=\n {2}\S|$)/u)?.[0];
    expect(aggregateJob, "ci aggregate job block must exist").toBeDefined();
    expect(aggregateJob).toContain(
      "if: ${{ always() && (github.event_name != 'pull_request' || github.event.pull_request.state == 'open') }}",
    );
    expect(aggregateJob).toContain("- core-quality");
    expect(aggregateJob).toContain("- repository-lint");
    expect(aggregateJob).toContain("REPOSITORY_LINT_RESULT");
    expect(aggregateJob).toContain("- build-scan-sbom-smoke");
    expect(aggregateJob).toContain("- coverage-sonar");
    expect(aggregateJob).toContain("- cross-platform-smoke");
    expect(aggregateJob).toContain("- firefox-smoke");
    expect(aggregateJob).toContain("FIREFOX_RESULT");
    expect(aggregateJob).toContain("- webkit-smoke");
    expect(aggregateJob).toContain("WEBKIT_RESULT");
    expect(aggregateJob).not.toContain("- runtime-qualification");
    expect(aggregateJob).toContain("- ui");
    expect(aggregateJob).toContain("BUILD_SCAN_SBOM_SMOKE_RESULT");
    expect(aggregateJob).toContain("CHANGE_SCOPE_RESULT");
    expect(aggregateJob).toContain("CROSS_PLATFORM_RESULT");
    expect(aggregateJob).toContain("EDITOR_FAST_PR");
    expect(aggregateJob).not.toContain("RUNTIME_QUALIFICATION_RESULT");
    expect(aggregateJob).toContain("UI_RESULT");
    // The two result states are named once (SonarCloud S1192) and every comparison uses the name,
    // so the fail-closed check still compares against exactly `success`.
    expect(aggregateJob).toContain('readonly SUCCESS="success" SKIPPED="skipped"');
    expect(aggregateJob).toContain('if [ "$result" != "$SUCCESS" ]');
    expect(aggregateJob).not.toMatch(/(?:!=|=) "(?:success|skipped)"/u);
  });

  it("allows the build skip only for editor fast-path pull requests", () => {
    const editor = runCiAggregate({
      BUILD_SCAN_SBOM_SMOKE_RESULT: "skipped",
      EDITOR_FAST_PR: "true",
    });
    const nonEditor = runCiAggregate({
      BUILD_SCAN_SBOM_SMOKE_RESULT: "skipped",
      EDITOR_FAST_PR: "false",
    });

    expect(editor.status).toBe(0);
    expect(editor.stdout).toContain("editor fast-path PR");
    expect(nonEditor.status).not.toBe(0);
    expect(nonEditor.stdout).toContain("skipped outside an editor fast-path PR");
  });

  it("fails the aggregate when change-scope does not succeed", () => {
    const result = runCiAggregate({ CHANGE_SCOPE_RESULT: "failure" });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("Required CI dependency did not succeed: failure");
  });

  it("omits the Windows matrix leg only for positively scoped non-Windows changes", () => {
    const osExpression = String(ciWorkflow.jobs["cross-platform-smoke"].strategy.matrix.os);

    expect(osExpression).toBe(
      "${{ fromJSON(needs.verified-tree.outputs.plan-os || needs.change-scope.outputs.cross-platform-os) }}",
    );
    expect(ciWorkflow.jobs["change-scope"].outputs["cross-platform-os"]).toBe(
      "${{ steps.select.outputs.cross-platform-os || steps.classify.outputs.cross-platform-os }}",
    );
  });

  it.each(["failure", "skipped", "cancelled", "", "unknown"])(
    "fails the aggregate when the repository lint result is %s",
    (lintResult) => {
      const result = runCiAggregate({ REPOSITORY_LINT_RESULT: lintResult });

      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain(`Required CI dependency did not succeed: ${lintResult}`);
    },
  );

  it.each(["failure", "skipped", "cancelled", "", "unknown"])(
    "fails the aggregate when the UI result is %s",
    (uiResult) => {
      const result = runCiAggregate({ UI_RESULT: uiResult });

      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain(`Required CI dependency did not succeed: ${uiResult}`);
    },
  );

  it("retries transient npm audit service failures without weakening advisory enforcement", () => {
    const rootAudit = ciWorkflow.jobs["build-scan-sbom-smoke"].steps.find(
      (step) => step.name === "Security audit (high and above)",
    );
    const uiAudit = ciWorkflow.jobs.ui.steps.find(
      (step) => step.name === "Security audit UI dependencies (moderate and above)",
    );

    expect(rootAudit.run).toBe(
      "node scripts/run-npm-audit-with-retry.mjs --audit-level=high --omit=dev",
    );
    expect(uiAudit.run).toBe(
      "node scripts/run-npm-audit-with-retry.mjs --audit-level=moderate --omit=dev --workspace=@oscharko-dev/keiko-ui",
    );
    expect(ci).not.toMatch(/^\s*run: npm audit\b/mu);
  });

  it.each([
    [
      "portable-secure-read",
      "Compile and functionally qualify the real secure-read helper",
      "runner.os == 'Windows'",
    ],
    ["cross-platform-smoke", "Smoke the Windows setup bootstrap", WINDOWS_FULL_LEG],
  ])(
    "installs the pinned Windows runtime toolchain before %s builds a shipping helper",
    (jobId, proof, windowsOnly) => {
      const job = ciWorkflow.jobs[jobId];
      expect(job.permissions).toEqual({ contents: "read" });
      const proofAt = job.steps.findIndex((step) => step.name === proof);
      const installAt = job.steps.findIndex(
        (step) => step.name === "Install the pinned Windows runtime toolchain",
      );
      expect(installAt).toBeGreaterThan(-1);
      expect(proofAt).toBeGreaterThan(installAt);
      expect(job.steps[installAt]).toEqual({
        name: "Install the pinned Windows runtime toolchain",
        if: windowsOnly,
        "timeout-minutes": 30,
        run: "pwsh -NoProfile -NonInteractive -File scripts/install-windows-runtime-toolchain.ps1",
      });
    },
  );

  it("gives only the secure-read legs with a second proof more than ten minutes", () => {
    expect(ciWorkflow.jobs["portable-secure-read"]["timeout-minutes"]).toBe(
      "${{ matrix.platform_target == 'windows-x64' && 60 || matrix.platform_target == 'macos-arm64' && 25 || 10 }}",
    );
  });

  // #4931: the Windows native quality gate runs in the secure-read job, under the condition of the
  // Windows `full` leg it left. Only the two exact answers that leave that leg out skip it; an
  // unreadable or missing answer runs it.
  it("runs the Windows native quality gate exactly when the Windows full leg would have", () => {
    const { steps, needs } = ciWorkflow.jobs["portable-secure-read"];
    expect(needs).toEqual(["change-scope", "verified-tree", "mac-proof"]);
    const quality = steps.findIndex((step) => step.run === "npm run check:native:windows");
    const condition =
      "runner.os == 'Windows' && needs.change-scope.outputs.hotfix-lane != 'true' && needs.change-scope.outputs.cross-platform-os != '" +
      JSON.stringify(crossPlatformOsForEvent(false, "pull_request")) +
      "'";
    const owned = steps.slice(quality - 2, quality + 1);
    expect(owned.map((step) => step.if)).toEqual([condition, condition, condition]);
    expect(owned[0].run).toBe("npm run build:packages");
    expect(owned[1].uses).toMatch(/^actions\/setup-dotnet@[0-9a-f]{40}$/u);
    expect(owned[1].with).toEqual({ "dotnet-version": "8.0.x" });
    const everywhere = Object.values(ciWorkflow.jobs).flatMap((job) => job.steps ?? []);
    expect(everywhere.filter((step) => step.run === "npm run check:native:windows")).toHaveLength(
      1,
    );
  });

  it("runs native compensation on its owning platforms and aggregates it fail closed", () => {
    const crossPlatform = ci.match(
      / {2}cross-platform-smoke:\n[\s\S]*?(?=\n {2}firefox-smoke:\n)/u,
    )?.[0];
    expect(crossPlatform).toBeDefined();
    expect(crossPlatform).toContain(
      "fromJSON(needs.verified-tree.outputs.plan-os || needs.change-scope.outputs.cross-platform-os)",
    );
    expect(crossPlatform).toContain("npm run check:native:macos");
    // #3350: the command-spawn wrapper smoke needs no MSVC, so it runs before the compiler config.
    const cmdSpawnSmoke = ciWorkflow.jobs["cross-platform-smoke"].steps.find(
      (step) => step.name === "Smoke the Windows command spawn wrapper",
    );
    expect(cmdSpawnSmoke, "command spawn wrapper smoke step must exist").toBeDefined();
    expect(cmdSpawnSmoke.if).toBe(WINDOWS_FULL_LEG);
    expect(cmdSpawnSmoke.run).toContain("node scripts/__tests__/windows-cmd-spawn-smoke.mjs");
    // A step-level `continue-on-error: true` soft-fails the step while the job (and therefore
    // the cross-platform matrix result in the `ci` aggregate) still reports success,
    // defeating the fail-closed aggregation the .if/.run pins above assume. Neither smoke step
    // carries it today; this pin catches the one edit that would silently disarm them.
    expect(cmdSpawnSmoke["continue-on-error"]).toBeUndefined();
    // #2992: the setup bootstrap smoke compiles the C stub with its production builder.
    const setupSteps = ciWorkflow.jobs["cross-platform-smoke"].steps;
    const setupBootstrapSmoke = setupSteps.find(
      (step) => step.name === "Smoke the Windows setup bootstrap",
    );
    expect(setupBootstrapSmoke, "setup bootstrap smoke step must exist").toBeDefined();
    expect(setupBootstrapSmoke.if).toBe(WINDOWS_FULL_LEG);
    expect(setupBootstrapSmoke.run).toContain(
      "node scripts/__tests__/windows-setup-bootstrap-smoke.mjs",
    );
    // Same fail-closed reasoning as the command-spawn smoke step above.
    expect(setupBootstrapSmoke["continue-on-error"]).toBeUndefined();
    expect(crossPlatform).not.toContain(
      "github.event_name == 'pull_request' && github.base_ref == 'feat/keiko-editor'",
    );
  });

  it("runs the Git executable reparse regression on the required Windows host", () => {
    const steps = ciWorkflow.jobs["cross-platform-smoke"].steps;
    const buildIndex = steps.findIndex((step) => step.name === "Build");
    const regressionIndex = steps.findIndex(
      (step) => step.name === "Verify Git executable Windows reparse containment",
    );
    const regression = steps[regressionIndex];

    expect(regression, "Windows Git reparse regression step must exist").toBeDefined();
    expect(regression.if).toBe(WINDOWS_FULL_LEG);
    expect(regression.run).toBe("node scripts/__tests__/windows-git-reparse-smoke.mjs");
    expect(regression["continue-on-error"]).toBeUndefined();
    expect(buildIndex).toBeGreaterThanOrEqual(0);
    expect(regressionIndex).toBeGreaterThan(buildIndex);
  });

  it("runs local checkout binding on the required Windows host after building packages", () => {
    const steps = ciWorkflow.jobs["cross-platform-smoke"].steps;
    const regressionIndex = steps.findIndex(
      (step) => step.name === "Verify Windows workbench checkout binding",
    );
    const regression = steps[regressionIndex];
    expect(regression).toBeDefined();
    expect(regression.if).toBe(WINDOWS_FULL_LEG);
    expect(regression.run).toBe(
      "node node_modules/vitest/vitest.mjs run packages/keiko-server/src/task-workspace/local-checkout.test.ts",
    );
    expect(regression["continue-on-error"]).toBeUndefined();
    expect(regressionIndex).toBeGreaterThan(steps.findIndex((step) => step.name === "Build"));
  });

  it("runs the recursive search suites on the required Windows host (#4432)", () => {
    const steps = ciWorkflow.jobs["cross-platform-smoke"].steps;
    const laneIndex = steps.findIndex(
      (step) => step.name === "Verify recursive search suites on Windows",
    );
    const lane = steps[laneIndex];
    expect(lane, "Windows recursive search lane must exist").toBeDefined();
    expect(lane.if).toBe(WINDOWS_FULL_LEG);
    expect(lane["continue-on-error"]).toBeUndefined();
    expect(laneIndex).toBeGreaterThan(steps.findIndex((step) => step.name === "Build"));
    const [command, ...filters] = lane.run.trim().split(/\s+/u);
    expect(command).toBe("node");
    expect(filters.slice(0, 2)).toEqual(["node_modules/vitest/vitest.mjs", "run"]);
    // A narrowing flag would let the lane pass while skipping the suites it names.
    expect(filters.some((argument) => argument.startsWith("-"))).toBe(false);
    expect(filters.slice(2)).toEqual([
      "packages/keiko-workspace/src/discovery",
      "packages/keiko-workspace/src/repoSearch.",
      "packages/keiko-workspace/src/workspaceIndex",
      "packages/keiko-workspace/src/workspacePathDiscovery",
      "packages/keiko-workspace/src/realpath.",
      "packages/keiko-workspace/src/fs.",
      "packages/keiko-workspace/src/ignore.",
      "packages/keiko-local-knowledge/src/discovery/walk.test.ts",
      "packages/keiko-server/src/files",
      "packages/keiko-server/src/grounded-metadata-intake.test.ts",
    ]);
  });

  it("contains no privileged pull-request trigger", () => {
    expect(mutation).not.toContain("pull_request_target");
    expect(mutation).not.toContain("workflow_run");
    expect(ci).not.toContain("pull_request_target");
    expect(ci).not.toContain("workflow_run");
  });
});

describe("every Sonar scan", () => {
  const folder = join(process.cwd(), ".github", "workflows");
  const scans = readdirSync(folder).flatMap((file) =>
    Object.entries(parse(readFileSync(join(folder, file), "utf8")).jobs).flatMap(
      ([job, { steps = [] }]) =>
        steps
          .map((step, at) => ({ file, job, step, before: steps.slice(0, at) }))
          .filter(({ step }) => /bin\/sonar-scanner"? |run-sonar\.sh/u.test(step.run ?? "")),
    ),
  );

  it("finds the scans of the pull request, the early signal and dev", () => {
    expect(scans.map(({ job }) => job)).toEqual(
      expect.arrayContaining(["sonar-early", "coverage-sonar"]),
    );
    expect(new Set(scans.map(({ file }) => file))).toEqual(
      new Set(["ci.yml", "sonar-dev-analysis.yml"]),
    );
  });

  it.each(scans.map((scan) => [`${scan.file} ${scan.job}`, scan]))(
    "%s builds the packages first",
    (_name, { step, before }) => {
      const build = before.find((earlier) => earlier.run === "npm run build:packages");
      expect(build).toBeDefined();
      // A build that runs on fewer events than the scan would leave the scan without it.
      expect([undefined, step.if]).toContain(build.if);
    },
  );
});

describe("the pinned Sonar Scanner CLI", () => {
  const pins = (workflow) => [
    ...new Set(
      workflow.match(
        /sonar-scanner(?:-cli)?-\d+(?:\.\d+)+-linux-x64(?:-[0-9a-f]{64})?|[0-9a-f]{64}(?= {2}\$scanner_zip)/gu,
      ),
    ),
  ];

  // The dev analysis only restores the cache that CI saves, so both must name one archive.
  it("names one archive, cache key and digest in CI and in the dev analysis", () => {
    expect(pins(sonarDev)).toEqual(expect.arrayContaining(pins(ci)));
    expect(pins(ci)).toEqual(expect.arrayContaining(pins(sonarDev)));
    expect(pins(ci)).toEqual([
      expect.stringMatching(/^sonar-scanner-cli-.*-[0-9a-f]{64}$/u),
      expect.stringMatching(/^sonar-scanner-cli-.*-linux-x64$/u),
      expect.stringMatching(/^[0-9a-f]{64}$/u),
      expect.stringMatching(/^sonar-scanner-\d.*-linux-x64$/u),
    ]);
  });
});
