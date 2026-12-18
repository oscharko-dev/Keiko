import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../testing/release-lab/prepare-artifact.mjs";
import { splitArgs } from "../testing/release-lab/run.mjs";

// On Windows the lab runs npm.cmd and npx.cmd through cmd.exe, so an operator value that cmd.exe
// would read as its own syntax is refused before any command runs (#4857).
describe("release lab arguments", () => {
  it("keeps a plain grep and refuses one with a cmd.exe metacharacter", () => {
    expect(splitArgs(["--grep", "@smoke uf-4757"]).run.grep).toBe("@smoke uf-4757");
    for (const grep of ["a&b", "a|b", "a>b", 'a"b', "a%PATH%", "a\nb"]) {
      expect(() => splitArgs(["--grep", grep])).toThrow(/must not contain/u);
    }
  });

  it("refuses an existing tarball whose path holds a cmd.exe metacharacter", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-args-"));
    try {
      const plain = join(dir, "keiko.tgz");
      const hostile = join(dir, "keiko&calc.tgz");
      writeFileSync(plain, "");
      writeFileSync(hostile, "");
      const out = join(dir, "out");
      expect(parseArgs(["--from", "tarball", plain, "--out", out]).source).toBe(plain);
      expect(() => parseArgs(["--from", "tarball", hostile, "--out", out])).toThrow(
        /metacharacter/u,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
