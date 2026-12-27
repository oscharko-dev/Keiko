// The rules one record has to meet on its own: parts, readers, reports and findings
// (docs/qa/pre-push-review.md). Every function returns the problems it sees as sentences.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";

import { linesBetween, mergedState } from "./git.mjs";

export const ROLES = Object.freeze(["code", "documents", "tests"]);
const SEVERITIES = Object.freeze(["high", "medium", "low"]);
/** The defect classes the runs are compared by. */
const CLASSES = Object.freeze([
  "order",
  "failure-state",
  "identity",
  "input",
  "approval",
  "sibling-path",
  "lost-signal",
  "unbounded",
  "text",
  "test",
  "other",
]);
/** The most changed lines of one part with more than one file, per role. */
export const LIMITS = Object.freeze({ code: 400, documents: 200, tests: 700 });
/** A change up to this size may have one reader with every role. */
export const SMALL_CHANGE = 400;

const GENERATED = [/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u, /\.generated\.[a-z]+$/u];
const TEST = [/\.(?:test|spec)\.[cm]?[jt]sx?$/u, /(?:^|\/)(?:tests|__tests__|__fixtures__)\//u];
// The programs under design-system/ are code: generators read them into shipped sources.
const DOCUMENT = [
  /\.mdx?$/u,
  /^design-system\/(?!.*\.[cm]?[jt]sx?$)/u,
  /^docs\/.*\.(?:html|svg|png|jpg)$/u,
];
// Data files only: a program with such a word in its name is code.
const HAND_MADE = /(?:baseline|suppressions|allowlist|register)[^/]*\.(?:json|txt|ya?ml|tsv|csv)$/u;
const COMMIT = /^[0-9a-f]{40,64}$/u;
const STATE = /^(?:0|(?:100644|100755|120000|160000):[0-9a-f]{40,64})$/u;

/** What kind of file a path is; "generated" files are proven by their generator, not read. */
export function kindOf(path) {
  if (GENERATED.some((pattern) => pattern.test(path))) return "generated";
  if (TEST.some((pattern) => pattern.test(path))) return "tests";
  return DOCUMENT.some((pattern) => pattern.test(path)) ? "documents" : "code";
}

/** The role a file is read under: data made by hand belongs to a tests part, like a test. */
export const roleOf = (path) => (HAND_MADE.test(path) ? "tests" : kindOf(path));

const filled = (value) => typeof value === "string" && value.trim() !== "";
/** One person, however their name is written into the record. */
export const person = (name) => (filled(name) ? name.trim() : name);
export const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const listOf = (value) => (Array.isArray(value) ? value : []);

/** A report path of a record: below `reports/`, wherever it was written. */
export function reportPath(report) {
  const path = filled(report) ? normalize(report) : "";
  return path.startsWith(`reports${sep}`) ? path : undefined;
}

/** Whether a ledger names exactly this file, not a longer path or name that contains it. */
function names(text, file) {
  const literal = file.replaceAll(/[$()*+.?[\\\]^{|}]/gu, String.raw`\$&`);
  return new RegExp(String.raw`(?<![\w./-])${literal}(?![\w/-]|\.\w)`, "u").test(text);
}

/** A written report of the record's folder that names every file its reader was given. */
export function reportProblems(folder, report, files) {
  if (!filled(report)) return ["has no report"];
  const path = reportPath(report);
  if (path === undefined) return [`has a report outside reports/: ${report}`];
  const full = join(folder, path);
  const text = existsSync(full) && statSync(full).isFile() ? readFileSync(full, "utf8") : "";
  if (text.trim() === "") return [`has no written report at ${report}`];
  const unnamed = files.filter((file) => !names(text, file));
  return unnamed.map((file) => `has a report without a ledger line naming ${file}`);
}

function readersOf(part) {
  const second = part.risk === true ? [[part.secondReader, part.secondReport]] : [];
  return [[part.reader, part.report], ...second];
}

function fileRoleProblems(part) {
  return Object.keys(part.files).flatMap((path) => {
    if (kindOf(path) === "generated") {
      return [`lists the generated file ${path}; put it under "generated"`];
    }
    const role = roleOf(path);
    if (listOf(part.roles).includes(role)) return [];
    return [`holds the ${role} file ${path} without the ${role} role`];
  });
}

/** Lines of the part, as this clone can count them. */
function countedLines(git, part) {
  let total = 0;
  for (const [before, after] of Object.values(part.files)) {
    const lines = linesBetween(git, before, after);
    if (lines === undefined) return undefined;
    total += lines;
  }
  return total;
}

function sizeProblems(git, part, roundLines) {
  const counted = countedLines(git, part);
  if (!Number.isInteger(part.lines)) return ["does not name its size in lines"];
  if (counted !== undefined && counted !== part.lines) {
    return [`names ${String(part.lines)} changed lines, its files have ${String(counted)}`];
  }
  const roles = listOf(part.roles);
  if (roles.length !== 1 && roundLines > SMALL_CHANGE) {
    return [`has ${String(roles.length)} roles; only a small change has one reader for all`];
  }
  if (roundLines <= SMALL_CHANGE || Object.keys(part.files).length < 2) return [];
  const limit = LIMITS[roles[0]];
  const lines = counted ?? part.lines;
  if (lines <= limit) return [];
  return [`is too large: ${String(lines)} changed lines, ${roles[0]} allows ${String(limit)}`];
}

const isAmount = (value) => typeof value === "number" && value > 0;

function partProblems({ git, folder, roundLines }, part) {
  const files = Object.keys(part.files);
  const problems = [...fileRoleProblems(part), ...sizeProblems(git, part, roundLines)];
  const roles = listOf(part.roles);
  if (roles.length === 0 || roles.some((role) => !ROLES.includes(role))) {
    problems.push(`needs roles out of ${ROLES.join(", ")}`);
  }
  if (roles.includes("code") && files.length > 0 && typeof part.risk !== "boolean") {
    problems.push('does not say whether it carries security or data risk ("risk")');
  }
  for (const key of ["tokens", "minutes"]) {
    if (!isAmount(part[key]))
      problems.push(`does not name its ${key}, as the reader's run reports them`);
  }
  for (const [reader, report] of readersOf(part)) {
    if (!filled(reader)) problems.push("has no reader");
    problems.push(...reportProblems(folder, report, files));
  }
  return problems.map((problem) => `part ${String(part.id)} ${problem}`);
}

/** Every reader is a fresh one and none wrote the change. */
function readerProblems(record) {
  const readers = record.rounds.flatMap((round) => round.parts.flatMap(readersOf));
  const names = readers.map(([reader]) => person(reader)).filter(filled);
  const twice = (list) => [...new Set(list.filter((item, index) => list.indexOf(item) !== index))];
  const problems = twice(names).map((name) => `reader ${name} took more than one part`);
  const reports = readers.map(([, report]) => reportPath(report)).filter(Boolean);
  problems.push(...twice(reports).map((path) => `${path} is the report of two readers`));
  const read = record.rounds.length + (record.mergeChecks ?? []).length;
  if (read > 0 && !filled(record.author)) problems.push('the record does not name its "author"');
  if (names.includes(person(record.author))) problems.push("the author is named as a reader");
  return problems;
}

/** The roles a round needs, whichever files its parts hold. */
function roleProblems(round) {
  const roles = new Set(round.parts.flatMap((part) => listOf(part.roles)));
  const files = round.parts.flatMap((part) => Object.keys(part.files));
  const problems = [];
  if (!roles.has("documents")) problems.push("no reader has the documents role");
  if (files.some((path) => kindOf(path) === "code") && !roles.has("tests")) {
    problems.push("code changed and no reader has the tests role");
  }
  for (const path of Object.keys(round.generated ?? {})) {
    if (kindOf(path) !== "generated") problems.push(`${path} is not a generated file; read it`);
  }
  const twice = files.filter((path, index) => files.indexOf(path) !== index);
  return [...problems, ...twice.map((path) => `${path} is in more than one part`)];
}

const filesOf = (round) => [...round.parts.map((part) => part.files), round.generated ?? {}];

const readsOf = (rounds, path) =>
  rounds.flatMap(filesOf).flatMap((files) => (Object.hasOwn(files, path) ? [files[path]] : []));

/**
 * Where the finding's round read the fix file, what is pushed has to differ from what it read by more
 * than what `dev` brought since; that it was read is the coverage rule's part. Else a later round of the same record has to have read a
 * change of the file. Only recorded states are compared, never a commit, so that the answer is the
 * same in every clone.
 */
function fixProblem({ git, own, head, onDev }, round, finding) {
  const { fix } = finding;
  const [seen] = filled(fix) ? readsOf([round], fix) : [];
  if (seen !== undefined) {
    const [, read, under] = seen;
    // What was read is never the fix, also where `dev` cannot be merged with it.
    const unfixed = [read, mergedState(git, under, read, onDev(fix))];
    if (!unfixed.includes(head(fix))) return undefined;
    return `has ${fix} as it was when the finding was raised, apart from what dev brought: not fixed, or taken back`;
  }
  const later = filled(fix) ? readsOf(own.slice(own.indexOf(round) + 1), fix) : [];
  const changed = later.find(([before, after]) => before !== after);
  if (changed !== undefined) {
    const [before, , under] = changed;
    if (![before, mergedState(git, under, before, onDev(fix))].includes(head(fix)))
      return undefined;
    return `has ${fix} as it was before the change a later round read, apart from what dev brought: taken back`;
  }
  // Given back to `dev`: nothing is left to read, but a round of this record has to have read it once.
  if (filled(fix) && readsOf(own, fix).length > 0 && head(fix) === onDev(fix)) return undefined;
  return `names no file that changed after it: name one that its round read, or that a later round read`;
}

function confirmedProblems(context, round, finding) {
  if (finding.preExisting === true) {
    return filled(finding.followUp) ? [] : ["was there before and names no follow-up"];
  }
  const missing = ["cause", "proof"].filter((key) => !filled(finding[key]));
  const problems = missing.map((key) => `names no ${key}`);
  const fix = fixProblem(context, round, finding);
  return fix === undefined ? problems : [...problems, fix];
}

function findingProblems(context, round, finding) {
  if (!isObject(finding)) return ["a finding is not an object"];
  const label = `finding "${String(finding.summary)}"`;
  const problems = [];
  if (!filled(finding.summary)) problems.push("has no summary");
  if (!round.parts.some((part) => part.id === finding.part)) problems.push("names no part");
  if (!SEVERITIES.includes(finding.severity)) {
    problems.push(`needs a severity out of ${SEVERITIES.join(", ")}`);
  }
  if (!CLASSES.includes(finding.class)) problems.push(`needs a class out of ${CLASSES.join(", ")}`);
  if (finding.status === "confirmed") problems.push(...confirmedProblems(context, round, finding));
  else if (finding.status !== "refuted") problems.push("is neither confirmed nor refuted");
  else if (!filled(finding.reason)) problems.push("is refuted without a reason");
  return problems.map((problem) => `${label} ${problem}`);
}

function findingsOfRound(context, record, round) {
  if (!Array.isArray(round.findings)) return ['has no list "findings"'];
  if (round.findings.length === 0) return [];
  const parts = record.rounds.flatMap((each) => each.parts);
  const readers = parts.flatMap(readersOf).map(([reader]) => person(reader));
  const own = { ...context, own: record.rounds };
  const problems = round.findings.flatMap((finding) => findingProblems(own, round, finding));
  const verifier = person(round.verifier);
  if (!filled(verifier) || [...readers, person(record.author)].includes(verifier)) {
    problems.push(
      "has findings and no verifier who was neither a reader of this record nor its author",
    );
  }
  return problems;
}

const isStates = (states) =>
  Array.isArray(states) &&
  states.length === 3 &&
  states.every((state) => typeof state === "string" && STATE.test(state));
const isFiles = (files) => isObject(files) && Object.values(files).every(isStates);
const isPart = (part) => isObject(part) && isFiles(part.files);
const isRound = (round) =>
  isObject(round) &&
  [round.base, round.to].every((commit) => COMMIT.test(String(commit))) &&
  Array.isArray(round.parts) &&
  round.parts.every(isPart) &&
  isFiles(round.generated ?? {});

/** Whether the rest of the rules can read the record at all. */
export function isRecord(record) {
  return (
    isObject(record) &&
    /^[0-9a-f]{16}$/u.test(String(record.id)) &&
    Array.isArray(record.rounds) &&
    record.rounds.every(isRound) &&
    Array.isArray(record.mergeChecks ?? [])
  );
}

/**
 * The problems of one record; `head` gives the pushed state of a path, `onDev` the one on `dev`.
 */
export function recordProblems(context, record) {
  const { git } = context;
  const rounds = record.rounds.flatMap((round, index) => {
    const parts = round.parts.map((part) => countedLines(git, part) ?? part.lines);
    const roundLines = parts.reduce((sum, lines) => sum + (Number(lines) || 0), 0);
    const problems = [
      ...round.parts.flatMap((part) => partProblems({ ...context, roundLines }, part)),
      ...roleProblems(round),
      ...findingsOfRound(context, record, round),
    ];
    return problems.map((problem) => `round ${String(index + 1)}: ${problem}`);
  });
  return [...readerProblems(record), ...rounds];
}
