import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeWorkspace } from "./_support.js";
import { applyPatch } from "./patch.js";
import { createContainedNodeWorkspaceWriter } from "./writer.js";

const io = vi.hoisted(() => ({ stalled: false, failLink: false, failUnlink: "" }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    linkSync: (from: string, to: string): void => {
      if (io.failLink) throw new Error("link unavailable");
      fs.linkSync(from, to);
    },
    unlinkSync: (path: string): void => {
      if (io.failUnlink !== "" && path.endsWith(io.failUnlink)) {
        io.failUnlink = "";
        throw new Error("unlink unavailable");
      }
      fs.unlinkSync(path);
    },
    writeSync: (
      fd: number,
      data: string | Buffer,
      offset: number,
      length: number | string,
    ): number => {
      if (io.stalled) return 0;
      if (typeof data === "string") return fs.writeSync(fd, Buffer.from(data).subarray(0, 2));
      return fs.writeSync(fd, data, offset, Math.min(2, Number(length)));
    },
  };
});

const roots: string[] = [];
afterEach(() => {
  io.stalled = false;
  io.failLink = false;
  io.failUnlink = "";
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each(["link", "source unlink", "staging cleanup"])(
  "keeps the original and no temporary names when %s fails",
  (fault) => {
    const { root, info } = makeWorkspace();
    roots.push(root);
    const target = join(root, "file.txt");
    writeFileSync(target, "before\n");
    io.failLink = fault === "link";
    if (fault === "source unlink") io.failUnlink = "file.txt";
    if (fault === "staging cleanup") io.failUnlink = ".tmp";
    const diff = "--- a/file.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-before\n";
    expect(() =>
      applyPatch(info, diff, { applyEnabled: true, signal: new AbortController().signal }),
    ).toThrow("apply failed, rolled back");
    expect(readFileSync(target, "utf8")).toBe("before\n");
    expect(readdirSync(root).sort()).toEqual(["file.txt", "package.json"]);
  },
);

it.each([false, true])(
  "publishes only complete UTF-8 bytes when a write stalls = %s",
  (stalled) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-writer-")));
    roots.push(root);
    const target = join(root, "file.txt");
    writeFileSync(target, "before");
    io.stalled = stalled;
    const writer = createContainedNodeWorkspaceWriter(root);
    const content = "Aλ🙂B";
    if (stalled)
      expect(() => {
        writer.writeFileUtf8(target, content);
      }).toThrow();
    else writer.writeFileUtf8(target, content);
    expect(readFileSync(target, "utf8")).toBe(stalled ? "before" : content);
    expect(readdirSync(root)).toEqual(["file.txt"]);
  },
);
