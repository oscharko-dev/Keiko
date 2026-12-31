import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LAUNCH_FAILURE_REASONS } from "./launch-failure-note.js";
import {
  blockedStartFolder,
  blockedStartFolderSentence,
  START_PROBE_BYTES,
} from "./start-folder-check.js";

function failing(code: string): () => never {
  return () => {
    throw Object.assign(new Error("a private path"), { code });
  };
}

describe("the folders a failed start is checked for", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-start-folder-"));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("finds nothing wrong with a folder that takes a write, and leaves nothing in it", () => {
    expect(blockedStartFolder([root])).toBeUndefined();
    expect(readdirSync(root)).toEqual([]);
  });

  it.each([
    ["ENOSPC", "disk-full"],
    ["EDQUOT", "disk-full"],
    ["EACCES", "data-folder-not-writable"],
    ["EPERM", "data-folder-not-writable"],
    ["EROFS", "data-folder-not-writable"],
    ["EIO", undefined],
  ] as const)("reads %s as %s", (code, reason) => {
    expect(blockedStartFolder([root], failing(code))).toBe(reason);
  });

  it("tries the nearest folder that exists, and each one once", () => {
    const data = join(root, "data");
    mkdirSync(data);
    const tried: [string, number][] = [];
    const folders = [join(root, "a", "b"), root, data];
    const reason = blockedStartFolder(folders, (path, bytes) => {
      tried.push([join(path, ".."), bytes.length]);
    });
    expect(reason).toBeUndefined();
    expect(tried).toEqual([
      [root, START_PROBE_BYTES],
      [data, START_PROBE_BYTES],
    ]);
  });

  it("names the refused write also when the folder refuses the cleanup", () => {
    // A folder in place of the file makes the removal throw, as a folder without search does.
    const reason = blockedStartFolder([root], (path) => {
      mkdirSync(path);
      failing("EACCES")();
    });
    expect(reason).toBe("data-folder-not-writable");
  });

  it("takes a write that worked for an answer, whatever becomes of the cleanup", () => {
    expect(
      blockedStartFolder([root], undefined, () => {
        failing("EPERM")();
      }),
    ).toBeUndefined();
  });

  it("removes what a write that ran out of room left behind", () => {
    const reason = blockedStartFolder([root], (path) => {
      mkdirSync(join(root, "seen"));
      failing(path === "" ? "EIO" : "ENOSPC")();
    });
    expect(reason).toBe("disk-full");
    expect(readdirSync(root)).toEqual(["seen"]);
  });

  it.each(["disk-full", "data-folder-not-writable"] as const)(
    "%s says what to do and that nothing was lost",
    (reason) => {
      expect(LAUNCH_FAILURE_REASONS).toContain(reason);
      expect(blockedStartFolderSentence(reason)).toContain("are still there");
      expect(blockedStartFolderSentence(reason)).toMatch(/start Keiko again\.$/u);
    },
  );
});
