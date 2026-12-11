import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const protectedContents: string[] = [];
vi.mock("@oscharko-dev/keiko-security/windows-owner-private", () => ({
  protectWindowsOwnerPrivateFile: vi.fn((path: string): void => {
    protectedContents.push(readFileSync(path, "utf8"));
  }),
}));

const { savePrivateJson } = await import("./private-json.js");

// #4673: on Windows a new file inherits its directory's ACL, so the owner-only DACL is set while
// the staging file is still empty; the private bytes are written only after it is in place.
describe("savePrivateJson DACL order", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    protectedContents.length = 0;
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
});
