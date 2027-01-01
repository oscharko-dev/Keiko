// A folder written with a Windows short (8.3) name is the same folder, not a linked one. The file
// system here answers both spellings with it, as NTFS does.
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isRealDirectory } from "./windowsStepNode.js";

const SHORT = "LONGNA~1";
const LONG = "long-name-folder";

vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  const long = (value: unknown): unknown =>
    typeof value === "string" ? value.replaceAll(SHORT, LONG) : value;
  const lstatSync = (path: string, options?: object): unknown =>
    real.lstatSync(long(path) as string, options);
  const native = (path: string): string => real.realpathSync.native(long(path) as string);
  return {
    ...real,
    lstatSync,
    realpathSync: Object.assign(real.realpathSync.bind(real), { native }),
  };
});

let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "step-short-names-")));
  fs.mkdirSync(join(root, LONG, "folder"), { recursive: true });
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

it("takes a folder reached through a short name", () => {
  expect(isRealDirectory(join(root, SHORT, "folder"))).toBe(true);
});

it("still refuses a link and a folder behind a linked parent", () => {
  fs.symlinkSync(join(root, LONG, "folder"), join(root, "linked"), "junction");
  fs.symlinkSync(join(root, LONG), join(root, "parent"), "junction");
  expect(isRealDirectory(join(root, "linked"))).toBe(false);
  expect(isRealDirectory(join(root, "parent", "folder"))).toBe(false);
});
