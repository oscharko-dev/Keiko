// Runs before every check that reads the static UI export: an outdated export is not judged.

import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { uiOutputProblem } from "./lib/ui-output-freshness.mjs";

const repoRoot = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const problem = uiOutputProblem(repoRoot);
if (problem !== undefined) {
  console.error(`ui-output check failed: ${problem}`);
  process.exit(1);
}
