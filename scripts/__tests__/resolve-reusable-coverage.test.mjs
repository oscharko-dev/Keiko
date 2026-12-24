import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { testPlanScope } from "../lib/ci-test-selection.mjs";

import {
  REUSABLE_COVERAGE_ARTIFACTS,
  acceptCoverageArtifacts,
  publishCoverage,
  remainingCoverage,
  resolveReusableCoverage,
} from "../resolve-reusable-coverage.mjs";

const host = vi.hoisted(() => ({ exec: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: host.exec }));
vi.mock("../lib/host-executable.mjs", () => ({
  resolveHostExecutable: (name) => `/trusted/${name}`,
}));

// ADR-0178 D1 (#4796). Reusing the proving run's coverage is the one path that lets a proven `dev`
// tree skip ten coverage suites, so every refusal is driven here: each must answer `false` and
// leave the suites running.

const planArtifact = (packages) => ({
  name: `ci-test-plan-${testPlanScope(packages)}`,
  expired: false,
});
const complete = () => REUSABLE_COVERAGE_ARTIFACTS.map((name) => ({ name, expired: false }));

const ENV = {
  KEIKO_EVENT_NAME: "push",
  KEIKO_REF: "refs/heads/dev",
  KEIKO_TREE_VERIFIED: "true",
  KEIKO_UNPROVEN_JOBS: "[]",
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

// Answers like GitHub: a `name=` query lists only the artifacts carrying that name.
function stubArtifacts(body, status = 200) {
  const fetch = vi.fn(async (url) => {
    const name = new URL(String(url)).searchParams.get("name");
    const answer =
      name !== null && Array.isArray(body.artifacts)
        ? { artifacts: body.artifacts.filter((artifact) => artifact.name === name) }
        : body;
    return { ok: status === 200, status, json: async () => answer };
  });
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

describe("scoped coverage supplement", () => {
  const proof = { head: "a".repeat(40), tree: "b".repeat(40) };
  const names = ["keiko-editor", "keiko-server", "keiko-ui", "keiko-sdk"];
  const record = { ...proof, packages: ["keiko-editor", "keiko-server", "keiko-ui"] };
  const blobs = complete().filter(({ name }) => !name.startsWith("coverage-blob-scripts-"));
  const artifacts = [...blobs, planArtifact(record.packages)];

  it("plans only missed package tests and retains the previously measured UI", () => {
    expect(remainingCoverage(record, proof, names, artifacts)).toEqual({
      packages: ["keiko-sdk"],
      ui: true,
    });
    expect(
      remainingCoverage({ ...record, packages: ["keiko-editor"] }, proof, names, [
        ...blobs,
        planArtifact(["keiko-editor"]),
      ]),
    ).toEqual({ packages: ["keiko-server", "keiko-sdk"], ui: false });
  });

  it("rejects a missing, expired, different or duplicate plan even with all coverage blobs", () => {
    const plan = planArtifact(record.packages);
    for (const extra of [
      [],
      [{ ...plan, expired: true }],
      [planArtifact(["keiko-ui"])],
      [plan, plan],
    ]) {
      expect(remainingCoverage(record, proof, names, [...blobs, ...extra])).toBeNull();
    }
  });

  it("requires the exact proving tree and every artifact it will consume", () => {
    expect(
      remainingCoverage({ ...record, tree: "c".repeat(40) }, proof, names, artifacts),
    ).toBeNull();
    expect(remainingCoverage(record, proof, names, artifacts.slice(1))).toBeNull();
    expect(
      remainingCoverage(
        record,
        proof,
        names,
        artifacts.filter(({ name }) => name !== "coverage-report-ui"),
      ),
    ).toBeNull();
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

  it("asks for every coverage artifact by name, so a run with many artifacts still reuses", async () => {
    withEnv({});
    const unrelated = Array.from({ length: 150 }, (_, index) => ({
      name: `trace-${String(index)}`,
      expired: false,
    }));
    const all = [...unrelated, ...complete()];
    const fetch = vi.fn(async (url) => {
      const name = new URL(String(url)).searchParams.get("name");
      const page = name === null ? all.slice(0, 100) : all.filter((a) => a.name === name);
      return { ok: true, status: 200, json: async () => ({ artifacts: page }) };
    });
    vi.stubGlobal("fetch", fetch);
    await expect(resolveReusableCoverage()).resolves.toEqual({ reusable: true, runId: "4242" });
    const queried = fetch.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("name"));
    expect(queried).toEqual([...REUSABLE_COVERAGE_ARTIFACTS]);
  });

  it("refuses when a name query answers no artifact list", async () => {
    withEnv({});
    stubArtifacts({ message: "not a list" });
    await expect(resolveReusableCoverage()).resolves.toMatchObject({
      reusable: false,
      reason: "coverage-blob-packages-1: artifact list unreadable",
    });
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

  it("does not omit a real workspace absent from the recorded test plan", async () => {
    const head = "b".repeat(40);
    const tree = "c".repeat(40);
    withEnv({ KEIKO_EVIDENCE_HEAD_SHA: head, KEIKO_EVIDENCE_TREE_SHA: tree });
    const retained = complete().filter(({ name }) => !name.startsWith("coverage-blob-scripts-"));
    stubArtifacts({
      artifacts: [
        ...retained,
        { name: "ci-skipped-tests-v1", expired: false },
        planArtifact(["keiko-ui"]),
      ],
    });
    const verdict = await resolveReusableCoverage(async () => ({
      head,
      tree,
      packages: ["keiko-ui", "keiko-sdk"],
    }));
    expect(verdict.reusable).toBe(false);
    expect(verdict).not.toHaveProperty("remainder");
  });

  it("downloads a matching scoped receipt and publishes the omitted workspace plan", async () => {
    const head = "b".repeat(40);
    const tree = "c".repeat(40);
    withEnv({ KEIKO_EVIDENCE_HEAD_SHA: head, KEIKO_EVIDENCE_TREE_SHA: tree });
    const retained = complete().filter(({ name }) => !name.startsWith("coverage-blob-scripts-"));
    stubArtifacts({
      artifacts: [
        ...retained,
        { name: "ci-skipped-tests-v1", expired: false },
        planArtifact(["keiko-editor", "keiko-ui"]),
      ],
    });
    host.exec.mockImplementation((_executable, args) => {
      writeFileSync(
        join(args.at(-1), "skipped.json"),
        JSON.stringify({ head, tree, packages: ["keiko-editor", "keiko-ui"] }),
      );
    });
    const verdict = await resolveReusableCoverage();
    expect(verdict).toMatchObject({ reusable: false, runId: "4242", remainder: { ui: true } });
    expect(verdict.remainder.packages).not.toContain("keiko-editor");
    expect(verdict.remainder.packages).not.toContain("keiko-ui");
    expect(verdict.remainder.packages).toContain("keiko-server");
    expect(host.exec).toHaveBeenCalledWith(
      "/trusted/gh",
      [
        "run",
        "download",
        "4242",
        "--repo",
        "owner/repo",
        "--name",
        "ci-skipped-tests-v1",
        "--dir",
        expect.any(String),
      ],
      expect.objectContaining({ stdio: "pipe" }),
    );
  });

  it("falls back to a full run if a scoped receipt no longer matches the proving tree", async () => {
    withEnv({ KEIKO_EVIDENCE_HEAD_SHA: "a".repeat(40), KEIKO_EVIDENCE_TREE_SHA: "b".repeat(40) });
    const retained = complete().filter(({ name }) => !name.startsWith("coverage-blob-scripts-"));
    stubArtifacts({ artifacts: [...retained, { name: "ci-skipped-tests-v1", expired: false }] });
    const readScope = vi.fn(async () => ({
      head: "a".repeat(40),
      tree: "c".repeat(40),
      packages: ["keiko-editor"],
    }));
    expect(await resolveReusableCoverage(readScope)).toMatchObject({
      reusable: false,
      reason: expect.stringContaining("coverage-blob-scripts"),
    });
  });

  it.each(["", "not json", '{"a":1}', "[7]"])(
    "throws on the list of unproven jobs %j instead of trusting every file",
    async (list) => {
      withEnv({ KEIKO_UNPROVEN_JOBS: list });
      const fetch = stubArtifacts({ artifacts: complete() });
      await expect(resolveReusableCoverage()).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    },
  );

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
      await publishCoverage({
        reusable: false,
        runId: "2",
        remainder: { ui: true, packages: ["keiko-sdk"] },
      });
      expect(readFileSync(output, "utf8")).toBe(
        "coverage-reusable=false\ncoverage-reusable=true\n" +
          "proven-suites=,coverage-packages,coverage-scripts,coverage-ui,\ncoverage-reusable=false\n" +
          'coverage-pr-packages=true\ncoverage-pr-ui=true\ncoverage-complement=["keiko-sdk"]\n',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
