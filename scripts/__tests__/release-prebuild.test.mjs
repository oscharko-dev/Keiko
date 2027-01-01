// ADR-0178 D10: the release takes the files a release pull request built only when the released tree
// is byte-identical and every fact binds them to that build. Each red control below changes one fact
// of an otherwise proven release and expects the tag build to build itself.
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { expressionScope, interpolate } from "../lib/ci-local/expressions.mjs";

import {
  reviewedRoot,
  PREBUILD_JOB_NAMES,
  namedReleaseBuild,
  prebuildOwed,
  resolveReleasePrebuild,
} from "../lib/release-prebuild.mjs";
import {
  assertFilesMatchList,
  assertListAttested,
  writeFileDigestList,
} from "../lib/release-prebuild-files.mjs";
import { spawnHostExecutable } from "../lib/host-command.mjs";
import { main, releasePrebuildPlan, verifyReleasePrebuild } from "../release-prebuild.mjs";

vi.mock("../lib/host-command.mjs", async (original) => {
  const real = await original();
  return { ...real, spawnHostExecutable: vi.fn(real.spawnHostExecutable) };
});

const REPOSITORY = "oscharko-dev/Keiko";
const RELEASED = "a".repeat(40);
const HEAD = "b".repeat(40);
const TREE = "c".repeat(40);
const RUN_ID = 900;
const STARTED = "2026-12-23T10:00:00Z";
const ARTIFACTS = [
  "portable-stage-windows-x64",
  "portable-stage-macos-arm64",
  "portable-stage-macos-x64",
  "npm-root-release-1",
  "release-file-digests",
];

function artifact(name, index) {
  return {
    id: index + 1,
    name,
    expired: false,
    digest: `sha256:${"d".repeat(64)}`,
    created_at: "2026-12-23T10:05:00Z",
    workflow_run: { id: RUN_ID, head_sha: HEAD },
  };
}

function facts() {
  return {
    pulls: [
      {
        number: 7,
        merged_at: "2026-12-23T11:00:00Z",
        merge_commit_sha: RELEASED,
        base: { ref: "dev" },
        head: { sha: HEAD, repo: { full_name: REPOSITORY } },
      },
    ],
    trees: { [RELEASED]: TREE, [HEAD]: TREE },
    runs: [
      {
        id: RUN_ID,
        run_attempt: 1,
        run_started_at: STARTED,
        event: "pull_request",
        status: "completed",
        conclusion: "success",
        head_sha: HEAD,
        path: ".github/workflows/portable-assets.yml",
        display_title: "PR 7 into dev: release 1.9.0",
        repository: { full_name: REPOSITORY },
        head_repository: { full_name: REPOSITORY },
      },
    ],
    jobs: PREBUILD_JOB_NAMES.map((name) => ({
      name,
      run_id: RUN_ID,
      run_attempt: 1,
      started_at: STARTED,
      head_sha: HEAD,
      status: "completed",
      conclusion: "success",
    })),
    artifacts: ARTIFACTS.map(artifact),
  };
}

function answer(data, path) {
  const commit = /\/commits\/([0-9a-f]{40})(\/pulls)?$/u.exec(path);
  if (commit !== null) {
    return commit[2] === undefined
      ? { commit: { tree: { sha: data.trees[commit[1]] } } }
      : data.pulls;
  }
  if (path.includes("/workflows/portable-assets.yml/runs?")) return { workflow_runs: data.runs };
  if (path.includes("/jobs?")) {
    return { total_count: data.jobTotal ?? data.jobs.length, jobs: data.jobs };
  }
  if (path.includes("/artifacts?")) {
    return { total_count: data.artifactTotal ?? data.artifacts.length, artifacts: data.artifacts };
  }
  throw new Error(`unexpected read ${path}`);
}

function ghOf(data) {
  return (args) => ({ status: 0, stdout: JSON.stringify(answer(data, args[1])) });
}

function unchanged(data) {
  return data;
}

// Runs of another pull request on the same head: listed, never judged.
function addForeignRuns(data, count) {
  const foreign = { ...data.runs[0], display_title: "PR 8 into dev: x" };
  data.runs.push(...Array.from({ length: count }, () => foreign));
}

function resolveWith(change = unchanged, options = {}) {
  const data = facts();
  change(data);
  return resolveReleasePrebuild({
    runGh: ghOf(data),
    repository: REPOSITORY,
    sha: RELEASED,
    ...options,
  });
}

describe("resolving the release pull request's build", () => {
  it("takes the build of the merged release pull request on the identical tree", () => {
    expect(resolveWith()).toEqual({
      found: true,
      commitSha: HEAD,
      runId: RUN_ID,
      runAttempt: 1,
      number: 7,
      stageArtifactIds: [1, 2, 3],
      npmArtifactId: 4,
      digestArtifactId: 5,
    });
  });

  it.each([
    ["a different tree", (d) => (d.trees[HEAD] = "e".repeat(40)), /tree differs/u],
    ["another merge commit", (d) => (d.pulls[0].merge_commit_sha = HEAD), /no single merged/u],
    ["another base", (d) => (d.pulls[0].base.ref = "release/1"), /no single merged/u],
    ["a fork head", (d) => (d.pulls[0].head.repo.full_name = "x/Keiko"), /no single merged/u],
    ["a fork run", (d) => (d.runs[0].head_repository.full_name = "x/Keiko"), /no build run/u],
    ["a push run", (d) => (d.runs[0].event = "push"), /no build run/u],
    ["another workflow", (d) => (d.runs[0].path = ".github/workflows/ci.yml"), /no build run/u],
    ["a run of another pull request", (d) => (d.runs[0].display_title = "PR 8 into dev: x"), /no/u],
    ["a run against another base", (d) => (d.runs[0].display_title = "PR 7 into main: x"), /no/u],
    ["a failed run", (d) => (d.runs[0].conclusion = "failure"), /did not succeed/u],
    [
      "a newer run still going",
      (d) => d.runs.push({ ...d.runs[0], id: RUN_ID + 1, status: "in_progress", conclusion: null }),
      /did not succeed/u,
    ],
    ["a skipped build job", (d) => (d.jobs[1].conclusion = "skipped"), /did not succeed/u],
    ["a missing artifact", (d) => d.artifacts.pop(), /missing/u],
    ["an expired artifact", (d) => (d.artifacts[0].expired = true), /missing, expired/u],
    ["an artifact without digest", (d) => (d.artifacts[0].digest = null), /missing, expired/u],
    ["another run's artifact", (d) => (d.artifacts[0].workflow_run.id = 1), /missing, expired/u],
    [
      "a file kept from an earlier attempt",
      (d) => (d.artifacts[0].created_at = "2026-12-23T09:00:00Z"),
      /missing/u,
    ],
    ["a file no build job names", (d) => d.artifacts.push(artifact("extra", 9)), /no build job/u],
    ["an unmerged pull request", (d) => (d.pulls[0].merged_at = null), /no single merged/u],
    ["two merged pull requests", (d) => d.pulls.push({ ...d.pulls[0] }), /no single merged/u],
    ["a pull request without a number", (d) => (d.pulls[0].number = 0), /no single merged/u],
    ["a malformed head commit", (d) => (d.pulls[0].head.sha = "HEAD"), /no single merged/u],
    ["unreadable trees", (d) => (d.trees = {}), /no readable tree/u],
    [
      "a run of another head",
      (d) => {
        d.runs[0].head_sha = "e".repeat(40);
        for (const entry of d.artifacts) entry.workflow_run.head_sha = d.runs[0].head_sha;
      },
      /no build run/u,
    ],
    ["a run of another repository", (d) => (d.runs[0].repository.full_name = "x/K"), /no build/u],
    ["a run without an attempt", (d) => delete d.runs[0].run_attempt, /no build run/u],
    ["an unreadable run list", (d) => delete d.runs, /cannot be judged/u],
    ["a full page of runs", (d) => addForeignRuns(d, 99), /cannot be judged/u],
    ["a job list cut short", (d) => (d.jobTotal = 101), /cannot be read completely/u],
    ["an artifact list cut short", (d) => (d.artifactTotal = 101), /cannot be read completely/u],
    ["a build job listed twice", (d) => d.jobs.push({ ...d.jobs[0] }), /did not succeed/u],
    [
      "an artifact of another head",
      (d) => (d.artifacts[0].workflow_run.head_sha = "e".repeat(40)),
      /missing, expired/u,
    ],
    ["an artifact without an id", (d) => (d.artifacts[0].id = "1"), /missing, expired/u],
    ["an artifact named twice", (d) => d.artifacts.push(artifact(ARTIFACTS[0], 8)), /missing/u],
    ["a run without an id", (d) => delete d.runs[0].id, /no build run/u],
    ["a successful run not completed", (d) => (d.runs[0].status = "queued"), /did not succeed/u],
  ])("builds on the tag instead for %s", (_label, change, reason) => {
    const result = resolveWith(change);
    expect(result.found).toBe(false);
    expect(result.reason).toMatch(reason);
  });

  it.each([
    ["repository", { repository: "oscharko-dev/Keiko/../x" }],
    ["commit", { sha: "main" }],
  ])("reads nothing for a malformed %s", (_label, options) => {
    const asked = [];
    const runGh = (args) => {
      asked.push(args);
      return ghOf(facts())(args);
    };
    expect(resolveWith(unchanged, { runGh, ...options })).toEqual({
      found: false,
      reason: "the repository or the commit is malformed",
    });
    expect(asked).toEqual([]);
  });

  it("judges a run list one short of a full page", () => {
    expect(resolveWith((data) => addForeignRuns(data, 98))).toMatchObject({ found: true });
  });

  it("refuses a green partial retry with fresh uploads and a previous Mac job", () => {
    const result = resolveWith((data) => {
      data.runs[0].run_attempt = 2;
      data.artifacts[3].name = "npm-root-release-2";
      for (const job of data.jobs) job.run_attempt = 2;
      data.jobs[1].run_attempt = 1;
    });
    expect(result).toMatchObject({
      found: false,
      reason: expect.stringContaining("Re-run all jobs"),
    });
  });

  it("rejects a job copied into a newer attempt with its original start time", () => {
    const result = resolveWith((data) => {
      data.runs[0].run_attempt = 2;
      data.artifacts[3].name = "npm-root-release-2";
      for (const job of data.jobs) job.run_attempt = 2;
      data.jobs[1].started_at = "2026-12-23T09:00:00Z";
    });
    expect(result).toMatchObject({
      found: false,
      reason: expect.stringContaining("Re-run all jobs"),
    });
  });

  it("reads the current attempt of a fully re-run build", () => {
    const rerun = (data) => {
      const earlier = data.artifacts.map((entry) => ({
        ...entry,
        id: entry.id + 100,
        created_at: "2026-12-23T09:00:00Z",
      }));
      data.artifacts.push(...earlier);
      data.runs[0].run_attempt = 2;
      for (const job of data.jobs) job.run_attempt = 2;
      data.artifacts[3].name = "npm-root-release-2";
    };
    expect(resolveWith(rerun)).toMatchObject({ found: true, runAttempt: 2, npmArtifactId: 4 });
  });

  it("treats an unreadable answer as no build", () => {
    const result = resolveReleasePrebuild({
      runGh: () => ({ status: 1, stderr: "HTTP 502" }),
      repository: REPOSITORY,
      sha: RELEASED,
    });
    expect(result).toMatchObject({ found: false });
  });
});

describe("the publisher binding the build its manifests name", () => {
  function named(change = unchanged, runId = RUN_ID) {
    const data = facts();
    change(data);
    const read = (path) =>
      path.endsWith(`/actions/runs/${String(RUN_ID)}`) ? data.runs[0] : answer(data, path);
    const runGh = (args) => ({ status: 0, stdout: JSON.stringify(read(args[1])) });
    return namedReleaseBuild({ runGh, repository: REPOSITORY, sha: RELEASED, runId });
  }

  it("accepts it after the run was re-run or its artifacts expired", () => {
    const later = (data) => {
      data.artifacts = [];
      data.runs[0].status = "in_progress";
    };
    const read = { found: true, commitSha: HEAD, runId: RUN_ID, runAttempt: 1 };
    expect(named(later)).toEqual(read);
  });

  it.each([
    ["a different tree", (d) => (d.trees[HEAD] = "e".repeat(40))],
    ["another workflow", (d) => (d.runs[0].path = ".github/workflows/ci.yml")],
    ["another pull request", (d) => (d.runs[0].display_title = "PR 8 into dev: x")],
    ["a run of another head", (d) => (d.runs[0].head_sha = "e".repeat(40))],
    ["a run of another repository", (d) => (d.runs[0].repository.full_name = "x/Keiko")],
  ])("refuses %s", (_label, change) => {
    expect(named(change).found).toBe(false);
  });

  it("refuses manifests that name no run", () => {
    expect(named(unchanged, null)).toEqual({
      found: false,
      reason: "the manifests name no build run",
    });
  });
});

describe("the attested file list", () => {
  const MERGE = "f".repeat(40);
  const BASE = "9".repeat(40);

  function attestationGh(data) {
    const certificate = {
      sourceRepositoryDigest: data.mergeSha ?? MERGE,
      runInvocationURI: `https://github.com/${REPOSITORY}/actions/runs/${String(RUN_ID)}/attempts/${String(data.signedAttempt ?? 1)}`,
    };
    return (args) => {
      data.calls.push(args);
      if (args[0] === "attestation") {
        const entries = [{ verificationResult: { signature: { certificate } } }];
        return { status: data.status, stdout: JSON.stringify(entries) };
      }
      const value = args[1].includes("/compare/")
        ? { merge_base_commit: { sha: data.mergeBase } }
        : { parents: data.parents.map((sha) => ({ sha })) };
      return { status: 0, stdout: JSON.stringify(value) };
    };
  }

  function attestationFacts() {
    return { status: 0, parents: [BASE, HEAD], mergeBase: BASE, calls: [] };
  }

  function attest(change = unchanged) {
    const data = attestationFacts();
    change(data);
    assertListAttested({
      runGh: attestationGh(data),
      repository: REPOSITORY,
      listPath: "list",
      number: 7,
      headSha: HEAD,
      releasedSha: RELEASED,
      runId: data.runId ?? RUN_ID,
      runAttempt: data.runAttempt ?? 1,
    });
    return data.calls[0].join(" ");
  }

  it("asks for this workflow on this pull request's merge ref", () => {
    const asked = attest();
    expect(asked).toContain(
      "--signer-workflow oscharko-dev/Keiko/.github/workflows/portable-assets.yml",
    );
    expect(asked).toContain("--source-ref refs/pull/7/merge");
  });

  it("ends the verification step with 0 and asks GitHub with the step's token", async () => {
    await verifying(unchanged, async ({ env, runGh, root, listPath }) => {
      const gh = vi.mocked(spawnHostExecutable);
      const real = gh.getMockImplementation();
      gh.mockClear();
      gh.mockImplementation((_command, args) => runGh(args));
      try {
        const selected = { env: { ...env, GITHUB_TOKEN: "step-token" } };
        await expect(main(["--verify", root, listPath], selected)).resolves.toBe(0);
        await expect(main(["--verify-root", listPath], selected)).resolves.toBe(0);
        // Run identity is checked even when an operator verifies only the independent root.
        await expect(
          main(["--verify-root", listPath], {
            env: { ...env, KEIKO_PREBUILD_RUN_ATTEMPT: "6" },
            runGh,
          }),
        ).rejects.toThrow("did not merge the released head");
        expect(gh).toHaveBeenCalled();
        for (const [command, , options] of gh.mock.calls) {
          expect([command, options.env.GH_TOKEN]).toEqual(["gh", "step-token"]);
        }
      } finally {
        gh.mockImplementation(real);
      }
    });
  });

  it.each([
    ["an unattested list", (d) => (d.status = 1), /no attestation/u],
    ["a list another run signed", (d) => (d.runId = RUN_ID + 1), /did not merge/u],
    ["a list another attempt signed", (d) => (d.runAttempt = 2), /did not merge/u],
    ["another head", (d) => (d.parents = [BASE, RELEASED]), /did not merge/u],
    ["no merge commit", (d) => (d.parents = [HEAD]), /did not merge/u],
    ["a prepared base branch", (d) => (d.mergeBase = "8".repeat(40)), /did not merge/u],
    ["a third parent", (d) => (d.parents = [BASE, HEAD, "7".repeat(40)]), /did not merge/u],
    ["a malformed merge commit", (d) => (d.mergeSha = "refs/pull/7/merge"), /did not merge/u],
    ["a malformed base", (d) => ((d.parents = ["dev", HEAD]), (d.mergeBase = "dev")), /did not/u],
  ])("refuses %s", (_label, change, reason) => {
    expect(() => attest(change)).toThrow(reason);
  });

  async function checked(change) {
    const root = mkdtempSync(join(tmpdir(), "keiko-prebuild-"));
    const list = `${root}.sha256`;
    try {
      mkdirSync(join(root, "stage"));
      writeFileSync(join(root, "stage", "keiko.zip"), "built");
      await writeFileDigestList(root, list);
      change(root);
      await assertFilesMatchList(root, list);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(list, { force: true });
      rmSync(`${root}.copy`, { force: true });
    }
  }

  it("accepts exactly the listed files", async () => {
    await expect(checked(unchanged)).resolves.toBeUndefined();
  });

  it.each([
    ["a changed file", (root) => writeFileSync(join(root, "stage", "keiko.zip"), "other")],
    ["an added file", (root) => writeFileSync(join(root, "stage", "extra"), "x")],
    ["a missing file", (root) => rmSync(join(root, "stage", "keiko.zip"))],
    ["a link", (root) => symlinkSync(join(root, "stage", "keiko.zip"), join(root, "link"))],
  ])("refuses %s", async (_label, change) => {
    await expect(checked(change)).rejects.toThrow();
  });

  it("refuses a listed file replaced by a link to the same bytes", async () => {
    const linked = (root) => {
      const file = join(root, "stage", "keiko.zip");
      renameSync(file, `${root}.copy`);
      symlinkSync(`${root}.copy`, file);
    };
    await expect(checked(linked)).rejects.toThrow(/not a regular file/u);
  });

  it("lists nothing when there is no release file", async () => {
    await expect(checked((root) => rmSync(join(root, "stage", "keiko.zip")))).rejects.toThrow(
      /no release file/u,
    );
  });

  const verifyEnv = {
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_SHA: RELEASED,
    KEIKO_PREBUILD_NUMBER: "7",
    KEIKO_PREBUILD_COMMIT: HEAD,
    KEIKO_PREBUILD_RUN_ID: String(RUN_ID),
    KEIKO_PREBUILD_RUN_ATTEMPT: "2",
  };

  async function verifying(change, verify) {
    const root = mkdtempSync(join(tmpdir(), "keiko-prebuild-"));
    const listPath = `${root}.sha256`;
    const data = { ...attestationFacts(), signedAttempt: 2 };
    try {
      writeFileSync(join(root, "keiko.zip"), "built");
      await writeFileDigestList(root, listPath);
      change(data, root);
      await verify({ env: verifyEnv, runGh: attestationGh(data), root, listPath });
      return data.calls.map((args) => args.join(" "));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(listPath, { force: true });
    }
  }

  it("verifies on the tag against what the workflow's step names", async () => {
    const calls = await verifying(unchanged, async (selected) => {
      await expect(verifyReleasePrebuild(selected)).resolves.toMatchObject({
        line: expect.stringContaining("attested"),
      });
    });
    expect(calls[0]).toContain("--source-ref refs/pull/7/merge");
    expect(calls.at(-1)).toContain(`/compare/${BASE}...${RELEASED}`);
  });

  it.each([
    ["an unattested list", (data) => (data.status = 1), /no attestation/u],
    ["a changed file", (_data, root) => writeFileSync(join(root, "keiko.zip"), "x"), /not the/u],
  ])("fails the verification step for %s", async (_label, change, reason) => {
    await verifying(change, async ({ env, runGh, root, listPath }) => {
      const run = main(["--verify", root, listPath], { env, runGh });
      await expect(run).rejects.toThrow(reason);
    });
  });
});

describe("the release-prebuild command line", () => {
  // As on a pull request that moves no version: a run that falls through to the plan exits 0.
  const env = {
    PATH: process.env.PATH,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REPOSITORY: REPOSITORY,
    KEIKO_HEAD_REPOSITORY: REPOSITORY,
    KEIKO_BASE_SHA: "HEAD",
    KEIKO_BUILD_SHA: "HEAD",
  };
  const command = (...args) =>
    spawnSync(process.execPath, ["scripts/release-prebuild.mjs", ...args], {
      env,
      encoding: "utf8",
    });

  it("plans without an argument", () => {
    expect(command()).toMatchObject({ status: 0, stderr: "" });
  });

  it.each([
    ["a misspelled mode", ["--verfy", "prebuilt", "list"], "--verfy"],
    ["a mode without its dashes", ["verify"], "verify"],
    ["an empty argument", [""], ""],
    ["one argument too many", ["--verify", "prebuilt", "list", "--force"], "--force"],
  ])("fails on %s", (_label, args, named) => {
    const result = command(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe(`release-prebuild: unsupported argument ${named}\n`);
  });

  it("writes the digest list in --list mode", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-prebuild-"));
    try {
      writeFileSync(join(root, "keiko.zip"), "built");
      expect(command("--list", root, `${root}.sha256`).status).toBe(0);
      expect(readFileSync(`${root}.sha256`, "utf8")).toMatch(/^[0-9a-f]{64} {2}keiko\.zip\n$/u);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(`${root}.sha256`, { force: true });
    }
  });
});

describe("which pull request builds release files", () => {
  const release = {
    repository: REPOSITORY,
    headRepository: REPOSITORY,
    baseVersion: "1.8.0",
    headVersion: "1.9.0",
  };
  it("is a same-repository pull request that moves the stable version", () => {
    expect(prebuildOwed(release)).toBe(true);
    expect(prebuildOwed({ ...release, headVersion: "1.8.0" })).toBe(false);
    // A branch cut before the last release is older than its base, not a release.
    expect(prebuildOwed({ ...release, headVersion: "1.7.2" })).toBe(false);
    expect(prebuildOwed({ ...release, headVersion: "1.9.0-beta.1" })).toBe(false);
    expect(prebuildOwed({ ...release, headRepository: "x/Keiko" })).toBe(false);
    expect(prebuildOwed({ ...release, baseVersion: "1.8.0-beta.1" })).toBe(false);
  });

  it.each([
    ["next", "latest", "1.13.1", true],
    ["latest", "latest", "1.13.1", false],
    ["next", "next", "1.13.1", false],
    ["next", "latest", "1.12.1", false],
    ["next", "latest", "1.13.0", false],
  ])("prebuilds the protected maintenance transition %s to %s for %s", (from, to, target, owed) => {
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: REPOSITORY,
      KEIKO_HEAD_REPOSITORY: REPOSITORY,
      KEIKO_BASE_SHA: RELEASED,
      KEIKO_BUILD_SHA: HEAD,
    };
    const runGit = ([, ref]) => {
      const base = ref.startsWith(RELEASED + ":");
      const version = base ? "1.14.0" : target;
      const name = "keiko";
      const channel = base ? from : to;
      const row = {
        packageName: name,
        packageVersion: version,
        releaseTag: "v" + version,
        distTag: "latest",
        publicationChannel: channel,
      };
      return {
        status: 0,
        stdout: JSON.stringify(
          ref.endsWith(":package.json") ? { name, version } : { entries: [row] },
        ),
      };
    };
    expect(releasePrebuildPlan({ env, runGit }).outputs).toBe("build=" + String(owed) + "\n");
  });
  it("never reads an untrusted maintenance catalog from a fork", () => {
    const probe = () => {
      throw new Error("untrusted");
    };
    expect(
      prebuildOwed({
        ...release,
        headRepository: "outside/Keiko",
        headVersion: "1.7.1",
        maintenance: probe,
      }),
    ).toBe(false);
    expect(() => prebuildOwed({ ...release, headVersion: "1.7.1", maintenance: probe })).toThrow(
      "untrusted",
    );
  });

  // A correction that keeps a version npm does not have yet moves the release tag onto its tree, and
  // the tag refuses a tree whose pull request built no files.
  it.each([
    ["404", "build=true\n"],
    ["200", "build=false\n"],
  ])("builds for a correction of an unpublished cut (registry %s)", (status, outputs) => {
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: REPOSITORY,
      KEIKO_HEAD_REPOSITORY: REPOSITORY,
      KEIKO_BASE_SHA: RELEASED,
      KEIKO_BUILD_SHA: HEAD,
    };
    const manifest = JSON.stringify({ name: "@scope/keiko", version: "1.14.0" });
    const probed = [];
    const runCurl = (args) => {
      probed.push(args.at(-1));
      return { status: 0, stdout: status };
    };
    const runGit = () => ({ status: 0, stdout: manifest });
    expect(releasePrebuildPlan({ env, runGit, runCurl }).outputs).toBe(outputs);
    expect(probed).toEqual(["https://registry.npmjs.org/%40scope/keiko/1.14.0"]);
  });

  it("fails the plan when npm cannot say whether the version is published", () => {
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: REPOSITORY,
      KEIKO_HEAD_REPOSITORY: REPOSITORY,
      KEIKO_BASE_SHA: RELEASED,
      KEIKO_BUILD_SHA: HEAD,
    };
    const runGit = () => ({ status: 0, stdout: '{"name":"keiko","version":"1.14.0"}' });
    const runCurl = () => ({ status: 0, stdout: "503" });
    expect(() => releasePrebuildPlan({ env, runGit, runCurl })).toThrow("npm could not say");
  });

  it("fails the plan when git cannot show a version", () => {
    const env = { GITHUB_EVENT_NAME: "pull_request", KEIKO_BASE_SHA: RELEASED };
    const runGit = () => ({ status: 128, stdout: "" });
    expect(() => releasePrebuildPlan({ env, runGit })).toThrow(
      `package.json of ${RELEASED} could not be read`,
    );
  });

  it("answers the pull request and the tag with step outputs", () => {
    const versions = { [RELEASED]: "1.8.0", [HEAD]: "1.9.0" };
    const runGit = (args) => ({
      status: 0,
      stdout: JSON.stringify({ version: versions[args[1].split(":")[0]] }),
    });
    const env = {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_REPOSITORY: REPOSITORY,
      KEIKO_HEAD_REPOSITORY: REPOSITORY,
      KEIKO_BASE_SHA: RELEASED,
      KEIKO_BUILD_SHA: HEAD,
    };
    expect(releasePrebuildPlan({ env, runGit }).outputs).toBe("build=true\n");
    const tag = { GITHUB_EVENT_NAME: "push", GITHUB_REPOSITORY: REPOSITORY, GITHUB_SHA: RELEASED };
    expect(releasePrebuildPlan({ env: tag, runGh: ghOf(facts()) }).outputs).toContain(
      `run-id=${String(RUN_ID)}\n`,
    );
    const changed = facts();
    changed.trees[HEAD] = "e".repeat(40);
    expect(releasePrebuildPlan({ env: tag, runGh: ghOf(changed) }).outputs).toBe("");
  });
});

describe("the portable workflow keeps the rest of the release after the merge", () => {
  const workflow = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));

  it("names its jobs as the resolver reads them", () => {
    const stage = workflow.jobs.stage;
    const names = interpolate(
      stage.strategy.matrix.include,
      expressionScope({ github: { event_name: "push", ref: "refs/tags/v1.13.1" } }),
    ).map((leg) => stage.name.replace("${{ matrix.platform_target }}", leg.platform_target));
    const single = ["stage-npm-root", "attest-release-files"].map((id) => workflow.jobs[id].name);
    expect([...names, ...single]).toEqual([...PREBUILD_JOB_NAMES]);
  });

  it("grants a pull request no write, secret or environment", () => {
    const signer = workflow.jobs["attest-release-files"];
    expect(signer.permissions).toEqual({
      attestations: "write",
      contents: "read",
      "id-token": "write",
    });
    expect(signer.steps.map((step) => step.run ?? "").join("\n")).not.toContain("npm ");
    for (const name of ["release-files", "stage", "stage-npm-root"]) {
      const job = workflow.jobs[name];
      expect(Object.values(job.permissions), name).toEqual(
        Object.values(job.permissions).map(() => "read"),
      );
      expect(job.environment, name).toBeUndefined();
      expect(JSON.stringify(job), name).not.toContain("secrets.");
    }
    const independent = parse(readFileSync(".github/workflows/npm-qualification.yml", "utf8"));
    expect(Object.keys(independent.on)).toEqual(["push"]);
    expect(independent.on.push.tags).toEqual(["v*"]);
    for (const job of Object.values(independent.jobs)) {
      expect(job.if).not.toContain("pull_request");
      expect(job.if).toContain("startsWith(github.ref, 'refs/tags/v')");
    }
    const rootAttest = workflow.jobs["attest-npm-root"];
    expect(rootAttest.permissions).toMatchObject({
      attestations: "write",
      "id-token": "write",
      contents: "read",
      actions: "read",
    });
    expect(JSON.stringify(rootAttest)).not.toContain("secrets.");
    for (const name of ["assemble", "release-inputs"]) {
      expect(workflow.jobs[name].if, name).not.toContain("pull_request");
    }
  });

  it("builds on the pull request exactly what prepack builds, and leaves its checks to CI", () => {
    const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
    const built = scripts.prepack
      .split(" && ")
      .filter((command) => !/^npm run (?:check:|arch:check)/u.test(command));
    const step = workflow.jobs["stage-npm-root"].steps.find(
      (candidate) => candidate.name === "Build the governed package",
    );
    const plan = workflow.jobs["stage-npm-root"].steps;
    const finish = plan.find(
      (candidate) => candidate.name === "Prepare the governed package files",
    );
    expect(plan.indexOf(finish)).toBe(plan.indexOf(step) + 1);
    expect(step.if).toBe("${{ github.event_name == 'pull_request' }}");
    expect(finish.if).toBe(step.if);
    expect([step, finish].flatMap((item) => item.run.split(" && "))).toEqual(built);
  });

  it("gives the decision job more time than its steps may take together", () => {
    const job = workflow.jobs["release-files"];
    const steps = job.steps.reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0);
    expect(job["timeout-minutes"]).toBeGreaterThan(steps + 5);
    // A step that waits for another run counts with its limit, so the sum above includes the wait.
    for (const step of job.steps) {
      const wait = /\btimeout (\d+)m /u.exec(step.run ?? "");
      if (wait) expect(step["timeout-minutes"], step.name).toBeGreaterThan(Number(wait[1]));
    }
  });

  it("requires a successful prebuild decision before a tag can allocate a staging runner", () => {
    expect(workflow.jobs.stage.if).toContain(
      "needs.release-files.result == 'success' && startsWith(github.ref, 'refs/tags/v')",
    );
    expect(workflow.jobs.stage.if).toContain("needs.release-files.outputs.run-id == ''");
    expect(workflow.jobs.assemble.if).toContain(
      "(needs.stage.result == 'success' || (needs.stage.result == 'skipped' && needs.release-files.outputs.run-id != ''))",
    );
  });
});

describe("portable-independent root authority", () => {
  function rootInventory(change) {
    const data = facts();
    const run = data.runs[0];
    run.status = "in_progress";
    run.conclusion = null;
    data.jobs = ["Stage the single root npm tarball", "Attest the reviewed npm root"].map(
      (name) => ({
        name,
        run_id: run.id,
        run_attempt: run.run_attempt,
        started_at: STARTED,
        status: "completed",
        conclusion: "success",
        head_sha: HEAD,
      }),
    );
    data.jobs.push({
      name: "Stage and smoke portable asset (macos-x64)",
      status: "queued",
      conclusion: null,
    });
    data.artifacts = data.artifacts.filter((item) => item.name === "npm-root-release-1");
    change?.(data, run);
    return data;
  }

  function root(change) {
    return reviewedRoot({
      runGh: ghOf(rootInventory(change)),
      repository: REPOSITORY,
      sha: RELEASED,
    });
  }
  it("reads the attested archive id for a stable tag without consulting the portable job conclusion", async () => {
    const env = {
      GITHUB_SHA: RELEASED,
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_EVENT_NAME: "push",
      GITHUB_REF: "refs/tags/v1.3.0",
    };
    const runGh = ghOf(rootInventory());
    await expect(main(["--root-only"], { env, runGh })).resolves.toBe(0);
    for (const ref of ["refs/heads/dev", "refs/tags/v1.3.0-beta.3"]) {
      await expect(
        main(["--root-only"], { env: { ...env, GITHUB_REF: ref }, runGh }),
      ).rejects.toThrow("stable tag push");
    }
    await expect(main(["--root-only", "wrong"], { env, runGh })).rejects.toThrow("stable tag push");
    await expect(main(["--verify-root", "extra", "list"], { env, runGh })).rejects.toThrow(
      "only the reviewed npm root",
    );
    await expect(main(["--verify-root"], { env, runGh })).rejects.toThrow(
      "only the reviewed npm root",
    );
  });
  it("makes the portable tag wait on the exact pending run and then check the full set", () => {
    const data = facts();
    Object.assign(data.runs[0], { status: "in_progress", conclusion: null });
    expect(
      resolveReleasePrebuild({ runGh: ghOf(data), repository: REPOSITORY, sha: RELEASED }),
    ).toMatchObject({ found: false, waitingFor: RUN_ID });
    const plan = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8")).jobs[
      "release-files"
    ].steps.find((step) => step.id === "plan");
    expect(plan.run).toContain("gh run watch");
    expect(plan.run).toContain("node scripts/release-prebuild.mjs");
  });
  it("binds an in-flight reviewed release PR root before portable stages finish", () => {
    expect(root()).toMatchObject({
      runId: RUN_ID,
      runAttempt: 1,
      commitSha: HEAD,
      npmArtifactId: 4,
    });
    expect(
      root((_, run) => {
        run.status = "completed";
        run.conclusion = "success";
      }).found,
    ).toBe(true);
    expect(
      root((data, run) => {
        run.status = "completed";
        run.conclusion = "failure";
        Object.assign(data.jobs[2], { status: "completed", conclusion: "failure" });
      }).found,
    ).toBe(true);
    expect(() =>
      root((data, run) => {
        run.status = "completed";
        run.conclusion = "failure";
        data.jobs[1].conclusion = "failure";
      }),
    ).toThrow("root job");
  });
  it.each([
    (data) => data.jobs.pop() && data.jobs.pop(),
    (data) => {
      data.jobs[0].conclusion = "failure";
    },
    (data) => {
      data.jobs[1].run_attempt = 2;
    },
    (data) => {
      data.jobs[1].started_at = "2026-12-23T09:00:00Z";
    },
    (data) => {
      data.jobs[1].head_sha = TREE;
    },
    (data) => {
      data.jobs[1].run_id = 5;
    },
    (data) => data.jobs.push(data.jobs[1]),
    (data) => data.artifacts.pop(),
    (data) => data.artifacts.push(data.artifacts[0]),
    (data) => {
      data.artifacts[0].expired = true;
    },
    (data) => {
      data.artifacts[0].created_at = "unavailable";
    },
    (_, run) => {
      run.run_started_at = "unavailable";
    },
    (data) => {
      data.artifacts[0].created_at = "1999-01-01T00:00:00Z";
    },
    (data) => {
      data.trees[HEAD] = HEAD;
    },
    (_data, run) => {
      run.event = "push";
    },
  ])("rejects an unbound, failed or partial root fact %#", (damage) =>
    expect(() => root(damage)).toThrow(/build|qualified|job|tree|root|pull/u),
  );
});
