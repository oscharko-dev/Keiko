// Usage: node scripts/check-sonarcloud-only-rules.mjs <base> [head]
// Judges the lines head adds or changes against base; a complexity finding counts when the
// function holds a changed line or starts on one.
import { execFileSync } from "node:child_process";

import { sonarCloudOnlyFindings } from "./lib/sonarcloud-only-rules.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";

const TESTS = /(?:^|\/)(?:__tests__|tests)\/|\.(?:test|spec|bench)\./u;
const REVISION = /^[\w./^~-]+$/u;

export function addedLines(diff) {
  const lines = new Set();
  for (const [, start, count] of diff.matchAll(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/gmu)) {
    for (let at = 0; at < Number(count ?? 1); at += 1) lines.add(Number(start) + at);
  }
  return lines;
}

export function judge(base, head, git) {
  const names = git("diff", "--name-only", "--diff-filter=d", `${base}..${head}`, "--");
  return names
    .split("\n")
    .filter((path) => /\.(?:ps1|psm1|[cm]?[jt]sx?)$/iu.test(path) && !TESTS.test(path))
    .flatMap((path) => {
      const changed = addedLines(git("diff", "-U0", `${base}..${head}`, "--", path));
      return sonarCloudOnlyFindings(path, git("show", `${head}:${path}`))
        .filter((finding) => finding.rule === "powershell-complexity" || changed.has(finding.line))
        .map((finding) => ({ path, ...finding }));
    });
}

const shown = ({ path, line, rule, message }) => `${path}:${String(line)} ${rule}: ${message}`;

/** For check:before-push: the PowerShell rules are exact and fail; the argument rule only warns. */
export function sonarCloudOnlyGate(base, run) {
  const git = (...args) => {
    const result = run("git", args);
    if (result.status !== 0) throw new Error(`Cannot read the changed lines: git ${args[0]}`);
    return result.stdout;
  };
  const findings = judge(base, "HEAD", git);
  const exact = findings.filter((finding) => finding.rule !== "unchecked-argument");
  for (const finding of findings.filter((entry) => !exact.includes(entry))) {
    console.log(`⚠ SonarCloud may report ${shown(finding)}`);
  }
  if (exact.length > 0) throw new Error(exact.map(shown).join("\n"));
}

function main([base, head = "HEAD"]) {
  if (!REVISION.test(base ?? "") || !REVISION.test(head)) {
    console.error("Usage: node scripts/check-sonarcloud-only-rules.mjs <base> [head]");
    return 2;
  }
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 2 ** 27 });
  const findings = judge(base, head, git);
  for (const finding of findings) console.log(shown(finding));
  console.log(
    `sonarcloud-only-rules: ${findings.length === 0 ? "PASS" : "FAIL"} - ${String(findings.length)} finding(s)`,
  );
  return findings.length === 0 ? 0 : 1;
}

if (isMainModule(import.meta.url)) process.exitCode = main(process.argv.slice(2));
