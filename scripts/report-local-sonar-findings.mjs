#!/usr/bin/env node
// Turns the local SonarQube issue payload into the pre-push answer: which findings land on files
// this branch changed. Reads the payload on stdin; `docker/gates/run-sonar.sh` supplies it.
//
// This exists because `npm run check:sonar-rules` cannot see the rules that keep costing us CI
// rounds. eslint-plugin-sonarjs carries 279 rules in every published version up to 4.2.0; the full
// SonarJS analyzer carries hundreds more, and S7755, S7778, S7786 and S7776 are in that gap. Only a
// real analyzer finds them before the push instead of after it.
//
// It reports, it does not judge: the verdict stays with SonarCloud on the pull request. What it owes
// the reader is an honest count and no silent truncation - a finding it cannot place is listed, not
// dropped.

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { resolveHostExecutable } from "./lib/host-executable.mjs";

const SCOPE_CHANGED = "changed";
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export function parseIssuePayload(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new TypeError("the SonarQube issue payload is empty");
  }
  const payload = JSON.parse(text);
  if (!Array.isArray(payload.issues)) {
    throw new TypeError("the SonarQube issue payload carries no issue list");
  }
  return payload;
}

/** `keiko-local:scripts/foo.mjs` -> `scripts/foo.mjs`. A component without a path stays as it is. */
export function componentPath(component) {
  if (typeof component !== "string") return "";
  const separator = component.indexOf(":");
  return separator < 0 ? component : component.slice(separator + 1);
}

// C0 and C1 control characters, named by code point rather than written into a pattern: a control
// character in source is invisible to a reviewer, and every regular-expression form of this range
// is rejected by `no-control-regex` for exactly that reason.
const C0_LAST = 0x1f;
const DELETE_CHARACTER = 0x7f;
const C1_LAST = 0x9f;

function isControlCharacter(character) {
  const codePoint = character.codePointAt(0) ?? 0;
  return codePoint <= C0_LAST || (codePoint >= DELETE_CHARACTER && codePoint <= C1_LAST);
}

const MAX_FIELD_LENGTH = 300;

/**
 * The analyzer is a connector, and connector output is untrusted text (AGENTS.md §7). A message
 * carrying an ANSI escape or a newline would rewrite the terminal report around it, so every field
 * that reaches the output is stripped of control characters and bounded in length first. The text
 * itself is kept — a finding you cannot read is a finding you cannot fix — but it can no longer
 * forge the report's own structure.
 */
export function sanitizeField(value, fallback) {
  if (typeof value !== "string") return fallback;
  const stripped = [...value]
    .map((c) => (isControlCharacter(c) ? " " : c))
    .join("")
    .trim();
  if (stripped === "") return fallback;
  return stripped.length > MAX_FIELD_LENGTH ? `${stripped.slice(0, MAX_FIELD_LENGTH)}…` : stripped;
}

/**
 * Rules the pinned image's built-in "Sonar way comprehensive" still activates and SonarCloud's
 * profile of the same name does not. SonarCloud dropped `css:S9423` (`!important`) from its CSS
 * profile on 2026-11-19 and closed that rule's issues on `dev` as removed, so a changed stylesheet
 * showed findings SonarCloud never reports. Such a finding is left out and counted, never hidden.
 * A rule is listed only on evidence from SonarCloud's profile API (docs/qa/local-sonar.md).
 */
export const RULES_SONARCLOUD_DOES_NOT_ACTIVATE = Object.freeze(["css:S9423"]);

/** The lines a `git diff -U0` adds or rewrites, per new path. */
export function parseAddedLines(diff) {
  const added = new Map();
  let header = false;
  let ranges;
  for (const line of diff.split("\n")) {
    // Only the `+++` of a file header names a file; an added line may begin the same way.
    if (line.startsWith("diff --git ")) header = true;
    else if (line.startsWith("@@ ")) header = false;
    if (header && line.startsWith("+++ ")) {
      ranges = [];
      // Git ends a header whose path holds a space with a tab.
      added.set(line.slice("+++ b/".length).replace(/\t$/u, ""), ranges);
      continue;
    }
    const hunk = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (hunk === null || ranges === undefined) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    if (count > 0) ranges.push([start, start + count - 1]);
  }
  return added;
}

function textRanges(issue) {
  const line = issue.line === undefined ? undefined : { startLine: issue.line };
  const primary = { component: issue.component, textRange: issue.textRange ?? line };
  const secondary = (issue.flows ?? []).flatMap((flow) => flow.locations ?? []);
  return [primary, ...secondary].map((location) => ({
    path: componentPath(location.component ?? issue.component),
    range: location.textRange,
  }));
}

/**
 * Whether an issue sits on new code: one of its locations touches an added line. Everything that
 * cannot be placed counts, so it is listed and never dropped: a finding without a line, and a file
 * the diff does not show (not yet tracked by git).
 */
function onAddedLine(issue, added) {
  return textRanges(issue).some(({ path, range }) => {
    const ranges = added.get(path);
    if (ranges === undefined || typeof range?.startLine !== "number") return true;
    const last = range.endLine ?? range.startLine;
    return ranges.some(([start, end]) => range.startLine <= end && last >= start);
  });
}

function scopedIssues(payload, { scope, changed, added }) {
  if (scope !== SCOPE_CHANGED) return payload.issues;
  const touched = new Set(changed);
  const onFiles = payload.issues.filter((issue) => touched.has(componentPath(issue.component)));
  return added === undefined ? onFiles : onFiles.filter((issue) => onAddedLine(issue, added));
}

// `--no-renames` lists a moved file as added: every line of it counts, so nothing is missed.
function addedSince(base) {
  const result = spawnSync(
    resolveHostExecutable("git"),
    [
      "-c",
      "core.quotepath=false",
      "diff",
      "-U0",
      "--no-renames",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      base,
      "--",
    ],
    { cwd: REPOSITORY_ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  if (result.status !== 0) throw new Error("the new lines cannot be read from git");
  return parseAddedLines(result.stdout);
}

function isCloudInactive(issue, inactive) {
  return typeof issue.rule === "string" && inactive.includes(issue.rule);
}

/** The scoped findings of rules SonarCloud does not activate, counted per rule. */
export function leftOutRules(payload, options, inactive = RULES_SONARCLOUD_DOES_NOT_ACTIVATE) {
  const counts = new Map();
  for (const issue of scopedIssues(payload, options)) {
    if (isCloudInactive(issue, inactive)) counts.set(issue.rule, (counts.get(issue.rule) ?? 0) + 1);
  }
  return counts;
}

export function selectFindings(payload, options, inactive = RULES_SONARCLOUD_DOES_NOT_ACTIVATE) {
  const selectedIssues = scopedIssues(payload, options).filter(
    (issue) => !isCloudInactive(issue, inactive),
  );
  return selectedIssues.map((issue) => ({
    rule: sanitizeField(issue.rule, "unknown"),
    severity: sanitizeField(issue.severity, "UNKNOWN"),
    path: sanitizeField(componentPath(issue.component), ""),
    line: typeof issue.line === "number" && Number.isSafeInteger(issue.line) ? issue.line : 0,
    message: sanitizeField(issue.message, ""),
  }));
}

// A PASS speaks only for what this server can measure, so every report says what it cannot.
const NOT_MEASURED =
  "local-sonar: not measured here: PowerShell, GitHub Actions, shell and Docker Compose rules, " +
  "taint analysis (a path or command built from input), some Docker, secrets and Python rules, " +
  "and rules newer than this server. " +
  "Only SonarCloud measures them (docs/qa/local-sonar.md).";

/**
 * Truncation is reported, never silent: a reader who sees 500 findings must be told that the server
 * had more, or they will read a capped list as a complete one.
 */
export function renderFindings(
  findings,
  payload,
  scope,
  leftOut = new Map(),
  indeterminate = isTruncated(payload),
) {
  const lines = findings.map(
    (finding) =>
      `  ${finding.severity} ${finding.rule}  ${finding.path}:${String(finding.line)}\n    ${finding.message}`,
  );
  const total = typeof payload.total === "number" ? payload.total : payload.issues.length;
  const capped = total > payload.issues.length;
  const subject = scope === SCOPE_CHANGED ? "the files you changed" : "this project";
  // An empty selection out of a capped list is no verdict: the finding may be among the rest.
  const clean = indeterminate
    ? `local-sonar: NOT MEASURED - no finding on ${subject} among those fetched.`
    : `local-sonar: PASS - no unresolved finding on ${subject}.`;
  const header =
    findings.length === 0
      ? clean
      : `local-sonar: ${String(findings.length)} finding(s) SonarCloud would likely report.`;
  const note = capped
    ? `\nlocal-sonar: NOTE - the server holds ${String(total)} finding(s); only ${String(payload.issues.length)} were fetched.`
    : "";
  const leftOutLines = [...leftOut].map(
    ([rule, count]) =>
      `local-sonar: left out ${String(count)} finding(s) of ${sanitizeField(rule, "unknown")}, a rule SonarCloud's profile does not activate.`,
  );
  return [header, ...lines, ...leftOutLines, NOT_MEASURED].join("\n") + note;
}

function changedFiles(raw) {
  return raw
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function changedFilesFromJson(raw) {
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    throw new TypeError("the changed-file JSON must be an array of strings");
  }
  return parsed;
}

export function isTruncated(payload) {
  const total = typeof payload.total === "number" ? payload.total : payload.issues.length;
  return total > payload.issues.length;
}

function truncatedVerdictIsIndeterminate(payload, scope, changed) {
  if (!isTruncated(payload)) return false;
  if (scope !== SCOPE_CHANGED) return true;
  return changed.length > 0;
}

/** With a new-code base, only findings on lines added since that commit are reported. */
function addedLines(io) {
  const since = io.newSince ?? process.env.KEIKO_SONAR_NEW_SINCE ?? "";
  if (since === "") return undefined;
  return (io.readAdded ?? addedSince)(since);
}

const escapeData = (value) => value.replaceAll("%", "%25");
const escapeProperty = (value) => escapeData(value).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** A pull request shows these at the line, while the other jobs are still running. */
export function annotations(findings) {
  return findings.map(
    (finding) =>
      `::error file=${escapeProperty(finding.path)},line=${String(finding.line)}::${escapeData(finding.rule)} ${escapeData(finding.message)}`,
  );
}

function changedScope(io) {
  const changedJson = io.changedJson ?? process.env.KEIKO_SONAR_CHANGED_JSON;
  return changedJson === undefined
    ? changedFiles(io.changed ?? process.env.KEIKO_SONAR_CHANGED ?? "")
    : changedFilesFromJson(changedJson);
}

function print(io, findings, report) {
  const log = io.log ?? writeOut;
  if ((io.githubActions ?? process.env.GITHUB_ACTIONS) !== "true") {
    log(report);
    return;
  }
  // The report quotes the analyzer. A runner reads a line beginning with `::` as a command, so
  // command processing is off while it is printed, under a token no finding can know.
  const token = randomUUID();
  log(`::stop-commands::${token}`);
  log(report);
  log(`::${token}::`);
  for (const line of annotations(findings)) log(line);
}

export function runLocalSonarReport(io = {}) {
  const scope = io.scope ?? process.env.KEIKO_SONAR_SCOPE ?? SCOPE_CHANGED;
  const changed = changedScope(io);
  const payload = parseIssuePayload(io.input ?? "");
  const added = addedLines(io);
  const findings = selectFindings(payload, { scope, changed, added });
  const leftOut = leftOutRules(payload, { scope, changed, added });
  const truncated = isTruncated(payload);
  const indeterminate = truncatedVerdictIsIndeterminate(payload, scope, changed);
  print(io, findings, renderFindings(findings, payload, scope, leftOut, indeterminate));
  return { findings, indeterminate, truncated };
}

async function readStdin(stream = process.stdin) {
  let text = "";
  stream.setEncoding("utf8");
  for await (const chunk of stream) text += chunk;
  return text;
}

const writeOut = (text) => process.stdout.write(`${text}\n`);
const writeErr = (text) => process.stderr.write(`${text}\n`);

export async function executeLocalSonarCli(io = {}) {
  const exit = io.setExitCode ?? ((value) => (process.exitCode = value));
  const error = io.error ?? writeErr;
  try {
    const input = io.input ?? (await (io.read ?? readStdin)());
    const { findings, indeterminate } = (io.run ?? runLocalSonarReport)({ ...io, input });
    if (indeterminate) {
      // A capped page can hide the very finding this run exists to catch, so an empty scoped list
      // over a truncated payload is not a pass when the verdict covers any files. A known-empty
      // diff cannot contain a hidden finding and remains a deterministic pass.
      error("local-sonar: FAIL - the analyzer returned a truncated issue list; narrow the scope.");
      exit(1);
      return;
    }
    exit(findings.length === 0 ? 0 : 1);
  } catch (cause) {
    error(`local-sonar: FAIL - ${errorMessage(cause)}`);
    exit(1);
  }
}

function errorMessage(cause) {
  return cause instanceof Error ? cause.message : String(cause);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  await executeLocalSonarCli();
}
