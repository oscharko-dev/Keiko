import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitProcessResult } from "../gitRoutes.js";
import {
  fetchedPullRequestHead,
  ownedPullRequestRef,
  pullRequestRefspec,
  removeOwnedPullRequestRef,
} from "./pullRequestFetchHead.js";

const SHA = "054a6a51f7de518dd6da89523dc859d698d1017c";

function answer(stdout: string, exitCode = 0): GitProcessResult {
  return { exitCode, signal: null, stdout, stderr: "", truncated: false };
}

describe("the ref a pull request checkout owns", () => {
  it("is new for every checkout and lies under the checkout's own prefix", () => {
    const first = ownedPullRequestRef();
    expect(first).toMatch(/^refs\/keiko\/pr-checkout\/[0-9a-f]{24}$/u);
    expect(ownedPullRequestRef()).not.toBe(first);
  });

  it("is the destination of the one refspec the fetch is given", () => {
    const ref = ownedPullRequestRef();
    expect(pullRequestRefspec(7, ref)).toBe(`refs/pull/7/head:${ref}`);
  });

  it("names the commit the owned ref holds, asking for exactly that ref", async () => {
    const asked: (readonly string[])[] = [];
    const run = (args: readonly string[]): Promise<GitProcessResult> => {
      asked.push(args);
      return Promise.resolve(answer(`${SHA}\n`));
    };
    const ref = ownedPullRequestRef();
    await expect(fetchedPullRequestHead(run, ref)).resolves.toBe(SHA);
    expect(asked[0]).toEqual([
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${ref}^{commit}`,
    ]);
  });

  it("names no commit when the fetch wrote nothing, or for a ref that is not the checkout's", async () => {
    const missing = (): Promise<GitProcessResult> => Promise.resolve(answer("", 1));
    await expect(fetchedPullRequestHead(missing, ownedPullRequestRef())).resolves.toBeUndefined();
    const run = (): Promise<GitProcessResult> => Promise.resolve(answer(`${SHA}\n`));
    await expect(fetchedPullRequestHead(run, "refs/heads/main")).resolves.toBeUndefined();
    await expect(fetchedPullRequestHead(run, "FETCH_HEAD")).resolves.toBeUndefined();
  });

  it("removes only a ref under the checkout's prefix", async () => {
    const asked: (readonly string[])[] = [];
    const run = (args: readonly string[]): Promise<GitProcessResult> => {
      asked.push(args);
      return Promise.resolve(answer(""));
    };
    const ref = ownedPullRequestRef();
    await removeOwnedPullRequestRef(run, ref);
    await removeOwnedPullRequestRef(run, "refs/heads/main");
    expect(asked).toEqual([["update-ref", "-d", ref]]);
  });
});

// A fetch run by anything else (another remote's pull request of the same number) rewrites
// FETCH_HEAD; the ref the checkout owns is written by its own fetch alone. Real Git.
describe("fetchedPullRequestHead against a concurrent fetch from another repository", () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dispose of cleanup.splice(0)) dispose();
  });

  function git(cwd: string, ...args: string[]): string {
    return execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
      { cwd, env: { ...process.env, GIT_ALLOW_PROTOCOL: "file" }, encoding: "utf8" },
    ).trim();
  }

  it("still names the commit of the pull request the checkout fetched", async () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "keiko-pr-head-")));
    cleanup.push(() => {
      rmSync(state, { recursive: true, force: true });
    });
    const home = join(state, "home");
    git(state, "init", "--quiet", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", join(home, ".gitconfig"));
    const origin = join(state, "origin");
    const other = join(state, "other");
    for (const [repository, content] of [
      [origin, "the pull request\n"],
      [other, "another repository's pull request\n"],
    ] as const) {
      git(state, "init", "--quiet", "--initial-branch=main", repository);
      writeFileSync(join(repository, "file.txt"), content);
      git(repository, "add", "--all");
      git(repository, "commit", "--quiet", "-m", "Pull request");
      git(repository, "update-ref", "refs/pull/7/head", "HEAD");
    }
    const root = join(state, "repository");
    git(state, "init", "--quiet", "--initial-branch=main", root);
    const owned = ownedPullRequestRef();
    git(root, "fetch", "--quiet", origin, pullRequestRefspec(7, owned));
    const expected = git(origin, "rev-parse", "HEAD");
    // The concurrent fetch lands after the checkout's own, before its read.
    git(root, "fetch", "--quiet", other, "refs/pull/7/head");
    const hostile = git(other, "rev-parse", "HEAD");
    expect(git(root, "rev-parse", "FETCH_HEAD")).toBe(hostile);
    const run = (args: readonly string[]): Promise<GitProcessResult> =>
      Promise.resolve(answer(git(root, ...args)));
    await expect(fetchedPullRequestHead(run, owned)).resolves.toBe(expected);
    expect(expected).not.toBe(hostile);
  });
});
