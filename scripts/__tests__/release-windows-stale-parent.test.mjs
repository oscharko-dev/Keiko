import { describe, expect, it } from "vitest";
import { describeEnd } from "../testing/release-lab/windows-stale-parent.mjs";

const older = { pid: 40, parent: 901, created: "100", name: "PING.EXE" };
const holder = { pid: 901, parent: 7, created: "300", name: "PING.EXE" };

describe("a program with the reused number of its ended parent", () => {
  it("says whether the older one survived the end of the new one", () => {
    const before = [older, holder];
    expect(describeEnd(before, [older], 901, older)).toEqual({
      ...{ measured: true, holderEnded: true, olderSurvived: true },
    });
    expect(describeEnd(before, [], 901, older).olderSurvived).toBe(false);
  });

  it("does not take another program with the old number for the same one", () => {
    const reused = { ...older, created: "400" };
    expect(describeEnd([older, holder], [reused], 901, older).olderSurvived).toBe(false);
  });

  it("measures nothing without both programs or with a real child", () => {
    expect(describeEnd([older], [], 901, older)).toEqual({ measured: false });
    expect(describeEnd([holder], [], 901, older)).toEqual({ measured: false });
    const child = { ...older, created: "500" };
    expect(describeEnd([child, holder], [], 901, child).measured).toBe(false);
  });
});
