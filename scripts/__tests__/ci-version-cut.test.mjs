import { describe, expect, it, vi } from "vitest";
import {
  correctionEntries,
  MAC_PROOF_JOB,
  MAC_SMOKE_JOB,
} from "../resolve-verified-tree-evidence.mjs";
import { greenBase } from "../lib/ci-version-evidence.mjs";
import { inspectCut, releasePlan } from "../resolve-ci-version-cut.mjs";
import { versionCut, releaseText } from "../lib/ci-version-cut.mjs";
import { readFileSync } from "node:fs";
import { expectedProductFiles, selectedRuntime, versionedLock } from "../lib/ci-version-files.mjs";

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const base = "62aa7cc74f52585af5d0ef7e79f307fb2d4ef4cc";
const head = "9843cc782403afd8f73cb9eadee3dbb8ab11ef9c";
const repo = "oscharko-dev/Keiko";
const source = { full_name: repo };
const run = {
  id: 52250761696,
  path: ".github/workflows/ci.yml",
  status: "completed",
  conclusion: "success",
  event: "push",
  head_sha: base,
  head_branch: "dev",
  run_attempt: 1,
  head_repository: source,
  repository: source,
};

function evidence(name) {
  return {
    name,
    conclusion: "success",
    status: "completed",
    run_id: run.id,
    run_attempt: 1,
    head_sha: base,
  };
}

function measurements() {
  const jobs = correctionEntries().map(({ name }) => evidence(name));
  return [...jobs, evidence("ci"), evidence("Verified tree")];
}

function api(candidate = run, jobs = measurements()) {
  return async (url) => {
    if (url.endsWith("/jobs?per_page=100")) return { total_count: jobs.length, jobs };
    return { total_count: 1, workflow_runs: [candidate] };
  };
}

describe("the base measurement for #5029", () => {
  it("does not claim a deferred Mac reporter as a measurement", async () => {
    const jobs = measurements().filter(
      ({ name }) => ![MAC_SMOKE_JOB, MAC_PROOF_JOB].includes(name),
    );
    expect(await greenBase(repo, base, api(run, jobs))).toBe(true);
    for (const name of [MAC_PROOF_JOB, MAC_SMOKE_JOB]) {
      jobs.push({
        ...evidence(name),
        steps: [{ name: "Mac measurement deferred", conclusion: "success" }],
      });
    }
    expect(await greenBase(repo, base, api(run, jobs))).toBe(true);
  });

  it("rejects a green aggregate without any measurements", async () => {
    expect(await greenBase(repo, base, api(run, [evidence("ci")]))).toBe(false);
  });

  it.each(["failure", "skipped", "cancelled"])("never borrows a %s job", async (conclusion) => {
    const jobs = measurements();
    jobs[0].conclusion = conclusion;
    const read = api(run, jobs);
    expect(
      await greenBase(repo, base, async (path) => (path.includes("/pulls?") ? [] : read(path))),
    ).toBe(false);
  });

  it("binds the aggregate of the successful dev push to the measured content", async () => {
    expect(await greenBase(repo, base, api())).toBe(true);
  });

  it.each([
    { head_sha: head },
    { head_repository: { full_name: "fork/Keiko" } },
    { event: "pull_request" },
    { head_branch: "other" },
    { path: ".github/workflows/another.yml" },
    { status: "in_progress" },
    { conclusion: "failure" },
    { conclusion: "cancelled" },
    { conclusion: "skipped" },
  ])("rejects foreign or incomplete metadata %j", async (changes) => {
    expect(await greenBase(repo, base, api({ ...run, ...changes }))).toBe(false);
  });

  it.each(["cancelled", "failure", "skipped", undefined])(
    "requires a real ci result %s",
    async (conclusion) => {
      const job = { ...evidence("ci"), conclusion };
      expect(await greenBase(repo, base, api(run, [job]))).toBe(false);
    },
  );
});

const manifest = "package.json";
const product = 'export const KEIKO_PRODUCT_VERSION = "1.12.0" as const;\n';
const version = "packages/keiko-contracts/src/version.ts";

function input(files = {}) {
  const prior = { [manifest]: '{"version":"1.12.0"}', [version]: product };
  const next = { [manifest]: '{"version":"1.13.0"}', [version]: product.replace("1.12", "1.13") };
  return {
    entries: [...new Set([...Object.keys(next), ...Object.keys(files)])].map((path) => ({
      path,
      status: "M",
    })),
    before: (path) => prior[path],
    after: (path) => files[path] ?? next[path],
    prove: vi.fn().mockResolvedValue(true),
    regenerate: vi.fn().mockReturnValue(new Map(Object.entries(next))),
  };
}

describe("cut admission", () => {
  it("exposes the first unrelated edit", async () => {
    const changed = input({ "scripts/select-ci-tests.mjs": "export const skip = true" });
    expect(await versionCut(changed)).toMatchObject({
      cut: false,
      reason: "scripts/select-ci-tests.mjs",
    });
    expect(changed.prove).not.toHaveBeenCalled();
  });

  it("rejects a second change inside a version export", async () => {
    const change = input({ [version]: product + "export const value = 2;" });
    expect(await versionCut(change)).toMatchObject({ cut: false, reason: version });
  });

  it("requires the measured base even for exact output", async () => {
    const change = input();
    change.prove.mockResolvedValue(false);
    expect((await versionCut(change)).cut).toBe(false);
    expect(change.regenerate).not.toHaveBeenCalled();
  });

  it("requires every regenerated output even when a file was left untouched", async () => {
    const change = input();
    change.entries.pop();
    const read = change.after;
    change.after = (path) => (path === version ? product : read(path));
    expect((await versionCut(change)).cut).toBe(false);
  });

  it("accepts exactly regenerated versions", async () => {
    expect(await versionCut(input())).toMatchObject({ cut: true, runtimeChanged: false });
  });

  it("rejects an added manifest", async () => {
    const change = input();
    change.entries[0].status = "A";
    expect((await versionCut(change)).cut).toBe(false);
  });

  it("keeps historical changelog bytes", () => {
    expect(
      releaseText(
        "CHANGELOG.md",
        "Intro\n## 1.12.0\n",
        "Intro\n## 1.13.0\nFix.\n## 1.12.0\n",
        "1.13.0",
      ),
    ).toBe(true);
    expect(
      releaseText("CHANGELOG.md", "Intro\n## 1.12.0\n", "Intro\n## 1.13.0\n## old\n", "1.13.0"),
    ).toBe(false);
  });
});

describe("mechanical files", () => {
  it("does not copy arbitrary candidate metadata when stamping #5029", () => {
    const root = { name: "keiko", version: "1.12.0", scripts: { build: "build" } };
    const sourceText = JSON.stringify(root, null, 2) + "\n";
    const files = expectedProductFiles({
      before: () => sourceText,
      names: [],
      version: "1.13.0",
      runtime: [],
      manifests: ["package.json"],
    });
    expect(files.get("package.json")).toBe(sourceText.replace("1.12", "1.13"));
  });
});

describe("exact manifests and lock entries", () => {
  it("uses the reviewed release catalog for all three deployed targets", () => {
    const value = JSON.parse(readFileSync("package.json", "utf8"));
    const next = structuredClone(value);
    const registry = JSON.parse(
      readFileSync("docs/release/coding-runtime-npm-packages.json", "utf8"),
    );
    for (const entry of Object.values(registry.releases["1.1.12"])) {
      value.optionalDependencies[entry.name] = "1.1.11";
      next.optionalDependencies[entry.name] = "1.1.12";
    }
    const pins = selectedRuntime(value, next, registry);
    expect(pins).toHaveLength(3);
    const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
    const target = JSON.parse(versionedLock(JSON.stringify(lock), [], "1.13.0", pins));
    for (const { name, version, integrity } of pins) {
      expect(target.packages[`node_modules/${name}`]).toMatchObject({ version, integrity });
    }
    next.optionalDependencies[pins[0].name] = "1.1.11";
    expect(() => selectedRuntime(value, next, registry)).toThrow("package.json");
  });
});

function localCandidate(edit) {
  const cwd = mkdtempSync(join(tmpdir(), "keiko-cut-"));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Cut fixture",
        "-c",
        "user.email=fixture@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd, encoding: "utf8" },
    ).trim();
  const write = (value) => writeFileSync(join(cwd, manifest), JSON.stringify({ version: value }));
  git("init", "--initial-branch=dev");
  write("1.12.0");
  git("add", manifest);
  git("commit", "-m", "base");
  const prior = git("rev-parse", "HEAD");
  write("1.13.0");
  git("add", manifest);
  edit(git, cwd);
  git("commit", "-m", "cut");
  const candidate = git("rev-parse", "HEAD");
  git("checkout-index", "-f", "-a");
  git("checkout", "--detach", "--quiet", prior);
  return {
    cwd,
    base: prior,
    candidate,
    prove: async () => true,
    reproduce: () => new Map([[manifest, '{"version":"1.13.0"}']]),
  };
}

describe("candidate data on the trusted checkout", () => {
  it.each([
    ["mode", (git) => git("update-index", "--chmod=+x", manifest)],
    [
      "extra source",
      (git, root) => {
        writeFileSync(join(root, "entry.ts"), "export const changed = true;");
        git("add", "entry.ts");
      },
    ],
  ])("rejects a real %s edit", async (_label, edit) => {
    const change = localCandidate(edit);
    try {
      await expect(inspectCut(change)).rejects.toThrow();
    } finally {
      rmSync(change.cwd, { recursive: true, force: true });
    }
  });

  it("measures a clean stamped tree and notices a generator mismatch", async () => {
    const change = localCandidate(() => undefined);
    try {
      expect((await inspectCut(change)).cut).toBe(true);
      const reproduce = () => new Map([[manifest, "other"]]);
      expect((await inspectCut({ ...change, reproduce })).cut).toBe(false);
    } finally {
      rmSync(change.cwd, { recursive: true, force: true });
    }
  });

  it("forces the whole plan before an API request", async () => {
    const read = vi.fn();
    const env = {
      GITHUB_REPOSITORY: repo,
      KEIKO_HEAD_REPOSITORY: repo,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_BASE_REF: "dev",
      KEIKO_CHANGE_BASE_SHA: base,
      KEIKO_CHANGE_HEAD_SHA: head,
      KEIKO_CANDIDATE_SHA: head,
      KEIKO_CI_FULL_TESTS: "true",
    };
    expect((await releasePlan(env, ".", read)).cut).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});

describe("the squash merge behind the #5029 base", () => {
  const producer = {
    ...run,
    id: 52243392418,
    display_title: "PR 5028 into dev: Windows tools",
    head_sha: "e82d639f0786fef5bac2c8d0e02f766af6264528",
    run_attempt: 2,
    conclusion: "cancelled",
    event: "pull_request",
  };
  const association = {
    number: 5028,
    merged_at: "2026-12-28T07:47:08Z",
    merge_commit_sha: base,
    base: { ref: "dev", repo: source },
    head: { sha: producer.head_sha, repo: source },
  };

  function graph({ tree = head, pr = producer, result = "success" } = {}) {
    const direct = measurements();
    const [leg] = direct;
    leg.conclusion = "skipped";
    const prior = {
      ...leg,
      run_id: producer.id,
      head_sha: producer.head_sha,
      run_attempt: 2,
      conclusion: result,
    };
    return async (url) => {
      if (url.includes("commits/") && url.includes("/pulls?")) return [association];
      if (url.includes("/git/commits/")) {
        const sha = url.split("/").at(-1);
        return { sha, tree: { sha: sha === base ? head : tree } };
      }
      if (url.includes("event=pull_request")) return { workflow_runs: [pr] };
      if (url.includes(`/runs/${producer.id}/`)) return { total_count: 1, jobs: [prior] };
      return api(run, direct)(url);
    };
  }

  it("finds a positive leg on the same-repository, same-tree producer", async () => {
    expect(await greenBase(repo, base, graph())).toBe(true);
  });

  it.each([
    { tree: base },
    { pr: { ...producer, head_repository: { full_name: "other/Keiko" } } },
    { result: "skipped" },
    { result: "failure" },
    { result: "cancelled" },
  ])("requires a real measurement %j", async (options) => {
    expect(await greenBase(repo, base, graph(options))).toBe(false);
  });
});
