import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  permittedDirectoryPath,
  permittedJsonPath,
  permittedNewPath,
  permittedRoots,
  readJsonArgument,
} from "../lib/json-argument.mjs";

function recorder() {
  const errors = [];
  return { errors, io: { error: (line) => errors.push(line) } };
}

describe("readJsonArgument", () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it("returns the parsed file named by the one argument", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-json-argument-"));
    roots.push(root);
    const file = join(root, "input.json");
    writeFileSync(file, JSON.stringify({ ok: true }));
    const { errors, io } = recorder();
    expect(
      readJsonArgument(["node", "check", file], io, { name: "check", input: "report" }),
    ).toEqual({ value: { ok: true } });
    expect(errors).toEqual([]);
  });

  it.each([[["node", "check"]], [["node", "check", ""]]])(
    "reports a missing argument as a usage error: %j",
    (argv) => {
      const { errors, io } = recorder();
      expect(readJsonArgument(argv, io, { name: "check", input: "report" })).toEqual({
        exitCode: 2,
      });
      expect(errors).toEqual(["check: FAIL usage: node scripts/check.mjs <report.json>"]);
    },
  );

  it("reports a missing or invalid file as a failure", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-json-argument-"));
    roots.push(root);
    const invalid = join(root, "invalid.json");
    writeFileSync(invalid, "{");
    for (const file of [join(root, "absent.json"), invalid]) {
      const { errors, io } = recorder();
      expect(
        readJsonArgument(["node", "check", file], io, { name: "check", input: "evidence" }),
      ).toEqual({ exitCode: 1 });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/^check: FAIL the evidence could not be read \(.+\)$/u);
    }
  });

  it("refuses a file outside the permitted folders, a non-JSON name and a link leading out", () => {
    const inside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-in-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-out-")));
    roots.push(inside, outside);
    const kept = join(inside, "kept.json");
    const elsewhere = join(outside, "elsewhere.json");
    const text = join(inside, "kept.txt");
    const link = join(inside, "link.json");
    for (const file of [kept, elsewhere, text]) writeFileSync(file, "{}");
    symlinkSync(elsewhere, link);
    expect(permittedJsonPath(kept, [inside])).toBe(kept);
    expect(permittedJsonPath(join(inside, "..", basename(inside), "kept.json"), [inside])).toBe(
      kept,
    );
    for (const file of [elsewhere, text, link]) {
      expect(permittedJsonPath(file, [inside])).toBeUndefined();
    }
    // The root itself is no file inside it.
    expect(permittedJsonPath(inside, [inside])).toBeUndefined();
    // A name that only starts with `..` is still inside.
    const dotted = join(inside, "..kept.json");
    writeFileSync(dotted, "{}");
    expect(permittedJsonPath(dotted, [inside])).toBe(dotted);
  });

  it("permits only a folder inside the permitted folders, never a file, the root or a link out", () => {
    const inside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-dir-in-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-dir-out-")));
    roots.push(inside, outside);
    const kept = join(inside, "failures");
    mkdirSync(kept);
    const file = join(inside, "kept.json");
    writeFileSync(file, "{}");
    const link = join(inside, "link");
    symlinkSync(outside, link);
    expect(permittedDirectoryPath(kept, [inside])).toBe(kept);
    expect(permittedDirectoryPath(join(kept, "..", "failures"), [inside])).toBe(kept);
    expect(permittedDirectoryPath(file, [inside])).toBeUndefined();
    expect(permittedDirectoryPath(inside, [inside])).toBeUndefined();
    expect(permittedDirectoryPath(link, [inside])).toBeUndefined();
    expect(permittedDirectoryPath(join(inside, ".."), [inside])).toBeUndefined();
    expect(() => permittedDirectoryPath(join(inside, "missing"), [inside])).toThrow();
  });

  it("permits a path that has still to be created, only where it would really lie", () => {
    const inside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-new-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-new-out-")));
    roots.push(inside, outside);
    symlinkSync(outside, join(inside, "link"));
    symlinkSync(join(outside, "nothing"), join(inside, "dangling"));
    expect(permittedNewPath(join(inside, "a", "b"), [inside])).toBe(join(inside, "a", "b"));
    expect(permittedNewPath(join(inside, "a", "..", "b"), [inside])).toBe(join(inside, "b"));
    expect(permittedNewPath(join(inside, "a", "..", "..", "b"), [inside])).toBeUndefined();
    expect(permittedNewPath(join(inside, "link", "new"), [inside])).toBeUndefined();
    expect(permittedNewPath(inside, [inside])).toBeUndefined();
    expect(() => permittedNewPath(join(inside, "dangling"), [inside])).toThrow("ENOENT");
    expect(() => permittedNewPath(join(inside, "dangling", "new"), [inside])).toThrow("ENOENT");
  });

  it("follows a link above the permitted folder, as macOS has with /var", () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-real-")));
    roots.push(real);
    mkdirSync(join(real, "folder"));
    symlinkSync(join(real, "folder"), join(real, "alias"));
    const folder = join(real, "folder");
    expect(permittedNewPath(join(real, "alias", "a", "b"), [folder])).toBe(join(folder, "a", "b"));
  });

  it("inspects no path outside the permitted folders and ends at a drive that is missing", async () => {
    const inspected = [];
    const missing = Object.assign(new Error("ENOENT: no such file or directory"), {
      code: "ENOENT",
    });
    const drive = parse(tmpdir()).root;
    let driveExists = true;
    vi.resetModules();
    vi.doMock("node:fs", async (original) => ({
      ...(await original()),
      realpathSync: (path) => {
        if (path === drive && driveExists) return path;
        throw missing;
      },
      lstatSync: (path) => void inspected.push(path),
    }));
    try {
      const { permittedNewPath: isolated } = await import("../lib/json-argument.mjs");
      const permitted = join(drive, "permitted");
      expect(isolated(join(drive, "elsewhere", "a"), [permitted])).toBeUndefined();
      expect(inspected).toEqual([]);
      expect(isolated(join(permitted, "a", "b"), [permitted])).toBe(join(permitted, "a", "b"));
      expect(inspected).toEqual([permitted]);
      driveExists = false;
      expect(() => isolated(join(permitted, "a"), [permitted])).toThrow(missing);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });

  it("never takes the filesystem root as a permitted folder", () => {
    const inside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-root-")));
    roots.push(inside);
    expect(permittedRoots([parse(inside).root, inside])).toEqual([inside]);
  });

  it("permits a file below the filesystem root when the root is a permitted folder", () => {
    const inside = realpathSync(mkdtempSync(join(tmpdir(), "keiko-json-argument-root-")));
    roots.push(inside);
    const kept = join(inside, "kept.json");
    writeFileSync(kept, "{}");
    expect(permittedJsonPath(kept, [parse(inside).root])).toBe(kept);
  });

  it("reports a misplaced file as a failure without reading it", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-json-argument-"));
    roots.push(root);
    const text = join(root, "evidence.txt");
    writeFileSync(text, "{}");
    const { errors, io } = recorder();
    expect(
      readJsonArgument(["node", "check", text], io, { name: "check", input: "evidence" }),
    ).toEqual({ exitCode: 1 });
    expect(errors).toEqual([
      "check: FAIL the evidence must be a .json file in the working directory, the home folder or the temporary folder",
    ]);
  });
});
