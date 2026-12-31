import { afterEach, describe, expect, it } from "vitest";
import { duringDataUpgrade, setDataUpgradeObserver } from "./data-upgrade-notice.js";

afterEach(() => { setDataUpgradeObserver(undefined); });

describe("the notice around an upgrade of stored data", () => {
  it("tells the registered observer when the upgrade begins and ends, also when it fails", () => {
    const seen: string[] = [];
    setDataUpgradeObserver(() => {
      seen.push("begins");
      return (): void => void seen.push("ended");
    });
    expect(duringDataUpgrade(() => seen.push("works"))).toBe(2);
    expect(() =>
      duringDataUpgrade(() => {
        throw new Error("disk full");
      }),
    ).toThrow("disk full");
    expect(seen).toEqual(["begins", "works", "ended", "begins", "ended"]);
  });

  it("runs the upgrade without an observer", () => {
    expect(duringDataUpgrade(() => 7)).toBe(7);
  });
});
