// Signs a statement about a run in the disposable macOS VM and publishes it for the tree it ran on
// (docs/qa/local-ci.md). Used by run-mac-proof.mjs on the Mac host; the key never enters the VM.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { GIT, NAMESPACE, proofRef, SSH_KEYGEN } from "./verify-mac-proof.mjs";

export function signText(text, keyFile) {
  const directory = mkdtempSync(join(tmpdir(), "keiko-sign-"));
  try {
    const file = join(directory, "proof.json");
    writeFileSync(file, text);
    execFileSync(SSH_KEYGEN, ["-Y", "sign", "-q", "-f", keyFile, "-n", NAMESPACE, file], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    return readFileSync(`${file}.sig`, "utf8");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

// The ref is public: it names no person and no address of the account that signs.
const IDENTITY = {
  GIT_AUTHOR_NAME: "keiko-mac-proof",
  GIT_AUTHOR_EMAIL: "mac-proof@keiko.invalid",
  GIT_COMMITTER_NAME: "keiko-mac-proof",
  GIT_COMMITTER_EMAIL: "mac-proof@keiko.invalid",
};

function git(cwd, args, input) {
  const env = { ...process.env, ...IDENTITY };
  return execFileSync(GIT, args, { cwd, encoding: "utf8", input, env }).trim();
}

/** Stores the two files as a commit of their own under the ref of tree and check, and pushes it. */
export function publish(cwd, { tree, check, text, signature }) {
  const blob = (content) => git(cwd, ["hash-object", "-w", "--stdin"], content);
  const listing = `100644 blob ${blob(text)}\tproof.json\n100644 blob ${blob(signature)}\tproof.json.sig\n`;
  const commit = git(cwd, [
    "-c",
    "commit.gpgsign=false",
    "commit-tree",
    git(cwd, ["mktree"], listing),
    "-m",
    `proof ${tree}`,
  ]);
  // The repository's pre-push hook judges a push of the checked-out code; this pushes a proof.
  const push = ["-c", "core.hooksPath=/dev/null", "push", "--quiet", "origin"];
  git(cwd, [...push, `+${commit}:${proofRef(tree, check)}`]);
}
