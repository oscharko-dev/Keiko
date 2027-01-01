import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { labVersion } from "../testing/release-lab/run.mjs";

it("versions the working sources, including additions and deletions but excluding ignored files", () => {
  const root = mkdtempSync(join(tmpdir(), "lab-version-"));
  const git = (...args) => execFileSync("git", args, { cwd: root });
  try {
    git("init", "--quiet");
    const dir = join(root, "tests", "e2e", "journeys");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "catalogue.json"), '{"labVersion": 1}');
    writeFileSync(join(root, ".gitignore"), "*.ignored\n");
    git("add", ".");
    const original = labVersion(root);
    expect(original).toMatch(/^1\+[0-9a-f]{12}$/u);
    writeFileSync(join(dir, "one.ignored"), "hidden");
    expect(labVersion(root)).toBe(original);
    const file = join(dir, "new case.ts");
    writeFileSync(file, "test\r\n");
    const added = labVersion(root);
    expect(added).not.toBe(original);
    git("add", ".");
    writeFileSync(file, "test\n");
    expect(labVersion(root)).toBe(added);
    rmSync(file);
    expect(labVersion(root)).toBe(original);
    mkdirSync(file);
    expect(() => labVersion(root)).toThrow(/non-file/u);
    expect(() => labVersion(dir)).toThrow(/checkout|ENOENT/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
