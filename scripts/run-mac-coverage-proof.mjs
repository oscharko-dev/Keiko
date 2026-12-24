#!/usr/bin/env node
// Runs the ten coverage jobs of one commit on the project's own Mac, in the containers of the local
// CI, and publishes a signed proof for each green one while GitHub runs the other jobs
// (docs/qa/local-ci.md). Push the head to a branch of its own, start this from an up-to-date checkout
// of dev with its packages installed, and push to the pull request's branch once the claim is out.
//
//   node scripts/run-mac-coverage-proof.mjs --head <commit> (--key <signing key> | --no-sign)
//     [--base <older dev commit>] [--out <folder>] [--work-directory <folder>] [--red-control]
//
// For now it measures only a tree that a commit of dev holds (requireCodeOfDev). For a signature,
// `--head` must be the tip of a branch of this repository, and its code runs only in containers. While
// the jobs run, a signed claim says so every minute; the pull request's run waits only for such a
// claim. With --no-sign nothing is claimed or published. --red-control adds one failing
// test to each of the three suites: exit 0 then means that each made its job red and was named.

import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { clearInterval, setImmediate, setInterval } from "node:timers";
import { fileURLToPath, URL } from "node:url";
import { Worker } from "node:worker_threads";

import { inOrder } from "./lib/ci-local/in-order.mjs";
import { permittedNewPath, permittedRoots } from "./lib/json-argument.mjs";
import { WORK_DIRECTORY } from "./ci-local.mjs";
import { quietGit } from "./lib/ci-local/candidate.mjs";
import { NotCheckedError } from "./lib/mac-proof/guest.mjs";
import { uploadedFile } from "./lib/mac-proof/uploads.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import {
  asStored,
  NO_GRAFT_ADVICE,
  confined,
  DEV,
  file,
  git,
  mergeTree,
  outputFolder,
  publicAddress,
  requireAcceptable,
  requireProvableBranch,
  SIGNALS,
} from "./run-mac-proof.mjs";
import { pushRefs, signText, storeCommit } from "./sign-mac-proof.mjs";
import {
  CLAIM,
  COVERAGE_KEPT,
  COVERAGE_NAMESPACE,
  calibrationRefusal,
  coverageChecks,
  coverageRef,
  filesUnder,
  proofRefusal,
  scopeOf,
} from "./verify-mac-coverage.mjs";
import { definitionDigest, GIT, REGISTER_PATH, WORKFLOW_PATH } from "./verify-mac-proof.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOW = WORKFLOW_PATH.split("/").at(-1);
const BEAT_MS = 60_000;
/** Long enough for a push in between, short enough that a Mac that stopped costs little. */
const PROMISE_MS = 6 * 60_000;
const PACKERS = 4;
/** A proof is accepted for a day, so nobody reads its results later; the signed statements stay. */
const KEPT_DAYS = 2;
const DAY_MS = 86_400_000;
const FILES_PREFIX = "refs/mac-coverage-files/";
/** The only repository whose dev says what was merged. */
// A user name may stand before the host; with `?` or `#` before the `@`, git would ask another one.
const THIS_REPOSITORY =
  /^https:\/\/(?:[^/@?#\\]+@)?github\.com\/oscharko-dev\/keiko(?:\.git)?\/?$/iu;

export const CONTROL_TESTS = [
  "packages/keiko-contracts/src/mac-coverage-red-control.test.ts",
  "packages/keiko-ui/src/lib/mac-coverage-red-control.test.ts",
  "scripts/__tests__/mac-coverage-red-control.test.mjs",
];
const CONTROL = `import { expect, it } from "vitest";

it("is the red control of the coverage proof", () => {
  expect("damaged").toBe("intact");
});
`;

const stamp = (at) => new Date(at).toISOString().slice(0, 10).replaceAll("-", "");

function filesRef(tree, id, at) {
  return `${FILES_PREFIX}${stamp(at)}/${tree}/${id}`;
}

// Proofs of coverage are never used for these (ci.yml, job `mac-coverage`), so nothing runs for them.
const HOSTED_BRANCHES = ["release/", "hotfix/", "dependabot/"];

/**
 * A proof signed before the calibration would count once dev names it, so none is made: the runs that
 * calibrate take --no-sign.
 */
function requireCalibrated(register) {
  const pending = calibrationRefusal(register);
  if (pending !== undefined) throw new NotCheckedError(`${pending}: run with --no-sign`);
}

/** Everything that is established before a container starts. */
function prepare({ cwd, head, base, sign }) {
  // Without a signature the run vouches for nothing, so it may also measure a commit of the past.
  if (sign) requireProvableBranch(cwd, head, HOSTED_BRANCHES);
  git(cwd, "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/dev:${DEV}`, head);
  const dev = git(cwd, "rev-parse", "--verify", `${DEV}^{commit}`);
  const merged = base === undefined ? dev : git(cwd, "rev-parse", "--verify", `${base}^{commit}`);
  git(cwd, "merge-base", "--is-ancestor", merged, dev);
  const tree = mergeTree(cwd, merged, head);
  const workflow = file(cwd, `${tree}:${WORKFLOW_PATH}`);
  if (sign) {
    const coverage = { more: COVERAGE_KEPT, hostedRelease: true };
    requireAcceptable(cwd, { dev, merged, tree, workflow, ...coverage });
  }
  const register = JSON.parse(file(cwd, `${sign ? dev : "HEAD"}:${REGISTER_PATH}`));
  if (sign) requireCalibrated(register);
  const checks = coverageChecks(register);
  if (checks.length === 0) throw new NotCheckedError("the register names no coverage job");
  const processors = sign ? register.coverage.processors : undefined;
  const accepts = sign ? register : undefined;
  return { head, base: merged, tree, workflow, checks, processors, register: accepts };
}

/**
 * Until the runner has a virtual machine of its own, it measures only a tree that a commit of dev
 * holds, signed or not (docs/qa/local-ci.md).
 */
function requireCodeOfDev(cwd, tree, repository) {
  if (!repository.test(publicAddress(git(cwd, "remote", "get-url", "origin")))) {
    throw new NotCheckedError(
      "origin is not this repository, so its dev says nothing about what was merged " +
        "(docs/qa/local-ci.md)",
    );
  }
  if (git(cwd, "log", "--format=%T", DEV).split("\n").includes(tree)) return;
  throw new NotCheckedError(
    "dev holds no commit with this tree: unmerged code is not measured on this Mac " +
      "(docs/qa/local-ci.md)",
  );
}

/** Git without hooks and filters: nothing of the candidate may start on this machine. */
function plainGit(cwd, ...args) {
  const own = ["-c", "commit.gpgsign=false", ...NO_GRAFT_ADVICE];
  const quiet = [...quietGit(GIT, cwd, asStored()), ...own];
  const read = { cwd, env: asStored(), encoding: "utf8", stdio: "pipe" };
  return execFileSync(GIT, [...quiet, ...args], read).trim();
}

function damage(candidate) {
  for (const path of CONTROL_TESTS) {
    mkdirSync(dirname(join(candidate, path)), { recursive: true });
    writeFileSync(join(candidate, path), CONTROL, { flag: "wx" });
  }
  plainGit(candidate, "add", "--force", "--", ...CONTROL_TESTS);
  const author = ["-c", "user.name=keiko-mac-proof", "-c", "user.email=mac-proof@keiko.invalid"];
  plainGit(candidate, ...author, "commit", "--quiet", "--message", "red control, never pushed");
}

/**
 * The change may bring workflows of its own. Only ci.yml is read, whose jobs a signed run shares with
 * dev, and no job may run on this machine itself.
 */
export function localCiArguments({ checks, base, tree }, work) {
  const jobs = checks.flatMap(({ name }) => ["--job", name]);
  const limits = ["--workflow", WORKFLOW, "--containers-only"];
  // The local CI merges again, so it must reach the tree that was judged here before it starts a job.
  const judged = ["--base", base, "--expect-tree", tree];
  return [...judged, "--work-directory", work, "--keep-artifacts", ...limits, ...jobs];
}

/** Runs dev's local CI on the candidate and returns the folder of the run. */
async function runJobs(prepared, { candidate, work, program, onStart }) {
  const known = existsSync(work) ? new Set(readdirSync(work)) : new Set();
  const child = spawn(process.execPath, [program, ...localCiArguments(prepared, work)], {
    cwd: candidate,
    stdio: "inherit",
  });
  onStart(child);
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const folder = ownRun(prepared, work, known);
  if (folder === undefined) {
    throw new NotCheckedError(`the local CI ended with ${String(code)} and left no result`);
  }
  return folder;
}

/** The new run folder with a result. Another run may have started meanwhile: then this tree's. */
function ownRun({ tree, base }, work, known) {
  const fresh = (existsSync(work) ? readdirSync(work) : [])
    .filter((name) => name.startsWith("run-") && !known.has(name))
    .map((name) => join(work, name))
    .filter((folder) => existsSync(join(folder, "result.json")));
  if (fresh.length === 1) return fresh[0];
  const ours = fresh.filter((folder) => {
    const { identity } = recordIn(folder);
    return identity?.tree === tree && identity.base === base;
  });
  return ours.length === 1 ? ours[0] : undefined;
}

/** The record of a registered job, by its place in ci.yml: another job may carry the same name. */
function recordOf(record, { job, leg }) {
  const key = [WORKFLOW, job, ...Object.values(leg)].join("/");
  return record.jobs.find((own) => own.key === key);
}

/** Whether the change selects no such job, so GitHub does not run it either. */
function isLeftOut(record, check) {
  const whole = record.jobs.find(({ key }) => key === `${WORKFLOW}/${check.job}`);
  return (recordOf(record, check) ?? whole ?? { result: "skipped" }).result === "skipped";
}

/** The scope this run's own first jobs decided, read as GitHub's jobs read it. */
function scopeIn(record) {
  const outputs = (id) => {
    const job = record.jobs.find(({ key }) => key === `${WORKFLOW}/${id}`);
    if (job?.result !== "success") throw new NotCheckedError(`the job ${id} gave no answer`);
    return job.outputs ?? {};
  };
  const change = outputs("change-scope");
  return scopeOf({
    TEST_PACKAGES: change["test-packages"],
    TEST_UI: change["test-ui"],
    TEST_COMPLEMENT: outputs("verified-tree")["coverage-complement"],
  });
}

function packFile(folder, ...parts) {
  const path = uploadedFile(folder, "artifacts", WORKFLOW, ...parts);
  if (path === undefined) throw new Error(`it left no regular file ${parts.join("/")}`);
  return new Promise((resolve, reject) => {
    const program = new URL("lib/mac-proof/pack-worker.mjs", import.meta.url);
    const worker = new Worker(program, { workerData: { path } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new Error(`${parts.join("/")} could not be packed`)));
  });
}

/** Packs what one green job uploaded into the commit that carries it, and describes it. */
async function collectFiles(cwd, check, { folder, scope }) {
  const content = {};
  const list = [];
  await inOrder(filesUnder(check, scope), async ({ artifact, name }) => {
    const { kind, packed, shared, sha256, size } = await packFile(folder, artifact, name);
    content[`file-${String(list.length)}`] = packed;
    for (const [group, bytes] of Object.entries(shared)) content[`shared-${group}`] = bytes;
    list.push({ artifact, name, kind, sha256, size });
  });
  return { commit: storeCommit(cwd, content, `coverage ${check.id}`), list };
}

/**
 * The statement about one green job. Tree, base and definition were established here; the outcomes,
 * the scope and the files are what the local CI recorded from the job's container.
 */
function statement(prepared, check, { record, scope, files, at }) {
  const { tree, head, base, workflow } = prepared;
  const job = recordOf(record, check);
  const steps = job.steps.map(({ name, outcome, unchecked }) => ({ name, outcome, unchecked }));
  return {
    schema: 1,
    check: check.id,
    tree,
    head,
    base,
    definition: definitionDigest(workflow, check),
    scope,
    container: { arch: record.limits.arch, image: record.image },
    result: job.result,
    seconds: Math.round(job.elapsed / 1000),
    steps,
    files,
    at,
  };
}

function signed(value, key) {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  return { "proof.json": text, "proof.json.sig": signText(text, key, COVERAGE_NAMESPACE) };
}

/** Says, signed, that this Mac works on the tree or has finished with it. */
function claim(cwd, tree, { key, done, now = Date.now() }) {
  const aliveUntil = new Date(now + PROMISE_MS).toISOString();
  const value = { schema: 1, check: CLAIM, tree, done, aliveUntil };
  pushRefs(cwd, { [coverageRef(tree, CLAIM)]: storeCommit(cwd, signed(value, key), "claim") });
}

/** Repeats the claim until it is stopped. One that did not arrive is replaced by the next. */
function keepClaiming(cwd, tree, { key, beatMs }) {
  claim(cwd, tree, { key, done: false });
  const say = (done) => {
    try {
      claim(cwd, tree, { key, done });
    } catch (error) {
      // An old claim runs out by itself, and then GitHub runs the jobs.
      console.warn(`The claim was not renewed: ${error.message.split("\n")[0]}`);
    }
  };
  const timer = setInterval(() => say(false), beatMs);
  return () => {
    clearInterval(timer);
    say(true);
  };
}

/** The refs of results that are older than the last days; they only cost space. */
function outdated(cwd, now) {
  const oldest = stamp(now - KEPT_DAYS * DAY_MS);
  return git(cwd, "ls-remote", "origin", `${FILES_PREFIX}*`)
    .split("\n")
    .filter(Boolean)
    .map((row) => row.split("\t")[1])
    .filter((ref) => ref.slice(FILES_PREFIX.length).split("/")[0] < oldest);
}

/** An earlier run's proof of a job this run did not prove must not answer for the tree any more. */
function withdrawn(cwd, tree, unproven) {
  const rows = git(cwd, "ls-remote", "origin", `${coverageRef(tree, "")}*`).split("\n");
  const standing = new Set(rows.map((row) => row.split("\t")[1]));
  const refs = unproven.map((id) => coverageRef(tree, id)).filter((ref) => standing.has(ref));
  return refs.map((ref) => [ref, undefined]);
}

function publishProofs(cwd, statements, { tree, key, at, unproven }) {
  const proofs = statements.flatMap((value) => [
    [filesRef(tree, value.check, at), value.files.commit],
    [
      coverageRef(tree, value.check),
      storeCommit(cwd, signed(value, key), `coverage proof ${tree}`),
    ],
  ]);
  const refs = [...proofs, ...withdrawn(cwd, tree, unproven)];
  if (refs.length > 0) pushRefs(cwd, Object.fromEntries(refs));
}

function removeOutdated(cwd) {
  try {
    const old = outdated(cwd, Date.now());
    if (old.length > 0) pushRefs(cwd, Object.fromEntries(old.map((ref) => [ref, undefined])));
  } catch (error) {
    // The proofs stand; the next run removes them.
    console.warn(`Old results were not removed: ${error.message.split("\n")[0]}`);
  }
}

/** The failing test files a red job named in its own inventory. */
function reportedFailures(folder, check) {
  return check.files
    .filter(({ whenFull }) => whenFull === true)
    .map(({ artifact, name }) => uploadedFile(folder, "artifacts", WORKFLOW, artifact, name))
    .filter((path) => path !== undefined)
    .flatMap((path) => JSON.parse(readFileSync(path, "utf8")));
}

/**
 * The control is red when every planted test turned the job that ran it red. Other tests may fail
 * with it, such as one that counts test files; they are listed.
 */
function controlResult(checks, folder) {
  const record = recordIn(folder);
  const red = checks.filter((check) => recordOf(record, check)?.result === "failure");
  const failures = red.flatMap((check) => reportedFailures(folder, check));
  const missing = CONTROL_TESTS.filter((path) => !failures.includes(path));
  const others = failures.filter((path) => !CONTROL_TESTS.includes(path));
  return { result: missing.length === 0 ? "red" : "failed", missing, others };
}

function recordIn(folder) {
  return JSON.parse(readFileSync(join(folder, "result.json"), "utf8"));
}

/** A proof the verifier would refuse is not signed: the pull request would only wait for it. */
function requireAccepted(made, check, { register, tree, workflow }, scope) {
  if (register === undefined) return;
  const context = { register, tree, workflow, scope, now: Date.now() };
  const refused = proofRefusal(made, check, context);
  if (refused !== undefined) throw new Error(refused);
}

/** What the green jobs prove. A job whose files cannot be used is left to GitHub like a red one. */
async function statementsOf(cwd, prepared, { folder, at, requireGoingOn }) {
  const record = recordIn(folder);
  const { base, tree } = record.identity;
  if (tree !== prepared.tree || base !== prepared.base) {
    throw new NotCheckedError("the local CI measured another tree");
  }
  const { arch } = record.limits;
  if (prepared.processors !== undefined && !prepared.processors.includes(arch)) {
    throw new NotCheckedError(`measured on ${arch}, which is not calibrated: run with --no-sign`);
  }
  // A copy that broke off can leave a report that is complete to read and not complete.
  if (record.lost !== undefined) throw new NotCheckedError(record.lost);
  const scope = scopeIn(record);
  const waiting = prepared.checks.filter((check) => recordOf(record, check)?.result === "success");
  const statements = [];
  const next = async () => {
    const check = waiting.shift();
    if (check === undefined) return;
    requireGoingOn();
    try {
      const files = await collectFiles(cwd, check, { folder, scope });
      const made = statement(prepared, check, { record, scope, files, at });
      requireAccepted(made, check, prepared, scope);
      statements.push(made);
    } catch (error) {
      console.warn(`${check.name} is not proven: ${error.message.split("\n")[0]}`);
    }
    await next();
  };
  await Promise.all(Array.from({ length: PACKERS }, next));
  const open = prepared.checks.filter(({ id }) => !statements.some(({ check }) => check === id));
  return {
    statements,
    missing: open.filter((check) => !isLeftOut(record, check)).map(({ name }) => name),
    unproven: open.map(({ id }) => id),
    leftOut: open.filter((check) => isLeftOut(record, check)).map(({ name }) => name),
  };
}

const PATHS = ["key", "out", "work-directory"];

/** The local CI starts in the candidate's checkout, so only these two folders hold for it too. */
function requireOutlivingWork(path) {
  if (permittedNewPath(path, permittedRoots([homedir(), tmpdir()])) !== undefined) return;
  throw new NotCheckedError("--work-directory must lie in the home folder or the temporary folder");
}

function options(argv) {
  const text = Object.fromEntries(
    ["head", "base", ...PATHS].map((name) => [name, { type: "string" }]),
  );
  const flag = { type: "boolean", default: false };
  const { values } = parseArgs({
    args: argv,
    options: { ...text, "no-sign": flag, "red-control": flag },
  });
  const sign = !values["no-sign"];
  if (!/^[0-9a-f]{40}$/u.test(values.head ?? "")) {
    throw new NotCheckedError("--head is a full commit id");
  }
  if (sign && values.key === undefined) throw new NotCheckedError("--key is missing");
  if (sign && (values.base !== undefined || values["red-control"])) {
    throw new NotCheckedError("--base and --red-control need --no-sign");
  }
  if (values.base !== undefined && !/^[0-9a-f]{40}$/u.test(values.base)) {
    throw new NotCheckedError("--base is a full commit id");
  }
  const given = PATHS.filter((name) => values[name] !== undefined);
  const paths = Object.fromEntries(given.map((name) => [name, confined(name, values[name])]));
  if (paths["work-directory"] !== undefined) requireOutlivingWork(paths["work-directory"]);
  return { ...values, ...paths, sign, control: values["red-control"] };
}

/** The candidate's checkout. The local CI reads commits of it; no program of it runs here. */
async function withCandidate(cwd, head, out, use) {
  const candidate = join(mkdtempSync(join(out, "candidate-")), "tree");
  plainGit(cwd, "worktree", "add", "--quiet", "--detach", candidate, head);
  try {
    return await use(candidate);
  } finally {
    try {
      plainGit(cwd, "worktree", "remove", "--force", candidate);
    } catch (error) {
      // Only disk space is lost; what was measured stands.
      console.warn(`The checkout ${candidate} was not removed: ${error.message.split("\n")[0]}`);
    }
  }
}

async function measure(cwd, prepared, values, { out, program, work: usual, onStart }) {
  const work = values["work-directory"] ?? usual;
  return withCandidate(cwd, prepared.head, out, async (candidate) => {
    if (!values.control) return runJobs(prepared, { candidate, work, program, onStart });
    damage(candidate);
    const tree = mergeTree(candidate, prepared.base, "HEAD");
    return runJobs({ ...prepared, tree }, { candidate, work, program, onStart });
  });
}

/** Stops the local CI, and whatever would follow it, once this process is told to end. */
function stoppable() {
  let child;
  let stopped = false;
  const stop = (signal) => {
    stopped = true;
    // The local CI removes its containers before it ends.
    child?.kill(signal);
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  return {
    onStart: (started) => {
      child = started;
      if (stopped) child.kill();
    },
    requireGoingOn: () => {
      if (stopped) throw new NotCheckedError("the run was stopped");
    },
    release: () => {
      for (const signal of SIGNALS) process.removeListener(signal, stop);
    },
  };
}

/**
 * About 1 GB. Removed once every job is proven and its files are packed in the published commits; an
 * unsigned run keeps it to be compared.
 */
function removeUploads(folder) {
  try {
    rmSync(join(folder, "artifacts"), { recursive: true, force: true });
  } catch (error) {
    console.warn(`The uploads were not removed: ${error.message.split("\n")[0]}`);
  }
}

/**
 * A signal reaches this process in the loop's poll. One immediate may run before the next poll, so
 * it takes two.
 */
export const letSignalsIn = () =>
  new Promise((resolve) => setImmediate(() => setImmediate(resolve)));

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/**
 * One signed run per tree on this Mac: a second one would end the first one's claim. The file of a
 * run that died is taken over.
 */
function holdTree(work, tree) {
  mkdirSync(work, { recursive: true });
  const path = join(work, `claim-${tree}.pid`);
  const take = () => writeFileSync(path, String(process.pid), { flag: "wx" });
  try {
    take();
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    if (alive(Number(readFileSync(path, "utf8")))) {
      throw new NotCheckedError("another run on this Mac claims this tree");
    }
    rmSync(path);
    take();
  }
  return () => rmSync(path, { force: true });
}

/** The key is used only by the code of the checkout that was judged, never by another one's. */
function requireOwnCheckout(cwd, checkout) {
  if (realpathSync(git(cwd, "rev-parse", "--show-toplevel")) === realpathSync(checkout)) return;
  throw new NotCheckedError("sign only with the runner of the checkout it is started in");
}

async function proveAll(cwd, values, { program, work, beatMs, isolated, repository, checkout }) {
  const at = new Date().toISOString();
  if (values.sign) requireOwnCheckout(cwd, checkout);
  const out = outputFolder(values.out);
  const prepared = prepare({ ...values, cwd });
  const { tree, checks } = prepared;
  if (!isolated) requireCodeOfDev(cwd, tree, repository);
  const { key, sign, control } = values;
  const letGo = sign ? holdTree(work, tree) : () => undefined;
  const { onStart, requireGoingOn, release } = stoppable();
  let stopClaiming = () => undefined;
  try {
    if (sign) {
      stopClaiming = keepClaiming(cwd, tree, { key, beatMs });
      console.log("The claim is out: push the head to the pull request's branch now.");
    }
    const folder = await measure(cwd, prepared, values, { out, program, work, onStart });
    console.log(`The run's folder: ${folder}`);
    requireGoingOn();
    if (control) return { out, control: controlResult(checks, folder) };
    const answer = await statementsOf(cwd, prepared, { folder, at, requireGoingOn });
    const { statements } = answer;
    writeFileSync(join(out, "statements.json"), `${JSON.stringify(statements, null, 2)}\n`);
    await letSignalsIn();
    requireGoingOn();
    if (sign) {
      publishProofs(cwd, statements, { tree, key, at, unproven: answer.unproven });
      // What a job left is the only way to see why it could not be proven.
      if (answer.missing.length === 0) removeUploads(folder);
    }
    return { out, tree, ...answer };
  } finally {
    stopClaiming();
    letGo();
    release();
    if (sign) removeOutdated(cwd);
  }
}

function report({ out, tree, statements, missing, leftOut, control }, sign) {
  if (control !== undefined) {
    const { result, missing: silent, others } = control;
    console.log(`Red control: ${result === "red" ? "red as planted" : "FAILED"} (${out}).`);
    for (const path of silent) console.log(`  not reported: ${path}`);
    for (const path of others) console.log(`  also red: ${path}`);
    return result === "red" ? 0 : 1;
  }
  const proofs = `${String(statements.length)} proven, ${sign ? "published" : "nothing published"}`;
  console.log(`Coverage jobs for tree ${tree}: ${proofs} (${out}).`);
  for (const name of leftOut) console.log(`  not selected by the change: ${name}`);
  for (const name of missing) console.log(`  not proven here, GitHub decides: ${name}`);
  return missing.length === 0 ? 0 : 1;
}

// `isolated` says that the containers reach nothing unmerged code must not reach. The command offers
// no way to say so: only tests of the steps around the containers do.
export const TOOLS = {
  program: join(HERE, "ci-local.mjs"),
  checkout: dirname(HERE),
  work: WORK_DIRECTORY,
  beatMs: BEAT_MS,
  repository: THIS_REPOSITORY,
};

/** 0: every job the change selects is green, or the red control red; 1: not so; 2: not checked. */
export async function main(argv, cwd, tools = TOOLS) {
  try {
    const values = options(argv);
    return report(await proveAll(cwd, values, tools), values.sign);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "failed";
    console.error(`run-mac-coverage-proof: NOT CHECKED: ${reason}`);
    return 2;
  }
}

if (startedDirectly(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2), process.cwd());
}
