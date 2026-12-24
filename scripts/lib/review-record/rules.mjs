// The rules one record has to meet on its own: parts, readers, reports and findings
// (docs/qa/pre-push-review.md). Every function returns the problems it sees as sentences.

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";

import { linesBetween } from "./git.mjs";

export const ROLES = Object.freeze(["code", "documents", "tests"]);
/** The most changed lines of one part with more than one file, per role. */
export const LIMITS = Object.freeze({ code: 400, documents: 200, tests: 700 });
/** A change up to this size may have one reader with every role. */
export const SMALL_CHANGE = 400;

const GENERATED = [/(?:^|\/)(?:package-lock|npm-shrinkwrap)\.json$/u, /\.generated\.[a-z]+$/u];
const TEST = [/\.(?:test|spec)\.[cm]?[jt]sx?$/u, /(?:^|\/)(?:tests|__tests__|__fixtures__)\//u];
const DOCUMENT = [/\.mdx?$/u, /^design-system\//u, /^docs\/.*\.(?:html|svg|png|jpg)$/u];
const HAND_MADE = /(?:baseline|suppressions|allowlist|register)[^/]*$/u;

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

/** A report inside the record's folder that names every file its reader was given. */
export function reportProblems(folder, report, files) {
  if (!filled(report)) return ["has no report"];
  const path = normalize(report);
  if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
    return [`has a report outside the record's folder: ${report}`];
  }
  const full = join(folder, path);
  const text = existsSync(full) ? readFileSync(full, "utf8") : "";
  if (text.trim() === "") return [`has no written report at ${report}`];
  const unnamed = files.filter((file) => !text.includes(file));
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

/** Lines of the part, or of its files of one kind, as this clone can count them. */
function countedLines(git, part, kind) {
  let total = 0;
  for (const [path, [before, after]] of Object.entries(part.files)) {
    if (kind !== undefined && kindOf(path) !== kind) continue;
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
  const lines = countedLines(git, part, roles[0]) ?? part.lines;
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
  const repeated = [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
  const problems = repeated.map((name) => `reader ${name} took more than one part`);
  if (!filled(record.author)) problems.push('the record does not name its "author"');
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
  const twice = files.filter((path, index) => files.indexOf(path) !== index);
  return [...problems, ...twice.map((path) => `${path} is in more than one part`)];
}

/** The fix is a change a later round read, and the pushed file did not go back to before it. */
function fixProblem({ later, head }, finding) {
  if (!filled(finding.fix)) return "names no file that fixes it";
  const read = later.flatMap((round) =>
    round.parts.flatMap((part) => (part.files[finding.fix] ? [part.files[finding.fix]] : [])),
  );
  const fixes = read.filter(([before, after]) => before !== after);
  if (fixes.length === 0) return `has no later round that read the fix in ${finding.fix}`;
  if (fixes.some(([before]) => before === head(finding.fix))) {
    return `has its fix in ${finding.fix} taken back`;
  }
  return undefined;
}

function confirmedProblems(context, finding) {
  if (finding.preExisting === true) {
    return filled(finding.followUp) ? [] : ["was there before and names no follow-up"];
  }
  const missing = ["cause", "proof"].filter((key) => !filled(finding[key]));
  const problems = missing.map((key) => `names no ${key}`);
  const fix = fixProblem(context, finding);
  return fix === undefined ? problems : [...problems, fix];
}

function findingProblems(context, round, finding) {
  if (!isObject(finding)) return ["a finding is not an object"];
  const label = `finding "${String(finding.summary)}"`;
  const problems = [];
  if (!filled(finding.summary)) problems.push("has no summary");
  if (!round.parts.some((part) => part.id === finding.part)) problems.push("names no part");
  if (finding.status === "confirmed") problems.push(...confirmedProblems(context, finding));
  else if (finding.status !== "refuted") problems.push("is neither confirmed nor refuted");
  else if (!filled(finding.reason)) problems.push("is refuted without a reason");
  return problems.map((problem) => `${label} ${problem}`);
}

function findingsOfRound(context, round, later) {
  if (!Array.isArray(round.findings)) return ['has no list "findings"'];
  if (round.findings.length === 0) return [];
  const readers = round.parts.flatMap(readersOf).map(([reader]) => reader);
  const problems = round.findings.flatMap((finding) =>
    findingProblems({ ...context, later }, round, finding),
  );
  if (!filled(round.verifier) || readers.includes(round.verifier)) {
    problems.push("has findings and no verifier who was not one of its readers");
  }
  return problems;
}

const isStates = (states) =>
  Array.isArray(states) && states.length === 3 && states.every((state) => filled(state));
const isPart = (part) =>
  isObject(part) && isObject(part.files) && Object.values(part.files).every(isStates);
const isRound = (round) =>
  isObject(round) &&
  filled(round.base) &&
  Array.isArray(round.parts) &&
  round.parts.every(isPart) &&
  Object.values(round.generated ?? {}).every(isStates);

/** Whether the rest of the rules can read the record at all. */
export function isRecord(record) {
  return isObject(record) && Array.isArray(record.rounds) && record.rounds.every(isRound);
}

/** The problems of one record; `head` gives the pushed state of a path. */
export function recordProblems({ git, folder, head }, record) {
  const rounds = record.rounds.flatMap((round, index) => {
    const parts = round.parts.map((part) => countedLines(git, part) ?? part.lines);
    const roundLines = parts.reduce((sum, lines) => sum + (Number(lines) || 0), 0);
    const context = { git, folder, head, roundLines };
    const problems = [
      ...round.parts.flatMap((part) => partProblems(context, part)),
      ...roleProblems(round),
      ...findingsOfRound(context, round, record.rounds.slice(index + 1)),
    ];
    return problems.map((problem) => `round ${String(index + 1)}: ${problem}`);
  });
  return [...readerProblems(record), ...rounds];
}
