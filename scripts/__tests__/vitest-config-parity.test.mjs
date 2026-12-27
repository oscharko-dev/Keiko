import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import DurationSequencer from "../lib/vitest-duration-sequencer.mjs";
import { vitestMaxWorkers } from "../lib/vitest-workers.mjs";

// GEN-TEST-FLAKE-001: the release-blocking coverage run (vitest.coverage.packages.config.ts) and the
// required UI suites were left at vitest's 5s default testTimeout while the root suite was hardened
// to 15s. Instrumentation + forked workers make the coverage run the MOST likely to blow past 5s
// under scheduler load, so a drift here false-REDs a required gate. This test pins parity: every
// heavy/CI-gated vitest config must share the root suite's 15s per-test timeout. If a future config
// diverges, this fails and names the offender.

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

const EXPECTED_TIMEOUT_MS = 15_000;

const JUDGING_COVERAGE_CONFIG = "vitest.coverage.packages.config.ts";

const CONFIGS = [
  { name: "root suite", path: "vitest.config.ts" },
  { name: "package coverage gate", path: JUDGING_COVERAGE_CONFIG },
  { name: "script coverage gate", path: "vitest.coverage.scripts.config.ts" },
  { name: "keiko-ui coverage gate", path: "packages/keiko-ui/vitest.coverage.config.ts" },
  { name: "keiko-ui suite", path: "packages/keiko-ui/vitest.config.ts" },
  { name: "keiko-local-knowledge suite", path: "packages/keiko-local-knowledge/vitest.config.ts" },
  { name: "keiko-editor suite", path: "packages/keiko-editor/vitest.config.ts" },
];

function readPackageScripts() {
  return JSON.parse(readFileSync(resolve(repoRoot, "package.json"), "utf8")).scripts;
}

async function loadConfig(relativePath) {
  const mod = await import(resolve(repoRoot, relativePath));
  return typeof mod.default === "function" ? await mod.default({}) : mod.default;
}

async function loadTestTimeout(relativePath) {
  return (await loadConfig(relativePath))?.test?.testTimeout;
}

async function loadMaxWorkers(relativePath) {
  return (await loadConfig(relativePath))?.test?.maxWorkers;
}

describe("vitest config timeout parity (GEN-TEST-FLAKE-001)", () => {
  for (const { name, path } of CONFIGS) {
    it(`${name} (${path}) declares the hardened 15s testTimeout`, async () => {
      const timeout = await loadTestTimeout(path);
      expect(timeout, `${path} must set test.testTimeout=${String(EXPECTED_TIMEOUT_MS)}`).toBe(
        EXPECTED_TIMEOUT_MS,
      );
    });
  }

  it("keeps every CI-gated config on the SAME timeout (no per-config drift)", async () => {
    const timeouts = await Promise.all(CONFIGS.map(({ path }) => loadTestTimeout(path)));
    expect(new Set(timeouts)).toEqual(new Set([EXPECTED_TIMEOUT_MS]));
  });

  it("keeps package coverage worker concurrency aligned with the root suite", async () => {
    const [rootWorkers, coverageWorkers] = await Promise.all([
      loadMaxWorkers("vitest.config.ts"),
      loadMaxWorkers(JUDGING_COVERAGE_CONFIG),
    ]);
    expect(coverageWorkers).toBe(rootWorkers);
    // Both come from the shared helper; the CI value itself stays pinned (to 2) in
    // vitest-workers.test.mjs, so this test is not tied to the CI number: the gates container sets CI
    // and also a worker override, and both are legitimate.
    expect(coverageWorkers).toBe(vitestMaxWorkers(process.env));
  });

  // Quality-gate plan P5: the CI coverage shards split their files by measured time. A config that
  // drops the sequencer falls back to path-hash shards, whose slowest shard was the verdict.
  it.each([JUDGING_COVERAGE_CONFIG, "vitest.coverage.scripts.config.ts"])(
    "%s shards its CI runs by measured file time",
    async (path) => {
      expect((await loadConfig(path))?.test?.sequence?.sequencer).toBe(DurationSequencer);
    },
  );

  // GEN-TEST-FLAKE-002 is a per-process guarantee, and a shard is a process. Sharding across
  // runners must not become a way to raise worker concurrency past the deliberate cap. Issue #2705
  // retired the separate shard configuration, so a shard inherits the pinned cap above by using the
  // one package coverage configuration — which is what this now asserts.
  it("keeps every package coverage shard at the same bounded worker count", () => {
    const scripts = readPackageScripts();
    expect(scripts["test:coverage:packages"]).toMatch(/^npm run build && /u);
    expect(scripts["test:coverage:packages:shard"]).toMatch(/^npm run build && /u);
    expect(scripts["test:coverage:packages:shard"]).toContain(
      `--config ${JUDGING_COVERAGE_CONFIG}`,
    );
    expect(scripts["test:coverage:packages:merge"]).toContain(
      `--config ${JUDGING_COVERAGE_CONFIG}`,
    );
  });

  it.each([JUDGING_COVERAGE_CONFIG, "packages/keiko-ui/vitest.coverage.config.ts"])(
    "keeps generated assets out of the LCOV report Sonar cannot resolve (%s)",
    async (path) => {
      const coverage = await loadConfig(path);
      expect(coverage.test.coverage.exclude).toContain("**/*.generated.*");
    },
  );
});

// KEIKO-0251: the root suite's `include` list collected zero *.test.tsx files while the package
// coverage config collected eight, so `npm test` and `conversation:release-check` — the loop
// AGENTS.md §3 documents as the local minimum — went green without ever running the editor's two
// a11y suites or its GEN-PERF-EDITOR-005 per-keystroke allocation pin. The two lists diverged
// silently because nothing compared them. This is that comparison. It asserts the collected SET of
// files, not the pattern text, so a differently-spelled but equivalent glob still passes and a
// dropped entry still fails.
function collectTestFiles(config) {
  return new Set(
    config.test.include
      .flatMap((pattern) => globSync(pattern, { cwd: repoRoot }))
      .map((path) => path.replaceAll("\\", "/"))
      .filter((path) => !path.includes("node_modules/") && !path.startsWith("packages/keiko-ui/")),
  );
}

describe("root suite collects the same component tests as the coverage gate (KEIKO-0251)", () => {
  it("collects the identical set of *.test.tsx files", async () => {
    const [rootConfig, coverageConfig] = await Promise.all([
      loadConfig("vitest.config.ts"),
      loadConfig(JUDGING_COVERAGE_CONFIG),
    ]);
    const tsxOnly = (files) => [...files].filter((path) => path.endsWith(".test.tsx")).sort();
    const rootTsx = tsxOnly(collectTestFiles(rootConfig));
    const coverageTsx = tsxOnly(collectTestFiles(coverageConfig));

    // Guard the guard: if the editor package ever stops shipping .test.tsx files, an empty-vs-empty
    // comparison would pass while proving nothing. Assert the corpus is non-empty first.
    expect(
      coverageTsx.length,
      "the coverage gate must still collect editor component tests",
    ).toBeGreaterThan(0);
    expect(
      rootTsx,
      "vitest.config.ts must collect every *.test.tsx the package coverage gate does, " +
        "or `npm test` goes green on untested editor components",
    ).toEqual(coverageTsx);
  });

  it("wires the React plugin the .test.tsx files need to parse", async () => {
    const rootConfig = await loadConfig("vitest.config.ts");
    expect(
      rootConfig.plugins?.flat(Infinity).length ?? 0,
      "vitest.config.ts must declare @vitejs/plugin-react; without it the collected " +
        ".test.tsx files fail to transform",
    ).toBeGreaterThan(0);
  });
});

// Issue #2704 introduced `vitest.coverage.packages.shard.config.ts` because vitest evaluates
// `coverage.thresholds` at the end of EVERY run: a shard measuring a third of the test files would
// judge its partial view against floors describing the whole suite. Issue #2705 moved those ten
// per-file floors into the single floor store (`docs/qa/package-coverage-baseline.json`), so no
// vitest configuration judges anything any more and the derived shard configuration was retired.
//
// ADR-0157 D1's property is therefore no longer maintained by a second configuration file — it is
// structural, and this is the pin that keeps it structural. A `coverage.thresholds` block
// reappearing in any configuration re-creates both the sharding hazard and the two-engine split.
describe("no vitest configuration reaches a coverage verdict (ADR-0157 D1, ADR-0158 D1)", () => {
  // KEIKO-0883: the previous test iterated a hand-maintained CONFIGS list and therefore missed
  // every packages/*/vitest.config.ts that was not on it. Discover the actual configuration set
  // from the filesystem so a fresh package config is covered the moment it is added.
  const discovered = new Set([
    ...CONFIGS.map(({ path }) => path),
    "vitest.config.ts",
    JUDGING_COVERAGE_CONFIG,
    ...globSync("vitest.coverage.*.config.ts", { cwd: repoRoot }),
    ...globSync("packages/*/vitest.config.ts", { cwd: repoRoot }),
    ...globSync("packages/*/vitest.coverage.config.ts", { cwd: repoRoot }),
  ]);
  for (const path of [...discovered].sort()) {
    it(`${path} declares no coverage thresholds`, async () => {
      const config = await loadConfig(path);
      expect(
        config?.test?.coverage?.thresholds,
        `${path} must not judge: per-file floors live in docs/qa/package-coverage-baseline.json`,
      ).toBeUndefined();
    });
  }
});

describe("disjoint CI test and coverage lanes", () => {
  it("collects script tests and measures script code in only the script coverage lane", async () => {
    const [pkg, scr] = await Promise.all([
      loadConfig("vitest.coverage.packages.config.ts"),
      loadConfig("vitest.coverage.scripts.config.ts"),
    ]);
    expect(pkg.test.include.every((glob) => !glob.startsWith("scripts/"))).toBe(true);
    expect(pkg.test.coverage.include.every((glob) => !glob.startsWith("scripts/"))).toBe(true);
    expect(scr.test.include).toEqual(["scripts/__tests__/**/*.test.mjs"]);
    expect(scr.test.coverage.include).toContain("scripts/**/*.{js,mjs}");
    expect(scr.test.coverage.exclude).toContain("scripts/arch-check-negative.mjs");
  });

  // KEIKO-0540 ownership property, kept after the lane split: no script source may fall out of
  // both lanes. Every script file the scripts run excludes must be a NON_LCOV_SCRIPTS entry
  // (measured by static analysis instead), since the packages run no longer measures scripts.
  it("every script source excluded from the scripts lane is owned by NON_LCOV_SCRIPTS", async () => {
    const scr = await loadConfig("vitest.coverage.scripts.config.ts");
    const { NON_LCOV_SCRIPTS } = await import(
      resolve(repoRoot, "scripts/sonar-analysis-scope.mjs")
    );
    // Only these two globs may exclude script paths; every other entry is an exact file that
    // NON_LCOV_SCRIPTS owns. A new glob of any shape fails here instead of hiding scripts.
    const allowedGlobs = new Set(["scripts/__tests__/**", "scripts/**/*.config.{js,mjs}"]);
    const fileEntries = scr.test.coverage.exclude.filter((entry) => !allowedGlobs.has(entry));
    expect(fileEntries.length).toBeGreaterThan(0);
    for (const entry of fileEntries) {
      expect(NON_LCOV_SCRIPTS.has(entry), `${entry} must be owned by NON_LCOV_SCRIPTS`).toBe(true);
    }
  });
});
