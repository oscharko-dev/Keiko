#!/usr/bin/env node
// node scripts/run-security-mutation-suite.mjs                 every part, then the verdict
// node scripts/run-security-mutation-suite.mjs --part <id>     one part: did it measure?
// node scripts/run-security-mutation-suite.mjs --verdict       judges the reports of all parts
//
// A part answers only whether it measured. Survivors are judged by the verdict, so that a part that
// found some and a part that lost its machine can never look the same. Exit 0 is green, 1 a
// regression, 3 a part without a current report: nothing is known about its sources.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./lib/is-main-module.mjs";
import {
  MUTATION_PARTS,
  partConfig,
  partReport,
  REPORT_ROOT,
} from "./lib/security-mutation-parts.mjs";

import { strykerPlugins } from "./lib/security-mutation-load-reporter.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const strykerBin = resolve(repoRoot, "node_modules/@stryker-mutator/core/bin/stryker.js");
export const NOT_MEASURED = 3;

export const securityMutationRatchets = Object.freeze([
  {
    label: "general security mutation baseline ratchet",
    args: ["scripts/check-mutation-quality.mjs"],
  },
  {
    label: "debug-launch security mutation strict ratchet",
    args: [
      "scripts/check-mutation-quality.mjs",
      "--strict",
      "--report",
      `${REPORT_ROOT}/debug-launch-security/mutation-report.json`,
      "--minimum-score",
      "100",
      "--maximum-survived",
      "0",
      "--maximum-no-coverage",
      "0",
    ],
  },
]);

const defaults = () => ({
  spawn: spawnSync,
  log: console.log,
  error: console.error,
  root: repoRoot,
  parts: MUTATION_PARTS,
});

function writeJson(root, path, value) {
  const target = resolve(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(value)}\n`);
}

const readText = (root) => (path) => readFileSync(resolve(root, path), "utf8");
const readJson = (root) => (path) => JSON.parse(readText(root)(path));

/** Runs one part; it counts as measured only with a report written by this very run. */
export function runMutationPart(part, input = {}) {
  const { spawn, log, error, root } = { ...defaults(), ...input };
  const report = resolve(root, partReport(part.id));
  rmSync(report, { force: true });
  const config = `${REPORT_ROOT}/configs/${part.id}.json`;
  const settings = partConfig(part, readText(root));
  writeJson(root, config, {
    ...settings,
    plugins: [...settings.plugins, "./scripts/lib/security-mutation-load-reporter.mjs"],
    reporters: [...settings.reporters, strykerPlugins[0].name],
  });
  log(`mutation-security: RUN - ${part.id}`);
  // Stryker also ends red when a score is below its threshold; that is the verdict's question.
  spawn(process.execPath, [strykerBin, "run", config], { cwd: root, stdio: "inherit" });
  if (existsSync(report)) {
    log(`mutation-security: MEASURED - ${part.id}`);
    return 0;
  }
  error(`mutation-security: NOT MEASURED - ${part.id} wrote no report`);
  return NOT_MEASURED;
}

/** Whether a part's report is about the sources as they are now; Stryker writes them into it. */
function isCurrent(root, part) {
  const { id } = part;
  const path = resolve(root, partReport(id));
  if (!existsSync(path)) return false;
  const files = Object.entries(readJson(root)(partReport(id)).files);
  const read = readText(root);
  const expected = new Set(partConfig(part, read).mutate.map((pattern) => pattern.split(":")[0]));
  return (
    files.length > 0 &&
    files.length === expected.size &&
    files.every(
      ([file, { source, mutants }]) =>
        expected.has(file) && Array.isArray(mutants) && mutants.length > 0 && source === read(file),
    )
  );
}

/** The files of several reports; the slices of one file become one again. */
function joinFiles(reports) {
  const joined = {};
  for (const [path, file] of reports.flatMap((report) => Object.entries(report.files))) {
    joined[path] = { ...file, mutants: [...(joined[path]?.mutants ?? []), ...file.mutants] };
  }
  return joined;
}

/** Each ratchet judges one report, so the parts of a configuration become the report it names. */
function joinReports(root, parts) {
  const read = readJson(root);
  for (const [config, group] of Map.groupBy(parts, (part) => part.config)) {
    const reports = group.map(({ id }) => read(partReport(id)));
    const joined = { ...reports[0], files: joinFiles(reports) };
    writeJson(root, read(config).jsonReporter.fileName, joined);
  }
}

function runRatchets({ spawn, log, error, root }) {
  const failures = securityMutationRatchets.filter(({ label, args }) => {
    log(`mutation-security: RUN - ${label}`);
    const { status } = spawn(process.execPath, args, { cwd: root, stdio: "inherit" });
    if (status === 0) log(`mutation-security: PASS - ${label}`);
    return status !== 0;
  });
  if (failures.length === 0) return 0;
  error(`mutation-security: FAIL - ${failures.map(({ label }) => label).join("; ")}`);
  return 1;
}

/** Judges all parts, or names the ones that measured nothing. */
export function judgeMutationParts(input = {}) {
  const deps = { ...defaults(), ...input };
  const absent = deps.parts.filter((part) => !isCurrent(deps.root, part));
  if (absent.length > 0) {
    deps.error(
      `mutation-security: NOT MEASURED - no current report from ${absent.map(({ id }) => id).join(", ")}`,
    );
    return NOT_MEASURED;
  }
  joinReports(deps.root, deps.parts);
  return runRatchets(deps);
}

/** Every part one after the other, then the verdict; a part without a report stops no other. */
export function runSecurityMutationSuite(input = {}) {
  const parts = input.parts ?? MUTATION_PARTS;
  for (const part of parts) runMutationPart(part, input);
  return judgeMutationParts(input);
}

export function main(argv, input = {}) {
  if (argv.length === 0) return runSecurityMutationSuite(input);
  if (argv.length === 1 && argv[0] === "--verdict") return judgeMutationParts(input);
  const part = MUTATION_PARTS.find(({ id }) => argv[0] === "--part" && id === argv[1]);
  if (part !== undefined && argv.length === 2) return runMutationPart(part, input);
  (input.error ?? console.error)(
    `usage: run-security-mutation-suite.mjs [--verdict | --part <${MUTATION_PARTS.map(({ id }) => id).join("|")}>]`,
  );
  return 2;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
