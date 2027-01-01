import { existsSync, statSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";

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
  shellSegments,
  shellWords,
} from "./opencodeNativeShellPolicy.js";

// Windows has no kernel boundary behind a line that runs without a question (#3897). What runs
// unasked there is therefore listed, never subtracted: a project check, `cd` and a few reading Git
// commands, each with known options only and with operands `read` would not refuse.

/**
 * Only a line cmd, PowerShell and Git Bash read alike is judged at all: letters, digits, blanks and
 * a few marks. A backslash stands only before a name, `^` never before a quote. `%` is left out,
 * since cmd expands `%NAME%` in more forms than a pattern can name.
 */
const PLAIN_LINE = /^(?:[\p{L}\p{M}\p{N} \t._\-/=:,~+"]|\\(?=[\p{L}\p{N}._])|\^(?!"))*$/u;
/** The same for a whole line, which may also join commands. Comments and redirects never pass. */
const PLAIN_CALL = /^(?:[\p{L}\p{M}\p{N} \t\r\n._\-/=:,~+"&|;]|\\(?=[\p{L}\p{N}._])|\^(?!"))*$/u;
/** An empty quote pair, which the shells and the C runtime read differently. */
const REWRITTEN = '""';
/** A word, or a comma part of it (PowerShell passes a list), that names a place elsewhere. */
const LEAVES_REPOSITORY = /(?:^|[,=])(?:[A-Za-z]:|\/|~|\.\.(?:[/,]|$))|\/\.\.(?:[/,]|$)/u;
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

/** What cmd runs for a bare name it finds in the current folder, which it looks in first. */
const EXECUTABLE_ENDINGS = ["com", "exe", "bat", "cmd", "ps1", "vbs", "vbe", "js", "jse"].concat([
  "wsf",
  "wsh",
  "msc",
]);
/** The project's own build wrappers, run from their folder on purpose. */
const PROJECT_WRAPPERS: ReadonlySet<string> = new Set(["gradlew", "mvnw"]);

const GIT_GLOBAL_FLAGS: ReadonlySet<string> = new Set(["--no-optional-locks", "--no-pager", "-P"]);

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
const GIT_NUMERIC_OPTION = /^-[nU]?\d+$/u;
const GIT_VALUE_OPTION =
  /^--(?:abbrev|after|author|before|color|date|decorate|diff-filter|format|grep|max-count|pretty|since|unified|until)=.*$/u;

/** A plain name inside the repository that `read` would not refuse, seen from `base`. */
function readableWord(word: string, root: string, base: string): boolean {
  if (word === GO_EVERY_PACKAGE) return true;
  if (word.startsWith(":") || LEAVES_REPOSITORY.test(word)) return false;
  return word
    .split(",")
    .every((part) => readableName(part.slice(part.lastIndexOf(":") + 1), root, base));
}

function readableName(name: string, root: string, base: string): boolean {
  if (name === "") return true;
  if (windowsAliasingSpelling(name)) return false;
  const path = base === "" ? name : `${base}/${name}`;
  if (isDenied(path) || !pathInsideWorkspace(path, root)) return false;
  const physical = physicalWorkspacePath(path, root);
  return physical.kind === "inside" && !isDenied(physical.relative);
}

function checkWords(args: readonly string[], root: string, base: string): boolean {
  return args.every((word) =>
    word.startsWith("-") ? CHECK_OPTIONS.has(word) : readableWord(word, root, base),
  );
}

/**
 * Outside a repository `git diff` compares any two folders; and with a global option naming a
 * directory or setting, Git reads another configuration than the repository's own.
 */
function gitReads(args: readonly string[], root: string, base: string): boolean {
  const command = gitCommandOf(args, root);
  if (command === undefined || !GIT_REPOSITORY_READS.has(command.subcommand)) return false;
  const globals = args.slice(0, args.length - command.rest.length - 1);
  if (!globals.every((word) => GIT_GLOBAL_FLAGS.has(word))) return false;
  if (!existsSync(join(root, ".git"))) return false;
  return command.rest.every((word) =>
    word.startsWith("-")
      ? GIT_OPTIONS.has(word) || GIT_NUMERIC_OPTION.test(word) || GIT_VALUE_OPTION.test(word)
      : readableWord(word, root, base),
  );
}

/** Git Bash drops the backslash cmd and PowerShell read as a separator: both readings must pass. */
function readableInGitBash(segment: string, root: string, base: string): boolean {
  if (!segment.includes("\\")) return true;
  const words = shellWords(segment.replaceAll("\\", "").replaceAll("^", "")) ?? [];
  return words.slice(1).every((word) => word.startsWith("-") || readableWord(word, root, base));
}

interface Judged {
  readonly program: string;
  readonly args: readonly string[];
}

function judged(segment: string, root: string): (Judged & { readonly line: string }) | undefined {
  if (!PLAIN_LINE.test(segment) || segment.includes(REWRITTEN)) return undefined;
  const line = segment.replaceAll("\\", "/").replaceAll("^", "");
  if (!isVettedCommandSegment(line, root)) return undefined;
  const words = shellWords(line) ?? [];
  const [program, ...args] = invocationTokens(words);
  // A leading assignment or wrapper (`GIT_EXTERNAL_DIFF=x git diff`) is more than the command.
  if (program === undefined || args.length + 1 !== words.length) return undefined;
  // PowerShell splits comma lists into arguments, so an option must be a separate word.
  if (args.some((word) => word.includes(",-") || (word.startsWith("-") && word.includes(","))))
    return undefined;
  return { line, program, args };
}

/** Whether a file in the folder would be run instead of the installed program of that name. */
function shadowed(program: string, root: string, base: string): boolean {
  const name = program.toLowerCase();
  if (PROJECT_WRAPPERS.has(name)) return false;
  const names = EXECUTABLE_ENDINGS.map((ending) => `${name}.${ending}`);
  if (name.includes(".")) names.push(name);
  return names.some((file) => existsSync(join(root, base, file)));
}

/**
 * cmd reads a backslash as a separator, Git Bash drops it, PowerShell and Git Bash keep a caret. A
 * directory change is followed only if no other of these readings names a folder: where one does,
 * a shell would end there, and everything after it would be judged in the wrong place.
 */
function landsElsewhere(segment: string, target: string, root: string, base: string): boolean {
  const written = (shellWords(segment) ?? [])[1] ?? "";
  const readings = [
    written,
    written.replaceAll("\\", ""),
    written.replaceAll("\\", "").replaceAll("^", ""),
  ];
  return readings.some(
    (reading) =>
      reading.replaceAll("\\", "/") !== target &&
      statSync(join(root, base, reading), { throwIfNoEntry: false })?.isDirectory() === true,
  );
}

/** A `cd` that fails leaves the shell where it was, so only a folder that is there is followed. */
function entersFolder(args: readonly string[], root: string, base: string): boolean {
  const [target, ...more] = args;
  if (target === undefined || more.length > 0 || !readableWord(target, root, base)) return false;
  return statSync(join(root, base, target), { throwIfNoEntry: false })?.isDirectory() === true;
}

function segmentRunsUnasked(
  { line, program, args }: Judged & { readonly line: string },
  root: string,
  base: string,
  isProjectCheck: (line: string) => boolean,
): boolean {
  if (program === "cd") return entersFolder(args, root, base);
  if (shadowed(program, root, base)) return false;
  if (program === "git") return gitReads(args, root, base);
  return checkWords(args, root, base) && isProjectCheck(line);
}

/** The working directory of a call, relative to the root; `undefined` when `read` would refuse it. */
function baseOf(directory: string | undefined, root: string): string | undefined {
  if (directory === undefined) return "";
  const base = posix.normalize(relative(root, resolve(root, directory)).replaceAll("\\", "/"));
  if (base === ".") return "";
  return readableWord(base, root, "") ? base : undefined;
}

/**
 * Whether the line a shell call runs, from its working directory, also runs without a question on
 * Windows. The whole line is judged, not the parts the runtime asks about: those leave out `cd`,
 * comments and the directory. Follow a directory change only across a success chain. The shells
 * differ on where pipeline stages and other lists run, so a directory change in those lines asks.
 */
export function isVettedWindowsCall(
  line: string,
  directory: string | undefined,
  root: string,
  isProjectCheck: (line: string) => boolean,
): boolean {
  const start = baseOf(directory, root);
  if (start === undefined || !PLAIN_CALL.test(line)) return false;
  const segments = shellSegments(line);
  const canFollowDirectoryChange = line
    .split("&&")
    .every((part) => part.trim() !== "" && !/[&|;^\r\n]/u.test(part));
  let base = start;
  return (
    segments.length > 0 &&
    segments.every((segment) => {
      const command = judged(segment, root);
      if (command === undefined || !readableInGitBash(segment, root, base)) return false;
      if (!segmentRunsUnasked(command, root, base, isProjectCheck)) return false;
      if (command.program === "cd") {
        if (!canFollowDirectoryChange) return false;
        if (landsElsewhere(segment, command.args[0] ?? "", root, base)) return false;
        base = posix.join(base, command.args[0] ?? "");
      }
      return true;
    })
  );
}
