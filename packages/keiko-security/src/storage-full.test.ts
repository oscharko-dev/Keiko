import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { isStorageFullError } from "./storage-full.js";

function coded(code: string): Error {
  return Object.assign(new Error("write failed"), { code });
}

describe("isStorageFullError", () => {
  it("recognizes the error SQLite itself raises when the database cannot grow", () => {
    const folder = mkdtempSync(join(tmpdir(), "keiko-storage-full-"));
    const db = new DatabaseSync(join(folder, "full.db"));
    try {
      db.exec("CREATE TABLE t (v TEXT); PRAGMA max_page_count = 4;");
      let raised: unknown;
      try {
        db.prepare("INSERT INTO t VALUES (?)").run("x".repeat(100_000));
      } catch (error) {
        raised = error;
      }
      expect(isStorageFullError(raised)).toBe(true);
      expect(isStorageFullError(new Error("store", { cause: raised }))).toBe(true);
    } finally {
      db.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each(["ENOSPC", "EDQUOT", "SQLITE_FULL"])("recognizes %s of a file write", (code) => {
    expect(isStorageFullError(coded(code))).toBe(true);
  });

  it("leaves every other failure alone, also a cyclic cause", () => {
    const cyclic = new Error("loop");
    cyclic.cause = cyclic;
    for (const other of [
      undefined,
      null,
      "ENOSPC",
      new Error("disk is full"),
      coded("EACCES"),
      cyclic,
    ])
      expect(isStorageFullError(other)).toBe(false);
  });
});
