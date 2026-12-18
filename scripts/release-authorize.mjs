#!/usr/bin/env node
// ADR-0177 D9: the first job of every publish. It accepts the dispatch only from an allowlisted owner
// or for a commit an owner requested with the release button, and names the exact stable build the
// publish job may release. The decision lives in scripts/lib/release-automation.mjs; this file only
// wires the host executables.

import { resolve } from "node:path";

import { runReleaseAuthorize } from "./lib/release-automation.mjs";
import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  process.exitCode = runReleaseAutomationCli("release-authorize", runReleaseAuthorize);
}
