import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PathDeniedError, type WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  workspaceFsWithOwnedRootAuthority,
  workspaceInfoWithOwnedRootAuthority,
} from "@oscharko-dev/keiko-workspace/internal/owned-root-mint";
import {
  GitRawWorktreeReadError,
  readGitRawChanges,
  readGitRawWorktreeSnapshot,
  readGitStagedChangesAtHead,
} from "./git-raw-worktree-node.js";
import {
  GitWorktreeReadError,
  readGitBlobText,
  readGitCommitIdentity,
  readGitFullRef,
  readGitIndexEntries,
  readGitIndexStat,
  readGitIndexTreeDigest,
  readGitRemoteAliases,
  readGitRevision,
  readGitStagedDraft,
  readGitStagedDiff,
  readGitTreeDigest,
  readGitTreeEntries,
  readGitUntrackedPaths,
  readGitWorktreeSnapshot,
  readStagedPaths,
} from "./git-worktree-snapshot-node.js";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import { DEFAULT_SANDBOX_POLICY } from "./types.js";
import { indexStatMatches, readGitIndexWriteTimeNs } from "./git-index-stat.js";

// Owner audit finding b2-7: the racy-clean guard in `indexStatMatches` existed but was never
// supplied the `.git/index` write time at this reader's production call site (`workingStatus` in
// git-raw-worktree-node.ts), leaving it permanently unarmed. Spy on the real comparator (kept fully
// functional via `importOriginal`) to prove the wiring, rather than the comparator's own guard logic
// — that is already covered in isolation by git-index-stat.test.ts.
vi.mock("./git-index-stat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git-index-stat.js")>();
  return { ...actual, indexStatMatches: vi.fn(actual.indexStatMatches) };
});

let root: string;
let remote: string;
let workspace: WorkspaceInfo;
const git = (args: readonly string[], cwd = root): string =>
  execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-raw-worktree-")));
  remote = realpathSync(mkdtempSync(join(tmpdir(), "keiko-raw-worktree-remote-")));
  git(["init", "-q", "-b", "master"]);
  git(["config", "user.name", "Keiko Test"]);
  git(["config", "user.email", "keiko@example.test"]);
  writeFileSync(join(root, "code.txt"), "base\n");
  git(["add", "code.txt"]);
  git(["commit", "-qm", "base"]);
  git(["init", "--bare", "-q", "-b", "master", remote]);
  git(["remote", "add", "origin", remote]);
  git(["push", "-q", "-u", "origin", "master"]);
  // Advance the remote independently of the local worktree so the local branch is behind.
  const clone = realpathSync(mkdtempSync(join(tmpdir(), "keiko-raw-worktree-clone-")));
  git(["clone", "-q", remote, clone], tmpdir());
  writeFileSync(join(clone, "code.txt"), "advanced\n");
  git(["-C", clone, "add", "code.txt"]);
  git(["-C", clone, "config", "user.name", "Keiko Test"]);
  git(["-C", clone, "config", "user.email", "keiko@example.test"]);
  git(["-C", clone, "commit", "-qm", "advance"]);
  git(["-C", clone, "push", "-q", "origin", "master"]);
  git(["fetch", "-q", "origin"]);
  git(["branch", "--set-upstream-to=origin/master", "master"]);
  expect(git(["rev-parse", "@{upstream}"])).toBe(git(["rev-parse", "origin/master"]));
  rmSync(clone, { recursive: true, force: true });
  workspace = {
    root,
    selectedRoot: root,
    name: "test",
    version: undefined,
    testFramework: "vitest",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(remote, { recursive: true, force: true });
});

describe("readGitRawWorktreeSnapshot documented tracking limits", () => {
  it("preserves machine identities when accepted task context contains the same values", async () => {
    writeFileSync(join(root, "code.txt"), "updated\n");
    git(["add", "code.txt"]);
    writeFileSync(join(root, "untracked.txt"), "new\n");
    const clean = { workspace, processEnv: { PATH: process.env.PATH } };
    const headSha = await readGitRevision(clean, "HEAD");
    const contextual = {
      workspace,
      processEnv: {
        ...clean.processEnv,
        KEIKO_QUALIFICATION_RESUME_HEAD_SHA: headSha,
        GITHUB_REF: "refs/heads/master",
        GITHUB_HEAD_REF: "master",
        GITHUB_REF_TYPE: "branch",
        TASK_SOURCE_PATH: "code.txt",
        TASK_NEW_PATH: "untracked.txt",
        TASK_REMOTE_ALIAS: "origin",
      },
    };
    const readers = [
      readGitRawWorktreeSnapshot,
      readGitIndexEntries,
      readGitIndexStat,
      readGitIndexTreeDigest,
      readGitRemoteAliases,
      readGitUntrackedPaths,
      readGitWorktreeSnapshot,
      readStagedPaths,
      (deps: typeof clean): ReturnType<typeof readGitRevision> => readGitRevision(deps, "HEAD"),
      (deps: typeof clean): ReturnType<typeof readGitFullRef> => readGitFullRef(deps, "master"),
      (deps: typeof clean): ReturnType<typeof readGitTreeDigest> =>
        readGitTreeDigest(deps, headSha),
      (deps: typeof clean): ReturnType<typeof readGitTreeEntries> =>
        readGitTreeEntries(deps, headSha),
      (deps: typeof clean): ReturnType<typeof readGitCommitIdentity> =>
        readGitCommitIdentity(deps, "HEAD"),
    ];
    for (const read of readers) expect(await read(contextual)).toEqual(await read(clean));
  });

  it("reads every staged file when a lockfile exceeds the ordinary command output cap", async () => {
    writeFileSync(join(root, "a-lock.txt"), "dependency-data\n".repeat(22_000));
    writeFileSync(join(root, "z-feature.txt"), "last-selected-file-evidence\n");
    git(["add", "a-lock.txt", "z-feature.txt"]);
    const patch = await readGitStagedDiff({ workspace, processEnv: { PATH: process.env.PATH } });
    expect(patch).toContain("last-selected-file-evidence");
    expect(patch).toContain("a-lock.txt");
    await expect(
      readGitStagedDiff({
        workspace,
        processEnv: { PATH: process.env.PATH },
        policy: DEFAULT_SANDBOX_POLICY,
      }),
    ).rejects.toBeInstanceOf(GitWorktreeReadError);
  });

  it("captures exact staged paths and patch together even when display settings differ", async () => {
    const path = " élève.txt";
    git(["config", "diff.noprefix", "true"]);
    git(["config", "diff.suppressBlankEmpty", "true"]);
    writeFileSync(join(root, "code.txt"), "staged\n");
    writeFileSync(join(root, path), "new\n");
    git(["add", "--", "code.txt", path]);
    writeFileSync(join(root, "code.txt"), "worktree-only\n");
    const deps = { workspace, processEnv: { PATH: process.env.PATH } };
    expect(await readStagedPaths(deps)).toEqual([path, "code.txt"]);
    const snapshot = await readGitStagedDraft(deps);
    expect(snapshot.paths).toEqual([path, "code.txt"]);
    expect(snapshot.patch).toContain("diff --git a/code.txt b/code.txt");
    expect(snapshot.patch).toContain("-base\n+staged\n");
    expect(snapshot.patch).not.toContain("worktree-only");
  });

  it("keeps rename, removal, and binary evidence in a single staged snapshot", async () => {
    const deps = { workspace, processEnv: { PATH: process.env.PATH } };
    expect(await readGitStagedDraft(deps)).toEqual({ paths: [], patch: "" });
    writeFileSync(join(root, "legacy.txt"), "previous behavior\n");
    git(["add", "legacy.txt"]);
    git(["commit", "-qm", "legacy"]);
    git(["config", "diff.renames", "true"]);
    git(["mv", "--", "code.txt", "renamed.txt"]);
    git(["rm", "--", "legacy.txt"]);
    writeFileSync(join(root, "icon.gif"), Buffer.from([0, 255, 1, 0]));
    git(["add", "icon.gif"]);
    const snapshot = await readGitStagedDraft(deps);
    expect(snapshot.paths).toEqual(["icon.gif", "legacy.txt", "renamed.txt"]);
    expect(snapshot.patch).toContain("rename from code.txt\nrename to renamed.txt");
    expect(snapshot.patch).toContain("-previous behavior");
    expect(snapshot.patch).toContain("Binary files /dev/null and b/icon.gif differ");
  });

  it("refuses a snapshot whose path metadata was credential-redacted", async () => {
    writeFileSync(join(root, "code.txt"), "new data\n");
    git(["add", "code.txt"]);
    const deps = {
      workspace,
      processEnv: { PATH: process.env.PATH, MY_DEPLOY_TOKEN: "code.txt" },
    };
    await expect(readGitStagedDraft(deps)).rejects.toBeInstanceOf(GitWorktreeReadError);
  });

  it("refuses a staged rename from a sensitive path before returning model evidence", async () => {
    writeFileSync(join(root, ".env"), "PRIVATE_FIXTURE=example\n");
    git(["add", "--force", ".env"]);
    git(["commit", "-qm", "sensitive fixture"]);
    git(["config", "diff.renames", "true"]);
    git(["mv", "--", ".env", "public.txt"]);
    const deps = { workspace, processEnv: { PATH: process.env.PATH } };
    await expect(readGitStagedDraft(deps)).rejects.toBeInstanceOf(PathDeniedError);
  });

  it("refuses a nested project's staged draft before exposing sibling changes", async () => {
    const nested = join(root, "selected");
    mkdirSync(nested);
    writeFileSync(join(nested, "inside.txt"), "selected content\n");
    writeFileSync(join(root, "sibling.txt"), "outside selected root\n");
    git(["add", "--", "selected", "sibling.txt"]);
    await expect(
      readGitStagedDraft({
        workspace: { ...workspace, root: nested, selectedRoot: nested },
        processEnv: { PATH: process.env.PATH },
      }),
    ).rejects.toBeInstanceOf(GitWorktreeReadError);
  });

  it("refuses to treat the history of a bare repository as a staged deletion", async () => {
    await expect(
      readGitStagedDraft({
        workspace: { ...workspace, root: remote, selectedRoot: remote },
        processEnv: { PATH: process.env.PATH },
      }),
    ).rejects.toBeInstanceOf(GitWorktreeReadError);
  });

  it("uses the same staged gitlink paths for preview and drafting even with local ignore settings", async () => {
    const head = git(["rev-parse", "HEAD"]);
    git(["update-index", "--add", "--cacheinfo", `160000,${head},module-ref`]);
    git(["config", "diff.ignoreSubmodules", "all"]);
    const deps = { workspace, processEnv: { PATH: process.env.PATH } };
    expect(await readStagedPaths(deps)).toEqual(["module-ref"]);
    expect(await readGitStagedDraft(deps)).toMatchObject({ paths: ["module-ref"] });
  });

  it("refuses credential-redacted metadata without disabling content redaction", async () => {
    const clean = { workspace, processEnv: { PATH: process.env.PATH } };
    const headSha = await readGitRevision(clean, "HEAD");
    const credential = { ...clean, processEnv: { ...clean.processEnv, MY_DEPLOY_TOKEN: headSha } };
    await expect(readGitRevision(credential, "HEAD")).rejects.toBeInstanceOf(GitWorktreeReadError);
    const pathCredential = {
      ...clean,
      processEnv: { ...clean.processEnv, MY_DEPLOY_TOKEN: "code.txt" },
    };
    await expect(readGitIndexTreeDigest(pathCredential)).rejects.toBeInstanceOf(
      GitWorktreeReadError,
    );
    writeFileSync(join(root, "code.txt"), "private-environment-value\n");
    git(["add", "code.txt"]);
    const content = {
      ...clean,
      processEnv: { ...clean.processEnv, TASK_CONTEXT: "private-environment-value" },
    };
    const blob = git(["rev-parse", ":code.txt"]);
    expect(await readGitBlobText(content, blob)).toContain("[REDACTED]");
    expect(await readGitStagedDiff(content)).toContain("[REDACTED]");
    expect(await readGitBlobText(content, blob)).not.toContain("private-environment-value");
    expect(await readGitStagedDiff(content)).not.toContain("private-environment-value");
  });

  // U-25: a healthy Full-access commit was refused ("no passing verification covers the staged
  // change") because the metadata read ran through the full redactor, whose source-language
  // projection infers code or YAML from the text and, when that refuses (a syntax refusal, or a
  // call-stack overflow on a ~300-file listing), masks the rest of the output. Closed machine
  // metadata must never meet that projection. A tracked file whose NAME reads as source
  // (`class A {`) is the deterministic trigger; the test pins that the machine lane returns the
  // listing intact and that the credential floor alone leaves it unchanged.
  it("keeps the commit proof readable when a tracked file name reads as source code", async () => {
    const sourceLikeName = "class A {";
    writeFileSync(join(root, sourceLikeName), "body\n");
    writeFileSync(join(root, "other.txt"), "other\n");
    git(["add", "--", sourceLikeName, "other.txt"]);
    const clean = { workspace, processEnv: { PATH: process.env.PATH } };
    const statOutput = await readGitIndexStat(clean);
    expect(statOutput).toContain(sourceLikeName);
    expect(redactCredentialShapes(statOutput, [], false)).toBe(statOutput);
    expect((await readGitIndexEntries(clean)).map((entry) => entry.path)).toContain(sourceLikeName);
    expect(await readGitIndexTreeDigest(clean)).toMatch(/^[0-9a-f]+$/u);
    const changes = (await readGitRawChanges(clean)).changes.map((file) => file.path);
    expect(changes).toEqual(expect.arrayContaining([sourceLikeName, "other.txt"]));
  });

  it("still refuses stat, entry and tree metadata whose PATH carries a credential value", async () => {
    git(["add", "."]);
    const clean = { workspace, processEnv: { PATH: process.env.PATH } };
    const headSha = await readGitRevision(clean, "HEAD");
    const credential = {
      ...clean,
      processEnv: { ...clean.processEnv, MY_DEPLOY_TOKEN: "code.txt" },
    };
    await expect(readGitIndexStat(credential)).rejects.toBeInstanceOf(GitWorktreeReadError);
    await expect(readGitIndexEntries(credential)).rejects.toBeInstanceOf(GitWorktreeReadError);
    await expect(readGitTreeEntries(credential, headSha)).rejects.toBeInstanceOf(
      GitWorktreeReadError,
    );
  });

  it("still masks a credential-shaped token in a path and in file CONTENT", async () => {
    const token = `sk-${"a1".repeat(12)}`;
    writeFileSync(join(root, `${token}.txt`), `${token}\n`);
    git(["add", "."]);
    const clean = { workspace, processEnv: { PATH: process.env.PATH } };
    await expect(readGitIndexStat(clean)).rejects.toBeInstanceOf(GitWorktreeReadError);
    const blob = git(["rev-parse", `:${token}.txt`]);
    expect(await readGitBlobText(clean, blob)).not.toContain(token);
    expect(await readGitStagedDiff(clean)).not.toContain(token);
  });

  it("retains tracking headers when CI context values overlap the Git protocol", async () => {
    const real = await readGitWorktreeSnapshot({
      workspace,
      processEnv: { PATH: process.env.PATH, GITHUB_REF_TYPE: "branch", GITHUB_HEAD_REF: "master" },
    });
    expect(real).toMatchObject({
      currentBranchName: "master",
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 1,
    });
  });

  it("refuses a credential-redacted snapshot instead of reporting no upstream", async () => {
    await expect(
      readGitWorktreeSnapshot({
        workspace,
        processEnv: { PATH: process.env.PATH, MY_DEPLOY_TOKEN: "branch" },
      }),
    ).rejects.toBeInstanceOf(GitWorktreeReadError);
  });

  it("never reflects the real upstream/ahead/behind state, unlike readGitWorktreeSnapshot", async () => {
    // The real reader sees the local branch is behind its configured upstream.
    const real = await readGitWorktreeSnapshot({ workspace });
    expect(real.hasUpstream).toBe(true);
    expect(real.behindCount).toBeGreaterThan(0);
    // The content-scoped raw reader (commit-facts / editor-diff path) fixes these fields at their
    // disengaged values regardless of the real tracking relation — this is why it must never back a
    // push effect's snapshotReader (see the header comment and doc comment in
    // git-raw-worktree-node.ts). This pin fails if the raw reader is ever changed to derive these
    // fields without also updating the callers that rely on the documented limitation.
    const raw = await readGitRawWorktreeSnapshot({ workspace });
    expect(raw.hasUpstream).toBe(false);
    expect(raw.aheadCount).toBe(0);
    expect(raw.behindCount).toBe(0);
  });
});

describe("racy-clean guard wiring (owner audit finding b2-7)", () => {
  it("supplies the real .git/index write time to indexStatMatches, not the unarmed 3-arg call", async () => {
    const mocked = vi.mocked(indexStatMatches);
    mocked.mockClear();
    await readGitRawWorktreeSnapshot({ workspace });
    const call = mocked.mock.calls.find(([, path]) => path === "code.txt");
    expect(call).toBeDefined();
    // Before the fix this 4th argument was always omitted (undefined), so the guard in
    // indexStatMatches never triggered on this production path no matter how racy the real
    // filesystem state was.
    expect(call?.[3]).toBeDefined();
    expect(call?.[3]).toBe(readGitIndexWriteTimeNs(root));
  });
});

// Run 5 (2026-09-10): the first `keiko_verification` inside a managed task worktree failed with
// PathDeniedError from this reader's stat comparator -- the git commands already resolved their cwd
// through the owned-root port the prover bound to the WorkspaceInfo (git-worktree-snapshot-node),
// but the reader's own filesystem helpers still asked the plain node port with a bare root string.
// Every filesystem helper now resolves through the same bound port; the plain projection of the
// same root keeps failing closed.
describe("a managed worktree below an always-denied segment", () => {
  const dirs: string[] = [];
  function deniedRepository(): string {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-raw-worktree-denied-")));
    dirs.push(base);
    const managed = join(base, ".keiko", "ui", "task-workspaces", "repo_1", "ws_1");
    mkdirSync(managed, { recursive: true });
    git(["init", "-q", "-b", "main"], managed);
    git(["config", "user.name", "Keiko Test"], managed);
    git(["config", "user.email", "keiko@example.test"], managed);
    writeFileSync(join(managed, "a.txt"), "v1\n");
    writeFileSync(join(managed, "b.txt"), "b\n");
    git(["add", "a.txt", "b.txt"], managed);
    git(["-c", "commit.gpgsign=false", "commit", "-qm", "base"], managed);
    // One modified tracked file (content read), one unchanged tracked file (stat comparison) and
    // one untracked file exercise every filesystem helper of the reader.
    writeFileSync(join(managed, "a.txt"), "v2\n");
    writeFileSync(join(managed, "untracked.txt"), "new\n");
    return managed;
  }
  function plainWorkspace(rootPath: string): WorkspaceInfo {
    return { ...workspace, root: rootPath, selectedRoot: rootPath };
  }

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("fails closed for the plain projection of the root", async () => {
    const managed = deniedRepository();
    await expect(
      readGitRawChanges({
        workspace: plainWorkspace(managed),
        processEnv: { PATH: process.env.PATH },
      }),
    ).rejects.toBeInstanceOf(PathDeniedError);
  });

  it("reads status and content once the WorkspaceInfo carries the owned-root authority", async () => {
    const managed = deniedRepository();
    const bound = workspaceInfoWithOwnedRootAuthority(
      plainWorkspace(managed),
      workspaceFsWithOwnedRootAuthority(nodeWorkspaceFs, managed),
    );
    const raw = await readGitRawChanges({
      workspace: bound,
      processEnv: { PATH: process.env.PATH },
    });
    expect(raw.branch).toBe("main");
    expect(raw.truncated).toBe(false);
    expect(raw.changes.map((change) => [change.path, change.worktreeStatus])).toEqual([
      ["a.txt", "M"],
      ["untracked.txt", "?"],
    ]);
    const snapshot = await readGitRawWorktreeSnapshot({
      workspace: bound,
      processEnv: { PATH: process.env.PATH },
    });
    expect(snapshot.unstagedFileCount).toBe(1);
    expect(snapshot.untrackedFileCount).toBe(1);
  });
});

// Run 6 (2026-09-10): the target repository tracked `.idea/.gitignore`; `.idea` is on the workspace
// deny list, and one such path marked the whole snapshot truncated, so every verification and
// commit-facts read failed with a bare `Error` -- for any repository that tracks IDE metadata.
// Deny-listed paths are outside Keiko's governed content surface: never read, never listed, counted.
describe("paths the workspace deny list protects", () => {
  it("excludes them from the listing, counts them, and keeps the snapshot complete", async () => {
    mkdirSync(join(root, ".idea"));
    writeFileSync(join(root, ".idea", ".gitignore"), "shelf/\n");
    git(["add", ".idea/.gitignore"]);
    git(["-c", "commit.gpgsign=false", "commit", "-qm", "ide metadata"]);
    // One tracked and one untracked deny-listed path; neither is git-ignored, so git reports both.
    writeFileSync(join(root, ".idea", "misc.xml"), "<project/>\n");
    writeFileSync(join(root, "code.txt"), "updated\n");
    const deps = { workspace, processEnv: { PATH: process.env.PATH } };

    const raw = await readGitRawChanges(deps);
    expect(raw.truncated).toBe(false);
    expect(raw.deniedPathCount).toBe(2);
    expect(raw.deniedStagedPathCount).toBe(0);
    expect(raw.changes.map((change) => change.path)).toEqual(["code.txt"]);
    expect(JSON.stringify(raw)).not.toContain(".idea");
    // Staged outside Keiko, the protected path rides in the index a commit would take: counted, so
    // a commit card can refuse instead of listing only the paths it may show.
    git(["add", "-f", ".idea/misc.xml"]);
    const staged = await readGitRawChanges(deps);
    expect(staged.deniedPathCount).toBe(2);
    expect(staged.deniedStagedPathCount).toBe(1);
    expect(JSON.stringify(staged)).not.toContain(".idea");

    const snapshot = await readGitRawWorktreeSnapshot(deps);
    expect(snapshot.deniedPathCount).toBe(2);
    expect(snapshot.unstagedFileCount).toBe(1);
    expect(snapshot.untrackedFileCount).toBe(0);
  });

  it("still fails closed, with its closed code, when the content budget leaves the snapshot incomplete", async () => {
    // Nine tracked files of exactly 1 MiB, each changed: their bytes are compared, so the eighth
    // exhausts the 8 MiB content budget and the ninth marks the inspection incomplete.
    for (let index = 0; index < 9; index += 1) {
      writeFileSync(join(root, `blob-${String(index)}.bin`), Buffer.alloc(1_048_576, index));
    }
    git(["add", "."]);
    git(["-c", "commit.gpgsign=false", "commit", "-qm", "blobs"]);
    for (let index = 0; index < 9; index += 1) {
      writeFileSync(join(root, `blob-${String(index)}.bin`), Buffer.alloc(1_048_576, index + 100));
    }
    const deps = { workspace, processEnv: { PATH: process.env.PATH } };
    const raw = await readGitRawChanges(deps);
    expect(raw.truncated).toBe(true);
    expect(raw.deniedPathCount).toBe(0);
    const failure = await readGitRawWorktreeSnapshot(deps).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(GitRawWorktreeReadError);
    expect(failure).toMatchObject({
      name: "GitRawWorktreeReadError",
      code: "git-raw-snapshot-incomplete",
      message: "git-raw-snapshot-incomplete",
    });
  });

  // 301 ordinary untracked files of 32 KiB are 9.6 MB in all, yet far below any path bound: an
  // untracked file is judged by its existence, so its size never spends the content budget.
  it("lists every untracked file without spending the content budget on their bytes", async () => {
    mkdirSync(join(root, "wide"));
    for (let index = 0; index < 301; index += 1) {
      writeFileSync(join(root, "wide", `file-${String(index)}.txt`), Buffer.alloc(32_768, 97));
    }
    const raw = await readGitRawChanges({ workspace, processEnv: { PATH: process.env.PATH } });
    expect(raw.truncated).toBe(false);
    expect(raw.changes.filter((change) => change.untracked)).toHaveLength(301);
  });
});

// The change list is bounded, never the repository: one change in a repository that tracks more
// files than that bound reads completely, and a commit reads HEAD against the index alone.
describe("repositories of any size", () => {
  const deps = (): Parameters<typeof readGitRawChanges>[0] => ({
    workspace,
    processEnv: { PATH: process.env.PATH },
  });
  function trackMany(count: number): void {
    mkdirSync(join(root, "many"));
    for (let index = 0; index < count; index += 1)
      writeFileSync(join(root, "many", `file-${String(index)}.txt`), `${String(index)}\n`);
    // No automatic gc: one detached after this commit would still write while the folder is removed.
    git(["-c", "gc.auto=0", "add", "many"]);
    git(["-c", "gc.auto=0", "-c", "commit.gpgsign=false", "commit", "-qm", "many"]);
  }

  it("reads one change in a repository that tracks more than 10,000 files", async () => {
    trackMany(10_001);
    writeFileSync(join(root, "code.txt"), "changed\n");
    const raw = await readGitRawChanges(deps());
    expect(raw.truncated).toBe(false);
    expect(raw.changes.map((change) => change.path)).toEqual(["code.txt"]);
    git(["add", "code.txt"]);
    const staged = await readGitStagedChangesAtHead(deps());
    expect(staged.staged).toEqual([{ path: "code.txt", indexStatus: "M" }]);
    // Both reads bind the same index, so a card from either is redeemed against the same digest.
    expect(staged.stagedTreeDigest).toBe((await readGitRawChanges(deps())).stagedTreeDigest);
  }, 60_000);

  it("still marks more than 10,000 changed paths as truncated", async () => {
    mkdirSync(join(root, "wide"));
    for (let index = 0; index < 10_001; index += 1)
      writeFileSync(join(root, "wide", `file-${String(index)}.txt`), "x\n");
    const raw = await readGitRawChanges(deps());
    expect(raw.truncated).toBe(true);
    expect(raw.changes).toHaveLength(10_000);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "reads a commit past an unchanged name the scan cannot represent and counts a staged one",
    async () => {
      writeFileSync(join(root, "a\\b.txt"), "odd\n");
      git(["add", "a\\b.txt"]);
      git(["-c", "commit.gpgsign=false", "commit", "-qm", "odd name"]);
      writeFileSync(join(root, "code.txt"), "changed\n");
      git(["add", "code.txt"]);
      const unchanged = await readGitStagedChangesAtHead(deps());
      expect(unchanged.staged.map(({ path }) => path)).toEqual(["code.txt"]);
      expect(unchanged.unrepresentableStagedPathCount).toBe(0);
      writeFileSync(join(root, "a\\b.txt"), "changed\n");
      mkdirSync(join(root, ".idea"));
      writeFileSync(join(root, ".idea", "misc.xml"), "<project/>\n");
      git(["add", "-f", "a\\b.txt", ".idea/misc.xml"]);
      const hidden = await readGitStagedChangesAtHead(deps());
      expect(hidden.staged.map(({ path }) => path)).toEqual(["code.txt"]);
      expect(hidden.unrepresentableStagedPathCount).toBe(1);
      expect(hidden.deniedStagedPathCount).toBe(1);
      expect(JSON.stringify(hidden)).not.toContain("misc");
    },
  );

  it("reads an unborn HEAD's index as additions", async () => {
    const fresh = realpathSync(mkdtempSync(join(tmpdir(), "keiko-raw-worktree-unborn-")));
    try {
      git(["init", "-q", "-b", "main"], fresh);
      writeFileSync(join(fresh, "first.txt"), "first\n");
      git(["add", "first.txt"], fresh);
      const read = await readGitStagedChangesAtHead({
        workspace: { ...workspace, root: fresh, selectedRoot: fresh },
        processEnv: { PATH: process.env.PATH },
      });
      expect(read.head).toMatchObject({ kind: "unborn", branch: "main" });
      expect(read.staged).toEqual([{ path: "first.txt", indexStatus: "A" }]);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});
