import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { versionReceipt, admissionId } from "../lib/ci-version-receipt.mjs";
import { omissions, planOutputs, measuredPlan } from "../resolve-ci-plan.mjs";

const source = readFileSync(".github/workflows/ci.yml", "utf8");
const { jobs } = parse(source);

function ownerStatus() {
  const update = jobs["cross-platform-smoke"].steps.find(({ name }) =>
    name?.startsWith("Check Windows upgrade"),
  );
  expect(update.if).toContain("runner.os == 'Windows'");
  expect(update.if).toContain("matrix.leg == 'install'");
  return update.run;
}

describe("pull request #5029", () => {
  it("prevents #5028 borrowing during both a full run and an admitted cut", () => {
    const resolver = jobs["verified-tree"].steps.find(({ id }) => id === "correction");
    expect(resolver.if).toContain("needs.change-scope.outputs.ci-plan == ''");
    expect(resolver.if).toContain("vars.KEIKO_CI_FULL_TESTS == 'false'");
    expect(resolver.env.KEIKO_CI_FULL_TESTS).toContain("vars.KEIKO_CI_FULL_TESTS");
  });

  it("uses only the trusted selector and keeps the release gates", () => {
    const owner = jobs["change-scope"];
    const step = owner.steps.find(({ id }) => id === "plan");
    expect(step?.run).toContain("node scripts/resolve-ci-plan.mjs");
    expect(owner.permissions.actions).toBe("read");
    expect(owner.outputs["ci-plan"]).toContain("steps.plan.outputs.ci-plan");
    expect(jobs.ci.needs).toContain("plan-checks");
    expect(JSON.stringify(jobs["plan-checks"])).toContain("check-release-pr-evidence.mjs");
  });

  it("schedules only the measured Windows install and update", async () => {
    const select = async () => ({ cut: true, reason: "reproduced", runtimeChanged: true });
    const { fields } = await planOutputs({}, ".", select);
    expect(fields["runtime-changed"]).toBe("true");
    const matrix = jobs["cross-platform-smoke"].strategy.matrix;
    expect(matrix.os).toContain("needs.verified-tree.outputs.plan-os");
    expect(matrix.exclude).toContain("plan-exclude");
    expect(JSON.parse(fields["plan-os"])).toEqual(["windows-latest"]);
    const excluded = JSON.parse(fields["plan-exclude"])["cross-platform-smoke"];
    const admitted = matrix.leg.filter(
      (leg) => !excluded.some((row) => row.leg === leg && row.os === "windows-latest"),
    );
    expect(admitted).toEqual(["install"]);
    expect(ownerStatus()).toContain("npm run lab:upgrade");
    expect(ownerStatus()).toContain("--from");
    expect(ownerStatus()).toContain("--to checkout");
    expect(fields["ci-out"]).toContain(",coverage-packages,");
    expect(fields["ci-out"]).not.toContain(",cross-platform-smoke,");
    expect(fields["ci-out"]).not.toContain(",build-scan-sbom-smoke,");
    expect(fields["ci-out"]).toContain(",ui,");
  });

  it("keeps a full run for any failed lookup", async () => {
    const select = async () => ({ cut: false, reason: "unproven base" });
    const { fields } = await planOutputs({}, ".", select);
    expect(fields["ci-out"]).toBe("");
    expect(fields["ci-plan"]).toBe("");
    expect(omissions("unknown")).toBe(",,");
  });
});

describe("exact planned verdict", () => {
  it("runs the bounded scripts shards once and checks their complete upload before merging", () => {
    const check = jobs["plan-checks"];
    expect(check.needs).toContain("coverage-scripts");
    expect(check.if).toContain("!cancelled()");
    expect(check.steps.some(({ run }) => run?.includes('test "$RESULT" = success'))).toBe(true);
    expect(check.steps.some(({ run }) => run?.includes("expected=3"))).toBe(true);
    expect(
      check.steps.some(({ with: input }) => input?.pattern === "coverage-blob-scripts-*"),
    ).toBe(true);
    expect(jobs.ci.needs).toContain("coverage-scripts");
    expect(
      check.steps.some(({ run }) => run?.includes("actual=$(find .vitest-reports-scripts")),
    ).toBe(true);
    expect(jobs.ci.steps.at(-1).run).toContain('test "$SCRIPTS_RESULT" = "$SUCCESS"');
  });
  it("reports all outcomes, including the binding package and the branch checks", () => {
    const gate = jobs.ci.steps.at(-1);
    expect(gate.env.CI_STATES).toContain("toJSON(needs)");
    expect(gate.run).toContain(".value.result == $passed");
    expect(gate.run).toContain('--arg passed "$SUCCESS"');
    expect(gate.run).toContain(".value.result == $unused");
    expect(gate.run).toContain('--arg unused "$SKIPPED"');
    expect(jobs.ci.needs).toContain("verified-tree");
    expect(jobs.ci.needs).toContain("secret-scan");
  });

  it("requires the full matrix for a misdirected proof or a repository override", async () => {
    const forced = await planOutputs({ KEIKO_CI_FULL_TESTS: "true" }, ".");
    expect(forced.fields["ci-plan"]).toBe("");
    expect(jobs["verified-tree"].steps.find(({ id }) => id === "correction").if).toContain(
      "vars.KEIKO_CI_FULL_TESTS",
    );
  });
});

describe("runtime release qualification", () => {
  it("reevaluates the repository switch before a hotfix can narrow the required CI matrix", () => {
    const hotfix = jobs["change-scope"].steps.find(({ id }) => id === "hotfix");
    expect(hotfix.if).toContain("vars.KEIKO_CI_FULL_TESTS");
  });

  it("binds signed Mac admission and Windows to the same reviewed root before publication", () => {
    const readJobs = (name) => parse(readFileSync(`.github/workflows/${name}.yml`, "utf8")).jobs;
    const release = readJobs("release");
    const tag = readJobs("npm-qualification");
    const measured = release["mac-admission"];
    expect(measured.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(
      measured.steps.some(({ run }) => run === 'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"'),
    ).toBe(true);
    expect(measured.steps.at(-1).run).toContain("scripts/collect-release-mac-proofs.mjs");
    expect(release.publish.needs).toContain("mac-admission");
    expect(release.publish.if).toContain("needs.mac-admission.result == 'success'");
    expect(
      release.publish.steps.some(({ run }) =>
        run?.includes("scripts/collect-release-mac-proofs.mjs"),
      ),
    ).toBe(true);
    const admission = tag["qualify-npm-runtime"];
    expect(admission.needs).toContain("stage-npm-root");
    expect(admission.uses).toContain("coding-workbench-customer-shape.yml");
    expect(admission.if).toContain("refs/tags/v");
    const customer = readJobs("coding-workbench-customer-shape");
    expect(customer["pr-status"].name).not.toEqual(customer.qualify.name);
    expect(customer.qualify.if).toContain("github.event_name != 'pull_request'");
    expect(JSON.stringify(customer["qualify-npm-runtime"])).toContain("windows-x64");
  });
});

describe("independent PR entry points", () => {
  it("keeps the reviewed npm archive producer in a confirmed version cut", async () => {
    const { fields } = await planOutputs(
      { KEIKO_PLAN_WORKFLOW: "portable-assets" },
      ".",
      async () => ({ cut: true }),
    );
    expect(fields["ci-plan"]).toBe("Version cut");
    expect(fields["ci-out"]).not.toContain(",release-files,");
  });

  it.each([
    ["workbench-journeys", "publish"],
    ["workbench-journeys", "review"],
    ["workbench-journeys", "code-task"],
    ["windows-native-toolchain", "verify"],
    ["windows-governed-checks", "governed-checks"],
    ["portable-assets", "release-files"],
  ])("applies the trusted admission before %s/%s", (flow, name) => {
    const { jobs: external } = parse(readFileSync(`.github/workflows/${flow}.yml`, "utf8"));
    const scope = external["input-plan"];
    expect(scope.steps[0].with.ref).toContain("github.event.pull_request.base.sha");
    expect(scope.steps.at(-1).run).toContain("node scripts/resolve-ci-plan.mjs");
    expect(scope.steps.at(-1).env.KEIKO_CI_FULL_TESTS).toContain("vars.KEIKO_CI_FULL_TESTS");
    expect(scope.steps.at(-1).env.KEIKO_PLAN_WORKFLOW).toBe(flow);
    expect(external[name].needs).toContain("input-plan");
    expect(external[name].if).toContain("needs.input-plan.outputs.omitted");
    expect(external[name].if).toContain(`,${name},`);
  });
  it("prepares the sandbox before every plan that executes changed tests", () => {
    const { steps } = jobs["plan-checks"];
    const setup = steps.findIndex(
      (step) => step.uses === "./.github/actions/setup-sandbox-isolation",
    );
    const scoped = steps.findIndex((step) => step.run === "node scripts/run-ci-scope.mjs");
    expect(setup).toBeGreaterThan(-1);
    expect(setup).toBeLessThan(scoped);
    // Only the two plans that run no selected product or script test may go without it.
    expect(steps[setup].if).toBe(
      "needs.change-scope.outputs.ci-plan != 'Documents only' && needs.change-scope.outputs.ci-plan != 'Version cut'",
    );
  });

  it("keeps the Windows installation but defers the other setup jobs for #5029", () => {
    const build = jobs["build-scan-sbom-smoke"];
    const smoke = build.steps.filter(({ run }) => run?.includes("npm run smoke:install"));
    expect(smoke.length).toBeGreaterThan(0);
    for (const step of smoke) expect(step.if).toContain("ci-plan != 'Version cut'");
    const plan = JSON.stringify(jobs["plan-checks"]);
    expect(plan).toContain("KEIKO_CANDIDATE_BASE_SHA");
    expect(plan).toContain("KEIKO_CANDIDATE_HEAD_SHA");
  });
});

function evaluateSelected(row, changes = {}) {
  const raw = jobs.ci.steps.at(-1).run;
  const out = omissions(row);
  const needs = Object.fromEntries(
    jobs.ci.needs.map((job) => [
      job,
      {
        result:
          out.includes("," + job + ",") || ["hotfix-lane", "sbom-provenance"].includes(job)
            ? "skipped"
            : "success",
      },
    ]),
  );
  for (const [job, result] of Object.entries(changes)) needs[job] = { result };
  const env = {
    PATH: process.env.PATH,
    CI_EVENT_NAME: "pull_request",
    CI_PLAN: row,
    CI_OUT: out,
    CI_STATES: JSON.stringify(needs),
    PLAN_CHECKS_RESULT: needs["plan-checks"].result,
    SCRIPTS_RESULT: needs["coverage-scripts"].result,
    VERIFIED_TREE_RESULT: needs["verified-tree"].result,
    CHANGE_SCOPE_RESULT: needs["change-scope"].result,
  };
  const result = spawnSync("bash", ["-ec", raw], { env, encoding: "utf8" });
  expect(result.error).toBeUndefined();
  return result.status;
}

describe("the actual required shell decision", () => {
  it.each(["Tests only", "Documents only", "Check scripts", "Workflow files", "Version cut"])(
    "fails closed in %s",
    (kind) => {
      expect(evaluateSelected(kind)).toBe(0);
      expect(evaluateSelected(kind, { "secret-scan": "skipped" })).toBe(1);
      expect(evaluateSelected(kind, { "plan-checks": "cancelled" })).toBe(1);
      expect(evaluateSelected(kind, { "verified-tree": "failure" })).toBe(1);
      expect(evaluateSelected(kind, { "coverage-packages": "failure" })).toBe(1);
    },
  );
  it("rejects a missing Windows job and a product run in a documents-only plan", () => {
    expect(evaluateSelected("Version cut", { "cross-platform-smoke": "skipped" })).toBe(1);
    expect(evaluateSelected("Documents only", { ui: "success" })).toBe(1);
    expect(evaluateSelected("Check scripts", { "coverage-scripts": "skipped" })).toBe(1);
  });
});

it("never asks independent owners to run the version generators of #5029 again", async () => {
  const env = {
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_BASE_REF: "dev",
    GITHUB_EVENT_NAME: "pull_request",
    KEIKO_HEAD_REPOSITORY: "owner/repo",
    KEIKO_PLAN_WORKFLOW: "portable-assets",
  };
  const reproduce = () => {
    throw new Error("duplicate installation");
  };
  const paths = () => ["package.json", "CHANGELOG.md"];
  const proof = async () => ({ cut: true, reason: "trusted producer" });
  expect((await measuredPlan(env, ".", paths, reproduce, proof)).cut).toBe(true);
  expect(
    (
      await measuredPlan(env, ".", paths, reproduce, async () => ({
        cut: false,
        reason: "missing",
      }))
    ).cut,
  ).toBe(false);
});

describe("one release producer, no borrowing by runner label", () => {
  const env = {
    GITHUB_REPOSITORY: "owner/repo",
    KEIKO_CHANGE_BASE_SHA: "a".repeat(40),
    KEIKO_CANDIDATE_SHA: "b".repeat(40),
    KEIKO_CHANGE_HEAD_SHA: "c".repeat(40),
  };
  const repo = { full_name: env.GITHUB_REPOSITORY };
  const run = {
    id: 195,
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    head_sha: env.KEIKO_CHANGE_HEAD_SHA,
    repository: repo,
    head_repository: repo,
    run_attempt: 1,
  };
  const pass = { status: "completed", conclusion: "success", name: admissionId(env) };
  const job = {
    ...pass,
    run_attempt: 1,
    name: "Change scope",
    run_id: run.id,
    head_sha: run.head_sha,
    steps: [pass],
  };

  function read(producer = run, owner = job) {
    return async (path) =>
      path.includes("/attempts/")
        ? { total_count: 1, jobs: [owner] }
        : { workflow_runs: [producer] };
  }
  it("requires the exact merge, attempt and successful step", async () => {
    expect((await versionReceipt(env, ".", read())).cut).toBe(true);
    const authority = jobs["change-scope"].steps.find(({ name }) =>
      name?.startsWith("Version reproduction "),
    );
    expect(authority.if).toBe("steps.plan.outputs.ci-plan == 'Version cut'");
    expect(authority.name).toBe(
      "Version reproduction ${{ github.event.pull_request.base.sha }} ${{ github.sha }}",
    );
    for (const name of [
      "portable-assets",
      "windows-governed-checks",
      "windows-native-toolchain",
      "workbench-journeys",
    ]) {
      expect(omissions("Version cut", name)).not.toBe(",,");
    }
  });
  it.each([
    { conclusion: "cancelled" },
    { conclusion: "skipped" },
    { conclusion: "failure" },
    { steps: [] },
    { head_sha: "d".repeat(40) },
    { run_id: 396 },
    { run_attempt: 2 },
    { steps: [{ ...pass, conclusion: "failure" }] },
    { steps: [{ ...pass, name: admissionId({ ...env, KEIKO_CANDIDATE_SHA: "e".repeat(40) }) }] },
  ])("rejects foreign, red and unmeasured jobs %j", async (extra) => {
    expect((await versionReceipt(env, ".", read(run, { ...job, ...extra }))).cut).toBe(false);
  });
  it.each([
    { head_repository: { full_name: "fork/repo" } },
    { event: "push" },
    { conclusion: "cancelled" },
    { conclusion: "failure" },
    { run_attempt: 0 },
  ])("refuses an inadmissible attempt %j", async (extra) => {
    expect((await versionReceipt(env, ".", read({ ...run, ...extra }))).cut).toBe(false);
  });
  it("runs ordinary controls without a complete inventory", async () => {
    const page = async (path) =>
      path.includes("/attempts/") ? { total_count: 2, jobs: [job] } : { workflow_runs: [run] };
    expect((await versionReceipt(env, ".", page)).cut).toBe(false);
    const incomplete = async () => ({ workflow_runs: [] });
    const waits = [];
    expect((await versionReceipt(env, ".", incomplete, async (ms) => waits.push(ms))).cut).toBe(
      false,
    );
    expect(waits).toHaveLength(11);
  });
});
