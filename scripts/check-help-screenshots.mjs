#!/usr/bin/env node
// Freshness gate of the shipped help screenshots (Issue #4652). A guide that shows an old window is a
// wrong guide, so a window, message or producer change without new screenshots fails here.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { checkHelpScreenshots, HELP_REGENERATE_COMMAND } from "./lib/help-screenshot-manifest.mjs";

export function runCheck(repoRoot = process.cwd(), log = console) {
  const problems = checkHelpScreenshots(repoRoot);
  if (problems.length === 0) {
    log.log("Help screenshot freshness: PASS");
    return 0;
  }
  log.error(`Help screenshot freshness: FAIL (${String(problems.length)})`);
  for (const problem of problems) log.error(`  - ${problem}`);
  log.error(`Regenerate them with \`${HELP_REGENERATE_COMMAND}\` and commit the result.`);
  return 1;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.exitCode = runCheck();
}
