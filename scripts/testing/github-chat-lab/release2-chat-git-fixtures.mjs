import { join } from "node:path";
import { writeFileSync } from "node:fs";
import {
  bareRemoteWithSeed,
  cloneWithIdentity,
  commitFile,
  gitIn,
} from "./release2-walk-support.mjs";

/** A bare non-GitHub remote, a person's checkout one commit behind it, and dirty work. */
export function ledgerFixture(work) {
  const { remote, seed } = bareRemoteWithSeed(work, {
    remoteName: "remote.git",
    seedName: "seed",
    files: [
      [
        "README.md",
        "# Lab ledger\n\nSynthetic repository for the Chat Git walk.\n",
        "Create the lab ledger",
      ],
      ["notes.md", "# Notes\n\nFirst note.\n", "Add first notes"],
      ["src/rates.txt", "base=1\n", "Add rate table"],
      ["src/terms.txt", "term=12\n", "Add term table"],
    ],
  });
  const repo = cloneWithIdentity(work, remote, "repo");
  commitFile(seed, "upstream.txt", "upstream=1\n", "Record upstream change");
  gitIn(seed, ["push", "--quiet", "origin", "main"]);
  writeFileSync(join(repo, "notes.md"), "# Notes\n\nFirst note.\nSecond note marker-violet.\n");
  writeFileSync(join(repo, "draft.txt"), "draft=marker-amber\n");
  return { remote, seed, repo };
}

/** A clean checkout of a bare non-GitHub remote that also serves one pull request head. */
export function cleanFixture(work) {
  const { remote, seed } = bareRemoteWithSeed(work, {
    remoteName: "beyond-remote.git",
    seedName: "beyond-seed",
    files: [
      ["README.md", "# Beyond the window\n", "Create the beyond ledger"],
      ["src/terms.txt", "term=12\n", "Add term table"],
      ["src/rates.txt", "base=1\n", "Add rate table"],
    ],
  });
  gitIn(seed, ["checkout", "--quiet", "-b", "contributor/feature"]);
  commitFile(seed, "src/feature.txt", "feature=1\n", "Propose the feature table");
  const pullHead = gitIn(seed, ["rev-parse", "HEAD"]);
  gitIn(seed, ["push", "--quiet", "origin", `${pullHead}:refs/pull/7/head`]);
  gitIn(seed, ["checkout", "--quiet", "main"]);
  const repo = cloneWithIdentity(work, remote, "beyond-repo");
  return { remote, seed, repo, pullHead };
}
