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
import { createContainedNodeWorkspaceWriter } from "./writer.js";

const io = vi.hoisted(() => ({ stalled: false }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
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
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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
