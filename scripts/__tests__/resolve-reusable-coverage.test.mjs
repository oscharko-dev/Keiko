import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  REUSABLE_COVERAGE_ARTIFACTS,
  acceptCoverageArtifacts,
  publishCoverage,
  resolveReusableCoverage,
} from "../resolve-reusable-coverage.mjs";

// ADR-0178 D1 (#4796). Reusing the proving run's coverage is the one path that lets a proven `dev`
// tree skip ten coverage suites, so every refusal is driven here: each must answer `false` and
// leave the suites running.

const complete = () => REUSABLE_COVERAGE_ARTIFACTS.map((name) => ({ name, expired: false }));

const ENV = {
  KEIKO_EVENT_NAME: "push",
  KEIKO_REF: "refs/heads/dev",
  KEIKO_TREE_VERIFIED: "true",
  KEIKO_EVIDENCE_RUN_ID: "4242",
  KEIKO_REPOSITORY: "owner/repo",
  KEIKO_TOKEN: "test-token",
};

function withEnv(overrides) {
  for (const [key, value] of Object.entries({ ...ENV, ...overrides })) {
    if (value === undefined) vi.stubEnv(key, "");
    else vi.stubEnv(key, value);
  }
}

function stubArtifacts(body, status = 200) {
  const fetch = vi.fn(async () => ({ ok: status === 200, status, json: async () => body }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("acceptCoverageArtifacts", () => {
  it("names the ten coverage artifacts the coverage jobs upload", () => {
    const workflow = readFileSync(
      join(import.meta.dirname, "../../.github/workflows/ci.yml"),
      "utf8",
    );
    expect(REUSABLE_COVERAGE_ARTIFACTS).toHaveLength(10);
    expect(workflow).toContain("name: coverage-blob-packages-${{ matrix.shard }}");
    expect(workflow).toContain("name: coverage-blob-scripts-${{ matrix.shard }}");
    expect(workflow).toContain("name: coverage-report-ui");
  });

  it("accepts a run whose every artifact is present once and unexpired", () => {
    expect(acceptCoverageArtifacts({ artifacts: complete() })).toEqual({ reusable: true });
  });

  it.each([
    ["an unreadable list", { artifacts: "nope" }],
    ["no answer", undefined],
    ["a missing shard", { artifacts: complete().slice(1) }],
    [
      "a duplicated shard",
      { artifacts: [...complete(), { name: "coverage-report-ui", expired: false }] },
    ],
    [
      "an expired shard",
      { artifacts: complete().map((a, i) => (i === 3 ? { ...a, expired: true } : a)) },
    ],
    [
      "an unknown expiry",
      { artifacts: complete().map((a, i) => (i === 0 ? { name: a.name } : a)) },
    ],
  ])("refuses %s", (_name, payload) => {
    expect(acceptCoverageArtifacts(payload).reusable).toBe(false);
  });
});

describe("resolveReusableCoverage", () => {
  it("reuses the proving run's coverage on a proven dev push", async () => {
    withEnv({});
    const fetch = stubArtifacts({ artifacts: complete() });
    await expect(resolveReusableCoverage()).resolves.toEqual({ reusable: true, runId: "4242" });
    expect(String(fetch.mock.calls[0]?.[0])).toContain(
      "/repos/owner/repo/actions/runs/4242/artifacts",
    );
  });

  it.each([
    ["a pull request", { KEIKO_EVENT_NAME: "pull_request" }],
    ["a push to another branch", { KEIKO_REF: "refs/heads/feature" }],
    ["an unproven tree", { KEIKO_TREE_VERIFIED: "false" }],
    ["a malformed run id", { KEIKO_EVIDENCE_RUN_ID: "42; rm" }],
  ])("refuses %s without asking GitHub", async (_name, overrides) => {
    withEnv(overrides);
    const fetch = stubArtifacts({ artifacts: complete() });
    await expect(resolveReusableCoverage()).resolves.toMatchObject({ reusable: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws on an API error, which the entry point turns into running the suites", async () => {
    withEnv({});
    stubArtifacts({}, 404);
    await expect(resolveReusableCoverage()).rejects.toThrow("GitHub API 404");
  });
});

describe("publishCoverage", () => {
  it("writes the verdict as a step output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-reuse-"));
    try {
      const output = join(dir, "out");
      vi.stubEnv("GITHUB_OUTPUT", output);
      vi.spyOn(console, "log").mockImplementation(() => undefined);
      await publishCoverage({ reusable: false, reason: "test" });
      await publishCoverage({ reusable: true, runId: "1" });
      expect(readFileSync(output, "utf8")).toBe(
        "coverage-reusable=false\ncoverage-reusable=true\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
