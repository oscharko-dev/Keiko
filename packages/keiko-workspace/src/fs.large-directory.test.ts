import type { Dir, Dirent } from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nodeWorkspaceFs } from "./fs.js";

// Creating and removing ten thousand files takes minutes on a slow Windows drive, so the directory
// holds one file and only its listing is long. Every other read of the adapter is the real one.
const COUNT = 10_002;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  async function* longListing(directory: Dir): AsyncGenerator<Dirent> {
    for await (const entry of directory) {
      for (let index = 0; index < COUNT; index += 1) {
        yield Object.assign(Object.create(entry) as Dirent, { name: `page-${String(index)}.html` });
      }
    }
  }
  return {
    ...actual,
    opendir: async (...args: Parameters<typeof actual.opendir>): Promise<AsyncGenerator<Dirent>> =>
      longListing(await actual.opendir(...args)),
  };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-large-directory-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// A walk over an ordinary folder covers every file (repoSearch.ordinary-folder.test.ts), so the
// adapter below it must not stop at a number of entries either.
it("streams every entry of a directory with more than ten thousand", async () => {
  writeFileSync(join(root, "page.html"), "page");
  const names = new Set<string>();
  const entries = nodeWorkspaceFs.iterateDirectory?.(root);
  if (entries === undefined) throw new Error("missing production reader");
  for await (const entry of entries) {
    expect(entry.isFile).toBe(true);
    names.add(entry.name);
  }
  expect(names.size).toBe(COUNT);
});
