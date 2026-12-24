// What a check answers when it starts a script file, on a machine whose rules may refuse such files:
// npm again, or a tool of the project through the launcher npm writes for it. A refused launcher is
// no failing test, and a tool that fails without a word is no refused launcher (ADR-0043). Both end
// with exit code 1 and no output, so only Keiko's own question to Windows tells them apart.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { activityLogLines } from "../../lib/customer-shape-evidence.mjs";
import { npmCliCandidates } from "../../standalone/npm/keiko-npm.mjs";
import {
  addFinishedProject,
  addNestedNpmProject,
  addNpmAnswerProject,
  commit,
  resultCode,
  setTestScript,
  singleCheckDefect,
  singleCheckPlan,
  withoutPaths,
} from "./customer-coding-task.mjs";
import { createProject, runWay } from "./customer-replaced-programs.mjs";
import { FULL_ACCESS } from "./customer-workbench.mjs";

const CHECK_MS = 240_000;
const TOOL = "keiko-lab-tool";
/** A second check that ends like the first, but in a program no rule for script files reaches. */
const FALLBACK = ` || node node_modules/${TOOL}/cli.cjs`;
const PROBE_OP = "editor.verification.windows-script-probe";
const CARD_OP = "coding-runtime.tool-result-rendered";
const REFUSAL = /\bdid not run a script file \(\.cmd\)/u;
/** What the window says at the end while a check could not start, whatever ran after it. */
// How a run says at its end that the tests never ran; 1.9.0 words it "Tests: Not run".
const UNCHECKED = /\bNot checked: Tests\b|\bDone, not fully verified\b|\bTests: Not run\b/u;
const SECOND = "lint";
const WAY = { worktree: true, mode: FULL_ACCESS, inWindow: true };

/** A project whose test script is a tool of its own, started by the launcher npm itself writes. */
export function addToolProject(root, body, after = "") {
  addFinishedProject(root);
  const program = join(root, "node_modules", TOOL, "cli.cjs");
  const launcher = join(root, "node_modules", ".bin", TOOL);
  mkdirSync(dirname(program), { recursive: true });
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(program, `#!/usr/bin/env node\n${body}\n`);
  const npm = npmCliCandidates(dirname(process.execPath)).find((path) => existsSync(path));
  if (npm === undefined) throw new Error("no npm beside this Node.js");
  const writer = join(dirname(npm), "..", "node_modules", "cmd-shim");
  const write = "require(process.argv[1])(process.argv[2], process.argv[3])";
  execFileSync(process.execPath, ["-e", write, writer, program, launcher], { stdio: "pipe" });
  // The tests stay as a second check, which needs no script file.
  setTestScript(root, `${TOOL}${after}`, SECOND);
  // A task works in a worktree of its own, which only holds what is committed.
  commit(root, ["--force", "package.json", "node_modules"], "Test with a tool of the project");
}

/**
 * The checks and what each has to say. In the sandbox the rules refuse every launcher; outside it
 * they accept the one of the installed npm, but none the account could have written. A check behind
 * `||` runs although the launcher before it was refused: it fails itself, so nobody asks Windows.
 * After a refused test one task runs a second check that passes: the end still has to name the gap.
 */
export function scriptChecks({ rules, guarded }) {
  const passing = (root) => addToolProject(root, 'console.log("KEIKO_TOOL_OK");');
  const checks = [
    {
      name: "nested-npm",
      addProject: addNestedNpmProject,
      expected: rules && guarded ? "refused" : "passed",
    },
    rules
      ? { name: "tool-passes", addProject: passing, expected: "refused", second: SECOND }
      : { name: "tool-passes", addProject: passing, expected: "passed" },
  ];
  const failing = (root) => addToolProject(root, "process.exit(1);", rules ? FALLBACK : "");
  const last = rules
    ? { name: "fallback-fails-silently", expected: "failed-unasked" }
    : { name: "tool-fails-silently", expected: "failed" };
  return [...checks, { ...last, addProject: failing }];
}

/** What Keiko told its model, its log and the person's card about one check. */
function saidAbout(result, lines) {
  const facts = lines.map((line) => ({ ...line.extra, ...line }));
  const named = (name, field) => facts.filter(({ op }) => op === name).map((line) => line[field]);
  return {
    status: result.status,
    code: resultCode(result),
    notice: REFUSAL.test(result.windowsNotice ?? ""),
    probes: named(PROBE_OP, "outcome"),
    cards: named(CARD_OP, "verificationOutcome").filter((outcome) => outcome !== undefined),
  };
}

const only = (values, ...expected) =>
  values.length === expected.length && expected.every((value, index) => values[index] === value);

function refusalDefect(result, { status, notice, probes, cards }, later) {
  if (status === "completed") return "script-was-not-refused";
  if (!notice) return singleCheckDefect(result);
  return only(probes, "refused") && only(cards, "scripts-refused", ...later)
    ? undefined
    : "refusal-not-told-everywhere";
}

function failureDefect({ status, code, probes, cards }, { published, asked }) {
  if (status === "completed") return "failure-not-seen";
  if (code !== "VERIFICATION_FAILED" || !only(cards, "failed-check")) return "failure-not-told";
  if (!asked) return probes.length === 0 ? undefined : "windows-asked-for-nothing";
  // A published version that never asks Windows cannot mistake the failure either.
  const answered = only(probes, "ran") || (published && probes.length === 0);
  return answered ? undefined : "windows-not-asked";
}

function passDefect(result, { cards }) {
  return singleCheckDefect(result) ?? (only(cards, "passed") ? undefined : "other-card");
}

const calledRefused = ({ notice, probes, cards }) =>
  notice || probes.includes("refused") || cards.includes("scripts-refused");

/** The first way in which a check did not say what it had to, or undefined. */
export function answerDefect(expected, result, lines, { published = false, later = [] } = {}) {
  if (result === undefined) return "not-measured";
  const said = saidAbout(result, lines);
  if (expected === "refused") return refusalDefect(result, said, later);
  // The worst answer of all: a person would look for a rule while the project is broken.
  if (calledRefused(said))
    return expected === "passed" ? "called-refused" : "failure-called-refused";
  if (expected === "passed") return passDefect(result, said);
  return failureDefect(said, { published, asked: expected === "failed" });
}

/** Prints what Windows answers a launcher, a second npm and a tool of the project. */
export async function printNpmAnswer(context, session) {
  const check = { name: "npm-answer", addProject: addNpmAnswerProject };
  const { told } = await runTestsOnce(context, session, check);
  process.stdout.write(`npm-answer: ${told}\n`);
}

/** Whether a second check that passed made the end of the run forget the one that never started. */
export function endDefect(second, shownText = "") {
  const defect = singleCheckDefect(second);
  if (defect !== undefined) return `second-check-${defect}`;
  return UNCHECKED.test(shownText) ? undefined : "gap-not-named-at-the-end";
}

/** One task that only runs the tests of a new project, and then a second check if there is one. */
export function runTestsOnce(context, session, { name, addProject, second }) {
  return Promise.resolve()
    .then(() =>
      runWay(
        context,
        session,
        { ...WAY, name },
        {
          repository: createProject(context, name, addProject),
          text: "Run the tests.",
          budgetMs: CHECK_MS,
          plan: () => singleCheckPlan(name, second),
        },
      ),
    )
    .catch((error) => ({ told: withoutPaths(`${error.name} ${error.message.split("\n")[0]}`) }));
}

function checkDefect({ expected, second }, { planned, shownText }, lines, published) {
  const facts = { published, later: second === undefined ? [] : ["passed"] };
  const defect = answerDefect(expected, planned?.answer, lines, facts);
  if (defect !== undefined || second === undefined) return defect;
  return endDefect(planned.second, shownText);
}

/** Whether this case runs under rules for script files; its worker has proven what they refuse. */
export const hasScriptRules = () => process.env.KEIKO_CUSTOMER_SCRIPT_RULES === "true";

/** Runs every check once; `guardDefect` is given where the checks belong into the sandbox. */
export async function judgeScriptAnswers(context, session, guardDefect, runOnce = runTestsOnce) {
  const published = !process.env.KEIKO_CUSTOMER_CASE?.startsWith("staged");
  const rules = hasScriptRules();
  const defects = [];
  for (const check of scriptChecks({ rules, guarded: guardDefect !== undefined })) {
    const { name, expected } = check;
    const before = activityLogLines(context.stateDir).length;
    const ran = await runOnce(context, session, check);
    const own = activityLogLines(context.stateDir).slice(before);
    const answer = ran.planned?.answer;
    if (answer !== undefined)
      process.stdout.write(`${name}: ${JSON.stringify(saidAbout(answer, own))}\n`);
    const defect = checkDefect(check, ran, own, published) ?? guardDefect?.(own);
    process.stdout.write(
      `${name}: ${ran.told}, has to be ${expected}, ${defect ?? "as expected"}\n`,
    );
    if (defect !== undefined) defects.push(`${name}-${defect}`);
  }
  return defects;
}
