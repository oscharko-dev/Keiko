#!/usr/bin/env node
// #4804: names the release qualifications the pull request already proved on the tag's tree, so the
// release does not wait for a macOS runner to prove them again. The decision lives in
// scripts/lib/release-tree-proof.mjs; this file only wires the host executables.

import { appendFileSync } from "node:fs";
import { resolve } from "node:path";

import { spawnHostExecutable } from "./lib/host-command.mjs";
import { releaseAutomationMain } from "./lib/release-automation.mjs";
import { runReleaseTreeProof } from "./lib/release-tree-proof.mjs";

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const ghEnv = { ...process.env, GH_TOKEN: process.env.GITHUB_TOKEN };
  process.exitCode = releaseAutomationMain({
    appendFile: appendFileSync,
    env: process.env,
    prefix: "release-tree-proof",
    run: () =>
      runReleaseTreeProof({
        env: process.env,
        runGh: (args) => spawnHostExecutable("gh", args, { env: ghEnv }),
      }),
    write: (stream, text) => process[stream].write(text),
  });
}
