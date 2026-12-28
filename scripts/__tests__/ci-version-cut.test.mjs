import { describe, expect, it, vi } from "vitest";
import { versionCut, greenBase, releaseText } from "../lib/ci-version-cut.mjs";
import { readFileSync } from "node:fs";
import { expectedProductFiles, selectedRuntime, versionedLock } from "../lib/ci-version-files.mjs";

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
  return { name, conclusion: "success", status: "completed", run_id: run.id, run_attempt: 1, head_sha: base };
}

function api(candidate = run, jobs = [evidence("ci")]) {
  return async (url) => {
    if (url.endsWith("/jobs?per_page=100")) return { total_count: jobs.length, jobs };
    return { total_count: 1, workflow_runs: [candidate] };
  };
}

describe("the base measurement for #5029", () => {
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

  it.each(["cancelled", "failure", "skipped", undefined])("requires a real ci result %s", async (conclusion) => {
    const job = { ...evidence("ci"), conclusion };
    expect(await greenBase(repo, base, api(run, [job]))).toBe(false);
  });
});

const manifest = "package.json";
const product = 'export const KEIKO_PRODUCT_VERSION = "1.12.0" as const;\n';
const version = "packages/keiko-contracts/src/version.ts";

function input(files = {}) {
  const prior = { [manifest]: '{"version":"1.12.0"}', [version]: product };
  const next = { [manifest]: '{"version":"1.13.0"}', [version]: product.replace("1.12", "1.13") };
  return {
    entries: [...new Set([...Object.keys(next), ...Object.keys(files)])].map((path) => ({ path, status: "M" })),
    before: (path) => prior[path],
    after: (path) => files[path] ?? next[path],
    prove: vi.fn().mockResolvedValue(true),
    regenerate: vi.fn().mockReturnValue(new Map(Object.entries(next))),
  };
}

describe("cut admission", () => {
  it("exposes the first unrelated edit", async () => {
    const changed = input({ "scripts/select-ci-tests.mjs": "export const skip = true" });
    expect(await versionCut(changed)).toMatchObject({ cut: false, reason: "scripts/select-ci-tests.mjs" });
    expect(changed.prove).not.toHaveBeenCalled();
  });

  it("rejects a second change inside a version export", async () => {
    const change = input({ [version]: product + 'export const value = 2;' });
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
    expect((await versionCut(change)).cut).toBe(false);
  });

  it("accepts exactly regenerated versions", async () => {
    expect(await versionCut(input())).toMatchObject({ cut: true, runtimeChanged: false });
  });

  it("rejects a changed executable mode on an admitted file", async () => {
    const change = input();
    change.entries[0].status = "A";
    expect((await versionCut(change)).cut).toBe(false);
  });

  it("keeps historical changelog bytes", () => {
    expect(releaseText("CHANGELOG.md", "Intro\n## 1.12.0\n", "Intro\n## 1.13.0\nFix.\n## 1.12.0\n", "1.13.0")).toBe(true);
    expect(releaseText("CHANGELOG.md", "Intro\n## 1.12.0\n", "Intro\n## 1.13.0\n## old\n", "1.13.0")).toBe(false);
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
    const registry = JSON.parse(readFileSync("docs/release/coding-runtime-npm-packages.json", "utf8"));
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
