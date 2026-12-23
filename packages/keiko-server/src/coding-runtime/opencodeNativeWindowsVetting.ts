import { isDenied } from "@oscharko-dev/keiko-workspace";

import {
  pathInsideWorkspace,
  physicalWorkspacePath,
  windowsAliasingSpelling,
} from "./opencodeNativePaths.js";
import {
  gitCommandOf,
  invocationTokens,
  isVettedCommandSegment,
  shellWords,
} from "./opencodeNativeShellPolicy.js";

// Windows has no kernel boundary behind a line that runs without a question (#3897). What runs
// unasked there is therefore listed, never subtracted: a project check, `cd` and a few reading Git
// commands, each with known options only and with operands `read` would not refuse.

/**
 * What cmd or PowerShell reads differently than the words say: `%VAR%`, `!VAR!`, groups and
 * expansions, a backtick, single quotes (cmd keeps them) and typographic quotes or dashes.
 */
const SHELL_REWRITES = /%[^%\s]+%|[!'()${}@`\u2012-\u2015\u2018-\u201f]/u;
/** A word, or a comma part of it (PowerShell passes a list), that names a place elsewhere. */
const LEAVES_REPOSITORY = /(?:^|[,=])(?:[A-Za-z]:|\/|~|\.\.(?:[/,]|$))|\/\.\.(?:[/,]|$)/u;
/** A wildcard can match a protected name the word itself does not show. */
const WILDCARD = /[*?[\]]/u;
/** Go's "every package below here". */
const GO_EVERY_PACKAGE = "./...";

const CHECK_OPTIONS: ReadonlySet<string> = new Set([
  "--",
  "--batch-mode",
  "--if-present",
  "--no-install",
  "--noEmit",
  "--quiet",
  "--run",
  "--silent",
  "--test",
  "-B",
  "-m",
  "-q",
]);

/** `status` to `branch` read the repository itself; configuration, remotes and `grep` ask. */
const GIT_REPOSITORY_READS: ReadonlySet<string> = new Set([
  "blame",
  "branch",
  "describe",
  "diff",
  "log",
  "ls-files",
  "rev-parse",
  "shortlog",
  "show",
  "status",
]);

/** Exact spellings only: Git also accepts abbreviations and letter clusters of other options. */
const GIT_OPTIONS: ReadonlySet<string> = new Set([
  "--",
  "--abbrev-commit",
  "--abbrev-ref",
  "--all",
  "--branch",
  "--cached",
  "--decorate",
  "--exclude-standard",
  "--first-parent",
  "--follow",
  "--graph",
  "--ignore-all-space",
  "--is-inside-work-tree",
  "--list",
  "--merges",
  "--name-only",
  "--name-status",
  "--no-color",
  "--no-ext-diff",
  "--no-merges",
  "--no-patch",
  "--no-textconv",
  "--numstat",
  "--oneline",
  "--others",
  "--patch",
  "--porcelain",
  "--reverse",
  "--short",
  "--shortstat",
  "--show-current",
  "--show-toplevel",
  "--staged",
  "--stat",
  "--symbolic-full-name",
  "--verify",
  "--word-diff",
  "-L",
  "-a",
  "-b",
  "-n",
  "-p",
  "-r",
  "-s",
  "-u",
  "-v",
  "-vv",
  "-w",
]);
/** Options whose value is a number, a date, a pattern or a format, never a file to read. */
const GIT_VALUE_OPTION =
  /^(?:-(?:[nU])?\d+|--(?:abbrev|after|author|before|color|date|decorate|diff-filter|format|grep|max-count|pretty|since|unified|until)=.*)$/u;

/** A plain name inside the repository that `read` would not refuse. */
function readableWord(word: string, root: string): boolean {
  if (word === GO_EVERY_PACKAGE) return true;
  if (word.startsWith(":") || WILDCARD.test(word) || LEAVES_REPOSITORY.test(word)) return false;
  return word.split(",").every((part) => readableName(part.slice(part.lastIndexOf(":") + 1), root));
}

function readableName(name: string, root: string): boolean {
  if (name === "") return true;
  if (windowsAliasingSpelling(name) || isDenied(name)) return false;
  if (!pathInsideWorkspace(name, root)) return false;
  const physical = physicalWorkspacePath(name, root);
  return physical.kind === "inside" && !isDenied(physical.relative);
}

function checkWords(args: readonly string[], root: string): boolean {
  return args.every((word) =>
    word.startsWith("-") ? CHECK_OPTIONS.has(word) : readableWord(word, root),
  );
}

function gitReads(args: readonly string[], root: string): boolean {
  const command = gitCommandOf(args, root);
  if (command === undefined || !GIT_REPOSITORY_READS.has(command.subcommand)) return false;
  const globals = args.slice(0, args.length - command.rest.length - 1);
  if (!globals.every((word) => word.startsWith("-") || readableWord(word, root))) return false;
  return command.rest.every((word) =>
    word.startsWith("-")
      ? GIT_OPTIONS.has(word) || GIT_VALUE_OPTION.test(word)
      : readableWord(word, root),
  );
}

/**
 * Whether one simple command also runs without a question on Windows. The line is read the way
 * cmd and PowerShell do, where `\` separates a path and `^` is dropped; whatever stays unsure asks.
 */
export function isVettedWindowsSegment(
  segment: string,
  root: string,
  isProjectCheck: (line: string) => boolean,
): boolean {
  const line = segment.replaceAll("\\", "/").replaceAll("^", "");
  if (SHELL_REWRITES.test(line) || !isVettedCommandSegment(line, root)) return false;
  const words = shellWords(line) ?? [];
  const [program, ...args] = invocationTokens(words);
  // A leading assignment or wrapper (`GIT_EXTERNAL_DIFF=x git diff`) is more than the command.
  if (program === undefined || args.length + 1 !== words.length) return false;
  if (program === "git") return gitReads(args, root);
  if (program === "cd") return args.every((word) => readableWord(word, root));
  return checkWords(args, root) && isProjectCheck(line);
}
