#!/usr/bin/env node
// ADR-0177 D9: runs whenever the release request, the stable tag build, or a release-required check
// workflow completes, and starts the publish of the requested commit once it is built and green. The
// decision lives in scripts/lib/release-automation.mjs; this file only wires the host executables.

import { resolve } from "node:path";

import { spawnHostExecutable } from "./lib/host-command.mjs";
import { runReleaseAdvance } from "./lib/release-automation.mjs";
import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exitCode = runReleaseAutomationCli("release-advance", ({ env, runGh }) =>
    runReleaseAdvance({
      env: { ...env, RELEASE_REQUIRE_MERGED_PR: "true" },
      runGh,
      runNpm: (args) => spawnHostExecutable("npm", args, { env }),
    }),
  );
}
