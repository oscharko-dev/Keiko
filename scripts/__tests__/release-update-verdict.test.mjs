import { describe, expect, it } from "vitest";
import { updateVerdict } from "../testing/release-lab/update-verdict.mjs";

const keptBefore = { chat: true, message: true, setting: true, tasks: 1 };
const after = { runsNewVersion: true, kept: keptBefore, newTask: "succeeded" };
const update = { installed: "1.7.2" };
const verdict = (way, facts) =>
  updateVerdict(way, { taskBefore: "succeeded", keptBefore, update, after, ...facts }, "1.7.2");

describe("measured update verdict", () => {
  it("calls an update complete only when nothing was lost", () => {
    expect(verdict("stopped", {})).toBe("updated");
    for (const lost of [{ chat: false }, { message: false }, { setting: false }, { tasks: 0 }]) {
      const kept = { ...keptBefore, ...lost };
      expect(verdict("stopped", { after: { ...after, kept } })).toBe("updated-with-loss");
    }
    expect(verdict("stopped", { after: { ...after, newTask: "failed" } })).toBe(
      "updated-with-loss",
    );
    expect(verdict("running-task", {})).toBe("updated-with-loss");
    expect(verdict("stopped", { after: { runsNewVersion: true } })).toBe("updated-with-loss");
  });

  it("measures no update on a machine whose tasks already failed", () => {
    expect(verdict("stopped", { taskBefore: "failed" })).toBe("lab-not-ready");
    expect(verdict("stopped", { taskBefore: undefined })).toBe("lab-not-ready");
  });

  it("names a lost update and an old server that kept running", () => {
    expect(verdict("running", { update: { installed: "1.7.1" } })).toBe("update-lost");
    expect(verdict("running", { after: { ...after, runsNewVersion: false } })).toBe(
      "restart-failed",
    );
  });

  it("names a new version that starts but does not work", () => {
    const broken = { runsNewVersion: true, brokenAfterStart: "HTTP 500" };
    expect(verdict("stopped", { after: broken })).toBe("broken-after-update");
  });

  it.each([
    ["not-interrupted", { interrupted: false, exit: 0, keikoStarts: "ok" }],
    ["not-interrupted", { interrupted: true, exit: 0, keikoStarts: "ok" }],
    ["broken-until-repeated", { interrupted: true, exit: 1, keikoStarts: "module not found" }],
    ["updated", { interrupted: true, exit: 1, keikoStarts: "ok" }],
  ])("answers %s for an interruption of %o", (expected, interruption) => {
    expect(verdict("killed", { update: { ...update, interruption } })).toBe(expected);
  });

  it("never counts the lab's own catalog entry as the published behaviour", () => {
    expect(verdict("in-app", {})).toBe("update-refused");
    const allowed = {
      ...update,
      sessionPhase: "restart-required",
      asPublished: { offered: "1.7.2" },
    };
    expect(verdict("in-app", { update: allowed })).toBe("updated-with-added-entry");
  });
});
