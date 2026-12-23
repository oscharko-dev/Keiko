#!/usr/bin/env node
// Runs the ten coverage jobs of one commit on the project's own Mac, in the containers of the local
// CI, and publishes a signed proof for each green one while GitHub runs the other jobs
// (docs/qa/local-ci.md). Start it before the push, from an up-to-date checkout of dev.
//
//   node scripts/run-mac-coverage-proof.mjs --head <commit> (--key <signing key> | --no-sign)
//     [--base <older dev commit>] [--out <folder>] [--work-directory <folder>] [--red-control]
//
// For a signature, `--head` must be the tip of a branch of this repository. The key stays with this
// process: the code of the pull request runs only in the containers, which see no folder of this
// machine. While the jobs run, a signed claim says so every minute; the pull request's run waits only
// for such a claim. With --no-sign nothing is claimed or published. --red-control adds one failing test to each of the three
// suites: exit 0 then means that all three suites reported exactly theirs.

import { spawn, execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { clearInterval, setInterval } from "node:timers";
import { fileURLToPath, URL } from "node:url";
import { Worker } from "node:worker_threads";

import { inOrder } from "./lib/ci-local/in-order.mjs";
import { NotCheckedError } from "./lib/mac-proof/guest.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";
import {
  confined,
  DEV,
  file,
  git,
  mergeTree,
  outputFolder,
  requireAcceptable,
  requireProvableBranch,
  SIGNALS,
} from "./run-mac-proof.mjs";
import { pushRefs, signText, storeCommit } from "./sign-mac-proof.mjs";
import {
  CLAIM,
  COVERAGE_KEPT,
  COVERAGE_NAMESPACE,
  coverageChecks,
  coverageRef,
  scopeOf,
} from "./verify-mac-coverage.mjs";
import { definitionDigest, GIT, REGISTER_PATH, WORKFLOW_PATH } from "./verify-mac-proof.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const WORKFLOW = WORKFLOW_PATH.split("/").at(-1);
const BEAT_MS = 60_000;
/** Long enough for a push in between, short enough that a Mac that stopped costs little. */
const PROMISE_MS = 6 * 60_000;
const PACKERS = 4;
/** The results are read within minutes and never again; the small signed statements stay. */
const KEPT_DAYS = 2;
const DAY_MS = 86_400_000;
const FILES_PREFIX = "refs/mac-coverage-files/";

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

/** Everything that is established before a container starts. */
function prepare({ cwd, head, base, sign }) {
  // Without a signature the run vouches for nothing, so it may also measure a commit of the past.
  if (sign) requireProvableBranch(cwd, head);
  git(cwd, "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/dev:${DEV}`, head);
  const dev = git(cwd, "rev-parse", "--verify", `${DEV}^{commit}`);
  const merged = base === undefined ? dev : git(cwd, "rev-parse", "--verify", `${base}^{commit}`);
  git(cwd, "merge-base", "--is-ancestor", merged, dev);
  const tree = mergeTree(cwd, merged, head);
  const workflow = file(cwd, `${tree}:${WORKFLOW_PATH}`);
  if (sign) requireAcceptable(cwd, { dev, merged, tree, workflow, more: COVERAGE_KEPT });
  const register = JSON.parse(file(cwd, `${sign ? dev : "HEAD"}:${REGISTER_PATH}`));
  const checks = coverageChecks(register);
  if (checks.length === 0) throw new NotCheckedError("the register names no coverage job");
  return { head, base: merged, tree, workflow, checks };
}

/** Git without the hooks of this checkout: nothing of the candidate may start on this machine. */
function plainGit(cwd, ...args) {
  const quiet = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"];
  return execFileSync(GIT, [...quiet, ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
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

function localCiArguments({ checks, base }, work) {
  const jobs = checks.flatMap(({ name }) => ["--job", name]);
  return ["--base", base, "--work-directory", work, "--keep-artifacts", ...jobs];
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
  const own = existsSync(work) ? readdirSync(work) : [];
  const runs = own.filter((name) => name.startsWith("run-") && !known.has(name));
  const folder = runs.length === 1 ? join(work, runs[0]) : undefined;
  if (folder === undefined || !existsSync(join(folder, "result.json"))) {
    throw new NotCheckedError(`the local CI ended with ${String(code)} and left no result`);
  }
  return folder;
}

/** The scope this run's own first jobs decided, read as GitHub's jobs read it. */
function scopeIn(record) {
  const outputs = (id) => record.jobs.find(({ key }) => key === `${WORKFLOW}/${id}`)?.outputs ?? {};
  const change = outputs("change-scope");
  return scopeOf({
    TEST_PACKAGES: change["test-packages"],
    TEST_UI: change["test-ui"],
    TEST_COMPLEMENT: outputs("verified-tree")["coverage-complement"],
  });
}

function packFile(path) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new NotCheckedError(`a job left no regular file ${path}`);
  }
  return new Promise((resolve, reject) => {
    const program = new URL("lib/mac-proof/pack-worker.mjs", import.meta.url);
    const worker = new Worker(program, { workerData: { path } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", () => reject(new NotCheckedError(`${path} could not be packed`)));
  });
}

/** What a job uploads under this scope: the failure inventory exists only for a full run. */
export function expectedFiles(check, scope) {
  return check.files.filter(({ whenFull }) => whenFull !== true || scope.packages === "");
}

/** Packs what one green job uploaded into the commit that carries it, and describes it. */
async function collectFiles(cwd, check, { folder, scope }) {
  const content = {};
  const list = [];
  await inOrder(expectedFiles(check, scope), async ({ artifact, name }) => {
    const path = join(folder, "artifacts", WORKFLOW, artifact, name);
    const { kind, packed, shared, sha256, size } = await packFile(path);
    content[`file-${String(list.length)}`] = packed;
    for (const [group, bytes] of Object.entries(shared)) content[`shared-${group}`] = bytes;
    list.push({ artifact, name, kind, sha256, size });
  });
  return { commit: storeCommit(cwd, content, `coverage ${check.id}`), list };
}

/** The statement about one green job. It says only what this process established or observed. */
function statement(prepared, check, { record, scope, files, at }) {
  const { tree, head, base, workflow } = prepared;
  const job = record.jobs.find(({ name }) => name === check.name);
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

function publishProofs(cwd, statements, { tree, key, at }) {
  const refs = statements.flatMap((value) => [
    [filesRef(tree, value.check, at), value.files.commit],
    [
      coverageRef(tree, value.check),
      storeCommit(cwd, signed(value, key), `coverage proof ${tree}`),
    ],
  ]);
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

/** The failing test files each suite named in its own inventory. */
export function reportedFailures(folder) {
  const root = join(folder, "artifacts", WORKFLOW);
  const names = existsSync(root) ? readdirSync(root) : [];
  return names
    .filter((name) => name.startsWith("ci-test-failures-"))
    .flatMap((name) => readdirSync(join(root, name)).map((entry) => join(root, name, entry)))
    .filter((path) => lstatSync(path).isFile())
    .flatMap((path) => JSON.parse(readFileSync(path, "utf8")));
}

function controlResult(folder) {
  const failures = reportedFailures(folder);
  const missing = CONTROL_TESTS.filter((path) => !failures.includes(path));
  const others = failures.filter((path) => !CONTROL_TESTS.includes(path));
  return {
    result: missing.length === 0 && others.length === 0 ? "red" : "failed",
    missing,
    others,
  };
}

async function statementsOf(cwd, prepared, folder, at) {
  const record = JSON.parse(readFileSync(join(folder, "result.json"), "utf8"));
  const { base, tree } = record.identity;
  if (tree !== prepared.tree || base !== prepared.base) {
    throw new NotCheckedError("the local CI measured another tree");
  }
  const scope = scopeIn(record);
  const green = prepared.checks.filter(({ name }) =>
    record.jobs.some((job) => job.name === name && job.result === "success"),
  );
  const statements = [];
  const waiting = [...green];
  const next = async () => {
    const check = waiting.shift();
    if (check === undefined) return;
    const files = await collectFiles(cwd, check, { folder, scope });
    statements.push(statement(prepared, check, { record, scope, files, at }));
    await next();
  };
  await Promise.all(Array.from({ length: PACKERS }, next));
  return statements;
}

const PATHS = ["key", "out", "work-directory"];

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
  const given = PATHS.filter((name) => values[name] !== undefined);
  const paths = Object.fromEntries(given.map((name) => [name, confined(name, values[name])]));
  return { ...values, ...paths, sign, control: values["red-control"] };
}

/** The candidate's checkout. The local CI reads commits of it; no program of it runs here. */
function withCandidate(cwd, head, out, use) {
  const candidate = join(out, "candidate");
  plainGit(cwd, "worktree", "add", "--quiet", "--detach", candidate, head);
  return use(candidate).finally(() => plainGit(cwd, "worktree", "remove", "--force", candidate));
}

async function measure(cwd, prepared, values, { out, program, onStart }) {
  const work = values["work-directory"] ?? join(out, "ci-local");
  return withCandidate(cwd, prepared.head, out, async (candidate) => {
    if (values.control) damage(candidate);
    return runJobs(prepared, { candidate, work, program, onStart });
  });
}

async function proveAll(cwd, values, { program, beatMs }) {
  const at = new Date().toISOString();
  const out = outputFolder(values.out);
  const prepared = prepare({ ...values, cwd });
  const { tree, checks } = prepared;
  const { key, sign, control } = values;
  let child;
  const onStart = (started) => {
    child = started;
  };
  const stopClaiming = sign ? keepClaiming(cwd, tree, { key, beatMs }) : () => undefined;
  const stop = (signal) => {
    // The local CI removes its containers first; then its missing result ends this run.
    child?.kill(signal);
  };
  for (const signal of SIGNALS) process.on(signal, stop);
  try {
    const folder = await measure(cwd, prepared, values, { out, program, onStart });
    if (control) return { out, folder, control: controlResult(folder) };
    const statements = await statementsOf(cwd, prepared, folder, at);
    writeFileSync(join(out, "statements.json"), `${JSON.stringify(statements, null, 2)}\n`);
    if (sign) publishProofs(cwd, statements, { tree, key, at });
    const missing = checks.filter(({ id }) => !statements.some(({ check }) => check === id));
    return { out, folder, tree, missing: missing.map(({ name }) => name) };
  } finally {
    stopClaiming();
    for (const signal of SIGNALS) process.removeListener(signal, stop);
    if (sign) removeOutdated(cwd);
  }
}

function report({ out, tree, missing, control }, sign) {
  if (control !== undefined) {
    const { result, missing: silent, others } = control;
    console.log(`Red control: ${result === "red" ? "red as planted" : "FAILED"} (${out}).`);
    for (const path of silent) console.log(`  not reported: ${path}`);
    for (const path of others) console.log(`  also red: ${path}`);
    return result === "red" ? 0 : 1;
  }
  const published = sign ? "proofs published" : "nothing published";
  console.log(`Coverage jobs for tree ${tree}: ${published} (${out}).`);
  for (const name of missing) console.log(`  not green here, GitHub decides: ${name}`);
  return missing.length === 0 ? 0 : 1;
}

const TOOLS = { program: join(HERE, "ci-local.mjs"), beatMs: BEAT_MS };

/** 0: all jobs green, or the red control red; 1: not so; 2: not checked. */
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
