import { describe, expect, it } from "vitest";

import { assessSourceBreadth, isBroadSourceLocation } from "./source-breadth.js";
import { folderScope, memoryFs } from "./test-support.js";

const HOME = "/Users/ada";

function filesIn(root: string, count: number): ReturnType<typeof memoryFs> {
  return memoryFs(
    root,
    Array.from({ length: count }, (_, index) => ({
      relativePath: `doc-${String(index)}.md`,
      content: "text",
    })),
  );
}

describe("isBroadSourceLocation", () => {
  it("calls the home folder, a folder directly inside it and a root broad", () => {
    for (const path of [
      HOME,
      `${HOME}/Desktop`,
      `${HOME}/Documents/`,
      "/",
      "/Users",
      "/Volumes/Backup",
    ]) {
      expect(isBroadSourceLocation(path, HOME), path).toBe(true);
    }
  });

  it("leaves a folder two levels below home alone", () => {
    for (const path of [`${HOME}/Documents/Kredit`, `${HOME}/Desktop/Kunde/2026`, "/srv/docs"]) {
      expect(isBroadSourceLocation(path, HOME), path).toBe(false);
    }
  });

  it("recognises the Desktop in any letter case where the file system ignores case", () => {
    expect(isBroadSourceLocation(`${HOME.toLowerCase()}/desktop`, HOME, "darwin")).toBe(true);
    expect(isBroadSourceLocation("/volumes/backup", HOME, "darwin")).toBe(true);
    expect(isBroadSourceLocation(`${HOME.toLowerCase()}/desktop/kunde/2026`, HOME, "darwin")).toBe(
      false,
    );
  });

  it("keeps letter case meaningful on Linux", () => {
    expect(isBroadSourceLocation(`${HOME.toUpperCase()}/DESKTOP`, HOME, "linux")).toBe(false);
  });
});

describe("assessSourceBreadth", () => {
  it("asks first for the Desktop, however few files it holds", () => {
    const root = `${HOME}/Desktop`;
    const breadth = assessSourceBreadth(filesIn(root, 40), folderScope(root), { homeDir: HOME });
    expect(breadth).toEqual({ broad: true, reason: "location", fileCount: 40, capped: false });
  });

  it("asks first for a deep folder with more files than the bound, and stops counting there", () => {
    const root = `${HOME}/Documents/Archiv`;
    const breadth = assessSourceBreadth(filesIn(root, 30), folderScope(root), {
      homeDir: HOME,
      maxQuietFiles: 10,
    });
    expect(breadth).toEqual({ broad: true, reason: "file-count", fileCount: 10, capped: true });
  });

  it("adds an ordinary folder without asking", () => {
    const root = `${HOME}/Documents/Kredit`;
    const breadth = assessSourceBreadth(filesIn(root, 6), folderScope(root), { homeDir: HOME });
    expect(breadth).toEqual({ broad: false, fileCount: 6 });
  });

  it("never asks for files the person picked one by one", () => {
    const breadth = assessSourceBreadth(
      filesIn(HOME, 2),
      {
        kind: "files",
        rootPath: HOME,
        files: ["a.md", "b.md"],
      },
      { homeDir: HOME },
    );
    expect(breadth).toEqual({ broad: false, fileCount: 2 });
  });
});
