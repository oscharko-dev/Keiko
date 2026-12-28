// The package scripts a command text runs, and the package folder each runs in. One reader for a
// check line of the shell and for the body of a script, so both follow the same rule: a folder or a
// script this reader does not resolve with certainty is unknown. It is never guessed to be the
// package the text stands in.

import { isAbsolute, relative, resolve, sep } from "node:path";

/** One package script a check ran. */
export interface PackageScriptRun {
  /** Workspace-relative folder it ran in, "" for the root; undefined when that is not known. */
  readonly folder: string | undefined;
  /** Its name. One or two `*` at the end stand for every name that goes on without or with a `:`. */
  readonly script: string;
  readonly mainOnly?: true;
  readonly ifPresent?: true;
  /** The command names this script but a shell branch may skip it. */
  readonly conditional?: true;
  /** Implicit pre/post phases depend on package-manager settings outside the command text. */
  readonly conditionalLifecycle?: true;
}

/** Stands for calls this reader cannot name. */
export const UNKNOWN_RUN: PackageScriptRun = Object.freeze({ folder: undefined, script: "" });

type Folder = string | undefined;

// Delimiters end a word, except inside a quoted or escaped part.
const SHELL_DELIMITER = /([;&|\n]+|[()])|[^\S\n]+/uy;
const QUOTED = /"((?:[^"\\]|\\[\s\S])*)"|'([^']*)'/gu;
const QUOTED_PART = new RegExp(QUOTED.source, "uy");
// An unclosed quote or escape stays in the word, which is then unresolved.
const WORD_PART = /[^\s;&|()"'\\]+|\\[\s\S]|["'\\]/uy;
const UNRESOLVED_FOLDER_START = /^(?:$|[-~])/u;
const UNRESOLVED_FOLDER_CHAR = /[\\$%`*?{}[\]!^"']/u;
const RESOLVED_SCRIPT = /^[^\s/\\$%`*?{}[\]!^"'()<>][^\s\\$%`*?{}[\]!^"'()<>]*\*{0,2}$/u;
const COMPOUND_COMMANDS: ReadonlySet<string> = new Set([
  "{",
  "}",
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "while",
  "until",
  "for",
  "select",
  "case",
  "esac",
  "do",
  "done",
  "function",
]);

/**
 * A Windows command line ends at 8,191 characters, and the scripts people write are far shorter. This
 * reader runs in the server's one thread and goes back over parts of a text, so it reads no more.
 */
const MAX_TEXT_CHARS = 8_192;

interface ShellCommand {
  readonly words: readonly string[];
  readonly operator: string;
}

function unsupportedShellCommand(words: readonly string[], operator: string): boolean {
  return COMPOUND_COMMANDS.has(words[0] ?? "") || (operator === "(" && words.length > 0);
}

function shellWordEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length) {
    QUOTED_PART.lastIndex = end;
    WORD_PART.lastIndex = end;
    const part = QUOTED_PART.exec(text) ?? WORD_PART.exec(text);
    if (part === null) break;
    end += part[0].length;
  }
  return end;
}

function shellCommands(text: string): readonly ShellCommand[] | undefined {
  const commands: ShellCommand[] = [];
  let words: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    SHELL_DELIMITER.lastIndex = cursor;
    const delimiter = SHELL_DELIMITER.exec(text);
    if (delimiter === null) {
      const end = shellWordEnd(text, cursor);
      const word = text.slice(cursor, end);
      cursor = end;
      if (word.startsWith("#") || word.replace(QUOTED, "").includes("<<")) return undefined;
      words.push(word.replace(QUOTED, (_, double?: string, single?: string) => double ?? single ?? "")); // prettier-ignore
      continue;
    }
    cursor = SHELL_DELIMITER.lastIndex;
    const operator = delimiter[1];
    if (operator === undefined) continue;
    // A line may end behind `&&` or `||`: the branch goes on in the next one.
    if (words.length === 0 && operator.trim() === "") continue;
    if (unsupportedShellCommand(words, operator)) return undefined;
    commands.push({ words, operator });
    words = [];
  }
  if (unsupportedShellCommand(words, "")) return undefined;
  return [...commands, { words, operator: "" }];
}

interface ShellCursor {
  folder: Folder;
  reachable: boolean;
  before: string;
  directoryChain: boolean;
}

type SubshellStart = Pick<ShellCursor, "folder" | "reachable">;

function commandIsAttributable(cursor: ShellCursor): boolean {
  return (
    cursor.reachable &&
    (cursor.before === "&&" ? cursor.directoryChain : PLAIN_SEQUENCE.has(cursor.before))
  );
}

function advanceShell(
  cursor: ShellCursor,
  outer: SubshellStart[],
  { words, operator }: ShellCommand,
  root: string,
  reached: boolean,
): void {
  const after = operator.trim();
  cursor.folder = folderAfter(words, root, cursor.folder, reached, after);
  cursor.directoryChain = reached && words[0] === "cd" && words.length === 2;
  cursor.before = after;
  if (operator === "(") {
    outer.push({ folder: cursor.folder, reachable: cursor.reachable });
    cursor.reachable = reached;
  } else if (operator === ")") {
    const enclosing = outer.pop();
    cursor.folder = enclosing?.folder;
    cursor.reachable = enclosing?.reachable === true;
  }
}

/**
 * The scripts `text` runs when it starts in the folder `start` of the workspace `root`, in order.
 * A command in quotes (`sh -c "…"`, `concurrently "…"`) is read as a text of its own. Text that looks
 * like a command but is handed on as an argument (`npm test -- -t "npm run lint"`) is unknown.
 * So is every call of a text or a command that is above the bounds of this reader.
 */
export function packageScriptCalls(
  text: string,
  root: string,
  start: Folder,
): readonly PackageScriptRun[] {
  if (text.length > MAX_TEXT_CHARS) return [UNKNOWN_RUN];
  const commands = shellCommands(text);
  if (commands === undefined) return [UNKNOWN_RUN];
  const runs: PackageScriptRun[] = [];
  const outer: SubshellStart[] = [];
  const cursor: ShellCursor = {
    folder: folderAt(root, "", start === "" ? "." : start),
    reachable: true,
    before: "",
    directoryChain: false,
  };
  for (const command of commands) {
    const reached = commandIsAttributable(cursor);
    const calls = commandCalls(command.words, text, root, cursor.folder);
    runs.push(...(reached ? calls : conditionalScriptRuns(calls)));
    advanceShell(cursor, outer, command, root, reached);
  }
  return runs;
}

/** No system takes a longer path; a text that keeps adding folders is not followed further. */
const MAX_FOLDER_CHARS = 4_096;

function folderAt(root: string, folder: Folder, path: Folder): Folder {
  if (folder === undefined || path === undefined) return undefined;
  if (UNRESOLVED_FOLDER_START.test(path) || UNRESOLVED_FOLDER_CHAR.test(path)) return undefined;
  const below = relative(root, resolve(root, folder, path))
    .split(sep)
    .join("/");
  if (below === ".." || below.startsWith("../") || isAbsolute(below)) return undefined;
  return below.length > MAX_FOLDER_CHARS ? undefined : below;
}

const FOLDER_COMMANDS: ReadonlySet<string> = new Set(["cd", "chdir", "pushd", "popd"]);
/** Operators beside which a `cd` surely ran, in this shell and not in one of its own. */
const PLAIN_SEQUENCE: ReadonlySet<string> = new Set(["", ";", "&&", "(", ")"]);

function folderAfter(
  words: readonly string[],
  root: string,
  folder: Folder,
  reached: boolean,
  after: string,
): Folder {
  if (!words.some((word) => FOLDER_COMMANDS.has(word))) return folder;
  const plain = reached && PLAIN_SEQUENCE.has(after);
  return plain && words[0] === "cd" && words.length === 2
    ? folderAt(root, folder, words[1])
    : undefined;
}

const PROGRAM = /(?:^|[./]bin\/)([\w-]+)(?:\.(?:cmd|exe))?$/iu;
const MANAGERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);
const SCRIPT_LISTS: ReadonlySet<string> = new Set([
  "npm-run-all",
  "npm-run-all2",
  "run-s",
  "run-p",
]);
/** Programs that run the scripts of other packages, which they choose themselves. */
const PACKAGE_CHOOSERS: ReadonlySet<string> = new Set(["lerna", "nx", "turbo"]);
/** `concurrently "npm:lint"` calls a script without naming a program of its own. */
const SCRIPT_SHORTHAND = /^(?:npm|pnpm|yarn|bun|node):(.+)$/u;
/** In front of the program: a launcher or an environment that places it in another package. */
const PLACED_ELSEWHERE =
  /^(?:-C|--chdir|--prefix|--cwd|-w|--workspaces?)(?:=|$)|^npm_config_(?:prefix|workspaces?)=/iu;

/** Their words are text, not calls. */
const PRINTERS: ReadonlySet<string> = new Set(["echo", "printf"]);
/** Words one command may have, times those of them that read the others: `npm`, `--run`, a quoted text. */
const MAX_COMMAND_READS = 4_096;

function commandCalls(
  words: readonly string[],
  text: string,
  root: string,
  start: Folder,
): readonly PackageScriptRun[] {
  if (words.length === 0) return [];
  if (hidesCalls(words)) return [UNKNOWN_RUN];
  if (PRINTERS.has(words[0] ?? "")) return [];
  if (words.length * words.filter(readsOthers).length > MAX_COMMAND_READS) return [UNKNOWN_RUN];
  const end = handedOnFrom(words);
  const handedOn = commandCalls(words.slice(end + 1), text, root, start);
  return [...ownCalls(words.slice(0, end), text, root, start), ...unsure(handedOn)];
}

/** A word that is one variable and nothing else; behind a folder it still names its program. */
const VARIABLE_WORD = /^(?:\$\{[^}]*\}|\$\w+|%\w+%)$/u;
/** Commands that run a program named further on in their words. */
const COMMAND_WRAPPERS: ReadonlySet<string> = new Set(
  "! command cross-env env exec nice nohup npx sudo time timeout xargs".split(" "),
);

/** Whether a variable stands where the program does. */
function variableProgram(words: readonly string[]): boolean {
  const command = words[commandStart(words)] ?? "";
  const candidates = COMMAND_WRAPPERS.has(command) ? words : [command];
  return candidates.some((word) => VARIABLE_WORD.test(word));
}

/** Whether these words may run a script that this reader cannot name. */
function hidesCalls(words: readonly string[]): boolean {
  // A substitution runs before its command does, also before one that only prints.
  if (words.some((word) => word.includes("`"))) return true;
  if (PRINTERS.has(words[0] ?? "")) return words.some((word) => word.includes("$("));
  return variableProgram(words) || words.some((word) => word.includes("npm_execpath"));
}

function readsOthers(word: string): boolean {
  return word === "--run" || /\s/u.test(word) || isScriptProgram(programOf(word));
}

/** Where the `--` stands behind which a script call hands the words on to its script. */
function handedOnFrom(words: readonly string[]): number {
  const call = words.findIndex((word, index) => {
    const program = programOf(word);
    return MANAGERS.has(program) && scriptsNamed(words, index, program).length > 0;
  });
  const separator = call === -1 ? -1 : words.indexOf("--", call);
  return separator === -1 ? words.length : separator;
}

function unsure(runs: readonly PackageScriptRun[]): readonly PackageScriptRun[] {
  return runs.length === 0 ? [] : [UNKNOWN_RUN];
}

export function conditionalScriptRuns(
  runs: readonly PackageScriptRun[],
): readonly PackageScriptRun[] {
  return runs.map((run) => ({ ...run, conditional: true }));
}

function ownCalls(
  words: readonly string[],
  text: string,
  root: string,
  start: Folder,
): readonly PackageScriptRun[] {
  const runs: PackageScriptRun[] = [];
  const folder = placedElsewhere(words) ? undefined : start;
  const command = commandStart(words);
  for (const [index, word] of words.entries()) {
    // A word that is the whole text holds an escaped space and no command.
    if (/\s/u.test(word) && word !== text) {
      const quoted = packageScriptCalls(word, root, folder);
      runs.push(...(runsQuoted(words.slice(0, index)) ? quoted : unsure(quoted)));
    }
    runs.push(...namedCalls(words, command, index, root, folder));
  }
  return runs;
}

function namedCalls(
  words: readonly string[],
  command: number,
  index: number,
  root: string,
  folder: Folder,
): readonly PackageScriptRun[] {
  const word = words[index] ?? "";
  const program = programOf(word);
  if (PACKAGE_CHOOSERS.has(program)) return [UNKNOWN_RUN];
  const scripts = scriptsNamed(words, index, program);
  if (scripts.length === 0) return [];
  if (!isInvocation(words, command, index))
    return unprovenInvocation(words, command, index) ? [UNKNOWN_RUN] : [];
  const args = ownArguments(words, index);
  const home = MANAGERS.has(program) ? managerFolder(program, args, root, folder) : folder;
  const mainOnly =
    nodeRunOption(word) || (program === "npm" && managerFlag(args, "ignore-scripts"));
  const ifPresent = program === "npm" && managerFlag(args, "if-present");
  return scripts.map((script) => scriptRun(home, script, mainOnly, ifPresent));
}

const ENV_ASSIGNMENT = /^[A-Za-z_]\w*=/u;

function commandStart(words: readonly string[]): number {
  return words.findIndex((word) => !ENV_ASSIGNMENT.test(word));
}

type NodeArgumentKind = "options" | "script-arguments" | "unresolved";

const NODE_CONDITION = /^[a-z0-9._:-]+$/iu;
const NODE_ARGUMENT_START: ReadonlySet<string> = new Set(["--", "-"]);
const NODE_CONDITION_OPTIONS: ReadonlySet<string> = new Set(["--conditions", "-C"]);

function nodeIndependentOption(word: string): boolean {
  const condition = /^--conditions=(.+)$/u.exec(word)?.[1];
  return word === "--no-warnings" || (condition !== undefined && NODE_CONDITION.test(condition));
}

function nodeRunPrefix(args: readonly string[]): NodeArgumentKind {
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? "";
    if (NODE_ARGUMENT_START.has(word)) return "script-arguments";
    if (nodeIndependentOption(word)) continue;
    if (NODE_CONDITION_OPTIONS.has(word)) {
      if (!NODE_CONDITION.test(args[index + 1] ?? "")) return "unresolved";
      index += 1;
      continue;
    }
    return word.startsWith("-") ? "unresolved" : "script-arguments";
  }
  return "options";
}

function nodeRunOption(word: string): boolean {
  return word === "--run" || word.startsWith("--run=");
}

function nodeRunInvocation(
  words: readonly string[],
  command: number,
  index: number,
): NodeArgumentKind {
  const prefix = nodeRunPrefix(words.slice(command + 1, index));
  if (prefix !== "options") return prefix;
  const separator = words.indexOf("--", index);
  const firstOption = index + (words[index] === "--run" ? 2 : 1);
  const lastOption = separator === -1 ? undefined : separator;
  return words.slice(firstOption, lastOption).some(nodeRunOption) ? "unresolved" : "options";
}

function unprovenInvocation(words: readonly string[], command: number, index: number): boolean {
  if (programOf(words[command] ?? "") !== "node") return true;
  return (
    nodeRunOption(words[index] ?? "") && nodeRunInvocation(words, command, index) === "unresolved"
  );
}

/** Only an executable word or a supported launcher's first delegated command can name a script. */
function isInvocation(words: readonly string[], command: number, index: number): boolean {
  if (index === command) return true;
  const head = programOf(words[command] ?? "");
  if (head === "npm" && words[command + 1] === "exec") {
    return index === command + (words[command + 2] === "--" ? 3 : 2);
  }
  const invoked = words[index] ?? "";
  if (head === "node" && nodeRunOption(invoked))
    return nodeRunInvocation(words, command, index) === "options";
  return delegatedInvocation(words, command, index, head, invoked);
}

function delegatedInvocation(
  words: readonly string[],
  command: number,
  index: number,
  head: string,
  invoked: string,
): boolean {
  const runner = head === "npx" ? programOf(words[command + 1] ?? "") : head;
  if (QUOTED_RUNNERS.has(runner) && SCRIPT_SHORTHAND.test(invoked)) return true;
  if (index !== command + 1) return false;
  return head === "npx" || (head === "yarn" && SCRIPT_LISTS.has(programOf(invoked)));
}

const SHELLS: ReadonlySet<string> = new Set(["sh", "bash", "dash", "ksh", "zsh", "cmd"]);
const SHELL_COMMAND_OPTION = /^(?:-[a-z]*c|\/c)$/iu;
/** Programs that run each quoted word they are given. */
const QUOTED_RUNNERS: ReadonlySet<string> = new Set([
  "concurrently",
  "conc",
  "cross-env-shell",
  "start-server-and-test",
]);

/** Whether a quoted word behind these words is surely run as a command, and not read as text. */
function runsQuoted(before: readonly string[]): boolean {
  const start = commandStart(before);
  const head = programOf(before[start] ?? "");
  if (SHELLS.has(head)) {
    return before.length === start + 2 && SHELL_COMMAND_OPTION.test(before[start + 1] ?? "");
  }
  const launcher = head === "npx" ? programOf(before[start + 1] ?? "") : head;
  return QUOTED_RUNNERS.has(launcher);
}

function placedElsewhere(words: readonly string[]): boolean {
  const program = words.findIndex((word) => isScriptProgram(programOf(word)));
  return words.slice(0, Math.max(program, 0)).some((word) => PLACED_ELSEWHERE.test(word));
}

function programOf(word: string): string {
  return PROGRAM.exec(word)?.[1]?.toLowerCase() ?? "";
}

function isScriptProgram(program: string): boolean {
  return MANAGERS.has(program) || SCRIPT_LISTS.has(program);
}

function scriptRun(
  folder: Folder,
  script: string,
  mainOnly: boolean,
  ifPresent: boolean,
): PackageScriptRun {
  return {
    script,
    folder: RESOLVED_SCRIPT.test(script) ? folder : undefined,
    ...(mainOnly ? { mainOnly: true } : { conditionalLifecycle: true }),
    ...(ifPresent ? { ifPresent: true } : {}),
  };
}

function managerFlag(args: readonly string[], name: string): boolean {
  let flag: Argument | undefined;
  for (const candidate of readArguments(args, "npm")) {
    if (npmBooleanName(candidate.option) === name) flag = candidate;
  }
  if (flag === undefined) return false;
  const spelling = flag.option.replace(/^--(?:no-)*/u, "");
  const negations = (flag.option.length - spelling.length - 2) / 3;
  if (flag.value !== undefined && flag.value !== "true" && flag.value !== "false")
    return name === "if-present";
  return (flag.value !== "false") !== (negations % 2 !== 0);
}

/** What stands behind the program at `index`; what follows `--` belongs to the script. */
function ownArguments(words: readonly string[], index: number): readonly string[] {
  const separator = words.indexOf("--", index);
  return words.slice(index + 1, separator === -1 ? undefined : separator);
}

/** The scripts the word at `index` calls, as the program it names or as a call of its own. */
function scriptsNamed(words: readonly string[], index: number, program: string): readonly string[] {
  const word = words[index] ?? "";
  const shorthand = SCRIPT_SHORTHAND.exec(word)?.[1];
  // Its `*` stands for any text, a `:` included.
  if (shorthand !== undefined) return [shorthand.replace(/\*$/u, "**")];
  if (nodeRunOption(word)) {
    if (!words.slice(0, index).some((part) => programOf(part) === "node")) return [];
    return word === "--run" ? words.slice(index + 1, index + 2) : [word.slice("--run=".length)];
  }
  if (SCRIPT_LISTS.has(program))
    return ownArguments(words, index)
      .filter((argument) => !argument.startsWith("-"))
      .map((argument) => argument.split(/\s/u, 1)[0] ?? "");
  return MANAGERS.has(program) ? managerScripts(program, ownArguments(words, index)) : [];
}

function managerScripts(program: string, args: readonly string[]): readonly string[] {
  const { words, folders } = managerArguments(program, args);
  const named = calledScript(program, words);
  const doubtful = doubtfulWord(program, args);
  const other = calledScript(
    program,
    words.filter((_, index) => index !== doubtful),
  );
  // Without the doubtful word the rest may be no command at all, which names no script either.
  if (other !== undefined && other !== "" && other !== named) return [""];
  // Where a package is chosen by name, the name can stand where the script would.
  const script = named ?? (folders === undefined ? "" : undefined);
  return script === undefined ? [] : [script];
}

const FOLDER_OPTIONS: ReadonlySet<string> = new Set(["--prefix", "--dir", "--cwd", "-C"]);
const PACKAGE_OPTION =
  /^(?:-w|-ws|-iwr|-r|-F|--workspaces?|--workspace-root|--include-workspace-root|--filter(?:-prod)?|--recursive)$/u;
const PACKAGE_SUBCOMMAND = /^(?:workspaces?|recursive|multi|m)$/u;
const VALUE_OPTIONS: ReadonlySet<string> = new Set([
  "--cache",
  "--registry",
  "--loglevel",
  "--reporter",
  "--script-shell",
  "--userconfig",
]);
/** Long options that take no value, so the word behind them is a word of its own. */
const FLAG_OPTION =
  /^--(?:no-.+|silent|quiet|verbose|if-present|ignore-scripts|foreground-scripts|offline|prefer-offline|yes|force|bun|parallel|stream|aggregate-output)$/u;

function npmBooleanName(option: string): "if-present" | "ignore-scripts" | undefined {
  if (!option.startsWith("--")) return undefined;
  const name = option.replace(/^--(?:no-)*/u, "");
  // npm accepts long-option abbreviations. A prefix can make a script optional, but only
  // an exact ignore-scripts option proves that the implicit lifecycle phases are disabled.
  if (name !== "" && "if-present".startsWith(name)) return "if-present";
  return name === "ignore-scripts" ? name : undefined;
}

interface ManagerArguments {
  readonly words: readonly string[];
  /** The folder options with their values, in order; undefined when a package is chosen otherwise. */
  readonly folders: readonly (string | undefined)[] | undefined;
}

function managerArguments(program: string, args: readonly string[]): ManagerArguments {
  const words: string[] = [];
  const folders: (string | undefined)[] = [];
  for (const { option, value } of readArguments(args, program)) {
    if (option === "") words.push(value ?? "");
    else if (PACKAGE_OPTION.test(option)) return { words, folders: undefined };
    else if (FOLDER_OPTIONS.has(option))
      folders.push(readsOptions(program, words) ? value : undefined);
  }
  const named = program !== "npm" && PACKAGE_SUBCOMMAND.test(words[0] ?? "");
  return { words, folders: named ? undefined : folders };
}

/**
 * Whether the manager still reads its own options behind these words. Behind the script's name only
 * npm does; the others hand them to the script, or not, depending on their version.
 */
function readsOptions(program: string, words: readonly string[]): boolean {
  return program === "npm" || calledScript(program, words) === undefined;
}

interface Argument {
  /** "" for a word that is no option. */
  readonly option: string;
  readonly value: string | undefined;
  /** A word right behind a long option that this reader does not know. */
  readonly behindUnknown: boolean;
}

function managerOptionKind(
  program: string,
  option: string,
  next: string | undefined,
): "value" | "flag" | "unknown" {
  if (FOLDER_OPTIONS.has(option) || VALUE_OPTIONS.has(option)) return "value";
  if (program === "npm" && npmBooleanName(option) !== undefined)
    return next === "true" || next === "false" ? "value" : "flag";
  if (option.startsWith("--") && !FLAG_OPTION.test(option)) return "unknown";
  return "flag";
}

function readArguments(args: readonly string[], program: string): readonly Argument[] {
  const read: Argument[] = [];
  let unknown = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const next = args[index + 1];
    const [option = ""] = arg.split("=", 1);
    const behindUnknown = unknown && !arg.startsWith("-");
    unknown = false;
    if (!arg.startsWith("-")) read.push({ option: "", value: arg, behindUnknown });
    else if (option !== arg)
      read.push({ option, value: arg.slice(option.length + 1), behindUnknown });
    else {
      const kind = managerOptionKind(program, option, next);
      read.push({ option, value: kind === "value" ? next : undefined, behindUnknown });
      if (kind === "value") index += 1;
      unknown = kind === "unknown";
    }
  }
  return read;
}

/** Which word may be the value of an option this reader does not know: the first one, or -1. */
function doubtfulWord(program: string, args: readonly string[]): number {
  return readArguments(args, program)
    .filter(({ option }) => option === "")
    .findIndex(({ behindUnknown }) => behindUnknown);
}

function managerFolder(
  program: string,
  args: readonly string[],
  root: string,
  start: Folder,
): Folder {
  const { folders } = managerArguments(program, args);
  if (folders === undefined) return undefined;
  if (folders.length === 0) return start;
  // npm resolves the last explicit prefix relative to the starting folder.
  if (program === "npm" || folders.length === 1) return folderAt(root, start, folders.at(-1));
  return undefined;
}

const RUN_COMMANDS: ReadonlySet<string> = new Set(["run", "run-script", "rum", "urn"]);
/**
 * npm commands that run no script a check names. npm also takes any unambiguous abbreviation of a
 * command, so a word outside this list may stand for one that does.
 */
const NPM_OTHER_COMMANDS: ReadonlySet<string> = new Set(
  (
    "add audit bin cache ci config dedupe doctor exec explain explore find-dupes fund get help i " +
    "info init install link list ll ln login logout ls org outdated owner ping pkg prefix profile " +
    "prune query r remove rm root sbom search set show token un uninstall up update view whoami why x"
  ).split(" "),
);
const NPM_SCRIPT_COMMANDS: ReadonlySet<string> = new Set(["test", "start", "stop", "restart"]);
/** Commands that install and then run the `test` script, by the manager that has them. */
const INSTALL_TEST_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  npm: new Set(["it", "cit", "sit", "install-test", "install-ci-test", "clean-install-test"]),
  pnpm: new Set(["it", "install-test"]),
};
const PACKAGE_EXECUTION_COMMANDS: Readonly<Record<string, ReadonlySet<string>>> = {
  pnpm: new Set(["exec", "dlx"]),
  yarn: new Set(["exec", "dlx"]),
  bun: new Set(["exec", "x"]),
};

function calledScript(program: string, words: readonly string[]): string | undefined {
  const [command, script] = words;
  if (RUN_COMMANDS.has(command ?? "")) return script;
  if (command === "t" || command === "tst") return "test";
  if (INSTALL_TEST_COMMANDS[program]?.has(command ?? "") === true) return "test";
  if (program === "npm") return npmScript(command);
  return bareManagerScript(program, command);
}

function npmScript(command: string | undefined): string | undefined {
  if (command === undefined) return undefined;
  if (NPM_SCRIPT_COMMANDS.has(command)) return command;
  // Anything else, a variable or a redirection too, may stand for any script.
  return NPM_OTHER_COMMANDS.has(command) ? undefined : "";
}

function bareManagerScript(program: string, command: string | undefined): string | undefined {
  // These manager commands dispatch another executable, regardless of same-named scripts.
  if (PACKAGE_EXECUTION_COMMANDS[program]?.has(command ?? "") === true) return "";
  // Bun's `test` is its own runner. Yarn, pnpm and Bun run any other script by its bare name.
  return program === "bun" && command === "test" ? undefined : command;
}
