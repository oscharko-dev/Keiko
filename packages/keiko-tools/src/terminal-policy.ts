// ADR-0018 D3 — permitted-command policy for the UI terminal tool. A separate, narrower allowlist
// than the harness DEFAULT_COMMAND_RULES so the human-facing terminal cannot widen the agent surface.
// The CommandRule schema (allowedSubcommands / denyFlags / valueFlags) handles the structural
// shape; `isTerminalCommandAllowed` adds a thin Layer-2 pass for flag policies that `CommandRule`
// cannot express (node's positional-arg ban, git branch/remote mutation).
// Pure module: no IO, no spawn, no fs.

import { isCommandAllowed } from "./sandbox.js";
import type { CommandRule } from "./types.js";

const FROZEN_NONE: readonly string[] = Object.freeze([]);

// The one source of truth for what the Git rule forbids. Every other structure below (the rule's
// denyFlags, the exact-match gate, the long-option prefix closure, the glued short-flag check) and
// both policy test files derive from this export; never restate a member elsewhere.
//   - config, cwd, git-dir, namespace and exec-path switches that re-point or reconfigure Git;
//   - options that run another program or a configured filter (`--help` starts the man viewer);
//   - the only option that writes a file named by the caller;
//   - options that make Git read a file named by the caller, which may lie outside the project.
export const GIT_FORBIDDEN_OPTIONS: readonly string[] = Object.freeze([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
  "--ext-diff",
  "--textconv",
  "--filters",
  "--help",
  "--output",
  "--no-index",
  "--contents",
  "--ignore-revs-file",
  "--orderfile",
  "--pathspec-from-file",
  "--exclude-from",
  "--exclude-per-directory",
  "--resolve-git-dir",
]);

// The only options accepted BEFORE the subcommand. Each is a switch without a value that changes
// neither configuration, working directory, pager program, attribute source nor exec path.
// Anything else in front of the subcommand is refused, so no value token of an unknown option can
// ever be mistaken for the subcommand.
export const GIT_GLOBAL_OPTIONS_ALLOWED: ReadonlySet<string> = new Set([
  "--no-pager",
  "-P",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-replace-objects",
  "--version",
]);

// Short options that make Git read a caller-named file, by the subcommands in which they do: the
// diff family's `-O<orderfile>` (any subcommand), blame's `-S <revs-file>` (the diff family's `-S`
// is the harmless pickaxe) and ls-files' `-X <exclude-file>` (the diff family's `-X` is dirstat).
export const GIT_SCOPED_FORBIDDEN_SHORT_FLAGS: ReadonlyMap<string, readonly string[] | "any"> =
  new Map<string, readonly string[] | "any">([
    ["-O", "any"],
    ["-S", Object.freeze(["blame"])],
    ["-X", Object.freeze(["ls-files"])],
  ]);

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
    denyFlags: GIT_FORBIDDEN_OPTIONS,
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
  // Git 2.56 deletes every merged branch whose upstream matches the pattern, and the `=` spelling
  // carries the pattern inside the flag token, so no positional operand gives it away.
  "--delete-merged",
  "--create-reflog",
]);

// The long-form members of GIT_BRANCH_DENY_FLAGS. `git branch` resolves options through git's
// parse_options(), which accepts any unambiguous PREFIX of a long option, so each of these is
// reachable under many spellings (`--unset-upstrea`, `--set-upstream-t=x`, …). Note this is a
// subcommand-level parser behaviour: git's TOP-LEVEL flags (the pre-subcommand allow-list below) do NOT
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
  GIT_FORBIDDEN_OPTIONS.filter((f) => f.startsWith("--")),
);
const GIT_FORBIDDEN_SHORT_FLAGS: readonly string[] = Object.freeze(
  GIT_FORBIDDEN_OPTIONS.filter((f) => !f.startsWith("--")),
);
// `--exclude=<pattern>` is a plain pattern option of ls-files, describe, log, show and rev-parse; it
// merely begins like `--exclude-from`. rev-parse has no file-reading option of that beginning and
// does not abbreviate its options.
export const GIT_EXACT_SAFE_LONG_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["--text", new Set(["diff", "log", "show"])],
  ["--ignore-rev", new Set(["blame"])],
  ["--exclude", new Set(["ls-files", "describe", "log", "show", "rev-parse"])],
]);

export function isExactSafeGitLongFlag(flag: string, subcommand: string | undefined): boolean {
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

function fileReadingGitShortFlag(arg: string, subcommand: string | undefined): string | undefined {
  for (const [flag, scope] of GIT_SCOPED_FORBIDDEN_SHORT_FLAGS) {
    if (!arg.startsWith(flag)) continue;
    if (scope === "any" || (subcommand !== undefined && scope.includes(subcommand))) return flag;
  }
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

// Resolves the git subcommand: the first non-flag token. checkGitGlobalOptions has already refused
// every option in front of it that is not a value-less switch, so no value token can be mistaken
// for the subcommand. Returns undefined when there is none.
function gitSubcommand(args: readonly string[]): string | undefined {
  return args.find((arg) => !arg.startsWith("-"));
}

// Returns the slice of args that appears AFTER the subcommand, or undefined when there is none.
function argsAfterSubcommand(args: readonly string[]): readonly string[] | undefined {
  const index = args.findIndex((arg) => !arg.startsWith("-"));
  return index === -1 ? undefined : args.slice(index + 1);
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
  // `-C<path>` and `-c<name>=<value>` carry their value in the same token, so the short forbidden
  // options match by prefix (the only short options git glues to a value this way).
  if (GIT_FORBIDDEN_SHORT_FLAGS.some((short) => arg.startsWith(short))) {
    return `git: denied global flag ${flag}`;
  }
  const expandsTo = forbiddenGitLongFlag(flag, subcommand);
  if (expandsTo !== undefined) {
    return expandsTo === flag
      ? `git: denied flag ${flag}`
      : `git: denied flag ${flag} (abbreviation of ${expandsTo})`;
  }
  const fileReading = fileReadingGitShortFlag(arg, subcommand);
  return fileReading === undefined ? undefined : `git: denied file-reading flag ${fileReading}`;
}

// Only value-less switches that change nothing about configuration, cwd, pager, attribute source or
// exec path may stand in front of the subcommand; every other token there is refused, in bare,
// `=value` and separate-value spelling alike.
function checkGitGlobalOptions(args: readonly string[]): TerminalCommandDecision {
  for (const arg of args) {
    if (!arg.startsWith("-")) return { allowed: true };
    if (!GIT_GLOBAL_OPTIONS_ALLOWED.has(arg)) {
      const flag = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
      return denied(`git: global option ${flag} is not permitted before the subcommand`);
    }
  }
  return { allowed: true };
}

// Switches that take no value in any admitted subcommand, so a `--` right after one of them cannot
// be that switch's value.
const GIT_VALUELESS_SWITCHES: ReadonlySet<string> = new Set([
  "--oneline",
  "--stat",
  "--name-only",
  "--name-status",
  "--cached",
  "--staged",
  "--patch",
  "-p",
  "--graph",
  "--all",
]);

function cannotTakeNextTokenAsValue(previous: string): boolean {
  if (!previous.startsWith("-")) return true;
  if (previous.startsWith("--") && previous.includes("=")) return true;
  return GIT_VALUELESS_SWITCHES.has(previous);
}

/**
 * The index of git's end-of-options marker in `args`, or -1 when there is none. Every token after
 * it is a pathspec, also one that begins like an option. A `--` counts only as the first one after
 * the subcommand and only where the token before it cannot take it as a value: an option that
 * reads its value from the next token swallows the marker (`git ls-files --exclude -- --others`),
 * and the tokens after it are options again. Any other `--` is not the marker (fail closed).
 */
export function gitEndOfOptionsIndex(args: readonly string[]): number {
  const subcommandIndex = args.findIndex((arg) => !arg.startsWith("-"));
  if (subcommandIndex === -1) return -1;
  const index = args.indexOf("--", subcommandIndex + 1);
  if (index === -1) return -1;
  return cannotTakeNextTokenAsValue(args[index - 1] ?? "-") ? index : -1;
}

function checkGitFlags(args: readonly string[]): TerminalCommandDecision {
  const subcommand = gitSubcommand(args);
  const endOfOptions = gitEndOfOptionsIndex(args);
  for (const arg of endOfOptions === -1 ? args : args.slice(0, endOfOptions)) {
    const reason = deniedGitFlag(arg, subcommand);
    if (reason !== undefined) return denied(reason);
  }
  return { allowed: true };
}

function checkGitSubcommand(args: readonly string[]): TerminalCommandDecision {
  const sub = gitSubcommand(args);
  if (sub === "branch") {
    const rest = argsAfterSubcommand(args) ?? [];
    return checkGitBranch(rest);
  }
  if (sub === "remote") {
    const rest = argsAfterSubcommand(args) ?? [];
    return checkGitRemote(rest);
  }
  return { allowed: true };
}

function checkGit(args: readonly string[]): TerminalCommandDecision {
  const globals = checkGitGlobalOptions(args);
  if (!globals.allowed) return globals;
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
