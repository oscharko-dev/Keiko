// The host wiring the release automation scripts share: GitHub CLI calls authenticate with the job's
// token, and the run's report goes through releaseAutomationMain.

import { appendFileSync } from "node:fs";

import { spawnHostExecutable } from "./host-command.mjs";
import { releaseAutomationMain } from "./release-automation.mjs";

/** Runs one release automation step as a CLI and returns its exit code. */
export function runReleaseAutomationCli(prefix, run) {
  const ghEnv = { ...process.env, GH_TOKEN: process.env.GITHUB_TOKEN };
  return releaseAutomationMain({
    appendFile: appendFileSync,
    env: process.env,
    prefix,
    run: () =>
      run({
        env: process.env,
        runGh: (args) => spawnHostExecutable("gh", args, { env: ghEnv }),
      }),
    write: (stream, text) => process[stream].write(text),
  });
}
