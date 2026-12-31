import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  duringDataCheck,
  duringDataUpgrade,
  setStoredDataObserver,
} from "./data-upgrade-notice.js";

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
      expect(duringDataCheck(db, () => "small")).toBe("small");
      expect(seen).toEqual([]);
      db.exec("CREATE TABLE t (b BLOB); INSERT INTO t VALUES (zeroblob(70000000))");
      expect(duringDataCheck(db, () => "large")).toBe("large");
      expect(seen).toEqual(["check begins", "check ended"]);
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
