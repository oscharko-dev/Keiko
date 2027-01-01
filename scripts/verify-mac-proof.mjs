// The parts the signed release proofs of the project's own Mac are read and written with
// (docs/qa/local-ci.md): where git and ssh-keygen are, how a proof is fetched and how its signature and
// steps are judged. Node built-ins only.

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Where the Linux runner and macOS keep them; a PATH lookup could be answered by the checkout.
export const GIT = "/usr/bin/git";
export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const REGISTER_PATH = "docs/qa/mac-proof.json";
export const NAMESPACE = "keiko-mac-proof";
const SIGNER_NAME = "keiko-mac";
export const proofRef = (tree, check) => `refs/mac-proofs/${tree}/${check}`;

/** Whether `signature` is a signature of `text` by one of `signers` (public keys as ssh writes them). */
export function signatureValid(text, signature, signers, namespace = NAMESPACE) {
  if (signers.length === 0) return false;
  const directory = mkdtempSync(join(tmpdir(), "keiko-proof-"));
  try {
    const allowed = join(directory, "allowed_signers");
    const signed = join(directory, "proof.sig");
    writeFileSync(allowed, signers.map((key) => `${SIGNER_NAME} ${key}\n`).join(""));
    writeFileSync(signed, signature);
    const args = ["-Y", "verify", "-f", allowed, "-I", SIGNER_NAME, "-n", namespace, "-s", signed];
    execFileSync(SSH_KEYGEN, args, { input: text, stdio: ["pipe", "ignore", "ignore"] });
    return true;
  } catch {
    return false;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** What is wrong with the steps the statement reports, or undefined. */
export function stepRefusal(steps, required) {
  // A step whose condition is false is skipped, as on GitHub. An unanswered one is not.
  const fine = ({ outcome, unchecked }) =>
    unchecked === undefined && (outcome === "success" || outcome === "skipped");
  const bad = steps.find((step) => !fine(step));
  if (bad !== undefined) return `the step ${JSON.stringify(bad.name)} failed or was not checked`;
  if (required.length === 0) return "the register names no step for this check";
  const passed = (name) => steps.some((step) => step.name === name && step.outcome === "success");
  const missing = required.find((name) => !passed(name));
  return missing === undefined ? undefined : `the step "${missing}" did not run`;
}

// Naming the empty graft file makes git print advice about grafts into the errors it reports.
export const NO_GRAFT_ADVICE = ["-c", "advice.graftFileDeprecated=false"];

// A fetch that hangs must not outlast a wait for a proof.
const FETCH_TIMEOUT_MS = 60_000;

export function git(args, cwd, env = process.env) {
  const timeout = ["fetch", "ls-remote"].includes(args[0]) ? FETCH_TIMEOUT_MS : undefined;
  const read = { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout };
  return execFileSync(GIT, args, read);
}

/**
 * For the signer's machine. Git reads what the repository really holds: a replaced object or a graft
 * must not make other code look like dev's, or a signature name other content than the one
 * measured. Nor may a variable such as GIT_DIR, which a shell alias sets, point a command at another
 * repository than its folder.
 */
export function asStored() {
  const local = git(["rev-parse", "--local-env-vars"], process.cwd());
  const bound = new Set(local.split("\n"));
  const free = Object.entries(process.env).filter(([name]) => !bound.has(name));
  const stored = { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: "/dev/null" };
  return { ...Object.fromEntries(free), ...stored };
}

export function fetchProof(ref, cwd) {
  try {
    // No depth: a proof commit has no parents, and a depth would turn a full clone into a shallow one.
    git(["fetch", "--quiet", "--no-tags", "origin", ref], cwd);
    const show = (name) => git(["show", `FETCH_HEAD:${name}`], cwd);
    return { text: show("proof.json"), signature: show("proof.json.sig") };
  } catch {
    return undefined;
  }
}
