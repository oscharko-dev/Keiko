import { registryStepSucceeded } from "../check-published-mac-control.mjs";
import { URLSearchParams } from "node:url";
import { readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, describe, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { parse } from "yaml";
import { releasePlan } from "../lib/mac-proof/release-plan.mjs";
import {
  releaseDefinition,
  requireReleaseProofs,
  requireReleaseContent,
  RELEASE_MAC_CHECKS,
} from "../lib/mac-proof/release.mjs";
import { signedReleaseFixture } from "./support/release-mac-fixture.mjs";
import { stagedArtifact } from "../collect-release-mac-proofs.mjs";
import {
  auditedRelease,
  inspectPublishedControls,
  requiredMeasurements,
  requireHardwareJobs,
} from "../check-published-mac-control.mjs";
import { reviewedDigest } from "../check-published-mac-root.mjs";

const read = (file) => readFileSync(file, "utf8");
const { releaseChecks } = JSON.parse(read("docs/qa/mac-proof.json"));
const sha = "a".repeat(64);

describe("Mac release plans", () => {
  it("binds the signed check list to the three reviewed purposes", () => {
    expect(releaseChecks.map((entry) => entry.id)).toStrictEqual(RELEASE_MAC_CHECKS);
  });
  it("names the stale receipt and recovery action for changed npm bytes before signing", () => {
    const tree = "a".repeat(40);
    const proofs = Object.fromEntries(
      releaseChecks.map((check) => [
        check.id,
        {
          text: JSON.stringify({
            tree,
            definition: releaseDefinition(check, read),
            productSha256: sha,
          }),
        },
      ]),
    );
    const input = {
      tree,
      proofs,
      read,
      register: { releaseChecks },
      productSha256: "b".repeat(64),
    };
    expect(() => requireReleaseContent(input)).toThrow(
      /staged npm package digest differs.*Repeat Mac qualification.*current archive/u,
    );
  });

  it("uses the immutable id from the newest staged attempt even when carried into a rerun", () => {
    const api = (args) =>
      JSON.stringify(
        args.includes("--paginate")
          ? [
              { artifacts: [{ id: 56, name: "npm-root-release-1", expired: false }] },
              {
                artifacts: [
                  { id: 67, name: "npm-root-release-2", expired: false },
                  { id: 78, name: "npm-root-release-4", expired: false },
                ],
              },
            ]
          : { id: 123, run_attempt: 3 },
      );
    expect(stagedArtifact("123", "org/repo", api).id).toBe(67);
    expect(() => stagedArtifact("124", "org/repo", api)).toThrow("stage run changed");
    expect(() => stagedArtifact("wrong", "org/repo", api)).toThrow("authorized staging run");
  });
  it.each(releaseChecks)("executes the real reviewed guest steps for $purpose", (check) => {
    const { steps, minutes } = releasePlan({ check, read, parse, sha });
    expect(minutes).toBeGreaterThan(0);
    expect(steps.map((step) => step.name)).toStrictEqual(check.steps);
    const script = steps.map((step) => step.script).join("\n");
    expect(script).toContain("hw.optional.arm64");
    expect(script).toContain("process.arch");
    expect(script).not.toContain("macos-x64");
    expect(script).not.toContain("npm pack");
    expect(script).not.toContain("::add-mask::");
    for (const name of check.steps)
      expect(steps.find((step) => step.name === name)?.script).toBeTruthy();
    if (check.product === "staged-root") {
      expect(script).toContain("keiko-root.tgz");
      expect(script).toContain(sha);
      expect(script).toContain(
        check.purpose === "fresh-npm-runtime"
          ? "--npm-runtime-release macos-arm64"
          : "--customer-shape-release",
      );
    } else {
      expect(script).toContain("sudo -u keikoqa");
      expect(script).toContain("check-vitest-report-ran.mjs");
      expect(script).not.toContain(sha);
    }
  });
  // The workflow runs the harness through `npm run`, which puts the workspace's tools on PATH.
  // A guest step that calls it directly must find the same tools, or it fails only on the release.
  it.skipIf(process.platform === "win32")(
    "gives every direct harness call the workspace tools that npm run gives the workflow",
    () => {
      const checkout = realpathSync(mkdtempSync(join(tmpdir(), "keiko-release-plan-")));
      try {
        const tool = (path, body) => {
          mkdirSync(dirname(join(checkout, path)), { recursive: true });
          writeFileSync(join(checkout, path), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
        };
        tool("node_modules/.bin/corepack", "exit 0");
        tool("host/node", "command -v corepack");
        const harnessSteps = releaseChecks
          .flatMap((check) => releasePlan({ check, read, parse, sha }).steps)
          .filter((step) => step.script.includes("qualify-coding-workbench-customer-shape.mjs"));
        expect(harnessSteps).toHaveLength(2);
        for (const step of harnessSteps) {
          const run = spawnSync("/bin/bash", ["-euo", "pipefail", "-c", step.script], {
            cwd: checkout,
            env: { PATH: join(checkout, "host"), TMPDIR: checkout },
            encoding: "utf8",
          });
          expect(run.stdout.trim(), step.name).toBe(join(checkout, "node_modules/.bin/corepack"));
        }
      } finally {
        rmSync(checkout, { recursive: true, force: true });
      }
    },
  );
  it("changes the signed definition for a changed standard account action", () => {
    for (const check of releaseChecks) {
      const changed = (path) => read(path) + (path.endsWith("action.yml") ? "# new" : "");
      expect(releaseDefinition(check, changed)).not.toBe(releaseDefinition(check, read));
    }
  });
  it("refuses a correctly signed record after a change to the trusted workflow", () => {
    const directory = mkdtempSync(join(tmpdir(), "mac-journey-"));
    try {
      const tree = "b".repeat(40);
      const bundle = signedReleaseFixture(
        directory,
        tree,
        sha,
        {},
        {
          commit: "1".repeat(40),
          productSha256: sha,
          target: "macos-arm64",
          productOrigin: "staged-release",
          admission: "succeeded",
        },
      );
      const proofs = JSON.parse(read(bundle.path));
      const reference = {
        register: bundle.register,
        tree,
        proof: proofs[RELEASE_MAC_CHECKS[0]],
        measured: sha,
      };
      expect(reviewedDigest(reference)).toBe(sha);
      expect(() => reviewedDigest({ ...reference, measured: "b".repeat(64) })).toThrow("npm bytes");
      expect(() => reviewedDigest({ ...reference, proof: undefined })).toThrow(
        "authenticated reference",
      );
      const input = {
        tree,
        productSha256: sha,
        register: bundle.register,
        proofs,
        read,
        now: Date.now(),
      };
      expect(Object.keys(requireReleaseProofs(input))).toStrictEqual(RELEASE_MAC_CHECKS);
      const edit = (path) => read(path) + (path.endsWith("/release.yml") ? "# updated" : "");
      expect(() => requireReleaseProofs({ ...input, read: edit })).toThrow("workflow inputs");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("Mac release authority", () => {
  const tree = "b".repeat(40);
  const receipt = {
    commit: "1".repeat(40),
    productSha256: sha,
    target: "macos-arm64",
    productOrigin: "staged-release",
    admission: "succeeded",
  };
  const verdict = (damage, tamper = (proofs) => proofs) => {
    const directory = mkdtempSync(join(tmpdir(), "mac-authority-"));
    try {
      const bundle = signedReleaseFixture(directory, tree, sha, damage, receipt);
      const proofs = tamper(JSON.parse(read(bundle.path)));
      const { register } = bundle;
      const input = { tree, productSha256: sha, register, proofs, read, now: Date.now() };
      return () => requireReleaseProofs(input);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
  const first = RELEASE_MAC_CHECKS[0];
  const edited = (change) => (proofs) => ({ ...proofs, [first]: change(proofs[first]) });

  it("accepts the release signer in the release namespace", () => {
    expect(Object.keys(verdict({})())).toStrictEqual(RELEASE_MAC_CHECKS);
  });

  it.each([
    ["a statement of the pull request key", { ciAuthority: true }, undefined],
    ["another namespace of the release key", { namespace: "keiko-mac-proof" }, undefined],
    ["a key nobody registered", { foreignKey: true }, undefined],
    ["changed content", {}, edited((p) => ({ ...p, text: p.text.replace("success", "succes5") }))],
    ["no signature", {}, edited((p) => ({ text: p.text, signature: "" }))],
  ])("refuses %s", (_name, damage, tamper) => {
    expect(verdict(damage, tamper)).toThrow("no registered key signed it");
  });

  it("keeps the registered release signers on hardware keys that sign nothing else", () => {
    const register = JSON.parse(read("docs/qa/mac-proof.json"));
    expect(register.releaseSigners.length).toBeGreaterThan(0);
    for (const key of register.releaseSigners) {
      expect(key).toMatch(/^sk-ecdsa-sha2-nistp256@openssh\.com /u);
      expect(register.signers).not.toContain(key);
    }
  });
});

describe("published Mac monitor", () => {
  const now = Date.parse("2026-12-28T07:00:00Z");
  const old = "2026-12-28T04:00:00Z";
  const night = { id: 1, event: "schedule", status: "completed", created_at: old };
  const item = {
    id: 2,
    event: "workflow_dispatch",
    head_branch: "v1.13.0",
    updated_at: old,
    conclusion: "success",
    run_attempt: 2,
  };
  const run = {
    id: 3,
    event: "workflow_dispatch",
    head_branch: "dev",
    display_title: "Native npm audit of release run 2 attempt 2",
  };
  it("binds a postpublish control to the actual published attempt and excludes the branch request", () => {
    const input = {
      now,
      nights: [night],
      releases: [item, { ...item, id: 4, head_branch: "dev" }],
      after: [run],
    };
    expect(requiredMeasurements(input)).toStrictEqual({ required: [night, run], pending: [] });
    const later = Date.parse("2026-12-29T07:00:00Z");
    const next = { ...night, id: 5, created_at: "2026-12-28T15:00:00Z" };
    expect(() => requiredMeasurements({ ...input, now: later, nights: [next], after: [] })).toThrow(
      "post-publication",
    );
    expect(() => requiredMeasurements({ ...input, now: later, nights: [] })).toThrow("nightly");
    expect(() =>
      requiredMeasurements({
        ...input,
        nights: [{ ...night, status: "queued" }],
      }).required.forEach(() => requireHardwareJobs([])),
    ).toThrow("macos-arm64");
  });
  it("reports a measurement as not yet due until a nightly run after publication was due", () => {
    const published = { ...item, updated_at: "2026-12-28T14:48:00Z" };
    const input = { nights: [], releases: [published], after: [], latest: () => "1.13.0" };
    const waiting = {
      required: [],
      pending: ["nightly Mac control", "post-publication Mac control for v1.13.0"],
    };
    // The first slot after this publication is 29 December 14:17, allowed to start 12 hours late.
    for (const at of ["2026-12-29T13:00:00Z", "2026-12-30T02:16:00Z"]) {
      expect(requiredMeasurements({ ...input, now: Date.parse(at) })).toStrictEqual(waiting);
    }
    expect(() =>
      requiredMeasurements({ ...input, now: Date.parse("2026-12-30T02:17:00Z") }),
    ).toThrow("nightly");
  });
  it("lets a later nightly run stand in for the npm latest release only", () => {
    const later = { ...night, created_at: "2026-12-28T15:00:00Z" };
    const input = {
      now: Date.parse("2026-12-29T07:00:00Z"),
      nights: [later],
      releases: [item],
      after: [],
    };
    expect(requiredMeasurements({ ...input, latest: () => "1.13.0" })).toStrictEqual({
      required: [later],
      pending: [],
    });
    expect(() => requiredMeasurements({ ...input, latest: () => "1.12.0" })).toThrow(
      "post-publication",
    );
  });
  it("never lets a nightly run stand in for a release published to next", () => {
    // The night measures what latest is when it runs; a later promotion does not change that.
    const input = {
      now: Date.parse("2026-12-29T07:00:00Z"),
      nights: [{ ...night, created_at: "2026-12-28T15:00:00Z" }],
      releases: [item],
      after: [],
      latest: () => "1.13.0",
      channel: (version) => (version === "1.13.0" ? "next" : undefined),
    };
    expect(() => requiredMeasurements(input)).toThrow("post-publication");
  });
  it("measures both processors, refuses a missing or queued processor and rejects a red leg", () => {
    const jobs = ["macos-arm64", "macos-x64"].map((target) => ({
      name: "Audit the published npm runtime on " + target,
      conclusion: "success",
      started_at: old,
      completed_at: old,
    }));
    expect(() => requireHardwareJobs(jobs)).not.toThrow();
    for (const conclusion of [null, "failure", "cancelled", "skipped"]) {
      expect(() => requireHardwareJobs([jobs[0], { ...jobs[1], conclusion }])).toThrow("macos-x64");
    }
    expect(() => requireHardwareJobs(jobs.slice(0, 1))).toThrow("macos-x64");
  });
});

it("follows a delayed release attempt beyond page one and refuses a torn run or job list", () => {
  const now = Date.parse("2026-12-29T04:00:00Z");
  const old = "2026-12-28T15:00:00.000Z";
  const follow = {
    event: "workflow_dispatch",
    head_branch: "dev",
    id: 12,
    display_title: "Native npm audit of release run 10 attempt 3",
  };
  const late = {
    id: 10,
    event: "workflow_dispatch",
    head_branch: "v1.13.1",
    conclusion: "success",
    created_at: "2026-12-10T00:00:00Z",
    updated_at: old,
    run_attempt: 3,
  };
  const matrix = ["macos-arm64", "macos-x64"].map((target, index) => ({
    id: index + 1,
    name: "Audit the published npm runtime on " + target,
    conclusion: "success",
    started_at: old,
    completed_at: old,
  }));
  const night = { id: 14, event: "schedule", status: "completed", created_at: old };
  const first = Array.from({ length: 10 }, (_, index) => ({
    ...late,
    id: index + 20,
    head_branch: "dev",
  }));
  const dispatch = [first, [late]];
  let secondTotal = 11;
  const get = (args) => {
    const url = args.at(-1);
    expect(args).toStrictEqual(["api", url]);
    const query = new URLSearchParams(url.split("?")[1]);
    expect(query.get("per_page")).toBe("10");
    const page = Number(query.get("page"));
    expect(page).toBeGreaterThan(0);
    if (url.includes("jobs?")) return JSON.stringify({ total_count: 2, jobs: matrix });
    if (url.includes("/release.yml/runs?"))
      return JSON.stringify({
        total_count: page === 1 ? 11 : secondTotal,
        workflow_runs: dispatch[page - 1] ?? [],
      });
    const item = query.get("event") === "schedule" ? night : follow;
    return JSON.stringify({ total_count: 1, workflow_runs: [item] });
  };
  const observe = () => inspectPublishedControls("org/project", get, now);
  expect(observe()).toStrictEqual([]);
  matrix.pop();
  expect(observe).toThrow("job inventory");
  matrix.push({ ...matrix[0], id: 2, name: "Audit the published npm runtime on macos-x64" });
  secondTotal = 12;
  expect(observe).toThrow("partial hardware");
  secondTotal = 11;
  dispatch[1] = [first[0]];
  expect(observe).toThrow("partial hardware");
  dispatch.pop();
  expect(observe).toThrow("partial hardware");
});

it("continues monitoring when independent portable delivery fails after registry publication", () => {
  const run = { id: 34, run_attempt: 2, head_sha: "1".repeat(40) };
  const publisher = {
    run_id: run.id,
    run_attempt: 2,
    head_sha: run.head_sha,
    name: "Publish to npm",
    conclusion: "failure",
    steps: [
      { name: "Publish package", conclusion: "success" },
      { name: "Wait for the independent portable tag build", conclusion: "failure" },
    ],
  };
  const read = (rows) => registryStepSucceeded({ jobs: rows, total_count: rows.length }, run);
  const partial = { ...publisher, steps: [{ name: "Publish package", conclusion: "failure" }] };
  expect(registryStepSucceeded({ jobs: [partial], total_count: 1 }, run, () => true)).toBe(true);
  expect(registryStepSucceeded({ jobs: [partial], total_count: 1 }, run, () => false)).toBe(false);
  expect(read([publisher])).toBe(true);
  for (const changed of [
    { run_id: 23 },
    { head_sha: "b".repeat(40) },
    { run_attempt: 1 },
    { steps: [] },
    { steps: [{ name: "Publish package", conclusion: "failure" }] },
  ])
    expect(read([{ ...publisher, ...changed }])).toBe(false);
  expect(() => read([publisher, publisher])).toThrow("ambiguous");
  expect(() => registryStepSucceeded({ jobs: [], total_count: 1 }, run)).toThrow("partial");
});

vi.mock("node:child_process", async (original) => {
  const real = await original();
  return { ...real, spawnSync: vi.fn(real.spawnSync) };
});

it("requires a native audit even if npm accepted the bytes but the publisher failed during smoke", () => {
  const npm = vi.mocked(spawnSync);
  const old = npm.getMockImplementation();
  // The first nightly slot after this publication is overdue by now.
  const now = Date.parse("2026-12-30T04:00:00Z");
  const recordedAt = "2026-12-28T15:00:00Z";
  const run = {
    id: 218,
    run_attempt: 3,
    status: "completed",
    event: "workflow_dispatch",
    head_branch: "v1.13.4",
    head_sha: "b".repeat(40),
    created_at: recordedAt,
    updated_at: recordedAt,
    conclusion: "failure",
  };
  const job = {
    name: "Publish to npm",
    run_id: run.id,
    run_attempt: 3,
    head_sha: run.head_sha,
    steps: [{ name: "Publish package", conclusion: "failure" }],
  };
  const night = { ...run, id: 60, event: "schedule", created_at: "2026-12-29T15:00:00Z" };
  function api(args) {
    const path = args.at(-1);
    if (path.includes("/attempts/3/jobs")) return JSON.stringify({ total_count: 1, jobs: [job] });
    if (path.includes("/release.yml/runs"))
      return JSON.stringify({ total_count: 1, workflow_runs: [run] });
    if (path.includes("event=schedule"))
      return JSON.stringify({ total_count: 1, workflow_runs: [night] });
    if (path.includes("event=workflow_dispatch&"))
      return JSON.stringify({ total_count: 0, workflow_runs: [] });
    throw new Error("unexpected MAC evidence source");
  }
  const audit = () => inspectPublishedControls("org/project", api, now);
  try {
    // The bytes were served, and npm `latest` still names the release before: a `next` release.
    npm
      .mockReturnValueOnce({ status: 0, stdout: '"1.13.4"' })
      .mockReturnValueOnce({ status: 0, stdout: '"1.13.3"' });
    expect(audit).toThrow("post-publication");
    npm.mockReturnValueOnce({ status: 1, stderr: "E404" });
    expect(audit).toThrow("unexpected MAC evidence source");
    npm.mockReturnValueOnce({ status: 1, stderr: "unavailable" });
    expect(audit).toThrow("partially published");
    expect(isAbsolute(npm.mock.calls.at(-1)[0])).toBe(true);
    expect(npm.mock.calls.at(-1)[1]).toContain("--registry=https://registry.npmjs.org/");
  } finally {
    npm.mockImplementation(old);
  }
});

// GitHub touches a run again when its retention ends, 90 days after it ran (seen on the run of
// v1.1.13). That touch is no publication.
describe("published Mac monitor and late run updates", () => {
  // The monitor asks npm which release `latest` names. No test reaches the registry for that.
  const newerLatest = () => {
    const npm = vi.mocked(spawnSync);
    const old = npm.getMockImplementation();
    npm.mockImplementation(() => ({ status: 0, stdout: '"9.9.9"' }));
    return () => npm.mockImplementation(old);
  };

  const now = Date.parse("2026-12-30T12:00:00Z");
  const night = {
    id: 14,
    event: "schedule",
    status: "completed",
    created_at: "2026-12-30T00:00:00Z",
  };
  const matrix = ["macos-arm64", "macos-x64"].map((target, index) => ({
    id: index + 1,
    name: "Audit the published npm runtime on " + target,
    conclusion: "success",
    started_at: night.created_at,
    completed_at: night.created_at,
  }));
  const release = {
    id: 36663422771,
    event: "workflow_dispatch",
    head_branch: "v1.1.13",
    conclusion: "success",
    run_attempt: 1,
    created_at: "2026-09-30T03:13:24Z",
    run_started_at: "2026-09-30T03:13:24Z",
    updated_at: "2026-12-29T03:30:58Z",
  };
  // The request for a release runs on the branch and is touched just as late.
  const request = { ...release, id: 36660423789, head_branch: "dev" };
  const api = (args) => {
    const url = args.at(-1);
    if (url.includes("jobs?")) return JSON.stringify({ total_count: 2, jobs: matrix });
    if (url.includes("/release.yml/runs"))
      return JSON.stringify({ total_count: 2, workflow_runs: [release, request] });
    const runs = url.includes("event=schedule") ? [night] : [];
    return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
  };

  it("does not demand a control again for a release published long ago", () => {
    const asked = [];
    const publishedAt = (version) => {
      asked.push(version);
      return "2026-09-30T03:30:40.000Z";
    };
    expect(inspectPublishedControls("org/project", api, now, publishedAt)).toStrictEqual([]);
    expect(asked).toStrictEqual(["1.1.13"]);
  });

  it("still demands the control when the publication itself is recent", () => {
    const restore = newerLatest();
    const audit = () =>
      inspectPublishedControls("org/project", api, now, () => "2026-12-29T03:00:00.000Z");
    expect(audit).toThrow("post-publication Mac control for v1.1.13");
    restore();
  });

  it("does not count an audit that was dispatched from another branch than dev", () => {
    const title = "Native npm audit of release run " + String(release.id) + " attempt 1";
    const claimed = (branch) => (args) => {
      if (!args.at(-1).includes("event=workflow_dispatch&")) return api(args);
      const other = { ...night, id: 15, event: "workflow_dispatch", display_title: title };
      return JSON.stringify({
        total_count: 1,
        workflow_runs: [{ ...other, head_branch: branch, created_at: "2026-12-29T04:00:00Z" }],
      });
    };
    const audit = (branch) => () =>
      inspectPublishedControls(
        "org/project",
        claimed(branch),
        now,
        () => "2026-12-29T03:00:00.000Z",
      );
    const restore = newerLatest();
    expect(audit("feat/elsewhere")).toThrow("post-publication Mac control for v1.1.13");
    expect(audit("dev")).not.toThrow();
    restore();
  });

  it("refuses to guess when the registry names no publication time", () => {
    const audit = () => inspectPublishedControls("org/project", api, now, () => undefined);
    expect(audit).toThrow("publication time");
  });
});

describe("the Mac audit of a release", () => {
  const release = parse(read(".github/workflows/release.yml"));
  const audit = parse(read(".github/workflows/coding-workbench-customer-shape.yml"));

  it("is requested by the release run itself once the publisher ran", () => {
    // The release run is started with the workflow token, for which GitHub creates no
    // workflow_run follow-up, so only an explicit dispatch reaches the audit.
    const job = release.jobs["request-mac-audit"];
    expect(job.needs).toStrictEqual("publish");
    expect(job.permissions).toStrictEqual({ actions: "write" });
    // Also after a failed later stage, but never without a publisher run or a release tag.
    expect(job.if).toContain("!cancelled() && needs.publish.result != 'skipped'");
    expect(job.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    expect(job.steps[0].run).toContain("gh workflow run coding-workbench-customer-shape.yml");
    expect(job.steps[0].run).toContain('--ref dev -f audit_release_run="$GITHUB_RUN_ID"');
  });

  it("is started by dispatch from dev and carries the release in its run name", () => {
    expect(audit.on.workflow_run).toBeUndefined();
    expect(Object.keys(audit.on.workflow_dispatch.inputs)).toContain("audit_release_run");
    expect(audit["run-name"]).toContain("Native npm audit of release run {0} attempt {1}");
    expect(audit.jobs["published-registry"].if).toContain("github.ref == 'refs/heads/dev'");
    for (const id of ["qualify", "repository-relay"]) {
      expect(audit.jobs[id].if).toContain("!inputs.audit_release_run");
    }
  });

  const run = {
    id: 7,
    run_attempt: 1,
    event: "workflow_dispatch",
    path: ".github/workflows/release.yml",
    head_branch: "v1.15.0",
    head_sha: "1".repeat(40),
    head_repository: { full_name: "org/project" },
    status: "in_progress",
    conclusion: null,
  };
  const publisher = {
    run_id: 7,
    run_attempt: 1,
    head_sha: run.head_sha,
    name: "Publish to npm",
    conclusion: "success",
    steps: [{ name: "Publish package", conclusion: "success" }],
  };
  const api =
    (changed = {}) =>
    ([, path]) =>
      JSON.stringify(
        path.includes("/jobs?") ? { total_count: 1, jobs: [publisher] } : { ...run, ...changed },
      );

  it("does not admit a release whose bytes npm never received", () => {
    const npm = vi.mocked(spawnSync);
    const old = npm.getMockImplementation();
    const failed = { ...publisher, steps: [{ name: "Publish package", conclusion: "failure" }] };
    const get = ([, path]) =>
      JSON.stringify(path.includes("/jobs?") ? { total_count: 1, jobs: [failed] } : run);
    try {
      npm.mockReturnValueOnce({ status: 1, stderr: "E404" });
      const audited = auditedRelease("org/project", get, { runId: "7", attempt: "1" });
      expect(audited.admitted).toBe(false);
    } finally {
      npm.mockImplementation(old);
    }
  });

  it("admits the publisher's success while the release run is still open", () => {
    const request = { runId: "7", attempt: "1" };
    expect(auditedRelease("org/project", api(), request)).toStrictEqual({
      admitted: true,
      sha: run.head_sha,
      tag: "v1.15.0",
    });
  });

  it.each([
    { path: ".github/workflows/other.yml" },
    { head_branch: "dev" },
    { head_repository: { full_name: "someone/fork" } },
    { event: "push" },
  ])("refuses a run that is no release of this repository: %o", (changed) => {
    const request = { runId: "7", attempt: "1" };
    expect(() => auditedRelease("org/project", api(changed), request)).toThrow("release run");
  });
});
