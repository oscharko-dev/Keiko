import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
  PORTABLE_ASSETS_ARTIFACT_NAME,
  resolvePortableAssetsManifest,
  validatePortableAssetsRunSnapshot,
  writeGithubOutput,
} from "../resolve-release-portable-assets.mjs";
import {
  envValue,
  portableReleaseAuthorityFailures,
} from "../check-release-required-workflow-names.mjs";
import { loadPortableRuntimeApprovals } from "../portable-runtime-approvals.mjs";
import { stageArgumentsForTarget } from "../run-portable-assets-stage.mjs";
import { RUNTIME_ACTIVATION_RELATIVE_PATH } from "../runtime-activation-manifest.mjs";
import {
  redactedWindowsSigningError,
  validateAzureArtifactSigningConfig,
} from "../windows-portable-signing.mjs";

const portableWorkflow = readFileSync(".github/workflows/portable-assets.yml", "utf8");
const portableWorkflowDocument = parse(portableWorkflow);
const releaseWorkflow = readFileSync(".github/workflows/release.yml", "utf8");
const releaseAdvanceWorkflow = readFileSync(".github/workflows/release-advance.yml", "utf8");

function workflowJob(name) {
  return portableWorkflowDocument.jobs[name];
}

function jobNeeds(job) {
  return Array.isArray(job.needs) ? job.needs : [job.needs].filter(Boolean);
}

function namedStep(job, name) {
  const step = job.steps.find((entry) => entry.name === name);
  if (step === undefined) throw new Error(`missing workflow step: ${name}`);
  return step;
}

describe("Windows runtime helper workflow toolchain", () => {
  it.each([
    [
      "windows-gateway-confinement.yml",
      "filter-lifecycle",
      "Exercise the installed service lifecycle",
    ],
    [
      "windows-gateway-confinement.yml",
      "relay-confinement",
      "Build the runtime supervisor as the release does",
    ],
    ["windows-step-node.yml", "verify", "Build the runtime supervisor as the release does"],
  ])("installs the pinned toolchain in %s (%s) before %s", (file, jobName, firstCompile) => {
    const jobs = parse(readFileSync(join(".github/workflows", file), "utf8")).jobs;
    const job = jobs[jobName];
    const install = namedStep(job, "Install the pinned Windows runtime toolchain");
    const compile = namedStep(job, firstCompile);
    expect(job["runs-on"]).toBe("windows-2025");
    expect(install.if).toBeUndefined();
    expect(install.run).toBe(
      "pwsh -NoProfile -NonInteractive -File scripts/install-windows-runtime-toolchain.ps1",
    );
    expect(job.steps.indexOf(install)).toBeLessThan(job.steps.indexOf(compile));
    if (jobName === "verify") {
      expect(jobs.build.steps.some((step) => step.name === install.name)).toBe(false);
    }
    if (jobName === "relay-confinement") {
      expect(namedStep(job, "Prove the relay plan and port-rewrite rules").run).toBe(
        "node scripts/testing/test-windows-gateway-relay-plan.mjs",
      );
    }
  });
});

describe("portable release-trust workflow", () => {
  it("builds and natively smokes the three stable targets without Apple or Microsoft signing", () => {
    const stage = workflowJob("stage");
    expect(stage.strategy.matrix.include).toEqual([
      { platform_target: "windows-x64", runner: "windows-2025" },
      { platform_target: "macos-arm64", runner: "macos-15" },
      { platform_target: "macos-x64", runner: "macos-15-intel" },
    ]);
    expect(stage.if).toContain("github.event_name == 'push'");
    expect(namedStep(stage, "Stage stable unsigned runtime for Keiko release trust").run).toContain(
      "--release",
    );
    expect(namedStep(stage, "Functionally smoke the staged USearch addon")).toBeDefined();
    expect(namedStep(stage, "Smoke test the staged artifact")).toBeDefined();
    expect(namedStep(stage, "Functionally smoke the unsigned secure-read helper").run).toContain(
      "--load",
    );
    expect(namedStep(stage, "Build unsigned Windows setup companion").if).toBe(
      "runner.os == 'Windows'",
    );
    // #4851: linux-x64 is no longer built, qualified or released.
    expect(portableWorkflow).not.toMatch(/--target linux-x64|portable-stage-linux-x64/u);
  });

  it("uses the pinned Windows toolchain before both stable and manual non-evaluation staging", () => {
    const stage = workflowJob("stage");
    const install = namedStep(stage, "Install the pinned Windows runtime toolchain");
    const stable = namedStep(stage, "Stage stable unsigned runtime for Keiko release trust");
    const manual = namedStep(stage, "Stage unsigned runtime for manual smoke");
    expect(install.if).toBe("matrix.platform_target == 'windows-x64'");
    expect(install.run).toBe(
      "pwsh -NoProfile -NonInteractive -File scripts/install-windows-runtime-toolchain.ps1",
    );
    expect(stage.steps.indexOf(install)).toBeLessThan(stage.steps.indexOf(stable));
    expect(stage.steps.indexOf(install)).toBeLessThan(stage.steps.indexOf(manual));
    expect(manual.if).toBe(
      "${{ github.event_name == 'workflow_dispatch' && !inputs.evaluation_build }}",
    );
    expect(stable.run).toBe(manual.run + " --release");

    const script = "scripts/run-portable-assets-stage.mjs";
    expect(manual.run).toBe(`node ${script} --target \${{ matrix.platform_target }}`);
    const args = stageArgumentsForTarget(
      { target: "windows-x64", outDir: "staging", payloadRoot: "not-provisioned", release: false },
      loadPortableRuntimeApprovals(process.cwd()),
      "a".repeat(40),
      "1.5.15",
    );
    expect(args.slice(0, 3)).toEqual([
      "scripts/stage-portable-runtime.mjs",
      "--target",
      "windows-x64",
    ]);
    expect(args).not.toContain("--evaluation-build");
    expect(args).not.toContain("--release-build");
  });

  // OpenCode's glob/grep tools run ripgrep (#3897). The stager refuses to build a payload without
  // the digest-verified binary, so every stage job must provision it first and prove the staged
  // copy runs before anything downstream trusts the artifact.
  it.each([["stage", "${{ matrix.platform_target }}"]])(
    "provisions and functionally smokes the pinned ripgrep in %s",
    (jobName, target) => {
      const steps = workflowJob(jobName).steps;
      const indexOf = (name) => steps.findIndex((step) => step.name === name);
      const provision = indexOf("Provision the pinned ripgrep runtime");
      const prepare = indexOf("Prepare approved sidecar payloads");
      const smoke = indexOf("Functionally smoke the staged ripgrep executable");
      const usearchSmoke = indexOf("Functionally smoke the staged USearch addon");
      const launchSmoke = indexOf("Smoke test the staged artifact");
      expect(steps[provision].run).toBe("npm run provision:ripgrep");
      expect(steps[provision].if).toBeUndefined();
      expect(provision).toBeGreaterThan(-1);
      expect(provision).toBeLessThan(prepare);
      expect(steps[smoke].run).toBe(
        `node scripts/smoke-portable-ripgrep.mjs .portable-runtime/staging/${target} ${target}`,
      );
      expect(steps[smoke].if).toBeUndefined();
      expect(smoke).toBeGreaterThan(usearchSmoke);
      expect(smoke).toBeLessThan(launchSmoke);
      // The staging commands, whichever variant a trigger selects, all sit between the two.
      const stages = steps
        .map((step, index) => ({ step, index }))
        .filter(({ step }) => step.run?.startsWith("node scripts/run-portable-assets-stage.mjs"));
      expect(stages.length).toBeGreaterThan(0);
      for (const { index } of stages) {
        expect(index).toBeGreaterThan(provision);
        expect(index).toBeLessThan(smoke);
      }
    },
  );

  it("keeps native signing optional and out of the release authority path", () => {
    expect(Object.keys(portableWorkflowDocument.jobs)).toEqual([
      "prioritize-release",
      "stage",
      "secure-read-harness",
      "release-inputs",
      "qualify-customer-shape",
      "native-boundary",
      "assemble",
      "stage-npm-root",
      "qualify-npm-runtime",
    ]);
    expect(portableWorkflow).not.toMatch(
      /AZURE_|APPLE_|artifact-signing-action|notarytool|codesign/u,
    );
    expect(workflowJob("stage").environment).toBeUndefined();
    expect(workflowJob("stage").permissions).toEqual({
      contents: "read",
    });
    // The protected release environment still gates a stable tag build (#4851 moved it from the
    // retired Linux release job to release-inputs, whose success assemble needs). A dispatch and a
    // dev rehearsal never enter it, and no job but release-inputs references an environment.
    const inputs = workflowJob("release-inputs");
    expect(inputs.environment).toBe(
      "${{ github.event_name == 'push' && 'portable-release-signing' || '' }}",
    );
    expect(inputs.if).not.toContain("refs/heads/dev");
    for (const [name, job] of Object.entries(portableWorkflowDocument.jobs)) {
      if (name !== "release-inputs") expect(job.environment, name).toBeUndefined();
    }
    expect(inputs.permissions).toEqual({
      actions: "read",
      checks: "read",
      contents: "read",
      "pull-requests": "read",
    });
    expect(JSON.stringify(inputs)).not.toMatch(/secrets\./u);
  });

  it("assembles only a complete stable matrix and keeps attestations supplementary", () => {
    const assemble = workflowJob("assemble");
    expect(assemble.needs).toEqual(["stage", "secure-read-harness", "release-inputs"]);
    expect(assemble.if).toContain("needs.stage.result == 'success'");
    // #4931: the adversarial harness runs beside staging, and its failure still stops assembly.
    expect(assemble.if).toContain("needs.secure-read-harness.result == 'success'");
    const harness = workflowJob("secure-read-harness");
    expect(harness.needs).toBe("release-inputs");
    expect(harness.if).toContain("needs.release-inputs.result == 'success'");
    expect(harness.strategy.matrix.include).toBe(
      "${{ fromJSON(needs.release-inputs.outputs.secure-read-matrix) }}",
    );
    expect(namedStep(harness, "Run executable secure-read adversarial harness").run).toBe(
      "node native/secure-workspace-read/test-protocol.mjs",
    );
    // A stable tag assembles only after its release inputs were judged; a dev rehearsal leaves them
    // to Core quality and may find the job skipped, never failed.
    expect(assemble.if).toContain("needs.release-inputs.result == 'success'");
    expect(assemble.if).toContain("!contains(github.ref_name, '-')");
    expect(assemble.permissions).toEqual({
      attestations: "write",
      contents: "read",
      "id-token": "write",
    });
    const bundleName = namedStep(assemble, "Upload release-trust candidate bundle").with.name;
    expect(bundleName).toBe(PORTABLE_ASSETS_ARTIFACT_NAME);
    expect(assemble.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(assemble.steps.filter((step) => step.uses?.startsWith("actions/attest@"))).toHaveLength(
      5,
    );
  });

  it("uses the protected publisher as the sole private-key boundary", () => {
    expect(releaseWorkflow).toContain("environment: npm-publish");
    expect(releaseWorkflow).toContain(
      "KEIKO_PORTABLE_RELEASE_SIGNING_KEY: ${{ secrets.KEIKO_PORTABLE_RELEASE_SIGNING_KEY }}",
    );
    expect(portableWorkflow).not.toContain("KEIKO_PORTABLE_RELEASE_SIGNING_KEY");
  });

  it("retains an explicit dispatch-only evaluation lane", () => {
    const input = portableWorkflowDocument.on.workflow_dispatch.inputs.evaluation_build;
    expect(input).toMatchObject({ default: false, required: false, type: "boolean" });
    const stage = workflowJob("stage");
    const evaluation = namedStep(stage, "Stage unsigned evaluation runtime for manual smoke");
    const ordinary = namedStep(stage, "Stage unsigned runtime for manual smoke");
    expect(evaluation.if).toContain("inputs.evaluation_build");
    expect(evaluation.run).toContain("--evaluation");
    expect(ordinary.if).toContain("!inputs.evaluation_build");
    expect(ordinary.run).not.toContain("--evaluation");
  });

  it("keeps the Linux-only isolation action out of the Windows and macOS matrix", () => {
    // The action installs Debian packages and writes a Linux sysctl. Adding it to the three-target
    // matrix would fail on windows-latest and macos-*, so absence there is part of the contract,
    // not an omission.
    const isolation = "./.github/actions/setup-sandbox-isolation";

    for (const name of Object.keys(portableWorkflowDocument.jobs)) {
      expect(
        (workflowJob(name).steps ?? []).some((step) => step.uses === isolation),
        `${name} must not call the Linux-only isolation action`,
      ).toBe(false);
    }
  });

  it("bounds each artifact download attempt and makes the second attempt the last", () => {
    // ADR-0139 D6: actions/download-artifact retries only a stream that stays silent for 30
    // seconds. On 2026-12-10 a 958 MB tree that normally arrives in under a minute trickled for 23
    // minutes and the fresh qualification ran out of its budget, which turned dev red.
    for (const id of ["assemble"]) {
      const job = workflowJob(id);
      const downloads = job.steps.filter((step) =>
        /^actions\/download-artifact@/u.test(String(step.uses)),
      );
      expect(downloads, id).toHaveLength(2);
      const [first, last] = downloads;
      const retry = `\${{ steps.${String(first.id)}.outcome != 'success' }}`;
      expect(typeof first.id, id).toBe("string");
      expect(first["continue-on-error"], id).toBe(true);
      expect(first["timeout-minutes"], id).toBeGreaterThan(0);
      expect(last.if, id).toBe(retry);
      expect(last["continue-on-error"], id).toBeUndefined();
      expect(last["timeout-minutes"], id).toBe(first["timeout-minutes"]);
      expect(last.with, id).toEqual(first.with);
      const discard = job.steps[job.steps.indexOf(last) - 1];
      expect(discard?.if, id).toBe(retry);
      expect(String(discard?.run), id).toMatch(/^rm -rf /u);
      // Both attempts at their bound still leave the job most of its budget for its own work.
      expect(2 * first["timeout-minutes"], id).toBeLessThan(job["timeout-minutes"] * 0.75);
    }
  });

  it("uploads every staged tree with the hidden evidence directory the contract requires", () => {
    // The portable contract keeps its evidence under .portable/ — runtime-activation.json and
    // runtime-qualification.json. upload-artifact excludes hidden files by default
    // (include-hidden-files: 'false' at the pinned v7.0.1), so every portable-stage-* zip shipped
    // a tree with no evidence in it. The staging jobs stayed green because their smoke steps run
    // on the local tree before the upload, and the Linux hand-off stayed green because a tar
    // carries dotfiles; assemble is the first consumer that reads them, and it had never run. On
    // the v1.0.0 release of 2026-09-13 it failed with "missing runtime activation manifest".
    // A single file uploaded with archive: false is exempt: it is not a tree, and a tar keeps its
    // own hidden entries.
    expect(RUNTIME_ACTIVATION_RELATIVE_PATH.startsWith(".")).toBe(true);

    const uploads = Object.entries(portableWorkflowDocument.jobs).flatMap(([name, job]) =>
      (job.steps ?? [])
        .filter((step) => String(step.uses ?? "").startsWith("actions/upload-artifact"))
        .map((step) => ({ name, with: step.with ?? {} })),
    );

    expect(uploads.length).toBeGreaterThan(0);
    for (const upload of uploads) {
      if (upload.with.archive === false) continue;
      expect(
        upload.with["include-hidden-files"],
        `${upload.name} uploads a tree whose ${RUNTIME_ACTIVATION_RELATIVE_PATH} would be dropped`,
      ).toBe(true);
    }
  });

  it("pins the workflow that starts a publish to the release workflow authority", () => {
    // ADR-0177 D9 moved the release-required check verification that gates a publish from the
    // stable build's handoff to release-advance.yml, so the authority pin moves with it. The build
    // keeps no copy: an authority nothing reads could only drift unnoticed.
    expect(envValue(portableWorkflow, "RELEASE_BASE_BRANCH")).toBeUndefined();
    expect(envValue(portableWorkflow, "RELEASE_REQUIRED_CHECKS")).toBeUndefined();
    expect(portableReleaseAuthorityFailures(releaseWorkflow, releaseAdvanceWorkflow)).toEqual([]);
    const releaseBaseBranch = envValue(releaseWorkflow, "RELEASE_BASE_BRANCH");
    expect(releaseBaseBranch).toMatch(/^release\/\d+\.\d+$/u);
    expect(
      portableReleaseAuthorityFailures(
        releaseWorkflow,
        releaseAdvanceWorkflow.replace(releaseBaseBranch, "release/drift"),
      ),
    ).toEqual(["RELEASE_BASE_BRANCH"]);
    expect(
      portableReleaseAuthorityFailures(
        releaseWorkflow,
        releaseAdvanceWorkflow.replace('"ui"]', '"drift"]'),
      ),
    ).toEqual(["RELEASE_REQUIRED_CHECKS"]);
  });
});

let currentRoot;

function root() {
  currentRoot = mkdtempSync(join(tmpdir(), "keiko-release-portable-assets-"));
  return currentRoot;
}

function writeBundleManifest(cwd, name = "portable-assets.json") {
  const bundleRoot = join(cwd, ".portable-release-assets");
  mkdirSync(bundleRoot, { recursive: true });
  const manifestPath = join(bundleRoot, name);
  writeFileSync(manifestPath, '{"schemaVersion":1,"artifacts":[]}\n');
  return manifestPath;
}

function latestEnv(overrides = {}) {
  return {
    NPM_DIST_TAG: "latest",
    PORTABLE_ASSETS_ARTIFACT_NAME: "portable-release-assets",
    PORTABLE_ASSETS_MANIFEST: "",
    PORTABLE_ASSETS_RUN_ATTEMPT: "2",
    PORTABLE_ASSETS_RUN_ID: "123456789",
    ...overrides,
  };
}

describe("release workflow portable asset manifest resolution", () => {
  afterEach(() => {
    if (currentRoot !== undefined) {
      rmSync(currentRoot, { recursive: true, force: true });
      currentRoot = undefined;
    }
  });

  it("rejects incomplete reviewed artifact bundle inputs", () => {
    expect(() =>
      resolvePortableAssetsManifest(
        latestEnv({ PORTABLE_ASSETS_ARTIFACT_NAME: "", PORTABLE_ASSETS_RUN_ID: "123456789" }),
        root(),
      ),
    ).toThrow("portable_assets_run_id and portable_assets_artifact_name must be provided together");
  });

  it("returns the canonical manifest path inside the downloaded artifact bundle", () => {
    const cwd = root();
    const manifestPath = writeBundleManifest(cwd);
    expect(resolvePortableAssetsManifest(latestEnv(), cwd)).toBe(realpathSync(manifestPath));
  });

  it.each([
    ["../x.json", "must not escape the downloaded artifact"],
    ["/tmp/x.json", "must be relative to the downloaded artifact"],
  ])("rejects unsafe manifest path %s", (path, message) => {
    const cwd = root();
    writeBundleManifest(cwd);
    expect(() =>
      resolvePortableAssetsManifest(latestEnv({ PORTABLE_ASSETS_MANIFEST: path }), cwd),
    ).toThrow(message);
  });

  it("rejects directory and symlink manifest inputs", () => {
    const cwd = root();
    const bundleRoot = join(cwd, ".portable-release-assets");
    mkdirSync(join(bundleRoot, "portable-assets.json"), { recursive: true });
    expect(() => resolvePortableAssetsManifest(latestEnv(), cwd)).toThrow("regular file");
    rmSync(join(bundleRoot, "portable-assets.json"), { recursive: true, force: true });
    const outside = join(cwd, "outside.json");
    writeFileSync(outside, "{}\n");
    symlinkSync(outside, join(bundleRoot, "portable-assets.json"));
    expect(() => resolvePortableAssetsManifest(latestEnv(), cwd)).toThrow("symbolic link");
  });

  it("writes the resolved manifest to GITHUB_OUTPUT", () => {
    const cwd = root();
    const outputPath = join(cwd, "github-output.txt");
    writeGithubOutput("portable-assets.json", { GITHUB_OUTPUT: outputPath });
    expect(readFileSync(outputPath, "utf8")).toBe("manifest=portable-assets.json\n");
  });
});

describe("stable release tag build", () => {
  it("installs dependencies for each tag and preview staging leg before packaged smokes", () => {
    const stage = workflowJob("stage");
    const dependencies = namedStep(stage, "Install dependencies");
    expect(dependencies.run).toBe("npm ci --ignore-scripts");
    expect(dependencies.if).toBeUndefined();
    expect(stage.steps.indexOf(dependencies)).toBeLessThan(
      stage.steps.indexOf(namedStep(stage, "Smoke test the staged artifact")),
    );
  });
  it("uses the native tarball path for the manual build preview without creating a stable bundle", () => {
    expect(portableWorkflowDocument.on.workflow_dispatch.inputs.package_preview.default).toBe(
      false,
    );
    for (const id of ["stage-npm-root", "qualify-npm-runtime"]) {
      expect(workflowJob(id).if).toContain(
        "github.event_name == 'workflow_dispatch' && inputs.package_preview",
      );
    }
    expect(
      namedStep(workflowJob("stage-npm-root"), "Retain the immutable root tarball").with.name,
    ).toContain("'npm-root-preview'");
    expect(workflowJob("assemble").if).toContain("github.event_name == 'push'");
  });

  it("starts staging and release input verification together", () => {
    expect(portableWorkflowDocument.on.push).toStrictEqual({ tags: ["v*"] });
    for (const id of ["stage", "stage-npm-root", "release-inputs"]) {
      expect(workflowJob(id).needs, id).toBeUndefined();
    }
    expect(workflowJob("qualify-npm-runtime").needs).toBe("stage-npm-root");
    expect(workflowJob("qualify-npm-runtime").if).toContain(
      "needs.stage-npm-root.result == 'success'",
    );
  });

  it("requires the PR source proof of stable tag inputs and checks runtime approvals on manual dispatch", () => {
    for (const id of ["stage", "release-inputs"]) {
      const authority = namedStep(
        workflowJob(id),
        "Validate stable tag and governed release authority",
      );
      expect(authority.if).toContain("startsWith(github.ref, 'refs/tags/v')");
      expect(authority.run).toContain("git rev-list -n 1");
      expect(authority.run).not.toContain("npm run check:");
    }
    const inputs = workflowJob("release-inputs");
    const proof = namedStep(inputs, "Require the merged PR's complete proof");
    expect(proof.run).toBe("node scripts/verify-release-required-checks.mjs");
    expect(proof.env.RELEASE_REQUIRE_MERGED_PR).toBe("true");
    expect(jobNeeds(workflowJob("assemble"))).toContain("release-inputs");
    const dispatch = namedStep(inputs, "Validate approved runtime inputs");
    expect(dispatch.if).toBe("${{ github.event_name == 'workflow_dispatch' }}");
    expect(dispatch.run).toBe("npm run check:portable-approvals");
    const core = parse(readFileSync(".github/workflows/ci.yml", "utf8")).jobs[
      "core-quality"
    ].steps.map((step) => step.run);
    expect(core).toContain("npm run verify:generated -- --package-qualification");
    expect(core).toContain("npm run check:portable-approvals");
  });

  it("builds and assembles exactly the commit that triggered the run", () => {
    // An explicit ref makes actions/checkout fetch that ref's tip when the job starts; on
    // refs/heads/dev that can already be a newer push, while every artifact is bound to GITHUB_SHA.
    for (const [jobName, job] of Object.entries(portableWorkflowDocument.jobs)) {
      // A reusable-workflow call has no steps of its own; its callee checks out github.sha.
      if (job.uses !== undefined) continue;
      const checkout = job.steps.find((step) => String(step.uses).startsWith("actions/checkout@"));
      expect(checkout, `${jobName} checkout`).toBeDefined();
      expect(checkout.with?.ref, `${jobName} must check out the event commit`).toBeUndefined();
    }
    for (const jobName of ["stage", "release-inputs", "stage-npm-root"]) {
      const { steps } = workflowJob(jobName);
      const verify = steps.findIndex((step) => step.name === "Verify checked-out commit");
      expect(verify, `${jobName} verifies its commit`).toBeGreaterThan(0);
      expect(steps[verify].run).toBe('test "$(git rev-parse HEAD)" = "$GITHUB_SHA"');
      expect(steps[verify].if, `${jobName} verification is unconditional`).toBeUndefined();
      steps.forEach((step, index) => {
        if (index !== verify && String(step.run).includes("GITHUB_SHA")) {
          expect(
            index,
            `${jobName}: ${String(step.name)} runs after the commit check`,
          ).toBeGreaterThan(verify);
        }
      });
    }
    // The Windows leg runs pwsh by default; the check is bash.
    expect(namedStep(workflowJob("stage"), "Verify checked-out commit").shell).toBe("bash");
  });

  it("keeps every secret-bearing step off the rehearsal lane", () => {
    // Environment separation keeps signing credentials away from a rehearsal only while no step reads
    // a secret on the rehearsal lane, so a step may read one only behind a reviewed stable-tag
    // condition.
    const stableTagOnly = new Set([
      "${{ startsWith(github.ref, 'refs/tags/v') }}",
      "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') }}",
    ]);
    for (const [jobName, job] of Object.entries(portableWorkflowDocument.jobs)) {
      const { steps, ...jobSettings } = job;
      expect(JSON.stringify(jobSettings), `${jobName} job settings`).not.toContain("secrets.");
      for (const step of steps ?? []) {
        if (!JSON.stringify(step).includes("secrets.")) continue;
        expect(stableTagOnly.has(step.if), `${jobName}: ${String(step.name)}`).toBe(true);
      }
    }
    expect(JSON.stringify(portableWorkflowDocument.env ?? {})).not.toContain("secrets.");
  });

  it("checks the release tag a rehearsal would cut, derived from the version", () => {
    const run = namedStep(
      workflowJob("assemble"),
      "Assemble and validate the release asset bundle",
    ).run;
    expect(run).toContain('--release-tag "v$(node -p');
    expect(run).not.toContain("GITHUB_REF_NAME");
  });
});

describe("portable asset workflow run resolution", () => {
  const config = {
    artifactName: "portable-release-assets",
    releaseTag: "v0.2.15",
    repository: "oscharko-dev/Keiko",
    runAttempt: "2",
    runId: "123456789",
    sha: "a".repeat(40),
  };
  const run = {
    conclusion: "success",
    event: "push",
    head_branch: "v0.2.15",
    head_sha: "a".repeat(40),
    id: 123456789,
    path: ".github/workflows/portable-assets.yml@refs/tags/v0.2.15",
    repository: { full_name: "oscharko-dev/Keiko" },
    run_attempt: 2,
    status: "completed",
  };
  const artifacts = {
    artifacts: [
      { expired: false, id: 777, name: "portable-release-assets", workflow_run: { id: 123456789 } },
    ],
  };

  it("accepts one canonical artifact from the exact successful stable push", () => {
    expect(validatePortableAssetsRunSnapshot(config, run, artifacts)).toEqual({
      artifactId: 777,
      runAttempt: 2,
    });
  });

  it("refuses a dev rehearsal run and its rehearsal bundle", () => {
    const rehearsal = {
      ...run,
      head_branch: "dev",
      path: ".github/workflows/portable-assets.yml@refs/heads/dev",
    };
    expect(() => validatePortableAssetsRunSnapshot(config, rehearsal, artifacts)).toThrow(
      "stable tag",
    );
    const rehearsalBundle = {
      artifacts: [{ ...artifacts.artifacts[0], name: "portable-rehearsal-assets" }],
    };
    expect(() => validatePortableAssetsRunSnapshot(config, run, rehearsalBundle)).toThrow(
      "exactly one canonical portable asset artifact is required",
    );
  });

  it.each([
    ["workflow", { path: ".github/workflows/ci.yml" }, artifacts, "workflow path"],
    ["event", { event: "workflow_dispatch" }, artifacts, "event"],
    ["conclusion", { conclusion: "failure" }, artifacts, "conclusion"],
    ["SHA", { head_sha: "b".repeat(40) }, artifacts, "head SHA"],
    ["attempt", { run_attempt: 3 }, artifacts, "run attempt"],
    ["expired", {}, { artifacts: [{ ...artifacts.artifacts[0], expired: true }] }, "expired"],
  ])("rejects wrong %s metadata", (_name, runPatch, artifactValue, message) => {
    expect(() =>
      validatePortableAssetsRunSnapshot(config, { ...run, ...runPatch }, artifactValue),
    ).toThrow(message);
  });
});

describe("optional Windows Artifact Signing configuration", () => {
  function config(endpoint = "https://eus.codesigning.azure.net/") {
    return {
      AZURE_CLIENT_ID: "11111111-1111-1111-1111-111111111111",
      AZURE_TENANT_ID: "22222222-2222-2222-2222-222222222222",
      AZURE_SUBSCRIPTION_ID: "33333333-3333-3333-3333-333333333333",
      AZURE_ARTIFACT_SIGNING_ENDPOINT: endpoint,
      AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME: "account",
      AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME: "profile",
      AZURE_ARTIFACT_SIGNING_IDENTITY_EKU: "1.3.6.1.4.1.311.97.12345",
    };
  }

  it("keeps the dormant provider parser strict", () => {
    expect(() => validateAzureArtifactSigningConfig(config())).not.toThrow();
    for (const endpoint of [
      "http://eus.codesigning.azure.net/",
      "https://eus.codesigning.azure.net:443/",
      "https://eus.codesigning.azure.net/path",
      "https://eus.codesigning.azure.net.evil.example/",
    ]) {
      expect(() => validateAzureArtifactSigningConfig(config(endpoint)), endpoint).toThrow(
        /service endpoint is invalid/u,
      );
    }
  });

  it("redacts dormant provider failures", () => {
    const missing = config();
    delete missing.AZURE_CLIENT_ID;
    expect(() => validateAzureArtifactSigningConfig(missing)).toThrow(
      "configuration is incomplete",
    );
    expect(redactedWindowsSigningError(new Error("/private/path secret"))).toBe(
      "windows-portable-signing: redacted failure",
    );
  });
});
