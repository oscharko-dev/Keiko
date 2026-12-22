// The smallest complete coding task a customer run must finish (#4931): read a file, change it,
// create a test, see that test fail, repair the file and see the test pass. The synthetic gateway
// asks for exactly these governed tool calls, so the outcome names what the installed product did
// with each one and never depends on a model's judgement.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CODING_TASK =
  "Add a test for the sum in src/sum.js, run the tests and repair the function until they pass.";
const SOURCE = "src/sum.js";
const TEST = "test/sum.test.js";
// The digest the edit tool asks for when a file is new.
const EMPTY_DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const BODY = Object.freeze({
  original: "return a - b;",
  wrong: "return a * b;",
  repaired: "return a + b;",
});
const TEST_TEXT = [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import { sum } from "../src/sum.js";',
  'test("adds two numbers", () => assert.equal(sum(2, 3), 5));',
  "",
].join("\n");

/** Adds the project of the task to an existing repository as one more commit. */
export function addCodingProject(root) {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, SOURCE), `export function sum(a, b) {\n  ${BODY.original}\n}\n`);
  writeFileSync(join(root, "test", ".gitkeep"), "");
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify(
      {
        name: "synthetic-sum",
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: { test: "node --test" },
      },
      null,
      2,
    )}\n`,
  );
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("add", "package.json", "src", "test");
  git(
    ...["-c", "user.name=Keiko Qualification", "-c", "user.email=qualify@example.invalid"],
    ...["commit", "-m", "Add the synthetic sum"],
  );
}

const read = () => ({
  name: "keiko_workspace_read",
  arguments: { relativePath: SOURCE, startLine: 1, maxLines: 200 },
});
const runTests = () => ({
  name: "keiko_verification",
  arguments: { verifierId: "test", targetPath: "", packageDir: "" },
});

function changeset(edits, files) {
  return {
    name: "keiko_changeset_edit",
    arguments: {
      changeset: {
        edits: edits.map((edit) => ({ ...edit, replaceAll: false })),
        deletions: [],
        renames: [],
        files,
        selectedFiles: files.map(({ file }) => file),
      },
    },
  };
}

function replaceBody(from, to, digest) {
  return changeset(
    [{ file: SOURCE, oldString: from, newString: to }],
    [{ file: SOURCE, expectedContentHash: digest }],
  );
}

// Each step names what it proves and builds its call from the previous result.
const STEPS = Object.freeze([
  { proves: "read", call: read },
  {
    proves: "edit",
    call: (result) => replaceBody(BODY.original, BODY.wrong, result?.read?.digest),
  },
  {
    proves: "create",
    call: () =>
      changeset(
        [{ file: TEST, oldString: "", newString: TEST_TEXT }],
        [{ file: TEST, expectedContentHash: EMPTY_DIGEST }],
      ),
  },
  { proves: "failing-test", call: runTests },
  { proves: "read-again", call: read },
  {
    proves: "repair",
    call: (result) => replaceBody(BODY.wrong, BODY.repaired, result?.read?.digest),
  },
  { proves: "passing-test", call: runTests },
]);

/**
 * The task as the synthetic gateway drives it. `next` receives the decoded result of the call it
 * planned last, or undefined for the first one, and returns the next call or undefined at the end.
 * A task stops at the first result it cannot build on; a red test run is a result like any other.
 */
export function codingTaskPlan() {
  const results = [];
  let step = 0;
  return {
    results,
    next(result) {
      if (step > 0) results.push(outcomeOf(STEPS[step - 1].proves, result));
      if (step > 0 && !results.at(-1).usable) reportRefusal(result);
      if (step === STEPS.length || (step > 0 && !results.at(-1).usable)) return undefined;
      const call = STEPS[step].call(result);
      step += 1;
      return { name: call.name, arguments: JSON.stringify(call.arguments) };
    },
  };
}

const CLOSED_CODE = /^[A-Za-z0-9_-]{1,64}$/u;

function closedCode(value) {
  return typeof value === "string" && CLOSED_CODE.test(value) ? value : undefined;
}

// A red run is what the failing test proves; a read is usable only with the digest an edit binds to.
function usableResult(proves, result, reason) {
  if (proves === "failing-test") return reason === "VERIFICATION_FAILED";
  if (proves.startsWith("read") && typeof result?.read?.digest !== "string") return false;
  return result?.status === "completed";
}

/** What the product told its model about a refused step; the project behind it is synthetic. */
function reportRefusal(result) {
  const text = JSON.stringify(result) ?? "no answer";
  process.stderr.write(
    `refused step: ${text.replaceAll(/[A-Z]:[^"]*/gu, "<path>").slice(0, 800)}\n`,
  );
}

function outcomeOf(proves, result) {
  const status = closedCode(result?.status) ?? "unreadable";
  const reason = closedCode(result?.reasonCode);
  const usable = usableResult(proves, result, reason);
  return { proves, status, ...(reason === undefined ? {} : { reason }), usable };
}

const REFUSAL_VERDICTS = Object.freeze({
  read: "reads-refused",
  "read-again": "reads-refused",
  edit: "edits-refused",
  create: "edits-refused",
  repair: "edits-refused",
  "failing-test": "checks-unavailable",
  "passing-test": "checks-unavailable",
});

/** One closed verdict for the task: finished on disk, or the first capability that was refused. */
export function codingTaskVerdict(results, root) {
  const refused = results.find(({ usable }) => !usable);
  if (refused !== undefined) return REFUSAL_VERDICTS[refused.proves];
  if (results.length !== STEPS.length) return "task-unfinished";
  const source = readFileSync(join(root, SOURCE), "utf8");
  const test = readFileSync(join(root, TEST), "utf8");
  if (!source.includes(BODY.repaired) || !test.includes("adds two numbers")) {
    throw new Error("the finished coding task left other content in the project");
  }
  return "task-completed";
}
