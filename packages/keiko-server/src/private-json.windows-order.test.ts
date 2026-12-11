import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const protectedContents: string[] = [];
const protectedDirectories: { readonly entries: string[]; readonly inherit: boolean }[] = [];
vi.mock("@oscharko-dev/keiko-security/windows-owner-private", () => ({
  protectWindowsOwnerPrivateFile: vi.fn(
    (path: string, options: { readonly inheritToChildren?: boolean }): void => {
      if (statSync(path).isDirectory()) {
        protectedDirectories.push({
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
  // DACL step ever held inherited access.
  it("protects a staging directory, inheritably, before any staging file exists in it", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-private-json-order-")));
    try {
      const target = join(dir, "capability.json");
      savePrivateJson(target, { synthetic: "marker" }, (stem) => join("staging", `${stem}.json`));
      expect(protectedDirectories).toEqual([{ entries: [], inherit: true }]);
      expect(protectedContents).toEqual([""]);
      expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ synthetic: "marker" });
      expect(readdirSync(join(dir, "staging"))).toEqual([]);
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
