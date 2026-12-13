import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const protectedContents: string[] = [];
const protectedDirectories: {
  readonly path: string;
  readonly entries: string[];
  readonly inherit: boolean;
}[] = [];
vi.mock("@oscharko-dev/keiko-security/windows-owner-private", () => ({
  protectWindowsOwnerPrivateFile: vi.fn(
    (path: string, options: { readonly inheritToChildren?: boolean }): void => {
      if (statSync(path).isDirectory()) {
        protectedDirectories.push({
          path,
          entries: readdirSync(path),
          inherit: options.inheritToChildren === true,
        });
        return;
      }
      protectedContents.push(readFileSync(path, "utf8"));
    },
  ),
}));

const { savePrivateJson } = await import("./private-json.js");

// #4673: on Windows a new file inherits its directory's ACL, so the owner-only DACL is set while
// the staging file is still empty; the private bytes are written only after it is in place.
describe("savePrivateJson DACL order", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    protectedContents.length = 0;
    protectedDirectories.length = 0;
  });

  it("protects the staging file before its first private byte is written", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-private-json-order-")));
    try {
      const target = join(dir, "config.json");
      savePrivateJson(target, { synthetic: "marker" });
      expect(protectedContents).toEqual([""]);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ synthetic: "marker" });
      expect(readdirSync(dir)).toEqual(["config.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A staging file is owner-only from its creation: its own directory carries an inheritable
  // owner-only DACL before any staging file exists in it, so no handle opened before the file's own
  // DACL step ever held inherited access. Each publication creates its own directory exclusively,
  // so a concurrent publisher never re-protects (and so never resets) a directory in use.
  it("protects each publication's own staging directory, inheritably, while it is empty", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-private-json-order-")));
    try {
      const staged = (stem: string): string => join(`staging-${stem}`, `${stem}.json`);
      savePrivateJson(join(dir, "capability-1983.json"), { synthetic: "first" }, staged);
      savePrivateJson(join(dir, "capability-1984.json"), { synthetic: "second" }, staged);
      expect(protectedDirectories.map(({ entries, inherit }) => ({ entries, inherit }))).toEqual([
        { entries: [], inherit: true },
        { entries: [], inherit: true },
      ]);
      expect(new Set(protectedDirectories.map(({ path }) => path)).size).toBe(2);
      expect(protectedContents).toEqual(["", ""]);
      expect(JSON.parse(readFileSync(join(dir, "capability-1984.json"), "utf8"))).toEqual({
        synthetic: "second",
      });
      // Each publication removes its own staging directory after the rename.
      expect(readdirSync(dir).sort()).toEqual(["capability-1983.json", "capability-1984.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never stages into a directory it did not create itself", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-private-json-order-")));
    try {
      mkdirSync(join(dir, "staging"));
      expect(() => {
        savePrivateJson(join(dir, "capability.json"), {}, (stem) => join("staging", stem));
      }).toThrow(/EEXIST/u);
      expect(readdirSync(join(dir, "staging"))).toEqual([]);
      expect(protectedDirectories).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a staging name that leaves the target's directory", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-private-json-order-")));
    try {
      expect(() => {
        savePrivateJson(join(dir, "capability.json"), {}, (stem) => join("a", "b", stem));
      }).toThrow("refusing a staging directory outside the target's directory");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
