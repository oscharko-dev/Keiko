// The verdict on the Windows run of the real OpenCode suites, from its Vitest JSON report. The log of
// a public run carries case numbers and counts only; names and reasons stay with the sealed report
// and the lab's notes. A case that did not run is accepted only when its number is listed here. A
// suite with listed cases that is not in the report fails the run. Where the run names the suites it
// asked for, this holds for those suites; without names it holds for every suite listed here.
//   node scripts/testing/windows-native-proof-summary.mjs <report.json> [<suite file>...]

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

/** Suite file to the cases that do not run there, by number. */
export const LISTED = Object.freeze({
  "opencodeNativeFilesystem.real.test.ts": ["9dbee49fa9aa"],
  "opencodeNativeProjectBoundary.real.test.ts": ["42a997330ed5", "6706cc1b5bf3", "80adfb53f4a7"],
  "opencodeNativeQualification.real.test.ts": [
    "05f5659c6621",
    "171b56f5bcec",
    "29928ef1919f",
    "4349bdccae8b",
    "4843fcdfd760",
    "48d90c0e0e25",
    "5439e8c275b1",
    "56e582bf53ab",
    "6514a61b3d49",
    "6c22e997c271",
    "704c04ed5b94",
    "71093c22bcdc",
    "80cc524b805c",
    "8f2584bb36e7",
    "9273c7206000",
    "9e9ebf0d38b4",
    "a50e4185f8bb",
    "a71f0484cc03",
    "bc6394c8cc09",
    "d27c18040b44",
    "d9eeb5bce6b0",
    "e032d1ace4fb",
  ],
  "opencodeRipgrep.real.test.ts": ["4bf6a742e56a", "c302f7387a39"],
  "opencodeRuntime.real.test.ts": ["ae7d9a9350f0"],
});
export function caseNumber(suite, fullName) {
  return createHash("sha256").update(`${suite}\n${fullName}`).digest("hex").slice(0, 12);
}

/** The listed cases of the suites a run asked for, by path or file name; of every suite without. */
export function listedFor(suites, listed = LISTED) {
  if (suites.length === 0) return listed;
  const asked = new Set(suites.map((suite) => basename(suite)));
  return Object.fromEntries(Object.entries(listed).filter(([suite]) => asked.has(suite)));
}

/** What one result counts as; `undefined` fails the run. A listed case that passes is stale. */
function countedAs(status, isListed) {
  if (status === "passed") return isListed ? undefined : "passed";
  return status === "failed" || !isListed ? undefined : "listed";
}

/** One suite: the numbers that fail, and how many cases passed or are listed. */
function suiteOutcome(suite, results, listed) {
  const failed = [];
  const counts = { passed: 0, listed: 0 };
  const seen = new Map();
  for (const { fullName, status } of results) {
    const number = caseNumber(suite, fullName);
    seen.set(number, (seen.get(number) ?? 0) + 1);
    const under = countedAs(status, listed.includes(number));
    if (under === undefined) failed.push(number);
    else counts[under] += 1;
  }
  for (const number of listed)
    if (seen.get(number) !== 1 && !failed.includes(number)) failed.push(number);
  return { failed, counts };
}

/** The suites with listed cases that the report does not hold. */
function missingSuites(report, listed) {
  const ran = new Set(report.testResults.map((file) => basename(file.name)));
  return Object.keys(listed).filter((suite) => !ran.has(suite));
}

/** The lines to print and whether the run proves what it claims. */
export function proofSummary(report, listed = LISTED) {
  const lines = [];
  const total = { passed: 0, listed: 0 };
  let failures = 0;
  for (const [at, file] of report.testResults.entries()) {
    const suite = basename(file.name);
    const results = file.assertionResults;
    if (results.length === 0) {
      failures += 1;
      lines.push(`fail suite ${String(at + 1)} ran no case`);
      continue;
    }
    const outcome = suiteOutcome(suite, results, listed[suite] ?? []);
    failures += outcome.failed.length;
    lines.push(...outcome.failed.map((number) => `fail ${number}`));
    total.passed += outcome.counts.passed;
    total.listed += outcome.counts.listed;
  }
  const missing = missingSuites(report, listed);
  failures += missing.length;
  lines.push(...missing.map(() => "fail suite missing from the report"));
  lines.push(
    `failed=${String(failures)} passed=${String(total.passed)} listed=${String(total.listed)}`,
  );
  const ok = failures === 0 && total.passed > 0;
  lines.push(ok ? "PASS" : "FAIL");
  return { ok, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [report, ...suites] = process.argv.slice(2);
  const summary = proofSummary(JSON.parse(readFileSync(report, "utf8")), listedFor(suites));
  process.stdout.write(`${summary.lines.join("\n")}\n`);
  process.exitCode = summary.ok ? 0 : 1;
}
