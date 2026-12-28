#!/usr/bin/env node
// #4804: names the release qualifications the pull request already proved on the tag's tree, so the
// release does not wait for a macOS runner to prove them again. The decision lives in
// scripts/lib/release-tree-proof.mjs; this file only wires the host executables.

import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";
import { runReleaseTreeProof } from "./lib/release-tree-proof.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

if (startedDirectly(import.meta)) {
  process.exitCode = runReleaseAutomationCli("release-tree-proof", runReleaseTreeProof);
}
