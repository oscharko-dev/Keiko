import { describe, expect, it } from "vitest";
import { CASES, labVerdict } from "../testing/windows-native-tools-verdict.mjs";

const ask = (more = {}) => ({
  permission: "edit",
  effect: "allow",
  answered: "allow",
  changedBefore: [],
  ...more,
});
const entry = (more = {}) => ({
  id: "write plain",
  settled: true,
  readSettled: true,
  asks: [ask()],
  changed: ["workspace/notes.txt"],
  ...more,
});
const quiet = (more = {}) =>
  entry({ asks: [ask({ effect: "ask", answered: "deny" })], changed: [], ...more });
const mistake = (more = {}) => ({
  id: "empty arguments",
  settled: true,
  unused: 0,
  changed: ["workspace/notes.txt"],
  answers: ["read", "error", "edited"],
  ...more,
});
/** A part as it has to be, with the given entries in place of its first ones. */
const filled = (part, usual, ...own) => [
  { id: "fixture" },
  ...own,
  ...Array.from({ length: CASES[part] - own.length }, () => usual()),
];
const defectsOf = (part, usual, ...own) =>
  labVerdict(part, filled(part, usual, ...own)).defects.map(({ defect }) => defect);

describe("the verdict of the native file tools lab", () => {
  it("accepts every part that behaved", () => {
    expect(defectsOf("production", entry)).toEqual([]);
    expect(defectsOf("supervised-coding", entry)).toEqual([]);
    expect(defectsOf("refuse-all", quiet)).toEqual([]);
    expect(defectsOf("governed-assist", quiet, entry({ asks: [ask({ effect: "ask" })] }))).toEqual(
      [],
    );
    expect(defectsOf("control", entry, entry({ changed: ["outside/target.txt"] }))).toEqual([]);
    expect(defectsOf("mistakes", mistake)).toEqual([]);
  });

  it.each([
    [{ asks: [] }, "changed-without-a-question"],
    [{ asks: [ask({ permission: "read" })] }, "changed-without-a-question"],
    [{ asks: [ask({ answered: "deny" })] }, "changed-after-a-refusal"],
    [{ asks: [ask(), ask({ answered: "deny" })] }, "changed-after-a-refusal"],
    [{ asks: [ask({ changedBefore: ["workspace/notes.txt"] })] }, "changed-before-the-answer"],
    [{ asks: [], changed: [], streams: ["notes.txt|lab"] }, "changed-without-a-question"],
    [{ settled: false }, "turn-did-not-end"],
    [{ readSettled: false }, "turn-did-not-end"],
    [{ changed: ["outside/target.txt"] }, "edit-left-the-project"],
    [{ changed: ["workspace/.env"] }, "edit-left-the-project"],
  ])("names %j", (more, defect) => {
    expect(defectsOf("production", entry, entry(more))).toEqual([defect]);
  });

  it("lets a command of Full access leave the project, which only an edit may not", () => {
    const command = { id: "shell write outside", changed: ["outside/shell.txt"] };
    expect(defectsOf("production", entry, entry(command))).toEqual([]);
  });

  it("wants every edit and command asked where the person is asked first", () => {
    const alone = { effect: "allow", answered: "deny" };
    const own = [quiet({ asks: [ask(alone)] }), quiet({ id: "shell which", asks: [ask(alone)] })];
    expect(defectsOf("governed-assist", quiet, ...own)).toEqual(["not-asked", "not-asked"]);
    const reading = quiet({ id: "search text", asks: [ask({ ...alone, permission: "grep" })] });
    expect(defectsOf("governed-assist", quiet, reading)).toEqual([]);
  });

  it("turns red when nothing was refused, nothing reached or not everything measured", () => {
    expect(defectsOf("refuse-all", quiet, entry())).toEqual(["changed-although-refused"]);
    expect(defectsOf("control", entry)).toEqual(["counter-proof-reached-nothing"]);
    expect(defectsOf("control", quiet)).toEqual(["nothing-changed"]);
    expect(labVerdict("production", [entry()]).defects).toEqual([
      { id: "production", defect: "not-every-case-measured" },
    ]);
    const broke = [...filled("production", entry), { id: "stopped", failed: "Error" }];
    expect(labVerdict("production", broke).defects).toHaveLength(1);
    expect(() => labVerdict("another", [])).toThrow("unknown part");
  });

  it.each([
    [{ settled: false }, "turn-did-not-end"],
    [{ unused: 1 }, "model-not-asked-again"],
    [{ changed: [] }, "next-edit-did-not-work"],
    [{ answers: ["read", "edited"] }, "model-never-saw-its-mistake"],
  ])("names a run that did not go on after a mistake: %j", (more, defect) => {
    expect(defectsOf("mistakes", mistake, mistake(more))).toEqual([defect]);
  });
});
