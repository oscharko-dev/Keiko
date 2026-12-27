import { globSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

const OPENCODE_FUNCTIONAL_TEST =
  "packages/keiko-server/src/coding-runtime/productionOpenCodeBackend.functional.test.ts";

async function loadSecurityMutationConfig() {
  return JSON.parse(await readFile("stryker.security.conf.json", "utf8"));
}

describe("security mutation Stryker configuration", () => {
  it("runs the focused security test matrix instead of Vitest related-test discovery", async () => {
    const config = await loadSecurityMutationConfig();

    expect(config.vitest).toMatchObject({
      configFile: "vitest.config.ts",
      related: false,
    });
    expect(config.coverageAnalysis).toBe("perTest");
    expect(config.testFiles).toEqual(
      expect.arrayContaining([
        "packages/keiko-evidence/src/**/*.test.ts",
        "packages/keiko-model-gateway/src/**/*.test.ts",
        "packages/keiko-sandbox/src/backends.test.ts",
        "packages/keiko-sandbox/src/index.test.ts",
        "packages/keiko-sandbox/src/plan.test.ts",
        "packages/keiko-sandbox/src/probe.test.ts",
        "packages/keiko-sandbox/src/select.test.ts",
        "packages/keiko-server/src/coding-runtime/**/!(*.functional).test.ts",
        "packages/keiko-server/src/qualityIntelligence/**/*.test.ts",
        "packages/keiko-workflows/src/**/*.test.ts",
      ]),
    );
    expect(config.testFiles).not.toContain("packages/keiko-sandbox/src/egress.test.ts");
  });

  // A fixed 16 started 16 test runners on a hosted machine with four cores and 16 GB. One of them
  // was measured at 0.9 GB, its test process at 0.7 GB; GitHub lost the machine every night (#4814).
  it.each(["stryker.security.conf.json", "stryker.debug-launch.security.conf.json"])(
    "lets %s start test runners by the cores of the machine and leaves one core free",
    async (path) => {
      const { concurrency } = JSON.parse(await readFile(path, "utf8"));

      expect(concurrency).toMatch(/^\d+%$/u);
      expect(Number.parseInt(concurrency, 10)).toBeLessThanOrEqual(75);
    },
  );

  // The Activity Log writer refuses every claim off the main thread (ADR-0179: a worker shares the
  // pid but not the process-wide owner slot), so a test that opens a writer fails in a worker
  // thread. Stryker's Vitest runner defaults to the `threads` pool, and the scheduled dry run of
  // 2026-12-04 died on exactly that refusal (debugLaunchPlan's npm-closure test, OpenCode's V2
  // transport-failure evidence). Both mutation configs run the tests in forked processes, as the
  // ordinary suite does.
  it.each(["stryker.security.conf.json", "stryker.debug-launch.security.conf.json"])(
    "runs %s in forked processes, where a test may own the Activity Log writer",
    async (path) => {
      const config = JSON.parse(await readFile(path, "utf8"));

      expect(config.vitest.pool).toBe("forks");
    },
  );

  // Stryker's default type-check preprocessor writes `// @ts-nocheck` into every JavaScript and
  // TypeScript file it copies into the sandbox. Vitest only strips types and never checks them, so
  // the header buys nothing, while it changes the bytes of files the tests hash: the dry run of
  // 2026-12-04 failed "pins helpers built from the helper source this repository carries" because
  // native/secure-workspace-read/test-protocol.mjs no longer matched its pinned digest.
  it.each(["stryker.security.conf.json", "stryker.debug-launch.security.conf.json"])(
    "copies %s's sandbox files byte for byte",
    async (path) => {
      const config = JSON.parse(await readFile(path, "utf8"));

      expect(config.disableTypeChecks).toBe(false);
    },
  );

  // Stryker's default dry-run budget is five minutes, and the covered matrix outgrew it: the
  // scheduled lane died at exactly 5:01 with "Initial test run timed out!" on six consecutive days
  // (2026-09-07..09-12), BEFORE a single mutant ran -- so the issue it filed reported a "mutation
  // score regression" that never existed. Measured on 16 cores the dry run needs 3m20s for 9160
  // tests; a hosted four-core runner is several times slower, so the budget must clear that by a
  // wide margin. The job's own `timeout-minutes` still bounds a genuine hang.
  it("gives the initial dry run a budget its own test matrix can meet", async () => {
    const config = await loadSecurityMutationConfig();

    expect(config.dryRunTimeoutMinutes).toBeGreaterThan(5);
    expect(config.dryRunTimeoutMinutes).toBe(20);
  });

  // A `*.built.test.ts` file runs the built package in a child process, so it never sees the source a
  // mutation run instruments; inside the sandbox that source is necessarily newer than dist/, and
  // redaction-yaml.stack.built.test.ts refuses to run against a dist/ older than its source.
  it("keeps the security tests that run the built package out of the mutation dry run", async () => {
    const config = await loadSecurityMutationConfig();
    const pattern = "packages/keiko-security/src/**/!(*.built).test.ts";
    const built = "packages/keiko-security/src/redaction-yaml.stack.built.test.ts";

    expect(config.testFiles).toContain(pattern);
    expect(config.testFiles).not.toContain("packages/keiko-security/src/**/*.test.ts");
    expect(globSync(built)).toEqual([built]);
    expect(globSync(pattern)).not.toContain(built);
    expect(globSync(pattern)).toContain("packages/keiko-security/src/redaction-yaml.stack.test.ts");
  });

  it("keeps the OpenCode functional pipeline out of the mutation dry-run", async () => {
    const config = await loadSecurityMutationConfig();
    const codingRuntimePattern =
      "packages/keiko-server/src/coding-runtime/**/!(*.functional).test.ts";

    expect(globSync(OPENCODE_FUNCTIONAL_TEST)).toEqual([OPENCODE_FUNCTIONAL_TEST]);
    expect(config.ignorePatterns).toBeUndefined();
    expect(config.testFiles).toContain(codingRuntimePattern);
    expect(globSync("packages/keiko-server/src/coding-runtime/**/*.test.ts")).toContain(
      OPENCODE_FUNCTIONAL_TEST,
    );
    expect(globSync(codingRuntimePattern)).not.toContain(OPENCODE_FUNCTIONAL_TEST);
    const codingRuntimeTests = globSync("packages/keiko-server/src/coding-runtime/**/*.test.ts");
    const selectedCodingRuntime = globSync(codingRuntimePattern);
    expect(selectedCodingRuntime.length).toBeGreaterThan(0);
    for (const file of codingRuntimeTests) {
      if (file.endsWith(".functional.test.ts")) {
        expect(selectedCodingRuntime).not.toContain(file);
      } else {
        expect(selectedCodingRuntime).toContain(file);
      }
    }
    expect(config.testFiles.flatMap((pattern) => globSync(pattern))).not.toContain(
      OPENCODE_FUNCTIONAL_TEST,
    );
  });
});
