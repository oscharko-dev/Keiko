#!/usr/bin/env node
// ADR-0177 D9: runs whenever the release request, the stable tag build, or a release-required check
// workflow completes, and starts the publish of the requested commit once it is built and green. The
// decision lives in scripts/lib/release-automation.mjs; this file only wires the host executables.

import { spawnHostExecutable } from "./lib/host-command.mjs";
import { runReleaseAdvance } from "./lib/release-automation.mjs";
import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

if (startedDirectly(import.meta)) {
  process.exitCode = runReleaseAutomationCli("release-advance", ({ env, runGh }) =>
    runReleaseAdvance({
      env,
      runGh,
      runNpm: (args) => spawnHostExecutable("npm", args, { env }),
    }),
  );
}
