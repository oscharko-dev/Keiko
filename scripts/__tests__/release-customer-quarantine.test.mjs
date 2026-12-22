import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { takeCopies } from "../testing/release-lab/customer-quarantine.mjs";

describe("a machine that takes programs away", () => {
  let folder;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "quarantine-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("takes every program that Keiko copied there, and nothing else", () => {
    const own = join(folder, "keiko-native-runtime-abc");
    mkdirSync(own);
    mkdirSync(join(folder, "other"));
    const kept = [join(own, "notes.txt"), join(folder, "other", "tool.exe")];
    for (const file of [...kept, join(own, "helper.exe")]) writeFileSync(file, "");
    writeFileSync(join(folder, "keiko-file"), "");
    expect(takeCopies(folder)).toEqual(["helper.exe"]);
    expect(kept.every((file) => existsSync(file))).toBe(true);
    expect(takeCopies(folder)).toEqual([]);
  });
});
