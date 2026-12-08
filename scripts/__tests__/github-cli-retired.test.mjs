import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// #4614 retired the GitHub CLI from the product: pull requests, merges, CI reads and pushes to
// GitHub go through the configured GitHub connection, and no product path starts a `gh` process
// (ADR-0086, ADR-0087). The historical `gh` argv builders live on only as test fixtures, in
// `tests/support/github-cli-regression/` and the `*cli-regression/` folders next to the code they
// once served. This pins both halves: no product source starts `gh`, and none imports a fixture.

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

const GH_PROCESS = [
  /\b(?:command|executable|program)\s*:\s*["'`]gh(?:\.exe)?["'`]/u,
  /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork|resolveExecutable|resolver)\s*\(\s*["'`]gh(?:\.exe)?["'`]/u,
];
const FIXTURE_IMPORT =
  /\bfrom\s+["'][^"']*cli-regression[^"']*["']|\bimport\(\s*["'][^"']*cli-regression/u;

function sourceFiles(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:ts|tsx|mts|cts)$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
}

function isProductSource(file) {
  const path = relative(repoRoot, file).split("\\").join("/");
  return (
    !/\.d\.ts$/u.test(path) &&
    !/\.(?:test|spec)\.[cm]?tsx?$/u.test(path) &&
    !/[.-]test-support\.[cm]?tsx?$/u.test(path) &&
    !/(?:^|\/)(?:__tests__|__fixtures__|test-support|[^/]*cli-regression)\//u.test(path)
  );
}

function productSources() {
  const packages = readdirSync(join(repoRoot, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(repoRoot, "packages", entry.name, "src"));
  return [join(repoRoot, "src"), ...packages]
    .flatMap((root) => {
      try {
        return sourceFiles(root);
      } catch (error) {
        if (error?.code === "ENOENT") return [];
        throw error;
      }
    })
    .filter(isProductSource);
}

function startsGh(text) {
  return GH_PROCESS.some((pattern) => pattern.test(text));
}

function offenders(files, matches) {
  return files
    .filter((file) => matches(readFileSync(file, "utf8")))
    .map((file) => relative(repoRoot, file));
}

describe("GitHub CLI retirement (#4614)", () => {
  const files = productSources();

  it("scans the product sources of every package", () => {
    expect(files.length).toBeGreaterThan(1000);
    expect(files.some((file) => file.endsWith("githubPullProvider.ts"))).toBe(true);
    expect(files.some((file) => file.includes("cli-regression"))).toBe(false);
  });

  it("starts no gh process from product source", () => {
    expect(offenders(files, startsGh)).toEqual([]);
  });

  it("imports no retired gh fixture from product source", () => {
    expect(offenders(files, (text) => FIXTURE_IMPORT.test(text))).toEqual([]);
  });

  it("recognises every way the retired fixtures started gh", () => {
    const fixtures = [
      "tests/support/github-cli-regression/pr/_support.ts",
      "tests/support/github-cli-regression/test-support/merge-transport.test-support.ts",
      "packages/keiko-tools/src/git-push-cli-regression/_support.ts",
    ];
    for (const fixture of fixtures) {
      expect(startsGh(readFileSync(join(repoRoot, fixture), "utf8")), fixture).toBe(true);
    }
    expect(startsGh('if (request.executable === "gh") return true;')).toBe(false);
    expect(startsGh('const GIT_FAMILY = new Set(["git", "gh"]);')).toBe(false);
    expect(FIXTURE_IMPORT.test('import { x } from "./git-push-cli-regression/_support.js";')).toBe(
      true,
    );
    expect(FIXTURE_IMPORT.test('import { x } from "./git-publish-node.js";')).toBe(false);
  });
});
