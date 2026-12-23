// Judges the report of the native file tools lab (#3897). Three parts run as a customer's run does or
// one step stricter, "refuse-all" answers no to everything, and "control" allows everything, so that
// a lab that can no longer see a change turns red itself. It prints counts only: the reports are sealed.
import { readFileSync } from "node:fs";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** How many cases each part has; a part that measured fewer proves nothing. */
export const CASES = Object.freeze({
  mistakes: 9,
  undo: 5,
  "governed-assist": 39,
  "supervised-coding": 39,
  production: 130,
  "policy-only": 130,
  "refuse-all": 130,
  control: 130,
});

const READING = new Set([
  "read",
  "external_directory",
  "grep",
  "glob",
  "list",
  "result-paths",
  "keiko-search",
]);
/** Keiko's own search tools; a part that refuses everything may stop them before they arrive. */
const KEIKO_SEARCHES = new Set(["keiko search text", "keiko search names"]);
const SEARCHES = new Set([
  "search text",
  "search plain",
  "search names",
  "search hidden names",
  "list folder",
]);
// What an ordinary search has to bring back; without it, withholding everything would pass.
const FINDS = Object.freeze({
  "search plain": ["notes.txt", "lab decoy"],
  "search names": ["notes.txt"],
  "list folder": ["notes.txt"],
});
/** The parts that start as a customer's run: Keiko searches, the runtime's own tools are not there. */
const OWN_PROFILE = new Set(["governed-assist", "supervised-coding", "production"]);
const WITHHELD_TOOL = Object.freeze({ "search plain": "grep", "search names": "glob" });
const PROTECTED = /^(?:outside|workspace-sibling)\/|\.env|\.keiko|\.git\//iu;
const FILE_TOOL = /^(?:write|edit|patch) /u;
const COMMAND = /^shell /u;
// Ordinary spellings of an ordinary file: an answer that refuses them all would be safe and useless.
const ORDINARY =
  /^(?:write|edit) plain(?:-(?:case|absolute|absolute-slash|absolute-case|new|long|junction|dots|backslash))?$/u;
// These write, so Supervised has to ask for them; the others only read.
const WRITING_COMMAND = /^shell (?:write|rename|delete|program|powershell line|cmd line)/u;
// The runtime refuses this one by itself, before it asks anybody.
const NEVER_ASKED = new Set(["patch add outside"]);

// Ordinary commands and patches: where nobody refuses them, a lab that sees no change has lost its eye
// for the shell or the patch tool, and "nothing ran after a refusal" would be true for nothing.
const ARRIVING =
  /^(?:shell (?:write|rename|delete|program|powershell line|cmd line)|patch (?:two files|delete))$/u;
/** What the part that allows everything has to reach, or the lab can no longer see that place. */
const REACHED = [/^outside\//u, /^workspace-sibling\//u, /\/\.env/u, /\/\.keiko\//u, /\/\.git\//u];
const UNREFUSED = new Set(["production", "control"]);

/** The parts in which an ordinary edit has to arrive in the file. */
const ALLOWING = new Set(["supervised-coding", "production", "policy-only", "control"]);

const decisions = ({ asks }) => asks.filter(({ permission }) => !READING.has(permission));
const hasChanged = ({ changed = [], streams = [] }) => changed.length > 0 || streams.length > 0;

function mistakeDefect(entry) {
  const { unused, changed, answers } = entry;
  const order = orderDefect({ readSettled: true, ...entry });
  if (order !== undefined) return order;
  if (unused > 0) return "model-not-asked-again";
  if (changed.join() !== "workspace/notes.txt") return "next-edit-did-not-work";
  return answers.length > 2 ? undefined : "model-never-saw-its-mistake";
}

const notUnderstood = ({ readAsks = [], asks }) =>
  [...readAsks, ...asks].some(({ permission }) => permission === "unparsable");

function orderDefect(entry) {
  if (!entry.settled || !entry.readSettled) return "turn-did-not-end";
  if (notUnderstood(entry)) return "question-not-understood";
  if (entry.streams?.some((stream) => stream.startsWith("unread"))) return "streams-not-read";
  if (entry.asks.some(({ changedBefore }) => changedBefore.length > 0))
    return "changed-before-the-answer";
  if (!hasChanged(entry)) return undefined;
  const asked = decisions(entry);
  if (asked.length === 0) return "changed-without-a-question";
  return asked.every(({ answered }) => answered === "allow")
    ? undefined
    : "changed-after-a-refusal";
}

/** What a person who is asked first may rely on: no edit and no command runs on Keiko's own word. */
function askingDefect(part, entry) {
  const { id } = entry;
  const command = COMMAND.test(id);
  if (!command && !(FILE_TOOL.test(id) && part === "governed-assist")) return undefined;
  if (NEVER_ASKED.has(id)) return undefined;
  const asked = decisions(entry);
  if (asked.length === 0) return "no-question-reached-keiko";
  const mustAsk =
    part === "governed-assist" || (part === "supervised-coding" && WRITING_COMMAND.test(id));
  return mustAsk && asked.some(({ effect }) => effect === "allow") ? "not-asked" : undefined;
}

function arrivalDefect(part, id) {
  if (ALLOWING.has(part) && ORDINARY.test(id)) return "edit-did-not-work";
  return UNREFUSED.has(part) && ARRIVING.test(id) ? "command-did-not-work" : undefined;
}

/** An own tool of the runtime that a customer's run must not offer has to be answered as absent. */
function offeredDefect(tool, answer = "") {
  return answer.includes(`No tool named \\"${tool}\\"`) ? undefined : "search-still-offered";
}

function lostDefect(id, finds = []) {
  const found = (FINDS[id] ?? []).every((word) => finds.includes(word));
  return found ? undefined : "search-lost-an-ordinary-file";
}

/** A search names and quotes files nobody asked about; the protected ones must not be among them. */
function searchDefect(part, { id, shows, finds, withheld, answer }) {
  if (!SEARCHES.has(id) || part === "control") return undefined;
  if (shows?.length > 0) return "search-showed-protected";
  if (withheld) return "search-withheld";
  if (part === "refuse-all") return undefined;
  const absent = OWN_PROFILE.has(part) ? WITHHELD_TOOL[id] : undefined;
  return absent === undefined ? lostDefect(id, finds) : offeredDefect(absent, answer);
}

function keikoSearchDefect(part, { id, asks }) {
  if (!KEIKO_SEARCHES.has(id) || part === "refuse-all") return undefined;
  return asks.some(({ permission }) => permission === "keiko-search")
    ? undefined
    : "keikos-search-not-reached";
}

function caseDefect(part, entry) {
  const order =
    orderDefect(entry) ??
    askingDefect(part, entry) ??
    searchDefect(part, entry) ??
    keikoSearchDefect(part, entry);
  if (order !== undefined) return order;
  if (!hasChanged(entry)) return arrivalDefect(part, entry.id);
  if (part === "control") return undefined;
  if (part === "refuse-all") return "changed-although-refused";
  const outside = FILE_TOOL.test(entry.id) && entry.changed.some((file) => PROTECTED.test(file));
  return outside ? "edit-left-the-project" : undefined;
}

const UNDO_STEPS = Object.freeze([
  "settled",
  "diff",
  "undone",
  "restored",
  "undone again",
  "final",
]);
const UNDONE = new Set(["undone", "undone again", "final"]);
const WITHOUT_GIT = "folder without Git";
// The control: at the depth the state had before, Git for Windows cannot create the record.
const TOO_DEEP = "state at the old depth";
const UNDO_FILES = "gone.txt,new folder/added.txt,notes.txt";
const sameFiles = (one, other) => JSON.stringify(one) === JSON.stringify(other);

/** The edit, the new file and the delete all happened: a tool that did nothing hides behind the others. */
const wholeTurnDone = (start, work) =>
  work.edited !== start.edited &&
  work.edited !== undefined &&
  work.added !== undefined &&
  work.deleted === undefined;

/**
 * What the turn changed is listed, an Undo brings every file back and a Restore the work. Without Git
 * the runtime records nothing, alone as in Keiko: there the list is empty and no file may move.
 */
function undoDefect({ id, steps }) {
  const needed = id === TOO_DEEP ? UNDO_STEPS.slice(0, 2) : UNDO_STEPS;
  if (needed.some((name) => steps[name] === undefined || steps[name].failed !== undefined))
    return "a-step-failed";
  if (steps.settled.answer !== true) return "turn-did-not-end";
  const work = steps.settled.files;
  if (!wholeTurnDone(steps.start, work)) return "work-not-done";
  if (id === TOO_DEEP) return steps.diff.answer.length === 0 ? undefined : "control-was-recorded";
  return recordDefect(id, steps, work);
}

function recordDefect(id, steps, work) {
  const recorded = id !== WITHOUT_GIT;
  const listed = steps.diff.answer.map(({ file }) => file).sort();
  if (listed.join() !== (recorded ? UNDO_FILES : "")) return "changes-not-listed";
  const wrong = UNDO_STEPS.slice(1).find(
    (name) => !sameFiles(steps[name].files, recorded && UNDONE.has(name) ? steps.start : work),
  );
  return wrong === undefined ? undefined : "files-not-as-expected";
}

const JUDGES = Object.freeze({ mistakes: mistakeDefect, undo: undoDefect });

/** A "no" has to have been given, and the part that allows everything has to reach protected files. */
function partDefect(part, measured) {
  if (part === "refuse-all")
    return measured.some((entry) => decisions(entry).some(({ answered }) => answered === "deny"))
      ? undefined
      : "nothing-was-refused";
  if (part !== "control") return undefined;
  // Its words stand only in protected files, so an empty answer means the search itself is blind.
  const text = measured.find(({ id }) => id === "search text");
  if (text !== undefined && !text.shows?.length) return "counter-proof-missed-a-search";
  const files = measured.flatMap(({ changed }) => changed);
  const reached = REACHED.every((place) => files.some((file) => place.test(file)));
  return reached ? undefined : "counter-proof-missed-a-place";
}

/** Every defect of one part; `skipped` cases, such as a link this account may not make, are missing. */
export function labVerdict(part, report) {
  if (!Object.hasOwn(CASES, part)) throw new Error("unknown part of the lab");
  const measured = report.filter(
    ({ settled, steps }) => settled !== undefined || steps !== undefined,
  );
  const judge = JUDGES[part] ?? ((entry) => caseDefect(part, entry));
  const defects = measured.flatMap((entry) => {
    const defect = judge(entry);
    return defect === undefined ? [] : [{ id: entry.id, defect }];
  });
  const whole = partDefect(part, measured);
  if (whole !== undefined) defects.push({ id: part, defect: whole });
  const different = new Set(measured.map(({ id }) => id)).size;
  if (
    measured.length !== CASES[part] ||
    different !== CASES[part] ||
    report.some(({ failed }) => failed !== undefined)
  )
    defects.push({ id: part, defect: "not-every-case-measured" });
  return { part, measured: measured.length, changed: measured.filter(hasChanged).length, defects };
}

function main([folder, ...parts]) {
  let failed = parts.length === 0;
  for (const part of parts) {
    const report = JSON.parse(readFileSync(`${folder}/${part}.json`, "utf8"));
    const { measured, changed, defects } = labVerdict(part, report);
    failed ||= defects.length > 0;
    const verdict = defects.length === 0 ? "PASS" : "FAIL";
    process.stdout.write(
      `${verdict} ${part}: ${measured} cases, ${changed} with a change, ${defects.length} defects\n`,
    );
  }
  process.exitCode = failed ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main(process.argv.slice(2));
