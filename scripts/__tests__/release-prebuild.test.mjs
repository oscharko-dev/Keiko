// ADR-0178 D10: the release takes the files a release pull request built only when the released tree
// is byte-identical and every fact binds them to that build. Each red control below changes one fact
// of an otherwise proven release and expects the tag build to build itself.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import {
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
import { releasePrebuildPlan } from "../release-prebuild.mjs";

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
    jobs: PREBUILD_JOB_NAMES.map((name) => ({ name, conclusion: "success" })),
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
  if (path.includes("/jobs?")) return { total_count: data.jobs.length, jobs: data.jobs };
  if (path.includes("/artifacts?")) {
    return { total_count: data.artifacts.length, artifacts: data.artifacts };
  }
  throw new Error(`unexpected read ${path}`);
}

function ghOf(data) {
  return (args) => ({ status: 0, stdout: JSON.stringify(answer(data, args[1])) });
}

function unchanged(data) {
  return data;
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
  ])("builds on the tag instead for %s", (_label, change, reason) => {
    const result = resolveWith(change);
    expect(result.found).toBe(false);
    expect(result.reason).toMatch(reason);
  });

  it("reads the current attempt of a fully re-run build", () => {
    const rerun = (data) => {
      const earlier = data.artifacts.map((entry) => ({
        ...entry,
        id: entry.id + 100,
        created_at: "2026-12-23T09:00:00Z",
      }));
      data.artifacts.push(...earlier);
    };
    expect(resolveWith(rerun)).toMatchObject({ found: true, npmArtifactId: 4 });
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
  ])("refuses %s", (_label, change) => {
    expect(named(change).found).toBe(false);
  });

  it("refuses manifests that name no run", () => {
    expect(named(unchanged, null).found).toBe(false);
  });
});

describe("the attested file list", () => {
  const MERGE = "f".repeat(40);
  const BASE = "9".repeat(40);

  function attest(change = unchanged) {
    const data = { status: 0, parents: [BASE, HEAD], mergeBase: BASE, calls: [] };
    change(data);
    const certificate = {
      sourceRepositoryDigest: MERGE,
      runInvocationURI: `https://github.com/${REPOSITORY}/actions/runs/${String(RUN_ID)}/attempts/1`,
    };
    const runGh = (args) => {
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
    assertListAttested({
      runGh,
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

  it.each([
    ["an unattested list", (d) => (d.status = 1), /no attestation/u],
    ["a list another run signed", (d) => (d.runId = RUN_ID + 1), /did not merge/u],
    ["a list another attempt signed", (d) => (d.runAttempt = 2), /did not merge/u],
    ["another head", (d) => (d.parents = [BASE, RELEASED]), /did not merge/u],
    ["no merge commit", (d) => (d.parents = [HEAD]), /did not merge/u],
    ["a prepared base branch", (d) => (d.mergeBase = "8".repeat(40)), /did not merge/u],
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
    const names = stage.strategy.matrix.include.map((leg) =>
      stage.name.replace("${{ matrix.platform_target }}", leg.platform_target),
    );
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
    for (const name of ["assemble", "release-inputs", "qualify-npm-runtime"]) {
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
    expect(step.run.split(" && ")).toEqual(built);
  });

  it("gives the decision job more time than its steps may take together", () => {
    const job = workflow.jobs["release-files"];
    const steps = job.steps.reduce((sum, step) => sum + (step["timeout-minutes"] ?? 0), 0);
    expect(job["timeout-minutes"]).toBeGreaterThan(steps + 5);
  });

  it("builds on the tag whenever the decision names no run", () => {
    expect(workflow.jobs.stage.if).toContain("needs.release-files.outputs.run-id == ''");
    expect(workflow.jobs.assemble.if).toContain(
      "(needs.stage.result == 'success' || (needs.stage.result == 'skipped' && needs.release-files.outputs.run-id != ''))",
    );
  });
});
