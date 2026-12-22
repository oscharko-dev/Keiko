import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addParts,
  changedParts,
  editStoppedHalfway,
  halfwayEditPlan,
  halfwayVerdict,
  originalExists,
  readFirstPlan,
  typeIntoFirst,
  worstHalfway,
} from "../testing/release-lab/customer-halfway-edit.mjs";
import { refusedEditReason } from "../testing/release-lab/customer-workbench.mjs";

describe("an edit of several files that stops halfway", () => {
  let root;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "keiko-halfway-"));
    execFileSync("git", ["init", "--quiet", root]);
    addParts(root);
    typeIntoFirst(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const asked = () => JSON.parse(halfwayEditPlan(root).next(undefined).arguments).changeset;

  it("asks for one edit of every part, the typed one first, each as it stands on the disk", () => {
    const { edits, files } = asked();
    expect(edits).toHaveLength(20);
    expect(files.map(({ file }) => file)).toEqual(edits.map(({ file }) => file));
    for (const { file, oldString } of edits) {
      expect(readFileSync(join(root, file), "utf8").split(oldString)).toHaveLength(2);
    }
    expect(readFileSync(join(root, edits[0].file), "utf8")).toContain("Typed by the person");
    expect(changedParts(root)).toEqual([]);
  });

  it("finds the typed text under any name, but not inside Git", () => {
    const [{ file }] = asked().edits;
    expect(originalExists(root)).toBe(true);
    renameSync(join(root, file), join(root, "src", ".keiko-remove.1.tmp"));
    writeFileSync(join(root, file), "the text of the edit");
    expect(originalExists(root)).toBe(true);
    expect(changedParts(root)).toEqual([0]);
    mkdirSync(join(root, ".git", "kept"));
    renameSync(join(root, "src", ".keiko-remove.1.tmp"), join(root, ".git", "kept", "one"));
    expect(originalExists(root)).toBe(false);
  });

  it("notes the answers and ends the run after them", () => {
    const edit = halfwayEditPlan(root);
    edit.next(undefined);
    expect(edit.next({ status: "failed", reasonCode: "EDIT_ROLLBACK_INCOMPLETE" })).toBeUndefined();
    expect(edit.outcome).toEqual({ status: "failed", reason: "EDIT_ROLLBACK_INCOMPLETE" });
    const read = readFirstPlan();
    expect(read.next(undefined).name).toBe("keiko_workspace_read");
    expect(read.next({ status: "denied" })).toBeUndefined();
    expect(read.outcome).toEqual({ read: false });
  });

  const SAID = "EDIT_ROLLBACK_INCOMPLETE";
  const LOST_AT_ONCE = "original-lost-after-the-run";
  const kept = {
    caught: true,
    outcome: { status: "failed", reason: "EDIT_ROLLBACK_INCOMPLETE" },
    exists: { afterRun: true, afterRestart: true, afterRead: true },
    changed: [0],
    read: true,
  };
  const failed = (reason) => ({ status: "failed", reason });
  const without = (moment) => ({ exists: { ...kept.exists, [moment]: false } });
  it.each([
    ["the original kept beside it", {}, undefined],
    ["a file put back after all", { changed: [], outcome: failed("EDIT_BUSY") }, undefined],
    ["a first file nobody caught", { caught: false }, "not-measured"],
    [
      "an edit nobody hindered",
      { caught: false, outcome: { status: "completed" }, ...without("afterRun") },
      "not-measured",
    ],
    ["a lost text nobody caught", { caught: false, ...without("afterRun") }, LOST_AT_ONCE],
    ["a run without an answer", { outcome: undefined }, "answer-not-measured"],
    ["the log for a run that ended first", { outcome: undefined, refusal: SAID }, undefined],
    ["a lost text without an answer", { outcome: undefined, ...without("afterRun") }, LOST_AT_ONCE],
    ["an original gone after the run", without("afterRun"), "original-lost-after-the-run"],
    ["one gone after a restart", without("afterRestart"), "original-lost-after-a-restart"],
    ["one gone after a read", without("afterRead"), "original-lost-after-a-read"],
    ["a refused edit called done", { outcome: { status: "completed" } }, "reported-as-done"],
    ["free files left changed", { changed: [0, 3] }, "others-not-put-back"],
    ["damage without a word", { outcome: failed("EDIT_BUSY") }, "damage-not-reported"],
    ["damage claimed for whole files", { changed: [] }, "wrong-reason"],
    ["a read that failed", { read: false }, "read-not-measured"],
  ])("judges %s", (_name, facts, verdict) => {
    expect(halfwayVerdict({ ...kept, ...facts })).toBe(verdict);
  });

  it("reads the reason of the last refused edit of a run from the log", () => {
    const line = (correlationId, reasonCode) => ({
      ...{ op: "coding-runtime.edit.refused", correlationId, extra: { reasonCode } },
    });
    const lines = [line("run-1", "FIRST"), line("run-1", SAID), line("run-2", "OTHER")];
    expect(refusedEditReason(lines, "run-1")).toBe(SAID);
    expect(refusedEditReason(lines, "run-3")).toBeUndefined();
  });

  it("reports a text that a broken run lost", async () => {
    const parent = join(root, "projects");
    mkdirSync(parent);
    let caught = true;
    const bench = {
      local: async (project) => project,
      worktree: async (project) => project,
      wait: async () => undefined,
      holdOpen: async () => ({ release: async () => true }),
      catchChanged: async () => ({ release: async () => caught }),
      run: async (project) => {
        writeFileSync(join(project, "src", "part-10.js"), "the text of the edit");
        throw new Error("the server is gone");
      },
    };
    const lost = `file-halfway-local-${LOST_AT_ONCE}`;
    await expect(editStoppedHalfway(bench, parent)).resolves.toBe(lost);
    caught = false;
    rmSync(parent, { recursive: true });
    mkdirSync(parent);
    await expect(editStoppedHalfway(bench, parent)).resolves.toBe(
      "file-halfway-local-not-measured",
    );
  });

  it("names a lost text before anything else, and what nobody measured last", () => {
    const found = { local: "not-measured", worktree: "wrong-reason" };
    expect(worstHalfway(found)).toBe("file-worktree-wrong-reason");
    expect(worstHalfway({ ...found, third: LOST_AT_ONCE })).toBe(`file-third-${LOST_AT_ONCE}`);
    expect(worstHalfway({ local: "not-measured", worktree: undefined })).toBe(
      "file-local-not-measured",
    );
    expect(worstHalfway({ local: undefined })).toBeUndefined();
  });
});
