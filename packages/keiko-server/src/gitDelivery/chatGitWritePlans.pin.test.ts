import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitEnv } from "@oscharko-dev/keiko-git";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { captureActivityLog, type ActivityLogCapture } from "../activityLogCapture.test-support.js";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import { buildUiHandlerDeps } from "../deps.js";
import {
  isChatGitWriteRefusal,
  planChatGitWrite,
  type ChatGitWriteResult,
} from "./chatGitWritePlans.js";

// A remote pointed elsewhere after the run checked it is not read again: the fetch or pull reaches
// the address its card showed through a private remote pinned to it, or it stops before the network
// (#4617). Each test re-points `origin` from inside the approval check the run consults before Git
// contacts the network, the window a pull's write gate or Git's credential discovery leaves open.

const cleanup: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dispose of cleanup.splice(0)) await dispose();
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  cleanup.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function git(root: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: root,
    env: { ...gitEnv(), GIT_ALLOW_PROTOCOL: "file" },
    encoding: "utf8",
  }).trim();
}

function commit(root: string, message: string): string {
  git(
    root,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--quiet",
    "--allow-empty",
    "-m",
    message,
  );
  return git(root, "rev-parse", "HEAD");
}

interface Remotes {
  readonly root: string;
  readonly base: string;
  readonly reviewedHead: string;
  readonly elsewhere: string;
  readonly elsewhereHead: string;
}

/** A clone of the reviewed remote, which has moved on, and another remote that moved elsewhere. */
function remotes(state: string): Remotes {
  const work = join(state, "work");
  git(state, "init", "--quiet", "--initial-branch=main", work);
  const base = commit(work, "Base");
  const reviewed = join(state, "reviewed.git");
  const elsewhere = join(state, "elsewhere.git");
  git(state, "clone", "--quiet", "--bare", work, reviewed);
  git(state, "clone", "--quiet", "--bare", work, elsewhere);
  const root = join(state, "repository");
  git(state, "clone", "--quiet", reviewed, root);
  const reviewedHead = commit(work, "Reviewed");
  git(work, "push", "--quiet", reviewed, "main");
  git(work, "reset", "--quiet", "--hard", base);
  const elsewhereHead = commit(work, "Elsewhere");
  git(work, "push", "--quiet", "--force", elsewhere, "main");
  return { root, base, reviewedHead, elsewhere, elsewhereHead };
}

/** The person's own Git configuration, empty, so no machine setting reaches the fixture. */
function isolatedUserConfig(state: string): void {
  const home = join(state, "home");
  mkdirSync(join(home, "xdg"), { recursive: true });
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", join(home, "xdg"));
}

async function approvedRun(
  state: string,
  root: string,
  operation: "git.fetch" | "git.pull",
  log: ActivityLogCapture,
  repoint: (call: number) => void,
): Promise<ChatGitWriteResult> {
  const deps = buildUiHandlerDeps({
    configPath: undefined,
    evidenceDir: join(state, "evidence"),
    uiDbPath: join(state, "ui.db"),
    env: { KEIKO_MEMORY_DIR: join(state, "memory"), KEIKO_OS_KEYCHAIN: "off" },
  });
  cleanup.unshift(async () => {
    await deps.dispose?.();
  });
  const planned = await planChatGitWrite(
    {
      deps: { ...deps, activityLog: log.sink },
      workspace: contentFreeWorkspaceFor(root),
      fs: nodeWorkspaceFs,
      signal: new AbortController().signal,
      correlationId: "chat-sync-pin",
      current: () => true,
      run: { runId: "run", envelopeDigest: "digest" },
    },
    operation,
    {},
  );
  if (isChatGitWriteRefusal(planned)) throw new Error(`Refused: ${planned.refused}`);
  expect(planned.preview.destination).toBe(join(state, "reviewed.git"));
  let calls = 0;
  return planned.run({
    approvals: [],
    current: () => {
      calls += 1;
      repoint(calls);
      return true;
    },
  });
}

describe("a fetch or pull pointed elsewhere after its last check", () => {
  it.each(["git.fetch", "git.pull"] as const)(
    "%s reaches the reviewed address when the remote is re-pointed right before Git runs",
    async (operation) => {
      const state = scratch("keiko-chat-sync-pin-");
      isolatedUserConfig(state);
      const fixture = remotes(state);
      const log = captureActivityLog();
      // The first check runs before the pinned remote is set up, every later one right before Git.
      const result = await approvedRun(state, fixture.root, operation, log, (call) => {
        if (call === 2) git(fixture.root, "remote", "set-url", "origin", fixture.elsewhere);
      });
      expect(result).toEqual({ outcome: "completed", reason: "succeeded" });
      expect(git(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.reviewedHead);
      if (operation === "git.pull")
        expect(git(fixture.root, "rev-parse", "HEAD")).toBe(fixture.reviewedHead);
      // Nothing was read from the address the person never saw, and the private remote left nothing.
      expect(() =>
        git(fixture.root, "cat-file", "-e", `${fixture.elsewhereHead}^{commit}`),
      ).toThrow();
      expect(git(fixture.root, "config", "--get", "branch.main.remote")).toBe("origin");
      expect(git(fixture.root, "remote")).toBe("origin");
      expect(log.withOp("git.sync.destination-pin.stopped")).toEqual([]);
    },
  );

  it.each(["git.fetch", "git.pull"] as const)(
    "%s stops before the network when the remote no longer reaches the reviewed address",
    async (operation) => {
      const state = scratch("keiko-chat-sync-pin-");
      isolatedUserConfig(state);
      const fixture = remotes(state);
      const log = captureActivityLog();
      const result = await approvedRun(state, fixture.root, operation, log, (call) => {
        if (call === 1) git(fixture.root, "remote", "set-url", "origin", fixture.elsewhere);
      });
      expect(result).toEqual({ outcome: "blocked", reason: "changed-since-review" });
      expect(git(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(fixture.base);
      expect(git(fixture.root, "rev-parse", "HEAD")).toBe(fixture.base);
      expect(() =>
        git(fixture.root, "cat-file", "-e", `${fixture.elsewhereHead}^{commit}`),
      ).toThrow();
      const [event] = log.withOp("git.sync.destination-pin.stopped");
      expect(event).toMatchObject({
        correlationId: "chat-sync-pin",
        errorKind: "target-mutated",
        extra: { stage: "destination-changed" },
      });
      expectActivityLogProof(
        "git.sync.destination-pin.stopped.emitted-line",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(JSON.stringify(event)).not.toContain(state);
    },
  );
});

/** The reviewed remote also carries `other`, a fast-forward of the clone the card never showed. */
function withOther(state: string): string {
  const other = join(state, "other");
  git(state, "clone", "--quiet", join(state, "reviewed.git"), other);
  const otherHead = commit(other, "Other");
  git(other, "push", "--quiet", "origin", "HEAD:refs/heads/other");
  return otherHead;
}

/** `origin/main` names the remote's `other` from now on: the fetch mapping and the merge setting. */
function mapMainToOther(root: string): void {
  git(
    root,
    "config",
    "--replace-all",
    "remote.origin.fetch",
    "+refs/heads/other:refs/remotes/origin/main",
  );
  git(root, "config", "branch.main.merge", "refs/heads/other");
}

describe("a pull held to the remote branch its card showed", () => {
  it("stops before the network when its upstream keeps its name but names another remote branch", async () => {
    const state = scratch("keiko-chat-sync-pin-");
    isolatedUserConfig(state);
    const fixture = remotes(state);
    const otherHead = withOther(state);
    const log = captureActivityLog();
    const result = await approvedRun(state, fixture.root, "git.pull", log, (call) => {
      if (call === 1) mapMainToOther(fixture.root);
    });
    expect(result).toEqual({ outcome: "blocked", reason: "changed-since-review" });
    expect(git(fixture.root, "rev-parse", "HEAD")).toBe(fixture.base);
    expect(() => git(fixture.root, "cat-file", "-e", `${otherHead}^{commit}`)).toThrow();
    expect(log.withOp("git.sync.destination-pin.stopped")).toMatchObject([
      { errorKind: "target-mutated", extra: { stage: "destination-changed" } },
    ]);
  });

  it("merges the remote branch a fetch mapping the card already showed names", async () => {
    const state = scratch("keiko-chat-sync-pin-");
    isolatedUserConfig(state);
    const fixture = remotes(state);
    const otherHead = withOther(state);
    mapMainToOther(fixture.root);
    const log = captureActivityLog();
    const result = await approvedRun(state, fixture.root, "git.pull", log, () => undefined);
    expect(result).toEqual({ outcome: "completed", reason: "succeeded" });
    expect(git(fixture.root, "rev-parse", "HEAD")).toBe(otherHead);
    expect(git(fixture.root, "rev-parse", "refs/remotes/origin/main")).toBe(otherHead);
    expect(log.withOp("git.sync.destination-pin.stopped")).toEqual([]);
  });
});
