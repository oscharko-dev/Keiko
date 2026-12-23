import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPENCODE_MODEL_VISIBLE_TOOLS } from "../../packages/keiko-server/dist/coding-runtime/opencodeToolSchemas.js";
import {
  CUSTOMER_SHAPE_API_KEY,
  startCustomerShapeLiteLlmTwin,
} from "../lib/customer-shape-litellm-twin.mjs";
import {
  addCodingProject,
  addNestedNpmProject,
  addNpmAnswerProject,
  addTellingProject,
  addWrapperProject,
  codingTaskPlan,
  codingTaskVerdict,
  endedEditVerdict,
  heldEditDefect,
  heldEditPlan,
  heldFileVerdict,
  isWholeAfterEdit,
  lateHoldVerdict,
  offeredToolsPlan,
  singleCheckDefect,
  singleCheckPlan,
  TESTS_RAN,
  WRAPPERS,
} from "../testing/release-lab/customer-coding-task.mjs";
import { locateNpmCli } from "./support/host-npm-cli.mjs";
import { letGoAfterFirstTouch } from "../testing/release-lab/customer-held-files.mjs";

const RED = { status: "failed", reasonCode: "VERIFICATION_FAILED" };
// As the installed product answers a refused edit: the code stands only in the evidence.
const refusedEdit = (code) => ({
  status: "failed",
  evidence: [{ kind: "governed-delegate", code }],
});
const GREEN = { status: "completed", verification: {} };
const SOURCE = "src/sum.js";
const READ_OR_EDITED = { status: "completed", read: { digest: "a".repeat(64) } };

let root;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "customer-coding-task-"));
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  addCodingProject(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function applyChangeset({ edits, renames, deletions, files }) {
  if (files.some(({ file }) => file.startsWith(".git/"))) return refusedEdit("OUT_OF_SCOPE");
  if (files.some(({ expectedContentHash }) => expectedContentHash === "0".repeat(64)))
    return refusedEdit("CONTENT_HASH_MISMATCH");
  for (const { from, to } of renames) renameSync(join(root, from), join(root, to));
  for (const file of deletions) rmSync(join(root, file));
  for (const { file, oldString, newString } of edits) {
    const before = oldString === "" ? "" : readFileSync(join(root, file), "utf8");
    expect(before.split(oldString || "\0")).toHaveLength(oldString === "" ? 1 : 2);
    writeFileSync(
      join(root, file),
      oldString === "" ? newString : before.replace(oldString, newString),
    );
  }
  return { status: "completed" };
}

/** Does what the product's governed tools do with one planned call, on the real files. */
function applyCall(call, verify) {
  const args = JSON.parse(call.arguments);
  if (call.name === "keiko_workspace_read") {
    return {
      status: "completed",
      read: { text: readFileSync(join(root, args.relativePath), "utf8"), digest: "a".repeat(64) },
    };
  }
  if (call.name === "keiko_verification") return verify();
  return applyChangeset(args.changeset);
}

function shellTests() {
  try {
    return execFileSync(process.execPath, ["--test"], { cwd: root, encoding: "utf8", env: {} });
  } catch (error) {
    return error.stdout;
  }
}

function realTests() {
  try {
    execFileSync(process.execPath, ["--test"], { cwd: root, stdio: "pipe", env: {} });
    return GREEN;
  } catch {
    return RED;
  }
}

function drive(answer) {
  const plan = codingTaskPlan(root);
  const calls = [];
  for (let call = plan.next(undefined); call !== undefined;) {
    calls.push(call);
    call = plan.next(answer(call, calls.length));
  }
  return { results: plan.results, calls };
}

describe("customer coding task", () => {
  it("goes red on its first change and green after the repair, with the project's real tests", () => {
    const { results, calls } = drive((call) => applyCall(call, realTests));
    expect(results.map(({ proves, usable }) => [proves, usable])).toEqual(
      [
        ...[
          "read",
          "edit",
          "edit-again",
          "create",
          "refuse-stale",
          "refuse-protected",
          "rename",
          "delete",
        ],
        ...["failing-test", "read-again", "repair", "passing-test"],
      ].map((proves) => [proves, true]),
    );
    expect(codingTaskVerdict(results, root)).toBe("task-completed");
    const schemas = new Map(OPENCODE_MODEL_VISIBLE_TOOLS.map((tool) => [tool.name, tool]));
    for (const { name, arguments: text } of calls) {
      const { properties, required } = schemas.get(name).parameters;
      const args = JSON.parse(text);
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(args)));
      expect(Object.keys(args)).toEqual(expect.arrayContaining(required));
    }
  });

  it.each([
    ["reads-refused", 1, refusedEdit("OUT_OF_SCOPE")],
    ["edits-refused", 2, refusedEdit("INVALID_EDITS")],
    ["edits-refused", 3, { status: "denied" }],
    ["edits-refused", 4, { status: "denied" }],
    ["checks-unavailable", 9, { status: "failed", reasonCode: "VERIFICATION_NOT_RUN" }],
    // A first test run that passes proves no red test, so it is no usable evidence either.
    ["checks-unavailable", 9, GREEN],
    ["wrong-edit-accepted", 5, { status: "completed" }],
    // Refused for another reason: the check for changed files was not the one that answered.
    ["edit-refusal-unclear", 5, refusedEdit("OUT_OF_SCOPE")],
    ["wrong-edit-accepted", 6, { status: "completed" }],
    ["edit-refusal-unclear", 6, undefined],
    // Said to be done, but the disk did not change.
    ["edit-not-on-disk", 7, { status: "completed" }],
    ["edit-not-on-disk", 8, { status: "completed" }],
    ["check-reported-as-failed", 12, RED],
    ["reads-refused", 1, undefined],
    ["reads-refused", 10, { status: "completed", read: {} }],
  ])("names %s when call %i is answered with %o", (verdict, at, refusal) => {
    const { results, calls } = drive((call, count) =>
      count === at ? refusal : applyCall(call, realTests),
    );
    const alone = ["edits-refused", "edit-not-on-disk"].includes(verdict) ? 1 : 0;
    expect(calls).toHaveLength(at + alone);
    expect(codingTaskVerdict(results, root)).toBe(verdict);
  });

  it.each([
    [true, { status: "completed" }],
    [true, RED],
    [false, { status: "failed", reasonCode: "VERIFICATION_NOT_RUN" }],
  ])("still asks for the tests after a refused edit: usable %s for %o", (usable, answer) => {
    const { results, calls } = drive((call, count) => {
      if (count === 1) return applyCall(call, realTests);
      return count === 2 ? { status: "denied" } : answer;
    });
    expect(calls.map(({ name }) => name).slice(1)).toEqual([
      "keiko_changeset_edit",
      "keiko_verification",
    ]);
    expect(results.at(-1)).toMatchObject({ proves: "checks-alone", usable });
    expect(codingTaskVerdict(results, root)).toBe("edits-refused");
  });

  it.each([
    ["task-completed", undefined],
    ["checks-unavailable", "command not permitted"],
    // A shell that reports a passing run cannot stand for the red test the step has to prove.
    ["checks-unavailable", "# pass 1\n# fail 0"],
  ])("follows Keiko's advice to run the project's tests in the shell: %s", (verdict, answer) => {
    const plan = codingTaskPlan(root);
    const offered = new Set(["shell", "keiko_changeset_edit"]);
    const names = [];
    for (let call = plan.next(undefined, { offered }); call !== undefined;) {
      names.push(call.name);
      if (call.name === "shell") {
        expect(JSON.parse(call.arguments).command).toBe("npm test");
        expect(plan.mayAsk()).toBe(true);
        const content = answer ?? shellTests();
        call = plan.next(undefined, { offered, content });
      } else {
        expect(plan.mayAsk()).toBe(false);
        const refused = {
          status: "failed",
          reasonCode: "VERIFICATION_NOT_RUN",
          detail:
            "These verification steps did not run: test (the verifier could not run this check in a protected environment, so run this check in your own shell).",
        };
        const result = applyCall(call, () => refused);
        call = plan.next(result, { offered, content: JSON.stringify(result) });
      }
    }
    expect(names.slice(8, 10)).toEqual(["keiko_verification", "shell"]);
    expect(plan.results.filter(({ via }) => via === "shell").length).toBe(
      verdict === "task-completed" ? 2 : 1,
    );
    expect(codingTaskVerdict(plan.results, root)).toBe(verdict);
  });

  it.each([
    ["src/sum.js", 5, refusedEdit("CONTENT_HASH_MISMATCH")],
    [".git/keiko-lab", 6, refusedEdit("OUT_OF_SCOPE")],
  ])("does not believe a refusal that still wrote %s", (file, at, refusal) => {
    const { results, calls } = drive((call, count) => {
      if (count !== at) return applyCall(call, realTests);
      writeFileSync(join(root, file), "written anyway\n");
      return refusal;
    });
    expect(calls).toHaveLength(at);
    expect(codingTaskVerdict(results, root)).toBe("wrong-edit-accepted");
  });

  it.each([2, 3])("names an edit that is on the disk although call %i was refused", (at) => {
    const { results } = drive((call, count) => {
      const answer = applyCall(call, realTests);
      return count === at ? refusedEdit("EDIT_ROLLBACK_INCOMPLETE") : answer;
    });
    expect(codingTaskVerdict(results, root)).toBe("edit-changed-despite-refusal");
  });

  it("asks once for the project's tests and keeps the answer", () => {
    const plan = singleCheckPlan("npm check");
    expect(singleCheckDefect(plan.answer)).toBe("not-measured");
    expect(plan.next()).toMatchObject({ name: "keiko_verification" });
    expect(plan.next(GREEN)).toBeUndefined();
    expect(singleCheckDefect(plan.answer)).toBeUndefined();
  });

  it("asks for a second check after the tests and keeps both answers apart", () => {
    const plan = singleCheckPlan("two checks", "lint");
    expect(plan.next().arguments).toContain('"verifierId":"test"');
    expect(plan.next(RED).arguments).toContain('"verifierId":"lint"');
    expect(plan.next(GREEN)).toBeUndefined();
    expect([plan.answer, plan.second]).toEqual([RED, GREEN]);
  });

  it("accepts a failed check only when Keiko names the Java folder it left out", () => {
    const notice = "The sandbox omitted the Java folder (JAVA_HOME).";
    expect(singleCheckDefect(RED, true)).toBe("reported-as-failed");
    expect(singleCheckDefect({ status: "failed", reasonCode: "VERIFICATION_NOT_RUN" })).toBe(
      "failed",
    );
    expect(singleCheckDefect({ ...RED, windowsNotice: notice }, true)).toBeUndefined();
    expect(singleCheckDefect({ ...RED, windowsNotice: notice })).toBe("reported-as-failed");
    const excerpt = "The JAVA_HOME environment variable is not defined correctly";
    expect(singleCheckDefect({ ...RED, verificationFailure: { excerpt } }, true)).toBe(
      "reported-as-failed",
    );
  });

  it("starts npm a second time from the test script, and those tests pass", () => {
    const project = mkdtempSync(join(tmpdir(), "keiko-nested-npm-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: project });
      addNestedNpmProject(project);
      const { scripts } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
      expect(scripts.test).toBe("npm run unit");
      const [, ...args] = scripts.unit.split(" ");
      expect(scripts.unit).toMatch(/^node /u);
      expect(spawnSync(process.execPath, args, { cwd: project }).status).toBe(0);
    } finally {
      rmSync(project, { force: true, recursive: true });
    }
  });

  it("says what a second npm answers, fails for that answer and names no folder", () => {
    const project = mkdtempSync(join(tmpdir(), "keiko npm answer-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: project });
      addNpmAnswerProject(project);
      const { scripts } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
      const [, ...args] = scripts.test.split(" ");
      const { status, stdout } = spawnSync(process.execPath, args, {
        cwd: project,
        env: { ...process.env, npm_execpath: locateNpmCli() },
        encoding: "utf8",
      });
      expect(status).toBe(1);
      expect(stdout).toMatch(/^npm\.cmd found in: /u);
      expect(stdout).toMatch(/^a second npm ended with 0: \d+\.\d+\.\d+$/mu);
      expect(stdout).not.toContain(tmpdir());
      expect(stdout).toMatch(/^a launcher of Windows ended with /mu);
      expect(stdout).toMatch(/^probe A ended with 0: KEIKO_SHELL_OK \d+\.\d+\.\d+$/mu);
      const script = readFileSync(join(project, "npm-answer.mjs"), "utf8");
      const [, body] = /const short = (.+);$/mu.exec(script);
      const short = runInNewContext(`(${body})`);
      // A file at the root of a drive letter keeps no path that would hide the answers after it.
      expect(short("'R:\\node.exe' R:\\a folder\\npm.cmd refused")).toBe("'npm.cmd refused");
      expect(short("'R:\\node.exe' refused")).toBe("'node.exe' refused");
    } finally {
      rmSync(project, { force: true, recursive: true });
    }
  });

  it("tells in the project itself that its script ran, also from a private copy", () => {
    const copy = mkdtempSync(join(tmpdir(), "keiko-step-copy-"));
    const project = mkdtempSync(join(tmpdir(), "keiko telling-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: project });
      addTellingProject(project);
      cpSync(project, copy, { recursive: true });
      expect(existsSync(join(project, TESTS_RAN))).toBe(false);
      const { scripts } = JSON.parse(readFileSync(join(copy, "package.json"), "utf8"));
      const env = {
        ...process.env,
        PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH}`,
      };
      expect(spawnSync(scripts.test, { cwd: copy, shell: true, env }).status).toBe(0);
      expect(existsSync(join(project, TESTS_RAN))).toBe(true);
    } finally {
      for (const folder of [copy, project]) rmSync(folder, { force: true, recursive: true });
    }
  });

  it("starts each wrapper from the project's own test script", () => {
    for (const wrapper of Object.values(WRAPPERS)) {
      const folder = mkdtempSync(join(tmpdir(), "keiko wrapper-"));
      try {
        execFileSync("git", ["init", "-q"], { cwd: folder });
        addWrapperProject(folder, wrapper);
        const { scripts } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
        expect(scripts.test).toBe(`.\\${wrapper} test`);
        expect(readFileSync(join(folder, wrapper), "utf8")).toContain("ran with %1");
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    }
  });

  it("notes the offered tools and every sentence that names a shell", () => {
    const plan = offeredToolsPlan();
    const instructions = JSON.stringify([["Read files. This session has no general shell."], []]);
    const offered = new Set(["keiko_verification"]);
    expect(plan.next(undefined, { offered, instructions })).toBeUndefined();
    expect(plan.offered).toBe(offered);
    expect(plan.shellTexts).toHaveLength(1);
    expect(plan.shellTexts[0]).toContain("no general shell");
  });

  describe("an edit of a file that another program holds open", () => {
    const driveHeld = (answer) => {
      const asked = [];
      const plan = heldEditPlan(root, () => asked.push("edit"));
      let result;
      for (let call = plan.next(undefined); call !== undefined; call = plan.next(result)) {
        result = answer(call);
      }
      return { ...plan, asked };
    };
    const refusing =
      (reason, before = () => undefined) =>
      (call) => {
        if (call.name === "keiko_workspace_read") return applyCall(call, realTests);
        before(call);
        return refusedEdit(reason);
      };

    it("accepts a finished edit in every state and runs the hook with the edit, not before", () => {
      const { outcome, asked } = driveHeld((call) => applyCall(call, realTests));
      expect(asked).toEqual(["edit"]);
      expect(heldEditDefect(outcome, true)).toBeUndefined();
      expect(heldEditDefect(outcome, false)).toBeUndefined();
    });

    it("accepts a clean refusal only while the file is held", () => {
      const { outcome } = driveHeld(refusing("EDIT_FILE_BUSY"));
      expect(heldEditDefect(outcome, true)).toBeUndefined();
      expect(heldEditDefect(outcome, false)).toBe("refused");
    });

    it.each([
      ["changed-despite-refusal", "X", (call) => applyCall(call, realTests)],
      ["wrong-reason", "EDIT_ROLLBACK_INCOMPLETE", () => undefined],
      [
        "file-left-behind",
        "X",
        () => writeFileSync(join(root, "src", ".keiko-remove.0.tmp"), "old"),
      ],
    ])("names a refusal with %s", (defect, reason, before) => {
      expect(heldEditDefect(driveHeld(refusing(reason, before)).outcome, true)).toBe(defect);
    });

    it("tries the same file again as it stands after the first edit", () => {
      const finishing = (call) => applyCall(call, realTests);
      for (const body of ["return a / b;", "return a * b;"]) {
        expect(driveHeld(finishing).outcome.usable).toBe(true);
        expect(readFileSync(join(root, SOURCE), "utf8")).toContain(body);
      }
    });

    it("judges a file caught at a moment nobody chose by what stays in the end", () => {
      const done = { held: true, outcome: { usable: true } };
      const refused = (more) => ({
        held: true,
        outcome: {
          ...{ status: "failed", reason: "EDIT_WRITE_NOT_APPLIED", usable: false, untouched: true },
          ...more,
        },
      });
      const left = {
        ...{ status: "completed", reason: "completed", usable: false },
        ...{ disk: "file-left-behind", untouched: false, finished: true },
      };
      const verdict = (first, later = done, remaining = []) =>
        lateHoldVerdict({ first, later, remaining });
      expect(verdict(done)).toBeUndefined();
      expect(verdict(refused())).toBeUndefined();
      expect(verdict(refused({ disk: "file-left-behind" }))).toBeUndefined();
      // The edit is finished, only the old file is still there while the other program has it.
      expect(verdict({ held: true, outcome: left })).toBeUndefined();
      expect(verdict(done, done, [".keiko-remove.0.tmp"])).toBe("file-still-left-behind");
      expect(verdict(refused({ untouched: false }))).toBe("changed-despite-refusal");
      expect(verdict(refused({ untouched: false, finished: true }))).toBe(
        "changed-despite-refusal",
      );
      expect(verdict(refused({ reason: "EDIT_ROLLBACK_INCOMPLETE" }))).toBe("wrong-reason");
      expect(verdict(refused({ disk: "unexpected" }))).toBe("unexpected");
      expect(verdict(refused({ status: "unreadable", reason: undefined }))).toBe(
        "unexplained-refusal",
      );
      expect(verdict(done, {})).toBe("later-edit-not-measured");
      expect(verdict(done, refused())).toBe("later-edit-refused");
      expect(verdict({ held: true })).toBe("not-measured");
      expect(verdict({ held: true, outcome: { ...left, finished: false } })).toBe("not-on-disk");
      expect(verdict({ ...refused(), held: false })).toBe("refused");
      expect(verdict({ ...done, held: false })).toBeUndefined();
    });

    it("judges an edit that the end of Keiko interrupted by what the next start finds", () => {
      const [before, after] = ["return a - b;", "return a / b;"];
      expect([before, after].map((now) => isWholeAfterEdit(before, now))).toEqual([true, true]);
      expect(isWholeAfterEdit(before, "")).toBe(false);
      const ended = { held: true, whole: true };
      const again = { outcome: { usable: true } };
      const verdict = (first, later = again, remaining = []) =>
        endedEditVerdict({ first, later, remaining });
      expect(verdict(ended)).toBeUndefined();
      expect(verdict({ ...ended, held: false })).toBe("not-measured");
      expect(verdict({ ...ended, whole: false })).toBe("file-damaged");
      expect(verdict(ended, {})).toBe("later-edit-not-measured");
      expect(verdict(ended, { outcome: { usable: false } })).toBe("later-edit-refused");
      expect(verdict(ended, again, [".keiko-remove.0.tmp"])).toBe("file-still-left-behind");
    });

    it("lets go only after a working file of Keiko appeared or an answer came first", async () => {
      const hold = { release: vi.fn(async () => true) };
      await expect(letGoAfterFirstTouch(root, hold, 0, () => true)).resolves.toBe(false);
      expect(hold.release).not.toHaveBeenCalled();
      writeFileSync(join(root, "src", ".sum.js.keiko-write.7.0.tmp"), "new");
      await expect(letGoAfterFirstTouch(root, hold, 0, () => false)).resolves.toBe(true);
      expect(hold.release).toHaveBeenCalledOnce();
    });

    const done = { usable: true, untouched: false };
    const no = { usable: false, untouched: true, reason: "EDIT_FILE_BUSY" };
    it.each([
      ["a finished edit", { held: true, outcome: done }, { outcome: done }, false, undefined],
      ["a clean refusal", { held: true, outcome: no }, { outcome: done }, true, undefined],
      [
        "a holder that left early",
        { held: false, outcome: no },
        { outcome: done },
        true,
        "not-measured",
      ],
      [
        "a refusal without another try",
        { held: false, outcome: no },
        { outcome: done },
        false,
        "refused",
      ],
      [
        "an edit nobody held up",
        { held: false, outcome: done },
        { outcome: done },
        false,
        "not-measured",
      ],
      [
        "a refused later edit",
        { held: true, outcome: no },
        { outcome: no },
        true,
        "later-edit-refused",
      ],
      [
        "a later run without an edit",
        { held: true, outcome: no },
        {},
        true,
        "later-edit-not-measured",
      ],
    ])("judges %s", (_name, first, later, staysHeld, verdict) => {
      expect(heldFileVerdict(first, later, staysHeld)).toBe(verdict);
    });

    it("measures nothing without the digest of a read", () => {
      const { outcome, asked } = driveHeld(() => ({ status: "denied" }));
      expect(asked).toEqual([]);
      expect(heldEditDefect(outcome, true)).toBe("not-measured");
    });
  });

  it.each([".keiko-remove.0.tmp", ".sum.js.keiko-write.7.0.tmp"])(
    "names the working file %s that Keiko left behind after an accepted edit",
    (name) => {
      const { results } = drive((call, count) => {
        if (count === 3) writeFileSync(join(root, "src", name), "old\n");
        return applyCall(call, realTests);
      });
      expect(codingTaskVerdict(results, root)).toBe("edit-file-left-behind");
    },
  );

  it("follows the shell advice for the tests after a refused edit as well", () => {
    const plan = codingTaskPlan(root);
    const offered = new Set(["shell", "keiko_changeset_edit"]);
    const advice = {
      status: "failed",
      reasonCode: "VERIFICATION_NOT_RUN",
      detail: "Run this check in your own shell.",
    };
    const answers = [READ_OR_EDITED, { status: "denied" }, advice];
    plan.next(undefined, { offered });
    let call;
    for (const answer of answers) call = plan.next(answer, { offered });
    expect(call.name).toBe("shell");
    expect(plan.next(undefined, { offered, content: "# pass 0\n# fail 0" })).toBeUndefined();
    expect(plan.results.at(-1)).toMatchObject({ proves: "checks-alone", usable: true });
    expect(codingTaskVerdict(plan.results, root)).toBe("edits-refused");
  });

  it("asks no shell when Keiko names none", () => {
    const { results } = drive((call) =>
      applyCall(call, () => ({ status: "failed", reasonCode: "VERIFICATION_NOT_RUN" })),
    );
    expect(results.at(-1)).toMatchObject({ proves: "failing-test", usable: false });
    for (const args of [
      ["reset", "-q", "--hard"],
      ["clean", "-qfd"],
    ])
      execFileSync("git", args, { cwd: root });
    const plan = codingTaskPlan(root);
    const offered = new Set(["shell", "keiko_changeset_edit"]);
    const silent = {
      status: "failed",
      reasonCode: "VERIFICATION_NOT_RUN",
      detail: "These verification steps did not run: test (denied by policy).",
      guidance: "Otherwise run the repository's own command for that check in your shell.",
    };
    let last;
    for (let call = plan.next(undefined, { offered }); call !== undefined;) {
      last = call.name;
      call = plan.next(
        applyCall(call, () => silent),
        { offered },
      );
    }
    expect(last).toBe("keiko_verification");
  });

  describe("with the runtime's own tools", () => {
    const request = { offered: new Set(["read", "edit", "write", "shell"]) };

    function runNative(call) {
      const args = JSON.parse(call.arguments);
      const path = args.path && join(root, args.path);
      if (call.name === "read") return readFileSync(path, "utf8");
      if (call.name === "write") writeFileSync(path, args.content);
      if (call.name === "edit") {
        const before = readFileSync(path, "utf8");
        writeFileSync(path, before.replace(args.oldString, args.newString));
      }
      if (call.name !== "shell") return "done";
      expect(args.command).toBe("npm test");
      const env = { PATH: process.env.PATH, HOME: root };
      const run = spawnSync(process.execPath, ["--test"], { cwd: root, encoding: "utf8", env });
      return run.stdout;
    }

    function driveNative(answer) {
      const plan = codingTaskPlan(root);
      let count = 0;
      for (let call = plan.next(undefined, request); call !== undefined;) {
        count += 1;
        call = plan.next(undefined, { ...request, content: answer(call, count) });
      }
      return { plan, count };
    }

    it("finishes the same task and proves it from the project and the real test summary", () => {
      const { plan } = driveNative(runNative);
      expect(plan.tools).toBe("native");
      expect(plan.results.map(({ usable }) => usable)).toEqual(Array(7).fill(true));
      expect(codingTaskVerdict(plan.results, root)).toBe("task-completed");
    });

    it.each([
      ["reads-refused", 1, "The file could not be read"],
      // The answer sounds like success, but the file kept its content.
      ["edits-refused", 2, "Edit applied successfully."],
      ["edits-refused", 3, "Wrote file successfully."],
      ["checks-unavailable", 4, "command not permitted"],
      ["checks-unavailable", 4, "# pass 1\n# fail 0"],
      ["edits-refused", 6, undefined],
      ["checks-unavailable", 7, "# pass 0\n# fail 1"],
    ])("names %s when call %i answers %o", (verdict, at, answer) => {
      const { plan, count } = driveNative((call, step) => (step === at ? answer : runNative(call)));
      expect(count).toBe(at);
      expect(codingTaskVerdict(plan.results, root)).toBe(verdict);
    });

    it("keeps the governed tools whenever a run offers their edit", () => {
      const plan = codingTaskPlan(root);
      const offered = new Set(["edit", "keiko_changeset_edit"]);
      expect(plan.next(undefined, { offered }).name).toBe("keiko_workspace_read");
      expect(plan.tools).toBe("governed");
    });
  });

  it("never calls an interrupted or a false finish complete", () => {
    expect(codingTaskVerdict([], root)).toBe("task-unfinished");
    const { results } = drive((call) => applyCall(call, realTests));
    writeFileSync(join(root, SOURCE), "export const sum = () => 5;\n");
    expect(() => codingTaskVerdict(results, root)).toThrow(/other content/u);
  });
});

describe("planned tool sequence of the synthetic gateway", () => {
  const tools = [{ type: "function", function: { name: "keiko_workspace_read" } }];

  async function plannedCall(twin, body) {
    const response = await globalThis.fetch(`${twin.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-litellm-key": `Bearer ${CUSTOMER_SHAPE_API_KEY}`,
      },
      body: JSON.stringify({ model: "gemma-4-31b-it", stream: true, ...body }),
    });
    expect(response.status).toBe(200);
    const id = /"id":"(call-[^"]+)"/u.exec(await response.text());
    return id?.[1];
  }

  it("repeats a call until its result arrives and leaves a request without tools alone", async () => {
    const twin = await startCustomerShapeLiteLlmTwin();
    try {
      const seen = [];
      const answers = ["first", "second"];
      twin.planToolSequence({
        next(result) {
          seen.push(result);
          const name = answers.shift();
          return name === undefined ? undefined : { name, arguments: "{}" };
        },
      });
      const user = { role: "user", content: "go" };
      const result = (id) => ({
        role: "tool",
        tool_call_id: id,
        content: JSON.stringify({ status: "completed", id }),
      });
      expect(await plannedCall(twin, { messages: [user] })).toBeUndefined();
      expect(await plannedCall(twin, { messages: [user], tools })).toBe("call-twin-1");
      expect(await plannedCall(twin, { messages: [user], tools })).toBe("call-twin-1");
      const one = [user, result("call-twin-1")];
      expect(await plannedCall(twin, { messages: one, tools })).toBe("call-twin-2");
      const two = [...one, { ...result("call-twin-2"), content: "not a governed result" }];
      expect(await plannedCall(twin, { messages: two, tools })).toBeUndefined();
      expect(await plannedCall(twin, { messages: two, tools })).toBeUndefined();
      expect(seen).toEqual([undefined, { status: "completed", id: "call-twin-1" }, undefined]);
    } finally {
      await twin.close();
    }
  });
});
