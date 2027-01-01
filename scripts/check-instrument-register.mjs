#!/usr/bin/env node
// Instrument register gate (#4858, stage 1).
//
//   node scripts/check-instrument-register.mjs                      # validate the register
//   node scripts/check-instrument-register.mjs --release [--today YYYY-MM-DD]
//
// The register and its installed-lab extension list the instruments whose verdicts inform
// decisions about Keiko, with their reference standards, measurement system analysis (MSA)
// and current status. The register checks the following rules.
//
//   1. SHAPE       every entry has exactly the documented fields, a unique kebab-case id and a
//                  known kind and status.
//   2. RELEASED    an instrument may be "released" with known-good and known-bad references, evidence,
//                  a repeatability result, a minimal detectable effect, a verification date and,
//                  when a model judges, an agreement study.
//   3. NOT RELEASED a "provisional" or "blocked" instrument names its reason and a tracking issue,
//                  so no instrument is quietly half-trusted.
//   4. PATHS       entry points and evidence inside this repository exist.
//   5. RELEASE     with --release, every release-critical instrument must be released and inside
//                  its verification interval. A release decided on an unproven instrument is a
//                  decision on a guess.
//
// Exit 0 when the contract holds, 1 with a report otherwise, 2 when the register cannot be read.

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { compareStrings } from "./lib/compare-strings.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REGISTER_PATH = "docs/qa/instruments/register.json";
const MSA_DIRECTORY = "docs/qa/instruments/msa/";
const LAB_REGISTER_PATH = "docs/qa/instruments/release-lab/entries.json";
export const THIS_REPOSITORY = "oscharko-dev/Keiko";
export const INSTRUMENT_KINDS = Object.freeze([
  "benchmark",
  "gate-family",
  "mutation",
  "performance-evidence",
  "release-lab",
  "stability",
]);
export const INSTRUMENT_STATUSES = Object.freeze(["released", "provisional", "blocked"]);

const ENTRY_KEYS = [
  "id",
  "title",
  "kind",
  "repository",
  "entryPoints",
  "versionSource",
  "releaseCritical",
  "judgedByModel",
  "status",
  "statusReason",
  "trackingIssue",
  "reference",
  "msa",
  "verification",
];
const REFERENCE_KEYS = ["knownGood", "knownBad", "evidence"];
const MSA_KEYS = ["repeatability", "minimalDetectableEffect", "stability", "agreement", "evidence"];
const VERIFICATION_KEYS = ["lastVerified", "intervalDays"];
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const DAY_MS = 86_400_000;

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function optionalText(value) {
  return value === null || text(value);
}

function exactKeys(value, keys, label) {
  if (!isObject(value)) return [`${label} must be an object`];
  const actual = Object.keys(value).sort(compareStrings);
  const expected = [...keys].sort(compareStrings);
  const missing = expected.filter((key) => !actual.includes(key));
  const unknown = actual.filter((key) => !expected.includes(key));
  return [
    ...missing.map((key) => `${label} lacks "${key}"`),
    ...unknown.map((key) => `${label} has unknown field "${key}"`),
  ];
}

function parseDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== value ? null : time;
}

function nonEmptyTextList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(text);
}

function issueNumberOrNull(value) {
  return value === null || (Number.isInteger(value) && value > 0);
}

// Each field check: a predicate over the entry and the problem it names when the predicate fails.
const FIELD_CHECKS = [
  [(entry) => typeof entry.id === "string" && ID.test(entry.id), "id must be kebab-case"],
  [(entry) => text(entry.title), "needs a title"],
  [(entry) => INSTRUMENT_KINDS.includes(entry.kind), "has an unknown kind"],
  [(entry) => INSTRUMENT_STATUSES.includes(entry.status), "has an unknown status"],
  [
    (entry) => typeof entry.repository === "string" && REPOSITORY.test(entry.repository),
    "repository is not owner/name",
  ],
  [(entry) => nonEmptyTextList(entry.entryPoints), "needs at least one entry point"],
  [(entry) => text(entry.versionSource), "needs a version source"],
  [(entry) => typeof entry.releaseCritical === "boolean", "releaseCritical must be boolean"],
  [(entry) => typeof entry.judgedByModel === "boolean", "judgedByModel must be boolean"],
  [(entry) => optionalText(entry.statusReason), "statusReason must be text or null"],
  [
    (entry) => issueNumberOrNull(entry.trackingIssue),
    "trackingIssue must be an issue number or null",
  ],
];

function shapeProblems(entry, label) {
  return FIELD_CHECKS.filter(([valid]) => !valid(entry)).map(
    ([, problem]) => `${label} ${problem}`,
  );
}

function nestedProblems(entry, label) {
  const problems = [
    ...exactKeys(entry.reference, REFERENCE_KEYS, `${label} reference`),
    ...exactKeys(entry.msa, MSA_KEYS, `${label} msa`),
    ...exactKeys(entry.verification, VERIFICATION_KEYS, `${label} verification`),
  ];
  if (problems.length > 0) return problems;
  for (const [group, value] of [...Object.entries(entry.reference), ...Object.entries(entry.msa)]) {
    if (!optionalText(value)) problems.push(`${label} ${group} must be text or null`);
  }
  const { lastVerified, intervalDays } = entry.verification;
  if (lastVerified !== null && parseDate(lastVerified) === null) {
    problems.push(`${label} lastVerified must be a YYYY-MM-DD date or null`);
  }
  if (!Number.isInteger(intervalDays) || intervalDays < 1) {
    problems.push(`${label} intervalDays must be a positive integer`);
  }
  return problems;
}

/** Rule 2 and 3: what a status promises must be backed by the entry. */
function statusProblems(entry, label) {
  if (entry.status !== "released") {
    return text(entry.statusReason) && entry.trackingIssue !== null
      ? []
      : [`${label} is ${entry.status} and must name its reason and a tracking issue`];
  }
  const required = [
    [entry.reference.knownGood, "a known-good reference"],
    [entry.reference.knownBad, "a known-bad reference"],
    [entry.reference.evidence, "negative-control evidence"],
    [entry.msa.repeatability, "a repeatability result"],
    [entry.msa.minimalDetectableEffect, "a minimal detectable effect"],
    [entry.msa.evidence, "MSA evidence"],
    [entry.verification.lastVerified, "a verification date"],
  ];
  if (entry.judgedByModel) required.push([entry.msa.agreement, "a judge agreement study"]);
  return required
    .filter(([value]) => !text(value))
    .map(([, what]) => `${label} is released without ${what}`);
}

function studyFile(root, components) {
  let current = root;
  for (const [index, component] of components.entries()) {
    current = join(current, component);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return true; // pathProblems reports the missing file.
    if (index === components.length - 1) return stat.isFile();
    if (!stat.isDirectory()) return false;
  }
  return false;
}

function studyProblems(entry, label, root) {
  const path = entry.msa.evidence;
  if (entry.status !== "released" || !text(path)) return [];
  const issue = [`${label} needs an MSA study under ${MSA_DIRECTORY}`];
  if (!path.startsWith(MSA_DIRECTORY) || path.includes("\\") || path.includes("\0")) return issue;
  const components = path.split("/");
  if (components.some((part) => !part || part === "." || part === "..")) return issue;
  if (entry.repository !== THIS_REPOSITORY || studyFile(root, components)) return [];
  return issue;
}

function outside(root, target) {
  const local = relative(root, target);
  return isAbsolute(local) || local === ".." || local.startsWith(`..${sep}`);
}

/** Rule 4: repository-relative paths of this repository must exist. */
function pathProblems(entry, label, root) {
  if (entry.repository !== THIS_REPOSITORY) return [];
  const paths = [...entry.entryPoints, entry.reference.evidence, entry.msa.evidence];
  return paths
    .filter((path) => text(path) && !/^https?:\/\//u.test(path))
    .flatMap((path) => {
      const target = resolve(root, path);
      if (isAbsolute(path) || outside(root, target)) {
        return [`${label} names a path outside the repository: ${path}`];
      }
      if (!existsSync(target)) return [`${label} names a missing path: ${path}`];
      return outside(realpathSync(root), realpathSync(target))
        ? [`${label} names a path outside the repository: ${path}`]
        : [];
    });
}

function entryProblems(entry, index, root) {
  const label =
    isObject(entry) && text(entry.id) ? `instrument "${entry.id}"` : `instrument #${index + 1}`;
  const keys = exactKeys(entry, ENTRY_KEYS, label);
  if (keys.length > 0) return keys;
  const shape = [...shapeProblems(entry, label), ...nestedProblems(entry, label)];
  if (shape.length > 0) return shape;
  return [
    ...statusProblems(entry, label),
    ...studyProblems(entry, label, root),
    ...pathProblems(entry, label, root),
  ];
}

/** Validates a parsed register; returns the list of contract violations (rules 1-4). */
export function registerProblems(register, root = ROOT) {
  if (!isObject(register) || register.schemaVersion !== 1 || !Array.isArray(register.instruments)) {
    return ["register must be { schemaVersion: 1, instruments: [...] }"];
  }
  if (register.instruments.length === 0) return ["register lists no instrument"];
  const problems = register.instruments.flatMap((entry, index) =>
    entryProblems(entry, index, root),
  );
  const seen = new Set();
  for (const entry of register.instruments) {
    if (!isObject(entry) || !text(entry.id)) continue;
    if (seen.has(entry.id)) problems.push(`instrument id "${entry.id}" is listed twice`);
    seen.add(entry.id);
  }
  return problems;
}

// Each file must stand alone. Check the union for collisions only after both parts pass their
// own contract, so an empty or malformed part cannot disappear into the other one's entries.
export function readInstrumentRegister(root = ROOT) {
  const sources = [REGISTER_PATH, LAB_REGISTER_PATH];
  const parts = sources.map((path) => JSON.parse(readFileSync(join(root, path), "utf8")));
  const problems = parts.flatMap((part, index) =>
    registerProblems(part, root).map((problem) => `${sources[index]}: ${problem}`),
  );
  if (problems.length > 0) return { problems };
  const register = { schemaVersion: 1, instruments: parts.flatMap((part) => part.instruments) };
  return { register, problems: registerProblems(register, root) };
}

/** Rule 5: the release-critical instruments that may not decide a release on `today`. Call it only
 * on a register that `registerProblems` accepted. */
export function releaseBlockers(register, today) {
  const now = parseDate(today);
  if (now === null) throw new TypeError("today must be a YYYY-MM-DD date");
  return register.instruments
    .filter((entry) => entry.releaseCritical)
    .flatMap((entry) => {
      if (entry.status !== "released")
        return [`${entry.id} is ${entry.status}: ${entry.statusReason}`];
      const due =
        parseDate(entry.verification.lastVerified) + entry.verification.intervalDays * DAY_MS;
      return due < now
        ? [
            `${entry.id} is overdue for verification since ${new Date(due).toISOString().slice(0, 10)}`,
          ]
        : [];
    });
}

/** A Markdown overview of the register: one row per instrument. */
export function formatRegister(register) {
  const rows = register.instruments.map(
    (entry) =>
      `| ${entry.id} | ${entry.kind} | ${entry.status} | ${entry.releaseCritical ? "yes" : "no"} | ${entry.verification.lastVerified ?? "never"} |`,
  );
  return [
    "| Instrument | Kind | Status | Release-critical | Last verified |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function parseArgs(argv) {
  let release = false;
  let today = new Date().toISOString().slice(0, 10);
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--release") {
      release = true;
    } else if (argv[index] === "--today") {
      today = argv[index + 1];
      index += 1;
      if (parseDate(today) === null) throw new TypeError("--today needs a YYYY-MM-DD date");
    } else {
      throw new TypeError(`unknown argument ${String(argv[index])}`);
    }
  }
  return { release, today };
}

function failureReport(title, lines) {
  const items = lines.map((line) => "  - " + line).join("\n");
  return `${title} (${String(lines.length)})\n${items}`;
}

export function cli(argv, { root = ROOT, log = console.log, error = console.error } = {}) {
  let options;
  let loaded;
  try {
    options = parseArgs(argv);
    loaded = readInstrumentRegister(root);
  } catch (error_) {
    error(
      `check-instrument-register: ${error_ instanceof Error ? error_.message : String(error_)}`,
    );
    return 2;
  }
  const { register, problems } = loaded;
  if (problems.length > 0) {
    error(failureReport("FAIL instrument register", problems));
    return 1;
  }
  if (options.release) {
    const blockers = releaseBlockers(register, options.today);
    if (blockers.length > 0) {
      error(failureReport("FAIL release-critical instruments", blockers));
      return 1;
    }
  }
  log(`PASS instrument register\n\n${formatRegister(register)}`);
  return 0;
}

if (isMainModule(import.meta.url)) {
  process.exitCode = cli(process.argv.slice(2));
}
