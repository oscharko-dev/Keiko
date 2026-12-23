// Prints, from a Vitest JSON report, the counts per suite and every case that did not pass.
//   node scripts/testing/windows-native-proof-summary.mjs <report.json>

import { readFileSync } from "node:fs";
import { basename } from "node:path";

const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
for (const file of report.testResults) {
  const results = file.assertionResults;
  const of = (status) => results.filter((result) => result.status === status);
  process.stdout.write(
    `SUITE ${basename(file.name)} passed=${of("passed").length} failed=${of("failed").length} ` +
      `not-run=${results.length - of("passed").length - of("failed").length}\n`,
  );
  if (results.length === 0 && file.message) process.stdout.write(`  LOAD ${file.message}\n`);
  for (const result of results) {
    if (result.status === "passed") continue;
    const reason = (result.failureMessages ?? []).join(" ").split("\n").slice(0, 3).join(" ");
    process.stdout.write(`  ${result.status.toUpperCase()} ${result.fullName} ${reason}\n`);
  }
}
