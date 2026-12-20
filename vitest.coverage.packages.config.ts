import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import DurationSequencer from "./scripts/lib/vitest-duration-sequencer.mjs";
import { vitestMaxWorkers } from "./scripts/lib/vitest-workers.mjs";
import connectorRuntime from "./packages/keiko-connector-runtime/package.json" with { type: "json" };
import connectors from "./packages/keiko-connectors/package.json" with { type: "json" };
import mcp from "./packages/keiko-mcp/package.json" with { type: "json" };

import {
  coverageSelection,
  ROOT_TEST_GLOB,
  workspaceTestGlobs,
} from "./scripts/lib/ci-test-selection.mjs";

const complement = coverageSelection(process.env.KEIKO_CI_COMPLEMENT_PACKAGES ?? "");
const selection = complement ?? coverageSelection();

function sourceAliases(
  directory: string,
  manifest: {
    readonly name: string;
    readonly exports: Readonly<Record<string, { import: string }>>;
  },
): { find: RegExp; replacement: string }[] {
  const packageRoot = new URL(`./packages/${directory}/`, import.meta.url);
  return Object.entries(manifest.exports).map(([entry, target]) => {
    const specifier = entry === "." ? manifest.name : `${manifest.name}${entry.slice(1)}`;
    const path = target.import.replace("./dist/", "./src/").replace(/\.js$/u, ".ts");
    return {
      find: new RegExp(`^${RegExp.escape(specifier)}$`, "u"),
      replacement: fileURLToPath(new URL(path, packageRoot)),
    };
  });
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Measure the relocated implementations when Server tests reach them through their package
    // exports. Distribution and native loader tests still exercise the built JavaScript.
    alias: [
      ...sourceAliases("keiko-connectors", connectors),
      ...sourceAliases("keiko-connector-runtime", connectorRuntime),
      ...sourceAliases("keiko-mcp", mcp),
    ],
  },
  test: {
    environment: "node",
    include: [...(complement === null ? [ROOT_TEST_GLOB] : []), ...workspaceTestGlobs(selection)],
    exclude: ["**/node_modules/**", "tests/fixtures/**", "packages/keiko-ui/**"],
    // #3532: explicit Activity Log test-writer injection, identical to the root suite.
    setupFiles: [
      fileURLToPath(new URL("./tests/support/activity-log-test-writer.ts", import.meta.url)),
      fileURLToPath(new URL("./tests/support/test-state-dirs.ts", import.meta.url)),
    ],
    execArgv: ["--experimental-sqlite", "--disable-warning=ExperimentalWarning"],
    // GEN-TEST-FLAKE-002: coverage instrumentation is substantially more CPU-intensive than the
    // root suite. Keep the same bounded worker count (the shared helper, so it can never drift from
    // vitest.config.ts: 2 under CI, 4 locally, KEIKO_VITEST_MAX_WORKERS to choose) so performance
    // guardrails and subprocess-heavy release tests measure the product instead of scheduler
    // contention on high-core hosts.
    maxWorkers: vitestMaxWorkers(),
    // GEN-TEST-FLAKE-001: keep the CI-gated coverage run's per-test timeout aligned with the root
    // suite (vitest.config.ts) at 15s. v8 instrumentation + forked workers make this the run MOST
    // likely to exceed vitest's 5s default under scheduler load, so a drift here false-REDs the
    // release-blocking coverage gate. scripts/__tests__/vitest-config-parity.test.mjs enforces parity.
    testTimeout: 15_000,
    // Quality-gate plan P5: the CI shards split the files by measured time, not by path hash, so
    // no shard draws all the slow suites (scripts/lib/vitest-duration-sequencer.mjs). Every file
    // still runs on exactly one shard; a stale time only worsens the balance.
    sequence: { sequencer: DurationSequencer },
    coverage: {
      provider: "v8",
      // "lcov" feeds SonarCloud CI-based analysis (ADR-0134, sonar.javascript.lcov.reportPaths);
      // the other reporters are unchanged and keep serving the local coverage-baseline ratchet.
      reporter: ["text", "json", "json-summary", "lcov"],
      // Emit the coverage summary even when some tests fail, so the ratchet gate can still be
      // computed and regenerated (the reality-guard tests depend on a fresh summary existing).
      reportOnFailure: true,
      reportsDirectory: "coverage/packages",
      // Keep reached-source counters in the shard blobs so an identical dev
      // tree can combine the PR results with its complement. Only the chosen
      // workspaces are judged and passed to the changed-file scanner on the PR.
      include: ["src/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}", "site/*.ts"],
      exclude: [
        "packages/keiko-ui/**",
        "**/*.test.*",
        "**/*.bench.*",
        "**/__tests__/**",
        "**/_support.ts",
        "**/test-support.ts",
        // KEIKO-0130: shared per-package test-fixture modules live under `src/test-support/`
        // and are never bundled into the package's public surface. Excluded for the same
        // reason `**/test-support.ts` is.
        "**/test-support/**",
        "**/test-fixtures.ts",
        "**/testing.ts",
        "**/*.config.ts",
        // Ambient declarations contain no executable lines and Sonar excludes them from analysis.
        "**/*.d.ts",
        // Sonar excludes generated assets from source analysis. Keep them out of its LCOV input
        // too, otherwise a newly generated TypeScript asset creates an unresolvable source path.
        "**/*.generated.*",
        "dist/**",
        "node_modules/**",
      ],
      // ADR-0158 D1: this configuration declares NO `coverage.thresholds`. The ten gate-script
      // per-file floors it used to hold live in `docs/qa/package-coverage-baseline.json` as
      // `governance: "absolute"` entries — one per-file floor engine, one storage location. Keeping
      // a second copy here would restore exactly the two-engine split this consolidation removed.
      // Because no vitest configuration judges any more, a shard cannot reach a verdict on its
      // partial view by construction rather than by a derived shard configuration (ADR-0157 D1).
    },
  },
});
