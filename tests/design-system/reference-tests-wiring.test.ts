// The reference tests in design-system/ use node:test, so vitest never collects them. CI reaches
// them only through the two smoke scripts; this guard keeps every file inside that command.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { ENGINE_NAMES, selectEngines, testFiles } from "../../design-system/run-tests.js";

const root = resolve(import.meta.dirname, "../..");
const reference = resolve(root, "design-system");
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};
const LANES = [
  ["test:e2e:smoke", "chromium"],
  ["test:e2e:smoke:webkit", "webkit"],
] as const;

function relativeTestPaths(directory: string, paths: readonly string[]): string[] {
  return paths
    .map((path) => relative(directory, path).replaceAll("\\", "/"))
    .sort((left, right) => left.localeCompare(right, "en"));
}

describe("design reference tests run in CI", () => {
  it("finds reference tests with the same name at different depths", () => {
    const directory = mkdtempSync(join(tmpdir(), "keiko-reference-tests-"));
    try {
      mkdirSync(join(directory, "nested"));
      writeFileSync(join(directory, "probe.test.js"), "");
      writeFileSync(join(directory, "nested", "probe.test.js"), "");
      writeFileSync(join(directory, "nested", "helper.js"), "");

      expect(relativeTestPaths(directory, testFiles(directory))).toEqual([
        "nested/probe.test.js",
        "probe.test.js",
      ]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs every reference test file, wherever it lies under design-system", () => {
    const present = readdirSync(reference, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name))
      .map((entry) => resolve(entry.parentPath, entry.name));
    expect(present.length).toBeGreaterThan(0);
    expect(relativeTestPaths(reference, testFiles())).toEqual(
      relativeTestPaths(reference, present),
    );
  });

  // Arguments appended by CI (`-- --shard=1/2`) must keep reaching Playwright, the last command.
  it.each(LANES)("%s runs them with %s before Playwright", (script, engine) => {
    const commands = manifest.scripts[script]?.split(" && ") ?? [];
    expect(commands).toContain(`node design-system/run-tests.js ${engine}`);
    expect(commands.at(-1)).toMatch(/^playwright test /u);
  });

  it("selects every engine across the two lanes, and both without a selection", () => {
    expect(LANES.map(([, engine]) => engine)).toEqual(ENGINE_NAMES);
    expect(selectEngines(undefined)).toEqual(ENGINE_NAMES);
    expect(selectEngines("webkit")).toEqual(["webkit"]);
    expect(() => selectEngines("firefox")).toThrow("Unknown browser engine");
  });

  // A file that imports a browser type directly and launches it must choose its test through
  // test-engines.js, or the lane without that browser would fail.
  it.each(testFiles().map((path) => [relative(reference, path), path]))(
    "%s selects its tests by engine",
    (_name, path) => {
      const helper = relative(dirname(path), resolve(reference, "test-engines.js")).replaceAll(
        "\\",
        "/",
      );
      const specifier = helper.startsWith(".") ? helper : "./" + helper;
      expect(readFileSync(path, "utf8")).toContain(`from "${specifier}"`);
    },
  );
});

// The site proofs (contrast, reflow, keyboard, publication) are node:test files that launch
// Chromium, so vitest never collects them either. The Chromium smoke lane is their command.
describe("public site tests run in CI", () => {
  const scripts = manifest.scripts;

  it("hands every site test file to node:test", () => {
    const present = readdirSync(resolve(root, "site"), { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(entry.name))
      .map((entry) => relative(root, resolve(entry.parentPath, entry.name)).replaceAll("\\", "/"));
    expect(present.length).toBeGreaterThan(0);
    expect(scripts["test:site"]).toBe('node --test --test-concurrency=1 "site/**/*.test.ts"');
    expect(present.every((path) => path.endsWith(".test.ts"))).toBe(true);
  });

  it("runs them in the Chromium smoke lane before Playwright", () => {
    const commands = scripts["test:e2e:smoke"]?.split(" && ") ?? [];
    expect(commands).toContain("npm run test:site");
    expect(commands.at(-1)).toMatch(/^playwright test /u);
  });
});
