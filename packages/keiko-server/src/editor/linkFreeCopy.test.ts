import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandCancelledError } from "@oscharko-dev/keiko-security";
import { copyWithoutLinks } from "./linkFreeCopy.js";

let base: string;
let real: string;
let root: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-link-free-")));
  real = join(base, "real");
  root = join(base, "root");
  mkdirSync(real);
  mkdirSync(root);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const nothing = (): boolean => false;

describe("copyWithoutLinks", () => {
  it("copies more entries than one batch holds, nested, and counts each once", async () => {
    for (let folder = 0; folder < 5; folder += 1) {
      const path = join(real, `folder-${String(folder)}`, "deep");
      mkdirSync(path, { recursive: true });
      for (let file = 0; file < 20; file += 1) {
        writeFileSync(join(path, `${String(file)}.txt`), `${String(folder)}/${String(file)}`);
      }
    }
    expect(await copyWithoutLinks(real, root, nothing)).toEqual({
      copiedEntryCount: 1 + 5 * 2 + 100,
      skippedLinkCount: 0,
      excludedEntryCount: 0,
      vanishedEntryCount: 0,
    });
    expect(readFileSync(join(root, "folder-4", "deep", "19.txt"), "utf8")).toBe("4/19");
  });

  it("never excludes the workspace itself, and counts an excluded folder once", async () => {
    mkdirSync(join(real, "real"));
    writeFileSync(join(real, "real", "inside.txt"), "x");
    const counts = await copyWithoutLinks(real, root, (source) => basename(source) === "real");
    expect(counts).toMatchObject({ copiedEntryCount: 1, excludedEntryCount: 1 });
    expect(existsSync(join(root, "real"))).toBe(false);
  });

  it("leaves out an entry that is gone when its turn comes, and a dangling link", async () => {
    writeFileSync(join(real, "saved.ts.tmp"), "half");
    writeFileSync(join(real, "saved.ts"), "whole");
    symlinkSync(join(base, "missing"), join(real, "dangling"));
    const counts = await copyWithoutLinks(real, root, (source) => {
      // An atomic save renames its temporary file between the listing and the copy.
      if (source.endsWith(".tmp")) rmSync(source);
      return false;
    });
    expect(counts).toMatchObject({
      copiedEntryCount: 2,
      skippedLinkCount: 1,
      vanishedEntryCount: 1,
    });
    expect(readFileSync(join(root, "saved.ts"), "utf8")).toBe("whole");
  });

  it("fails for a workspace that is gone instead of handing over an empty copy", async () => {
    await expect(copyWithoutLinks(join(base, "gone"), root, nothing)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("stops between two batches when the run is cancelled", async () => {
    mkdirSync(join(real, "src"));
    writeFileSync(join(real, "src", "index.ts"), "x");
    const controller = new AbortController();
    const copy = copyWithoutLinks(
      real,
      root,
      () => {
        controller.abort();
        return false;
      },
      controller.signal,
    );
    await expect(copy).rejects.toBeInstanceOf(CommandCancelledError);
    expect(existsSync(join(root, "src", "index.ts"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("fills a folder that is read-only", async () => {
    const locked = join(real, "locked");
    mkdirSync(locked);
    writeFileSync(join(locked, "file.txt"), "x");
    chmodSync(locked, 0o555);
    try {
      await copyWithoutLinks(real, root, nothing);
      expect(readFileSync(join(root, "locked", "file.txt"), "utf8")).toBe("x");
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it.skipIf(process.platform === "win32")("refuses a socket instead of opening it", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => {
      server.listen(join(real, "s"), resolve);
    });
    try {
      await expect(copyWithoutLinks(real, root, nothing)).rejects.toThrow(
        "neither a file, a folder nor a link",
      );
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
