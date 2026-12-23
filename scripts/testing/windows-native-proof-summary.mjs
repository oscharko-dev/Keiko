// The verdict on the Windows run of the real OpenCode suites, from its Vitest JSON report: counts per
// suite, and every case that did not pass with its reason. A case that did not run is accepted only
// when it is named here; anything else fails the run.
//   node scripts/testing/windows-native-proof-summary.mjs <report.json>

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";

const BOUNDARY =
  "proves what the operating system refuses; this run has no installed gateway service";

/** Test title to the reason it cannot apply to a Windows run without an operating system boundary. */
export const NOT_APPLICABLE_ON_WINDOWS = new Map([
  [
    "retains native handshake and Read while kernel containment refuses an external symlink",
    BOUNDARY,
  ],
  ["keeps the policy plugin and configuration unwritable for the agent's own shell", BOUNDARY],
  [
    "evaluates the webfetch permission for a Code Mode fetch and keeps the kernel boundary",
    BOUNDARY,
  ],
  [
    "control: a verified directory on the PATH that the kernel does not open is passed over",
    BOUNDARY,
  ],
  [
    "control: without the protected root the agent's shell rewrites the policy plugin",
    "the control of the boundary case before it, in POSIX shell commands",
  ],
  ["never reads a credential file or a file a link leads to outside the workspace", BOUNDARY],
  [
    "starts under the current profile, answers info and exits cleanly on stdin EOF",
    "needs a second, older runtime binary; the Windows package carries one",
  ],
]);

function caseLine(result) {
  const named = NOT_APPLICABLE_ON_WINDOWS.get(result.title);
  if (named !== undefined && result.status !== "failed") {
    return { ok: true, text: `  NOT-APPLICABLE ${result.fullName}: ${named}` };
  }
  const detail = (result.failureMessages ?? []).join(" ").split("\n").slice(0, 3).join(" ");
  return { ok: false, text: `  ${result.status.toUpperCase()} ${result.fullName} ${detail}` };
}

/** The lines to print and whether the run proves what it claims. */
export function proofSummary(report) {
  const lines = [];
  let ok = true;
  let passed = 0;
  for (const file of report.testResults) {
    const results = file.assertionResults;
    const rest = results.filter((result) => result.status !== "passed");
    passed += results.length - rest.length;
    lines.push(
      `SUITE ${basename(file.name)} passed=${results.length - rest.length} other=${rest.length}`,
    );
    if (results.length === 0) {
      ok = false;
      lines.push(`  LOAD ${file.message ?? "the suite ran no case"}`);
    }
    for (const entry of rest.map(caseLine)) {
      ok &&= entry.ok;
      lines.push(entry.text);
    }
  }
  return { ok: ok && passed > 0, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = proofSummary(JSON.parse(readFileSync(process.argv[2], "utf8")));
  process.stdout.write(`${summary.lines.join("\n")}\n`);
  process.exitCode = summary.ok ? 0 : 1;
}
