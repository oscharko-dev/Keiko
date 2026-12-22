import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  assertCustomerReceipt,
  profileCases,
  PROFILES,
  readCustomerProfile,
} from "../testing/release-lab/customer-receipts.mjs";

const HEX = "a".repeat(64);
const identity = {
  commit: "b".repeat(40),
  runId: "123",
  attempt: "2",
  labVersion: "1+c84e3df9e410",
};
const stage = { version: "2.0.0", sha256: HEX };
const windowsProfile = "windows-application-control";

function receipt(row) {
  return {
    ...identity,
    schemaVersion: 1,
    profile: windowsProfile,
    ...row,
    tarballSha256: HEX,
    elapsedMs: 120_000,
  };
}

function withReceipts(visit) {
  const dir = mkdtempSync(join(tmpdir(), "customer-receipt-test-"));
  try {
    for (const row of profileCases(windowsProfile, stage.version)) {
      writeFileSync(join(dir, `${row.file}.json`), JSON.stringify(receipt(row)));
    }
    visit(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("customer environment verdict", () => {
  it("requires the historical product failure and gives Windows availability no sandbox verdict", () => {
    expect(profileCases(windowsProfile)).toEqual([
      { file: "negative", version: "1.7.1", verdict: "supervisor-blocked" },
      { file: "reference", version: "1.7.2", verdict: "process-guard-unavailable" },
    ]);
    expect(profileCases(windowsProfile, "2.0.0")).toEqual([
      { file: "staged", version: "2.0.0", verdict: "process-guard-unavailable" },
    ]);
    expect(profileCases("workbench-memory")[0]).toEqual({
      file: "negative",
      version: "1.7.0",
      verdict: "memory-admission-wait",
    });
    for (const profile of ["workbench-recovery", "pod-turns"]) {
      expect(profileCases(profile)[0]).toMatchObject({ file: "negative", version: "1.7.1" });
    }
  });

  it("requires the exact receipt set and the nominated release archive", () => {
    withReceipts((dir) => {
      expect(readCustomerProfile(dir, windowsProfile, identity, stage)).toHaveLength(1);
      expect(() =>
        readCustomerProfile(dir, windowsProfile, identity, { ...stage, sha256: "f".repeat(64) }),
      ).toThrow("invalid or unexpected");
      rmSync(join(dir, "staged.json"));
      expect(() => readCustomerProfile(dir, windowsProfile, identity, stage)).toThrow(
        "missing or extra",
      );
    });
  });

  it("rejects extra or duplicate receipts", () => {
    withReceipts((dir) => {
      writeFileSync(join(dir, "staged-copy.json"), readFileSync(join(dir, "staged.json")));
      expect(() => readCustomerProfile(dir, windowsProfile, identity, stage)).toThrow(
        "missing or extra",
      );
    });
  });

  it.each([
    { verdict: "skipped" },
    { verdict: "sandbox-green" },
    { verdict: "setup-failed" },
    { attempt: "1" },
    { labVersion: "0+unknown" },
    { tarballSha256: [HEX] },
    { elapsedMs: 0 },
    { unreviewed: true },
  ])("rejects an invalid receipt %j", (change) => {
    const [row] = profileCases(windowsProfile, stage.version);
    const expected = {
      ...identity,
      profile: windowsProfile,
      schemaVersion: 1,
      ...row,
      stagedSha256: HEX,
    };
    expect(() => assertCustomerReceipt({ ...receipt(row), ...change }, expected)).toThrow(
      "invalid or unexpected",
    );
  });
});

describe("customer environment release workflow", () => {
  it("qualifies the one npm stage on the portable tag build's parallel path", () => {
    const { jobs } = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
    const {
      ["stage-npm-root"]: stage,
      ["customer-environment"]: gate,
      ["customer-controls"]: controls,
    } = jobs;
    expect(stage.needs).toBe("release-inputs");
    expect(controls.needs).toBe("release-inputs");
    expect(controls.if).toBe(stage.if);
    expect(controls.with).toEqual({ qualify_stage: false, tag_controls: true });
    expect(controls.uses).toBe(gate.uses);
    expect(gate).toMatchObject({
      needs: ["release-inputs", "stage-npm-root"],
      uses: "./.github/workflows/customer-environment-release-gate.yml",
      with: {
        qualify_stage: true,
        staged_root_artifact_id: "${{ needs.stage-npm-root.outputs.artifact-id }}",
        staged_root_sha256: "${{ needs.stage-npm-root.outputs.sha256 }}",
      },
    });
    expect(gate.if).toBe(
      stage.if.replace(" }}", " && needs.stage-npm-root.result == 'success' }}"),
    );
    for (const field of ["staged_root_artifact_id", "staged_root_sha256"]) {
      expect(gate.with[field]).toBe(jobs["qualify-npm-runtime"].with[field]);
    }
    const release = parse(readFileSync(".github/workflows/release.yml", "utf8"));
    for (const id of ["stage-npm-root", "qualify-npm-runtime", "customer-environment"]) {
      expect(release.jobs[id]).toBeUndefined();
    }
  });

  it("dispatches calibration from the existing workflow on the feature branch only", () => {
    const workflow = parse(
      readFileSync(".github/workflows/coding-workbench-customer-shape.yml", "utf8"),
    );
    const { jobs } = workflow;
    const { "calibrate-customer-environment": calibration, ...qualification } = jobs;
    expect(workflow.on.workflow_dispatch.inputs.calibrate_customer_environment).toMatchObject({
      type: "boolean",
      default: false,
    });
    expect(calibration).toMatchObject({
      if: "github.event_name == 'workflow_dispatch' && github.ref_type == 'branch' && inputs.calibrate_customer_environment",
      uses: "./.github/workflows/customer-environment-release-gate.yml",
      with: { qualify_stage: false },
    });
    expect(
      Object.fromEntries(Object.entries(qualification).map(([id, job]) => [id, job.if])),
    ).toEqual({
      "published-install":
        "github.event_name == 'workflow_dispatch' && inputs.published_install && !inputs.qualify_npm_runtime && !inputs.calibrate_customer_environment",
      qualify:
        "${{ !inputs.qualify_npm_runtime && !inputs.npm_runtime_candidate && !inputs.calibrate_customer_environment }}",
      "repository-relay":
        "${{ !inputs.qualify_npm_runtime && !inputs.npm_runtime_candidate && !inputs.calibrate_customer_environment }}",
      "qualify-npm-runtime":
        "${{ (inputs.qualify_npm_runtime || inputs.npm_runtime_candidate) && !inputs.calibrate_customer_environment }}",
    });
    const portable = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
    expect(portable.jobs["qualify-npm-runtime"].permissions).toEqual({
      actions: "read",
      contents: "read",
    });
    expect(calibration.permissions).toEqual({ actions: "read", contents: "read" });
  });

  it("requires the complete standard runner profile set without optional lane failures", () => {
    const { jobs } = parse(
      readFileSync(".github/workflows/customer-environment-release-gate.yml", "utf8"),
    );
    const { exercise, required } = jobs;
    const cases = exercise.strategy.matrix.include;
    expect(cases.map(({ profile }) => profile)).toEqual(Object.keys(PROFILES));
    expect(cases.map(({ runner }) => runner)).toEqual([
      "windows-2025",
      "macos-15",
      "macos-15",
      "ubuntu-24.04",
      "windows-2025",
    ]);
    expect(JSON.stringify(jobs)).not.toContain("continue-on-error");
    const requireStage = exercise.steps.find(
      ({ name }) => name === "Require the stage identity on a release",
    );
    expect(requireStage.if).toBe(
      "inputs.qualify_stage || (startsWith(github.ref, 'refs/tags/') && !inputs.tag_controls)",
    );
    expect(requireStage.run).toContain(
      "throw 'The release must qualify its exact staged npm tarball'",
    );
    expect(required.needs).toBe("exercise");
    expect(required.steps[0].run).toBe('test "$PROFILE_JOBS" = success');
    const summary = required.steps.find(
      ({ name }) => name === "Verify the exact result set and report runner minutes",
    );
    expect(summary.run).toContain("customer-summary.mjs");
    expect(required.steps.at(-1)).toMatchObject({
      name: "Retain the tag-build approval of the staged npm root",
      if: requireStage.if,
      with: {
        name: "customer-qualified-npm-root-${{ inputs.staged_root_artifact_id }}-${{ github.run_attempt }}",
      },
    });
    const checkout = exercise.steps.find(({ uses }) =>
      String(uses).startsWith("actions/checkout@"),
    );
    expect(checkout.with.ref).toBe("${{ github.sha }}");
  });
});
