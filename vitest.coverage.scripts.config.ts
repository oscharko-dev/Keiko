import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { SCRIPT_TEST_GLOB } from "./scripts/lib/ci-test-selection.mjs";
import DurationSequencer from "./scripts/lib/vitest-duration-sequencer.mjs";
import { vitestMaxWorkers } from "./scripts/lib/vitest-workers.mjs";

export default defineConfig({
  test: {
    environment: "node",
    include: [SCRIPT_TEST_GLOB],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // #3532: explicit Activity Log test-writer injection, identical to the root suite.
    setupFiles: [
      fileURLToPath(new URL("./scripts/__tests__/support/process-coverage.mjs", import.meta.url)),
      fileURLToPath(new URL("./tests/support/activity-log-test-writer.ts", import.meta.url)),
    ],
    execArgv: ["--experimental-sqlite", "--disable-warning=ExperimentalWarning"],
    // The shared bound (2 under CI, 4 locally, KEIKO_VITEST_MAX_WORKERS to choose); GEN-TEST-FLAKE-002.
    maxWorkers: vitestMaxWorkers(),
    testTimeout: 15_000,
    // Quality-gate plan P5: the CI shards split the files by measured time, not by path hash, so
    // no shard draws all the slow suites (scripts/lib/vitest-duration-sequencer.mjs). Every file
    // still runs on exactly one shard; a stale time only worsens the balance.
    sequence: { sequencer: DurationSequencer },
    coverage: {
      // Vitest replays the already converted coverage maps in the merge process.
      // No worker runs in this invocation, so use the standard blob reader.
      ...(process.argv.some((argument) => argument.split("=")[0] === "--mergeReports")
        ? { provider: "v8" as const }
        : {
            provider: "custom" as const,
            customProviderModule: "./scripts/lib/subprocess-coverage.mjs",
          }),
      reporter: ["text", "json", "json-summary", "lcov"],
      reportOnFailure: true,
      reportsDirectory: "coverage/scripts",
      include: [
        "scripts/**/*.{js,mjs}",
        "packages/keiko-ui/design-tokens.mjs",
        "packages/keiko-ui/read-stylesheet.mjs",
      ],
      exclude: ["scripts/__tests__/**"],
    },
  },
});
