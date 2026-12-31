import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  affectedIn,
  affectedPackages,
  namedFiles,
  readerPackages,
  suiteRuns,
} from "../lib/affected-tests.mjs";

const ROOT = resolve(import.meta.dirname, "..", "..");

/** The scripts the test configurations of this repository import. */
function configImports() {
  const packages = readdirSync(join(ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join("packages", entry.name));
  const sources = [".", ...packages].flatMap((folder) =>
    readdirSync(join(ROOT, folder))
      .filter((name) => /^vitest.*\.config\.ts$/u.test(name))
      .map((name) => readFileSync(join(ROOT, folder, name), "utf8")),
  );
  const imported = sources.flatMap((source) => [
    ...source.matchAll(/from "[./]+\/scripts\/lib\/([\w-]+\.mjs)"/gu),
  ]);
  return [...new Set(imported.map((found) => found[1]))].sort();
}

// Each name maps to the packages that depend on it.
const GRAPH = new Map([
  ["keiko-contracts", new Set(["keiko-security", "keiko-ui"])],
  ["keiko-security", new Set(["keiko-server"])],
  ["keiko-server", new Set()],
  ["keiko-ui", new Set()],
  ["keiko-mcp", new Set()],
]);
const all = [...GRAPH.keys()].sort();

describe("the packages a change reaches", () => {
  it.each([
    [
      "a package and all that depend on it, however far",
      ["packages/keiko-contracts/src/a.ts"],
      ["keiko-contracts", "keiko-security", "keiko-server", "keiko-ui"],
    ],
    ["a package nothing depends on", ["packages/keiko-ui/__tests__/a.test.ts"], ["keiko-ui"]],
    ["its manifest", ["packages/keiko-mcp/package.json"], ["keiko-mcp"]],
    [
      "several",
      ["packages/keiko-mcp/src/a.ts", "packages/keiko-ui/src/b.tsx"],
      ["keiko-mcp", "keiko-ui"],
    ],
    ["documentation", ["docs/qa/local-ci.md"], []],
    ["a file beside the packages", ["packages/README.md"], []],
    ["a script or a root test", ["scripts/a.mjs", "tests/a.test.ts"], []],
    ["a folder that is no package", ["packages/gone/src/a.ts"], []],
    ["nothing", [], []],
    ["the lockfile", ["package-lock.json"], all],
    ["the root manifest", ["package.json"], all],
    ["a shared compiler setting", ["tsconfig.base.json"], all],
    ["a test configuration", ["vitest.coverage.packages.config.ts"], all],
    ["a helper every test loads", ["tests/support/test-state-dirs.ts"], all],
    ["a test fixture", ["tests/fixtures/a/b.json"], all],
  ])("reaches, for %s", (_name, paths, expected) => {
    expect(affectedPackages(GRAPH, paths)).toEqual(expected);
  });

  it("ends on a graph with a cycle", () => {
    const cycle = new Map([
      ["keiko-a", new Set(["keiko-b"])],
      ["keiko-b", new Set(["keiko-a"])],
    ]);
    expect(affectedPackages(cycle, ["packages/keiko-b/src/a.ts"])).toEqual(["keiko-a", "keiko-b"]);
  });

  const file = (path, source) => ({ path, source: () => source });
  const test = (name, source) => file(`packages/${name}/src/a.test.ts`, source);
  const files = [
    test("keiko-ui", 'read("../../keiko-server/src/run.ts")'),
    test("keiko-mcp", 'join(root, "packages", "keiko-server")'),
    test("keiko-security", 'import "@oscharko-dev/keiko-server-extra"; // keiko-server does it'),
    test("keiko-contracts", 'readFileSync("docs/observability/op-catalog.generated.json")'),
    file("packages/keiko-cli/src/test-support/app.ts", 'import "../../../scripts/pack.mjs"'),
    file("packages/keiko-git/src/about.ts", 'const home = "keiko-server/";'),
    file("packages/keiko-sandbox/src/_support.ts", 'read("../../keiko-server/src/x.ts")'),
    file("packages/keiko-tools/src/a.test-support.ts", 'read("../../keiko-server/src/x.ts")'),
    file("packages/keiko-model/src/latest-support.ts", 'const home = "keiko-server/";'),
    file("packages/keiko-editor/src/testing/app.ts", 'read("../../../keiko-server/src/x.ts")'),
  ];

  it.each([
    [
      "a package",
      ["keiko-server"],
      [],
      ["keiko-editor", "keiko-mcp", "keiko-sandbox", "keiko-tools", "keiko-ui"],
    ],
    ["a document", [], ["op-catalog.generated.json"], ["keiko-contracts"]],
    ["a script a helper loads", [], ["pack.mjs"], ["keiko-cli"]],
    ["a file nothing names", [], ["other.mjs"], []],
  ])("finds what reads %s without depending on it", (_name, changed, named, expected) => {
    expect([...readerPackages(files, { changed, named })].sort()).toEqual(expected);
  });

  it("names a changed file outside the packages and every script that imports it", () => {
    // As `git ls-files` lists them: the importer of an importer before what it imports.
    const scripts = [
      file("scripts/check.mjs", 'const a = await import("./lib/a.mjs");'),
      file("scripts/lib/a.mjs", 'import { b } from "./b.mjs";'),
      file("scripts/other.mjs", 'import { c } from "./lib/c.mjs";'),
    ];
    const paths = ["scripts/lib/b.mjs", "native/x.c", "packages/keiko-mcp/src/index.ts"];
    expect([...namedFiles(paths, scripts)].sort()).toEqual(["a.mjs", "b.mjs", "check.mjs", "x.c"]);
  });

  it("finds the scripts the test configurations load", () => {
    expect(configImports()).toEqual([
      "ci-test-selection.mjs",
      "vitest-duration-sequencer.mjs",
      "vitest-workers.mjs",
    ]);
  });

  it.each(configImports())("reaches every package for a change to %s", async (name) => {
    const checkout = mkdtempSync(join(tmpdir(), "keiko-affected-"));
    try {
      writeFileSync(join(checkout, "package.json"), '{"workspaces":["packages/*"]}');
      for (const each of ["keiko-a", "keiko-b"]) {
        mkdirSync(join(checkout, "packages", each), { recursive: true });
        const manifest = JSON.stringify({ name: `@oscharko-dev/${each}` });
        writeFileSync(join(checkout, "packages", each, "package.json"), manifest);
      }
      const tracked = { code: [], scripts: [] };
      const found = await affectedIn(checkout, [`scripts/lib/${name}`], tracked);
      expect(found).toEqual({ packages: ["keiko-a", "keiko-b"], total: 2 });
    } finally {
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  it("runs the tests through the configurations of the coverage jobs", () => {
    expect(suiteRuns([])).toEqual([]);
    const [root, ui] = suiteRuns(["keiko-contracts", "keiko-ui"]);
    expect(root.command).toBe(
      "node node_modules/vitest/vitest.mjs run --config vitest.coverage.packages.config.ts " +
        "packages/keiko-contracts/src/ tests/ --coverage --coverage.reporter=lcovonly",
    );
    expect(ui.command).toBe(
      "node node_modules/vitest/vitest.mjs run --config packages/keiko-ui/vitest.coverage.config.ts --coverage --coverage.reporter=lcovonly",
    );
    expect(suiteRuns(["keiko-ui"])).toHaveLength(1);
  });
});
