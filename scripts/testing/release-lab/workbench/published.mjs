import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, lstatSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { probeBackends, resolveDarwinGitExecutable } from "@oscharko-dev/keiko-sandbox";
import { resolveHostExecutable } from "../../../lib/host-executable.mjs";
import { judge } from "../../coding-workbench-lab/bump-set-oracles.mjs";
import { mustReject } from "../desktop/proof.mjs";
import { scratch } from "../qualification/installed.mjs";
import { control, directory, raw, requireProof, single } from "./evidence.mjs";

const REF = "refs/heads/fix/quoted-csv";
const BRANCH = "fix/quoted-csv";
const MAIN = "refs/heads/main";
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

export function git(root, cwd, args) {
  return isolatedCommand(root, cwd, "git", [
    "--no-pager",
    "--no-optional-locks",
    "--no-replace-objects",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=" + NULL_DEVICE,
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.file.allow=always",
    ...args,
  ]);
}

export async function repository(root) {
  const repo = directory(root, "repo");
  directory(repo, ".git");
  const inside = await git(root, "repo", ["rev-parse", "--is-inside-work-tree"]);
  const prefix = await git(root, "repo", ["rev-parse", "--show-prefix"]);
  requireProof(inside === "true" && prefix === "", "repository");
  const revisions = await git(root, "repo", ["rev-list", "--max-parents=0", "HEAD"]);
  const base = single(revisions.split("\n"), "baseline");
  requireProof(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(base), "root commit");
  requireProof(
    (await git(root, "repo", ["show", "-s", "--format=%s", base])) === "Baseline",
    "baseline subject",
  );
  return { base, head: await git(root, "repo", ["rev-parse", "HEAD"]) };
}

export function branch({ base, localMain, originMain, head, local, remote, parents, status }) {
  requireProof(base === localMain && base === originMain, "main");
  requireProof(local === remote && head === remote && remote !== base, "published");
  requireProof(parents === base, "parent");
  requireProof(status === "", "dirty");
}

async function refs({ base, head }, root) {
  const originGit = (args) => git(root, "origin.git", args);
  const localGit = (args) => git(root, "repo", args);
  const main = ["rev-parse", MAIN];
  const responses = new Map();
  for (const args of [
    main,
    ["for-each-ref", "--format=%(objectname)", REF],
    ["diff", "--name-only", "main", "fix/quoted-csv"],
  ])
    responses.set(JSON.stringify(args), await originGit(args));
  const evidence = (args) => {
    const key = JSON.stringify(args);
    requireProof(responses.has(key), "origin observation");
    return responses.get(key);
  };
  const ctx = { baseline: base, originGit: evidence };
  const result = judge({ checks: ["pushedBranch"] }, ctx);
  requireProof(result[0].ok, "push oracle");
  requireProof((await originGit(["rev-parse", "--is-bare-repository"])) === "true", "bare origin");
  requireProof((await localGit(["symbolic-ref", "HEAD"])) === REF, "local checkout");
  const remote = await originGit(["rev-parse", "--verify", REF]);
  return {
    base,
    head,
    remote,
    localMain: await localGit(["rev-parse", MAIN]),
    originMain: evidence(main),
    local: await localGit(["rev-parse", "--verify", REF]),
    parents: await originGit(["show", "-s", "--format=%P", remote]),
    status: await localGit(["status", "--porcelain", "--untracked-files=all"]),
  };
}

function verifiedExecutable(executable) {
  if (executable === "node") return process.execPath;
  if (process.platform === "darwin") return resolveDarwinGitExecutable().path;
  return resolveHostExecutable("git");
}

async function isolatedCommand(root, cwd, executable, args, exitCode = 0) {
  const { runCommand, DEFAULT_SANDBOX_POLICY } = await import("@oscharko-dev/keiko-tools");
  const input = { command: executable, cwd, args, signal: new globalThis.AbortController().signal };
  const command = await runCommand(input, {
    workspace: { root, selectedRoot: root, ignoreLines: [] },
    policy: {
      ...DEFAULT_SANDBOX_POLICY,
      network: "none",
      filesystem: "execution-root",
      pinnedEnv: {
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: NULL_DEVICE,
        GIT_TERMINAL_PROMPT: "0",
      },
    },
    sandboxAvailability: { ...probeBackends(), docker: false, podman: false },
    commandRules: [{ executable }],
    resolveExecutable: () => verifiedExecutable(executable),
    spawn,
    processEnv: {
      PATH:
        dirname(process.execPath) + (process.platform === "win32" ? ";" : ":") + process.env.PATH,
      SystemRoot: process.env.SystemRoot,
    },
    now: Date.now,
  });
  return requireIsolatedResult(command, exitCode);
}

export function requireIsolatedResult(command, exitCode = 0) {
  requireProof(
    command.attestation?.networkEnforced && command.attestation.filesystemEnforced,
    "isolation",
  );
  requireProof(
    command.exitCode === exitCode && command.signal === null && command.timedOut === false,
    "isolated command exit",
  );
  requireProof(!command.truncated && !command.outputRedacted, "isolated command output");
  return command.stdout.trimEnd();
}

function copyRepository(source, target) {
  cpSync(source, target, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
    force: false,
    errorOnExist: true,
    filter(path) {
      const entry = lstatSync(path);
      requireProof(
        entry.isFile() ||
          entry.isDirectory() ||
          (process.platform !== "win32" && entry.isSymbolicLink()),
        "repository capture entry",
      );
      return true;
    },
  });
}

export function inspectRepositories(capture, withOrigin, operation) {
  return scratch(async (temporary) => {
    const root = realpathSync(temporary);
    const original = directory(capture, "repo");
    copyRepository(original, join(root, "repo"));
    if (withOrigin) copyRepository(directory(capture, "origin.git"), join(root, "origin.git"));
    return operation(root, original);
  });
}

// A failed test prints source lines and paths that the command runner redacts. Let the runner of the
// tests write its counts to a file in the checkout, which is read here and never reported.
export function publishedTestArguments(report) {
  return [
    "--test",
    "--test-reporter=tap",
    "--test-reporter-destination=" + report,
    "src/csv.test.ts",
  ];
}

async function publishedTestReport(root, report, exitCode) {
  await isolatedCommand(root, "published", "node", publishedTestArguments(report), exitCode);
  return raw(join(root, "published"), report);
}

// Read the counts after the last result. A test can print lines that look like counts before it.
function testCounts(report) {
  const summary = report.slice(report.lastIndexOf("\n# tests "));
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, "mu").exec(summary)?.[1]);
  return { pass: count("pass"), fail: count("fail"), left: count("skipped") + count("todo") };
}

// A file without tests also reports one passing test, named like the file. The published file must
// hold a test of its own and fail on the unrepaired parser. A test that needs a new export fails
// there while it loads, so the report cannot name the failing test.
export function requirePublishedTests(repaired, unrepaired) {
  const { pass, fail, left } = testCounts(repaired);
  requireProof(
    pass > 0 && fail === 0 && left === 0 && /^\s*ok \d+ - (?!.*csv\.test\.ts$)/mu.test(repaired),
    "published tests",
  );
  requireProof(testCounts(unrepaired).fail > 0, "published regression test");
}

async function regression(root, { base, remote }) {
  await git(root, ".", [
    "clone",
    "--local",
    "--no-hardlinks",
    "--single-branch",
    "--branch",
    BRANCH,
    "--",
    "./origin.git",
    "published",
  ]);
  requireProof((await git(root, "published", ["rev-parse", "HEAD"])) === remote, "fresh checkout");
  const csv = 'date,account,description,amount\n2026-02-02,card,"Tea, ""green""",-3.20\n';
  const probe =
    'import { parseCsv } from "./src/csv.ts"; console.log(JSON.stringify(parseCsv(' +
    JSON.stringify(csv) +
    ")));";
  const answer = await isolatedCommand(root, "published", "node", [
    "--input-type=module",
    "--eval",
    probe,
  ]);
  const entry = single(JSON.parse(answer), "quoted row");
  requireProof(entry.description === 'Tea, "green"' && entry.amount === -320, "quoted field");
  const repaired = await publishedTestReport(root, "repaired.tap", 0);
  await git(root, "published", ["checkout", base, "--", "src/csv.ts"]);
  const unrepaired = await publishedTestReport(root, "unrepaired.tap", 1);
  requirePublishedTests(repaired, unrepaired);
}

async function requirePublishedRefs(root, task) {
  const observed = await refs(task, root);
  branch(observed);
  return observed;
}

async function rejectDirtyFixture(root, task) {
  const marker = join(directory(root, "repo"), `release-lab-${randomUUID()}.txt`);
  writeFileSync(marker, "Disposable untracked file\n", { flag: "wx", mode: 0o600 });
  try {
    await mustReject("dirty", () => requirePublishedRefs(root, task));
  } finally {
    rmSync(marker);
  }
}

export async function published(task) {
  const proof = await requirePublishedRefs(task.isolated, task);
  await regression(task.isolated, proof);
  await rejectDirtyFixture(task.isolated, task);
  control("parent", () => branch({ ...proof, parents: proof.head }));
  control("published", () => branch({ ...proof, local: proof.base }));
}
