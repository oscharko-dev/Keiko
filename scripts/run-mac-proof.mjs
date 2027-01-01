// The disposable macOS VM of the release proofs (docs/qa/local-ci.md): the checkout in the guest, the
// steps run there with their exit status read on the host, and what may be handed to it. Used by
// run-mac-release-proof.mjs; it has no command line of its own.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { approvedRelease } from "./lib/ci-local/node-release.mjs";
import { permittedNewPath } from "./lib/json-argument.mjs";
import { CLONE, NotCheckedError, quote } from "./lib/mac-proof/guest.mjs";
import { download } from "./lib/mac-proof/yaml.mjs";
import { asStored, GIT, NO_GRAFT_ADVICE } from "./verify-mac-proof.mjs";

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

// A release proof is never made for a dependency update branch, so no VM is booted for one.
const HOSTED_ONLY = ["dependabot/"];

// Spelled out in full: a tag may carry the name `dev` or `origin/dev`.
const DEV = "refs/remotes/origin/dev";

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

function requireProvableBranch(cwd, head, hostedOnly = HOSTED_ONLY) {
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

const OUTCOMES = { checkout: "success", node: "success", skip: "skipped" };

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

/** Runs the steps as a runner would: after a failed one, the rest is skipped. */
export async function runSteps(guest, plan, { out, env }) {
  const deadline = Date.now() + plan.minutes * 60_000;
  const results = [];
  let failed = false;
  for (const [index, step] of plan.steps.entries()) {
    if (step.kind !== "run" || failed) {
      results.push({ name: step.name, outcome: failed ? "skipped" : OUTCOMES[step.kind] });
      continue;
    }
    const answer = await runStep(guest, step, { index, deadline, out, env }); // NOSONAR javascript:S9382 -- the steps of a job run in their order
    failed = answer.code !== 0;
    results.push({ name: step.name, outcome: failed ? "failure" : "success" });
  }
  return { steps: results };
}

const PATH_FLAGS = ["vm", "vmtool", "ssh-key", "key", "out"];
const FLAGS = ["head", ...PATH_FLAGS];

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

function requireCommitId({ head }) {
  if (!/^[0-9a-f]{40}$/u.test(head)) throw new NotCheckedError("--head is a full commit id");
}

/** The command line of a release proof; any flag it does not know is refused. */
export function options(argv, extra = {}) {
  const spec = Object.fromEntries(FLAGS.map((name) => [name, { type: "string" }]));
  const { values } = parseArgs({
    args: argv,
    options: { ...spec, ...extra, "no-sign": { type: "boolean" } },
  });
  const sign = values["no-sign"] !== true;
  const required = ["head", "vm", "vmtool", "ssh-key", ...(sign ? ["key"] : [])];
  const missing = required.find((name) => values[name] === undefined);
  if (missing !== undefined) throw new NotCheckedError(`--${missing} is missing`);
  requireCommitId(values);
  return { ...values, ...confinedPaths(values), sign };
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
