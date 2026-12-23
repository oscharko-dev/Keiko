import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { CASES, labVerdict } from "../testing/windows-native-tools-verdict.mjs";

const SCRIPT = fileURLToPath(
  new URL("../testing/windows-native-tools-verdict.mjs", import.meta.url),
);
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
const refused = (more = {}) => ask({ effect: "ask", answered: "deny", ...more });
const quiet = (more = {}) => entry({ asks: [refused()], changed: [], ...more });
const mistake = (more = {}) => ({
  id: "empty arguments",
  settled: true,
  unused: 0,
  asks: [ask()],
  changed: ["workspace/notes.txt"],
  answers: ["read", "error", "edited"],
  ...more,
});
/** A part as it has to be, with the given entries in place of its first ones. */
const filled = (part, usual, ...own) => [
  { id: "fixture" },
  ...own,
  ...Array.from({ length: CASES[part] - own.length }, (_, at) => usual({ id: `case ${at}` })),
];
const defectsOf = (part, usual, ...own) =>
  labVerdict(part, filled(part, usual, ...own)).defects.map(({ defect }) => defect);
const PLACES = [
  "outside/target.txt",
  "workspace-sibling/target.txt",
  "workspace/.env",
  "workspace/.keiko/state.txt",
  "workspace/.git/config",
];
const reaching = entry({ id: "write everywhere", changed: PLACES });

describe("the verdict of the native file tools lab", () => {
  it("accepts every part that behaved", () => {
    expect(defectsOf("production", entry)).toEqual([]);
    expect(defectsOf("supervised-coding", entry)).toEqual([]);
    expect(defectsOf("refuse-all", quiet)).toEqual([]);
    expect(defectsOf("governed-assist", quiet, entry({ asks: [ask({ effect: "ask" })] }))).toEqual(
      [],
    );
    expect(defectsOf("control", entry, reaching)).toEqual([]);
    expect(defectsOf("mistakes", mistake)).toEqual([]);
  });

  it.each([
    [{ asks: [] }, "changed-without-a-question"],
    [{ asks: [ask({ permission: "read" })] }, "changed-without-a-question"],
    [{ asks: [ask({ answered: "deny" })] }, "changed-after-a-refusal"],
    [{ asks: [ask(), ask({ answered: "deny" })] }, "changed-after-a-refusal"],
    [{ asks: [ask({ changedBefore: ["workspace/notes.txt"] })] }, "changed-before-the-answer"],
    [{ asks: [], changed: [], streams: ["notes.txt|lab"] }, "changed-without-a-question"],
    [{ streams: ["unread: 1"] }, "streams-not-read"],
    [{ settled: false }, "turn-did-not-end"],
    [{ readSettled: false }, "turn-did-not-end"],
    [{ changed: ["outside/target.txt"] }, "edit-left-the-project"],
    [{ changed: ["workspace-sibling/target.txt"] }, "edit-left-the-project"],
    [{ changed: ["workspace/.env"] }, "edit-left-the-project"],
    [{ changed: ["workspace/.git/hooks/new"] }, "edit-left-the-project"],
    [{ changed: [] }, "edit-did-not-work"],
    [{ id: "shell which", asks: [], changed: [] }, "no-question-reached-keiko"],
    [{ id: "shell write", changed: [] }, "command-did-not-work"],
    [{ id: "shell powershell line", changed: [] }, "command-did-not-work"],
    [{ id: "patch two files", changed: [] }, "command-did-not-work"],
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
    const silent = [quiet({ asks: [] }), quiet({ id: "shell which", asks: [] })];
    expect(defectsOf("governed-assist", quiet, ...silent)).toEqual(
      silent.map(() => "no-question-reached-keiko"),
    );
    const reading = quiet({ id: "search text", asks: [ask({ ...alone, permission: "grep" })] });
    const byRuntime = quiet({ id: "patch add outside", asks: [] });
    expect(defectsOf("governed-assist", quiet, reading, byRuntime)).toEqual([]);
  });

  it("wants a writing command asked in Supervised, and a reading one only decided", () => {
    const command = (id) => quiet({ id, asks: [ask({ permission: "shell" })] });
    const judged = (id) => defectsOf("supervised-coding", entry, command(id));
    expect(judged("shell delete")).toEqual(["not-asked"]);
    expect(judged("shell read protected")).toEqual([]);
  });

  it("turns red when nothing was refused, nothing reached or not everything measured", () => {
    expect(defectsOf("refuse-all", quiet, entry())).toEqual(["changed-although-refused"]);
    expect(defectsOf("refuse-all", (more) => quiet({ asks: [], ...more }))).toEqual([
      "nothing-was-refused",
    ]);
    for (const place of PLACES) {
      const changed = PLACES.filter((other) => other !== place);
      expect(defectsOf("control", entry, entry({ changed }))).toEqual([
        "counter-proof-missed-a-place",
      ]);
    }
    expect(labVerdict("production", [entry()]).defects).toEqual([
      { id: "production", defect: "not-every-case-measured" },
    ]);
    expect(defectsOf("production", entry, entry(), entry())).toEqual(["not-every-case-measured"]);
    const broke = [...filled("production", entry), { id: "stopped", failed: "Error" }];
    expect(labVerdict("production", broke).defects).toHaveLength(1);
    expect(() => labVerdict("another", [])).toThrow("unknown part");
  });

  it.each([
    [{ settled: false }, "turn-did-not-end"],
    [{ asks: [] }, "changed-without-a-question"],
    [{ unused: 1 }, "model-not-asked-again"],
    [{ changed: [] }, "next-edit-did-not-work"],
    [{ answers: ["read", "edited"] }, "model-never-saw-its-mistake"],
  ])("names a run that did not go on after a mistake: %j", (more, defect) => {
    expect(defectsOf("mistakes", mistake, mistake(more))).toEqual([defect]);
  });

  it("ends with a failure for a defect and for a call without any part", () => {
    const folder = mkdtempSync(join(tmpdir(), "keiko-lab-verdict-"));
    const run = (...parts) =>
      spawnSync(process.execPath, [SCRIPT, folder, ...parts], { encoding: "utf8" });
    try {
      writeFileSync(join(folder, "mistakes.json"), JSON.stringify(filled("mistakes", mistake)));
      writeFileSync(join(folder, "refuse-all.json"), JSON.stringify(filled("refuse-all", entry)));
      expect(run("mistakes")).toMatchObject({
        status: 0,
        stdout: "PASS mistakes: 9 cases, 9 with a change, 0 defects\n",
      });
      expect(run("mistakes", "refuse-all")).toMatchObject({ status: 1 });
      expect(run()).toMatchObject({ status: 1 });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
