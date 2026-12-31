import { describe, expect, it } from "vitest";
import {
  buildAbortArgv,
  buildBranchCreateArgv,
  buildBranchSwitchArgv,
  buildUnbornBranchArgv,
  buildCommitArgv,
  buildRecoveryArgv,
  buildStageArgv,
  buildUnstageArgv,
  GIT_MUTATION_ALLOWED_SUBCOMMANDS,
  GIT_MUTATION_COMMAND_RULES,
  gitMutationPlanIsGoverned,
  GitMutationArgvError,
} from "./git-mutation-adapter.js";
import { isCommandAllowed } from "./sandbox.js";
import { isTerminalCommandAllowed } from "./terminal-policy.js";

const NUL = "\u0000";

describe("the old names of selected renames", () => {
  it("come first and are read from the top of the repository", () => {
    expect(buildUnstageArgv({ pathspecs: ["new.txt"] }, ["old/:(top)*.txt"])).toEqual([
      ["restore", "--staged", "--", ":(top,literal)old/:(top)*.txt", ":(literal)new.txt"],
    ]);
    expect(buildStageArgv({ pathspecs: ["new.txt"] }, ["old.txt"])).toEqual([
      ["add", "--", ":(top,literal)old.txt", ":(literal)new.txt"],
    ]);
  });

  it("are validated like the selection", () => {
    expect(() => buildUnstageArgv({ pathspecs: ["new.txt"] }, [""])).toThrow(GitMutationArgvError);
  });
});

describe("argv builders — fixed, governed argument vectors", () => {
  it("branch-create builds `git branch <name> <start>`", () => {
    expect(buildBranchCreateArgv({ branchName: "feature/x", startPointRefHash: "abc123" })).toEqual(
      [["branch", "feature/x", "abc123"]],
    );
  });

  it("branch-switch builds `git switch <name>` (branch-only, no path checkout)", () => {
    expect(buildBranchSwitchArgv({ branchName: "feature/x" })).toEqual([
      ["switch", "--no-overwrite-ignore", "feature/x"],
    ]);
    expect(
      buildUnbornBranchArgv({ branchName: "feature/x", startPointRefHash: "0".repeat(40) }),
    ).toEqual([["symbolic-ref", "HEAD", "refs/heads/feature/x"]]);
  });

  it("branch-switch rejects a flag-injecting branch name", () => {
    expect(() => buildBranchSwitchArgv({ branchName: "-D" })).toThrow(GitMutationArgvError);
    expect(() => buildBranchSwitchArgv({ branchName: "" })).toThrow(GitMutationArgvError);
  });

  it("stage literalizes pathspecs after the `--` sentinel", () => {
    expect(buildStageArgv({ pathspecs: ["src/a.ts", "src/b.ts"] })).toEqual([
      ["add", "--", ":(literal)src/a.ts", ":(literal)src/b.ts"],
    ]);
  });

  it("unstage uses literal pathspecs with restore --staged after `--`", () => {
    expect(buildUnstageArgv({ pathspecs: ["src/a.ts"] })).toEqual([
      ["restore", "--staged", "--", ":(literal)src/a.ts"],
    ]);
  });

  // U-28: a directory unstage names thousands of files; one command line cannot carry them on
  // Windows (about 32 K characters), so the plan is several restores that together name each
  // pathspec exactly once, in order.
  it("splits a long unstage selection into bounded restores covering every pathspec once", () => {
    const pathspecs = Array.from(
      { length: 2000 },
      (_unused, at) => `src/dir/file-${String(at)}.ts`,
    );
    const plan = buildUnstageArgv({ pathspecs });
    expect(plan.length).toBeGreaterThan(1);
    for (const argv of plan) {
      expect(argv.slice(0, 3)).toEqual(["restore", "--staged", "--"]);
      expect(argv.join(" ").length).toBeLessThan(9_000);
    }
    expect(plan.flatMap((argv) => argv.slice(3))).toEqual(
      pathspecs.map((pathspec) => `:(literal)${pathspec}`),
    );
  });

  it("literalizes Git pathspec-magic filenames", () => {
    expect(buildStageArgv({ pathspecs: [":(top)*", ":(glob)**"] })).toEqual([
      ["add", "--", ":(literal):(top)*", ":(literal):(glob)**"],
    ]);
  });

  it("commit passes the message as a single `--message` token", () => {
    expect(buildCommitArgv({ message: "fix: thing", allowEmpty: false }, true)).toEqual([
      ["commit", "--gpg-sign", "--message", "fix: thing"],
    ]);
  });

  it("commit passes neither --gpg-sign nor --no-gpg-sign when signing is not configured", () => {
    expect(buildCommitArgv({ message: "fix: thing", allowEmpty: true }, false)).toEqual([
      ["commit", "--allow-empty", "--message", "fix: thing"],
    ]);
  });

  it("commit adds --allow-empty only when requested", () => {
    expect(buildCommitArgv({ message: "empty", allowEmpty: true }, true)).toEqual([
      ["commit", "--gpg-sign", "--allow-empty", "--message", "empty"],
    ]);
  });

  it("abort maps each operation to its termination form", () => {
    expect(buildAbortArgv({ operationToAbort: "merge" })).toEqual([["merge", "--abort"]]);
    expect(buildAbortArgv({ operationToAbort: "rebase" })).toEqual([["rebase", "--abort"]]);
    expect(buildAbortArgv({ operationToAbort: "cherry-pick" })).toEqual([
      ["cherry-pick", "--abort"],
    ]);
    expect(buildAbortArgv({ operationToAbort: "revert" })).toEqual([["revert", "--abort"]]);
    expect(buildAbortArgv({ operationToAbort: "bisect" })).toEqual([["bisect", "reset"]]);
  });

  it("recovery stash-and-reset stashes before the hard reset (two-step plan)", () => {
    expect(
      buildRecoveryArgv({
        recoveryStrategyHint: "stash-and-reset",
        targetRefHash: "abc",
        pathspecs: [],
      }),
    ).toEqual([
      ["stash", "push", "--include-untracked"],
      ["reset", "--hard", "abc"],
    ]);
  });

  it("recovery reset strategies map to the matching reset mode", () => {
    expect(
      buildRecoveryArgv({
        recoveryStrategyHint: "soft-reset",
        targetRefHash: "abc",
        pathspecs: [],
      }),
    ).toEqual([["reset", "--soft", "abc"]]);
    expect(
      buildRecoveryArgv({
        recoveryStrategyHint: "mixed-reset",
        targetRefHash: "abc",
        pathspecs: [],
      }),
    ).toEqual([["reset", "--mixed", "abc"]]);
    expect(
      buildRecoveryArgv({
        recoveryStrategyHint: "restore-index",
        targetRefHash: "abc",
        pathspecs: ["a.ts"],
      }),
    ).toEqual([["restore", "--source", "abc", "--staged", "--", ":(literal)a.ts"]]);
  });
});

describe("operand validation — flag injection and malformed operands", () => {
  it("rejects a ref that would be read as a flag", () => {
    expect(() => buildBranchCreateArgv({ branchName: "-D", startPointRefHash: "abc" })).toThrow(
      GitMutationArgvError,
    );
    expect(() => buildBranchCreateArgv({ branchName: "ok", startPointRefHash: "--force" })).toThrow(
      GitMutationArgvError,
    );
    expect(() =>
      buildRecoveryArgv({ recoveryStrategyHint: "soft-reset", targetRefHash: "-x", pathspecs: [] }),
    ).toThrow(GitMutationArgvError);
  });

  it("rejects empty or NUL-bearing operands", () => {
    expect(() => buildBranchCreateArgv({ branchName: "", startPointRefHash: "abc" })).toThrow(
      GitMutationArgvError,
    );
    expect(() =>
      buildBranchCreateArgv({ branchName: `a${NUL}b`, startPointRefHash: "abc" }),
    ).toThrow(GitMutationArgvError);
    expect(() => buildCommitArgv({ message: "", allowEmpty: false }, true)).toThrow(
      GitMutationArgvError,
    );
    expect(() => buildStageArgv({ pathspecs: [] })).toThrow(GitMutationArgvError);
    expect(() => buildStageArgv({ pathspecs: ["ok", NUL] })).toThrow(GitMutationArgvError);
  });

  it("allows a commit message that begins with `-` (it is a flag value, not a flag)", () => {
    expect(buildCommitArgv({ message: "-not-a-flag", allowEmpty: false }, true)).toEqual([
      ["commit", "--gpg-sign", "--message", "-not-a-flag"],
    ]);
  });
});

describe("no-generic-fallback property (AC3)", () => {
  it("every producible plan begins with an allowed governed subcommand", () => {
    const plans = [
      buildBranchCreateArgv({ branchName: "b", startPointRefHash: "h" }),
      buildStageArgv({ pathspecs: ["a"] }),
      buildUnstageArgv({ pathspecs: ["a"] }),
      buildCommitArgv({ message: "m", allowEmpty: false }, true),
      buildAbortArgv({ operationToAbort: "merge" }),
      buildRecoveryArgv({
        recoveryStrategyHint: "stash-and-reset",
        targetRefHash: "h",
        pathspecs: [],
      }),
    ];
    for (const plan of plans) {
      expect(gitMutationPlanIsGoverned(plan)).toBe(true);
    }
  });

  it("rejects a hand-crafted plan whose subcommand is outside the allowlist", () => {
    expect(gitMutationPlanIsGoverned([["push", "origin", "main"]])).toBe(false);
    expect(gitMutationPlanIsGoverned([[]])).toBe(false);
  });

  it("the dedicated command rules permit only the governed mutation subcommands", () => {
    for (const sub of GIT_MUTATION_ALLOWED_SUBCOMMANDS) {
      expect(isCommandAllowed(GIT_MUTATION_COMMAND_RULES, "git", [sub]).allowed).toBe(true);
    }
    for (const denied of ["push", "fetch", "pull", "clone", "config", "status", "remote"]) {
      expect(isCommandAllowed(GIT_MUTATION_COMMAND_RULES, "git", [denied]).allowed).toBe(false);
    }
  });

  it("the dedicated command rules deny ambient config and cwd-shifting flags", (): void => {
    expect(
      isCommandAllowed(GIT_MUTATION_COMMAND_RULES, "git", ["--config-env=x=y", "commit"]).allowed,
    ).toBe(false);
    expect(
      isCommandAllowed(GIT_MUTATION_COMMAND_RULES, "git", ["--exec-path=/x", "add"]).allowed,
    ).toBe(false);
  });
});

describe("boundary complementarity with the read-only terminal policy", () => {
  it("the read-only terminal policy denies every real governed mutation invocation", () => {
    // The governed write surface and the terminal inspection surface are complementary: every actual
    // argv the adapter can produce is refused by the read-only terminal policy. (A bare `git branch`
    // listing stays allowed there; the adapter never emits a bare branch — it always carries the new
    // branch operand, which the terminal policy denies.)
    const plans = [
      ...buildBranchCreateArgv({ branchName: "feature/x", startPointRefHash: "abc123" }),
      ...buildBranchSwitchArgv({ branchName: "feature/x" }),
      ...buildStageArgv({ pathspecs: ["a.ts"] }),
      ...buildUnstageArgv({ pathspecs: ["a.ts"] }),
      ...buildCommitArgv({ message: "m", allowEmpty: false }, true),
      ...buildAbortArgv({ operationToAbort: "merge" }),
      ...buildAbortArgv({ operationToAbort: "rebase" }),
      ...buildRecoveryArgv({
        recoveryStrategyHint: "soft-reset",
        targetRefHash: "abc",
        pathspecs: [],
      }),
      ...buildRecoveryArgv({
        recoveryStrategyHint: "stash-and-reset",
        targetRefHash: "abc",
        pathspecs: [],
      }),
      ...buildRecoveryArgv({
        recoveryStrategyHint: "restore-index",
        targetRefHash: "abc",
        pathspecs: ["a.ts"],
      }),
    ];
    for (const argv of plans) {
      expect(isTerminalCommandAllowed("git", argv).allowed).toBe(false);
    }
  });
});
