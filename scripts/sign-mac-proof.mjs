// Signs a statement about a run on our own Mac and publishes it for the tree it ran on
// (docs/qa/local-ci.md). Used on the Mac host by run-mac-proof.mjs and run-mac-coverage-proof.mjs; the
// key enters neither the VM nor a container.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  asStored,
  GIT,
  NAMESPACE,
  NO_GRAFT_ADVICE,
  proofRef,
  SSH_KEYGEN,
} from "./verify-mac-proof.mjs";

// `provider` is the library that reaches a hardware key. It asks its holder on the terminal, so its
// messages are shown.
export function signText(text, keyFile, namespace = NAMESPACE, { provider } = {}) {
  const directory = mkdtempSync(join(tmpdir(), "keiko-sign-"));
  try {
    const file = join(directory, "proof.json");
    writeFileSync(file, text);
    execFileSync(SSH_KEYGEN, ["-Y", "sign", "-q", "-f", keyFile, "-n", namespace, file], {
      stdio: ["ignore", "ignore", provider ? "inherit" : "pipe"],
      env: provider ? { ...process.env, SSH_SK_PROVIDER: provider } : process.env,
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
  const env = { ...asStored(), ...IDENTITY };
  const read = { cwd, encoding: "utf8", input, env };
  return execFileSync(GIT, [...NO_GRAFT_ADVICE, ...args], read).trim();
}

/** Stores `files` (`{ name: content }`, names without a folder) as a commit without parents. */
export function storeCommit(cwd, files, message) {
  const rows = Object.entries(files).map(
    ([name, content]) =>
      `100644 blob ${git(cwd, ["hash-object", "-w", "--stdin"], content)}\t${name}\n`,
  );
  const tree = git(cwd, ["mktree"], rows.join(""));
  return git(cwd, ["-c", "commit.gpgsign=false", "commit-tree", tree, "-m", message]);
}

// The repository's pre-push hook judges a push of the checked-out code; this pushes a proof.
const PUSH = ["-c", "core.hooksPath=/dev/null", "push", "--quiet", "origin"];

/** Pushes `{ ref: commit }` in one go; a ref without a commit is removed. */
export function pushRefs(cwd, refs) {
  const rows = Object.entries(refs).map(([ref, commit]) =>
    commit === undefined ? `:${ref}` : `+${commit}:${ref}`,
  );
  git(cwd, [...PUSH, "--atomic", ...rows]);
}

/** Stores the two files as a commit of their own under the ref of tree and check, and pushes it. */
export function publish(cwd, { tree, check, text, signature }) {
  const files = { "proof.json": text, "proof.json.sig": signature };
  pushRefs(cwd, { [proofRef(tree, check)]: storeCommit(cwd, files, `proof ${tree}`) });
}
