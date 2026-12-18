import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseArgs } from "../testing/release-lab/prepare-artifact.mjs";
import { splitArgs } from "../testing/release-lab/run.mjs";
import { hostCommand } from "../testing/release-lab/windows-command.mjs";

// On Windows the lab runs npm.cmd and npx.cmd through cmd.exe, which receives the arguments joined
// with spaces. Each argument is quoted, and a value a quoted cmd.exe argument cannot carry
// literally is refused before any command runs (#4857).
describe("release lab commands", () => {
  it("passes arguments unchanged and without a shell outside Windows", () => {
    expect(hostCommand("npx", ["--grep", "@smoke uf-4757"], "darwin")).toEqual({
      command: "npx",
      args: ["--grep", "@smoke uf-4757"],
      shell: false,
    });
  });

  it("quotes every argument for cmd.exe, so spaces and & stay inside one argument", () => {
    expect(
      hostCommand(
        "npm",
        ["install", "C:\\Users\\Jane Doe\\a&b.tgz", "--grep", "@smoke uf-4757"],
        "win32",
      ),
    ).toEqual({
      command: "npm",
      args: ['"install"', '"C:\\Users\\Jane Doe\\a&b.tgz"', '"--grep"', '"@smoke uf-4757"'],
      shell: true,
    });
  });

  it("refuses an argument a quoted cmd.exe argument cannot carry", () => {
    for (const value of ['a"b', "a%PATH%", "a!b", "a^b", "a\nb", "a\0b"]) {
      expect(() => hostCommand("npm", [value], "win32")).toThrow(/must not contain/u);
    }
  });

  it("keeps a spaced grep and refuses one cmd.exe cannot carry", () => {
    expect(splitArgs(["--grep", "@smoke uf-4757"]).run.grep).toBe("@smoke uf-4757");
    expect(() => splitArgs(["--grep", "a%PATH%"])).toThrow(/--grep must not contain/u);
  });

  it("refuses an existing tarball whose path cmd.exe cannot carry", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-release-lab-args-"));
    try {
      const plain = join(dir, "keiko & co.tgz");
      const hostile = join(dir, "keiko%PATH%.tgz");
      writeFileSync(plain, "");
      writeFileSync(hostile, "");
      const out = join(dir, "out");
      expect(parseArgs(["--from", "tarball", plain, "--out", out]).source).toBe(plain);
      expect(() => parseArgs(["--from", "tarball", hostile, "--out", out])).toThrow(
        /tarball path must not contain/u,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
