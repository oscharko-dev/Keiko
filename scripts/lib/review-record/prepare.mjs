// Writes the skeleton of a round, and carries records between clones: `.git` is in no bundle.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";

import { readRecords, recordFolder } from "./check.mjs";
import { changesBetween, gitOf, linesBetween, mergedTree, stateIn } from "./git.mjs";
import { isObject, isRecord, kindOf, LIMITS, ROLES, SMALL_CHANGE } from "./rules.mjs";

/** Cuts the files of one role into parts no larger than its limit. */
function cut(role, files) {
  const parts = [];
  let open;
  for (const file of files) {
    if (open === undefined || open.lines + file.lines > LIMITS[role]) {
      open = { roles: [role], lines: 0, files: {} };
      parts.push(open);
    }
    open.lines += file.lines;
    open.files[file.path] = file.states;
  }
  return parts;
}

function partsFor(files) {
  const total = files.reduce((sum, file) => sum + file.lines, 0);
  if (total <= SMALL_CHANGE) {
    const all = Object.fromEntries(files.map(({ path, states }) => [path, states]));
    return [{ roles: [...ROLES], lines: total, files: all }];
  }
  const parts = ROLES.flatMap((role) =>
    cut(
      role,
      files.filter((file) => kindOf(file.path) === role),
    ),
  );
  const needed = files.some((f) => kindOf(f.path) === "code")
    ? ["documents", "tests"]
    : ["documents"];
  const sweeps = needed.filter((role) => !parts.some((part) => part.roles[0] === role));
  return [...parts, ...sweeps.map((role) => ({ roles: [role], lines: 0, files: {} }))];
}

function skeleton(id, to, part) {
  const code = part.roles.includes("code") && Object.keys(part.files).length > 0;
  const report = `reports/${to.slice(0, 12)}-${id}.md`;
  return { id, reader: "", report, ...(code ? { risk: null } : {}), ...part };
}

/** The files a round has to read: what differs from what Git would have merged by itself. */
function filesToRead(git, from, to, base) {
  const expected = mergedTree(git, from, base);
  return [...changesBetween(git, expected, to).keys()].map((path) => {
    const states = [from, to, base].map((revision) => stateIn(git, revision, path));
    return { path, states, lines: linesBetween(git, states[0], states[1]) };
  });
}

function emptyRecord() {
  return { version: 1, author: "", rounds: [], mergeChecks: [] };
}

function ownRecord(folder) {
  const file = join(folder, "record.json");
  if (!existsSync(file)) return { file, record: emptyRecord() };
  const record = JSON.parse(readFileSync(file, "utf8"));
  if (!isRecord(record)) throw new Error(`${file} is not a readable review record.`);
  return { file, record };
}

/** The last recorded head this branch still holds, else the merge base with `dev`. */
function startOf(git, record, base) {
  const last = record.rounds.at(-1)?.to;
  const held = last && git.run(["merge-base", "--is-ancestor", last, "HEAD"]).status === 0;
  return held ? last : base;
}

/** Adds the next round, or the merge check it needs, to this branch's record. */
export function plan({ cwd, from, env = process.env }) {
  const git = gitOf(cwd);
  const base = git.text("merge-base", "origin/dev", "HEAD");
  const folder = recordFolder(git, env);
  const { file, record } = ownRecord(folder);
  const start = git.text("rev-parse", from ?? startOf(git, record, base));
  const to = git.text("rev-parse", "HEAD");
  const files = filesToRead(git, start, to, git.text("merge-base", "origin/dev", to));
  const read = files.filter(({ path }) => kindOf(path) !== "generated");
  if (files.length > 0) {
    const number = record.rounds.length + 1;
    const parts = read.length === 0 ? partsFor([]) : partsFor(read);
    const generated = files.filter(({ path }) => kindOf(path) === "generated");
    record.rounds.push({
      from: start,
      to,
      base,
      verifier: "",
      parts: parts.map((part, index) =>
        skeleton(`r${String(number)}p${String(index + 1)}`, to, part),
      ),
      generated: Object.fromEntries(generated.map(({ path, states }) => [path, states])),
      findings: [],
    });
  }
  const merged = record.rounds.some((round) => round.base !== base);
  if (merged && !record.mergeChecks.some((check) => check.base === base)) {
    const report = `reports/merge-${base.slice(0, 12)}.md`;
    record.mergeChecks.push({ base, reader: "", report });
  }
  mkdirSync(join(folder, "reports"), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, undefined, 2)}\n`);
  return { file, files: files.length };
}

function reportsOf(record) {
  const readers = record.rounds.flatMap((round) =>
    round.parts.flatMap((part) => [part.report, part.secondReport]),
  );
  const checks = (record.mergeChecks ?? []).map((check) => check.report);
  return [...readers, ...checks].filter((path) => typeof path === "string");
}

/** A report path of an export: below `reports/`, wherever it was written. */
function safeReport(path) {
  const clean = normalize(path);
  if (clean.startsWith(`reports${sep}`)) return clean;
  throw new Error(`A report has to lie below reports/: ${path}`);
}

/** Writes this branch's records and their reports into one file that travels with a bundle. */
export function exportRecords({ cwd, target, env = process.env }) {
  const folder = recordFolder(gitOf(cwd), env);
  const found = readRecords(folder);
  if (found.length === 0) throw new Error(`There is no review record in ${folder}.`);
  if (found.some(({ record }) => !record)) throw new Error(`A record in ${folder} is unreadable.`);
  const reports = {};
  for (const path of found.flatMap(({ record }) => reportsOf(record))) {
    const full = join(folder, safeReport(path));
    if (existsSync(full)) reports[path] = readFileSync(full, "utf8");
  }
  const records = found.map(({ record }) => record);
  writeFileSync(target, `${JSON.stringify({ records, reports }, undefined, 2)}\n`);
  return records.length;
}

function writeOnce(file, text) {
  if (existsSync(file) && readFileSync(file, "utf8") !== text) {
    throw new Error(`${file} exists with other content.`);
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** Adds exported records to this branch's folder. They count only for identical file content. */
export function importRecords({ cwd, source, env = process.env }) {
  const folder = recordFolder(gitOf(cwd), env);
  const { records, reports } = JSON.parse(readFileSync(source, "utf8"));
  if (!Array.isArray(records) || !records.every(isRecord) || !isObject(reports)) {
    throw new Error(`${source} is not an export of review records.`);
  }
  const files = Object.entries(reports).map(([path, text]) => [
    join(folder, safeReport(path)),
    text,
  ]);
  for (const record of records) {
    const text = `${JSON.stringify(record, undefined, 2)}\n`;
    const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
    files.push([join(folder, `imported-${digest}.json`), text]);
  }
  for (const [file, text] of files) writeOnce(file, text);
  return records.length;
}
