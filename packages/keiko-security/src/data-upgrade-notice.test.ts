import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertQuickCheckOk,
  duringDataUpgrade,
  setStoredDataObserver,
} from "./data-upgrade-notice.js";
import { SqliteQuickCheckError } from "./sqlite-corruption.js";

const seen: string[] = [];

beforeEach(() => {
  seen.length = 0;
  setStoredDataObserver((kind) => {
    seen.push(`${kind} begins`);
    return (): void => void seen.push(`${kind} ended`);
  });
});

afterEach(() => {
  setStoredDataObserver(undefined);
});

describe("the notice around long work on stored data", () => {
  it("tells the registered observer when an upgrade begins and ends, also when it fails", () => {
    expect(duringDataUpgrade(() => seen.push("works"))).toBe(2);
    expect(() =>
      duringDataUpgrade(() => {
        throw new Error("disk full");
      }),
    ).toThrow("disk full");
    expect(seen).toEqual([
      "upgrade begins",
      "works",
      "upgrade ended",
      "upgrade begins",
      "upgrade ended",
    ]);
  });

  it("tells it about the check of a large store only", () => {
    const db = new DatabaseSync(":memory:");
    try {
      assertQuickCheckOk(db);
      expect(seen).toEqual([]);
      db.exec("CREATE TABLE t (b BLOB); INSERT INTO t VALUES (zeroblob(70000000))");
      assertQuickCheckOk(db);
      expect(seen).toEqual(["check begins", "check ended"]);
    } finally {
      db.close();
    }
  });

  it.each([
    ["the damage it names", [{ quick_check: "row 1 missing" }, { quick_check: "ok" }]],
    ["an answer without a word", [{ quick_check: 1 }]],
    ["no answer", []],
  ])("refuses a store whose check ends with %s", (_name, rows) => {
    const db = new DatabaseSync(":memory:");
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql === "PRAGMA quick_check") vi.spyOn(statement, "all").mockReturnValue(rows);
      return statement;
    });
    try {
      expect(() => {
        assertQuickCheckOk(db);
      }).toThrow(SqliteQuickCheckError);
    } finally {
      db.close();
    }
  });

  it("works without an observer", () => {
    setStoredDataObserver(undefined);
    expect(duringDataUpgrade(() => 7)).toBe(7);
    expect(seen).toEqual([]);
  });
});
