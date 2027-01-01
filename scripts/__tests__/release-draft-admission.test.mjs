import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { spawnHostExecutable } from "../lib/host-command.mjs";
vi.mock("../lib/host-command.mjs", () => ({ spawnHostExecutable: vi.fn() }));
import { portableReleaseTrustKeyId } from "@oscharko-dev/keiko-security/portable-release-trust";
import { parse } from "yaml";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  checkReleaseAlignment,
  releaseAlignmentExitCode,
  printAlignmentReport,
} from "../check-release-alignment.mjs";
import { portableTagRun, selectPortableTagRun } from "../resolve-release-portable-assets.mjs";
import {
  signedHandoff,
  requirePredecessor,
  verifyHandoff,
  PORTABLE_WAIT_MS,
} from "../lib/portable-handoff.mjs";
import { pendingDeadline } from "../lib/portable-wait.mjs";

const now = new Date("2026-12-28T15:15:00Z");
const repository = "org/repo";
const commit = "c".repeat(40);
const tag = "v1.13.0";
const previous = { id: 201, tag_name: "v1.12.0" };
const run = {
  event: "workflow_dispatch",
  path: ".github/workflows/release.yml",
  run_attempt: 2,
  id: 11,
  status: "in_progress",
  conclusion: null,
  head_sha: commit,
  repository: { full_name: repository },
  head_repository: { full_name: repository },
  head_branch: tag,
};
const stage = {
  name: "Wait for the independent portable tag build",
  status: "in_progress",
  conclusion: null,
};
const job = {
  name: "Publish to npm",
  status: "in_progress",
  steps: [{ name: "Publish package", conclusion: "success" }, stage],
};
const claim = {
  repository,
  commit,
  tag,
  previous: { tag: previous.tag_name, id: previous.id },
  runId: run.id,
  attempt: run.run_attempt,
  release: { releaseId: 204 },
  integrity: "sha512-" + "f".repeat(86) + "==",
  packageName: "@org/release",
  sha256: "c".repeat(64),
};
const key = generateKeyPairSync("ed25519");
const publicKeyPem = key.publicKey.export({ format: "pem", type: "spki" });
const trust = [{ publicKeyPem, keyId: portableReleaseTrustKeyId(publicKeyPem) }];
const pem = key.privateKey.export({ format: "pem", type: "pkcs8" });
const receipt = signedHandoff(claim, pem, trust, now);
const reply = (value) => ({ status: 0, stdout: JSON.stringify(value) });

function observe(changes = {}) {
  const versions = { ...claim, ...changes.claim };
  const item = changes.record ?? signedHandoff(versions, pem, trust, now);
  const fields = {
    checkoutVersion: "1.13.0",
    repository,
    packageName: claim.packageName,
    registry: "https://registry.npmjs.org/",
    runGit: (args) =>
      args[0] === "rev-parse"
        ? { status: 0, stdout: commit }
        : { status: 0, stdout: "v1.12.0\nv1.13.0\n" },
    runNpm: (args) =>
      args.includes("dist.integrity")
        ? reply(changes.registryIntegrity ?? claim.integrity)
        : reply({ latest: "1.13.0" }),
    runGh: (args) => {
      const [, path] = args;
      if (args[0] === "run") return changes.download(args, item);
      if (path.includes("/deployments?")) return reply([{ ref: tag, sha: commit }]);
      if (path.includes("/actions/workflows/"))
        return reply({ total_count: 1, workflow_runs: [{ ...run, ...changes.run }] });
      if (path.includes("/jobs?"))
        return reply({ total_count: 1, jobs: [{ ...job, ...changes.job }] });
      if (path.endsWith("releases/204"))
        return reply({
          id: 204,
          tag_name: tag,
          target_commitish: commit,
          draft: true,
          prerelease: false,
          assets: [],
          ...changes.draft,
        });
      if (path.endsWith("releases/latest")) return reply(changes.latest ?? previous);
      throw new Error("unexpected release read");
    },
    observePortable: (facts) =>
      pendingDeadline({
        ...facts,
        drafts: changes.snapshot,
        now: changes.now ?? now,
        trust,
        readReceipt: changes.download ? undefined : () => item,
      }),
    ...changes.sources,
  };
  return checkReleaseAlignment(fields);
}

describe("one signed waiting period", () => {
  it("checks the numeric draft with an isolated token and never grants the observer repository writes", () => {
    const observer = parse(readFileSync(".github/workflows/release-alignment.yml", "utf8"));
    const guard = observer.jobs["confirm-draft"];
    expect(guard?.permissions).toEqual({ contents: "write" });
    expect(guard.steps).toHaveLength(1);
    expect(guard.steps[0].run).toContain("gh api");
    expect(observer.jobs.alignment.needs).toBe("confirm-draft");
    const release = parse(readFileSync(".github/workflows/release.yml", "utf8"));
    for (const step of release.jobs.publish.steps.slice(-6)) {
      expect(
        releaseAlignmentExitCode(
          observe({ job: { steps: [job.steps[0], { ...stage, name: step.name }] } }),
        ),
        step.name,
      ).toBe(3);
    }
    expect(guard.steps[0].run).toContain("target_commitish");
    expect(guard.steps[0].run).toContain("assetCount:(.assets | length)");
    expect(guard.steps[0].run).not.toContain(".assets == []");
    expect(observer.jobs.alignment.permissions.contents).toBe("read");
  });
  it("only observes the same draft from the isolated job", () => {
    const draft = {
      id: 204,
      tag_name: tag,
      target_commitish: commit,
      draft: true,
      prerelease: false,
      assetCount: 0,
    };
    expect(releaseAlignmentExitCode(observe({ snapshot: JSON.stringify([draft]) }))).toBe(3);
    expect(releaseAlignmentExitCode(observe({ snapshot: "[]" }))).toBe(1);
    expect(
      releaseAlignmentExitCode(observe({ snapshot: JSON.stringify([{ ...draft, id: 401 }]) })),
    ).toBe(1);
  });
  it("observes an upload only in the final publishing step, with the original deadline", () => {
    const uploading = { ...stage, name: "Publish only the verified complete portable release" };
    const publishing = { steps: [job.steps[0], uploading] };
    const draft = { assets: [{ name: "partial" }] };
    const result = observe({ job: publishing, draft });
    expect(releaseAlignmentExitCode(result)).toBe(3);
    expect(result.pendingUntil).toBe(observe().pendingUntil);
    const snapshot = JSON.stringify([
      {
        id: 204,
        tag_name: tag,
        target_commitish: commit,
        draft: true,
        prerelease: false,
        assetCount: 1,
      },
    ]);
    expect(releaseAlignmentExitCode(observe({ job: publishing, snapshot }))).toBe(3);
    expect(releaseAlignmentExitCode(observe({ snapshot }))).toBe(1);
    expect(releaseAlignmentExitCode(observe({ job: publishing, draft: { assets: null } }))).toBe(1);
    expect(
      releaseAlignmentExitCode(
        observe({ job: publishing, draft, now: new Date(now.valueOf() + PORTABLE_WAIT_MS) }),
      ),
    ).toBe(1);
  });
  it("reserves recovery for the protected run and refuses that purpose in the monitor", () => {
    const recovery = signedHandoff(claim, pem, trust, now, true);
    expect(verifyHandoff(recovery, trust, now, true)).toEqual(recovery);
    expect(recovery.waitUntil).toBeUndefined();
    expect(releaseAlignmentExitCode(observe({ record: recovery }))).toBe(1);
  });
  it("does not grant a retry another waiting period", () => {
    const pastWait = new Date(now.valueOf() + PORTABLE_WAIT_MS + 1);
    expect(() => verifyHandoff(receipt, trust, pastWait)).toThrow("time");
    expect(verifyHandoff(receipt, trust, pastWait, true)).toEqual(receipt);
    expect(() =>
      verifyHandoff(receipt, trust, new Date(now.valueOf() + 8 * 24 * 3600000), true),
    ).toThrow("signing");
  });
  it("reads only the protected attempt and removes both corrupt and authentic temporary downloads", () => {
    let folder;
    const download = (args, item) => {
      folder = args.at(-1);
      if (
        args.slice(0, -1).join(" ") !==
        [
          "run",
          "download",
          String(run.id),
          "--repo",
          repository,
          "--name",
          "portable-handoff-" + String(run.run_attempt),
          "--dir",
        ].join(" ")
      )
        return { status: 1 };
      writeFileSync(join(folder, "portable-handoff.json"), JSON.stringify(item));
      return reply({});
    };
    expect(releaseAlignmentExitCode(observe({ download }))).toBe(3);
    expect(existsSync(folder)).toBe(false);
    expect(
      releaseAlignmentExitCode(
        observe({ download, record: { ...receipt, packageName: "untrusted" } }),
      ),
    ).toBe(1);
    expect(existsSync(folder)).toBe(false);
    expect(releaseAlignmentExitCode(observe({ download: () => ({ status: 1 }) }))).toBe(1);
  });

  it("reports a distinct non-green status only during the Apple builder wait", () => {
    const result = observe();
    expect(result.aligned).toBe(false);
    expect(releaseAlignmentExitCode(result)).toBe(3);
    const lines = [];
    printAlignmentReport(result, { log: (line) => lines.push(line) });
    expect(lines.at(-1)).toContain("WAIT");
    expect(result.pendingUntil).toBe("2026-12-28T16:15:00.000Z");
    expect(checkReleaseAlignment).toBeTypeOf("function");
    expect(
      releaseAlignmentExitCode(observe({ now: new Date(now.valueOf() + PORTABLE_WAIT_MS) })),
    ).toBe(1);
  });
  it.each([
    { record: { ...receipt, release: { releaseId: -1 } } },
    { snapshot: "not json" },
    { run: { status: "completed", conclusion: "cancelled" } },
    { claim: { tag: "v1.13.1" } },
    { claim: { commit: "d".repeat(40) } },
    { claim: { attempt: 1 } },
    { claim: { runId: 12 } },
    { claim: { repository: "my/repo" } },
    { claim: { packageName: "wrong" } },
    { latest: { ...previous, id: 204 } },
    { latest: { ...previous, tag_name: "v1.12.1" } },
    { latest: { ...previous, tag_name: "v1.13.1" } },
    { draft: { draft: false } },
    { draft: { id: 940 } },
    { draft: { prerelease: true } },
    { draft: { tag_name: "v1.13.4" } },
    { draft: { assets: [{ name: "unreviewed" }] } },
    { registryIntegrity: "sha512-wrong" },
    { record: { ...receipt, sha256: "e".repeat(64) } },
    { run: { status: "completed", conclusion: "failure" } },
    { run: { event: "pull_request" } },
    { run: { path: "other.yml" } },
    { run: { head_repository: { full_name: "fork/repo" } } },
    { job: { status: "completed", conclusion: "failure" } },
    {
      job: {
        steps: [...job.steps.slice(0, 1), { ...stage, conclusion: "failure", status: "completed" }],
      },
    },
    { sources: { checkoutVersion: "1.13.1" } },
    { sources: { runGit: () => ({ status: 0, stdout: "v1.13.0\nv1.12.0\nv1.14.2" }) } },
  ])("rejects a wrong fact or signing failure %#", (change) => {
    const report = observe(change);
    expect(report.pendingUntil).toBeUndefined();
    expect(releaseAlignmentExitCode(report)).toBe(1);
  });
  it("refuses a second signing identity, a modified time and a stale prior Latest", () => {
    expect(() => verifyHandoff(receipt, [], now)).toThrow("sign");
    expect(() => verifyHandoff(receipt, trust, new Date(now.valueOf() - 1))).toThrow("time");
    expect(() => requirePredecessor({ ...previous, tag_name: tag }, tag)).toThrow("Latest");
    expect(() => requirePredecessor({ ...previous, tag_name: "v1.12.0-beta.1" }, tag)).toThrow(
      "Latest",
    );
  });
});

describe("independent tag workflows", () => {
  const workflow = (name) => parse(readFileSync(".github/workflows/" + name + ".yml", "utf8"));
  const chosen = { ...run, id: 51, path: ".github/workflows/portable-assets.yml", event: "push" };
  const select = (...runs) =>
    portableTagRun({ repository, sha: commit, tag }, () => ({
      total_count: runs.length,
      workflow_runs: runs,
    }));
  it("exports the one independent run and never accepts the npm identity", () => {
    const api = vi.mocked(spawnHostExecutable);
    api.mockReturnValue(reply({ total_count: 1, workflow_runs: [chosen] }));
    const temp = mkdtempSync(join(tmpdir(), "portable-selection-"));
    const env = {
      GITHUB_REPOSITORY: repository,
      GITHUB_SHA: commit,
      RELEASE_TAG: tag,
      GITHUB_ENV: join(temp, "out"),
    };
    try {
      selectPortableTagRun(env);
      expect(readFileSync(env.GITHUB_ENV, "utf8")).toBe(
        "PORTABLE_ASSETS_RUN_ID=51\nPORTABLE_ASSETS_RUN_ATTEMPT=2\n",
      );
      expect(() => selectPortableTagRun({ ...env, KEIKO_NPM_BUILD_RUN_ID: "51" })).toThrow(
        "independent",
      );
      expect(api).toHaveBeenCalledWith("gh", [
        "api",
        expect.stringContaining("portable-assets.yml/runs?event=push"),
      ]);
      expect(() =>
        portableTagRun({ repository, sha: commit, tag }, () => ({
          total_count: 2,
          workflow_runs: [chosen],
        })),
      ).toThrow("inventory");
    } finally {
      api.mockReset();
      rmSync(temp, { recursive: true, force: true });
    }
  });
  it("selects just the matching tag run and refuses a fork or a duplicate", () => {
    expect(select(chosen, { ...chosen, event: "workflow_dispatch" })).toEqual({
      id: 51,
      attempt: 2,
    });
    for (const override of [
      { head_sha: "b".repeat(40) },
      { event: "pull_request" },
      { head_branch: "dev" },
      { path: run.path },
      { head_repository: undefined },
    ])
      expect(() => select({ ...chosen, ...override })).toThrow("independent");
    expect(() => select(chosen, chosen)).toThrow("independent");
  });
  it("bounds shared Actions API reads during both independent hosted waits", () => {
    for (const job of [
      workflow("portable-assets").jobs["release-files"],
      workflow("release").jobs.publish,
    ]) {
      expect(job.permissions.actions).toBe("read");
      expect(job.permissions.checks).toBe("read");
      const commands = job.steps.filter((step) => step.run?.includes("gh run watch"));
      expect(commands).toHaveLength(1);
      expect(commands[0].run).toMatch(
        /timeout (?:18|55)m gh run watch "[^"]+" --interval 60 --exit-status/u,
      );
    }
  });
  it("retains signed draft ownership before npm can change the registry", () => {
    const steps = workflow("release").jobs.publish.steps;
    const reserve = steps.findIndex((row) => row.run?.includes("--reserve-draft"));
    const retained = steps.findIndex((row) => row.with?.name?.startsWith("portable-ownership-"));
    const write = steps.findIndex((row) => row.name === "Publish package");
    expect(reserve).toBeGreaterThan(0);
    expect(retained).toBeGreaterThan(reserve);
    expect(retained).toBeLessThan(write);
    expect(steps[retained].if).toBe(steps[reserve].if);
    expect(steps.find((row) => row.id === "recovery").run).toContain(
      'gh run download "$GITHUB_RUN_ID"',
    );
    expect(steps[write].run).toMatch(/^npm run release:publish/u);
    expect(steps[retained].with["if-no-files-found"]).toBe("error");
    expect(steps[write].if).toBeUndefined();
    expect(steps[write].run).toContain("--npm-first");
    expect(steps[write].run).not.toContain("complete-portable");
    expect(steps.at(-1).run).toContain("--complete-portable");
  });
  it("keeps every hosted Mac and the assembly out of the npm prerequisite", () => {
    const npm = workflow("npm-qualification");
    const portable = workflow("portable-assets");
    expect(Object.keys(npm.jobs)).toStrictEqual([
      "release-files",
      "release-inputs",
      "stage-npm-root",
      "qualify-npm-runtime",
    ]);
    const jobs = Object.values(npm.jobs);
    expect(jobs.filter((entry) => entry["runs-on"]).map((entry) => entry["runs-on"])).toStrictEqual(
      ["ubuntu-latest", "ubuntu-latest", "ubuntu-latest"],
    );
    for (const id of ["stage", "secure-read-harness", "assemble"])
      expect(npm.jobs[id]).toBeUndefined();
    expect(npm.jobs["qualify-npm-runtime"].with.qualify_npm_runtime).toBe(true);
    expect(portable.jobs["attest-npm-root"].needs).toBe("stage-npm-root");
    expect(portable.jobs["attest-npm-root"].steps.at(-1).with["subject-path"]).toBe(
      "prebuilt/npm-root/keiko-root.tgz",
    );
    expect(
      npm.jobs["release-files"].steps.some((step) => step.run?.includes("--verify-root")),
    ).toBe(true);
    expect(npm.jobs["release-files"].steps.some((step) => step.run?.includes("--root-only"))).toBe(
      true,
    );
  });
});
