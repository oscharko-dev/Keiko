import { describe, expect, it } from "vitest";
import { NOT_DATA, snapshotData, TOO_MANY_ITEMS, UNREADABLE } from "./snapshot.js";

describe("snapshotData", () => {
  it("copies plain objects into null-prototype records and keeps primitives", () => {
    const copy = snapshotData({ question: "q", count: 2, flag: true, none: null }, 1) as Record<
      string,
      unknown
    >;
    expect(Reflect.getPrototypeOf(copy)).toBeNull();
    expect({ ...copy }).toEqual({ question: "q", count: 2, flag: true, none: null });
  });

  it("turns a function, a non-plain object and a too-deep container into NOT_DATA", () => {
    expect(snapshotData(() => "x", 2)).toBe(NOT_DATA);
    expect(snapshotData({ when: new Date(0) }, 2)).toEqual({ when: NOT_DATA });
    expect(snapshotData({ nested: { deeper: {} } }, 2)).toEqual({ nested: { deeper: NOT_DATA } });
    expect(snapshotData([], 0)).toBe(NOT_DATA);
  });

  it("reads a hole in a sparse array as undefined without calling anything", () => {
    // eslint-disable-next-line no-sparse-arrays -- the hole is the case under test
    expect(snapshotData(["a", , "c"], 1, 3)).toEqual(["a", undefined, "c"]);
  });

  it("marks an overlength array without copying any items", () => {
    const inputs = new Array<unknown>(3);
    Object.defineProperty(inputs, "0", {
      get: (): never => {
        throw new Error("must remain unread");
      },
    });
    expect(snapshotData(inputs, 1, 2)).toBe(TOO_MANY_ITEMS);
  });

  it("skips symbol keys", () => {
    expect(snapshotData({ [Symbol("hidden")]: "x", seen: "y" }, 1)).toEqual({ seen: "y" });
  });

  it("refuses an accessor anywhere in the value as UNREADABLE and never calls the getter", () => {
    let calls = 0;
    const hostile = {
      get question(): string {
        calls += 1;
        return "changes";
      },
    };
    expect(snapshotData({ outer: hostile }, 2)).toBe(UNREADABLE);
    expect(calls).toBe(0);
  });

  it("refuses a proxy whose traps throw as UNREADABLE", () => {
    const trap = new Proxy([], {
      getOwnPropertyDescriptor: (): never => {
        throw new Error("trap");
      },
    });
    expect(snapshotData(trap, 1)).toBe(UNREADABLE);
  });
});
