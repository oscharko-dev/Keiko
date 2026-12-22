import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { onlyReads, readingTests } from "../lib/reading-tests.mjs";

const line = (module) => `import { x } from "node:${module}";\n`;

describe("which tests only read the repository", () => {
  let root;
  afterEach(() => root && rmSync(root, { recursive: true, force: true }));

  it.each(["net", "tls", "dgram", "http", "https", "http2"])("not one that opens %s", (module) => {
    expect(onlyReads(line(module))).toBe(false);
  });

  it("one that reads files, also when it quotes an import as text", () => {
    const source = `${line("fs")}const fixture = 'import { spawn } from "node:child_process";';`;
    expect(onlyReads(source)).toBe(true);
  });

  it("counts an import made while running, and no call written as text or comment", () => {
    expect(onlyReads('const http = await import("node:http");')).toBe(false);
    expect(onlyReads('require("child_process").spawn("sh");')).toBe(false);
    const git = `${line("child_process")}execFileSync("git", []);`;
    const text = `const a = 'spawnSync("npm")';\nconst b = \`\nimport x from "node:net";\`;`;
    expect(onlyReads(`${git}\n${text}\n// spawn("sh")\n/* exec("sh") */`)).toBe(true);
    expect(onlyReads(`const url = "https://a"; const s = await import("node:tls");`)).toBe(false);
  });

  it("takes a guard that says it is one, in the folders and among a package's tests", () => {
    root = mkdtempSync(join(tmpdir(), "reading-tests-"));
    const marked = `// quick-check: guard\n${line("http")}`;
    for (const folder of ["scripts/__tests__", "packages/a/src/deep", "packages/b"]) {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, "m.test.ts"), marked);
    }
    writeFileSync(join(root, "packages/a/src/plain.test.ts"), line("fs"));
    writeFileSync(join(root, "packages/file"), "");
    expect(readingTests(root)).toEqual({
      reading: ["scripts/__tests__/m.test.ts"],
      others: [],
      marked: ["packages/a/src/deep/m.test.ts"],
    });
  });

  it("one that asks Git, not one that starts anything else", () => {
    const head = line("child_process");
    const git = 'const files = execFileSync("git", ["ls-files"]);\n/a/u.exec(files);';
    expect(onlyReads(`${head}${git}`)).toBe(true);
    expect(onlyReads(`${head}${git}\nspawnSync(process.execPath, []);`)).toBe(false);
    expect(onlyReads(`${head}run(execFile);`)).toBe(false);
    expect(onlyReads('import {\n  spawn,\n} from "node:child_process";\nspawn("sh");')).toBe(false);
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

  it("takes the guard that reads every start of a program in the product sources", () => {
    const { reading } = readingTests(resolve(import.meta.dirname, "..", ".."));
    expect(reading).toContain("scripts/__tests__/windows-hidden-child-processes.test.mjs");
    expect(reading).toContain("scripts/__tests__/test-suite-live-build.test.mjs");
  });
});
