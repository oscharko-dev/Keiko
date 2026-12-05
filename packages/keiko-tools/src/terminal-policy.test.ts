// ADR-0018 D3 — per-rule allowlist + flag-policy tests. Each command in TERMINAL_COMMAND_RULES has
// at least one allowed invocation; each command with a denied-flag or denied-subcommand policy has
// at least one rejection test. The set is mutation-robust: a one-line weakening of the policy
// constant (drop a deny flag, drop a subcommand, broaden node positional acceptance) must fail at
// least one assertion in this file.

import { describe, expect, it } from "vitest";
import { GIT_DELIVERY_ACTION_KINDS } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import {
  GIT_EXACT_SAFE_LONG_FLAGS,
  GIT_FORBIDDEN_OPTIONS,
  GIT_GLOBAL_OPTIONS_ALLOWED,
  GIT_SCOPED_FORBIDDEN_SHORT_FLAGS,
  gitEndOfOptionsIndex,
  TERMINAL_COMMAND_RULES,
  isExactSafeGitLongFlag,
  isTerminalCommandAllowed,
} from "./terminal-policy.js";

describe("TERMINAL_COMMAND_RULES", () => {
  it("contains exactly the 13 commands ADR-0018 D3 documents", () => {
    const names = TERMINAL_COMMAND_RULES.map((rule) => rule.executable).sort();
    expect(names).toEqual(
      [
        "cat",
        "echo",
        "find",
        "git",
        "grep",
        "head",
        "ls",
        "node",
        "npm",
        "pwd",
        "tail",
        "tree",
        "wc",
      ].sort(),
    );
  });

  it("denies every executable not in the allowlist", () => {
    const decision = isTerminalCommandAllowed("rm", ["-rf", "/"]);
    expect(decision.allowed).toBe(false);
  });

  it("denies an empty executable", () => {
    expect(isTerminalCommandAllowed("", []).allowed).toBe(false);
  });
});

describe("isTerminalCommandAllowed — read-only inspection commands", () => {
  it("allows ls with flags and paths", () => {
    expect(isTerminalCommandAllowed("ls", ["-la", "src"]).allowed).toBe(true);
  });

  it("allows cat with a path", () => {
    expect(isTerminalCommandAllowed("cat", ["README.md"]).allowed).toBe(true);
  });

  it("allows head with -n and a path", () => {
    expect(isTerminalCommandAllowed("head", ["-n", "10", "file"]).allowed).toBe(true);
  });

  it("allows tail with -n and a path", () => {
    expect(isTerminalCommandAllowed("tail", ["-n", "5", "file"]).allowed).toBe(true);
  });

  it("allows wc with -l", () => {
    expect(isTerminalCommandAllowed("wc", ["-l", "file"]).allowed).toBe(true);
  });

  it("denies wc --files0-from because it can read an unbounded path list", () => {
    expect(isTerminalCommandAllowed("wc", ["--files0-from", "/tmp/list"]).allowed).toBe(false);
  });

  it("allows grep with flags and pattern", () => {
    expect(isTerminalCommandAllowed("grep", ["-rn", "foo", "src"]).allowed).toBe(true);
  });

  it("allows tree with -L", () => {
    expect(isTerminalCommandAllowed("tree", ["-L", "2"]).allowed).toBe(true);
  });

  it("allows pwd with no args", () => {
    expect(isTerminalCommandAllowed("pwd", []).allowed).toBe(true);
  });

  it("allows echo with any args", () => {
    expect(isTerminalCommandAllowed("echo", ["hello", "world"]).allowed).toBe(true);
  });
});

describe("isTerminalCommandAllowed — find (flag-policy denials)", () => {
  it("allows find with -name and -type and -maxdepth", () => {
    expect(
      isTerminalCommandAllowed("find", [".", "-name", "*.ts", "-type", "f", "-maxdepth", "3"])
        .allowed,
    ).toBe(true);
  });

  it("denies find -exec", () => {
    expect(isTerminalCommandAllowed("find", [".", "-exec", "rm", "{}", ";"]).allowed).toBe(false);
  });

  it("denies find -execdir", () => {
    expect(isTerminalCommandAllowed("find", [".", "-execdir", "rm", "{}", ";"]).allowed).toBe(
      false,
    );
  });

  it("denies find -ok", () => {
    expect(isTerminalCommandAllowed("find", [".", "-ok", "rm", "{}", ";"]).allowed).toBe(false);
  });

  it("denies find -okdir", () => {
    expect(isTerminalCommandAllowed("find", [".", "-okdir", "rm", "{}", ";"]).allowed).toBe(false);
  });

  it("denies find -delete", () => {
    expect(isTerminalCommandAllowed("find", [".", "-delete"]).allowed).toBe(false);
  });

  it("denies find -fprint", () => {
    expect(isTerminalCommandAllowed("find", [".", "-fprint", "/tmp/x"]).allowed).toBe(false);
  });

  it("denies find -fprintf", () => {
    expect(isTerminalCommandAllowed("find", [".", "-fprintf", "/tmp/x", "%p"]).allowed).toBe(false);
  });
});

describe("isTerminalCommandAllowed — node (positional denial)", () => {
  it("allows node --version", () => {
    expect(isTerminalCommandAllowed("node", ["--version"]).allowed).toBe(true);
  });

  it("allows node -v", () => {
    expect(isTerminalCommandAllowed("node", ["-v"]).allowed).toBe(true);
  });

  it("denies node -e <code>", () => {
    expect(isTerminalCommandAllowed("node", ["-e", "console.log(1)"]).allowed).toBe(false);
  });

  it("denies node <file>", () => {
    expect(isTerminalCommandAllowed("node", ["script.js"]).allowed).toBe(false);
  });

  it("denies node --eval <code>", () => {
    expect(isTerminalCommandAllowed("node", ["--eval", "1+1"]).allowed).toBe(false);
  });

  it("denies node --inspect", () => {
    expect(isTerminalCommandAllowed("node", ["--inspect"]).allowed).toBe(false);
  });
});

describe("isTerminalCommandAllowed — npm (subcommand allowlist)", () => {
  it("allows npm ls", () => {
    expect(isTerminalCommandAllowed("npm", ["ls", "--depth=0"]).allowed).toBe(true);
  });

  it("denies npm outdated", () => {
    expect(isTerminalCommandAllowed("npm", ["outdated"]).allowed).toBe(false);
  });

  it("denies npm --version", () => {
    expect(isTerminalCommandAllowed("npm", ["--version"]).allowed).toBe(false);
  });

  it("denies npm install", () => {
    expect(isTerminalCommandAllowed("npm", ["install", "lodash"]).allowed).toBe(false);
  });

  it("denies npm run", () => {
    expect(isTerminalCommandAllowed("npm", ["run", "build"]).allowed).toBe(false);
  });

  it("denies npm exec", () => {
    expect(isTerminalCommandAllowed("npm", ["exec", "anything"]).allowed).toBe(false);
  });

  it("denies npm publish", () => {
    expect(isTerminalCommandAllowed("npm", ["publish"]).allowed).toBe(false);
  });

  it("denies npm -c <shell-call>", () => {
    expect(isTerminalCommandAllowed("npm", ["ls", "-c", "echo x"]).allowed).toBe(false);
  });

  it("denies npm --call=<x>", () => {
    expect(isTerminalCommandAllowed("npm", ["ls", "--call=echo x"]).allowed).toBe(false);
  });
});

describe("isTerminalCommandAllowed — git (subcommand allowlist + value-flag safety)", () => {
  it("allows git status", () => {
    expect(isTerminalCommandAllowed("git", ["status"]).allowed).toBe(true);
  });

  it("allows git log", () => {
    expect(isTerminalCommandAllowed("git", ["log", "--oneline", "-n", "5"]).allowed).toBe(true);
  });

  it("allows git diff", () => {
    expect(isTerminalCommandAllowed("git", ["diff", "HEAD~1"]).allowed).toBe(true);
  });

  it("allows git branch (read-only listing)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-a"]).allowed).toBe(true);
  });

  it("allows git remote -v", () => {
    expect(isTerminalCommandAllowed("git", ["remote", "-v"]).allowed).toBe(true);
  });

  it("allows git rev-parse HEAD", () => {
    expect(isTerminalCommandAllowed("git", ["rev-parse", "HEAD"]).allowed).toBe(true);
  });

  it("allows git blame path", () => {
    expect(isTerminalCommandAllowed("git", ["blame", "src/index.ts"]).allowed).toBe(true);
  });

  it("allows git ls-files", () => {
    expect(isTerminalCommandAllowed("git", ["ls-files"]).allowed).toBe(true);
  });

  it("allows git show", () => {
    expect(isTerminalCommandAllowed("git", ["show", "HEAD"]).allowed).toBe(true);
  });

  it("denies git push", () => {
    expect(isTerminalCommandAllowed("git", ["push", "origin", "dev"]).allowed).toBe(false);
  });

  it("denies git commit", () => {
    expect(isTerminalCommandAllowed("git", ["commit", "-m", "x"]).allowed).toBe(false);
  });

  it("denies git checkout", () => {
    expect(isTerminalCommandAllowed("git", ["checkout", "main"]).allowed).toBe(false);
  });

  it("denies git reset", () => {
    expect(isTerminalCommandAllowed("git", ["reset", "--hard"]).allowed).toBe(false);
  });

  it("denies git fetch", () => {
    expect(isTerminalCommandAllowed("git", ["fetch"]).allowed).toBe(false);
  });

  it("denies git pull", () => {
    expect(isTerminalCommandAllowed("git", ["pull"]).allowed).toBe(false);
  });

  it("denies git add", () => {
    expect(isTerminalCommandAllowed("git", ["add", "."]).allowed).toBe(false);
  });

  it("denies a value-flag value masquerading as the subcommand (-C <push>)", () => {
    // `git -C dir push` resolves to subcommand `push` (denied) because -C is a value-flag.
    expect(isTerminalCommandAllowed("git", ["-C", "/tmp", "push"]).allowed).toBe(false);
  });

  it("denies git -C dir status (value-flag with an allowed subcommand)", () => {
    expect(isTerminalCommandAllowed("git", ["-C", "/tmp", "status"]).allowed).toBe(false);
  });

  it("denies git -C / status because terminal policy forbids cwd-shifting", () => {
    expect(isTerminalCommandAllowed("git", ["-C", "/", "status"]).allowed).toBe(false);
  });

  // A2 — git branch positional gate
  it("denies git branch -D (branch deletion)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-D", "old"]).allowed).toBe(false);
  });

  it("denies git branch newbranch (positional = creation)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "newbranch"]).allowed).toBe(false);
  });

  it("denies git branch -c old new (copy flag)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-c", "old", "new"]).allowed).toBe(false);
  });

  it("denies git branch -C old new (force-copy flag)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-C", "old", "new"]).allowed).toBe(false);
  });

  it("denies git branch -f main HEAD~5 (force flag)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-f", "main", "HEAD~5"]).allowed).toBe(false);
  });

  // KEIKO-0496: `git branch -uorigin/main` parses identically to `--set-upstream-to=origin/main`,
  // mutating .git/config upstream-tracking. Before this fix the concatenated form slipped past
  // the deny set (no `=`, no bare `-u`) AND past the positional check (starts with `-`).
  it("denies git branch -uorigin/main (concatenated -u<upstream>, mutates upstream tracking)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-uorigin/main"]).allowed).toBe(false);
  });

  it("denies git branch -Uorigin/main (uppercase concatenated form)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-Uorigin/main"]).allowed).toBe(false);
  });

  // KEIKO-0496 (round 2): `git branch` parses options through git's parse_options(), which accepts
  // any UNAMBIGUOUS PREFIX of a long option. Verified against real git 2.50.1 that each spelling
  // below is accepted and genuinely writes/removes branch.<name>.remote / .merge in .git/config —
  // i.e. every one of these mutates state through a tool whose entire contract is read-only
  // inspection. Exact-matching the deny set alone let all of them through.
  it.each([
    "--set-upstream-t=origin/main",
    "--set-upstream-to=origin/main",
    "--set-upstream-=origin/main",
    "--set-upstrea=origin/main",
    "--set-u=origin/main",
    "--unset-upstream",
    "--unset-upstrea",
    "--unset-up",
    "--unset-",
  ])("denies the abbreviated git branch upstream flag %s", (arg) => {
    expect(isTerminalCommandAllowed("git", ["branch", arg]).allowed).toBe(false);
  });

  it("still allows a read-only long flag that merely shares a prefix with nothing denied", () => {
    // Guard against over-blocking: `--list` and `--all` are legitimate read-only listing flags and
    // are not a prefix of any denied long form.
    expect(isTerminalCommandAllowed("git", ["branch", "--list"]).allowed).toBe(true);
    expect(isTerminalCommandAllowed("git", ["branch", "--all"]).allowed).toBe(true);
  });

  it("denies git branch -u origin/main (space-separated form) via the positional-operand path", () => {
    // The bare -u is in the deny set; even if it were not, `origin/main` would be caught as a
    // positional operand. Both defenses in the same test to lock the pin down.
    expect(isTerminalCommandAllowed("git", ["branch", "-u", "origin/main"]).allowed).toBe(false);
  });

  it("allows git branch with no args (listing)", () => {
    expect(isTerminalCommandAllowed("git", ["branch"]).allowed).toBe(true);
  });

  it("allows git branch -v (verbose listing)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "-v"]).allowed).toBe(true);
  });

  it("allows git branch --list (explicit list flag)", () => {
    expect(isTerminalCommandAllowed("git", ["branch", "--list"]).allowed).toBe(true);
  });

  // A1 — git remote positional gate
  it("denies git remote --delete (remote mutation flag via Layer-1 CommandRule)", () => {
    expect(isTerminalCommandAllowed("git", ["remote", "--delete", "origin"]).allowed).toBe(false);
  });

  it("denies git remote remove origin (mutation subcommand)", () => {
    expect(isTerminalCommandAllowed("git", ["remote", "remove", "origin"]).allowed).toBe(false);
  });

  it("denies git remote add x https://example.com (add subcommand)", () => {
    expect(
      isTerminalCommandAllowed("git", ["remote", "add", "x", "https://example.com"]).allowed,
    ).toBe(false);
  });

  it("denies git remote set-url origin https://... (set-url mutation)", () => {
    expect(
      isTerminalCommandAllowed("git", ["remote", "set-url", "origin", "https://x.com"]).allowed,
    ).toBe(false);
  });

  it("denies git remote update (update subcommand)", () => {
    expect(isTerminalCommandAllowed("git", ["remote", "update"]).allowed).toBe(false);
  });

  it("allows git remote (no args)", () => {
    expect(isTerminalCommandAllowed("git", ["remote"]).allowed).toBe(true);
  });

  it("allows git remote -v (verbose flag)", () => {
    expect(isTerminalCommandAllowed("git", ["remote", "-v"]).allowed).toBe(true);
  });

  it("denies git remote show origin", () => {
    expect(isTerminalCommandAllowed("git", ["remote", "show", "origin"]).allowed).toBe(false);
  });

  it("denies git remote show (no remote name)", () => {
    expect(isTerminalCommandAllowed("git", ["remote", "show"]).allowed).toBe(false);
  });

  // A5 — git global flag denial
  it("denies git -c http.proxy=... log (config injection)", () => {
    expect(isTerminalCommandAllowed("git", ["-c", "http.proxy=evil", "log"]).allowed).toBe(false);
  });

  it("denies git --git-dir=/tmp/x status (git-dir injection)", () => {
    expect(isTerminalCommandAllowed("git", ["--git-dir=/tmp/x", "status"]).allowed).toBe(false);
  });

  it("denies git --work-tree=/tmp status (work-tree injection)", () => {
    expect(isTerminalCommandAllowed("git", ["--work-tree=/tmp", "status"]).allowed).toBe(false);
  });

  it("denies git --namespace=ns log (namespace injection)", () => {
    expect(isTerminalCommandAllowed("git", ["--namespace=ns", "log"]).allowed).toBe(false);
  });

  it("denies git --exec-path=/tmp log (exec-path injection)", () => {
    expect(isTerminalCommandAllowed("git", ["--exec-path=/tmp", "log"]).allowed).toBe(false);
  });

  it("allows git log --all (non-denied flag, no global flags)", () => {
    expect(isTerminalCommandAllowed("git", ["log", "--all"]).allowed).toBe(true);
  });
});

describe("isTerminalCommandAllowed — path-bearing write flags and unsafe diff output", () => {
  it("denies tree -o", () => {
    expect(isTerminalCommandAllowed("tree", ["-o", "/tmp/tree.txt"]).allowed).toBe(false);
  });

  it("denies find -fprint0", () => {
    expect(isTerminalCommandAllowed("find", [".", "-fprint0", "/tmp/out"]).allowed).toBe(false);
  });

  it("denies find -fls", () => {
    expect(isTerminalCommandAllowed("find", [".", "-fls", "/tmp/out"]).allowed).toBe(false);
  });

  it("denies git diff --ext-diff", () => {
    expect(isTerminalCommandAllowed("git", ["diff", "--ext-diff"]).allowed).toBe(false);
  });

  it("denies git diff --output", () => {
    expect(isTerminalCommandAllowed("git", ["diff", "--output", "/tmp/diff.patch"]).allowed).toBe(
      false,
    );
  });
});

describe("TERMINAL_COMMAND_RULES — A6 derivation invariant", () => {
  it("has no duplicate executable names (A6: sorted derivation is sound)", () => {
    const names = TERMINAL_COMMAND_RULES.map((r) => r.executable);
    const unique = new Set(names);
    expect(unique.size).toBe(names.length);
  });

  it("sorted derivation matches the expected sorted list (A6: no silent drift)", () => {
    const derived = [...TERMINAL_COMMAND_RULES.map((r) => r.executable)].sort();
    expect(derived).toEqual([
      "cat",
      "echo",
      "find",
      "git",
      "grep",
      "head",
      "ls",
      "node",
      "npm",
      "pwd",
      "tail",
      "tree",
      "wc",
    ]);
  });
});

describe("isTerminalCommandAllowed — bare-executable safety", () => {
  it("denies a path-qualified executable", () => {
    expect(isTerminalCommandAllowed("./ls", []).allowed).toBe(false);
    expect(isTerminalCommandAllowed("/bin/ls", []).allowed).toBe(false);
  });

  it("denies an executable containing a backslash", () => {
    expect(isTerminalCommandAllowed("ls\\foo", []).allowed).toBe(false);
  });
});

describe("AC5 — governed Git delivery boundary (ADR-0058)", () => {
  // The REAL underlying mutating git commands each governed action kind maps to must stay denied by
  // isTerminalCommandAllowed. Governed write authority lives only behind the typed contracts; the
  // human-facing terminal allowlist must never grow to reach any of these.
  const DENIED_GIT_INVOCATIONS: readonly (readonly string[])[] = [
    // commit
    ["commit", "-m", "x"],
    // push (incl. force)
    ["push", "origin", "main"],
    ["push", "--force", "origin", "main"],
    // merge + abort
    ["merge", "feat"],
    ["merge", "--abort"],
    // branch-create
    ["branch", "feat/x"],
    // stage (the REAL stage command)
    ["add", "."],
    ["add", "-A"],
    // unstage (the REAL unstage commands)
    ["restore", "--staged", "."],
    ["reset", "HEAD", "file"],
    // recovery
    ["reset", "--hard", "HEAD~1"],
    ["restore", "."],
    // rewrite-adjacent operations
    ["rebase", "main"],
    ["cherry-pick", "abc"],
    ["revert", "abc"],
    ["stash"],
    ["clean", "-fd"],
    ["tag", "v1"],
    ["switch", "-c", "x"],
    ["checkout", "-b", "x"],
    ["fetch"],
    ["pull"],
  ] as const;

  it.each(DENIED_GIT_INVOCATIONS)("denies git %j as a mutating/network command", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
  });

  it("keeps read-only inspection commands allowed (selective, not deny-everything)", () => {
    expect(isTerminalCommandAllowed("git", ["status"]).allowed).toBe(true);
    expect(isTerminalCommandAllowed("git", ["log"]).allowed).toBe(true);
  });

  it("GIT_DELIVERY_ACTION_KINDS shares no member with any terminal allowedSubcommands", () => {
    const allowedSubcommands = new Set<string>();
    for (const rule of TERMINAL_COMMAND_RULES) {
      for (const sub of rule.allowedSubcommands ?? []) {
        allowedSubcommands.add(sub);
      }
    }
    expect(allowedSubcommands.size).toBeGreaterThan(0);
    for (const kind of GIT_DELIVERY_ACTION_KINDS) {
      expect(allowedSubcommands.has(kind)).toBe(false);
    }
  });
});

// ─── Git long-option abbreviation ────────────────────────────────────────────────────────────────
// Git's parse_options() accepts any unambiguous PREFIX of a long option (`git blame --cont=<file>`
// is `--contents=<file>`). A forbidden option is therefore only refused when every prefix of it is.
// The option set below is DERIVED from the production rule, never restated by hand.

const GIT_RULE = TERMINAL_COMMAND_RULES.find((rule) => rule.executable === "git");
const GIT_SUBCOMMANDS: readonly string[] = GIT_RULE?.allowedSubcommands ?? [];
const GIT_FORBIDDEN_LONG: readonly string[] = GIT_FORBIDDEN_OPTIONS.filter((flag) =>
  flag.startsWith("--"),
);

// Git resolves an exact option name before any prefix match, so `--text` (`-a`) is a legitimate
// option of the diff family, not an abbreviation of `--textconv`, `--ignore-rev` is blame's own
// option and `--exclude=<pattern>` belongs to ls-files, describe, log and show. The sweep below
// skips each spelling for the subcommands that own it (the exported carve-out map); the tests after
// it pin the subcommands each one is allowed for.
// Every prefix of `flag` that is at least `--` plus one character, up to the full spelling.
function longPrefixes(flag: string, subcommand: string): readonly string[] {
  return Array.from({ length: flag.length - 2 }, (_unused, index) =>
    flag.slice(0, index + 3),
  ).filter((prefix) => !isExactSafeGitLongFlag(prefix, subcommand));
}

// The three ways an option reaches Git: bare, `=value`, and a separate value token.
function spellings(flag: string): readonly (readonly string[])[] {
  return [[flag], [`${flag}=/outside/value`], [flag, "/outside/value"]];
}

describe("isTerminalCommandAllowed — git long-option abbreviations", () => {
  it("derives a non-trivial option set and subcommand set from the production rule", () => {
    expect(GIT_SUBCOMMANDS.length).toBeGreaterThanOrEqual(11);
    expect(GIT_FORBIDDEN_LONG).toEqual(
      expect.arrayContaining(["--no-index", "--output", "--ext-diff", "--textconv", "--contents"]),
    );
  });

  it("derives the rule's deny list from the one exported forbidden set, with no value flags", () => {
    expect(GIT_RULE?.denyFlags).toBe(GIT_FORBIDDEN_OPTIONS);
    expect(GIT_RULE?.valueFlags).toBeUndefined();
  });

  it.each(GIT_SUBCOMMANDS)(
    "refuses every prefix of every forbidden long option for git %s (bare, =value, separate value)",
    (subcommand) => {
      const accepted: string[] = [];
      for (const flag of GIT_FORBIDDEN_LONG) {
        for (const prefix of longPrefixes(flag, subcommand)) {
          for (const spelling of spellings(prefix)) {
            if (isTerminalCommandAllowed("git", [subcommand, ...spelling]).allowed) {
              accepted.push(`${subcommand} ${spelling.join(" ")}`);
            }
          }
        }
      }
      expect(accepted).toEqual([]);
    },
  );

  it("refuses the abbreviation wherever it sits relative to other arguments", () => {
    const refused: readonly (readonly string[])[] = [
      ["diff", "--no-ind", "/etc/x", "/dev/null"],
      ["diff", "--stat", "--outp=/p", "HEAD"],
      ["blame", "--cont=/etc/hosts", "a"],
      ["cat-file", "--textc", "HEAD:a"],
      ["log", "--out", "/p"],
    ];
    for (const args of refused) {
      expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
    }
  });

  it.each([
    ["cat-file", "--text", "HEAD:a"],
    ["blame", "--text", "a"],
    ["ls-files", "--text"],
    ["diff", "--ignore-rev", "HEAD"],
    ["log", "--ignore-rev=HEAD"],
  ] as const)(
    "refuses git %s %s: the exact option belongs to another subcommand, so here it abbreviates",
    (...args) => {
      expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
    },
  );

  it.each([
    ["blame", "--ignore-revs-file=/outside/revs", "a"],
    ["blame", "--ignore-revs-file", "/outside/revs", "a"],
    ["blame", "--ignore-revs-f=/outside/revs", "a"],
    ["blame", "-S", "/outside/revs", "a"],
    ["blame", "-S/outside/revs", "a"],
    ["diff", "-O/outside/order"],
    ["diff", "-O", "/outside/order"],
    ["log", "--orderfile=/outside/order"],
    ["show", "--orderf", "/outside/order"],
    ["status", "--pathspec-from-file=/outside/list"],
  ] as const)("refuses git %s %s: the option makes git read a caller-named file", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
  });

  it.each([
    ["blame", "--ignore-rev", "HEAD~1", "a"],
    ["blame", "--ignore-rev=HEAD~1", "a"],
    ["log", "-S", "needle"],
    ["log", "-Sneedle"],
    ["diff", "-S", "needle"],
    ["show", "--text"],
    ["log", "--text"],
  ] as const)("still allows git %s %s", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(true);
  });

  it("names the forbidden option an abbreviation expands to", () => {
    const decision = isTerminalCommandAllowed("git", ["blame", "--cont=/etc/hosts", "a"]);
    expect(decision.reason).toContain("--contents");
  });

  // Negative controls: a spelling Git resolves to a DIFFERENT option must keep working (an exact
  // option always beats a prefix match, so `--text` is `-a`, not an abbreviation of `--textconv`).
  it.each([
    ["diff", "--text"],
    ["diff", "--output-indicator-new=+"],
    ["diff", "--no-ext-diff"],
    ["diff", "--no-textconv"],
    ["diff", "--no-color"],
    ["diff", "--name-only"],
    ["diff", "--stat"],
    ["log", "--name-status"],
    ["log", "--oneline"],
    ["ls-files", "--others"],
    ["ls-files", "--exclude-standard"],
    ["rev-parse", "--show-toplevel"],
    ["rev-parse", "--git-common-dir"],
    ["status", "--porcelain"],
    ["blame", "--line-porcelain"],
  ] as const)(
    "still allows git %s %s (a different option than the forbidden ones)",
    (sub, flag) => {
      expect(isTerminalCommandAllowed("git", [sub, flag]).allowed).toBe(true);
    },
  );

  // An ambiguous prefix is an error inside Git itself, so refusing it here is the correct outcome.
  it("refuses an ambiguous prefix that Git itself rejects (fail closed)", () => {
    expect(isTerminalCommandAllowed("git", ["diff", "--no-i"]).allowed).toBe(false);
    expect(isTerminalCommandAllowed("git", ["diff", "--no"]).allowed).toBe(false);
  });

  it("allows the bare `--` separator and a single-dash option", () => {
    expect(isTerminalCommandAllowed("git", ["diff", "--", "a"]).allowed).toBe(true);
    expect(isTerminalCommandAllowed("git", ["log", "-n", "3"]).allowed).toBe(true);
  });
});

// ─── Git options in front of the subcommand: an allow-list ──────────────────────────────────────
// Only value-less switches that change nothing about config, cwd, pager, attribute source or exec
// path may stand before the subcommand. Every other token there is refused, so the value of an
// unknown option can never be read as the subcommand.

const REFUSED_PRE_SUBCOMMAND_OPTIONS: readonly string[] = [
  "--config-env",
  "--attr-source",
  "--paginate",
  "-p",
  "--super-prefix",
  "--list-cmds",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--bare",
  "--html-path",
  "--man-path",
  "--info-path",
  "--no-lazy-fetch",
  "--no-advice",
  "--help",
  "-h",
  "-C",
  "-c",
  "--not-a-git-option",
  "--",
];

describe("isTerminalCommandAllowed — git options before the subcommand", () => {
  it.each(REFUSED_PRE_SUBCOMMAND_OPTIONS)(
    "refuses %s before the subcommand (bare, =value, separate value)",
    (option) => {
      expect(isTerminalCommandAllowed("git", [option, "log"]).allowed).toBe(false);
      expect(isTerminalCommandAllowed("git", [`${option}=x`, "log"]).allowed).toBe(false);
      expect(isTerminalCommandAllowed("git", [option, "x", "log"]).allowed).toBe(false);
      expect(isTerminalCommandAllowed("git", ["--no-pager", option, "log"]).allowed).toBe(false);
    },
  );

  it.each([
    ["--attr-source", "status", "log"],
    ["--attr-source", "blame", "--text", "a"],
    ["--config-env", "log", "status"],
    ["--super-prefix", "branch", "diff"],
    ["--list-cmds", "show", "log"],
  ] as const)(
    "refuses git %s %s: the value of an unknown option is never read as the subcommand",
    (...args) => {
      expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
    },
  );

  it("names the refused pre-subcommand option", () => {
    const decision = isTerminalCommandAllowed("git", ["--config-env=core.pager=HOME", "log"]);
    expect(decision.reason).toContain("--config-env");
  });

  it.each([...GIT_GLOBAL_OPTIONS_ALLOWED])("allows %s before the subcommand", (option) => {
    expect(isTerminalCommandAllowed("git", [option, "log"]).allowed).toBe(true);
    expect(isTerminalCommandAllowed("git", ["--no-pager", option, "status"]).allowed).toBe(true);
  });

  it("allows every allow-listed switch together", () => {
    expect(isTerminalCommandAllowed("git", [...GIT_GLOBAL_OPTIONS_ALLOWED, "log"]).allowed).toBe(
      true,
    );
  });

  it("keeps the allow-list free of anything that reconfigures or re-points git", () => {
    for (const option of GIT_GLOBAL_OPTIONS_ALLOWED) {
      expect(GIT_FORBIDDEN_OPTIONS).not.toContain(option);
      expect(option.includes("=")).toBe(false);
    }
    expect(GIT_GLOBAL_OPTIONS_ALLOWED.has("--no-pager")).toBe(true);
    for (const option of ["-c", "-C", "-p", "--paginate", "--help", "--config-env"]) {
      expect(GIT_GLOBAL_OPTIONS_ALLOWED.has(option)).toBe(false);
    }
  });

  it("still allows -p after the subcommand, where it is the harmless patch switch", () => {
    expect(isTerminalCommandAllowed("git", ["log", "-p"]).allowed).toBe(true);
    expect(isTerminalCommandAllowed("git", ["diff", "-p"]).allowed).toBe(true);
    expect(isTerminalCommandAllowed("git", ["show", "-p", "HEAD"]).allowed).toBe(true);
  });

  it.each([
    ["log", "--help"],
    ["status", "--help"],
    ["--no-pager", "log", "--help"],
    ["--help", "log"],
    ["log", "--hel"],
  ] as const)("refuses git %s: --help starts the man viewer", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
  });
});

// ─── Git options that read or write a caller-named file ─────────────────────────────────────────

describe("isTerminalCommandAllowed — git options that touch a caller-named file", () => {
  it.each([
    ["ls-files", "-i", "-o", "--exclude-from=/etc/passwd"],
    ["ls-files", "--exclude-from", "/etc/passwd"],
    ["ls-files", "--exclude-f=/etc/passwd"],
    ["ls-files", "-X/etc/passwd"],
    ["ls-files", "-X", "/etc/passwd"],
    ["ls-files", "-o", "--exclude-per-directory=/etc/x"],
    ["ls-files", "--exclude-per-directory", "x"],
    ["ls-files", "--exclude-per", "x"],
    ["rev-parse", "--resolve-git-dir", "/outside"],
    ["rev-parse", "--resolve-git-dir=/outside"],
    ["cat-file", "--filters", "HEAD:a"],
    ["cat-file", "--filters", "--path=a", "HEAD"],
    ["branch", "--delete-merged=main"],
    ["branch", "--delete-merged", "main"],
    ["branch", "--delete-merg=main"],
    ["branch", "--create-reflog"],
  ] as const)("refuses git %s %s", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
  });

  it.each([
    ["ls-files", "--exclude=*.log"],
    ["ls-files", "-x", "*.log"],
    ["ls-files", "--exclude-standard"],
    ["describe", "--exclude=v1*"],
    ["log", "--exclude=refs/heads/x", "--branches"],
    ["diff", "-X"],
    ["diff", "-Xfiles"],
    ["branch", "--list"],
    ["branch", "--no-edit-description"],
    ["branch", "-a", "-v"],
  ] as const)("still allows git %s %s", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(true);
  });

  // `git rev-parse --exclude=<glob> --all` filters refs; rev-parse has no file-reading option that
  // begins like it and does not abbreviate (probed against git 2.56: `--exclude-from=x` is echoed).
  it("allows the ref pattern --exclude of rev-parse and still refuses its file-reading namesakes", () => {
    const allowed = (args: readonly string[]): boolean =>
      isTerminalCommandAllowed("git", args).allowed;
    expect(allowed(["rev-parse", "--exclude=refs/heads/tmp", "--all"])).toBe(true);
    expect(allowed(["rev-parse", "--exclude-from=/etc/passwd", "--all"])).toBe(false);
    expect(allowed(["rev-parse", "--exclude-f=/etc/passwd", "--all"])).toBe(false);
  });

  // After git's end-of-options marker every token is a pathspec, also one that begins like an
  // option (`git diff -- -Overview.md`).
  it.each([
    ["diff", "--", "-Overview.md"],
    ["diff", "HEAD", "--", "-Overview.md", "-config.md"],
    ["log", "--oneline", "--", "-Overview.md"],
    ["log", "--format=%H", "--", "-Order.md", "--exclude-f"],
  ] as const)("allows git %s %s %s: a pathspec after the marker is no option", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(true);
  });

  // The shared command rule refuses a token that is spelled exactly like a forbidden option in
  // every position, so a file of exactly that name stays unreachable as a pathspec (fail closed).
  it.each([
    ["log", "--format=%H", "--", "--exclude-from"],
    ["show", "HEAD", "--", "-C"],
  ] as const)(
    "refuses git %s %s %s %s: a pathspec spelled exactly like a forbidden option",
    (...args) => {
      expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
    },
  );

  // An option that takes its value from the next token swallows a `--` there (probed:
  // `git ls-files --exclude -- --others` lists untracked files), so the tokens after it are still
  // options and stay refused.
  it.each([
    ["ls-files", "--exclude", "--", "--exclude-from=/etc/passwd"],
    ["ls-files", "-x", "--", "-X/etc/passwd"],
    ["describe", "--match", "--", "--exclude-from=/etc/passwd"],
    ["diff", "-O/outside/order", "--", "a"],
    ["diff", "--unknown-switch", "--", "-O/outside/order"],
  ] as const)("refuses git %s %s %s %s: the marker is not git's end of options", (...args) => {
    expect(isTerminalCommandAllowed("git", args).allowed).toBe(false);
  });

  it("finds the end-of-options marker only where no option can take it as its value", () => {
    expect(gitEndOfOptionsIndex(["diff", "--", "a"])).toBe(1);
    expect(gitEndOfOptionsIndex(["--no-pager", "log", "HEAD", "--", "a"])).toBe(3);
    expect(gitEndOfOptionsIndex(["log", "--format=%H", "--", "a"])).toBe(2);
    expect(gitEndOfOptionsIndex(["log", "-p", "--", "a"])).toBe(2);
    expect(gitEndOfOptionsIndex(["ls-files", "--exclude", "--", "a"])).toBe(-1);
    expect(gitEndOfOptionsIndex(["log", "-n", "--", "a"])).toBe(-1);
    expect(gitEndOfOptionsIndex(["log", "--grep", "--", "--", "a"])).toBe(-1);
    expect(gitEndOfOptionsIndex(["diff", "a"])).toBe(-1);
    expect(gitEndOfOptionsIndex(["--", "diff"])).toBe(-1);
    expect(gitEndOfOptionsIndex([])).toBe(-1);
  });

  it("refuses --exclude where the exact option belongs to no subcommand", () => {
    expect(isTerminalCommandAllowed("git", ["diff", "--exclude=x"]).allowed).toBe(false);
    expect(isTerminalCommandAllowed("git", ["blame", "--exclude", "a"]).allowed).toBe(false);
  });

  it("scopes -X to ls-files, -S to blame and -O to every subcommand", () => {
    expect(GIT_SCOPED_FORBIDDEN_SHORT_FLAGS.get("-X")).toEqual(["ls-files"]);
    expect(GIT_SCOPED_FORBIDDEN_SHORT_FLAGS.get("-S")).toEqual(["blame"]);
    expect(GIT_SCOPED_FORBIDDEN_SHORT_FLAGS.get("-O")).toBe("any");
    expect(GIT_EXACT_SAFE_LONG_FLAGS.get("--exclude")).toEqual(
      new Set(["ls-files", "describe", "log", "show", "rev-parse"]),
    );
  });
});
