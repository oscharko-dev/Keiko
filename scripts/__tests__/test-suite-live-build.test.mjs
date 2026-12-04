import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Every suite entry point (`npm test`, each coverage script) builds before Vitest starts, so no test
// may rebuild the live checkout while the suite runs. `tsc -b --force` rewrites every
// `packages/*/dist` file in place; a worker that loads one of them in that instant receives an empty
// module, and Vitest keeps that module for every later test file of the run. On dev CI of
// 2026-12-04 that left `validateGatewaySetupAuditRecord` undefined, and every later gateway setup
// answered 502 although the same tree was green on its pull request.

const repoRoot = join(import.meta.dirname, "..", "..");

const LIVE_BUILD_CALL =
  /\[\s*["']run["']\s*,\s*["'](?:build|build:packages|build:ui)["']\s*,?\s*\]\s*,\s*(?:process\.cwd\(\)|repoRoot|REPO_ROOT)/u;
const LIVE_COMPILER_CALL =
  /build-packages\.mjs["'][^)]*\)[^;]*(?:process\.cwd\(\)|repoRoot|REPO_ROOT)/u;

function trackedTestFiles() {
  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--", "scripts/__tests__", "tests", "packages/*/src"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  return output
    .split("\0")
    .filter((path) => /\.(?:test|spec)\.(?:[cm]?js|[cm]?ts|tsx)$/u.test(path))
    .filter((path) => path !== "scripts/__tests__/test-suite-live-build.test.mjs");
}

function liveBuildCalls(source) {
  const flattened = source.replaceAll(/\s+/gu, " ");
  return [LIVE_BUILD_CALL, LIVE_COMPILER_CALL].filter((pattern) => pattern.test(flattened)).length;
}

describe("test suite never rebuilds the live checkout", () => {
  it("recognises a build of the live checkout and ignores one in a fixture root", () => {
    expect(liveBuildCalls('runFixtureCommand("npm", ["run", "build"], process.cwd());')).toBe(1);
    expect(liveBuildCalls('spawnSync("npm", [\n  "run",\n  "build:packages",\n], repoRoot)')).toBe(
      1,
    );
    expect(liveBuildCalls('runFixtureCommand("npm", ["run", "build"], fixtureRoot);')).toBe(0);
    expect(liveBuildCalls('runFixtureCommand("npm", ["run", "prepare:bin"], process.cwd());')).toBe(
      0,
    );
  });

  it("finds no test file that rebuilds the live checkout", () => {
    const files = trackedTestFiles();
    expect(files.length).toBeGreaterThan(100);
    const offenders = files.filter(
      (path) => liveBuildCalls(readFileSync(join(repoRoot, path), "utf8")) > 0,
    );
    expect(offenders).toEqual([]);
  });
});
