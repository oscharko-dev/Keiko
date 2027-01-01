// quick-check: guard
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { admitHotfixLane, runHotfixLane } from "../check-hotfix-lane.mjs";
import {
  classifyHotfixChange,
  hotfixRefusal,
  isDerivedOnlyEvidenceChange,
  isVersionOnlyManifestChange,
  requestsHotfixLane,
} from "../lib/hotfix-lane.mjs";

// docs/qa/hotfix-lane.md. The lane skips gates, so every refusal is driven directly: the half
// that keeps a broad change on the full matrix is the half that matters.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const CI = parse(readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8"));
const SAME_REPO = {
  headRef: "hotfix/pod-chat-lock",
  headRepository: "owner/repo",
  repository: "owner/repo",
  baseRef: "dev",
};
const always = { versionOnly: () => true, derivedOnly: () => true };
const never = { versionOnly: () => false, derivedOnly: () => false };
const modified = (path) => ({ path, status: "M" });

describe("requestsHotfixLane", () => {
  it("admits only a same-repository hotfix branch into dev", () => {
    expect(requestsHotfixLane(SAME_REPO)).toBe(true);
    expect(requestsHotfixLane({ ...SAME_REPO, headRepository: "fork/repo" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, baseRef: "main" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, headRef: "hotfix/" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, headRef: "fix/hotfix/x" })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, headRef: undefined })).toBe(false);
    expect(requestsHotfixLane({ ...SAME_REPO, repository: "", headRepository: "" })).toBe(false);
  });
});

describe("hotfixRefusal", () => {
  it.each([
    "packages/keiko-server/src/chat/podChat.ts",
    "packages/keiko-server/src/chat/podChat.test.ts",
    "packages/keiko-contracts/src/activity-log-identity.generated.ts",
    "packages/keiko-ui/src/app/components/Status.tsx",
    "src/cli.ts",
    "tests/pod-chat-lock.test.ts",
    "docs/observability/op-catalog.generated.json",
    "docs/troubleshooting/pod-chat.md",
    "design-system/messages.html",
    "CHANGELOG.md",
    "release-impact.catalog.json",
  ])("lets the fix or the cut carry %s", (path) => {
    expect(hotfixRefusal(modified(path), never)).toBeUndefined();
  });

  it.each([
    [".github/workflows/ci.yml", /workflows/u],
    [".github/actions/setup-sandbox-isolation/action.yml", /workflows/u],
    ["scripts/check-import-policy.mjs", /tooling/u],
    ["scripts/__tests__/release-impact-notes.test.mjs", /tooling/u],
    [".githooks/pre-push", /tooling/u],
    ["eslint.config.js", /outside/u],
    ["tsconfig.json", /outside/u],
    ["vitest.config.ts", /outside/u],
    ["packages/keiko-server/tsconfig.json", /outside/u],
    ["packages/keiko-ui/vitest.config.ts", /outside/u],
    ["native/secure-workspace-read/src/main.rs", /outside/u],
    ["tests/e2e/chat.spec.ts", /outside/u],
    ["tests/support/property-testing.ts", /outside/u],
    ["tests/fixtures/x/a.test.ts", /outside/u],
    [".npmrc", /outside/u],
    ["docs/qa/fallow/dupes-baseline.json", /gate data/u],
    ["docs/qa/security-mutation-baseline.json", /gate data/u],
    ["docs/observability/legacy-failure-path-register.json", /gate data/u],
    ["docs/release/coding-runtime-npm-packages.json", /gate data/u],
    ["docs/architecture/layers.v1.json", /gate data/u],
    ["design-system/tokens.json", /gate data/u],
  ])("refuses %s", (path, reason) => {
    expect(hotfixRefusal(modified(path), always)).toMatch(reason);
  });

  it.each([
    "tests/architecture/boundaries.test.ts",
    "packages/keiko-server/src/chat/podChat.test.ts",
    "packages/keiko-ui/src/app/Status.test.tsx",
  ])("refuses the deletion of the test %s", (path) => {
    expect(hotfixRefusal({ path, status: "D" }, always)).toMatch(/delete a test/u);
    expect(hotfixRefusal({ path, status: "A" }, always)).toBeUndefined();
  });

  it("lets release-cut evidence through only when derived values moved", () => {
    for (const path of [
      "docs/qa/package-coverage-baseline.json",
      "docs/release/1580-workspace-perf-evidence.json",
    ]) {
      expect(hotfixRefusal(modified(path), always)).toBeUndefined();
      expect(hotfixRefusal(modified(path), never)).toMatch(/measured values/u);
    }
  });

  it("lets a manifest through only as a version cut", () => {
    for (const path of ["package.json", "package-lock.json", "packages/keiko-ui/package.json"]) {
      expect(hotfixRefusal(modified(path), always)).toBeUndefined();
      expect(hotfixRefusal(modified(path), never)).toMatch(/only versions/u);
    }
  });
});

describe("classifyHotfixChange", () => {
  it("admits a fix with its version cut and names every refused path", () => {
    expect(
      classifyHotfixChange(["packages/keiko-git/src/a.ts", "CHANGELOG.md"].map(modified), never),
    ).toEqual({
      admitted: true,
    });
    expect(
      classifyHotfixChange(
        ["packages/keiko-git/src/a.ts", ".github/workflows/ci.yml", "scripts/x.mjs"].map(modified),
        never,
      ),
    ).toEqual({
      admitted: false,
      refused: [
        { path: ".github/workflows/ci.yml", reason: expect.stringMatching(/workflows/u) },
        { path: "scripts/x.mjs", reason: expect.stringMatching(/tooling/u) },
      ],
    });
  });

  it("refuses an empty change set", () => {
    expect(classifyHotfixChange([], always).admitted).toBe(false);
  });
});

describe("isVersionOnlyManifestChange", () => {
  const manifest = (version, extra = {}) =>
    JSON.stringify({
      name: "@oscharko-dev/keiko-server",
      version,
      scripts: { build: "tsc -b" },
      dependencies: { "@oscharko-dev/keiko-contracts": version, zod: "4.1.0" },
      ...extra,
    });

  it("accepts the own version and internal pins", () => {
    expect(isVersionOnlyManifestChange("package.json", manifest("1.7.2"), manifest("1.7.3"))).toBe(
      true,
    );
  });

  it.each([
    [
      "an internal pin turned into another source",
      manifest("1.7.3").replace(
        '"@oscharko-dev/keiko-contracts":"1.7.3"',
        '"@oscharko-dev/keiko-contracts":"github:x/y"',
      ),
    ],
    ["a third-party range", manifest("1.7.3").replace("4.1.0", "4.2.0")],
    ["a script", manifest("1.7.3").replace("tsc -b", "tsc -b && curl x")],
    ["a new field", manifest("1.7.3", { bin: { keiko: "x" } })],
    ["unparsable JSON", "{"],
    ["a deleted manifest", ""],
  ])("refuses %s", (_label, head) => {
    expect(isVersionOnlyManifestChange("package.json", manifest("1.7.2"), head)).toBe(false);
  });

  const lock = (version, zod = "4.1.0") =>
    JSON.stringify({
      name: "@oscharko-dev/keiko",
      version,
      lockfileVersion: 3,
      packages: {
        "": { name: "@oscharko-dev/keiko", version, dependencies: { zod } },
        "packages/keiko-server": {
          name: "@oscharko-dev/keiko-server",
          version,
          dependencies: { "@oscharko-dev/keiko-contracts": version },
        },
        "node_modules/zod": { version: zod, resolved: `https://r/zod-${zod}.tgz` },
      },
    });

  it("accepts a lockfile whose root and workspace versions moved", () => {
    expect(isVersionOnlyManifestChange("package-lock.json", lock("1.7.2"), lock("1.7.3"))).toBe(
      true,
    );
  });

  it("refuses a lockfile that moves a third-party version", () => {
    expect(
      isVersionOnlyManifestChange("package-lock.json", lock("1.7.2"), lock("1.7.3", "4.2.0")),
    ).toBe(false);
    const sneaky = JSON.parse(lock("1.7.3"));
    sneaky.packages["node_modules/zod"].version = "4.2.0";
    expect(
      isVersionOnlyManifestChange("package-lock.json", lock("1.7.2"), JSON.stringify(sneaky)),
    ).toBe(false);
  });
});

describe("isDerivedOnlyEvidenceChange", () => {
  const coverage = "docs/qa/package-coverage-baseline.json";
  const perf = "docs/release/1580-workspace-perf-evidence.json";
  const baseline = (files, floor, uncoveredFiles = 1) =>
    JSON.stringify({ packages: { "keiko-server": { files, uncoveredFiles, floor } } });
  const evidence = (commit, budget, harness = "h1") =>
    JSON.stringify({
      commit,
      measurementHarnessSha256: harness,
      runs: { chromium: { gestures: [{ p75Ms: 20, frameGapBudgetP75Ms: budget }] } },
    });

  it("accepts a new source count and new measurements", () => {
    expect(isDerivedOnlyEvidenceChange(coverage, baseline(1330, 85), baseline(1331, 85))).toBe(
      true,
    );
    expect(isDerivedOnlyEvidenceChange(perf, evidence("a", 34), evidence("b", 34))).toBe(true);
  });

  it.each([
    ["a lowered floor", coverage, baseline(1330, 85), baseline(1330, 80)],
    ["a moved measured value", coverage, baseline(1330, 85), baseline(1330, 85, 9)],
    ["a raised budget", perf, evidence("a", 34), evidence("b", 90)],
    ["a new harness", perf, evidence("a", 34), evidence("b", 34, "h2")],
    ["unparsable JSON", perf, evidence("a", 34), "{"],
    ["a raised nested budget", perf, measured(10, 20, 40), measured(10, 20, 90)],
  ])("refuses %s", (_label, path, base, head) => {
    expect(isDerivedOnlyEvidenceChange(path, base, head)).toBe(false);
  });

  // CodeRabbit on #4945: measured extremes are samples, not limits, so a refresh may move them.
  it("accepts new measured minima and maxima while the budget below them stays put", () => {
    expect(isDerivedOnlyEvidenceChange(perf, measured(10, 20, 40), measured(12, 25, 40))).toBe(
      true,
    );
  });
});

function measured(minimum, maximum, ceiling) {
  return JSON.stringify({
    calibration: { aggregates: { coldStart: { maximum, minimum } } },
    budget: { maximumP95Ms: { coldStart: ceiling } },
  });
}

describe("admitHotfixLane against a real Git history", () => {
  let repo;
  afterEach(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
    repo = undefined;
  });

  function git(...args) {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  }

  function commit(files) {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
    git("add", "-A");
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"];
    // Never with the developer's signing settings.
    git(...identity, "-c", "commit.gpgsign=false", "commit", "-qm", "c");
    return git("rev-parse", "HEAD");
  }

  function history(changes) {
    repo = mkdtempSync(join(tmpdir(), "hotfix-lane-"));
    git("init", "-q");
    const base = commit({
      "package.json": JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.7.2" }),
      "packages/keiko-git/src/a.ts": "export const a = 1;\n",
    });
    return { base, candidate: commit(changes) };
  }

  const env = (base, candidate, headRef = SAME_REPO.headRef) => ({
    KEIKO_CHANGE_BASE_SHA: base,
    KEIKO_CANDIDATE_SHA: candidate,
    KEIKO_HEAD_REF: headRef,
    KEIKO_HEAD_REPOSITORY: "owner/repo",
    GITHUB_REPOSITORY: "owner/repo",
    GITHUB_BASE_REF: "dev",
  });

  it("admits a fix with a version cut", () => {
    const { base, candidate } = history({
      "package.json": JSON.stringify({ name: "@oscharko-dev/keiko", version: "1.7.3" }),
      "packages/keiko-git/src/a.ts": "export const a = 2;\n",
    });
    expect(admitHotfixLane(env(base, candidate), repo)).toEqual({
      requested: true,
      verdict: { admitted: true },
    });
  });

  it("refuses a manifest that gains a dependency and a workflow edit", () => {
    const { base, candidate } = history({
      "package.json": JSON.stringify({
        name: "@oscharko-dev/keiko",
        version: "1.7.3",
        dependencies: { leftpad: "1.0.0" },
      }),
      ".github/workflows/ci.yml": "on: push\n",
    });
    const result = admitHotfixLane(env(base, candidate), repo);
    expect(result.verdict.refused.map(({ path }) => path)).toEqual([
      ".github/workflows/ci.yml",
      "package.json",
    ]);
  });

  it("leaves an ordinary branch to the full matrix and fails a refused hotfix", () => {
    const { base, candidate } = history({ "scripts/x.mjs": "export {};\n" });
    expect(admitHotfixLane(env(base, candidate, "fix/x"), repo)).toEqual({ requested: false });
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(runHotfixLane(env(base, candidate), repo)).toBe(1);
      expect(runHotfixLane(env(base, "x"), repo)).toBe(1);
    } finally {
      error.mockRestore();
      log.mockRestore();
    }
  });
});

describe("ci.yml hotfix wiring", () => {
  const job = CI.jobs["secret-scan"];
  const step = job.steps.find(
    ({ name }) => name === "Enforce hotfix restrictions with the base revision",
  );

  it("judges the pull request from the base checkout, before any candidate checkout of it", () => {
    expect(step.run).toContain("node scripts/check-hotfix-lane.mjs");
    expect(step.if).toBe("github.event_name == 'pull_request'");
    const names = job.steps.map(({ id }) => id);
    expect(job.steps.indexOf(step)).toBeLessThan(names.indexOf("initial-checkout"));
  });

  it("makes the required result depend on the refusal", () => {
    expect(CI.jobs.ci.needs).toContain("secret-scan");
    expect(step["continue-on-error"]).toBeUndefined();
    expect(job["continue-on-error"]).toBeUndefined();
  });
});
