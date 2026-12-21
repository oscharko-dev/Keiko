#!/usr/bin/env node
// #4804: names the release qualifications the pull request already proved on the tag's tree, so the
// release does not wait for a macOS runner to prove them again. The decision lives in
// scripts/lib/release-tree-proof.mjs; this file only wires the host executables.

import { resolve } from "node:path";

import { runReleaseAutomationCli } from "./lib/release-automation-cli.mjs";
import { previewSecureReadMatrix, runReleaseTreeProof } from "./lib/release-tree-proof.mjs";

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const run =
    process.argv[2] === "--preview-matrix" ? previewSecureReadMatrix : runReleaseTreeProof;
  process.exitCode = runReleaseAutomationCli("release-tree-proof", run);
}
