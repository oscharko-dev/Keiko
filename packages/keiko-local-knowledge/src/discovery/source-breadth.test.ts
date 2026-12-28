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

  it("recognises redirected personal folders, volume roots and other users' homes", () => {
    for (const [platform, home, paths] of [
      [
        "win32",
        "C:\\Users\\Ada",
        [
          "c:\\USERS\\ada\\OneDrive\\Desktop",
          "C:/Users/ADA/OneDrive - Engineering/Documents/",
          "C:\\Users\\Grace",
          "D:\\Users\\Grace",
          "\\\\files\\share\\",
        ],
      ],
      [
        "darwin",
        HOME,
        [
          "/Users/grace",
          "/Users/ada/Library/Mobile Documents/com~apple~CloudDocs",
          "/Users/ada/Library/Mobile Documents/com~apple~CloudDocs/Desktop",
          "/Users/ada/Library/CloudStorage/OneDrive-Work/Documents",
          "/Users/ada/iCloud Drive/Documents",
        ],
      ],
      ["linux", "/root", ["/home/grace"]],
      ["linux", "/srv/people/ada", ["/srv/people", "/srv/people/grace"]],
      [
        "linux",
        "/home/ada",
        ["/home/grace", "/media/Backup", "/media/ada/Backup", "/run/media/ada/Backup", "/mnt/data"],
      ],
    ] as const) {
      for (const path of paths)
        expect(isBroadSourceLocation(path, home, platform), path).toBe(true);
    }
  });

  it("does not mistake similarly named folders or projects inside a broad location for roots", () => {
    for (const [platform, home, path] of [
      ["win32", "C:\\Users\\Ada", "C:\\Users\\Ada\\OneDriveTest\\Desktop"],
      ["win32", "C:\\Users\\Ada", "C:\\Users\\Ada\\OneDrive\\Documents\\Work"],
      ["darwin", HOME, "/Users/ada/Library/Mobile Documents/com~apple~CloudDocs/Work/Source"],
      ["darwin", HOME, "/Users/ada/Library/Mobile Documents/com~apple~CloudDocsBackup"],
      ["darwin", HOME, "/Users/ada/iCloud Drive/Documents/Work"],
      ["linux", "/root", "/srv"],
      ["linux", "/home/ada", "/media/ada/Backup/Work"],
      ["linux", "/home/ada", "/mnt/data/Work"],
      ["linux", "/home/ada", "/mnt-archive/data"],
      ["linux", "/home/ada", "/home/ada/onedrive/Desktop"],
    ] as const) {
      expect(isBroadSourceLocation(path, home, platform), path).toBe(false);
    }
  });
});

describe("assessSourceBreadth", () => {
  it("asks by location for a redirected Desktop below the file-count bound", () => {
    const root = `${HOME}/OneDrive/Desktop`;
    const breadth = assessSourceBreadth(filesIn(root, 1), folderScope(root), { homeDir: HOME });
    expect(breadth).toEqual({ broad: true, reason: "location", fileCount: 1, capped: false });
  });

  it("asks first for the Desktop, however few files it holds", () => {
    const root = `${HOME}/Desktop`;
    const breadth = assessSourceBreadth(filesIn(root, 40), folderScope(root), { homeDir: HOME });
    expect(breadth).toEqual({ broad: true, reason: "location", fileCount: 40, capped: false });
  });

  it("gives an ordinary small folder directly in home the same reason as the home itself", () => {
    for (const root of [HOME, `${HOME}/keiko-docs`]) {
      const breadth = assessSourceBreadth(filesIn(root, 12), folderScope(root), { homeDir: HOME });
      expect(breadth, root).toEqual({
        broad: true,
        reason: "location",
        fileCount: 12,
        capped: false,
      });
    }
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

  it("asks first when a directory holds more entries than the walk reads, before any file", () => {
    const root = `${HOME}/Documents/Export`;
    const breadth = assessSourceBreadth(filesIn(root, 10_001), folderScope(root), {
      homeDir: HOME,
      maxQuietFiles: 20_000,
    });
    expect(breadth).toEqual({ broad: true, reason: "file-count", fileCount: 0, capped: true });
  });

  it("stops after its directory budget and asks first with the files seen so far", () => {
    const root = `${HOME}/Documents/Tiefe`;
    const fs = memoryFs(
      root,
      Array.from({ length: 30 }, (_, index) => ({
        relativePath: `ordner-${String(index).padStart(2, "0")}/doc.md`,
        content: "text",
      })),
    );
    const breadth = assessSourceBreadth(fs, folderScope(root), {
      homeDir: HOME,
      maxDirectoryReads: 5,
    });
    expect(breadth.broad).toBe(true);
    if (!breadth.broad) return;
    expect(breadth.reason).toBe("file-count");
    expect(breadth.capped).toBe(true);
    expect(breadth.fileCount).toBeLessThan(30);
  });

  it("counts a folder exactly when the walk finishes inside the directory budget", () => {
    const root = `${HOME}/Documents/Kredit`;
    const fs = memoryFs(
      root,
      Array.from({ length: 4 }, (_, index) => ({
        relativePath: `teil-${String(index)}/doc.md`,
        content: "text",
      })),
    );
    const breadth = assessSourceBreadth(fs, folderScope(root), {
      homeDir: HOME,
      maxDirectoryReads: 5,
    });
    expect(breadth).toEqual({ broad: false, fileCount: 4 });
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
