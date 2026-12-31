#!/usr/bin/env node
// Proves one registered required check for one commit in a disposable macOS VM and publishes the
// signed result (docs/qa/local-ci.md). Run it on the Mac from an up-to-date checkout of dev: the
// host runs nothing of the pull request, keeps the signing key, and reads every exit status itself.
//
//   node scripts/run-mac-proof.mjs --head <commit> --vm <base VM folder> --vmtool <program>
//     --ssh-key <key of the VM> (--key <signing key> | --no-sign) [--pull <number>] [--out <folder>]
//     [--red-control]
//
// `--head` is the commit the coordinator or the pull request's thread named. It must be the tip of a
// branch of this repository, or a commit dev already holds, so no unmerged fork or outside
// contribution is ever proven. With --no-sign
// the check as this checkout registers it runs and is reported, and nothing is published; --base
// then names an older dev commit. --red-control applies the check's registered damage in the guest,
// right before the step it is for: exit 0 means that step failed for the registered reason.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs, TextDecoder } from "node:util";

import { approvedRelease } from "./lib/ci-local/node-release.mjs";
import { permittedNewPath } from "./lib/json-argument.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import { CLONE, Guest, NotCheckedError, quote } from "./lib/mac-proof/guest.mjs";
import { jobPlan } from "./lib/mac-proof/job.mjs";
import { download, pinnedParser } from "./lib/mac-proof/yaml.mjs";
import { publish, signText } from "./sign-mac-proof.mjs";
import {
  asStored,
  definitionDigest,
  GIT,
  guardedChange,
  NO_GRAFT_ADVICE,
  REGISTER_PATH,
  releasesVersion,
  stepRefusal,
  WORKFLOW_PATH,
} from "./verify-mac-proof.mjs";

export const TOOLS = {
  ssh: "/usr/bin/ssh",
  cp: "/bin/cp",
  cloneFlags: ["-c", "-R"],
  leases: "/var/db/dhcpd_leases",
  pollMs: 5_000,
  readyWithinMs: 600_000,
  release: approvedRelease,
  fetch: download,
  running,
};

/** Whether this account can see the VM of a proof, whichever program runs it from whichever path. */
export function running(folder = CLONE) {
  const pattern = ` run /.*/${folder}( |$)`;
  try {
    execFileSync("/usr/bin/pgrep", ["-f", pattern], { stdio: "ignore" });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw new NotCheckedError("cannot tell whether a VM is still running");
  }
}

// A pull request run uses no secure-read proof for these (ci.yml, job `mac-proof`), so no VM is booted.
const HOSTED_ONLY = ["dependabot/"];

// Spelled out in full: a tag may carry the name `dev` or `origin/dev`.
export const DEV = "refs/remotes/origin/dev";

export { asStored };

export { NO_GRAFT_ADVICE };

// No shell. A commit named on the command line is checked to be a full commit id before it gets here.
function output(cwd, args) {
  const read = {
    cwd,
    env: asStored(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  };
  return execFileSync(GIT, [...NO_GRAFT_ADVICE, ...args], read); // NOSONAR jssecurity:S8705 -- see above
}

export const git = (cwd, ...args) => output(cwd, args).trim();

// Byte for byte, as the verifier reads it: the proof names a digest of these bytes.
export const file = (cwd, object) => output(cwd, ["show", object]);

/** The address the VM fetches from: the repository is public, and the VM has no key for it. */
export function publicAddress(url) {
  // Without `ssh://`, only a colon makes it an address: with a slash git reads a folder of that name.
  return url.replace(/^(?:ssh:\/\/git@github\.com\/|git@github\.com:)/u, "https://github.com/");
}

export function requireProvableBranch(cwd, head, hostedOnly = HOSTED_ONLY) {
  const names = git(cwd, "ls-remote", "--heads", "origin")
    .split("\n")
    .map((line) => line.split("\t"))
    .filter(([commit]) => commit === head)
    .map(([, ref]) => ref.slice("refs/heads/".length));
  if (names.length === 0) {
    throw new NotCheckedError("the head is not the tip of a branch of this repository");
  }
  if (names.every((name) => hostedOnly.some((prefix) => name.toLowerCase().startsWith(prefix)))) {
    throw new NotCheckedError(`heads of ${hostedOnly.join(", ")} are checked on GitHub only`);
  }
}

export function mergeTree(cwd, base, head) {
  try {
    return git(cwd, "merge-tree", "--write-tree", base, head).split("\n")[0];
  } catch {
    throw new NotCheckedError("the head conflicts with dev: merge dev first");
  }
}

function isOnDev(cwd, commit, dev) {
  try {
    git(cwd, "merge-base", "--is-ancestor", commit, dev);
    return true;
  } catch {
    return false;
  }
}

/** The key is used only by dev's own code, and only for a proof the verifier would accept. */
export function requireAcceptable(
  cwd,
  { dev, merged, tree, workflow, landed, more, hostedRelease },
) {
  if (git(cwd, "rev-parse", "HEAD") !== dev || git(cwd, "status", "--porcelain") !== "") {
    throw new NotCheckedError("sign only from a clean checkout of the current dev");
  }
  const changed = git(cwd, "diff", "--name-only", "--no-renames", "-z", merged, tree);
  // What dev already holds is what the verification is: the verifier's push run judges it so.
  const guarded = landed ? undefined : guardedChange(changed.split("\0").filter(Boolean), more);
  if (hostedRelease && releasesVersion(merged, tree, cwd)) {
    throw new NotCheckedError("nightly control or the release gate measures the release on GitHub");
  }
  const own = file(cwd, `${dev}:${WORKFLOW_PATH}`);
  if (landed && workflow !== own) {
    throw new NotCheckedError(
      "no proof would be accepted: the workflow of dev is no longer the one of this commit; " +
        "nightly full control measures the current dev commit on a hosted Mac",
    );
  }
  if (workflow !== own || guarded !== undefined) {
    throw new NotCheckedError("no proof would be accepted: the change touches the check itself");
  }
}

const CONTROLS = "docs/qa/mac-proof-controls";

/** The registered damage of a check, as this checkout has it. */
function redControlOf(cwd, registered) {
  if (registered.redControl === undefined) {
    throw new NotCheckedError("the checkout registers no red control for this check");
  }
  const read = { cwd, env: asStored() };
  const bytes = execFileSync(GIT, ["show", `HEAD:${CONTROLS}/${registered.id}.patch`], read);
  const patch = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { ...registered.redControl, patch, sha256 };
}

/**
 * Fetches dev and the head, and says whether dev already holds it. Any other head must be the tip of
 * a branch of this repository.
 */
export function fetchHead(cwd, head) {
  git(cwd, "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/dev:${DEV}`);
  const dev = git(cwd, "rev-parse", "--verify", `${DEV}^{commit}`);
  // A commit dev holds is proven as its own change on the commit before it: that is the tree the push
  // run of dev asks for, also after dev has moved on.
  const landed = isOnDev(cwd, head, dev);
  if (!landed) {
    requireProvableBranch(cwd, head);
    git(cwd, "fetch", "--quiet", "--no-tags", "origin", head);
  }
  return { dev, landed };
}

/** Everything about the check that is established on the host, before a VM starts. */
export function prepare({ cwd, check, head, base, sign, ...options }) {
  const { dev, landed } = fetchHead(cwd, head);
  if (base !== undefined && sign) throw new NotCheckedError("--base needs --no-sign");
  const before = landed ? `${head}^` : dev;
  const merged = git(cwd, "rev-parse", "--verify", `${base ?? before}^{commit}`);
  git(cwd, "merge-base", "--is-ancestor", merged, dev);
  // A proof is for what dev registers. A run that signs nothing may try a check of its checkout.
  const registry = sign ? dev : "HEAD";
  const register = JSON.parse(git(cwd, "show", `${registry}:${REGISTER_PATH}`));
  const registered = register.checks.find((entry) => entry.id === check);
  if (registered === undefined) {
    throw new NotCheckedError(`${sign ? "dev" : "the checkout"} registers no such check`);
  }
  const tree = mergeTree(cwd, merged, head);
  const workflow = file(cwd, `${tree}:${WORKFLOW_PATH}`);
  const definition = definitionDigest(workflow, registered);
  const hostedRelease = registered.hostedRelease === true;
  if (sign) requireAcceptable(cwd, { dev, merged, tree, workflow, landed, hostedRelease });
  const url = publicAddress(git(cwd, "remote", "get-url", "origin"));
  const lockfile = file(cwd, `${dev}:package-lock.json`);
  const control = options["red-control"] === true ? redControlOf(cwd, registered) : undefined;
  return {
    check: registered,
    head,
    base: merged,
    tree,
    workflow,
    definition,
    url,
    lockfile,
    control,
  };
}

// What the hosted runner does before the first step: the pinned Node.js and the merge commit.
function setupScript({ url, base, head, tree }, release) {
  return [
    "set -euo pipefail",
    'kp="$HOME/keiko-proof"',
    // A clone of the base VM never ran a proof. One that did is another VM answering at this address.
    '[ ! -e "$kp" ]',
    'mkdir -p "$kp/node" "$kp/home" "$kp/tmp"',
    `curl --proto =https --tlsv1.2 -fsSL --max-time 600 -o "$kp/node.tar.gz" ${quote(release.url)}`,
    `[ "$(shasum -a 256 "$kp/node.tar.gz" | cut -d' ' -f1)" = ${quote(release.sha256)} ]`,
    'tar -xzf "$kp/node.tar.gz" -C "$kp/node" --strip-components 1',
    'git init -q "$kp/src" && cd "$kp/src"',
    `git fetch -q ${quote(url)} ${quote(base)} ${quote(head)}`,
    `git checkout -q --detach ${quote(base)}`,
    "git -c user.name=keiko-proof -c user.email=proof@keiko.invalid -c commit.gpgsign=false \\",
    `  merge -q --no-ff --no-edit ${quote(head)}`,
    `[ "$(git rev-parse 'HEAD^{tree}')" = ${quote(tree)} ]`,
    'echo "keiko-merge=$(git rev-parse HEAD)"',
    'echo "keiko-macos=$(sw_vers -productVersion)"',
    'echo "keiko-clt=$(xcrun clang --version | head -1)"',
  ].join("\n");
}

const DELIMITER = "KEIKO_STEP_END";

const RUNNER_PATH = "$kp/node/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * One step, in the environment of the job and nothing else of the guest's account. As on a runner,
 * what an earlier step wrote to GITHUB_PATH comes first on PATH, and a step that asks for bash adds pipefail.
 */
export function stepScript(step, env) {
  if (step.script.split("\n").includes(DELIMITER)) throw new NotCheckedError("unusable step");
  const options = step.shell === "bash" ? "-e -o pipefail" : "-e";
  const variables = Object.entries({ ...env, ...step.env })
    .map(([key, value]) => quote(`${key}=${value}`))
    .join(" ");
  // A file, as on a runner: a step that reads its input would otherwise swallow its own script.
  return [
    'kp="$HOME/keiko-proof"',
    'cd "$kp/src" || exit 254',
    `cat > "$kp/step.sh" <<'${DELIMITER}' || exit 254`,
    step.script,
    DELIMITER,
    `path="${RUNNER_PATH}"`,
    'touch "$kp/github-path" || exit 254',
    'while IFS= read -r added; do [ -z "$added" ] || path="$added:$path"; done < "$kp/github-path"',
    'exec env -i HOME="$kp/home" TMPDIR="$kp/tmp" CI=true \\',
    '  PATH="$path" GITHUB_PATH="$kp/github-path" RUNNER_TEMP="$kp/tmp" \\',
    `  ${variables} /bin/bash --noprofile --norc ${options} "$kp/step.sh" </dev/null`,
  ].join("\n");
}

function marker(output, name) {
  const found = new RegExp(`^keiko-${name}=(.+)$`, "mu").exec(output)?.[1];
  if (found === undefined) throw new NotCheckedError(`the VM did not report its ${name}`);
  return found.trim();
}

export async function setUp(guest, prepared, release, out) {
  const logFile = join(out, "setup.log");
  const answer = await guest.run(setupScript(prepared, release), { timeoutMs: 600_000, logFile });
  if (answer.code !== 0) throw new NotCheckedError("the VM could not be prepared; see setup.log");
  return {
    merge: marker(answer.output, "merge"),
    guest: { macos: marker(answer.output, "macos"), clt: marker(answer.output, "clt") },
  };
}

function nodeMatches(plan, release) {
  const wanted = plan.steps.find((step) => step.kind === "node")?.version;
  return wanted !== undefined && release.url.includes(`/v${wanted}/`);
}

const OUTCOMES = { checkout: "success", node: "success", skip: "skipped" };

/** Damages the guest's checkout. A patch that no longer fits or changes nothing is no control. */
async function applyControl(guest, control, out) {
  if (control.patch.split("\n").includes(DELIMITER)) {
    throw new NotCheckedError("unusable red control");
  }
  const script = [
    'kp="$HOME/keiko-proof"',
    'cd "$kp/src" || exit 254',
    `cat > "$kp/control.patch" <<'${DELIMITER}' || exit 254`,
    control.patch.replace(/\n$/u, ""),
    DELIMITER,
    'before="$(git status --porcelain --untracked-files=all)"',
    'git apply "$kp/control.patch" || exit 1',
    '[ "$(git status --porcelain --untracked-files=all)" != "$before" ]',
  ].join("\n");
  const logFile = join(out, "red-control.log");
  const answer = await guest.run(script, { timeoutMs: 60_000, logFile });
  if (answer.code !== 0) throw new NotCheckedError("the red control could not be applied");
}

/** Runs one script step; SSH's own failure is never read as the step's. */
async function runStep(guest, step, { index, deadline, out, env }) {
  const logFile = join(out, `step-${String(index)}.log`);
  const timeoutMs = Math.max(Math.min(deadline - Date.now(), step.minutes * 60_000), 1);
  const answer = await guest.run(stepScript(step, env), { timeoutMs, logFile });
  // 255 is SSH's own status and 254 a lost checkout: neither says anything about the step.
  if (answer.overflowed || (!answer.expired && answer.code >= 254)) {
    const what = answer.overflowed ? "too much output" : "the connection to the VM failed";
    throw new NotCheckedError(`${what} at step "${step.name}"`);
  }
  return answer;
}

// A step that ran out of time did not fail as registered, whatever it had printed by then.
function failedAsRegistered(answer, control) {
  return !answer.expired && answer.code !== 0 && answer.output.includes(control.reason);
}

/** Runs the steps as a runner would: after a failed one, the rest is skipped. */
export async function runSteps(guest, plan, { out, env, control }) {
  const deadline = Date.now() + plan.minutes * 60_000;
  const results = [];
  let failed = false;
  let controlled;
  for (const [index, step] of plan.steps.entries()) {
    if (step.kind !== "run" || failed) {
      results.push({ name: step.name, outcome: failed ? "skipped" : OUTCOMES[step.kind] });
      continue;
    }
    const damaged = step.name === control?.step;
    if (damaged) await applyControl(guest, control, out); // NOSONAR javascript:S9382 -- the steps of a job run in their order
    const answer = await runStep(guest, step, { index, deadline, out, env }); // NOSONAR javascript:S9382 -- same order
    failed = answer.code !== 0;
    if (damaged) controlled = failedAsRegistered(answer, control);
    results.push({ name: step.name, outcome: failed ? "failure" : "success" });
  }
  return { steps: results, controlled };
}

// A run with a red control never answers "success": nobody can read or sign it as a green check.
function resultOf({ steps, controlled }, control) {
  if (control === undefined) {
    return steps.every((step) => step.outcome !== "failure") ? "success" : "failure";
  }
  if (controlled === undefined) {
    throw new NotCheckedError("the run never reached the step the red control is for");
  }
  return controlled ? "control-red" : "control-failed";
}

/** The variables a runner sets for every step of a pull request. */
function runnerEnvironment(plan, { merge, pull }) {
  return {
    ...plan.env,
    GITHUB_EVENT_NAME: "pull_request",
    GITHUB_REF: `refs/pull/${String(pull)}/merge`,
    GITHUB_SHA: merge,
  };
}

async function runCheck(guest, prepared, { out, pull, release, parse }) {
  await guest.start();
  const host = await setUp(guest, prepared, release, out);
  const identity = { base: prepared.base, head: prepared.head, merge: host.merge, pull };
  const plan = jobPlan(prepared.workflow, prepared.check, identity, parse);
  if (!nodeMatches(plan, release)) {
    throw new NotCheckedError("the job's Node.js is not the one the repository approves");
  }
  const env = runnerEnvironment(plan, identity);
  const ran = await runSteps(guest, plan, { out, env, control: prepared.control });
  return {
    ...identity,
    guest: host.guest,
    steps: ran.steps,
    result: resultOf(ran, prepared.control),
  };
}

/** The signed statement of a green run; it says only what the host established or observed. */
export function statement(prepared, run, at) {
  const { tree, head, base, definition, check } = prepared;
  const { guest, result, steps } = run;
  return { schema: 2, check: check.id, tree, head, base, definition, guest, result, steps, at };
}

function prove(cwd, prepared, run, { at, key }) {
  if (run.result !== "success") return false;
  const { macos } = prepared.check;
  if (!String(run.guest.macos).startsWith(macos)) {
    // The verifier refuses such a proof, so publishing it would only look like success.
    throw new NotCheckedError(
      `the VM runs macOS ${run.guest.macos}, the register wants ${macos}; nothing was signed`,
    );
  }
  const unmet = stepRefusal(run.steps, prepared.check.steps);
  if (unmet !== undefined) throw new NotCheckedError(`${unmet}; nothing was signed`);
  const text = `${JSON.stringify(statement(prepared, run, at), null, 2)}\n`;
  const { tree, check } = prepared;
  publish(cwd, { tree, check: check.id, text, signature: signText(text, key) });
  return true;
}

const PATH_FLAGS = ["vm", "vmtool", "ssh-key", "key", "out"];
const FLAGS = ["head", "pull", "base", "check", ...PATH_FLAGS];

// A path named on the command line is used only inside the working directory, the home folder or
// the temporary folder, never where a crafted argument or a link points (SonarCloud S8707).
export function confined(flag, path) {
  const inside = permittedNewPath(path);
  if (inside !== undefined) return inside;
  throw new NotCheckedError(
    `--${flag} must lie in the working directory, the home folder or the temporary folder`,
  );
}

function confinedPaths(values) {
  const given = PATH_FLAGS.filter((flag) => values[flag] !== undefined);
  return Object.fromEntries(given.map((flag) => [flag, confined(flag, values[flag])]));
}

function requireCommitIds({ head, base }) {
  const isCommit = (value) => /^[0-9a-f]{40}$/u.test(value);
  if (!isCommit(head)) throw new NotCheckedError("--head is a full commit id");
  if (base !== undefined && !isCommit(base))
    throw new NotCheckedError("--base is a full commit id");
}

const isCheckId = (id) => typeof id === "string" && /^[a-z0-9-]+$/u.test(id);

/** `--check` is a list of ids or `all`; an id also names a folder under `--out`. */
function requireCheckIds({ check, "red-control": redControl }) {
  if (check !== undefined && !check.split(",").every(isCheckId)) {
    throw new NotCheckedError("--check takes the ids of checks, or all");
  }
  if (redControl === true && /,|^all$/u.test(check ?? "")) {
    throw new NotCheckedError("--red-control takes one check");
  }
}

export function options(argv, extra = {}) {
  const spec = Object.fromEntries(FLAGS.map((name) => [name, { type: "string" }]));
  const flag = { type: "boolean" };
  const { values } = parseArgs({
    args: argv,
    options: { ...spec, ...extra, "no-sign": flag, "red-control": flag },
  });
  const sign = values["no-sign"] !== true;
  const required = ["head", "vm", "vmtool", "ssh-key", ...(sign ? ["key"] : [])];
  const missing = required.find((name) => values[name] === undefined);
  if (missing !== undefined) throw new NotCheckedError(`--${missing} is missing`);
  if (sign && values["red-control"] === true) {
    throw new NotCheckedError("--red-control needs --no-sign");
  }
  requireCommitIds(values);
  requireCheckIds(values);
  const pull = Number(values.pull ?? 0);
  if (!Number.isSafeInteger(pull) || pull < 0) throw new NotCheckedError("--pull is a number");
  const check = values.check ?? "mac-arm64-secure-read";
  return { ...values, ...confinedPaths(values), sign, pull, check };
}

export function outputFolder(out) {
  if (out !== undefined) {
    mkdirSync(out, { recursive: true }); // NOSONAR jssecurity:S8707 -- `confinedPaths` has confined it
    return out;
  }
  const parent = join(homedir(), "keiko-mac-checks");
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "proof-"));
}

// A closed terminal or a lost remote session must not leave the VM running.
export const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

async function proveOne(cwd, values, tools, out) {
  const at = new Date().toISOString();
  const prepared = prepare({ ...values, cwd });
  const parse = pinnedParser({ lockfile: prepared.lockfile, directory: out, fetch: tools.fetch });
  if (tools.running()) throw new NotCheckedError("a VM of an earlier run is still running");
  const vm = { tools: { ...tools, vmtool: values.vmtool }, base: values.vm };
  const guest = new Guest({ ...vm, directory: out, sshKey: values["ssh-key"] });
  const stop = () => void guest.stop().finally(() => process.exit(2));
  for (const signal of SIGNALS) process.once(signal, stop);
  try {
    const release = tools.release();
    const run = await runCheck(guest, prepared, { out, pull: values.pull, release, parse });
    const report = { ...statement(prepared, run, at), merge: run.merge, published: false };
    const { control } = prepared;
    if (control !== undefined) {
      report.redControl = { step: control.step, sha256: control.sha256 };
    }
    const file = join(out, "result.json");
    const write = () => writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    write();
    if (values.sign) {
      report.published = prove(cwd, prepared, run, { at, key: values.key });
      write();
    }
    return report;
  } finally {
    await guest.stop();
    for (const signal of SIGNALS) process.removeListener(signal, stop);
  }
}

function summary({ result, tree, published, redControl }) {
  if (result === "control-red") return `red control: "${redControl.step}" went red as registered`;
  if (result === "control-failed") {
    return `red control FAILED: "${redControl.step}" did not fail for the registered reason`;
  }
  const signed = published ? "proof published" : "nothing published";
  return `${result} for tree ${tree}, ${signed}`;
}

/** The checks `--check` names: a list, or `all` the register of dev (unsigned: of the checkout) has. */
function namedChecks(cwd, { check, sign }) {
  if (check !== "all") return check.split(",");
  git(cwd, "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/dev:${DEV}`);
  const register = JSON.parse(git(cwd, "show", `${sign ? DEV : "HEAD"}:${REGISTER_PATH}`));
  const ids = register.checks.map(({ id }) => id);
  if (ids.every(isCheckId)) return ids;
  throw new NotCheckedError("the register names a check whose id is not made of a-z, 0-9 and -");
}

const reasonOf = (error) => (error instanceof Error ? error.message : "failed");

/** One check in its own VM and folder; its failure to run leaves the next one its turn. */
async function answerOne(cwd, values, tools, out) {
  try {
    const report = await proveOne(cwd, values, tools, out);
    console.log(`${report.check}: ${summary(report)} (${out}).`);
    return ["success", "control-red"].includes(report.result) ? 0 : 1;
  } catch (error) {
    console.error(`run-mac-proof: ${values.check}: NOT CHECKED: ${reasonOf(error)}`);
    return 2;
  }
}

// What the first check writes into the checkout would deny the next one its signature.
export function requireOutsideCheckout(checkout, out) {
  // On a case-insensitive volume realpath can retain the caller's spelling. Compare
  // directory identities along the resolved ancestry, including the output folder itself.
  const root = statSync(checkout, { bigint: true });
  for (let folder = realpathSync(out); ; folder = dirname(folder)) {
    const current = statSync(folder, { bigint: true }); // NOSONAR jssecurity:S8707 -- `out` is confined
    if (current.dev === root.dev && current.ino === root.ino)
      throw new NotCheckedError("--out lies outside the checkout when several checks are signed");
    if (dirname(folder) === folder) return;
  }
}

/** 0: every check passed, or its red control went red; 1: not so; 2: one was not checked. */
export async function main(argv, cwd, tools = TOOLS) {
  try {
    const values = options(argv);
    const out = outputFolder(values.out);
    const checks = namedChecks(cwd, values);
    if (values.sign && checks.length > 1)
      requireOutsideCheckout(git(cwd, "rev-parse", "--show-toplevel"), out);
    let status = 0;
    for (const check of checks) {
      const folder = checks.length === 1 ? out : outputFolder(join(out, check));
      const one = await answerOne(cwd, { ...values, check }, tools, folder); // NOSONAR javascript:S9382 -- one VM at a time
      status = Math.max(status, one);
    }
    return status;
  } catch (error) {
    console.error(`run-mac-proof: NOT CHECKED: ${reasonOf(error)}`);
    return 2;
  }
}

if (startedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.cwd());
}
