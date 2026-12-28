#!/usr/bin/env node
// Run from the base checkout in Change scope. Read the proposed merge as Git
// objects only. A missing proof or failed reproduction always costs the full plan.
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { greenBase } from "./lib/ci-version-evidence.mjs";
import { versionCut } from "./lib/ci-version-cut.mjs";
import { reproduceCut } from "./lib/ci-version-replay.mjs";
import { changedEntries } from "./select-ci-tests.mjs";

const SHA = /^[a-f0-9]{40}$/u;

function git(cwd, ...args) {
  return execFileSync(resolveHostExecutable("git"), args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readBlob(cwd, ref, path) {
  // Registry snapshots are larger than the child's stdout buffer. Let Git
  // write the blob directly, preserving every byte without changing a limit.
  const temp = mkdtempSync(join(tmpdir(), "keiko-admission-"));
  const file = join(temp, "object");
  try {
    const fd = openSync(file, "wx");
    try {
      execFileSync(resolveHostExecutable("git"), ["cat-file", "blob", `${ref}:${path}`], {
        cwd,
        stdio: ["ignore", fd, "pipe"],
      });
    } finally {
      closeSync(fd);
    }
    return decode(readFileSync(file, "utf8"), path);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function decode(blob, path) {
  if (blob.includes("\uFFFD") || blob.includes("\0")) throw new Error(path);
  return blob;
}

function changes(cwd, base, candidate) {
  const modeChange = git(cwd, "diff", "--summary", "--no-renames", base, candidate, "--");
  if (modeChange) throw new Error(modeChange.trim().split("\n")[0]);
  return changedEntries(cwd, base, candidate);
}

export async function inspectCut({ base, candidate, cwd, prove, reproduce = reproduceCut }) {
  if (!SHA.test(base) || !SHA.test(candidate) || git(cwd, "rev-parse", "HEAD").trim() !== base) {
    throw new Error("unverified checkout");
  }
  return versionCut({
    entries: changes(cwd, base, candidate),
    before: (path) => readBlob(cwd, base, path),
    after: (path) => readBlob(cwd, candidate, path),
    prove,
    regenerate: (next) => reproduce(base, next, cwd),
  });
}

export function measuredPaths(env, cwd) {
  const base = env.KEIKO_CHANGE_BASE_SHA;
  const target = env.KEIKO_CANDIDATE_SHA;
  const head = env.KEIKO_CHANGE_HEAD_SHA;
  if (![base, target, head].every((sha) => SHA.test(sha ?? ""))) throw new Error("event SHAs");
  if (
    git(cwd, "rev-parse", "HEAD").trim() !== base ||
    git(cwd, "show", "-s", "--format=%P", target).trim() !== `${base} ${head}`
  )
    throw new Error("unverified merge");
  return changedEntries(cwd, base, target).map(({ path }) => path);
}

async function actions(path, token) {
  const response = await globalThis.fetch(`https://api.github.com${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
    redirect: "error",
    signal: globalThis.AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`actions lookup returned ${response.status}`);
  return response.json();
}

function rejectsEvent(env, repo) {
  return (
    env.GITHUB_EVENT_NAME !== "pull_request" ||
    env.GITHUB_BASE_REF !== "dev" ||
    env.KEIKO_HEAD_REPOSITORY !== repo ||
    !repo ||
    Boolean(env.KEIKO_CI_FULL_TESTS && env.KEIKO_CI_FULL_TESTS !== "false")
  );
}

export async function releasePlan(env, cwd, request = actions) {
  const base = env.KEIKO_CHANGE_BASE_SHA;
  const candidate = env.KEIKO_CANDIDATE_SHA;
  const head = env.KEIKO_CHANGE_HEAD_SHA;
  const repo = env.GITHUB_REPOSITORY;
  if (rejectsEvent(env, repo) || !SHA.test(candidate) || !SHA.test(base) || !SHA.test(head)) {
    return { cut: false, reason: "event or override" };
  }
  try {
    if (git(cwd, "show", "-s", "--format=%P", candidate).trim() !== `${base} ${head}`) {
      return { cut: false, reason: "candidate parents" };
    }
    const prove = () => greenBase(repo, base, (path) => request(path, env.GITHUB_TOKEN));
    return await inspectCut({ base, candidate, cwd, prove });
  } catch (error) {
    return { cut: false, reason: error.message };
  }
}
