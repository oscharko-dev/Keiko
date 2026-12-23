import { describe, expect, it } from "vitest";
import { firstLocalDefect, LOCAL_WAYS } from "../testing/release-lab/customer-first-local.mjs";
import { BREAKS } from "../testing/release-lab/customer-run-recovery.mjs";

const good = {
  ...{ place: "Local", state: "succeeded", check: "completed" },
  ...{ changed: true, ownKept: true, branchKept: true },
};

describe("a person's first task in the preselected folder", () => {
  it("covers every kind of project with and without approvals in between", () => {
    expect(BREAKS["first-local"]).toBe(LOCAL_WAYS);
    expect(LOCAL_WAYS).toHaveLength(10);
    expect(new Set(LOCAL_WAYS.map(({ name }) => name)).size).toBe(10);
  });

  it("asks for changed files in the person's folder and a finished run", () => {
    expect(firstLocalDefect(good)).toBeUndefined();
    const untested = { ...good, state: "failed", failureCode: "verification-not-evidenced" };
    expect(firstLocalDefect(untested)).toBe("run-verification-not-evidenced");
    expect(firstLocalDefect({ ...good, state: "failed" })).toBe("run-failed");
    expect(firstLocalDefect({ ...good, changed: false })).toBe("files-not-changed");
    const refused = { ...good, refused: "no start" };
    expect(firstLocalDefect({ ...refused, shownRefused: true })).toBe("start-refused");
    expect(firstLocalDefect({ ...refused, shownRefused: false })).toBe("not-measured");
    expect(firstLocalDefect({ ...good, check: "failed" })).toBe("check-not-run");
    expect(firstLocalDefect({ ...good, branchKept: false })).toBe("branch-changed");
    expect(firstLocalDefect({ ...good, place: "New local worktree" })).toBe(
      "local-not-preselected",
    );
    expect(firstLocalDefect({ ...good, ownKept: false })).toBe("own-change-lost");
  });
});
