// Builds what GitHub would check for this branch: the merge of its head into the base, in a private
// bare repository the jobs fetch from (docs/qa/local-ci.md). Nothing is written to the developer's
// repository, and no commit has to be pushed first.

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { resolveHostExecutable } from "../host-executable.mjs";
import { manifestRows } from "./actions.mjs";

const IDENTITY = {
  GIT_AUTHOR_NAME: "keiko-ci-local",
  GIT_AUTHOR_EMAIL: "ci-local@keiko.invalid",
  GIT_COMMITTER_NAME: "keiko-ci-local",
  GIT_COMMITTER_EMAIL: "ci-local@keiko.invalid",
};

/** A reason the run cannot start that the developer can act on; printed without a stack. */
export class CandidateError extends Error {}

/**
 * This process's environment without the variables that point git at a repository. Git sets them for
 * its hooks; with them, a command meant for the private repository would change the developer's.
 */
function gitEnvironment(executable) {
  const names = execFileSync(executable, ["rev-parse", "--local-env-vars"], { encoding: "utf8" });
  const bound = new Set(names.split("\n"));
  const free = Object.entries(process.env).filter(([name]) => !bound.has(name));
  return { ...Object.fromEntries(free), ...IDENTITY };
}

/** The content filters this account has configured, such as `lfs`. */
function configuredFilters(executable, cwd, env) {
  const args = ["config", "--name-only", "--get-regexp", String.raw`^filter\.`];
  try {
    const names = execFileSync(executable, args, { cwd, encoding: "utf8", env, stdio: "pipe" });
    return [...new Set([...names.matchAll(/^filter\.(.+)\.[^.\n]+$/gmu)].map(([, name]) => name))];
  } catch (error) {
    // Exit 1 says that there is none; any other failure must not leave the filters on.
    if (error.status !== 1) throw error;
    return [];
  }
}

/**
 * Options for git commands that also run inside checkouts of the branch: a relative `core.hooksPath`
 * points into the checkout, and its `.gitattributes` chooses among the configured filters. No hook, no
 * file monitor and no filter may start, because the branch's code runs only in the jobs.
 */
export function quietGit(executable, cwd, env) {
  const off = configuredFilters(executable, cwd, env).flatMap((name) => [
    ...["clean", "smudge", "process"].map((part) => `filter.${name}.${part}=`),
    `filter.${name}.required=false`,
  ]);
  return ["core.hooksPath=/dev/null", "core.fsmonitor=false", ...off].flatMap((set) => ["-c", set]);
}

export function gitIn(cwd) {
  const executable = resolveHostExecutable("git");
  const env = gitEnvironment(executable);
  const quiet = quietGit(executable, cwd, env);
  return (...args) =>
    execFileSync(executable, [...quiet, ...args], {
      cwd,
      encoding: "utf8",
      env,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
}

/**
 * The base GitHub would merge into now. An outdated local copy would make the run judge a merge that
 * will not happen, so it is refused; `--base` names another commit on purpose.
 */
export function currentBase(repository, baseRef) {
  const git = gitIn(repository);
  const local = git("rev-parse", "--verify", `refs/remotes/origin/${baseRef}^{commit}`);
  const [remote] = git("ls-remote", "origin", `refs/heads/${baseRef}`).split("\t");
  if (remote !== local) {
    throw new CandidateError(
      `origin/${baseRef} is not up to date. Run: git fetch origin ${baseRef} (or name a --base).`,
    );
  }
  return local;
}

function requireMeasurableTree(git) {
  if (git("status", "--porcelain", "--untracked-files=normal") !== "") {
    throw new CandidateError(
      "the working tree has uncommitted changes. Commit them: the run checks the committed HEAD.",
    );
  }
  if (git("rev-parse", "--is-shallow-repository") === "true") {
    throw new CandidateError("this clone is shallow. Run: git fetch --unshallow --tags");
  }
}

function mergeTree(git, base, head) {
  try {
    return git("merge-tree", "--write-tree", base, head).split("\n")[0];
  } catch (error) {
    if (error.status !== 1) throw error;
    throw new CandidateError("the branch conflicts with its base. Merge the base first.");
  }
}

function initializeOrigin(source, directory) {
  mkdirSync(directory, { recursive: true });
  const origin = gitIn(directory);
  origin("init", "--quiet", "--bare", "--initial-branch=dev");
  const objects = join(
    source("rev-parse", "--path-format=absolute", "--git-common-dir"),
    "objects",
  );
  // Borrow the developer's objects read-only; new ones are written to the private repository.
  writeFileSync(join(directory, "objects", "info", "alternates"), `${objects}\n`);
  origin("config", "uploadpack.allowAnySHA1InWant", "true");
  return origin;
}

function copyTags(source, directory) {
  const tags = source("for-each-ref", "--format=%(objectname) %(refname)", "refs/tags");
  const header = "# pack-refs with: sorted \n";
  if (tags === "") return;
  const file = join(directory, "packed-refs");
  if (!existsSync(file)) writeFileSync(file, header);
  appendFileSync(file, `${tags}\n`);
}

/**
 * Creates the origin and returns the identity of the pull request it represents.
 * `options` is `{ repository, directory, baseRef, baseRevision, pullNumber }`.
 */
export function createCandidate(options) {
  const { repository, directory, baseRef, baseRevision, pullNumber } = options;
  const source = gitIn(repository);
  requireMeasurableTree(source);
  const base = source("rev-parse", "--verify", `${baseRevision}^{commit}`);
  const head = source("rev-parse", "--verify", "HEAD^{commit}");
  const headRef = source("branch", "--show-current") || "detached-head";
  const origin = initializeOrigin(source, directory);
  copyTags(source, directory);
  const tree = mergeTree(origin, base, head);
  const message = `Merge ${head} into ${base}`;
  const candidate = origin("commit-tree", tree, "-p", base, "-p", head, "-m", message);
  origin("update-ref", `refs/heads/${baseRef}`, base);
  if (headRef !== baseRef) origin("update-ref", `refs/heads/${headRef}`, head);
  origin("update-ref", `refs/pull/${String(pullNumber)}/merge`, candidate);
  const paths = origin("diff", "--name-only", "--no-renames", "-z", `${base}...${head}`)
    .split("\0")
    .filter(Boolean);
  return { base, head, headRef, candidate, tree, paths, title: source("log", "-1", "--format=%s") };
}

/** Copies every borrowed object, so the repository can be moved into a container as it is. */
export function sealOrigin(directory) {
  // Existing deltas are reused; searching for better ones would only cost time.
  gitIn(directory)("repack", "-a", "-d", "-q", "--window=0");
  rmSync(join(directory, "objects", "info", "alternates"));
}

/** Reads a file of the candidate, never of the working tree. */
export function candidateReader(directory, candidate) {
  const git = gitIn(directory);
  return {
    read: (path) => git("show", `${candidate}:${path}`),
    list: (path) => git("ls-tree", "--name-only", `${candidate}:${path}`).split("\n"),
    manifests: () => manifestRows(git("ls-tree", "-r", candidate)),
  };
}

/** The `github` context a pull request to this base would carry. */
export function githubContext(identity, options) {
  const { repository, baseRef, pullNumber, body } = options;
  const [owner] = repository.split("/");
  const pullRequest = {
    number: pullNumber,
    state: "open",
    draft: false,
    title: identity.title,
    body,
    labels: [],
    user: { login: owner },
    base: { ref: baseRef, sha: identity.base, repo: { full_name: repository } },
    head: { ref: identity.headRef, sha: identity.head, repo: { full_name: repository } },
  };
  return {
    event_name: "pull_request",
    event: { action: "synchronize", number: pullNumber, pull_request: pullRequest },
    repository,
    repository_owner: owner,
    ref: `refs/pull/${String(pullNumber)}/merge`,
    ref_name: `${String(pullNumber)}/merge`,
    base_ref: baseRef,
    head_ref: identity.headRef,
    sha: identity.candidate,
    actor: owner,
    run_id: "0",
    run_attempt: "1",
    server_url: "https://github.com",
  };
}
