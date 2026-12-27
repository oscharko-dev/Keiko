// `check:editor-release-evidence` runs this first, `check:editor-bundle-size` runs through it, and the
// local stand-in for the release evidence asks the same question: an outdated static UI export is not
// judged. Other readers of the export do not ask.
//
//   node scripts/check-ui-output-fresh.mjs [root]
//   node scripts/check-ui-output-fresh.mjs --before <script> [its arguments]

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { uiOutputProblem } from "./lib/ui-output-freshness.mjs";

const [first, ...rest] = process.argv.slice(2);
const wraps = first === "--before";
const script = wraps ? rest.shift() : undefined;
const repoRoot = resolve(
  (wraps ? undefined : first) ?? fileURLToPath(new URL("..", import.meta.url)),
);
// The bundle check reads the export only with this option.
const reads = !wraps || rest.includes("--require-static-export");
const problem = reads ? uiOutputProblem(repoRoot) : undefined;
if (wraps && script === undefined) {
  console.error("ui-output check failed: --before names no script to run.");
  process.exitCode = 1;
} else if (problem !== undefined) {
  console.error(`ui-output check failed: ${problem}`);
  process.exitCode = 1;
} else if (script !== undefined) {
  process.exitCode =
    spawnSync(process.execPath, [script, ...rest], { stdio: "inherit" }).status ?? 1;
}
