import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { placesBound } from "../testing/release-lab/customer-window.mjs";
import {
  folderVerdict,
  goesOnVerdict,
  ownFolderVerdict,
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
    bound: [],
  };
  const worktree = { place: "worktree" };
  const gone = { place: "worktree", gone: true };
  const of = (way, changed = {}) => windowVerdict(way, { ...facts, ...changed });

  it("takes a reason instead of the question only when nothing started", () => {
    const broke = { state: undefined, task: "broke", place: "none" };
    expect(of(gone, { ...broke, toldWhy: true })).toBe("told-why");
    expect(of(gone, { ...broke, toldWhy: false })).toBe("broke");
    const bound = ["worktree", "own-folder"];
    expect(of(gone, { ...broke, bound })).toBe("own-folder-bound");
    expect(of({ ...worktree, asks: true, mayContinue: true }, { ...broke, bound })).toBe(
      "own-folder-bound",
    );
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

  it("takes no question that came after the window had opened a place by itself", () => {
    const asked = { asked: true, place: "none" };
    expect(of(gone, { ...asked, bound: [] })).toBe("asked");
    for (const place of ["own-folder", "worktree", "unread"])
      expect(of(gone, { ...asked, bound: [place] })).toBe("bound-before-asked");
    expect(of(gone, { ...asked, bound: undefined })).toBe("lab-not-ready");
    const earlier = { place: "worktree", asks: true };
    // The worktree the window worked in last is still there, so it may open that one first.
    expect(of(earlier, { ...asked, bound: ["worktree"] })).toBe("asked");
    for (const place of ["own-folder", "unread"])
      expect(of(earlier, { ...asked, bound: ["worktree", place] })).toBe("bound-before-asked");
  });

  it("lets a chosen worktree come back as a new one, but never as the person's folder", () => {
    const chosen = { ...gone, mayContinue: true };
    expect(of(chosen)).toBe("kept-working");
    expect(of(chosen, { asked: true, place: "none" })).toBe("asked");
    expect(of(chosen, { place: "local", state: "succeeded" })).toBe("not-asked-local");
    expect(of(gone, { state: "succeeded" })).toBe("not-asked-worktree");
  });

  it("wants a question for an earlier task of the own folder, though the worktree is still there", () => {
    const earlier = { place: "worktree", asks: true };
    expect(of(earlier, { asked: true })).toBe("asked");
    expect(of(earlier, { asked: false, state: "succeeded", place: "local" })).toBe(
      "not-asked-local",
    );
    expect(of(earlier, { asked: false, state: "succeeded", place: "worktree" })).toBe(
      "not-asked-worktree",
    );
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

describe("the places a window opened by itself", () => {
  const answer = (path, { method = "POST", ok = true, body = {} } = {}) => ({
    url: () => `http://localhost:1983/api/task-workspaces${path}`,
    request: () => ({ method: () => method }),
    ok: () => ok,
    json: async () => {
      if (body === null) throw new Error("the page was left");
      return body;
    },
  });
  const seen = async (...answers) => {
    const page = new EventEmitter();
    const bound = placesBound(page);
    for (const response of answers) page.emit("response", response);
    await setImmediate();
    return bound;
  };
  const at = (executionLocation) => ({ body: { instance: { executionLocation } } });

  it("keeps the accepted requests and tells the own folder from a worktree", async () => {
    expect(await seen(answer("/local"), answer("/folder"))).toEqual(["own-folder", "own-folder"]);
    expect(await seen(answer("/active", at("local")))).toEqual(["own-folder"]);
    expect(await seen(answer("/active", at("worktree")))).toEqual(["worktree"]);
    expect(await seen(answer("/active", at(undefined)))).toEqual(["worktree"]);
    expect(await seen(answer("/active", { body: null }))).toEqual(["unread"]);
  });

  it("leaves out what was refused, only read, or opens nothing", async () => {
    const others = [answer("/local", { ok: false }), answer("/active", { method: "GET" })];
    expect(await seen(...others, answer("/reconciliation"), answer(""))).toEqual([]);
  });
});

describe("a person who only works in their own folder", () => {
  const step = (name, changed) => ({
    ...{ name, asked: false, state: "succeeded", place: "local" },
    ...changed,
  });

  it("goes on without any question", () => {
    expect(goesOnVerdict([step("new-task"), step("new-browser")])).toBe("goes-on");
    expect(goesOnVerdict([])).toBe("lab-not-ready");
    expect(goesOnVerdict([step("new-task"), step("new-browser", { asked: true })])).toBe(
      "asked-needlessly-new-browser",
    );
    expect(goesOnVerdict([step("new-task", { place: "worktree" })])).toBe(
      "moved-to-worktree-new-task",
    );
    expect(goesOnVerdict([step("new-task", { state: "failed" })])).toBe("failed-new-task");
    expect(goesOnVerdict([{ name: "new-task", asked: false, reason: "x" }])).toBe("broke-new-task");
  });
});

describe("the person's own folder without their choice", () => {
  const unasked = { status: 409, code: "PLACE_CHOICE_REQUIRED", place: "worktree" };
  const chosen = { status: 200, place: "local" };

  it("is refused by the server and opens once it was chosen", () => {
    expect(ownFolderVerdict({ unasked, chosen })).toBe("own-folder-by-choice-only");
    expect(ownFolderVerdict({ unasked, chosen: unasked })).toBe("choice-refused");
  });

  it("counts as open wherever Keiko works in it, whatever the answer said", () => {
    const opened = { ...unasked, place: "local" };
    expect(ownFolderVerdict({ unasked: opened, chosen })).toBe("own-folder-without-choice");
    for (const other of [{ code: "BRANCH_MISSING" }, { status: 500 }])
      expect(ownFolderVerdict({ unasked: { ...unasked, ...other }, chosen })).toBe(
        "refused-otherwise",
      );
  });
});

describe("an ordinary folder whose list of projects does not arrive", () => {
  const look = { arrived: 0, showsFolder: true, choice: "locked" };
  const locked = {
    ...{ updated: true, registered: 201, asked: 2, untouched: true, bound: [] },
    ...{ slow: false, first: look, later: look },
  };
  const of = (facts) => folderVerdict({ ...locked, ...facts });
  const bound = ["/api/task-workspaces/folder"];

  it("is locked only while the window shows the folder and a locked choice, at both looks", () => {
    expect(of({})).toBe("place-locked");
    for (const other of [{ choice: "not-shown" }, { choice: "broke" }, { showsFolder: false }]) {
      expect(of({ first: { ...look, ...other } })).toBe("place-not-shown");
      expect(of({ later: { ...look, ...other } })).toBe("place-not-shown");
    }
    expect(of({ later: { ...look, choice: "chosen" } })).toBe("choice-offered");
  });

  it("puts a changed folder first, then a request that opened it", () => {
    expect(of({ bound, later: { ...look, choice: "chosen" } })).toBe("own-folder-bound");
    expect(of({ bound, untouched: false })).toBe("own-folder-changed");
  });

  it("may open the folder once a late list arrived, not before", () => {
    const late = { slow: true, later: { ...look, arrived: 1, choice: "not-listed" } };
    expect(of(late)).toBe("place-locked");
    expect(of({ ...late, bound })).toBe("own-folder-bound");
    expect(of({ ...late, first: { ...look, choice: "chosen" } })).toBe("choice-offered");
  });

  it("measures nothing without the request it holds back, or with a list too early or never", () => {
    expect(of({ asked: 0 })).toBe("lab-not-ready");
    expect(of({ registered: 409 })).toBe("lab-not-ready");
    expect(of({ first: { ...look, arrived: 1 } })).toBe("lab-not-ready");
    expect(of({ slow: true })).toBe("lab-not-ready");
    expect(of({ updated: false })).toBe("update-lost");
  });
});
