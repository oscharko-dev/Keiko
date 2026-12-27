// quick-check: guard
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { onlyReads, readingTests, typescriptOf } from "../lib/reading-tests.mjs";

const line = (module) => `import { x } from "node:${module}";\n`;

const ts = typescriptOf(resolve(import.meta.dirname, "..", ".."));

describe("which tests only read the repository", () => {
  let root;
  afterEach(() => root && rmSync(root, { recursive: true, force: true }));

  const reads = (source) => onlyReads(ts, source);
  const git = `${line("child_process")}x("git", []);`.replaceAll("x", "execFileSync");
  const bound = (source) =>
    `import { execFileSync, spawnSync } from "node:child_process";\n${source}`;

  it.each(["net", "tls", "dgram", "http", "https", "http2"])("not one that opens %s", (module) => {
    expect(reads(line(module))).toBe(false);
    expect(reads(`const socket = await import("node:${module}");`)).toBe(false);
  });

  it("one that reads files, also when it quotes an import or a start as text", () => {
    const text = `const a = 'spawnSync("npm")';\nconst b = \`\nimport x from "node:net";\`;`;
    expect(reads(`${line("fs")}${text}\n// spawn("sh")\n/* await import("node:tls") */`)).toBe(
      true,
    );
    expect(reads(bound(`execFileSync("git", []);\n${text}`))).toBe(true);
    expect(reads('import type { Server } from "node:http";')).toBe(true);
    expect(reads('import type { ChildProcess } from "node:child_process";')).toBe(true);
  });

  it("one that asks Git, not one that starts anything else", () => {
    expect(
      reads(bound('const files = execFileSync("git", ["ls-files"]);\n/a/u.exec(files);')),
    ).toBe(true);
    expect(reads(bound('execFileSync("git", []);\nspawnSync(process.execPath, []);'))).toBe(false);
    expect(reads(bound('execFileSync("git", []);\nrun(spawnSync);'))).toBe(false);
    expect(reads(bound("const git = 1;"))).toBe(false);
    expect(reads('import {\n  spawn as start,\n} from "node:child_process";\nstart("sh");')).toBe(
      false,
    );
    const whole = 'import * as cp from "node:child_process";\n';
    expect(reads(`${whole}cp.execFileSync("git", []);`)).toBe(true);
    expect(reads(`${whole}cp.execFileSync("git", []);\ncp.spawnSync("npm");`)).toBe(false);
    expect(reads(`${git}\nrequire("child_process").spawn("sh");`)).toBe(false);
    expect(reads('const cp = await import("node:child_process");')).toBe(false);
  });

  it.each([
    'import cp = require("node:child_process");\ncp.spawnSync("npm");',
    'export { spawn } from "node:child_process";',
    'export * from "node:net";',
    'await vi.importActual("node:child_process");',
    'createRequire(import.meta.url)("node:child_process").spawn("sh");',
    'process.getBuiltinModule("node:child_process").spawn("sh");',
    'const load = createRequire(import.meta.url);\nload("node:child_process").spawn("sh");',
    'module.createRequire(import.meta.url)("node:child_process").spawn("sh");',
    'const load = createRequire(u) as NodeJS.Require;\nload("node:child_process");',
    'import { createRequire as make } from "node:module";\nmake(u)("child_process");',
    'let load;\nload = createRequire(u);\nload("node:net");',
    'module.require("node:child_process").spawn("sh");',
  ])("not one that takes the module another way: %s", (source) => {
    expect(reads(source)).toBe(false);
  });

  it("one that only mocks the module", () => {
    expect(reads('vi.mock("node:child_process", () => ({}));\nurl.startsWith("http");')).toBe(true);
  });

  it("is not misled by quotes inside a regular expression", () => {
    const pattern = "const quote = /[\"'`]/u;";
    const later = "const t = `x`;";
    expect(reads(bound(`${pattern}\nexecFileSync("git", []);\nspawnSync("npm");\n${later}`))).toBe(
      false,
    );
    expect(reads(`${pattern}\nawait import("node:http");\n${later}`)).toBe(false);
  });

  it("lists the test files of the guard folders, and none where a folder is missing", () => {
    root = mkdtempSync(join(tmpdir(), "reading-tests-"));
    expect(readingTests(root)).toEqual({ reading: [], others: [], marked: [] });
    const folder = join(root, "scripts", "__tests__", "deep");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.test.mjs"), line("fs"));
    writeFileSync(join(folder, "b.test.mjs"), line("http"));
    writeFileSync(join(folder, "helper.mjs"), line("fs"));
    expect(readingTests(root)).toEqual({
      reading: ["scripts/__tests__/deep/a.test.mjs"],
      others: ["scripts/__tests__/deep/b.test.mjs"],
      marked: [],
    });
  });

  it("takes a guard that says it is one, in the folders and among a package's tests", () => {
    root = mkdtempSync(join(tmpdir(), "reading-tests-"));
    const marked = `// quick-check: guard\n${line("http")}`;
    for (const folder of ["scripts/__tests__", "packages/a/src/deep", "packages/b"]) {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, "m.test.ts"), marked);
      writeFileSync(join(root, folder, "m.test.mjs"), marked);
    }
    // keiko-ui is not part of the root test run.
    mkdirSync(join(root, "packages/keiko-ui/src"), { recursive: true });
    writeFileSync(join(root, "packages/keiko-ui/src/m.test.ts"), marked);
    writeFileSync(join(root, "packages/a/src/plain.test.ts"), line("fs"));
    writeFileSync(join(root, "packages/file"), "");
    expect(readingTests(root)).toEqual({
      reading: ["scripts/__tests__/m.test.mjs"],
      others: [],
      marked: ["packages/a/src/deep/m.test.ts"],
    });
  });

  it("finds every file that says it is a guard", () => {
    const repository = resolve(import.meta.dirname, "..", "..");
    const { reading, marked } = readingTests(repository);
    const said = execFileSync(
      "git",
      ["grep", "-lE", "^// quick-check: guard", "--", "*.ts", "*.tsx", "*.mjs"],
      {
        cwd: repository,
        encoding: "utf8",
      },
    );
    // A marked file anywhere else, or one the root test run does not collect, would be skipped.
    expect([...reading, ...marked]).toEqual(expect.arrayContaining(said.trim().split("\n")));
  });

  it("takes the guard that reads every start of a program in the product sources", () => {
    const { reading } = readingTests(resolve(import.meta.dirname, "..", ".."));
    expect(reading).toContain("scripts/__tests__/windows-hidden-child-processes.test.mjs");
    expect(reading).toContain("scripts/__tests__/test-suite-live-build.test.mjs");
  });
});
