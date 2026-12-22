import type * as NodeFs from "node:fs";
import {
  closeSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nodePathReader } from "./windows-owner-private-by-path.js";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof NodeFs>();
  return { ...real, closeSync: vi.fn(real.closeSync) };
});

// What Node really reads, on a real folder: every other test of the inspection replaces this reader.
describe("what Node reads for an inspection by path", () => {
  let root = "";
  const at = (...parts: readonly string[]): string => join(root, ...parts);

  beforeAll(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-path-reader-")));
    mkdirSync(at("folder"));
    writeFileSync(at("folder", "file"), "x");
    linkSync(at("folder", "file"), at("folder", "second-name"));
    symlinkSync(at("folder"), at("link"), "junction");
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("identifies the object itself and counts its names", () => {
    const file = nodePathReader.identity(at("folder", "file"));
    expect(file).toMatchObject({ link: false, nlink: 2n });
    expect(nodePathReader.identity(at("folder", "second-name"))).toEqual(file);
    expect(nodePathReader.identity(at("folder"))?.ino).not.toBe(file?.ino);
    expect(nodePathReader.identity(at("missing"))).toBeUndefined();
  });

  it("sees a link as a link, and resolves the folder behind it", () => {
    const link = nodePathReader.identity(at("link"));
    expect(link?.link).toBe(true);
    expect(link?.ino).not.toBe(nodePathReader.identity(at("folder"))?.ino);
    expect(nodePathReader.resolveFolder(at("link"))).toBe(at("folder"));
  });

  it("holds a file and a folder as the objects their paths name, and what a link leads to", () => {
    for (const [path, object] of [
      [at("folder", "file"), at("folder", "file")],
      [at("folder"), at("folder")],
      [at("link"), at("folder")],
    ] as const) {
      const held = nodePathReader.hold(path);
      expect(nodePathReader.identity(object)).toMatchObject(held.identity);
      vi.mocked(closeSync).mockClear();
      held.release();
      expect(closeSync).toHaveBeenCalledOnce();
    }
    expect(() => nodePathReader.hold(at("missing"))).toThrow();
  });
});
