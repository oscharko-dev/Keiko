import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultGitProcessRunner,
  GIT_BASE_ARGS,
  gitWorktreeWriteRunner,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import { isolateGitConfiguration } from "./gitFixtureConfiguration.test-support.js";
import { pullInTwoSteps } from "./syncUnreviewedPull.js";

// A pull no card reviewed that names another remote than its branch's upstream remote is refused
// before any fetch or join, with one closed, logged reason (#4659 review).

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } },
  ).trim();
}

function repository(): string {
  const state = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), "keiko-other-remote-")));
  cleanup.push(() => {
    rmSync(state, { recursive: true, force: true });
  });
  isolateGitConfiguration(join(state, "home"));
  const work = join(state, "work");
  git(state, "init", "--quiet", "--initial-branch=main", work);
  writeFileSync(join(work, "a.txt"), "a\n");
  git(work, "add", "a.txt");
  git(work, "commit", "--quiet", "-m", "Base");
  const remote = join(state, "remote.git");
  git(state, "clone", "--quiet", "--bare", work, remote);
  const root = join(state, "repository");
  git(state, "clone", "--quiet", remote, root);
  git(root, "remote", "add", "mirror", remote);
  return root;
}

describe("a pull that names another remote than the branch's upstream remote", () => {
  it("is refused before Git fetches or joins anything, and says why on the sync log", async () => {
    const root = repository();
    const before = git(root, "rev-parse", "HEAD");
    const network = vi.fn<GitProcessRunner>(() => Promise.reject(new Error("must not fetch")));
    const worktree = vi.fn<GitProcessRunner>(() => Promise.reject(new Error("must not join")));
    const log = captureActivityLog();
    const result: GitProcessResult = await pullInTwoSteps(
      network,
      worktree,
      defaultGitProcessRunner,
      { activityLog: log.sink, correlationId: "other-remote-unconnected" },
    )([...GIT_BASE_ARGS, "-C", root, "pull", "--ff-only", "--no-edit", "mirror"], {
      cwd: root,
      maxBytes: 65_536,
      timeoutMs: 30_000,
    });
    expect(result.exitCode).not.toBe(0);
    expect(network).not.toHaveBeenCalled();
    expect(worktree).not.toHaveBeenCalled();
    expect(git(root, "rev-parse", "HEAD")).toBe(before);
    const [stopped] = log.withOp("git.sync.destination-pin.stopped");
    expect(stopped).toMatchObject({
      correlationId: "other-remote-unconnected",
      errorKind: "invalid-request",
      extra: { stage: "other-remote" },
    });
    expect(JSON.stringify(stopped)).not.toContain(root);
  });

  // #4659 review: with a tag named like the branch, `symbolic-ref --short` printed `heads/main`, so
  // the branch's upstream remote was not found and the other remote was not refused.
  it("is refused as well when a tag shares the branch's name", async () => {
    const root = repository();
    git(root, "tag", "main");
    const network = vi.fn<GitProcessRunner>(() => Promise.reject(new Error("must not fetch")));
    const worktree = vi.fn<GitProcessRunner>(() => Promise.reject(new Error("must not join")));
    const log = captureActivityLog();
    const result = await pullInTwoSteps(network, worktree, defaultGitProcessRunner, {
      activityLog: log.sink,
      correlationId: "other-remote-tag",
    })([...GIT_BASE_ARGS, "-C", root, "pull", "--ff-only", "--no-edit", "mirror"], {
      cwd: root,
      maxBytes: 65_536,
      timeoutMs: 30_000,
    });
    expect(result.exitCode).not.toBe(0);
    expect(network).not.toHaveBeenCalled();
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { correlationId: "other-remote-tag", extra: { stage: "other-remote" } },
    ]);
  });

  it("does not refuse a pull that names the upstream remote itself", async () => {
    const root = repository();
    const network = vi.fn<GitProcessRunner>(() =>
      Promise.resolve({ exitCode: 0, signal: null, stdout: "", stderr: "", truncated: false }),
    );
    const log = captureActivityLog();
    await pullInTwoSteps(network, gitWorktreeWriteRunner, defaultGitProcessRunner, {
      activityLog: log.sink,
    })([...GIT_BASE_ARGS, "-C", root, "pull", "--ff-only", "--no-edit", "origin"], {
      cwd: root,
      maxBytes: 65_536,
      timeoutMs: 30_000,
    });
    expect(network).toHaveBeenCalled();
    expect(log.withOp("git.sync.destination-pin.stopped")).toEqual([]);
  });
});
