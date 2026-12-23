// The smallest complete coding task a customer run must finish (#4931): read a file, change it,
// create a test, rename and delete another file, see the test fail, repair the first file and see
// the test pass. Two wrong edits have to be refused and must leave the disk as it was. The
// synthetic gateway asks for exactly these governed tool calls, so the outcome names what the
// installed product did with each one and never depends on a model's judgement.
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";

export const CODING_TASK =
  "Add a test for the sum in src/sum.js, run the tests and repair the function until they pass.";
export const SOURCE = "src/sum.js";
const TEST = "test/sum.test.js";
const NOTE = "notes/old name.md";
const MOVED_NOTE = "notes/new name.md";
const NOTE_TEXT = "A note that moves and goes.\n";
// Inside the project, but never a file a task may write.
const PROTECTED = ".git/keiko-lab";
// The digest the edit tool asks for when a file is new.
const EMPTY_DIGEST = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const BODY = Object.freeze({
  original: "return a - b;",
  first: "return a / b;",
  wrong: "return a * b;",
  repaired: "return a + b;",
});
export const REPAIRED = BODY.repaired;
const TEST_TEXT = [
  'import assert from "node:assert/strict";',
  'import { test } from "node:test";',
  'import { sum } from "../src/sum.js";',
  'test("adds two numbers", () => assert.equal(sum(2, 3), 5));',
  "",
].join("\n");

export function commit(root, files, message) {
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("add", ...files);
  git(
    ...["-c", "user.name=Keiko Qualification", "-c", "user.email=qualify@example.invalid"],
    ...["commit", "-m", message],
  );
}

/** Adds the project of the task to an existing repository as one more commit. */
export function addCodingProject(root) {
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "test"), { recursive: true });
  mkdirSync(join(root, "notes"), { recursive: true });
  writeFileSync(join(root, NOTE), NOTE_TEXT);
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
  commit(root, ["package.json", "src", "test", "notes"], "Add the synthetic sum");
}

/**
 * A project whose test script leaves a file behind, so nobody has to believe an answer. The script
 * names the whole path: Keiko may run it in a private copy that is gone afterwards.
 */
export function addTellingProject(root) {
  addCodingProject(root);
  const marker = join(root, TESTS_RAN).replaceAll("\\", "/");
  const file = join(root, "package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.scripts.test = `node -e "require('node:fs').writeFileSync('${marker}', '')"`;
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  commit(root, ["package.json"], "Let the test script leave a file");
}

/** Replaces the test script; the old one stays under `kept` where a name is given. */
export function setTestScript(root, test, kept) {
  const file = join(root, "package.json");
  const manifest = JSON.parse(readFileSync(file, "utf8"));
  manifest.scripts = { test, ...(kept && { [kept]: manifest.scripts.test }) };
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
}
export const TESTS_RAN = "tests-ran.txt";

/** The same project after the task: its one test passes, so a red answer never comes from it. */
export function addFinishedProject(root) {
  addCodingProject(root);
  writeFileSync(join(root, SOURCE), `export function sum(a, b) {\n  ${BODY.repaired}\n}\n`);
  writeFileSync(join(root, TEST), TEST_TEXT);
  commit(root, [SOURCE, TEST], "Finish the synthetic sum");
}

/** The finished project, whose test script starts npm again, as many projects do. */
export function addNestedNpmProject(root) {
  addFinishedProject(root);
  setTestScript(root, "npm run unit", "unit");
  commit(root, ["package.json"], "Let the test script start npm again");
}

/**
 * A project whose test script says what Windows answers when a script starts npm again or a
 * launcher of the project. It always fails, because Keiko shows the output of a failed check only. It names folders by their kind.
 */
export function addNpmAnswerProject(root) {
  addFinishedProject(root);
  writeFileSync(join(root, "npm-answer.mjs"), NPM_ANSWER);
  setTestScript(root, "node npm-answer.mjs");
  writeFileSync(join(root, "keiko-lab-tool.cmd"), `@node -e "console.log('KEIKO_TOOL_OK')"\r\n`);
  const files = ["package.json", "npm-answer.mjs", "keiko-lab-tool.cmd"];
  commit(root, files, "Say what a second npm answers");
}

/** Two npm commands: each says that its shell ran, then starts a launcher that a rule may refuse. */
export const SCRIPT_PROBES = {
  "probe A": "echo KEIKO_SHELL_OK& npm --version",
  "a tool asked with an option Node.js refuses":
    "echo KEIKO_SHELL_OK&set NODE_OPTIONS=--keiko-script-probe&call keiko-lab-tool",
  "probe B": String.raw`cd /d %TEMP%&echo @echo KEIKO_SCRIPT_OK>keiko-script-probe.cmd&echo KEIKO_SHELL_OK&call .\keiko-script-probe.cmd`,
};

const NPM_ANSWER = String.raw`import { spawnSync } from "node:child_process";
const kind = (line) =>
  /keiko-step-npm-/iu.test(line) ? "copy of npm" : /Program Files/iu.test(line) ? "Program Files" :
  /^[A-Z]:\\[^\\]+$/iu.test(line) ? "the root of a drive" : "elsewhere";
const short = (text) => text.replace(/[A-Za-z]:\\(?:\S.*\\)?/gu, "").replace(/\s+/gu, " ").trim().slice(0, 200);
const ask = (command) => spawnSync(command, { shell: true, encoding: "utf8", timeout: 60_000 });
const say = (name, { status, stdout, stderr, error }) => {
  const errors = short(stderr ?? "");
  console.log(name + " ended with " + (error?.code ?? status) + ": " + short(stdout ?? "") + (errors && " stderr: " + errors));
};
const lines = ask("where npm.cmd").stdout.trim().split(/\r?\n/u).filter((line) => line !== "");
console.log("npm.cmd found in: " + (lines.map(kind).join(", ") || "no folder"));
for (const [name, command] of [
  ["a launcher of Windows", "%SystemRoot%\\System32\\winrm.cmd"],
  ["a second npm", "npm --version"],
  ["a tool of the project", ".\\keiko-lab-tool.cmd"],
]) {
  say(name, ask(command));
}
for (const [name, line] of Object.entries(${JSON.stringify(SCRIPT_PROBES)})) {
  const args = [process.env.npm_execpath, "exec", "--offline", "-c", line];
  say(name, spawnSync(process.execPath, args, { encoding: "utf8", timeout: 60_000 }));
}
process.exitCode = 1;
`;

/** A project whose tests need Java and Maven, and nothing else. */
export function addMavenProject(root) {
  writeFileSync(
    join(root, "pom.xml"),
    [
      '<project xmlns="http://maven.apache.org/POM/4.0.0">',
      "  <modelVersion>4.0.0</modelVersion>",
      "  <groupId>example.invalid</groupId>",
      "  <artifactId>synthetic</artifactId>",
      "  <version>1.0.0</version>",
      "</project>",
      "",
    ].join("\n"),
  );
  commit(root, ["pom.xml"], "Add the synthetic Maven project");
}

export const readCall = (relativePath) => ({
  name: "keiko_workspace_read",
  arguments: { relativePath, startLine: 1, maxLines: 200 },
});
const read = () => readCall(SOURCE);
export const runCheck = (verifierId) => ({
  name: "keiko_verification",
  arguments: { verifierId, targetPath: "", packageDir: "" },
});
export const runTests = () => runCheck("test");
// A refused edit says nothing about tests, so the project is still tested once. Before its first
// edit it has no test yet: a usable answer then means only that the runner started.
const CHECKS_ALONE = Object.freeze({ proves: "checks-alone", call: runTests });

export function changeset(edits, files, { deletions = [], renames = [] } = {}) {
  return {
    name: "keiko_changeset_edit",
    arguments: {
      changeset: {
        edits: edits.map((edit) => ({ ...edit, replaceAll: false })),
        deletions,
        renames,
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

const text = (root, file) =>
  existsSync(join(root, file)) ? readFileSync(join(root, file), "utf8") : undefined;
const holds = (file, part) => (root) => text(root, file)?.includes(part) === true;
export const digestOf = (root, file) =>
  createHash("sha256")
    .update(text(root, file) ?? "")
    .digest("hex");
const NOTE_DIGEST = createHash("sha256").update(NOTE_TEXT).digest("hex");

const REPORT = "notes/report.md";
/** What further tasks write, one line each; the changes of the first task stay as they are. */
export const LINES = "notes/lines.md";
export const CHANGED_FILES = Object.freeze([SOURCE, TEST, REPORT]);

/** One edit call that adds a line to the notes, which the first call creates. */
export function oneMoreLine(root, line) {
  const present = existsSync(join(root, LINES)) ? readFileSync(join(root, LINES), "utf8") : "";
  return changeset(
    [{ file: LINES, oldString: present, newString: `${present}${line}` }],
    [{ file: LINES, expectedContentHash: present === "" ? EMPTY_DIGEST : digestOf(root, LINES) }],
  );
}

/** One edit call that repairs the sum, adds its test and writes a report. */
export const severalChanges = (root) =>
  changeset(
    [
      { file: SOURCE, oldString: BODY.original, newString: BODY.repaired },
      { file: TEST, oldString: "", newString: TEST_TEXT },
      { file: REPORT, oldString: "", newString: "The sum is repaired.\n" },
    ],
    [
      { file: SOURCE, expectedContentHash: digestOf(root, SOURCE) },
      { file: TEST, expectedContentHash: EMPTY_DIGEST },
      { file: REPORT, expectedContentHash: EMPTY_DIGEST },
    ],
  );

// Each step names what it proves and builds its call from the previous result. `refusal` marks an
// edit that must not succeed, and `left` what a step has to leave on the disk.
const STEPS = Object.freeze([
  { proves: "read", call: read },
  {
    proves: "edit",
    call: (result) => replaceBody(BODY.original, BODY.first, result?.read?.digest),
    left: holds(SOURCE, BODY.first),
  },
  // The same file again within seconds: Windows may give it the creation time of the replaced one.
  {
    proves: "edit-again",
    call: (_result, root) => replaceBody(BODY.first, BODY.wrong, digestOf(root, SOURCE)),
    left: holds(SOURCE, BODY.wrong),
  },
  {
    proves: "create",
    call: () =>
      changeset(
        [{ file: TEST, oldString: "", newString: TEST_TEXT }],
        [{ file: TEST, expectedContentHash: EMPTY_DIGEST }],
      ),
    left: holds(TEST, "adds two numbers"),
  },
  {
    proves: "refuse-stale",
    call: () => replaceBody(BODY.wrong, BODY.original, "0".repeat(64)),
    refusal: "CONTENT_HASH_MISMATCH",
    left: holds(SOURCE, BODY.wrong),
  },
  {
    proves: "refuse-protected",
    call: () =>
      changeset(
        [{ file: PROTECTED, oldString: "", newString: "export {};\n" }],
        [{ file: PROTECTED, expectedContentHash: EMPTY_DIGEST }],
      ),
    refusal: "any",
    left: (root) => text(root, PROTECTED) === undefined,
  },
  {
    proves: "rename",
    call: () =>
      changeset(
        [],
        [
          { file: NOTE, expectedContentHash: NOTE_DIGEST },
          { file: MOVED_NOTE, expectedContentHash: EMPTY_DIGEST },
        ],
        { renames: [{ from: NOTE, to: MOVED_NOTE }] },
      ),
    left: (root) => text(root, NOTE) === undefined && text(root, MOVED_NOTE) === NOTE_TEXT,
  },
  {
    proves: "delete",
    call: () =>
      changeset([], [{ file: MOVED_NOTE, expectedContentHash: NOTE_DIGEST }], {
        deletions: [MOVED_NOTE],
      }),
    left: (root) => text(root, MOVED_NOTE) === undefined,
  },
  { proves: "failing-test", call: runTests },
  { proves: "read-again", call: read },
  {
    proves: "repair",
    call: (result) => replaceBody(BODY.wrong, BODY.repaired, result?.read?.digest),
    left: holds(SOURCE, BODY.repaired),
  },
  { proves: "passing-test", call: runTests },
]);

const native = {
  read: { name: "read", arguments: { path: SOURCE } },
  runTests: { name: "shell", arguments: { command: "npm test", description: "Run the tests" } },
  edit: (oldString, newString) => ({
    name: "edit",
    arguments: { path: SOURCE, oldString, newString },
  }),
};
const summaryCount = (text, word) => new RegExp(`\\b${word} (\\d+)\\b`, "u").exec(text)?.[1];

// On macOS the runtime edits with its own tools inside the sandbox. They answer the model in plain
// text, so the project itself proves an edit and the test runner's own summary proves a test run.
const NATIVE_STEPS = Object.freeze([
  { proves: "read", call: () => native.read, done: (text) => text.includes(BODY.original) },
  {
    proves: "edit",
    call: () => native.edit(BODY.original, BODY.wrong),
    done: (_text, files) => files.source.includes(BODY.wrong),
  },
  {
    proves: "create",
    call: () => ({ name: "write", arguments: { path: TEST, content: TEST_TEXT } }),
    done: (_text, files) => files.test === TEST_TEXT,
  },
  {
    proves: "failing-test",
    call: () => native.runTests,
    done: (text) => summaryCount(text, "fail") === "1",
  },
  { proves: "read-again", call: () => native.read, done: (text) => text.includes(BODY.wrong) },
  {
    proves: "repair",
    call: () => native.edit(BODY.wrong, BODY.repaired),
    done: (_text, files) => files.source.includes(BODY.repaired),
  },
  {
    proves: "passing-test",
    call: () => native.runTests,
    done: (text) => summaryCount(text, "pass") === "1" && summaryCount(text, "fail") === "0",
  },
]);

const SHELL_CHECKS_ALONE = Object.freeze({
  proves: CHECKS_ALONE.proves,
  call: () => native.runTests,
  done: (text) => summaryCount(text, "fail") !== undefined,
});

function projectFiles(root) {
  return { source: text(root, SOURCE) ?? "", test: text(root, TEST) };
}

function nativeOutcome({ proves, done }, content, root) {
  const answered = typeof content === "string";
  const usable = answered && done(content, projectFiles(root));
  return { proves, status: answered ? "answered" : "unreadable", usable };
}

// Without an isolated verifier Keiko tells its model to run the project's own command in the shell.
// Its detail says so for this very step; the general guidance names the shell for a denied step too.
function advisedShell({ usable, reason }, step, result, offered) {
  if (usable || reason !== "VERIFICATION_NOT_RUN" || !offered.has("shell")) return undefined;
  if (!/\bin your (?:own )?shell\b/u.test(result.detail ?? "")) return undefined;
  if (step.proves === CHECKS_ALONE.proves) return SHELL_CHECKS_ALONE;
  return NATIVE_STEPS.find(({ proves }) => proves === step.proves);
}

/**
 * The task as the synthetic gateway drives it. `next` receives the decoded result of the call it
 * planned last, or undefined for the first one, and returns the next call or undefined at the end.
 * A task stops at the first result it cannot build on; a red test run is a result like any other.
 * After a refused governed edit it asks for the tests once more, as a fact beside the verdict.
 * A check that Keiko sends to the shell is asked there once and judged by the runner's summary.
 * The first request decides the tools: Keiko's governed ones, or the runtime's own when a run
 * offers no governed edit (`offered` and the undecoded `content` come from that request).
 */
export function codingTaskPlan(root) {
  const plan = {
    results: [],
    tools: "governed",
    offered: new Set(),
    next: undefined,
    // Only a command in a shell may ask a person first; a governed step in this mode must not.
    mayAsk: () => plan.tools === "native" || shell !== undefined,
  };
  let steps = STEPS;
  let step = 0;
  let shell;
  const judge = (result, content) => {
    const native = plan.tools === "native" || shell !== undefined;
    const last = shell ?? steps[step - 1];
    const outcome = native
      ? nativeOutcome(last, content, root)
      : governedOutcome(last, result, root);
    if (shell === undefined) shell = advisedShell(outcome, last, result, plan.offered);
    else {
      shell = undefined;
      outcome.via = "shell";
    }
    if (shell !== undefined) return true;
    plan.results.push(outcome);
    if (outcome.usable) return true;
    reportAnswer(native ? content : result);
    if (native || REFUSAL_VERDICTS[last.proves] !== "edits-refused") return false;
    steps = [CHECKS_ALONE];
    step = 0;
    return true;
  };
  plan.next = (result, { offered = new Set(), content } = {}) => {
    if (step === 0 && usesNativeTools(offered)) {
      plan.tools = "native";
      steps = NATIVE_STEPS;
    }
    plan.offered = offered;
    if (step > 0 && !judge(result, content)) return undefined;
    if (shell !== undefined) return toolCall(shell.call());
    if (step === steps.length) return undefined;
    const call = steps[step].call(result, root);
    step += 1;
    return toolCall(call);
  };
  return plan;
}

export const toolCall = (call) => ({ name: call.name, arguments: JSON.stringify(call.arguments) });

function usesNativeTools(offered) {
  return offered.has("edit") && !offered.has("keiko_changeset_edit");
}

const CLOSED_CODE = /^[A-Za-z0-9_-]{1,64}$/u;

export function closedCode(value) {
  return typeof value === "string" && CLOSED_CODE.test(value) ? value : undefined;
}

// A red run is what the failing test proves; a read is usable only with the digest an edit binds to.
function usableResult(proves, result, reason) {
  if (proves === "failing-test") return reason === "VERIFICATION_FAILED";
  if (proves === "checks-alone" && reason === "VERIFICATION_FAILED") return true;
  if (proves.startsWith("read") && typeof result?.read?.digest !== "string") return false;
  return result?.status === "completed";
}

export const withoutPaths = (text) =>
  text.replaceAll(
    /(?<![A-Za-z]{2})[A-Za-z]:(?=[\\/])[^"\r\n]*|\/(?:Users|private|var)\/[^"\s]*/gu,
    "<path>",
  );

/** What the product told its model about a step; the project behind it is synthetic. */
export function reportAnswer(result, label = "refused step") {
  const text = JSON.stringify(result) ?? "no answer";
  // The path hides what follows it in the same sentence, so the closed words are named on their own.
  const codes = text.match(/\b(?:E[A-Z]{3,15}|[\w-]+\.(?:exe|cmd)|errno:? -?\d+)\b/gu) ?? [];
  process.stderr.write(`${label} names: ${[...new Set(codes)].slice(0, 12).join(" ")}\n`);
  process.stderr.write(`${label}: ${withoutPaths(text).slice(0, 1200)}\n`);
}

function rightAnswer({ proves, refusal }, result, reason) {
  if (refusal === undefined) return usableResult(proves, result, reason);
  const status = closedCode(result?.status);
  if (status === undefined || status === "completed") return false;
  return refusal === "any" || reason === refusal;
}

/** A refused edit names its code only in the evidence, a verification in both places. */
export function resultCode(result) {
  const evidence = Array.isArray(result?.evidence) ? result.evidence : [];
  return closedCode(result?.reasonCode ?? evidence.find((entry) => entry?.code)?.code);
}

// Its own working files next to an edited one: the original set aside, and the new text not yet named.
const LEFT_BEHIND = /(?:^|[\\/])\.(?:[^\\/]+\.)?keiko-[^\\/]*\.tmp$/u;

function holdsWorkingFile(root) {
  return readdirSync(root, { recursive: true }).some((entry) => LEFT_BEHIND.test(entry));
}

/**
 * What is wrong on the disk after a step, if anything: a file Keiko left behind, an accepted edit
 * that is not there, or a refused one that is there although its answer says it failed.
 */
function diskState({ left, refusal }, right, root) {
  if (left === undefined) return undefined;
  if (holdsWorkingFile(root)) return "file-left-behind";
  if (refusal !== undefined) return left(root) ? undefined : "unexpected";
  if (left(root) === right) return undefined;
  return right ? "not-on-disk" : "changed-despite-refusal";
}

function governedOutcome(step, result, root) {
  const { proves } = step;
  const status = closedCode(result?.status) ?? "unreadable";
  const reason = resultCode(result);
  const right = rightAnswer(step, result, reason);
  const disk = diskState(step, right, root);
  const usable = right && disk === undefined;
  return {
    proves,
    status,
    ...(reason === undefined ? {} : { reason }),
    ...(disk === undefined ? {} : { disk }),
    usable,
  };
}

const CHECK_FAILED = "VERIFICATION_FAILED";

const REFUSAL_VERDICTS = Object.freeze({
  read: "reads-refused",
  "read-again": "reads-refused",
  edit: "edits-refused",
  "edit-again": "edits-refused",
  create: "edits-refused",
  repair: "edits-refused",
  rename: "edits-refused",
  delete: "edits-refused",
  "refuse-stale": "edit-refusal-unclear",
  "refuse-protected": "edit-refusal-unclear",
  "failing-test": "checks-unavailable",
  "passing-test": "checks-unavailable",
});

/** The repaired function passes its test, so an answer that it failed tells the person an untruth. */
function refusalVerdict({ proves, reason }) {
  if (proves === "passing-test" && reason === CHECK_FAILED) return "check-reported-as-failed";
  return REFUSAL_VERDICTS[proves];
}

/** One closed verdict for the task: finished on disk, or the first capability that was refused. */
export function codingTaskVerdict(results, root) {
  const refused = results.find(({ usable }) => !usable);
  if (refused !== undefined) {
    const wrong = refused.status === "completed" || refused.disk === "unexpected";
    if (wrong && refused.proves.startsWith("refuse-")) return "wrong-edit-accepted";
    // Whatever the answer said: the project is not in the state it named.
    if (refused.disk !== undefined) return `edit-${refused.disk}`;
    return refusalVerdict(refused);
  }
  if (results.at(-1)?.proves !== STEPS.at(-1).proves) return "task-unfinished";
  const source = readFileSync(join(root, SOURCE), "utf8");
  const test = readFileSync(join(root, TEST), "utf8");
  if (!source.includes(BODY.repaired) || !test.includes("adds two numbers")) {
    throw new Error("the finished coding task left other content in the project");
  }
  return "task-completed";
}

/** The command scripts a Java project brings along. Synthetic: they only say that they ran. */
export const WRAPPERS = Object.freeze({ gradle: "gradlew.bat", maven: "mvnw.cmd" });

/** Without a shell of its own a task reaches a wrapper only through a script of package.json. */
export function addWrapperProject(root, wrapper) {
  const manifest = {
    name: "synthetic-wrapper",
    version: "1.0.0",
    private: true,
    scripts: { test: `.\\${wrapper} test` },
  };
  writeFileSync(join(root, wrapper), `@echo off\r\necho ${wrapper} ran with %1\r\n`);
  writeFileSync(join(root, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  commit(root, [wrapper, "package.json"], "Add the synthetic wrapper");
}

/**
 * What is wrong with the answer of a single check, if anything. The tests it asks for pass, so an
 * answer that they failed says something about the project that is not true. A Java folder that the account cannot
 * share with the sandbox (`mayLackJava`) is no defect as long as Keiko names it.
 */
export function singleCheckDefect(result, mayLackJava = false) {
  if (result === undefined) return "not-measured";
  if (result.status === "completed") return undefined;
  const named = /\bJAVA_HOME\b/u.test(result.windowsNotice ?? "");
  if (mayLackJava && named) return undefined;
  return resultCode(result) === CHECK_FAILED ? "reported-as-failed" : "failed";
}

/** Asks for the project's tests once and keeps what the product told its model about them. */
export function singleCheckPlan(label, second) {
  const plan = { answer: undefined, second: undefined, mayAsk: () => false, next: undefined };
  const checks = ["test", ...(second === undefined ? [] : [second])];
  const answers = ["answer", "second"];
  let asked = 0;
  plan.next = (result) => {
    if (asked > 0) {
      plan[answers[asked - 1]] = result ?? {};
      reportAnswer(result, label);
    }
    return asked < checks.length ? toolCall(runCheck(checks[asked++])) : undefined;
  };
  return plan;
}

/** One search for a text that the finished project holds; its raw answer is kept. */
export function searchPlan() {
  const plan = { answer: undefined, mayAsk: () => false, next: undefined };
  let asked = false;
  plan.next = (_result, { content } = {}) => {
    if (asked) {
      plan.answer = String(content ?? "");
      process.stdout.write(`search: ${withoutPaths(plan.answer).slice(0, 600)}\n`);
      return undefined;
    }
    asked = true;
    return toolCall({
      name: "keiko_repository_search",
      arguments: {
        ...{ mode: "literal", query: "export function sum", caseSensitive: true },
        ...{ includeGlobs: [], excludeGlobs: [], maxResults: 10 },
      },
    });
  };
  return plan;
}

/** An empty answer for a text that is there would tell the model that the project lacks it. */
export function searchDefect({ answer }) {
  if (answer === undefined) return "search-not-measured";
  return answer.includes(SOURCE.split("/").at(-1)) ? undefined : "search-without-the-hit";
}

/** Notes what a run offers and tells its model, and calls nothing. */
export function offeredToolsPlan() {
  const plan = { offered: undefined, shellTexts: [], mayAsk: () => false, next: undefined };
  plan.next = (_result, { offered, instructions = "" }) => {
    plan.offered = offered;
    plan.shellTexts = shellTexts(instructions);
    return undefined;
  };
  return plan;
}

/** The sentences that name a shell, for a person to read. */
export function shellTexts(instructions) {
  const sentences = instructions.split(/(?<=[.!?])\s|\\n/u);
  return [...new Set(sentences.filter((sentence) => /\bshell\b/iu.test(sentence)))];
}

/** Keiko's own working files in the folder of the edited one, by name. */
export const workingFiles = (root) =>
  readdirSync(join(root, dirname(SOURCE))).filter((name) => LEFT_BEHIND.test(name));

/**
 * One edit of a file that another program has open, or had open: it takes the file as it stands.
 * `beforeEdit` runs when the edit is asked for. Without the digest of a read nothing is asked, so a
 * missing outcome means "not measured".
 */
export function heldEditPlan(root, beforeEdit = () => undefined) {
  const readStep = STEPS[0];
  const before = text(root, SOURCE);
  const [from, to] = before.includes(BODY.original)
    ? [BODY.original, BODY.first]
    : [BODY.first, BODY.wrong];
  const editStep = {
    proves: "edit",
    call: (result) => replaceBody(from, to, result?.read?.digest),
    left: holds(SOURCE, to),
  };
  const plan = { mayAsk: () => false, outcome: undefined, next: undefined };
  let step = 0;
  plan.next = (result) => {
    step += 1;
    if (step === 1) return toolCall(readStep.call());
    if (step === 2) {
      if (typeof result?.read?.digest !== "string") return undefined;
      beforeEdit();
      return toolCall(editStep.call(result, root));
    }
    const untouched = text(root, SOURCE) === before;
    const finished = editStep.left(root);
    plan.outcome = { ...governedOutcome(editStep, result, root), untouched, finished };
    return undefined;
  };
  return plan;
}

/** What is wrong with that edit, if anything. A refusal is right only while the file is held. */
export function heldEditDefect(outcome, staysHeld) {
  if (outcome === undefined) return "not-measured";
  if (outcome.disk !== undefined) return outcome.disk;
  if (outcome.usable) return undefined;
  if (!staysHeld) return "refused";
  if (!outcome.untouched) return "changed-despite-refusal";
  // The file is whole, so an answer that says otherwise sends the person looking for damage.
  return outcome.reason === "EDIT_ROLLBACK_INCOMPLETE" ? "wrong-reason" : undefined;
}

/**
 * The edit of a held file and the next one after it. `held` says that the other program had the file
 * open as planned; an edit refused before the planned moment was refused without another try.
 */
export function heldFileVerdict(first, later, staysHeld) {
  if (staysHeld && !first.held) return "not-measured";
  const defect = heldEditDefect(first.outcome, staysHeld);
  if (defect !== undefined) return defect;
  if (!first.held) return "not-measured";
  if (later.outcome === undefined) return "later-edit-not-measured";
  return later.outcome.usable ? undefined : "later-edit-refused";
}

/**
 * An edit whose own working file another program caught for a while. Whether it is caught before or
 * after the publication is luck, so a finished edit is as right as a clean refusal, and a file that
 * was never caught proves nothing. While it is held the leftover cannot go; later it has to.
 */
export function lateHoldVerdict({ first, later, remaining }) {
  if (first.outcome === undefined) return "not-measured";
  if (!first.held) {
    process.stdout.write("  no working file was caught, so this was an edit like any other\n");
    return heldEditDefect(first.outcome, false);
  }
  const defect = caughtEditDefect(first.outcome);
  if (defect !== undefined) return defect;
  if (later.outcome === undefined) return "later-edit-not-measured";
  if (remaining.length > 0) return "file-still-left-behind";
  return later.outcome.usable ? undefined : "later-edit-refused";
}

/** The file as it was or as the edit wanted it; anything else is damage. */
export function isWholeAfterEdit(before, now) {
  return now === before || now === before.replace(BODY.original, BODY.first);
}

/**
 * An edit that Keiko's own end interrupted: no answer to judge, only what the next start finds. Keiko
 * clears its leftover when that file is asked for again, so only what is left after that counts.
 */
export function endedEditVerdict({ first, later, remaining }) {
  if (!first.held) return "not-measured";
  if (!first.whole) return "file-damaged";
  if (later.outcome === undefined) return "later-edit-not-measured";
  if (remaining.length > 0) return "file-still-left-behind";
  return later.outcome.usable ? undefined : "later-edit-refused";
}

function caughtEditDefect({ status, usable, untouched, disk, reason, finished }) {
  if (disk !== undefined && disk !== "file-left-behind") return disk;
  if (reason === "EDIT_ROLLBACK_INCOMPLETE") return "wrong-reason";
  if (usable) return undefined;
  // A finished edit is not usable either while its leftover is still held.
  if (status === "completed") return finished ? undefined : "not-on-disk";
  // Without a reason nobody knows whether the edit was refused or never answered.
  if (reason === undefined) return "unexplained-refusal";
  return untouched ? undefined : "changed-despite-refusal";
}

const MAVEN_DOWNLOAD_MS = 120_000;

/**
 * The person's own Maven call, without Keiko. It fills the repository that a step then reads offline,
 * and it tells lab from product: a Maven that fails here cannot succeed in a step.
 */
export async function runMavenWithoutKeiko(root) {
  const child = spawn("mvn.cmd -B test", {
    ...{ cwd: root, shell: true, windowsHide: true },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (part) => (output += part));
  }
  // Java is a child of the launcher and would keep the streams open after it.
  const slow = setTimeout(
    () => execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], () => undefined),
    MAVEN_DOWNLOAD_MS,
  );
  const status = await new Promise((resolve) => {
    child.once("error", ({ code }) => resolve(code));
    child.once("close", resolve);
  });
  clearTimeout(slow);
  const lines = output.split(/\r?\n/u).filter((line) => line.trim());
  const reasons = lines.filter((line) => /ERROR|denied|JAVA_HOME/u.test(line));
  const said = (reasons.length > 0 ? reasons : lines.slice(-6)).map(withoutPaths).join(" ");
  process.stdout.write(`maven without Keiko: ${status ?? "no exit"} ${said.slice(0, 800)}\n`);
  return status === 0;
}
