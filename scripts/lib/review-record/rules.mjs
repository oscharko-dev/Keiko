// The rules one record has to meet on its own: parts, readers, reports and findings
// (docs/qa/pre-push-review.md). Every function returns the problems it sees as sentences.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";

import { linesBetween, stateIn } from "./git.mjs";

export const ROLES = Object.freeze(["code", "documents", "tests"]);
/** The most changed lines of one part with more than one file, per role. */
export const LIMITS = Object.freeze({ code: 400, documents: 200, tests: 700 });
/** A change up to this size may have one reader with every role. */
export const SMALL_CHANGE = 400;

const GENERATED = [/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u, /\.generated\.[a-z]+$/u];
const TEST = [/\.(?:test|spec)\.[cm]?[jt]sx?$/u, /(?:^|\/)(?:tests|__tests__|__fixtures__)\//u];
const DOCUMENT = [/\.mdx?$/u, /^design-system\//u, /^docs\/.*\.(?:html|svg|png|jpg)$/u];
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

const filled = (value) => typeof value === "string" && value.trim() !== "";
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
  const literal = file.replaceAll(/[$()*+.?[\\\]^{|}]/gu, "\\$&");
  return new RegExp(`(?<![\\w./-])${literal}(?![\\w/-]|\\.\\w)`, "u").test(text);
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
    const kind = kindOf(path);
    const roles = listOf(part.roles);
    if (kind === "generated") return [`lists the generated file ${path}; put it under "generated"`];
    if (roles.includes(kind) || (roles.includes("tests") && HAND_MADE.test(path))) return [];
    return [`holds the ${kind} file ${path} without the ${kind} role`];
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
  for (const [reader, report] of readersOf(part)) {
    if (!filled(reader)) problems.push("has no reader");
    problems.push(...reportProblems(folder, report, files));
  }
  return problems.map((problem) => `part ${String(part.id)} ${problem}`);
}

/** Every reader is a fresh one and none wrote the change. */
function readerProblems(record) {
  const readers = record.rounds.flatMap((round) => round.parts.flatMap(readersOf));
  const names = readers.map(([reader]) => reader).filter(filled);
  const twice = (list) => [...new Set(list.filter((item, index) => list.indexOf(item) !== index))];
  const problems = twice(names).map((name) => `reader ${name} took more than one part`);
  const reports = readers.map(([, report]) => report).filter(filled);
  problems.push(...twice(reports).map((path) => `${path} is the report of two readers`));
  const read = record.rounds.length + (record.mergeChecks ?? []).length;
  if (read > 0 && !filled(record.author)) problems.push('the record does not name its "author"');
  if (names.includes(record.author)) problems.push("the author is named as a reader");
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

/** What the file was when the finding was raised: as its round read it, else as that round's head. */
function raisedState(git, round, path) {
  const read = filesOf(round).find((files) => files[path] !== undefined);
  if (read !== undefined) return read[path][1];
  const known = git.run(["cat-file", "-e", `${round.to}^{commit}`]).status === 0;
  return known ? stateIn(git, round.to, path) : undefined;
}

const insideRepository = (path) =>
  filled(path) && !path.startsWith("/") && !path.split("/").includes("..");

const readsOf = (rounds, path) =>
  rounds.flatMap(filesOf).flatMap((files) => (files[path] === undefined ? [] : [files[path]]));

/**
 * The fix is a change that another round read, or the file is back to what `dev` has, so that there
 * is nothing to read. What is pushed did not go back to the state the finding was raised on, also not
 * as a merge with what `dev` brought since. Where this clone cannot tell that state, only a later
 * round of the same record shows the fix.
 */
function fixProblem({ git, rounds, own, head, onDev, merged }, round, finding) {
  if (!insideRepository(finding.fix)) return "names no file that fixes it";
  const raised = raisedState(git, round, finding.fix);
  const now = head(finding.fix);
  if (raised !== undefined && (now === raised || now === merged(finding.fix, raised, round.base))) {
    return `has ${finding.fix} as it was when the finding was raised: not fixed, or taken back`;
  }
  const others =
    raised === undefined
      ? own.slice(own.indexOf(round) + 1)
      : rounds.filter((other) => other !== round);
  if (
    readsOf(others, finding.fix).some(([before, after]) => before !== after && after !== raised)
  ) {
    return undefined;
  }
  // Only a file that a round has read can be given back; a mistyped path is on `dev` as well.
  const known = raised !== undefined && readsOf(rounds, finding.fix).length > 0;
  if (known && now === onDev(finding.fix)) return undefined;
  return `has no other round that read the fix in ${finding.fix}`;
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
  if (finding.status === "confirmed") problems.push(...confirmedProblems(context, round, finding));
  else if (finding.status !== "refuted") problems.push("is neither confirmed nor refuted");
  else if (!filled(finding.reason)) problems.push("is refuted without a reason");
  return problems.map((problem) => `${label} ${problem}`);
}

function findingsOfRound(context, record, round) {
  if (!Array.isArray(round.findings)) return ['has no list "findings"'];
  if (round.findings.length === 0) return [];
  const readers = round.parts.flatMap(readersOf).map(([reader]) => reader);
  const own = { ...context, own: record.rounds };
  const problems = round.findings.flatMap((finding) => findingProblems(own, round, finding));
  if (!filled(round.verifier) || [...readers, record.author].includes(round.verifier)) {
    problems.push("has findings and no verifier who was neither one of its readers nor the author");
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
 * The problems of one record. `rounds` are those of all records, so that a fix read elsewhere
 * counts; `head` gives the pushed state of a path, `merged` what a clean merge makes of one.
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
