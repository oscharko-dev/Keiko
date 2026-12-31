import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { checkArchitectureImportPolicy } from "../check-import-policy.mjs";

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "keiko-import-plan-"));
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  function write(path, content) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  write("package.json", JSON.stringify({ workspaces: ["packages/*"] }));
  for (const name of ["editor", "ui", "server", "consumer"]) {
    const devDependencies = name === "ui" ? { "@fixture/editor": "*" } : {};
    write(
      `packages/keiko-${name}/package.json`,
      JSON.stringify({ name: `@fixture/${name}`, devDependencies }),
    );
  }
  return { write, root };
}

// The test selection reads the Vitest configuration and setup, so what they name is run, not skipped.
it("accepts a consumer the selection already knows from its Vitest setup or alias", async () => {
  const { root, write } = checkout();
  write("packages/keiko-consumer/src/index.ts", 'export * from "@fixture/ui/subpath";');
  write("packages/keiko-consumer/src/other.ts", 'export * from "@fixture/editor";');
  write("packages/keiko-consumer/vitest.setup.ts", 'import "@fixture/ui";');
  write(
    "packages/keiko-consumer/vitest.config.ts",
    'const alias = { code: new URL("../keiko-editor/src/index.ts", import.meta.url) };',
  );
  expect(await checkArchitectureImportPolicy(root)).toEqual([]);
});

it("blocks test-only consumers a scoped package change would skip", async () => {
  const { root, write } = checkout();
  write("packages/keiko-consumer/src/index.ts", 'export * from "@fixture/ui/subpath";');
  write("packages/keiko-consumer/src/example.test.ts", 'await import(// lazy\n"@fixture/editor");');
  write(
    "packages/keiko-consumer/src/__tests__/alias.ts",
    'require(// helper\n"../../../keiko-ui/src/x")',
  );
  write("packages/keiko-consumer/src/legacy.cts", 'import ui = require("@fixture/ui");');
  const violations = await checkArchitectureImportPolicy(root);
  expect(violations.map(({ file }) => file)).toEqual([
    "packages/keiko-consumer/src/__tests__/alias.ts",
    "packages/keiko-consumer/src/example.test.ts",
    "packages/keiko-consumer/src/index.ts",
    "packages/keiko-consumer/src/legacy.cts",
  ]);
  expect(violations.every(({ rule }) => rule === "ci-scoped-import-missing-edge")).toBe(true);
});

it("checks workspace test roots while keeping nested setup files under production rules", async () => {
  const { root, write } = checkout();
  const production = "packages/keiko-server/src/coding-runtime/vitest.setup.ts";
  const test = "packages/keiko-consumer/__tests__/only.test.ts";
  const helper = "packages/keiko-consumer/test-support/helper.ts";
  write(production, 'import "@modelcontextprotocol/client";');
  write(test, 'import(// deferred\n"@fixture/editor");');
  write(helper, 'import(// helper\n"@fixture/ui");');
  const files = (await checkArchitectureImportPolicy(root)).map(({ file }) => file);
  expect(files).toEqual([test, helper, production]);
});

it("accepts development edges, test imports in the selector graph and unrelated strings", async () => {
  const { root, write } = checkout();
  write("packages/keiko-consumer/src/example.test.ts", 'await import("@fixture/editor");');
  write("packages/keiko-ui/src/index.ts", 'export type { A } from "@fixture/editor";');
  write("packages/keiko-consumer/src/fixture.ts", 'const message = "import(@fixture/editor)";');
  write("packages/keiko-consumer/src/other.ts", 'import "@fixture/editor-other";');
  write("packages/keiko-editor/src/local.ts", 'import "./helper";');
  expect(await checkArchitectureImportPolicy(root)).toEqual([]);
});

it("checks helper folders and root tests recognized by the selector", async () => {
  const { root, write } = checkout();
  const test = "packages/keiko-consumer/root.test.ts";
  const helper = "packages/keiko-consumer/testing/helper.ts";
  write(test, 'import "./testing/helper"; import(// lazy\n"@fixture/ui");');
  write(helper, 'import(// deferred\n"@fixture/editor");');
  write("packages/keiko-consumer/dist/old.test.ts", 'import(// generated\n"@fixture/editor");');
  const files = (await checkArchitectureImportPolicy(root)).map(({ file }) => file);
  expect(files).toEqual([test, helper]);
});
