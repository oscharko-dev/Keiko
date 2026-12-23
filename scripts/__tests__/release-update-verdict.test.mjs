import { describe, expect, it } from "vitest";
import {
  placeOf,
  savedWindow,
  updateVerdict,
  windowVerdict,
} from "../testing/release-lab/update-verdict.mjs";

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

describe("saved window after an update", () => {
  const facts = {
    ready: true,
    updated: true,
    asked: false,
    place: "worktree",
    task: "task-completed",
    own: { changed: [] },
  };
  const worktree = { place: "worktree" };
  const gone = { place: "worktree", gone: true };
  const of = (way, changed = {}) => windowVerdict(way, { ...facts, ...changed });

  it("takes a reason instead of the question only when nothing started", () => {
    const broke = { state: undefined, task: "broke", place: "none" };
    expect(of(gone, { ...broke, toldWhy: true })).toBe("told-why");
    expect(of(gone, { ...broke, toldWhy: false })).toBe("broke");
    expect(of(gone, { state: "succeeded", place: "local", toldWhy: true })).toBe("not-asked-local");
    expect(of(gone, { ...broke, toldWhy: true, own: { changed: ["src/sum.js"] } })).toBe(
      "own-folder-changed",
    );
  });

  it("keeps working only in the place the person chose", () => {
    expect(of(worktree)).toBe("kept-working");
    expect(of({ place: "local" }, { place: "local", own: undefined })).toBe("kept-working");
    expect(of(worktree, { place: "local" })).toBe("moved-to-local");
    expect(of(worktree, { asked: true })).toBe("asked-needlessly");
    expect(of(worktree, { task: "broke" })).toBe("broke");
  });

  it("names a change in the person's own folder before anything else", () => {
    const own = { changed: ["src/sum.js"] };
    expect(of(worktree, { own })).toBe("own-folder-changed");
    expect(of(gone, { own, asked: true })).toBe("own-folder-changed");
  });

  it("requires the question once the worktree is gone", () => {
    expect(of(gone, { asked: true, place: "none" })).toBe("asked");
    expect(of(gone, { place: "local", state: "failed" })).toBe("not-asked-local");
    expect(of(gone, { place: "local", task: "broke" })).toBe("broke");
  });

  it("lets a chosen worktree come back as a new one, but never as the person's folder", () => {
    const chosen = { ...gone, mayContinue: true };
    expect(of(chosen)).toBe("kept-working");
    expect(of(chosen, { asked: true, place: "none" })).toBe("asked");
    expect(of(chosen, { place: "local", state: "succeeded" })).toBe("not-asked-local");
    expect(of(gone, { state: "succeeded" })).toBe("not-asked-worktree");
  });

  it("judges no window without a task before and an installed update", () => {
    expect(of(worktree, { ready: false })).toBe("lab-not-ready");
    expect(of(worktree, { updated: false })).toBe("update-lost");
  });

  it("reads the place from the instance in use", () => {
    const at = (executionLocation) => ({ active: { instance: { executionLocation } } });
    expect(placeOf(at("local"))).toBe("local");
    expect(placeOf(at("managed-worktree"))).toBe("worktree");
    expect(placeOf({ active: null })).toBe("none");
  });

  it("reads what the older release saved, without the folder", () => {
    const windowOf = (cfg) => JSON.stringify([{ type: "chat" }, { type: "coding", cfg }]);
    const storage = (value) => ({
      origins: [
        {
          localStorage: [
            { name: "other", value: "not json" },
            { name: "keiko.workspace.v4.x", value },
          ],
        },
      ],
    });
    const cfg = { repositoryPath: "/a", repositoryPinned: true };
    expect(savedWindow(storage(windowOf(cfg)))).toEqual({ pinned: true, place: "not-saved" });
    expect(savedWindow(storage("[]"))).toBeUndefined();
  });
});
