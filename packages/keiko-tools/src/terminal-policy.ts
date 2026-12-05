// ADR-0018 D3 — permitted-command policy for the UI terminal tool. A separate, narrower allowlist
// than the harness DEFAULT_COMMAND_RULES so the human-facing terminal cannot widen the agent surface.
// The CommandRule schema (allowedSubcommands / denyFlags / valueFlags) handles the structural
// shape; `isTerminalCommandAllowed` adds a thin Layer-2 pass for flag policies that `CommandRule`
// cannot express (node's positional-arg ban, git branch/remote mutation).
// Pure module: no IO, no spawn, no fs.

import { isCommandAllowed } from "./sandbox.js";
import type { CommandRule } from "./types.js";

const FROZEN_NONE: readonly string[] = Object.freeze([]);

// Read-only inspection commands. Each rule is conservative: omitted subcommands are denied by the
// allowlist mode; the only flag policy expressed here is what CommandRule already supports.
export const TERMINAL_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  { executable: "ls" },
  { executable: "cat" },
  { executable: "head" },
  { executable: "tail" },
  { executable: "wc", denyFlags: Object.freeze(["--files0-from"]) },
  { executable: "grep" },
  { executable: "pwd" },
  { executable: "echo" },
  {
    executable: "find",
    denyFlags: Object.freeze([
      "-exec",
      "-execdir",
      "-ok",
      "-okdir",
      "-delete",
      "-fprint",
      "-fprint0",
      "-fprintf",
      "-fls",
      "-files0-from",
    ]),
  },
  {
    executable: "tree",
    denyFlags: Object.freeze(["-o", "--output"]),
  },
  // node: only --version/-v allowed. Enforced positionally in Layer 2 (a per-arg policy is not
  // expressible in CommandRule).
  { executable: "node" },
  {
    executable: "npm",
    allowedSubcommands: Object.freeze(["ls", "list", "help"]),
    denyFlags: Object.freeze(["-c", "--call", "--prefix", "--global", "-g", "--location"]),
  },
  {
    executable: "git",
    allowedSubcommands: Object.freeze([
      "status",
      "diff",
      "log",
      "show",
      "rev-parse",
      "ls-files",
      "describe",
      "blame",
      "cat-file",
      "branch",
      "remote",
    ]),
    valueFlags: Object.freeze([
      "-C",
      "-c",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--exec-path",
    ]),
    denyFlags: Object.freeze([
      "-C",
      "-c",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--exec-path",
      "--ext-diff",
      "--textconv",
      "--output",
      "--no-index",
      "--contents",
      "--ignore-revs-file",
      "--orderfile",
      "--pathspec-from-file",
    ]),
  },
]);

// Flags that delete, write, or execute via find. Any of these anywhere in args denies.
const FIND_DENY_FLAGS: ReadonlySet<string> = new Set([
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-delete",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
  "-files0-from",
]);

const TREE_DENY_FLAGS: ReadonlySet<string> = new Set(["-o", "--output"]);

// Only --version and -v are accepted for node. Every other positional or flag is denied.
const NODE_ALLOWED_ARGS: ReadonlySet<string> = new Set(["--version", "-v"]);

// Branch mutation flags (A2). Scoped to `git branch` only — these deny branch creation, deletion,
// copy, rename, and force operations. `-c`/`-C` are included here because for `branch` they mean
// copy, not the git-global config flag (which is caught by A5 before we reach here).
const GIT_BRANCH_DENY_FLAGS: ReadonlySet<string> = new Set([
  "-D",
  "-d",
  "-m",
  "-M",
  "--delete",
  "-c",
  "-C",
  "-f",
  "--copy",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
]);

// The long-form members of GIT_BRANCH_DENY_FLAGS. `git branch` resolves options through git's
// parse_options(), which accepts any unambiguous PREFIX of a long option, so each of these is
// reachable under many spellings (`--unset-upstrea`, `--set-upstream-t=x`, …). Note this is a
// subcommand-level parser behaviour: git's TOP-LEVEL flags (GIT_GLOBAL_DENY_FLAGS below) do NOT
// abbreviate, which is why only the branch deny set needs prefix treatment. (KEIKO-0496.)
const GIT_BRANCH_DENY_LONG_FLAGS: readonly string[] = Object.freeze(
  [...GIT_BRANCH_DENY_FLAGS].filter((f) => f.startsWith("--")),
);

// Returns the denied long flag that `flag` is an abbreviation of, or undefined. `--` alone is not
// an abbreviation of anything; the exact-match case is handled by the caller before this runs.
function abbreviatedBranchDenyFlag(flag: string): string | undefined {
  if (!flag.startsWith("--") || flag.length <= 2) return undefined;
  return GIT_BRANCH_DENY_LONG_FLAGS.find((denied) => denied.startsWith(flag));
}

// Global git flags that modify git's own config, working-tree, cwd, or execution path (A5 /
// ADR-0018 S-H2). These are checked BEFORE subcommand resolution so they cannot be smuggled via a
// value-flag value that happens to look like a subcommand.
const GIT_GLOBAL_DENY_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

const GIT_UNSAFE_FLAGS: ReadonlySet<string> = new Set([
  "--ext-diff",
  "--textconv",
  "--output",
  "--no-index",
  "--contents",
  // Options that make git read a file named by the caller, which may lie outside the project; a
  // malformed file is echoed in git's error text.
  "--ignore-revs-file",
  "--orderfile",
  "--pathspec-from-file",
]);

// Every git subcommand parses its options with git's parse_options(), which accepts any
// unambiguous PREFIX of a long option (`git blame --cont=<file>` is `--contents=<file>`; `git
// cat-file --textc` is `--textconv`). Exact-spelling membership alone therefore leaves each
// forbidden long option reachable. The policy is deny-closure: a long flag that equals, or is a
// proper prefix of, ANY forbidden long flag is refused, in every position and for every subcommand,
// whether or not this git build would resolve it (ambiguity is an error in git; refusing is safe).
// The only carve-out is an exact git option that merely begins like a forbidden one: git resolves an
// exact name before any prefix match, so `--text` (`-a`) is not an abbreviation of `--textconv`.
// The carve-out holds only for the subcommands that own that exact option: `git cat-file` has no
// `--text`, so there the same spelling IS an abbreviation of `--textconv`.
const GIT_FORBIDDEN_LONG_FLAGS: readonly string[] = Object.freeze(
  [...GIT_GLOBAL_DENY_FLAGS, ...GIT_UNSAFE_FLAGS].filter((f) => f.startsWith("--")),
);
const GIT_EXACT_SAFE_LONG_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["--text", new Set(["diff", "log", "show"])],
  ["--ignore-rev", new Set(["blame"])],
]);

function isExactSafeGitLongFlag(flag: string, subcommand: string | undefined): boolean {
  return subcommand !== undefined && GIT_EXACT_SAFE_LONG_FLAGS.get(flag)?.has(subcommand) === true;
}

// Returns the forbidden long flag `flag` is, or abbreviates, or undefined. `--` alone is the
// end-of-options marker, not an abbreviation of anything.
function forbiddenGitLongFlag(flag: string, subcommand: string | undefined): string | undefined {
  if (!flag.startsWith("--") || flag.length <= 2 || isExactSafeGitLongFlag(flag, subcommand)) {
    return undefined;
  }
  return GIT_FORBIDDEN_LONG_FLAGS.find((forbidden) => forbidden.startsWith(flag));
}

// Short options that make git read a caller-named file: the diff family's `-O<orderfile>` and
// blame's `-S <revs-file>` (in the diff family `-S` is the harmless pickaxe).
function fileReadingGitShortFlag(arg: string, subcommand: string | undefined): string | undefined {
  if (arg.startsWith("-O")) return "-O";
  if (subcommand === "blame" && arg.startsWith("-S")) return "-S";
  return undefined;
}

export interface TerminalCommandDecision {
  readonly allowed: boolean;
  readonly reason?: string | undefined;
}

function denied(reason: string): TerminalCommandDecision {
  return { allowed: false, reason };
}

function checkFind(args: readonly string[]): TerminalCommandDecision {
  for (const arg of args) {
    if (FIND_DENY_FLAGS.has(arg)) {
      return denied(`find: denied flag ${arg}`);
    }
  }
  return { allowed: true };
}

function checkTree(args: readonly string[]): TerminalCommandDecision {
  for (const arg of args) {
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (TREE_DENY_FLAGS.has(flag) || arg.startsWith("-o")) {
      return denied(`tree: denied write flag ${flag}`);
    }
  }
  return { allowed: true };
}

function checkNode(args: readonly string[]): TerminalCommandDecision {
  for (const arg of args) {
    if (!NODE_ALLOWED_ARGS.has(arg)) {
      return denied("node: only --version/-v is permitted");
    }
  }
  return { allowed: true };
}

// Shared value-flags used by gitSubcommand and argsAfterSubcommand. Kept as a module-level
// constant (not re-created per call) so the hot-path doesn't allocate on every invocation.
const GIT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

// Resolves the git subcommand (first non-flag arg, skipping value-flag pairs). Returns undefined
// when the subcommand can't be determined — the caller treats that as not-a-mutation.
function gitSubcommand(args: readonly string[]): string | undefined {
  let skipNext = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (!arg.startsWith("-")) {
      return arg;
    }
    if (!arg.includes("=") && GIT_VALUE_FLAGS.has(arg)) {
      skipNext = true;
    }
  }
  return undefined;
}

// Returns the slice of args that appears AFTER the first token equal to `subcommand`, skipping
// value-flag pairs using the same walk as gitSubcommand. Returns undefined when not found.
function argsAfterSubcommand(
  args: readonly string[],
  subcommand: string,
): readonly string[] | undefined {
  // Convert to a mutable array for indexed access so we can use a for...of without a C-style loop
  // (avoids noUncheckedIndexedAccess while remaining tsc-clean under no-non-null-assertion).
  const arr = Array.from(args);
  let skipNext = false;
  for (const [i, arg] of arr.entries()) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === subcommand) {
      return args.slice(i + 1);
    }
    if (arg.startsWith("-") && !arg.includes("=") && GIT_VALUE_FLAGS.has(arg)) {
      skipNext = true;
    }
  }
  return undefined;
}

// A2 — After resolving the `branch` subcommand, walk the remaining args. Any non-flag positional
// (a branch name operand) denies creation/switching. Deny all known mutation flags.
function checkGitBranch(argsAfterBranch: readonly string[]): TerminalCommandDecision {
  for (const arg of argsAfterBranch) {
    const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    if (GIT_BRANCH_DENY_FLAGS.has(flag)) {
      return denied(`git branch: denied mutation flag ${flag}`);
    }
    // KEIKO-0496: `git branch` parses its options with git's parse_options(), which accepts any
    // UNAMBIGUOUS PREFIX of a long option. `--set-upstream-t=origin/main` and `--unset-upstrea`
    // are both accepted by real git and both mutate .git/config upstream tracking, yet neither is
    // an exact member of the deny set above. Exact-matching alone therefore leaves the read-only
    // contract bypassable. Deny any long flag that is a prefix of a denied long form.
    const abbreviated = abbreviatedBranchDenyFlag(flag);
    if (abbreviated !== undefined) {
      return denied(`git branch: denied mutation flag ${flag} (abbreviation of ${abbreviated})`);
    }
    // KEIKO-0496: `git branch -uorigin/main` parses identically to `--set-upstream-to=origin/main`
    // (short flag with value concatenated, no `=`). The literal token is `-uorigin/main`, which
    // is neither the bare `-u`/`-U` nor a positional, so it slipped past both checks and mutated
    // .git/config upstream-tracking through a supposedly read-only inspection tool. Mirror
    // deniedGitFlag's `arg.startsWith("-C")` pattern to cover both the lowercase and uppercase
    // forms (git allows either).
    if ((arg.startsWith("-u") || arg.startsWith("-U")) && arg.length > 2) {
      return denied(`git branch: denied mutation flag ${flag} (concatenated -u<upstream>)`);
    }
    if (!arg.startsWith("-")) {
      // A bare positional after `branch` is a branch name operand — implies creation or mutation.
      return denied("git branch: positional operand denied (read-only listing only)");
    }
  }
  return { allowed: true };
}

// A1 — After resolving the `remote` subcommand, walk the remaining args. No non-flag positional is
// allowed: `show`, `update`, and `prune` can contact remotes, while add/rm/rename/set-url mutate
// config. `git remote` and `git remote -v` remain local read-only inspection.
function checkGitRemote(argsAfterRemote: readonly string[]): TerminalCommandDecision {
  for (const arg of argsAfterRemote) {
    if (arg.startsWith("-")) {
      // Pure flag (e.g. -v / --verbose) — already covered by the CommandRule valueFlags/denyFlags
      // at Layer 1, but we allow flags through here to avoid double-denying them.
      continue;
    }
    return denied(`git remote: subcommand "${arg}" is denied (read-only: use flags only)`);
  }
  return { allowed: true };
}

function deniedGitFlag(arg: string, subcommand: string | undefined): string | undefined {
  const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
  // A5 — Deny global config/env-injection and cwd-shifting flags before resolving the subcommand.
  if (
    GIT_GLOBAL_DENY_FLAGS.has(flag) ||
    arg.startsWith("-C") ||
    (arg.startsWith("-c") && !arg.startsWith("--"))
  ) {
    return `git: denied global flag ${flag}`;
  }
  if (GIT_UNSAFE_FLAGS.has(flag)) {
    return `git: denied unsafe flag ${flag}`;
  }
  const expandsTo = forbiddenGitLongFlag(flag, subcommand);
  if (expandsTo !== undefined) {
    return `git: denied flag ${flag} (abbreviation of ${expandsTo})`;
  }
  const fileReading = fileReadingGitShortFlag(arg, subcommand);
  return fileReading === undefined ? undefined : `git: denied file-reading flag ${fileReading}`;
}

function checkGitFlags(args: readonly string[]): TerminalCommandDecision {
  const subcommand = gitSubcommand(args);
  for (const arg of args) {
    const reason = deniedGitFlag(arg, subcommand);
    if (reason !== undefined) return denied(reason);
  }
  return { allowed: true };
}

function checkGitSubcommand(args: readonly string[]): TerminalCommandDecision {
  const sub = gitSubcommand(args);
  if (sub === "branch") {
    const rest = argsAfterSubcommand(args, "branch") ?? [];
    return checkGitBranch(rest);
  }
  if (sub === "remote") {
    const rest = argsAfterSubcommand(args, "remote") ?? [];
    return checkGitRemote(rest);
  }
  return { allowed: true };
}

function checkGit(args: readonly string[]): TerminalCommandDecision {
  const flags = checkGitFlags(args);
  if (!flags.allowed) return flags;
  return checkGitSubcommand(args);
}

// Pure deny-by-default decision for a terminal command. Layer 1 is the shared `isCommandAllowed`
// (validates the executable and applies CommandRule's subcommand allowlist/denyFlags/valueFlags).
// Layer 2 here adds the per-command flag policies that CommandRule cannot express (find / tree /
// node / git branch and remote mutation flags).
export function isTerminalCommandAllowed(
  command: string,
  args: readonly string[],
): TerminalCommandDecision {
  const layer1 = isCommandAllowed(TERMINAL_COMMAND_RULES, command, args);
  if (!layer1.allowed) {
    return { allowed: false, reason: layer1.reason };
  }
  if (command === "find") {
    return checkFind(args);
  }
  if (command === "tree") {
    return checkTree(args);
  }
  if (command === "node") {
    return checkNode(args);
  }
  if (command === "git") {
    return checkGit(args);
  }
  return { allowed: true };
}

// Re-export so callers don't have to import from sandbox.ts directly.
export { FROZEN_NONE as TERMINAL_NO_FLAGS };
