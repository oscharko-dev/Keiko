// Writes the skeleton of a round, and carries records between clones: `.git` is in no bundle.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { mergeCheckNeeded, readChanges, readRecords, recordFolder, unreadPaths } from "./check.mjs";
import { changesBetween, gitOf, linesBetween, stateIn } from "./git.mjs";
import { isObject, isRecord, kindOf, LIMITS, reportPath, ROLES, SMALL_CHANGE } from "./rules.mjs";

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

const token = () => randomBytes(3).toString("hex");

function skeleton(id, to, part) {
  const code = part.roles.includes("code") && Object.keys(part.files).length > 0;
  // A name of its own, so that a report from another clone never lands on this one.
  const report = `reports/${to.slice(0, 12)}-${token()}-${id}.md`;
  return { id, reader: "", report, ...(code ? { risk: null } : {}), ...part };
}

/**
 * The files a round has to read: every path the check would call unread. A reader starts from what
 * was read at the last round, else from the file on `dev`.
 */
function filesToRead({ git, records, base, last }) {
  const pushed = changesBetween(git, base, "HEAD");
  const steps = readChanges(records);
  const held = last && git.run(["cat-file", "-e", `${last}^{commit}`]).status === 0;
  return unreadPaths(git, records, pushed).map(([path, [under, to]]) => {
    const earlier = held ? stateIn(git, last, path) : under;
    const wasRead = (steps.get(path) ?? []).some(([, after]) => after === earlier);
    const from = wasRead && earlier !== to ? earlier : under;
    return { path, states: [from, to, under], lines: linesBetween(git, from, to) };
  });
}

function newRound({ number, to, base, files }) {
  const read = files.filter(({ path }) => kindOf(path) !== "generated");
  const generated = files.filter(({ path }) => kindOf(path) === "generated");
  const parts = read.length === 0 ? partsFor([]) : partsFor(read);
  return {
    to,
    base,
    verifier: "",
    parts: parts.map((part, index) =>
      skeleton(`r${String(number)}p${String(index + 1)}`, to, part),
    ),
    generated: Object.fromEntries(generated.map(({ path, states }) => [path, states])),
    findings: [],
  };
}

function ownRecord(found) {
  const own = found.find(({ name }) => name === "record.json");
  const record = own?.record ?? { id: randomBytes(8).toString("hex"), author: "", rounds: [] };
  record.mergeChecks ??= [];
  return record;
}

/** The records of a folder; one that cannot be read stops every command that would build on it. */
function readable(folder) {
  const found = readRecords(folder);
  const broken = found.find(({ record }) => record === undefined);
  if (broken) throw new Error(`${join(folder, broken.name)} is not a readable review record.`);
  return found;
}

/** Adds the round, or the merge check, that the check still misses to this branch's record. */
export function plan({ cwd, env = process.env }) {
  const git = gitOf(cwd);
  const base = git.text("merge-base", "origin/dev", "HEAD");
  const folder = recordFolder(git, env);
  const found = readable(folder);
  const record = ownRecord(found);
  const last = record.rounds.at(-1)?.to;
  const files = filesToRead({ git, records: found, base, last });
  if (files.length > 0) {
    const to = git.text("rev-parse", "HEAD");
    record.rounds.push(newRound({ number: record.rounds.length + 1, to, base, files }));
  }
  const all = [...found, { record }];
  const checks = all.flatMap((entry) => entry.record.mergeChecks ?? []);
  const merge = mergeCheckNeeded(all, base) && !checks.some((check) => check?.base === base);
  if (merge) {
    const report = `reports/merge-${base.slice(0, 12)}-${token()}.md`;
    record.mergeChecks.push({ base, reader: "", report });
  }
  const file = join(folder, "record.json");
  mkdirSync(join(folder, "reports"), { recursive: true });
  writeFileSync(file, `${JSON.stringify(record, undefined, 2)}\n`);
  const read = files.filter(({ path }) => kindOf(path) !== "generated");
  return { file, files: read.length, merge };
}

/** The report files a record names; only those below `reports/` are ever read or written. */
function reportsOf(record) {
  const readers = record.rounds.flatMap((round) =>
    round.parts.flatMap((part) => [part.report, part.secondReport]),
  );
  const checks = (record.mergeChecks ?? []).map((check) => check?.report);
  return [...readers, ...checks].filter((path) => reportPath(path) !== undefined);
}

/** Writes this branch's records and their reports into one file that travels with a bundle. */
export function exportRecords({ cwd, target, env = process.env }) {
  const folder = recordFolder(gitOf(cwd), env);
  const found = readable(folder);
  if (found.length === 0) throw new Error(`There is no review record in ${folder}.`);
  const reports = {};
  for (const path of found.flatMap(({ record }) => reportsOf(record))) {
    const full = join(folder, reportPath(path));
    if (existsSync(full)) reports[path] = readFileSync(full, "utf8");
  }
  const records = found.map(({ record }) => record);
  writeFileSync(target, `${JSON.stringify({ records, reports }, undefined, 2)}\n`);
  return records.length;
}

/** Where an imported record goes: onto its earlier copy, never over one that is further. */
function targetOf(found, record) {
  const same = found.find((entry) => entry.record.id === record.id);
  if (same && same.record.rounds.length > record.rounds.length) {
    throw new Error(`${same.name} here has more rounds than the imported copy of it.`);
  }
  return same?.name ?? `imported-${record.id}.json`;
}

/** Adds exported records to this branch's folder. They count only for identical file content. */
export function importRecords({ cwd, source, env = process.env }) {
  const folder = recordFolder(gitOf(cwd), env);
  const { records, reports } = JSON.parse(readFileSync(source, "utf8"));
  if (!Array.isArray(records) || !records.every(isRecord) || !isObject(reports)) {
    throw new Error(`${source} is not an export of review records.`);
  }
  const found = readable(folder);
  // Everything is decided before the first write, so that a refusal leaves nothing behind.
  const files = records.map((record) => [
    join(folder, targetOf(found, record)),
    `${JSON.stringify(record, undefined, 2)}\n`,
  ]);
  for (const path of records.flatMap(reportsOf)) {
    const text = reports[path];
    if (typeof text === "string") files.push([join(folder, reportPath(path)), text]);
  }
  for (const [file, text] of files) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return records.length;
}
