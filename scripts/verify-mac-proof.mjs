#!/usr/bin/env node
// Says whether a signed proof from the project's own Mac could count for the checked-out tree, and
// which required checks one answers (docs/qa/local-ci.md). Anything missing, different, old or
// unreadable covers nothing.
//
//   node verify-mac-proof.mjs --base <base commit> [--require <check id>]
//   node verify-mac-proof.mjs --base <base commit> --await <check id> --wait-minutes <n>
//
// A workflow runs the copy of this file that dev has now, never the pull request's, and the register
// (who may sign, which checks, which steps) is read from dev as well. The checkout must be the merge
// commit of the pull request, with the base commit as its first parent, or, in a push run of dev, the
// one commit that was pushed onto it. The base must belong to dev. The workflow, as the checkout
// carries it, must be the one dev has. A pull request that touches the verification itself is never
// answered by a proof; what dev already holds is what the verification is. Node built-ins only, so
// that one file is enough.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Where the Linux runner and macOS keep them; a PATH lookup could be answered by the checkout.
export const GIT = "/usr/bin/git";
export const SSH_KEYGEN = "/usr/bin/ssh-keygen";
export const REGISTER_PATH = "docs/qa/mac-proof.json";
export const WORKFLOW_PATH = ".github/workflows/ci.yml";
export const NAMESPACE = "keiko-mac-proof";
export const SIGNER_NAME = "keiko-mac";
export const proofRef = (tree, check) => `refs/mac-proofs/${tree}/${check}`;

// A proof counts for no pull request that changes one of these: the workflow, the register, and every
// module the verification loads (a test walks the imports and holds the list complete).
const KEPT = [
  ".github/actions/",
  ".github/workflows/ci.yml",
  "docs/qa/mac-proof.json",
  "portable-runtime-approvals.json",
  "packages/keiko-local-knowledge/src/retrieval/usearch-runtime-manifest.ts",
  "packages/keiko-server/src/coding-runtime/ripgrepRuntime.ts",
  "scripts/lib/ci-local/expressions.mjs",
  "scripts/lib/ci-local/node-release.mjs",
  "scripts/lib/coding-runtime-releases.mjs",
  "scripts/lib/compare-strings.mjs",
  "scripts/lib/digest.mjs",
  "scripts/lib/host-executable.mjs",
  "scripts/lib/is-main-module.mjs",
  "scripts/lib/json-argument.mjs",
  "scripts/lib/json.mjs",
  "scripts/lib/mac-proof/",
  "scripts/lib/portable-download-bounds.mjs",
  "scripts/lib/portable-step-node.mjs",
  "scripts/lib/stable-version.mjs",
  "scripts/lib/started-directly.mjs",
  "scripts/portable-runtime-approvals.mjs",
  "scripts/portable-runtime.mjs",
  "scripts/release-workspace-policy.mjs",
  "scripts/run-mac-proof.mjs",
  "scripts/run-mac-release-proof.mjs",
  "scripts/sign-mac-proof.mjs",
  "scripts/verify-mac-proof.mjs",
];

export function guardedChange(paths, more = []) {
  const entries = [...KEPT, ...more];
  const kept = (path) => {
    const name = path.toLowerCase();
    return entries.some(
      (entry) => name === entry.toLowerCase() || (entry.endsWith("/") && name.startsWith(entry)),
    );
  };
  return paths.find(kept);
}

/**
 * A digest of everything that decides what a check runs: the whole workflow, byte for byte, and the
 * leg the register names. Nothing is cut out of the workflow, because whatever reads only a part of it
 * can be told a different story by the rest.
 */
export function definitionDigest(workflow, check) {
  return createHash("sha256")
    .update(JSON.stringify([workflow, check.leg]))
    .digest("hex");
}

const CLOCK_SKEW_MS = 5 * 60_000;

// The two reasons after which a proof can still arrive; every other refusal stands.
const NO_PROOF = "there is no proof";
const TOO_OLD = "it is too old";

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

/** Why no proof could ever count for this check, or undefined when one could. */
function registerRefusal({ signers }, { macos, steps }) {
  if (signers.length === 0) return "no key is registered";
  if (typeof macos !== "string" || macos === "")
    return "the register names no macOS for this check";
  if (steps === undefined || steps.length === 0) return "the register names no step for this check";
  return undefined;
}

/** Why the signed statement does not answer `check`, or undefined when it does. */
function refusal(statement, check, { tree, definition, now, maxAgeHours }) {
  const age = now - Date.parse(statement.at);
  const fresh = age >= -CLOCK_SKEW_MS && age <= maxAgeHours * 3_600_000;
  const rules = [
    [statement.schema === 2, "it has another format"],
    [statement.tree === tree, "it was made for another tree"],
    [statement.definition === definition, "it was made for another definition of the job"],
    [statement.result === "success", "the check did not succeed"],
    [String(statement.guest?.macos).startsWith(check.macos), "it ran on another macOS"],
    [fresh, TOO_OLD],
  ];
  const broken = rules.find(([holds]) => !holds);
  return broken?.[1] ?? stepRefusal(statement.steps ?? [], check.steps);
}

/**
 * The verdict for one check. `proof` is `{ text, signature }`; `register` is dev's and `definition`
 * the digest of the job as the checked-out tree carries it, known to be dev's as well.
 */
export function judge({ register, check, proof, tree, definition, now }) {
  const registered = register.checks.find((entry) => entry.id === check);
  if (registered === undefined) return { covered: false, reason: "the check is not registered" };
  // What can never count is named before the proof is looked at, so nothing waits for it.
  const never = registerRefusal(register, registered);
  if (never !== undefined) return { covered: false, reason: never };
  if (proof === undefined) return { covered: false, reason: NO_PROOF };
  if (!signatureValid(proof.text, proof.signature, register.signers)) {
    return { covered: false, reason: "no registered key signed it" };
  }
  try {
    const statement = JSON.parse(proof.text);
    if (statement.check !== check) return { covered: false, reason: "it answers no such check" };
    const context = { tree, definition, now, maxAgeHours: register.maxAgeHours };
    const reason = refusal(statement, registered, context);
    return reason === undefined ? { covered: true } : { covered: false, reason };
  } catch {
    return { covered: false, reason: "it cannot be read" };
  }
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

/** The register and the workflow as dev has them now, when `base` belongs to dev. */
export function fromDev(base, cwd) {
  try {
    git(["fetch", "--quiet", "--no-tags", "origin", "refs/heads/dev"], cwd);
  } catch {
    // A question without an answer, not a refusal: a wait asks again.
    return { refusal: "dev could not be read", unread: true };
  }
  try {
    git(["merge-base", "--is-ancestor", base, "FETCH_HEAD"], cwd);
    const show = (path) => git(["show", `FETCH_HEAD:${path}`], cwd);
    return { register: JSON.parse(show(REGISTER_PATH)), workflow: show(WORKFLOW_PATH) };
  } catch {
    return { refusal: "the base does not belong to dev, or dev has no register" };
  }
}

function versionAt(ref, cwd) {
  try {
    // The signer asks this on a developer's machine, where a replaced object could hide a version.
    return JSON.parse(git(["show", `${ref}:package.json`], cwd, asStored())).version;
  } catch {
    return undefined;
  }
}

/**
 * Whether the change carries another version, whatever its branch is called. A version that cannot
 * be read counts as another one.
 */
export function releasesVersion(base, tree, cwd) {
  const before = versionAt(base, cwd);
  return before === undefined || before !== versionAt(tree, cwd);
}

/** Why a pull request's change is not one a proof may answer, or undefined when it is. */
function changeRefusal(base, cwd, { more, hostedRelease }) {
  // NUL-separated, so no name is quoted; a submodule cannot hide itself through its own settings.
  const diff = ["diff", "--name-only", "--no-renames", "--ignore-submodules=none", "-z"];
  const changed = git([...diff, base, "HEAD"], cwd).split("\0");
  if (hostedRelease && releasesVersion(base, "HEAD", cwd)) return "the change releases a version";
  const guarded = guardedChange(changed.filter(Boolean), more);
  return guarded === undefined ? undefined : `the change touches ${JSON.stringify(guarded)}`;
}

/**
 * Why this checkout is not a change on `base` a proof may answer, or undefined when it is. A pull
 * request run checks out the merge of the change onto its base; a push run of dev checks out the
 * squash commit on it. `hostedRelease` is for a check that a release always runs on GitHub.
 */
export function checkoutRefusal(base, cwd, { pushed = false, more, hostedRelease = false } = {}) {
  const [, ...parents] = git(["rev-list", "--parents", "-n", "1", "HEAD"], cwd).trim().split(" ");
  if (parents.length !== (pushed ? 1 : 2) || parents[0] !== base) {
    return pushed ? "HEAD is not one commit on that base" : "HEAD is not a merge onto that base";
  }
  // A push run judges what dev holds already: the verifier, the register and the workflow are dev's.
  return pushed ? undefined : changeRefusal(base, cwd, { more, hostedRelease });
}

/** Why the checkout does not carry the workflow dev has, or undefined when it does. */
function workflowRefusal(devWorkflow, cwd) {
  const own = git(["show", `HEAD:${WORKFLOW_PATH}`], cwd);
  return own === devWorkflow ? undefined : "the checkout has another workflow than dev";
}

/** The verdict for one registered check of the checkout in `cwd`. */
function answer(check, { register, workflow, tree, base, now, cwd }) {
  try {
    if (check.hostedRelease === true && releasesVersion(base, "HEAD", cwd)) {
      return {
        covered: false,
        reason:
          "only nightly control and release qualification measure this release on a hosted Mac",
      };
    }
    const definition = definitionDigest(workflow, check);
    const proof = fetchProof(proofRef(tree, check.id), cwd);
    return judge({ register, check: check.id, proof, tree, definition, now });
  } catch (error) {
    return { covered: false, reason: error.message.split("\n")[0] };
  }
}

// The runner reads commands anywhere in a line, and a path of the change may hold one.
const printable = (text) => text.replaceAll(/[^\x20-\x7e]|#|::/gu, "?");

/**
 * For the checkout in `cwd`: the IDs of the checks a proof covers and of those one can still arrive
 * for, with a line for each refusal.
 */
export function inspect({ base, cwd, pushed, now = Date.now(), log: write = console.log }) {
  const log = (text) => write(printable(text));
  try {
    const dev = fromDev(base, cwd);
    const refused =
      dev.refusal ??
      checkoutRefusal(base, cwd, { pushed: pushed === true }) ??
      workflowRefusal(dev.workflow, cwd);
    if (refused !== undefined) {
      log(`No proof is accepted: ${refused}.`);
      return { covered: [], pending: [], ...(dev.unread && { unread: true }) };
    }
    const tree = git(["rev-parse", "HEAD^{tree}"], cwd).trim();
    const context = { ...dev, tree, base, now, cwd };
    const verdicts = dev.register.checks.map((check) => {
      const verdict = answer(check, context);
      const said = verdict.covered ? "proven on our Mac" : `not covered, ${verdict.reason}`;
      log(`${check.id}: ${said}.`);
      return { id: check.id, ...verdict };
    });
    const ids = (wanted) => verdicts.filter(wanted).map(({ id }) => id);
    const covered = ids((verdict) => verdict.covered);
    const pending = ids((verdict) => [NO_PROOF, TOO_OLD].includes(verdict.reason));
    return { covered, pending };
  } catch (error) {
    log(`No proof is accepted: ${error instanceof Error ? error.message.split("\n")[0] : "error"}`);
    return { covered: [], pending: [] };
  }
}

const POLL_MS = 30_000;
const LONGEST_WAIT_MINUTES = 60;

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const CLOCK = { now: Date.now, pause: sleep };

// A negative advertisement can save a repeated checkout walk during the wait.
// A proof, a changed dev tip or an unreadable advertisement needs a fresh read.
// The caller always measures the final verdict from scratch, including signatures.
function absentProofOnDev(cwd, check) {
  try {
    const tree = git(["rev-parse", "HEAD^{tree}"], cwd).trim();
    const dev = "refs/heads/dev";
    const refs = git(["ls-remote", "--refs", "origin", dev, proofRef(tree, check)], cwd)
      .trim()
      .split("\n");
    if (refs.length === 1 && refs[0].endsWith("\t" + dev)) return refs[0];
  } catch {
    // Let the normal verifier decide whether a transient failure is pending.
    return undefined;
  }
  return undefined;
}

/**
 * Asks until a proof for `check` is there, can no longer come, or `minutes` are over: the Mac signs
 * after the push, while the run that asks has already started.
 */
function awaitProof(check, minutes, question, clock) {
  const until = clock.now() + Math.min(minutes, LONGEST_WAIT_MINUTES) * 60_000;
  const quiet = () => inspect({ ...question, now: clock.now(), log: () => undefined });
  const open = ({ pending, unread }) => unread === true || pending.includes(check);
  let absentOn;
  while (clock.now() < until) {
    const current = absentProofOnDev(question.cwd, check);
    if (current === undefined || current !== absentOn) {
      const result = quiet();
      if (!open(result)) break;
      absentOn = result.unread ? undefined : current;
    }
    clock.pause(POLL_MS);
  }
}

const valueOf = (argv, name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);

/** What the run that started this asks about the checkout, after waiting when it names a check. */
function asked(argv, cwd, { base, pushed }, clock) {
  const awaited = valueOf(argv, "--await");
  const minutes = Number(valueOf(argv, "--wait-minutes") ?? 0);
  const question = { base, cwd, pushed };
  if (awaited !== undefined && minutes > 0) awaitProof(awaited, minutes, question, clock);
  return inspect({ ...question, now: clock.now() });
}

export function main(argv, cwd, environment = process.env, clock = CLOCK) {
  const base = valueOf(argv, "--base");
  const known = /^[0-9a-f]{40}$/u.test(base ?? "");
  const pushed = environment.GITHUB_EVENT_NAME === "push";
  const { covered, pending } = known
    ? asked(argv, cwd, { base, pushed }, clock)
    : { covered: [], pending: [] };
  if (!known) console.log("No proof is accepted: --base <commit> is missing.");
  // `open`: what a proof answers or can still come for.
  const outputs = { covered, open: [...covered, ...pending] };
  const lines = Object.entries(outputs)
    .map(([name, ids]) => `${name}=${JSON.stringify(ids)}\n`)
    .join("");
  if (!environment.GITHUB_OUTPUT) process.stdout.write(lines);
  else appendFileSync(environment.GITHUB_OUTPUT, lines);
  if (!argv.includes("--require") || covered.includes(valueOf(argv, "--require"))) return 0;
  console.log(
    "The signed proof does not cover this tree. See docs/qa/local-ci.md, Signed proofs. " +
      "Use the dev verifier and run the decision jobs again after signing the current tree. " +
      "With KEIKO_MAC_PROOF=off or no usable measurement, nightly full control measures dev.",
  );
  return 1;
}

// The real path, so that a start through a link still answers.
const started = process.argv[1];
if (started !== undefined && import.meta.url === pathToFileURL(realpathSync(started)).href) {
  process.exitCode = main(process.argv.slice(2), process.cwd());
}
