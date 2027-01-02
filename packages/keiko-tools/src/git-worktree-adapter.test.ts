// Coverage for the narrow managed-worktree adapter (Issue #445). Proves the AC5 property at the
// command-safety layer (the dedicated allowlist can NEVER reach a #470 write subcommand), validates
// the pure operand guards + argv builders + porcelain parser, and exercises the real spawn boundary
// against a disposable git repository (add / list / remove a managed worktree).

import { HOOKS_OFF_SETTINGS } from "@oscharko-dev/keiko-git";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { isCommandAllowed } from "./sandbox.js";
import { DEFAULT_SANDBOX_POLICY } from "./types.js";
import {
  buildAddWorktreeArgv,
  buildLocalBranchExistsArgv,
  buildRefResolvesArgv,
  buildRemoveWorktreeArgv,
  createNodeGitWorktreeAdapter,
  GIT_WORKTREE_COMMAND_RULES,
  GitWorktreeOperandError,
  isSafeGitRefName,
  isSafeWorktreePathOperand,
  parseWorktreeListPorcelain,
  type NodeGitWorktreeAdapterDeps,
  withCheckoutConfig,
} from "./git-worktree-adapter.js";

describe("GIT_WORKTREE_COMMAND_RULES allowlist (AC5)", () => {
  it("permits only the read-only worktree / rev-parse / show-ref / status verbs", () => {
    for (const sub of ["worktree", "rev-parse", "show-ref", "status"]) {
      expect(isCommandAllowed(GIT_WORKTREE_COMMAND_RULES, "git", [sub]).allowed).toBe(true);
    }
  });

  it("can never reach a #470 branch/commit/publish/PR/merge write subcommand", () => {
    for (const sub of [
      "branch",
      "commit",
      "switch",
      "add",
      "restore",
      "push",
      "merge",
      "pull",
      "fetch",
      "reset",
      "checkout",
      "tag",
    ]) {
      expect(isCommandAllowed(GIT_WORKTREE_COMMAND_RULES, "git", [sub]).allowed).toBe(false);
    }
  });

  it("denies global cwd/config-shifting flags before subcommand resolution", () => {
    for (const flag of ["-C", "-c", "--git-dir", "--work-tree", "--exec-path", "--namespace"]) {
      expect(
        isCommandAllowed(GIT_WORKTREE_COMMAND_RULES, "git", [flag, "/x", "worktree"]).allowed,
      ).toBe(false);
    }
  });

  it("denies a non-git executable", () => {
    expect(isCommandAllowed(GIT_WORKTREE_COMMAND_RULES, "rm", ["-rf"]).allowed).toBe(false);
  });
});

describe("operand validation", () => {
  it("accepts the deterministic keiko branch shape", () => {
    expect(isSafeGitRefName("keiko/task/my-task-abc12345")).toBe(true);
    expect(isSafeGitRefName("main")).toBe(true);
  });

  it("rejects options, traversal, metacharacters, control bytes, and empties", () => {
    for (const bad of [
      "-x",
      "../escape",
      "a b",
      "a..b",
      "a//b",
      "a@{0}",
      "a~1",
      "a^1",
      "a:b",
      "a?",
      "a*",
      "a[",
      "a\\b",
      "x/",
      ".x",
      "x.lock",
      "",
      "a\u0000b",
    ]) {
      expect(isSafeGitRefName(bad)).toBe(false);
    }
  });

  it("worktree path operand requires an absolute path and rejects dash/control/relative/empty", () => {
    expect(isSafeWorktreePathOperand("/abs/path/wt")).toBe(true);
    expect(isSafeWorktreePathOperand("-rf")).toBe(false);
    expect(isSafeWorktreePathOperand("relative/path")).toBe(false);
    expect(isSafeWorktreePathOperand("a\u0000b")).toBe(false);
    expect(isSafeWorktreePathOperand("")).toBe(false);
  });

  it("does not misdetect a supplementary-plane character as a control byte (S7758 regression)", () => {
    // The emoji U+1F600 is a surrogate pair in UTF-16. Its code units (0xD83D 0xDE00) sit far above
    // the 0x1f control-byte ceiling, so the operand guards must accept it exactly like any other
    // non-control character rather than tripping the control/NUL rejection.
    expect(isSafeWorktreePathOperand("/abs/path/\u{1F600}/wt")).toBe(true);
    // A ref containing the emoji is still rejected, but by the ref charset allowlist -- not because
    // the surrogate halves are misclassified as control bytes.
    expect(isSafeGitRefName("keiko/task/\u{1F600}")).toBe(false);
  });

  it("argv builders reject unsafe operands before constructing argv", () => {
    expect(() =>
      buildAddWorktreeArgv({ worktreePath: "/wt", taskBranch: "-evil", baseRef: "main" }),
    ).toThrow(GitWorktreeOperandError);
    expect(() =>
      buildAddWorktreeArgv({ worktreePath: "-wt", taskBranch: "ok", baseRef: "main" }),
    ).toThrow(GitWorktreeOperandError);
    expect(() => buildRefResolvesArgv("--upload-pack=evil")).toThrow(GitWorktreeOperandError);
    expect(() => buildLocalBranchExistsArgv("a b")).toThrow(GitWorktreeOperandError);
  });

  it("builds the expected add / remove argv", () => {
    expect(
      buildAddWorktreeArgv({ worktreePath: "/wt", taskBranch: "keiko/task/x-1", baseRef: "main" }),
    ).toEqual(["worktree", "add", "--no-track", "-b", "keiko/task/x-1", "/wt", "main"]);
    expect(buildRemoveWorktreeArgv({ worktreePath: "/wt", force: true })).toEqual([
      "worktree",
      "remove",
      "--force",
      "/wt",
    ]);
  });
});

describe("parseWorktreeListPorcelain", () => {
  it("parses multiple worktree blocks with attributes", () => {
    const out = [
      "worktree /repo",
      "HEAD abc123",
      "branch refs/heads/main",
      "",
      "worktree /repo/.keiko/wt-1",
      "HEAD def456",
      "branch refs/heads/keiko/task/x",
      "locked because reasons",
      "",
    ].join("\n");
    const entries = parseWorktreeListPorcelain(out);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      path: "/repo",
      head: "abc123",
      branch: "refs/heads/main",
      locked: false,
    });
    expect(entries[1]).toMatchObject({ path: "/repo/.keiko/wt-1", locked: true });
  });

  it("handles a detached / bare block and trailing block without blank line", () => {
    const entries = parseWorktreeListPorcelain("worktree /a\nbare\n\nworktree /b\ndetached\n");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ path: "/a", bare: true });
    expect(entries[1]).toMatchObject({ path: "/b", detached: true });
  });
});

describe("real git worktree lifecycle (EV2)", () => {
  let repoRoot: string;
  let worktreeParent: string;

  function git(args: readonly string[]): string {
    return execFileSync("git", [...args], { cwd: repoRoot, encoding: "utf8" });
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

  function deps(): NodeGitWorktreeAdapterDeps {
    return {
      workspace: workspaceInfo(repoRoot),
      processEnv: { PATH: process.env.PATH ?? "" },
      now: () => Date.now(),
    };
  }

  beforeEach(() => {
    repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-wt-repo-")));
    worktreeParent = realpathSync(mkdtempSync(join(tmpdir(), "keiko-wt-managed-")));
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@keiko.example"]);
    git(["config", "user.name", "Keiko Test"]);
    git(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoRoot, "README.md"), "# demo\n");
    git(["add", "README.md"]);
    git(["commit", "-q", "-m", "initial"]);
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(worktreeParent, { recursive: true, force: true });
  });

  it("resolves the repository root, base ref, and branch existence", async () => {
    const adapter = createNodeGitWorktreeAdapter(deps());
    expect(await adapter.resolveRepositoryRoot()).toBe(repoRoot);
    expect(await adapter.refResolves("main")).toBe(true);
    expect(await adapter.refResolves("does-not-exist")).toBe(false);
    expect(await adapter.localBranchExists("main")).toBe(true);
    expect(await adapter.localBranchExists("keiko/task/none")).toBe(false);
  });

  it("resolves a nested repository root when absolute command output would be redacted", async () => {
    const nested = join(repoRoot, "packages", "nested");
    mkdirSync(nested, { recursive: true });
    const adapter = createNodeGitWorktreeAdapter({
      workspace: workspaceInfo(nested),
      processEnv: {
        PATH: process.env.PATH ?? "",
        KEIKO_TEST_SENSITIVE_REPOSITORY_ROOT: repoRoot,
      },
      now: () => Date.now(),
    });

    expect(await adapter.resolveRepositoryRoot()).toBe(repoRoot);
  });

  // #4068 (W7): a task workspace adds its own long base path, so a file that fits below the user's
  // checkout crossed MAX_PATH there and `git worktree add` failed "Filename too long" (exit 128).
  it.runIf(process.platform === "win32")(
    "adds a Windows task worktree whose files reach MAX_PATH or more",
    async () => {
      const segments = Array.from({ length: 9 }, (_, index) => `nested_directory_${String(index)}`);
      mkdirSync(join(repoRoot, ...segments), { recursive: true });
      writeFileSync(join(repoRoot, ...segments, "file.txt"), "deep\n");
      git(["-c", "core.longpaths=true", "add", "-A"]);
      git(["-c", "core.longpaths=true", "commit", "-q", "-m", "deep"]);
      const worktreePath = join(
        worktreeParent,
        "ui",
        "task-workspaces",
        "r".repeat(40),
        "w".repeat(40),
      );
      const deepFile = join(worktreePath, ...segments, "file.txt");
      expect(deepFile.length).toBeGreaterThanOrEqual(260);
      mkdirSync(join(worktreePath, ".."), { recursive: true });

      const adapter = createNodeGitWorktreeAdapter(deps());
      const added = await adapter.addWorktree({
        worktreePath,
        taskBranch: "keiko/task/deep-00112233",
        baseRef: "main",
      });

      expect(added.ok).toBe(true);
      expect(statSync(deepFile).isFile()).toBe(true);
    },
  );

  // #4068: Git for Windows sets core.autocrlf=true at system scope, so `worktree add` checked every
  // text file out with CRLF while Keiko's status and diff reads ignore the system scope. Each file
  // whose index stat was stale then compared CRLF bytes against an LF blob, and a read-only coding
  // run showed every file of the repository as changed. A system config is injected here so the
  // proof is the same on every host.
  it("checks the task worktree out with the blob bytes despite a system core.autocrlf", async () => {
    const systemConfig = join(worktreeParent, "system.gitconfig");
    writeFileSync(systemConfig, "[core]\n\tautocrlf = true\n");
    const adapter = createNodeGitWorktreeAdapter({
      workspace: workspaceInfo(repoRoot),
      policy: {
        ...DEFAULT_SANDBOX_POLICY,
        envAllowlist: [...DEFAULT_SANDBOX_POLICY.envAllowlist, "GIT_CONFIG_SYSTEM"],
      },
      processEnv: { PATH: process.env.PATH ?? "", GIT_CONFIG_SYSTEM: systemConfig },
      now: () => Date.now(),
    });
    const worktreePath = join(worktreeParent, "wt-eol");

    const added = await adapter.addWorktree({
      worktreePath,
      taskBranch: "keiko/task/eol-00112233",
      baseRef: "main",
    });

    expect(added.ok).toBe(true);
    expect(readFileSync(join(worktreePath, "README.md"), "utf8")).toBe("# demo\n");
  });

  it("adds, lists, then removes a managed worktree on a new task branch", async () => {
    const adapter = createNodeGitWorktreeAdapter(deps());
    const worktreePath = join(worktreeParent, "wt");
    const branch = "keiko/task/demo-00112233";

    const added = await adapter.addWorktree({ worktreePath, taskBranch: branch, baseRef: "main" });
    expect(added.ok).toBe(true);
    expect(statSync(worktreePath).isDirectory()).toBe(true);
    expect(await adapter.localBranchExists(branch)).toBe(true);
    const worktreeReal = realpathSync(worktreePath);

    const list = await adapter.listWorktrees();
    expect(list.map((entry) => realpathSync(entry.path))).toContain(worktreeReal);

    const removed = await adapter.removeWorktree({ worktreePath, force: true });
    expect(removed.ok).toBe(true);
    await adapter.pruneWorktrees();
    const finalList = await adapter.listWorktrees();
    expect(finalList.map((entry) => entry.path)).not.toContain(worktreeReal);
  });

  it("preserves structured worktree paths that match a protected parent environment value", async () => {
    const adapter = createNodeGitWorktreeAdapter({
      ...deps(),
      processEnv: {
        PATH: process.env.PATH ?? "",
        KEIKO_TEST_SENSITIVE_MANAGED_ROOT: worktreeParent,
      },
    });
    const worktreePath = join(worktreeParent, "wt-sensitive-parent");
    const branch = "keiko/task/sensitive-parent-aabbccdd";

    expect(
      (await adapter.addWorktree({ worktreePath, taskBranch: branch, baseRef: "main" })).ok,
    ).toBe(true);
    const worktreeReal = realpathSync(worktreePath);
    const entry = (await adapter.listWorktrees()).find(
      (candidate) => realpathSync(candidate.path) === worktreeReal,
    );

    // Git for Windows reports `C:/…` with forward slashes, and the adapter's consumers normalize
    // with resolve()/realpath. resolve() is the identity on an absolute POSIX path, so the exact
    // equality still holds there; on every host a redacted path can never resolve to the real one.
    expect(resolve(entry?.path ?? "")).toBe(worktreeReal);
    expect(entry?.head).toMatch(/^[0-9a-f]{40}$/u);
  });

  it("worktreeStatus reports a clean worktree clean and a dirtied one dirty (#448)", async () => {
    const repoAdapter = createNodeGitWorktreeAdapter(deps());
    const worktreePath = join(worktreeParent, "wt-status");
    await repoAdapter.addWorktree({
      worktreePath,
      taskBranch: "keiko/task/status-aabbccdd",
      baseRef: "main",
    });
    // A freshly created worktree is clean.
    const worktreeAdapter = createNodeGitWorktreeAdapter({
      workspace: workspaceInfo(worktreePath),
      processEnv: { PATH: process.env.PATH ?? "" },
      now: () => Date.now(),
    });
    const clean = await worktreeAdapter.worktreeStatus();
    expect(clean).toEqual({ ok: true, dirty: false });

    // An untracked file makes it dirty (the conservative deletion-gate signal).
    writeFileSync(join(worktreePath, "scratch.txt"), "work in progress\n");
    const dirty = await worktreeAdapter.worktreeStatus();
    expect(dirty.ok).toBe(true);
    expect(dirty.dirty).toBe(true);
  });

  it("worktreeStatus reports ok=false for a non-worktree path", async () => {
    const adapter = createNodeGitWorktreeAdapter({
      workspace: workspaceInfo(worktreeParent),
      processEnv: { PATH: process.env.PATH ?? "" },
      now: () => Date.now(),
    });
    const status = await adapter.worktreeStatus();
    expect(status.ok).toBe(false);
    expect(status.dirty).toBe(false);
  });
});

describe("withCheckoutConfig (#4068)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pins the checkout settings on a policy that pins none", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(withCheckoutConfig(DEFAULT_SANDBOX_POLICY).pinnedEnv).toMatchObject({
      GIT_CONFIG_COUNT: String(2 + HOOKS_OFF_SETTINGS.length),
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "core.longpaths",
      GIT_CONFIG_VALUE_1: "true",
    });
  });

  it("appends to a policy that already pins GIT_CONFIG_COUNT instead of dropping them", () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const policy = {
      ...DEFAULT_SANDBOX_POLICY,
      pinnedEnv: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "gc.auto", GIT_CONFIG_VALUE_0: "0" },
    };
    expect(withCheckoutConfig(policy).pinnedEnv).toEqual({
      ...Object.fromEntries(
        HOOKS_OFF_SETTINGS.flatMap(([key, value], index) => [
          [`GIT_CONFIG_KEY_${String(3 + index)}`, key],
          [`GIT_CONFIG_VALUE_${String(3 + index)}`, value],
        ]),
      ),
      GIT_CONFIG_COUNT: String(3 + HOOKS_OFF_SETTINGS.length),
      GIT_CONFIG_KEY_0: "gc.auto",
      GIT_CONFIG_VALUE_0: "0",
      GIT_CONFIG_KEY_1: "core.autocrlf",
      GIT_CONFIG_VALUE_1: "false",
      GIT_CONFIG_KEY_2: "core.longpaths",
      GIT_CONFIG_VALUE_2: "true",
    });
  });

  it("leaves an unreadable count alone", () => {
    const policy = { ...DEFAULT_SANDBOX_POLICY, pinnedEnv: { GIT_CONFIG_COUNT: "many" } };
    expect(withCheckoutConfig(policy)).toBe(policy);
  });
});
