// Integration coverage for the read-only worktree snapshot reader (Issue #475). Exercises the real
// read-only spawn boundary against a disposable, hermetic git repository: the reader builds a content-
// free GitWorktreeSnapshot from live `git status/branch/remote` output and lists staged paths, without
// any write subcommand reaching the dedicated read allowlist.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv, networkGitEnv } from "@oscharko-dev/keiko-git";
import { PathDeniedError, type WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  workspaceFsWithOwnedRootAuthority,
  workspaceInfoWithOwnedRootAuthority,
} from "@oscharko-dev/keiko-workspace/internal/owned-root-mint";
import { recordingSpawn } from "./_support.js";
import { nodeSpawnFn, type SpawnFn } from "./exec.js";
import {
  GIT_INDEX_UNMERGED,
  GIT_WORKTREE_READ_COMMAND_RULES,
  GitLazyFetchGuardUnsupportedError,
  GitProbeFailedError,
  GitWorktreeReadError,
  createGitReadSession,
  ensureGitLazyFetchGuardSupported,
  gitConfigIndicatesPromisorRemote,
  readGitRemoteAliases,
  readGitRemoteUrl,
  readGitStagedChangeSummary,
  readGitStagedDiff,
  readGitBlobTextWithin,
  readGitFetchRemoteUrl,
  readGitPushRemoteUrls,
  readGitWorktreeSnapshot,
  readStagedConflictMarkerFileCount,
  readStagedPaths,
  type NodeGitWorktreeReaderDeps,
} from "./git-worktree-snapshot-node.js";
import { isCommandAllowed } from "./sandbox.js";
import { DEFAULT_SANDBOX_POLICY, GOVERNED_GIT_REMOTE_CREDENTIAL_ENV_ALLOWLIST } from "./types.js";

let root: string;
let info: WorkspaceInfo;
// Disposable directories a test created beside the repository (fake homes/config dirs).
const scratchDirs: string[] = [];

function git(args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: root, encoding: "utf8" });
}

const CONFIGURED_REMOTE_URL = "https://github.com/alicedev-team/App.git";

// A disposable directory carrying ONE global-scope git config whose `url.<base>.insteadOf` rule
// rewrites every github.com URL onto an enterprise mirror — the exact shape of a corporate
// `~/.gitconfig` (`home`) or `$XDG_CONFIG_HOME/git/config` (`xdg`).
function makeRewritingConfigDir(scope: "home" | "xdg", mirrorBase: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `keiko-git-${scope}-`)));
  scratchDirs.push(dir);
  const configPath = scope === "home" ? join(dir, ".gitconfig") : join(dir, "git", "config");
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `[url "${mirrorBase}"]\n\tinsteadOf = https://github.com/\n`, "utf8");
  return dir;
}

// Drives readGitRemoteUrl through the injected spawn seam and returns the env the git child
// RECEIVED. The fake child answers with one URL line so the read completes on its normal path.
async function captureRemoteUrlReadEnv(
  processEnv: NodeJS.ProcessEnv,
): Promise<Record<string, string>> {
  const spawn = recordingSpawn();
  const pending = readGitRemoteUrl(
    { workspace: info, processEnv, now: () => Date.now(), spawn: spawn.fn },
    "origin",
  );
  // First spawn: the lazy-fetch guard's own promisor-remote probe (reviewer 3941836280) — exit 1
  // with no stdout means "no promisor remote configured", so the guard admits the real remote-url
  // read that follows without a version probe of its own.
  spawn.child.emit("close", 1, null);
  await expect.poll(() => spawn.calls()).toHaveLength(2);
  spawn.child.stdout.emit("data", Buffer.from(`${CONFIGURED_REMOTE_URL}\n`, "utf8"));
  spawn.child.emit("close", 0, null);
  await pending;
  return spawn.calls()[1]?.options.env ?? {};
}

function workspaceInfo(rootPath: string): WorkspaceInfo {
  return {
    root: rootPath,
    selectedRoot: rootPath,
    name: "demo",
    version: undefined,
    testFramework: "vitest",
    sourceDirs: ["src"],
    testDirs: ["tests"],
    languages: ["typescript"],
    ignoreLines: [],
  };
}

function deps(): NodeGitWorktreeReaderDeps {
  return { workspace: info, processEnv: { PATH: process.env.PATH ?? "" }, now: () => Date.now() };
}

function writeLargeIndexFixture(): void {
  const fixtureDir = join(root, "large-index");
  const longName = "x".repeat(128);
  mkdirSync(fixtureDir, { recursive: true });
  for (let i = 0; i < 1_700; i += 1) {
    const name = `entry-${String(i).padStart(4, "0")}-${longName}.txt`;
    writeFileSync(join(fixtureDir, name), "v1\n", "utf8");
  }
  git(["add", "large-index"]);
  git(["commit", "-m", "large index"]);
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-git-read-")));
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@keiko.example"]);
  git(["config", "user.name", "Keiko Test"]);
  git(["config", "commit.gpgsign", "false"]);
  info = workspaceInfo(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("read-only allowlist", () => {
  it("permits only inspection subcommands and denies every mutation/network verb", () => {
    for (const sub of ["status", "rev-parse", "branch", "remote", "diff"]) {
      expect(isCommandAllowed(GIT_WORKTREE_READ_COMMAND_RULES, "git", [sub]).allowed).toBe(true);
    }
    for (const sub of ["commit", "add", "switch", "reset", "push", "fetch"]) {
      expect(isCommandAllowed(GIT_WORKTREE_READ_COMMAND_RULES, "git", [sub]).allowed).toBe(false);
    }
  });
});

describe("read-only lane git-version compatibility", () => {
  // Regression pin: this lane used to prepend `--no-lazy-fetch --no-replace-objects` as CLI flags
  // to every read (git-mutation-node.ts's write lane no longer does either, for the same reason —
  // both lanes now pin the env-var form and gate `--no-lazy-fetch`'s protection on the version
  // check below rather than the incompatible CLI flag).
  // `--no-lazy-fetch` is a newer global option — absent on the git 2.43 that `ubuntu-latest` ships
  // — so on CI every read here exited 129 ("unknown option: --no-lazy-fetch") while the identical
  // read stayed green on a workstation with a newer git (#3384 CI: git-raw-worktree-node.test.ts
  // "never reflects the real upstream/ahead/behind state", draftDeliveryEffects.test.ts "refuses a
  // behind-upstream push"). Git's own docs state each flag is "equivalent to setting the
  // GIT_NO_(LAZY_FETCH|REPLACE_OBJECTS) environment variable", and `immutableReadPolicy` already
  // pins both env vars into every read this lane performs — so the CLI flags were a redundant,
  // version-incompatible duplicate. This pin fails if either flag reappears in the spawned argv.
  it("never passes --no-lazy-fetch/--no-replace-objects as CLI flags, only as pinned env vars", async () => {
    const spawn = recordingSpawn();
    const pending = readGitRemoteAliases({
      workspace: info,
      spawn: spawn.fn,
      now: () => Date.now(),
    });
    // First spawn: the lazy-fetch guard's own promisor-remote probe (reviewer 3941836280) — exit 1
    // with no stdout means "no promisor remote configured", so the guard admits the real `remote`
    // read that follows without a version probe of its own.
    spawn.child.emit("close", 1, null);
    await expect.poll(() => spawn.calls()).toHaveLength(2);
    spawn.child.stdout.emit("data", Buffer.from("origin\n", "utf8"));
    spawn.child.emit("close", 0, null);
    await pending;
    const call = spawn.calls()[1];
    expect(call?.args).toEqual(["remote"]);
    expect(call?.options.env.GIT_NO_LAZY_FETCH).toBe("1");
    expect(call?.options.env.GIT_NO_REPLACE_OBJECTS).toBe("1");
  });
});

// Reviewer 3941836280: Git 2.43 (`ubuntu-latest`'s pinned git) silently IGNORES GIT_NO_LAZY_FETCH —
// its environment.c gained that check only in Git 2.45, the same release that added the CLI flag —
// so the env var pinned above protects nothing there. That gap only matters for a PROMISOR (partial)
// clone; these pins exercise both halves of the resulting gate directly against a scripted spawn.
describe("lazy-fetch guard: version-gated, fail-closed for an at-risk (promisor) repository", () => {
  function answerPromisorProbe(spawn: ReturnType<typeof recordingSpawn>, promisor: boolean): void {
    if (promisor) {
      spawn.child.stdout.emit("data", Buffer.from("remote.origin.promisor true\n", "utf8"));
      spawn.child.emit("close", 0, null);
    } else {
      spawn.child.emit("close", 1, null);
    }
  }

  it("refuses the read outright when the repository is a promisor clone and the installed git cannot enforce the guard", async () => {
    const spawn = recordingSpawn();
    const pending = readGitRemoteAliases({
      workspace: info,
      spawn: spawn.fn,
      now: () => Date.now(),
    });
    answerPromisorProbe(spawn, true);
    await expect.poll(() => spawn.calls()).toHaveLength(2);
    // The version probe: git 2.43 — too old to enforce GIT_NO_LAZY_FETCH.
    spawn.child.stdout.emit("data", Buffer.from("git version 2.43.0\n", "utf8"));
    spawn.child.emit("close", 0, null);
    await expect(pending).rejects.toBeInstanceOf(GitLazyFetchGuardUnsupportedError);
    // The real `remote` read must never have been reached — refused, not read unprotected.
    expect(spawn.calls()).toHaveLength(2);
  });

  it("never calls Git too old when Git could not be started at all", async () => {
    const refusal = await readGitRemoteAliases({
      workspace: info,
      now: () => Date.now(),
      spawn: () => {
        throw Object.assign(new Error("spawn refused"), { code: "EPERM" });
      },
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(GitProbeFailedError);
    expect(refusal).toMatchObject({
      failure: { probe: "version", kind: "not-started", systemErrorCode: "EPERM" },
    });
  });

  it("does not call an old Git the finding when the configuration could not be read", async () => {
    const spawn = recordingSpawn();
    const pending = readGitRemoteAliases({
      workspace: info,
      spawn: spawn.fn,
      now: () => Date.now(),
    }).catch((error: unknown) => error);
    spawn.child.emit("close", 128, null);
    await expect.poll(() => spawn.calls()).toHaveLength(2);
    spawn.child.stdout.emit("data", Buffer.from("git version 2.43.0\n", "utf8"));
    spawn.child.emit("close", 0, null);
    expect(await pending).toMatchObject({
      failure: { probe: "config", kind: "exit-nonzero", exitCode: 128 },
    });
    expect(spawn.calls()).toHaveLength(2);
  });

  it("admits the read once the installed git is new enough to enforce the guard", async () => {
    const spawn = recordingSpawn();
    const pending = readGitRemoteAliases({
      workspace: info,
      spawn: spawn.fn,
      now: () => Date.now(),
    });
    answerPromisorProbe(spawn, true);
    await expect.poll(() => spawn.calls()).toHaveLength(2);
    spawn.child.stdout.emit("data", Buffer.from("git version 2.45.0\n", "utf8"));
    spawn.child.emit("close", 0, null);
    await expect.poll(() => spawn.calls()).toHaveLength(3);
    spawn.child.stdout.emit("data", Buffer.from("origin\n", "utf8"));
    spawn.child.emit("close", 0, null);
    expect(await pending).toEqual(["origin"]);
    expect(spawn.calls()[2]?.args).toEqual(["remote"]);
  });
});

// Real `nodeSpawnFn` for every invocation, but each subcommand is recorded first — the definitive
// signal for "was promisor risk (re)detected", since `probeGitVersionGuardSupport`'s `version`
// probe is reached ONLY when `repositoryHasPromisorRemote` judged the repository at risk.
function recordingRealSpawn(): {
  readonly fn: SpawnFn;
  readonly subcommands: () => readonly string[];
} {
  const subcommands: string[] = [];
  const fn: SpawnFn = (command, args, options) => {
    subcommands.push(args[0] ?? "");
    return nodeSpawnFn(command, args, options);
  };
  return { fn, subcommands: () => subcommands };
}

// Real git for everything, except the FIRST `git version` invocation fails synchronously — the
// exact shape of a workspace-local spawn failure (e.g. ENOTDIR) reviewer 3941928444 reproduced.
// Every later call, including a later `version` probe, reaches the real binary.
function realSpawnFailingVersionProbeOnce(): SpawnFn {
  let versionCalls = 0;
  return (command, args, options) => {
    if (args[0] === "version") {
      versionCalls += 1;
      if (versionCalls === 1) throw new Error("ENOTDIR: not a directory");
    }
    return nodeSpawnFn(command, args, options);
  };
}

describe("lazy-fetch guard: promisor detection matches git's effective configuration, and neither risk nor a failed probe goes stale", () => {
  it("treats `partialclonefilter` alone as a promisor remote, with no `promisor` key set at all (reviewer 3941943601)", async () => {
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(["config", "remote.origin.partialclonefilter", "blob:none"]);
    const rec = recordingRealSpawn();
    await ensureGitLazyFetchGuardSupported({ ...deps(), spawn: rec.fn });
    // A version probe runs ONLY when the repository is judged at risk — proof that
    // `partialclonefilter` alone was enough, matching git's own promisor-remote.c.
    expect(rec.subcommands().filter((s) => s === "version")).toHaveLength(1);
  });

  it("treats a bare `remote.<name>.promisor` key (no `=`) as true, per git's config boolean grammar (reviewer 3941943601)", async () => {
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(["config", "remote.origin.promisor", "true"]);
    // Rewrite the freshly written explicit `= true` line into git's own legal bare-key shape (an
    // implicit true with no value at all) — a real, on-disk config file, not a synthetic string
    // handed straight to a parser under test.
    const configPath = join(root, ".git", "config");
    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace("promisor = true\n", "promisor\n"),
      "utf8",
    );
    expect(git(["config", "--get-regexp", String.raw`^remote\..*\.promisor$`])).toBe(
      "remote.origin.promisor\n",
    );
    const rec = recordingRealSpawn();
    await ensureGitLazyFetchGuardSupported({ ...deps(), spawn: rec.fn });
    expect(rec.subcommands().filter((s) => s === "version")).toHaveLength(1);
  });

  it("honours an `include.path` setting promisor risk, unlike the old `--local`-scoped read (reviewer 3941943601)", async () => {
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    const includeDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-git-include-")));
    scratchDirs.push(includeDir);
    const includePath = join(includeDir, "promisor.gitconfig");
    writeFileSync(includePath, '[remote "origin"]\n\tpromisor = true\n', "utf8");
    git(["config", "--add", "include.path", includePath]);
    // RED proof, on this SAME repository: the guard's OLD `--local`-scoped read cannot see an
    // `include.path` at all — it is genuinely blind here, not merely differently parsed.
    expect(() =>
      execFileSync(
        "git",
        ["config", "--local", "--get-regexp", String.raw`^remote\..*\.promisor$`],
        {
          cwd: root,
          encoding: "utf8",
        },
      ),
    ).toThrow();
    const rec = recordingRealSpawn();
    await ensureGitLazyFetchGuardSupported({ ...deps(), spawn: rec.fn });
    expect(rec.subcommands().filter((s) => s === "version")).toHaveLength(1);
  });

  it("re-evaluates promisor risk on every call — an earlier safe verdict never authorizes a later, riskier one (reviewer 3941943603)", async () => {
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    const rec = recordingRealSpawn();
    const readerDeps = { ...deps(), spawn: rec.fn };
    await ensureGitLazyFetchGuardSupported(readerDeps);
    // No promisor remote yet: admitted with only the config probe, no version check needed.
    expect(rec.subcommands()).toEqual(["config"]);
    git(["config", "remote.origin.promisor", "true"]);
    await ensureGitLazyFetchGuardSupported(readerDeps);
    // The SAME reader deps, the SAME spawn function — risk was still re-checked, not replayed
    // from the first call's safe verdict.
    expect(rec.subcommands().slice(1)).toEqual(["config", "version"]);
  });

  it("evicts a failed git-version probe instead of caching it forever (reviewer 3941928444)", async () => {
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    git(["config", "remote.origin.promisor", "true"]);
    const readerDeps = { ...deps(), spawn: realSpawnFailingVersionProbeOnce() };
    await expect(ensureGitLazyFetchGuardSupported(readerDeps)).rejects.toBeInstanceOf(
      GitLazyFetchGuardUnsupportedError,
    );
    // A second, healthy call on the SAME spawn function must re-probe and succeed: the first
    // probe's spawn failure is indeterminate, not a durable "guard unsupported" fact.
    await expect(ensureGitLazyFetchGuardSupported(readerDeps)).resolves.toBeUndefined();
  });
});

// Real git for everything, except `git version` answers as the given release: the installed git
// decides whether GIT_NO_LAZY_FETCH is enforced, and CI's own git (2.43) does not enforce it.
function realSpawnReportingGitVersion(banner: string): SpawnFn {
  return (command, args, options) =>
    args[0] === "version"
      ? nodeSpawnFn(
          process.execPath,
          ["-e", `process.stdout.write(${JSON.stringify(banner)})`],
          options,
        )
      : nodeSpawnFn(command, args, options);
}

describe("lazy-fetch guard: a session never carries a negative verdict past a git that does not enforce the guard", () => {
  it("re-checks the effective configuration at the next effect when git ignores GIT_NO_LAZY_FETCH", async () => {
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    const readerDeps = {
      ...deps(),
      spawn: realSpawnReportingGitVersion("git version 2.43.0\n"),
      readSession: createGitReadSession(),
    };
    await expect(ensureGitLazyFetchGuardSupported(readerDeps)).resolves.toBeUndefined();
    // The promisor remote appears between two effects of the SAME operation.
    git(["config", "remote.origin.promisor", "true"]);
    await expect(ensureGitLazyFetchGuardSupported(readerDeps)).rejects.toBeInstanceOf(
      GitLazyFetchGuardUnsupportedError,
    );
  });

  it("keeps one verdict per operation when git itself enforces the guard", async () => {
    git(["remote", "add", "origin", "https://example.invalid/repo.git"]);
    const readerDeps = {
      ...deps(),
      spawn: realSpawnReportingGitVersion("git version 2.45.0\n"),
      readSession: createGitReadSession(),
    };
    await ensureGitLazyFetchGuardSupported(readerDeps);
    git(["config", "remote.origin.promisor", "true"]);
    // Git enforces GIT_NO_LAZY_FETCH itself, so the first verdict still stands for the operation.
    await expect(ensureGitLazyFetchGuardSupported(readerDeps)).resolves.toBeUndefined();
  });
});

describe("gitConfigIndicatesPromisorRemote", () => {
  it("matches an explicit `promisor` value and its boolean-true synonyms", () => {
    for (const value of ["true", "yes", "on", "1", "TRUE", "On"]) {
      expect(gitConfigIndicatesPromisorRemote(`remote.origin.promisor ${value}\n`)).toBe(true);
    }
  });

  it("rejects an explicit false spelling, an empty value, and an unrelated remote key", () => {
    for (const value of ["false", "no", "off", "0"]) {
      expect(gitConfigIndicatesPromisorRemote(`remote.origin.promisor ${value}\n`)).toBe(false);
    }
    // git prints an explicit empty-string value as the key, ONE trailing space, then nothing —
    // the exact shape `git config remote.origin.promisor ""` produces.
    expect(gitConfigIndicatesPromisorRemote("remote.origin.promisor \n")).toBe(false);
    expect(
      gitConfigIndicatesPromisorRemote("remote.origin.url https://example.invalid/x.git\n"),
    ).toBe(false);
  });

  it("treats a bare key with no value at all as true", () => {
    expect(gitConfigIndicatesPromisorRemote("remote.origin.promisor\n")).toBe(true);
  });

  it("treats a configured partialclonefilter as promisor risk regardless of its own value", () => {
    expect(gitConfigIndicatesPromisorRemote("remote.origin.partialclonefilter blob:none\n")).toBe(
      true,
    );
  });

  it("returns false for empty output", () => {
    expect(gitConfigIndicatesPromisorRemote("")).toBe(false);
  });
});

describe("readGitWorktreeSnapshot", () => {
  it("reports the current branch, staged/unstaged/untracked counts, and local branches", async () => {
    writeFileSync(join(root, "a.txt"), "v1\n", "utf8");
    git(["add", "a.txt"]);
    git(["commit", "-m", "base"]);
    git(["branch", "feature/x"]);
    // staged change
    writeFileSync(join(root, "a.txt"), "v2\n", "utf8");
    git(["add", "a.txt"]);
    // unstaged change to a tracked file
    writeFileSync(join(root, "a.txt"), "v3\n", "utf8");
    // untracked file
    writeFileSync(join(root, "u.txt"), "new\n", "utf8");

    const snap = await readGitWorktreeSnapshot(deps());
    expect(snap.headDetached).toBe(false);
    expect(snap.currentBranchName).toBe("main");
    expect(snap.stagedFileCount).toBe(1);
    expect(snap.unstagedFileCount).toBe(1);
    expect(snap.untrackedFileCount).toBe(1);
    expect([...snap.existingLocalBranchNames].sort()).toEqual(["feature/x", "main"]);
    expect(snap.hasUpstream).toBe(false);
    expect(snap.remoteAliases).toEqual([]);
    expect(snap.headSha).toBe(git(["rev-parse", "HEAD"]).trim());
    expect(snap.stagedTreeDigest).toMatch(/^[a-f0-9]{64}$/u);
    const stagedDigest = snap.stagedTreeDigest;
    git(["add", "a.txt"]);
    expect((await readGitWorktreeSnapshot(deps())).stagedTreeDigest).not.toBe(stagedDigest);
  });

  // An unresolved conflict keeps several versions of one path in the index: there is no single tree
  // to bind, and the reader says so by name instead of failing on the index listing.
  it("names an index with unresolved conflicts instead of binding it", async () => {
    writeFileSync(join(root, "a.txt"), "base\n", "utf8");
    git(["add", "a.txt"]);
    git(["commit", "-m", "base"]);
    git(["checkout", "-b", "side"]);
    writeFileSync(join(root, "a.txt"), "side\n", "utf8");
    git(["commit", "-am", "side"]);
    git(["checkout", "main"]);
    writeFileSync(join(root, "a.txt"), "main\n", "utf8");
    git(["commit", "-am", "main"]);
    expect(() => git(["merge", "side"])).toThrow();
    await expect(readGitWorktreeSnapshot(deps())).rejects.toThrow(GIT_INDEX_UNMERGED);
    git(["add", "a.txt"]);
    expect((await readGitWorktreeSnapshot(deps())).stagedTreeDigest).toMatch(/^[a-f0-9]{64}$/u);
  });

  // #4068 (W7): without core.longpaths Git for Windows left a file below MAX_PATH out of the status
  // read and still exited 0, so the snapshot counted no untracked file in a dirty worktree.
  it.runIf(process.platform === "win32")(
    "counts an untracked file below a path of MAX_PATH or more on Windows",
    async () => {
      writeFileSync(join(root, "a.txt"), "v1\n", "utf8");
      git(["add", "a.txt"]);
      git(["commit", "-m", "base"]);
      const segments = Array.from(
        { length: 14 },
        (_, index) => `nested_directory_${String(index)}`,
      );
      const deep = join(root, ...segments);
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "file.txt"), "deep\n", "utf8");
      expect(join(deep, "file.txt").length).toBeGreaterThanOrEqual(260);

      const snap = await readGitWorktreeSnapshot(deps());
      expect(snap.untrackedFileCount).toBe(1);
    },
  );

  it("keeps the snapshot readable when the tracked index exceeds the default command output cap", async () => {
    writeLargeIndexFixture();
    expect(git(["ls-files", "--stage", "-z"]).length).toBeGreaterThan(
      DEFAULT_SANDBOX_POLICY.maxOutputBytes,
    );

    const snap = await readGitWorktreeSnapshot(deps());

    expect(snap.currentBranchName).toBe("main");
    expect(snap.stagedTreeDigest).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("reports a detached HEAD", async () => {
    writeFileSync(join(root, "a.txt"), "v1\n", "utf8");
    git(["add", "a.txt"]);
    git(["commit", "-m", "base"]);
    git(["checkout", "--detach", "HEAD"]);

    const snap = await readGitWorktreeSnapshot(deps());
    expect(snap.headDetached).toBe(true);
    expect(snap.currentBranchName).toBeUndefined();
  });

  it("keeps why a read did not run, so a cancelled caller is told from a broken Git", async () => {
    const signal = AbortSignal.abort();
    const failure = await readGitWorktreeSnapshot({ ...deps(), signal }).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GitWorktreeReadError);
    expect(failure).toMatchObject({
      reason: "spawn-failed",
      cause: { name: "CommandCancelledError" },
    });
  });

  it("throws a content-free GitWorktreeReadError outside a git repository", async () => {
    const bare = realpathSync(mkdtempSync(join(tmpdir(), "keiko-not-git-")));
    try {
      await expect(
        readGitWorktreeSnapshot({ ...deps(), workspace: workspaceInfo(bare) }),
      ).rejects.toBeInstanceOf(GitWorktreeReadError);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("readStagedPaths", () => {
  it("lists exactly the staged relative paths", async () => {
    writeFileSync(join(root, "a.txt"), "v1\n", "utf8");
    git(["add", "a.txt"]);
    git(["commit", "-m", "base"]);
    writeFileSync(join(root, "b.txt"), "x\n", "utf8");
    writeFileSync(join(root, "c.txt"), "y\n", "utf8");
    git(["add", "b.txt", "c.txt"]);

    const staged = await readStagedPaths(deps());
    expect([...staged].sort()).toEqual(["b.txt", "c.txt"]);
  });

  it("returns an empty list when nothing is staged", async () => {
    writeFileSync(join(root, "a.txt"), "v1\n", "utf8");
    git(["add", "a.txt"]);
    git(["commit", "-m", "base"]);
    expect(await readStagedPaths(deps())).toEqual([]);
  });
});

describe("readGitRemoteUrl", () => {
  it("resolves exactly the configured URL for a safe remote alias", async () => {
    git(["remote", "add", "origin", "git@github.com:example/repository.git"]);
    expect(await readGitRemoteUrl(deps(), "origin")).toBe("git@github.com:example/repository.git");
  });

  it("rejects flag-shaped remote aliases before spawning git", async () => {
    await expect(readGitRemoteUrl(deps(), "--upload-pack=evil")).rejects.toBeInstanceOf(
      GitWorktreeReadError,
    );
  });

  // The case above cannot see this defect: `example/repository` collides with no environment value,
  // so it stayed green while every real owner that DID collide came back corrupted.
  //
  // `runCommand` scrubs the value of every env var that is not on the policy's `envAllowlist`. The
  // account names are exactly the ones that appear in a personal GitHub owner, so under the default
  // policy a user `alice` owning `alice-dev/App` read their own remote back as
  // `https://github.com/[REDACTED]-dev/App` and every consumer derived a repository that does not
  // exist. Reading this remote is a governed-identity operation, so it runs under the lane that
  // allowlists those names; that lane still grants no credential, so a token can never survive here.
  it("preserves an owner that collides with the account identity", async () => {
    git(["remote", "add", "origin", "https://github.com/alicedev-team/App.git"]);

    const url = await readGitRemoteUrl(
      {
        workspace: info,
        // At least MIN_SCRUBBABLE_VALUE_LENGTH characters on purpose: a shorter account name is
        // never scrubbed, so a fixture using one would pass under BOTH policies and pin nothing.
        processEnv: { PATH: process.env.PATH ?? "", USER: "alicedev", LOGNAME: "alicedev" },
        now: () => Date.now(),
      },
      "origin",
    );

    expect(url).toBe("https://github.com/alicedev-team/App.git");
    expect(url).not.toContain("[REDACTED]");
  });

  // The identity lane widens which NAMES are allowlisted, never what a credential may do: a token
  // value is still scrubbed out of this reader's output.
  // The defect that turned CI red on 56ffa39c, and that the first repair only hid from the tests:
  // a CI runner exports GITHUB_REPOSITORY=<owner/repo>, the default scrub treats that value as a
  // secret, and the checkout's OWN remote came back as `https://github.com/[REDACTED].git`. This
  // read's stdout IS the URL; a context value the parent happens to carry must not corrupt it.
  it("preserves the configured remote when a context variable carries the same owner/repo", async () => {
    git(["remote", "add", "origin", "https://github.com/alicedev-team/App.git"]);

    const url = await readGitRemoteUrl(
      {
        workspace: info,
        processEnv: {
          PATH: process.env.PATH ?? "",
          GITHUB_REPOSITORY: "alicedev-team/App",
          GITHUB_REPOSITORY_OWNER: "alicedev-team",
        },
        now: () => Date.now(),
      },
      "origin",
    );

    expect(url).toBe("https://github.com/alicedev-team/App.git");
  });

  // Narrowing the scrub to credentials must not narrow it below "anything whose name says it is a
  // credential": a token under a name the governed lanes never forward is still a token.
  it("still scrubs a credential-named value the governed lanes never forward", async () => {
    git(["remote", "add", "origin", "https://github.com/alicedev-team/deploy-tok3n-value.git"]);

    const url = await readGitRemoteUrl(
      {
        workspace: info,
        processEnv: { PATH: process.env.PATH ?? "", MY_DEPLOY_TOKEN: "deploy-tok3n-value" },
        now: () => Date.now(),
      },
      "origin",
    );

    expect(url).not.toContain("deploy-tok3n-value");
    expect(url).toContain("[REDACTED]");
  });

  it("still scrubs a credential value that appears in the output", async () => {
    git(["remote", "add", "origin", "https://github.com/alicedev-team/s3cr3t-token-value.git"]);

    const url = await readGitRemoteUrl(
      {
        workspace: info,
        processEnv: {
          PATH: process.env.PATH ?? "",
          USER: "alicedev",
          GH_TOKEN: "s3cr3t-token-value",
        },
        now: () => Date.now(),
      },
      "origin",
    );

    expect(url).not.toContain("s3cr3t-token-value");
    expect(url).toContain("[REDACTED]");
  });

  // The consumers use this URL as an AUTHORIZATION operand — which repository a checkout may read —
  // so it must be the remote the CHECKOUT configures, never a global rewrite of it. Under the
  // identity lane the child inherited the user's HOME, and `git remote get-url` applies every
  // `url.<base>.insteadOf` rule from `~/.gitconfig`: an enterprise mirror rule turned the resolved
  // URL into a non-GitHub one (every consumer denied), and an owner-rewriting rule changed the
  // owner the consumers authorized against.
  it("resolves the CONFIGURED remote, not a ~/.gitconfig insteadOf rewrite of it", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    const fakeHome = makeRewritingConfigDir("home", "https://ghe.corp.example/mirror/");

    const url = await readGitRemoteUrl(
      {
        workspace: info,
        processEnv: { PATH: process.env.PATH ?? "", HOME: fakeHome, USER: "alicedev" },
        now: () => Date.now(),
      },
      "origin",
    );

    expect(url).toBe(CONFIGURED_REMOTE_URL);
  });

  // Same defect through git's OTHER global-scope location. `XDG_CONFIG_HOME` is on the identity
  // allowlist (the identity lane needs it for signing configuration), so isolating HOME alone
  // still let `$XDG_CONFIG_HOME/git/config` rewrite the URL; the global scope has to be switched
  // off as a whole.
  it("resolves the CONFIGURED remote, not an $XDG_CONFIG_HOME/git/config rewrite of it", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    const fakeXdg = makeRewritingConfigDir("xdg", "https://xdg.corp.example/mirror/");

    const url = await readGitRemoteUrl(
      {
        workspace: info,
        processEnv: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: fakeXdg, USER: "alicedev" },
        now: () => Date.now(),
      },
      "origin",
    );

    expect(url).toBe(CONFIGURED_REMOTE_URL);
  });

  // The "still scrubs a credential value" case above proves only OUTPUT scrubbing, which holds
  // under every lane. This pins the INPUT side: the read grants no credential, so none of the names
  // the remote-delivery lane forwards may reach the git child — while the account identity that
  // this read exists to keep unscrubbed still does.
  it("forwards no credential to the git child while keeping the account identity", async () => {
    const credentialNames = GOVERNED_GIT_REMOTE_CREDENTIAL_ENV_ALLOWLIST;
    expect(credentialNames.length).toBeGreaterThan(0);
    const env = await captureRemoteUrlReadEnv({
      PATH: process.env.PATH ?? "",
      USER: "alicedev",
      // Scrubbable-length values on purpose: a value below the scrub floor is never forwarded by
      // the credential lane either, so a short fixture would pass under BOTH lanes and pin nothing.
      ...Object.fromEntries(credentialNames.map((name) => [name, `${name}-must-not-reach-git`])),
    });

    for (const name of credentialNames) {
      expect(name in env, name).toBe(false);
    }
    expect(env.USER).toBe("alicedev");
  });

  // The two config scopes this read must NOT see, pinned on the child env itself: the system scope
  // cannot be exercised hermetically (no test may own the host's system gitconfig), and the global
  // scope must stay off even when the parent carries a real HOME.
  it("pins the child to the checkout's own git config scopes under an isolated home", async () => {
    const env = await captureRemoteUrlReadEnv({
      PATH: process.env.PATH ?? "",
      HOME: "/Users/parent",
      XDG_CONFIG_HOME: "/Users/parent/.config",
      USER: "alicedev",
    });

    expect(env.HOME).not.toBe("/Users/parent");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    // keiko-git's `gitEnv` is the product's config-isolated local-read profile; the platform null
    // device it pins for the global scope is the one this read must pin too.
    expect(env.GIT_CONFIG_GLOBAL).toBe(gitEnv({}).GIT_CONFIG_GLOBAL);
  });
});

describe("readStagedConflictMarkerFileCount", () => {
  // The gate FAILED OPEN here (PR #3355 review, P1). `git diff --cached --check` output is capped
  // like any other command; when the cap trips, runCommand kills git and replaces stdout with the
  // literal "[TRUNCATED OUTPUT REDACTED]". That placeholder is non-empty (so the emptiness guard let
  // it through) and matches no `path:line: leftover conflict marker` line (so the count came back
  // 0) — indistinguishable from a clean changeset. commitRoutes then permitted the commit and baked
  // the marker lines into history, which is the exact outcome this reader exists to prevent.
  //
  // Driven by a REAL truncation — a 1-byte output cap against a genuinely conflicted staged file —
  // rather than by a hand-built result object, so it stays true if the placeholder text ever changes.
  it("refuses to report a count when the diagnostic output was truncated", async () => {
    writeFileSync(join(root, "shared.txt"), "base\n", "utf8");
    git(["add", "shared.txt"]);
    git(["commit", "-m", "base"]);
    // A staged file carrying literal conflict markers: `--check` reports it and exits non-zero.
    writeFileSync(join(root, "shared.txt"), "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n", "utf8");
    git(["add", "shared.txt"]);

    const capped = {
      ...deps(),
      policy: { ...DEFAULT_SANDBOX_POLICY, maxOutputBytes: 1 },
    };
    await expect(readStagedConflictMarkerFileCount(capped)).rejects.toBeInstanceOf(
      GitWorktreeReadError,
    );
  });

  it("returns 0 for an ordinary staged change with no conflict markers", async () => {
    writeFileSync(join(root, "a.txt"), "v1\n", "utf8");
    git(["add", "a.txt"]);
    git(["commit", "-m", "base"]);
    writeFileSync(join(root, "a.txt"), "v2\n", "utf8");
    git(["add", "a.txt"]);
    expect(await readStagedConflictMarkerFileCount(deps())).toBe(0);
  });

  // Reproduces the exact defect (issue #4 of the audit): a real, unresolved merge conflict whose
  // markers are staged (`git add`-ed) WITHOUT being resolved. `git add` clears git's own "unmerged
  // path" state for that file — it is no longer reported as a conflict by `git status` — so nothing
  // upstream of this reader would ever notice; a commit of the current staged tree would silently
  // bake the literal `<<<<<<<`/`=======`/`>>>>>>>` marker lines into history.
  it("counts a REAL staged, unresolved merge conflict whose markers were git-add-ed without being resolved", async () => {
    writeFileSync(join(root, "shared.txt"), "base\n", "utf8");
    git(["add", "shared.txt"]);
    git(["commit", "-m", "base"]);
    git(["checkout", "-b", "branch-a"]);
    writeFileSync(join(root, "shared.txt"), "change-a\n", "utf8");
    git(["commit", "-am", "change on a"]);
    git(["checkout", "-b", "branch-b", "main"]);
    writeFileSync(join(root, "shared.txt"), "change-b\n", "utf8");
    git(["commit", "-am", "change on b"]);
    try {
      git(["merge", "branch-a"]);
    } catch {
      // Expected: the merge conflicts. The working tree now holds git's own conflict markers.
    }
    const conflicted = readFileSync(join(root, "shared.txt"), "utf8");
    expect(conflicted).toContain("<<<<<<<");
    // Stage the STILL-CONFLICTED content verbatim — the exact "staged conflicted file" scenario the
    // fix targets, never actually resolving the conflict.
    git(["add", "shared.txt"]);
    expect(await readStagedConflictMarkerFileCount(deps())).toBe(1);
  });

  it("does not flag a staged whitespace-only issue as a conflict marker (distinct --check diagnostic)", async () => {
    writeFileSync(join(root, "a.txt"), "line one\n", "utf8");
    git(["add", "a.txt"]);
    git(["commit", "-m", "base"]);
    // Trailing whitespace: `git diff --check` reports THIS too, but under a different diagnostic
    // ("trailing whitespace"), never "leftover conflict marker" — must not be conflated with one.
    writeFileSync(join(root, "a.txt"), "line one \n", "utf8");
    git(["add", "a.txt"]);
    expect(await readStagedConflictMarkerFileCount(deps())).toBe(0);
  });

  it("throws a content-free GitWorktreeReadError outside a git repository", async () => {
    const bare = realpathSync(mkdtempSync(join(tmpdir(), "keiko-not-git-conflict-")));
    try {
      await expect(
        readStagedConflictMarkerFileCount({ ...deps(), workspace: workspaceInfo(bare) }),
      ).rejects.toBeInstanceOf(GitWorktreeReadError);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("staged change summary (G-4)", () => {
  it("lists a pure rename as one entry with no content and exact counts for an edit", async () => {
    writeFileSync(join(root, "a.js"), "one\ntwo\nthree\n", "utf8");
    writeFileSync(join(root, "b.js"), "keep\n", "utf8");
    git(["add", "-A"]);
    git(["commit", "-m", "base"]);
    renameSync(join(root, "a.js"), join(root, "renamed name.js"));
    writeFileSync(join(root, "b.js"), "keep\nmore\n", "utf8");
    git(["add", "-A"]);
    expect(await readGitStagedChangeSummary(deps())).toEqual([
      { path: "b.js", addedLines: 1, deletedLines: 0, binary: false },
      { path: "renamed name.js", oldPath: "a.js", addedLines: 0, deletedLines: 0, binary: false },
    ]);
    const patch = await readGitStagedDiff(deps());
    expect(patch).toContain("rename from a.js");
    expect(patch).not.toContain("deleted file mode");
  });
  it("reads a blob within its bound and says so, never throwing, when it is larger", async () => {
    writeFileSync(join(root, "big.txt"), "x".repeat(70_000), "utf8");
    git(["add", "-A"]);
    git(["commit", "-m", "big"]);
    const sha = git(["rev-parse", "HEAD:big.txt"]).trim();
    expect((await readGitBlobTextWithin(deps(), sha, 100_000))?.length).toBe(70_000);
    expect(await readGitBlobTextWithin(deps(), sha, 1_000)).toBeUndefined();
  });
});

describe("effective push destination inspection", () => {
  it("retains every push URL so the issue-bound owner can reject multiplicity", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    git(["config", "--add", "remote.origin.pushurl", "https://github.com/owner/first.git"]);
    git(["config", "--add", "remote.origin.pushurl", "https://github.com/owner/second.git"]);
    expect(await readGitPushRemoteUrls(deps(), "origin")).toEqual([
      "https://github.com/owner/first.git",
      "https://github.com/owner/second.git",
    ]);
  });
  it("observes user push rewrites while the existing fetch-identity reader stays isolated", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    const home = makeRewritingConfigDir("home", "https://elsewhere.example/");
    const input = { ...deps(), processEnv: { PATH: process.env.PATH, HOME: home } };
    expect(await readGitPushRemoteUrls(input, "origin")).toEqual([
      "https://elsewhere.example/alicedev-team/App.git",
    ]);
    expect(await readGitRemoteUrl(input, "origin")).toBe(CONFIGURED_REMOTE_URL);
  });
  it("fails closed on truncated destination metadata", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    await expect(
      readGitPushRemoteUrls(
        { ...deps(), policy: { ...DEFAULT_SANDBOX_POLICY, maxOutputBytes: 8 } },
        "origin",
      ),
    ).rejects.toThrow("truncated");
  });
});

describe("effective fetch destination inspection", () => {
  it("reads the one address a fetch reaches, never a push URL", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    git(["config", "--add", "remote.origin.pushurl", "https://github.com/owner/push-only.git"]);
    expect(await readGitFetchRemoteUrl(deps(), "origin")).toBe(CONFIGURED_REMOTE_URL);
  });
  it("names the first of several URLs, the only one Git fetches from", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    git(["config", "--add", "remote.origin.url", "https://github.com/owner/second.git"]);
    expect(await readGitFetchRemoteUrl(deps(), "origin")).toBe(CONFIGURED_REMOTE_URL);
  });
  it("observes the user's URL rewrite the network fetch applies", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    const home = makeRewritingConfigDir("home", "https://elsewhere.example/");
    const input = { ...deps(), processEnv: { PATH: process.env.PATH, HOME: home } };
    expect(await readGitFetchRemoteUrl(input, "origin")).toBe(
      "https://elsewhere.example/alicedev-team/App.git",
    );
  });
  it("reads the address in the config scope the network fetch itself uses", async () => {
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    const home = makeRewritingConfigDir("home", "https://elsewhere.example/");
    const processEnv = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "xdg") };
    const reads: (NodeJS.ProcessEnv | undefined)[] = [];
    const spawn: SpawnFn = (command, args, options) => {
      if (args.includes("get-url")) reads.push(options.env);
      return nodeSpawnFn(command, args, options);
    };
    expect(await readGitFetchRemoteUrl({ ...deps(), processEnv, spawn }, "origin")).toBe(
      "https://elsewhere.example/alicedev-team/App.git",
    );
    // A system-scope rewrite the fetch ignores would otherwise put an address on the card that the
    // fetch never reaches.
    const fetch = networkGitEnv(processEnv);
    expect(reads).toHaveLength(1);
    for (const key of ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL"])
      expect(reads[0]?.[key], key).toBe(fetch[key]);
  });
  it("fails closed on a missing remote, an unsafe alias and truncated metadata", async () => {
    await expect(readGitFetchRemoteUrl(deps(), "origin")).rejects.toThrow();
    await expect(readGitFetchRemoteUrl(deps(), "--upload-pack=x")).rejects.toThrow(
      "remote alias is unsafe",
    );
    git(["remote", "add", "origin", CONFIGURED_REMOTE_URL]);
    await expect(
      readGitFetchRemoteUrl(
        { ...deps(), policy: { ...DEFAULT_SANDBOX_POLICY, maxOutputBytes: 8 } },
        "origin",
      ),
    ).rejects.toThrow("truncated");
  });
});

// A managed task worktree lives below `.keiko`; the lazy-fetch guard's probes used to swallow the
// spawn boundary's refusal of that root as "cannot rule out a promisor remote", then swallow the
// version probe's identical refusal as "unsupported", and the caller saw a
// GitLazyFetchGuardUnsupportedError naming a guard that was never involved (2026-09-10, every run
// start on a default installation). The boundary refusal is the finding and surfaces as itself; the
// read succeeds once the WorkspaceInfo carries the owned-root port the prover bound to it.
describe("a workspace root below an always-denied segment", () => {
  function deniedRepository(): { readonly base: string; readonly root: string } {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-git-read-denied-")));
    const root = join(base, ".keiko", "ui", "task-workspaces", "repo_1", "ws_1");
    mkdirSync(root, { recursive: true });
    const run = (args: readonly string[]): void => {
      execFileSync("git", [...args], { cwd: root, stdio: "pipe", env: gitEnv(process.env) });
    };
    run(["init", "-q", "-b", "main"]);
    run(["config", "user.email", "test@keiko.example"]);
    run(["config", "user.name", "Keiko Test"]);
    run(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(root, "a.txt"), "v1\n", "utf8");
    run(["add", "a.txt"]);
    run(["commit", "-qm", "base"]);
    return { base, root };
  }

  it("surfaces the boundary refusal itself instead of relabelling it as a lazy-fetch guard verdict", async () => {
    const fixture = deniedRepository();
    try {
      await expect(
        readGitWorktreeSnapshot({ ...deps(), workspace: workspaceInfo(fixture.root) }),
      ).rejects.toBeInstanceOf(PathDeniedError);
    } finally {
      rmSync(fixture.base, { recursive: true, force: true });
    }
  });

  it("reads the worktree once its WorkspaceInfo carries the owned-root authority", async () => {
    const fixture = deniedRepository();
    try {
      const workspace = workspaceInfoWithOwnedRootAuthority(
        workspaceInfo(fixture.root),
        workspaceFsWithOwnedRootAuthority(nodeWorkspaceFs, fixture.root),
      );
      const snapshot = await readGitWorktreeSnapshot({ ...deps(), workspace });
      expect(snapshot.currentBranchName).toBe("main");
      expect(snapshot.headSha).toMatch(/^[a-f0-9]{40}$/u);
    } finally {
      rmSync(fixture.base, { recursive: true, force: true });
    }
  });

  // Review of PR #3452: the reader's `fs` reached only the raw reader's filesystem helpers; the
  // spawn-based reads rebuilt their RunCommandDeps without it, so an explicit port was silently
  // dropped there. The plain WorkspaceInfo carries no binding here on purpose: only the explicit
  // port can admit the root.
  it("honours an explicit port for the spawn-based reads, not only the bound WorkspaceInfo", async () => {
    const fixture = deniedRepository();
    try {
      const snapshot = await readGitWorktreeSnapshot({
        ...deps(),
        workspace: workspaceInfo(fixture.root),
        fs: workspaceFsWithOwnedRootAuthority(nodeWorkspaceFs, fixture.root),
      });
      expect(snapshot.currentBranchName).toBe("main");
      expect(snapshot.headSha).toMatch(/^[a-f0-9]{40}$/u);
    } finally {
      rmSync(fixture.base, { recursive: true, force: true });
    }
  });
});
