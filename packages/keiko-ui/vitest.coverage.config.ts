import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { UI_TEST_GLOBS } from "../../scripts/lib/ci-test-selection.mjs";

const uiRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(uiRoot, "..", "..");

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": resolve(uiRoot, "src"),
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: [fileURLToPath(new URL("./vitest.setup.ts", import.meta.url))],
    // GEN-TEST-FLAKE-001: align the CI-gated UI coverage run's per-test timeout with the root suite
    // (vitest.config.ts, 15s). jsdom + v8 instrumentation over 235 UI files makes the default 5s a
    // false-RED risk for the required coverage gate. Parity enforced by
    // scripts/__tests__/vitest-config-parity.test.mjs.
    testTimeout: 15_000,
    include: UI_TEST_GLOBS,
    exclude: ["node_modules/**", "packages/keiko-ui/out/**", "packages/keiko-ui/.next/**"],
    coverage: {
      provider: "v8",
      // "lcov" feeds SonarCloud CI-based analysis (ADR-0135, sonar.javascript.lcov.reportPaths);
      // the other reporters are unchanged and keep serving the local coverage-baseline ratchet.
      reporter: ["text", "json", "json-summary", "lcov"],
      // Emit the coverage summary even on test failure so the ratchet gate stays computable.
      reportOnFailure: true,
      reportsDirectory: resolve(repoRoot, "packages", "keiko-ui", "coverage"),
      include: ["packages/keiko-ui/src/**/*.{ts,tsx}"],
      exclude: [
        "**/*.test.*",
        "**/__tests__/**",
        "**/*.d.ts",
        "**/_support.ts",
        "**/test-support.ts",
        "**/test-fixtures.ts",
        "**/testing.ts",
        // Sonar leaves generated files out of its sources, so a report that names one cannot be
        // resolved and fails the scan's log check.
        "**/*.generated.*",
        "packages/keiko-ui/.next/**",
        "packages/keiko-ui/out/**",
      ],
    },
  },
});
