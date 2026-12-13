import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const D12_MEASUREMENT_TOOLCHAIN_DOMAIN = "keiko-d12-measurement-toolchain-v1\0";

// ADR-0139 D10: the digest binds files that SHAPE produced measurements — producers, the checker
// whose evaluators the producer self-check imports, the measuring specs, their configs, fixtures,
// and support. Pure consumers of the harness (the unit tests under scripts/__tests__/ and static
// spec-structure tests) cannot alter a measured number, so they are deliberately NOT part of the
// digest: editing a test must never force a full Linux re-measurement.
export const D12_MEASUREMENT_TOOLCHAIN_PATHS = Object.freeze([
  "scripts/build-d12-bundle-input.mjs",
  "scripts/build-d12-perf-comparison.mjs",
  "scripts/check-perf-evidence.mjs",
  "scripts/check-runtime-toolchain.mjs",
  "scripts/d12-measurement-toolchain.mjs",
  "scripts/d12-runtime-environment.mjs",
  "scripts/editor-bundle-size.budget.json",
  "scripts/editor-bundle-size.mjs",
  "scripts/editor-release-evidence.mjs",
  "scripts/lib/compare-strings.mjs",
  "scripts/lib/d12-baseline.mjs",
  "scripts/lib/git-changed-paths.mjs",
  "scripts/lib/host-executable.mjs",
  "scripts/lib/json.mjs",
  "scripts/lib/workspace-storage-fixture.mjs",
  "scripts/lib/workspace-storage-fixture.d.mts",
  "scripts/run-d12-perf-comparison.mjs",
  "tests/e2e/config/playwright.editor-performance.config.ts",
  "tests/e2e/config/playwright.issue-2348-editor-debugging.config.ts",
  "tests/e2e/editor-debugging-2348.spec.ts",
  "tests/e2e/editor-performance.spec.ts",
  "tests/e2e/fixtures/editor-debugging-2348/dap-socket-adapter.fixture",
  "tests/e2e/fixtures/editor-debugging-2348/package.json",
  "tests/e2e/fixtures/editor-debugging-2348/program.ts",
  "tests/e2e/fixtures/editor-debugging-2348/throws.ts",
  "tests/e2e/fixtures/keiko.e2e.config.json",
  "tests/e2e/support/dapOperatorProvisioning.ts",
  // The support members below are imported BY the measuring specs and so shape measured actions,
  // but were missing from this list (PR #3355 review, P1): changing any of them could move the
  // numbers without moving measurementHarnessSha256, which is the one thing this digest prevents.
  // `scripts/__tests__/d12-toolchain-closure.test.mjs` now derives the requirement instead of
  // trusting this list to be maintained by hand.
  "tests/e2e/support/dev-server-env.ts",
  "tests/e2e/support/debugSessionStartCapture.ts",
  "tests/e2e/support/editor-chord.ts",
  "tests/e2e/support/editorWorkspace.ts",
  // #4673: the measured runs pair their browser before the first human route.
  "tests/e2e/support/file-history-2531.ts",
  "tests/e2e/support/paired-browser-config.ts",
  "tests/e2e/support/paired-browser-state.ts",
  "tests/e2e/support/window-chrome.ts",
  "tests/e2e/support/workspace-storage.ts",
  "packages/keiko-ui/src/app/components/desktop/hooks/workspace-storage.ts",
]);

function updateDigest(hash, path, contents) {
  const pathBytes = Buffer.from(path, "utf8");
  const contentBytes = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
  hash.update(`${pathBytes.length}:`, "utf8");
  hash.update(pathBytes);
  hash.update(`${contentBytes.length}:`, "utf8");
  hash.update(contentBytes);
}

function sortPaths(paths) {
  return [...new Set(paths)].sort((left, right) =>
    Buffer.compare(Buffer.from(left, "utf8"), Buffer.from(right, "utf8")),
  );
}

export function computeD12MeasurementToolchainDigest(
  readPath,
  paths = D12_MEASUREMENT_TOOLCHAIN_PATHS,
) {
  const hash = createHash("sha256");
  hash.update(D12_MEASUREMENT_TOOLCHAIN_DOMAIN, "utf8");
  for (const path of sortPaths(paths)) updateDigest(hash, path, readPath(path));
  return hash.digest("hex");
}

export function selectD12MeasurementToolchainPaths(paths) {
  const toolchainPaths = new Set(D12_MEASUREMENT_TOOLCHAIN_PATHS);
  return sortPaths(paths.filter((path) => toolchainPaths.has(path)));
}
