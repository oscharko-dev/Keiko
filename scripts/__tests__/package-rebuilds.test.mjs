import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { rebuildsPackages } from "../lib/package-rebuilds.mjs";

const manifest = (scripts) => JSON.stringify({ scripts });
const BUILD = { deep: "npm run build:packages" };

describe("a command that builds the packages again", () => {
  let root;

  function checkout(files) {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "package-rebuilds-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["directly", "npm run build:packages", {}],
    [
      "in an npm script",
      "npm run -s a",
      { "package.json": manifest({ ...BUILD, a: "npm run deep" }) },
    ],
    ["in a script npm adds before", "npm run a", { "package.json": manifest({ prea: "tsc -b" }) }],
    ["in a script npm adds after", "npm run a", { "package.json": manifest({ posta: "tsc -b" }) }],
    [
      "in a workspace named first",
      "npm --workspace @oscharko-dev/x run a",
      { "packages/x/package.json": manifest({ a: "tsc -b tsconfig.json" }) },
    ],
    [
      "in a workspace named last",
      "npm run a --workspace=packages/x",
      { "packages/x/package.json": manifest({ a: "next build" }) },
    ],
    [
      "in the root, started from a workspace",
      "npm --workspace @oscharko-dev/x run a",
      {
        "package.json": manifest(BUILD),
        "packages/x/package.json": manifest({ a: "npm --prefix ../.. run deep" }),
      },
    ],
    [
      "in an imported script",
      "node scripts/a.mjs --all",
      {
        "scripts/a.mjs": 'import { b } from "./lib/b.mjs";\n',
        "scripts/lib/b.mjs": 'import "../c.mjs";\n',
        "scripts/c.mjs": 'spawn(tsc, ["-b"]);\n',
      },
    ],
    [
      "in an npm script a source file starts",
      "node scripts/a.mjs",
      { "package.json": manifest(BUILD), "scripts/a.mjs": 'spawn("npm", ["run", "deep"]);\n' },
    ],
  ])("is found %s", (_where, command, files) => {
    checkout(files);
    expect(rebuildsPackages(command, root)).toBe(true);
  });

  it("is not seen in a comment, a missing script or a circle", () => {
    checkout({
      "package.json": manifest({ a: "node scripts/a.mjs", b: "npm run b" }),
      "scripts/a.mjs": '// after npm run build:packages\nimport "./a.mjs";\nimport "./gone.mjs";\n',
    });
    for (const command of [
      "npm run a",
      "npm run b",
      "npm run gone",
      "npm run a -w packages/gone",
    ]) {
      expect(rebuildsPackages(command, root)).toBe(false);
    }
  });
});
