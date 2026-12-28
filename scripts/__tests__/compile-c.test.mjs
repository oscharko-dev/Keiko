import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { compileC } from "./support/compile-c.mjs";

const testRoot = fileURLToPath(new URL(".", import.meta.url));

describe("compiling a native fixture", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-compile-c-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.skipIf(process.platform === "win32")("fails with the compiler's own words", () => {
    const broken = join(root, "broken.c");
    writeFileSync(broken, "int main(void) { return missing_symbol; }\n");

    expect(() => compileC([broken, "-o", join(root, "broken")])).toThrow(/missing_symbol/u);
  });

  // A private time limit on a compiler made a loaded runner fail a test it had nothing to do with.
  it("is the only place where a script test starts a C compiler with a child process", () => {
    const direct =
      /spawnSync\(\s*(?:"\/usr\/bin\/(?:cc|clang)"|process\.platform[^,]*"cc"|[\w.]*compiler\b)/u;
    const offenders = readdirSync(testRoot, { recursive: true })
      .filter((name) => name.endsWith(".mjs") && !name.endsWith("compile-c.mjs"))
      .filter((name) => direct.test(readFileSync(join(testRoot, name), "utf8")));

    expect(offenders).toEqual([]);
  });
});
