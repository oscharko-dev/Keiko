import { describe, expect, it } from "vitest";
import type { WorkspaceDirEntry, WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { RequestDirectoryListings } from "./grounded-directory-listings.js";

const entry = (name: string): WorkspaceDirEntry => ({
  name,
  isDirectory: false,
  isFile: true,
  isSymbolicLink: false,
});

function physical(reads: string[]): WorkspaceFs {
  return {
    ...nodeWorkspaceFs,
    iterateDirectory: async function* (path): AsyncIterable<WorkspaceDirEntry> {
      reads.push(path);
      yield await Promise.resolve(entry("physical.txt"));
    },
  };
}

function record(listings: RequestDirectoryListings, path: string, names: readonly string[]): void {
  const recorder = listings.recorder(path);
  for (const name of names) recorder.entry(entry(name));
  recorder.complete();
}

async function namesIn(
  fs: Pick<WorkspaceFs, "iterateDirectory">,
  path: string,
): Promise<readonly string[]> {
  const names: string[] = [];
  for await (const { name } of fs.iterateDirectory?.(path) ?? []) names.push(name);
  return names;
}

describe("RequestDirectoryListings", () => {
  it("replays a completed listing and reads every other directory", async () => {
    const listings = new RequestDirectoryListings();
    const reads: string[] = [];
    record(listings, "/known", ["a.pdf", "b.txt"]);
    record(listings, "/empty", []);
    const fs = listings.replaying(physical(reads));
    expect(await namesIn(fs, "/known")).toEqual(["a.pdf", "b.txt"]);
    expect(await namesIn(fs, "/empty")).toEqual([]);
    expect(await namesIn(fs, "/other")).toEqual(["physical.txt"]);
    expect(reads).toEqual(["/other"]);
  });

  it("never replays a listing that was not read to its end", async () => {
    const listings = new RequestDirectoryListings();
    listings.recorder("/partial").entry(entry("a.pdf"));
    expect(await namesIn(listings.replaying(physical([])), "/partial")).toEqual(["physical.txt"]);
  });

  it("keeps the whole request within one entry bound", async () => {
    const listings = new RequestDirectoryListings(3);
    record(listings, "/first", ["a", "b"]);
    record(listings, "/too-large", ["c", "d"]);
    record(listings, "/fits", ["e"]);
    const fs = listings.replaying(physical([]));
    expect(await namesIn(fs, "/first")).toEqual(["a", "b"]);
    expect(await namesIn(fs, "/too-large")).toEqual(["physical.txt"]);
    expect(await namesIn(fs, "/fits")).toEqual(["e"]);
  });

  it("adds nothing to a file system without streaming listings", () => {
    const fs: WorkspaceFs = { ...nodeWorkspaceFs };
    Reflect.deleteProperty(fs, "iterateDirectory");
    expect(new RequestDirectoryListings().replaying(fs)).toEqual({});
  });
});
