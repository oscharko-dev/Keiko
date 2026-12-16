import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { EXPECTED_NODE_BASELINE } from "../check-runtime-toolchain.mjs";
import {
  assertNpmReleaseReceipts,
  assertNpmRuntimeAdmission,
  assertNpmRuntimeReadiness,
  npmRuntimeCandidateIdentity,
  npmRuntimeInstalledPath,
} from "../lib/customer-shape-evidence.mjs";
import { CODING_RUNTIME_RELEASES_FILE, reviewedRelease } from "../lib/coding-runtime-releases.mjs";
import {
  platformRuntimePackageName,
  platformRuntimePackages,
  requiredPlatformRuntimePackageNames,
} from "../release-workspace-policy.mjs";

const workflowPath = resolve(
  import.meta.dirname,
  "..",
  "..",
  ".github",
  "workflows",
  "release.yml",
);
const workflow = readFileSync(workflowPath, "utf8");
const pullRequestWorkflow = readFileSync(
  resolve(
    import.meta.dirname,
    "..",
    "..",
    ".github",
    "workflows",
    "coding-workbench-customer-shape.yml",
  ),
  "utf8",
);
const qualifierPath = resolve(
  import.meta.dirname,
  "..",
  "testing",
  "qualify-coding-workbench-customer-shape.mjs",
);
const qualifier = readFileSync(qualifierPath, "utf8");

const register = JSON.parse(readFileSync(CODING_RUNTIME_RELEASES_FILE, "utf8"));
const product = { name: "@oscharko-dev/keiko", version: "1.5.15" };
const productIntegrity = "sha512-test-package";

function npmRuntimeFixture(entry) {
  const { name, target, integrity, opencodeVersion } = entry;
  const version = "1.1.11";
  const pin = { [name]: version };
  const runtimePath = `node_modules/${name}`;
  const productPath = `node_modules/${product.name}`;
  const packageName = name.split("/").at(-1);
  const record = {
    version,
    integrity,
    resolved: `https://registry.npmjs.org/${name}/-/${packageName}-${version}.tgz`,
  };
  return {
    target,
    manifest: { optionalDependencies: pin },
    lockfile: {
      packages: {
        "": { optionalDependencies: pin },
        [runtimePath]: record,
      },
    },
    installed: {
      packages: {
        [productPath]: { ...product, integrity: productIntegrity, optionalDependencies: pin },
        [runtimePath]: { ...record },
      },
    },
    runtimePath,
    productPath,
    runtime: { name, version, integrity, opencodeVersion },
    register,
  };
}

describe("native npm runtime qualification", () => {
  it("requires the reusable three-target qualification before exposing publication credentials", () => {
    const release = parse(workflow);
    expect(release.jobs["qualify-npm-runtime"]).toMatchObject({
      needs: ["authorize", "stage-npm-root"],
      permissions: { contents: "read" },
      uses: "./.github/workflows/coding-workbench-customer-shape.yml",
      with: { qualify_npm_runtime: true },
    });
    expect(release.jobs.publish.needs).toContain("qualify-npm-runtime");
    expect(release.jobs.publish.if).toContain("needs.qualify-npm-runtime.result == 'success'");
    const native = parse(pullRequestWorkflow).jobs["qualify-npm-runtime"];
    expect(native.permissions).toEqual({ contents: "read" });
    expect(native.environment).toBeUndefined();
    expect(native.strategy.matrix.include).toEqual([
      { runner: "macos-15", target: "macos-arm64", platform: "darwin", arch: "arm64" },
      { runner: "macos-15-intel", target: "macos-x64", platform: "darwin", arch: "x64" },
      { runner: "windows-2025", target: "windows-x64", platform: "win32", arch: "x64" },
    ]);
    const packages = native.strategy.matrix.include.map(({ target }) =>
      platformRuntimePackageName(target),
    );
    expect(packages.toSorted()).toEqual(requiredPlatformRuntimePackageNames.toSorted());
    expect(native.steps.at(-1)?.with?.["if-no-files-found"]).toBe("error");
  });

  it("uses one credential-free staged tarball for tagged native qualification and publishing", () => {
    const release = parse(workflow);
    const stage = release.jobs["stage-npm-root"];
    expect(stage).toMatchObject({
      needs: "authorize",
      "runs-on": "ubuntu-latest",
      permissions: { contents: "read" },
    });
    expect(stage.environment).toBeUndefined();
    expect(stage.steps.some((step) => step.run?.includes("--stage-release-root"))).toBe(true);
    expect(release.jobs["qualify-npm-runtime"].with).toMatchObject({
      staged_root_artifact_id: "${{ needs.stage-npm-root.outputs.artifact-id }}",
      staged_root_sha256: "${{ needs.stage-npm-root.outputs.sha256 }}",
    });
    expect(release.jobs.publish.needs).toContain("stage-npm-root");
    const native = parse(pullRequestWorkflow).jobs["qualify-npm-runtime"];
    const build = native.steps.find((step) => step.name === "Build the unpublished root package");
    expect(build.if).toBe("${{ inputs.npm_runtime_candidate }}");
    expect(
      native.steps.some(
        (step) => step.with?.["artifact-ids"] === "${{ inputs.staged_root_artifact_id }}",
      ),
    ).toBe(true);
    const publish = release.jobs.publish.steps.find((step) => step.name === "Publish package");
    expect(publish.env.KEIKO_NPM_PRODUCT_SHA256).toBe("${{ needs.stage-npm-root.outputs.sha256 }}");
    expect(publish.env.KEIKO_NPM_RELEASE_RUN_ID).toBe("${{ github.run_id }}");
    expect(publish.env.KEIKO_NPM_PRODUCT_ARTIFACT_ID).toBe(
      "${{ needs.stage-npm-root.outputs.artifact-id }}",
    );
    expect(publish.env.KEIKO_NPM_PRODUCT_TARBALL).toBeUndefined();
    expect(publish.env.KEIKO_NPM_RUNTIME_RECEIPT_DIR).toBeUndefined();
  });

  it.each(reviewedRelease(register, "1.1.11"))("binds the installed $target archive", (entry) => {
    const f = npmRuntimeFixture(entry);
    expect(npmRuntimeCandidateIdentity(f)).toEqual(f.runtime);
    const install = { lockfile: f.installed, product, productIntegrity, runtime: f.runtime };
    expect(npmRuntimeInstalledPath(install)).toBe(f.runtimePath);

    f.lockfile.packages[f.runtimePath].integrity = "unexpected";
    expect(() => npmRuntimeCandidateIdentity(f)).toThrow(/reviewed registry artifact/u);
    f.installed.packages[f.runtimePath].resolved = "https://mirror.invalid/runtime.tgz";
    expect(() => npmRuntimeInstalledPath(install)).toThrow(/reviewed registry artifact/u);
    f.installed.packages[f.productPath].integrity = "different-root";
    expect(() => npmRuntimeInstalledPath(install)).toThrow(/staged Keiko tarball/u);
  });

  it("requires a receipt for every platform tied to the same staged tarball and checkout", () => {
    const fixtures = reviewedRelease(register, "1.1.11").map(npmRuntimeFixture);
    const pins = Object.assign(
      {},
      ...fixtures.map(({ manifest }) => manifest.optionalDependencies),
    );
    const lockfile = {
      packages: {
        ...Object.assign({}, ...fixtures.map(({ lockfile }) => lockfile.packages)),
        "": { optionalDependencies: pins },
      },
    };
    const source = {
      commit: "a".repeat(40),
      productSha256: "b".repeat(64),
      manifestSha256: "c".repeat(64),
      lockfileSha256: "d".repeat(64),
    };
    const receipts = fixtures.map(({ target, runtime }) => ({
      ...source,
      schemaVersion: 1,
      kind: "keiko-npm-runtime-qualification",
      productOrigin: "staged-release",
      target,
      runtime,
      platform: platformRuntimePackages[target].os,
      architecture: platformRuntimePackages[target].cpu,
      nodeVersion: EXPECTED_NODE_BASELINE,
      admission: "succeeded",
    }));
    const release = {
      ...source,
      manifest: { optionalDependencies: pins },
      lockfile,
      register,
      receipts,
    };
    expect(() => assertNpmReleaseReceipts(release)).not.toThrow();
    expect(() => assertNpmReleaseReceipts({ ...release, receipts: receipts.slice(1) })).toThrow(
      /every npm target/u,
    );
    for (const patch of [
      { productSha256: "e".repeat(64) },
      { commit: "e".repeat(40) },
      { productOrigin: "temporary-candidate" },
    ]) {
      const changed = receipts.map((receipt, index) =>
        index === 0 ? { ...receipt, ...patch } : receipt,
      );
      expect(() => assertNpmReleaseReceipts({ ...release, receipts: changed })).toThrow(
        /exact staged release/u,
      );
    }
    const otherRuntime = receipts.map((receipt, index) =>
      index === 0 ? { ...receipt, runtime: { ...receipt.runtime, integrity: "other" } } : receipt,
    );
    expect(() => assertNpmReleaseReceipts({ ...release, receipts: otherRuntime })).toThrow(
      /reviewed .* runtime/u,
    );
  });

  it("refuses readiness without the selected native npm lane and same-instance terminal run", () => {
    const target = "macos-arm64";
    const runId = "run-qualification-fixture";
    const activation = {
      op: "coding-runtime.dev-lane.activated",
      instanceId: "first-instance",
      extra: {
        lane: "npm-runtime-package",
        target,
        evidenceClass: "functional-not-platform-qualified",
      },
    };
    const settlement = {
      op: "coding-runtime.run.settled",
      instanceId: "first-instance",
      correlationId: runId,
      extra: {
        state: "succeeded",
        terminal: true,
        runtimeSource: "keiko-sidecar",
        modelSource: "keiko-model-gateway",
      },
    };
    expect(() => assertNpmRuntimeAdmission([activation, settlement], target, runId)).not.toThrow();
    expect(() => assertNpmRuntimeAdmission([activation], target, runId)).toThrow();
    expect(() =>
      assertNpmRuntimeAdmission([activation, settlement], "windows-x64", runId),
    ).toThrow();
    expect(() =>
      assertNpmRuntimeAdmission(
        [activation, { ...settlement, instanceId: "second-instance" }],
        target,
        runId,
      ),
    ).toThrow();
  });

  it("requires readiness from the npm runtime under the candidate's approved OpenCode version", () => {
    const version = "2.5.1";
    const ready = {
      status: 200,
      json: {
        runtimeAvailable: true,
        runtimeEvidenceClass: "functional-not-platform-qualified",
        runtimeVersion: { origin: "npm-runtime-package", opencode: version, pinned: version },
      },
    };
    expect(() => assertNpmRuntimeReadiness(ready, version)).not.toThrow();
    expect(() => assertNpmRuntimeReadiness(ready, "2.4.2")).toThrow();
    ready.json.runtimeVersion.origin = "portable-release";
    expect(() => assertNpmRuntimeReadiness(ready, version)).toThrow();
  });
});

// The installed qualifier must reconstruct the failed turn through its run id: the validated
// timeline of the validated private run alias must carry its typed turn failure (#3598, #3534).
function runIdLookupGate(source) {
  return (
    source.includes(
      "const correlations = customerShapeSupportReportCorrelations(machineView, evidence, runId);",
    ) &&
    /customerShapeSupportTimelineEvidence\(\s*JSON\.parse\(analyze\("--correlation-id", correlations\.runId, "--json"\)\),\s*machineView,\s*correlations\.runId,\s*"coding-sidecar\.gateway\.turn-failed",?\s*\)/u.test(
      source,
    )
  );
}

function unconditionalStep(step) {
  return (
    step.if === undefined &&
    step["continue-on-error"] === undefined &&
    step.shell === undefined &&
    step["working-directory"] === undefined
  );
}

function noRedundantBuildStep(steps) {
  return !steps.some((step) => step.name === "Build workspace packages");
}

// OpenCode's glob/grep tools run ripgrep. The staged qualification installs the npm package, whose
// runtime tree cannot carry the binary, so the qualifier hands the provisioned, digest-verified copy
// to the runtime; without this step the hand-off throws before the journey starts (#3897).
function ripgrepProvisionGate(steps, qualifyIndex) {
  const provision = steps.findIndex((step) => step.name === "Provision the pinned ripgrep runtime");
  return (
    provision >= 0 &&
    provision < qualifyIndex &&
    steps[provision].run === "npm run provision:ripgrep" &&
    unconditionalStep(steps[provision])
  );
}

function qualificationStepGate(installStep, qualifyStep, steps) {
  return (
    installStep.run === "node node_modules/playwright/cli.js install --with-deps chromium" &&
    installStep["timeout-minutes"] === 10 &&
    qualifyStep.run === "npm run qualify:coding-workbench:customer-shape" &&
    qualifyStep["timeout-minutes"] === 25 &&
    unconditionalStep(qualifyStep) &&
    noRedundantBuildStep(steps)
  );
}

function qualificationJobGate(qualification) {
  if (qualification?.["runs-on"] !== "macos-15") return false;
  if (qualification.needs !== "authorize") return false;
  const steps = qualification.steps;
  const index = (name) => steps.findIndex((step) => step.name === name);
  const install = index("Install Chromium for customer-shape qualification");
  const qualify = index("Run customer-shape qualification");
  if (install < 0 || qualify <= install) return false;
  const installStep = steps[install];
  const qualifyStep = steps[qualify];
  return (
    qualificationStepGate(installStep, qualifyStep, steps) && ripgrepProvisionGate(steps, qualify)
  );
}

function publishStepsGate(steps) {
  const buildIndex = steps.findIndex(
    (step) => step.name === "Build workspace packages for publisher imports",
  );
  const publishIndex = steps.findIndex((step) => step.name === "Publish package");
  return (
    buildIndex >= 0 &&
    publishIndex > buildIndex &&
    steps[buildIndex]?.run === "npm run build:packages" &&
    unconditionalStep(steps[buildIndex]) &&
    steps[publishIndex]?.run === 'npm run release:publish -- --tag "$NPM_DIST_TAG"'
  );
}

function publishJobGate(publishJob) {
  if (!publishJob.needs?.includes("qualify-customer-shape")) return false;
  if (!publishJob.if?.includes("needs.qualify-customer-shape.result == 'success'")) return false;
  return publishStepsGate(publishJob.steps);
}

function executableGate(source) {
  const { jobs } = parse(source);
  return qualificationJobGate(jobs["qualify-customer-shape"]) && publishJobGate(jobs.publish);
}

function pullRequestGate(source) {
  const qualification = parse(source).jobs.qualify;
  const steps = qualification.steps;
  const qualify = steps.findIndex((step) => step.name === "Run customer-shape qualification");
  return (
    qualification["runs-on"] === "macos-15" &&
    qualify >= 0 &&
    steps[qualify].run === "npm run qualify:coding-workbench:customer-shape" &&
    ripgrepProvisionGate(steps, qualify)
  );
}

function withoutStep(source, jobName, stepName) {
  const modified = parse(source);
  const steps = modified.jobs[jobName].steps;
  const index = steps.findIndex((step) => step.name === stepName);
  if (index < 0) throw new Error(`step missing: ${stepName}`);
  steps.splice(index, 1);
  return stringify(modified);
}

function withStepChange(source, jobName, stepName, change) {
  const modified = parse(source);
  const step = modified.jobs[jobName].steps.find((candidate) => candidate.name === stepName);
  if (step === undefined) throw new Error(`step missing: ${stepName}`);
  change(step);
  return stringify(modified);
}

describe("customer-shape publish gate", () => {
  it("analyzes the failed turn by run id in the installed qualifier", () => {
    expect(runIdLookupGate(qualifier)).toBe(true);
  });

  it("rejects a qualifier that analyzes the request twice instead of the run", () => {
    const weakened = qualifier.replace(
      '"--correlation-id", correlations.runId, "--json"',
      '"--correlation-id", correlations.diagnosticId, "--json"',
    );
    expect(weakened).not.toBe(qualifier);
    expect(runIdLookupGate(weakened)).toBe(false);
  });

  it("runs the bounded staged Yarn Workbench journey on macOS before npm publication", () => {
    expect(executableGate(workflow)).toBe(true);
  });

  it("rejects an on-demand Chromium installer instead of the pinned local CLI", () => {
    const weakened = workflow.replace(
      "run: node node_modules/playwright/cli.js install --with-deps chromium",
      "run: npx playwright install --with-deps chromium",
    );
    expect(weakened).not.toBe(workflow);
    expect(executableGate(weakened)).toBe(false);
  });

  it("rejects a comment that mentions qualification when the executable step is bypassed", () => {
    const bypassed = workflow.replace(
      "run: npm run qualify:coding-workbench:customer-shape",
      "run: echo bypassed\n        # run: npm run qualify:coding-workbench:customer-shape",
    );
    expect(executableGate(bypassed)).toBe(false);
  });

  it("rejects a publish job whose clean runner never builds publisher imports", () => {
    const modified = parse(workflow);
    const step = modified.jobs.publish.steps.find(
      (candidate) => candidate.name === "Build workspace packages for publisher imports",
    );
    if (step === undefined) throw new Error("publisher build step missing");
    step.run = "echo bypassed";
    expect(executableGate(stringify(modified))).toBe(false);
  });

  it("rejects a conditional publisher build that publication could skip", () => {
    const modified = parse(workflow);
    const step = modified.jobs.publish.steps.find(
      (candidate) => candidate.name === "Build workspace packages for publisher imports",
    );
    if (step === undefined) throw new Error("publisher build step missing");
    step.if = "false";
    expect(executableGate(stringify(modified))).toBe(false);
  });

  it.each(["shell", "working-directory"])(
    "rejects a qualification step with a %s execution override",
    (property) => {
      const modified = parse(workflow);
      const step = modified.jobs["qualify-customer-shape"].steps.find(
        (candidate) => candidate.name === "Run customer-shape qualification",
      );
      if (step === undefined) throw new Error("qualification step missing");
      step[property] = property === "shell" ? 'bash -c "true" -- {0}' : "scripts";
      expect(executableGate(stringify(modified))).toBe(false);
    },
  );
});

describe("customer-shape qualification provisions the pinned ripgrep", () => {
  const PROVISION = "Provision the pinned ripgrep runtime";

  it("provisions it before the staged journey on the release and pull-request lanes", () => {
    expect(executableGate(workflow)).toBe(true);
    expect(pullRequestGate(pullRequestWorkflow)).toBe(true);
  });

  it("rejects a release qualification that never provisions it", () => {
    const weakened = withoutStep(workflow, "qualify-customer-shape", PROVISION);
    expect(executableGate(weakened)).toBe(false);
  });

  it("rejects a pull-request qualification that never provisions it", () => {
    const weakened = withoutStep(pullRequestWorkflow, "qualify", PROVISION);
    expect(pullRequestGate(weakened)).toBe(false);
  });

  it("rejects a provision step that does not run the repository script", () => {
    const change = (step) => {
      step.run = "echo provisioned";
    };
    expect(
      executableGate(withStepChange(workflow, "qualify-customer-shape", PROVISION, change)),
    ).toBe(false);
    expect(pullRequestGate(withStepChange(pullRequestWorkflow, "qualify", PROVISION, change))).toBe(
      false,
    );
  });

  it("rejects a provision step the lane could skip", () => {
    const change = (step) => {
      step.if = "false";
    };
    expect(
      executableGate(withStepChange(workflow, "qualify-customer-shape", PROVISION, change)),
    ).toBe(false);
    expect(pullRequestGate(withStepChange(pullRequestWorkflow, "qualify", PROVISION, change))).toBe(
      false,
    );
  });

  it("rejects a provision step that only runs after the qualification it feeds", () => {
    for (const [source, jobName, gate] of [
      [workflow, "qualify-customer-shape", executableGate],
      [pullRequestWorkflow, "qualify", pullRequestGate],
    ]) {
      const modified = parse(source);
      const steps = modified.jobs[jobName].steps;
      const [provision] = steps.splice(
        steps.findIndex((step) => step.name === PROVISION),
        1,
      );
      steps.push(provision);
      expect(gate(stringify(modified))).toBe(false);
    }
  });
});
