import { parseNativeMcpAction } from "./opencodeNativeMcpActionIdentity.js";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, realpathSync, statSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve, sep, win32 } from "node:path";

import type {
  CodingWorkbenchActionClass,
  CodingWorkbenchApprovalRisk,
  CodingWorkbenchPermissionRequestKind,
  CodingWorkbenchPolicyResourceScope,
  McpToolRisk,
  VerificationKind,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_TOOL_CALL_ID_PATTERN,
  codingWorkbenchPolicyEffectFor,
  isCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { isMcpToolActionName } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  packageScriptCalls,
  type PackageScriptRun,
} from "@oscharko-dev/keiko-verification/internal/package-scripts";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";

import { callIdDigest } from "./codingSafeActivityToolFailures.js";
import type { SidecarPermissionEvent } from "./codingSidecarEventParser.js";
import type { CodingToolNativeCharge } from "./codingToolFacadePorts.js";
import { OPENCODE_NATIVE_DELIVERY_REFUSAL_MESSAGE } from "./opencodeNativeDeliveryTools.js";
import {
  OPENCODE_CODE_MODE_PROGRAM,
  OPENCODE_CODE_MODE_SCHEDULE,
  OPENCODE_CODE_MODE_SCHEDULE_OPERATIONS,
  OPENCODE_CODE_MODE_SESSION_MOVE,
  OPENCODE_CODE_MODE_SESSION_RENAME,
  OPENCODE_CODE_MODE_WORKTREE_CREATE,
  OPENCODE_NATIVE_POLICY_ACTION,
  OPENCODE_NATIVE_POLICY_MAX_RESOURCES,
  OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS,
  OPENCODE_NATIVE_POLICY_MAX_SHELL_LINE_CHARS,
} from "./opencodeNativePolicyPlugin.js";
import {
  parseNativeEditBase,
  type OpenCodeNativeEditBaseEntry,
  type OpenCodeNativeEditMismatch,
} from "./opencodeNativeEditBase.js";
import {
  openCodeNativeEditReview,
  parseNativeEditChanges,
  type OpenCodeNativeEditChange,
} from "./opencodeNativeEditReview.js";
import { visibleFormatChars } from "./opencodeNativeEditText.js";
import {
  physicalWorkspacePath,
  windowsAliasingSpelling,
  workspaceRelative,
} from "./opencodeNativePaths.js";
import {
  ASSIGNMENT_WORD,
  commandTokens,
  dashedGitSubcommand,
  GH_OPTIONS_WITH_VALUE,
  GIT_OPTIONS_WITH_VALUE,
  invocationTokens,
  isOrdinaryProgram,
  isVettedCommandSegment,
  parseShellProgram,
  pathOptionLeavesWorkspace,
  programIdentity,
  shellSegments,
  shellWords,
  subcommandOf,
  WRAPPER_OPTIONS_WITH_VALUE,
  type ShellCommand,
  type ShellWord,
} from "./opencodeNativeShellPolicy.js";
import {
  judgedShellText,
  wholeShellCommand,
  type NativeShellCommand,
  type ShellLineUnread,
} from "./opencodeNativeShellCommand.js";
import { isVettedWindowsCall } from "./opencodeNativeWindowsVetting.js";
import { OPENCODE_NATIVE_PERMISSION_ACTIONS } from "./opencodeNativeTools.js";
import type { NativeWorktreeDisposition } from "./opencodeNativeWorktree.js";
import { projectOpenCodePermissionRequestId } from "./opencodeProtocol.js";

/**
 * The server-owned policy behind the native permission hook (#3897). OpenCode runs its own tools;
 * before each evaluated action it asks this policy for the final effect. The policy maps the
 * action onto the existing ADR-0138 matrix (resource scope x risk x mode), applies the
 * mode-independent hard denials (workspace escape, denied sensitive paths, Keiko-owned delivery)
 * and, where the matrix says approval-required, puts the action to the human through the existing
 * approval lane. It grants nothing a mapped tool could not: a native action gets exactly the
 * disposition the same action class already had.
 */
export interface OpenCodeNativePolicyRequest {
  /** Private MCP arguments, captured for exact approval/dispatch identity; never evidence. */
  readonly mcpInput?: Readonly<Record<string, unknown>> | undefined;
  /** Server-minted per-request budget identity, never accepted from transport. */
  readonly mcpActionDigest?: string | undefined;
  readonly runId: string;
  readonly sessionID: string;
  readonly agent?: string | undefined;
  readonly permission: string;
  readonly resources: readonly string[];
  /** The directory the asking session works in; the producer's relative names start there. */
  readonly directory?: string | undefined;
  readonly source?: { readonly messageID: string; readonly id: string } | undefined;
  /** The directory a `glob`/`grep` searches (its permission metadata); resources are patterns. */
  readonly searchPath?: string | undefined;
  /**
   * The one file or directory an `external_directory` ask is raised for: the path the same `read`
   * call names, which the policy plugin takes from the call before it runs, since the producer's
   * ask names only the directory's pattern. The concrete target the person approves.
   */
  readonly externalTarget?: string | undefined;
  /**
   * The command lines and working directories of the shell call this question belongs to, as the
   * policy plugin saw them before it ran. The producer's resources are only parts of them.
   */
  readonly shellLines?: readonly string[] | undefined;
  readonly shellDirectories?: readonly string[] | undefined;
  /**
   * A shell call only (`wholeShellCommand`): `resources` are the whole line, and these the parts the
   * producer reported for it.
   */
  readonly reportedCommands?: readonly string[] | undefined;
  /** A shell call whose whole line is unknown: refused, since nobody could see what would run. */
  readonly shellLineUnread?: ShellLineUnread | undefined;
  /**
   * The UTF-8 size of the unified diff the producer computed for a proposed `edit` (its permission
   * metadata), measured by the plugin. The run's patch budget is charged with it before the effect (#3897 review). Absent when the producer attached no diff,
   * which it does exactly when the edit cannot apply (no match, or an ambiguous one).
   */
  readonly patchBytes?: number | undefined;
  /**
   * That diff itself, file by file, for the person who decides about the edit. Absent when the
   * producer attached none or when it is too large to be shown; such an edit is never asked.
   */
  readonly changes?: readonly OpenCodeNativeEditChange[] | undefined;
  /** The files as the producer read them for that diff, named by the plugin with the ask. */
  readonly base?: readonly OpenCodeNativeEditBaseEntry[] | undefined;
  /**
   * The session a Code Mode `session_move` names (#3903 AC4); absent when it moves the calling
   * session. Only the calling session may be moved.
   */
  readonly targetSessionID?: string | undefined;
}

export type OpenCodeNativePolicyDenyReason =
  | "unsupported-action"
  | "workspace-escape"
  | "sensitive-path"
  | "linked-file"
  | "delivery-reserved"
  | "path-unresolvable"
  | "nothing-to-review"
  | "mode-denied";

export type OpenCodeNativePolicyDecision =
  | { readonly effect: "allow"; readonly classification: OpenCodeNativeActionClassification }
  | {
      readonly effect: "deny";
      readonly reason: OpenCodeNativePolicyDenyReason;
      readonly message: string;
      readonly classification?: OpenCodeNativeActionClassification | undefined;
      /** Why an edit could not be put to a person, for the log. */
      readonly editRefusal?: OpenCodeNativeEditRefusal | undefined;
    }
  | {
      readonly effect: "ask";
      readonly classification: OpenCodeNativeActionClassification;
      readonly event: SidecarPermissionEvent;
      readonly actionId: string | undefined;
    };

export interface OpenCodeNativeActionClassification {
  readonly actionClass: CodingWorkbenchActionClass;
  readonly kind: CodingWorkbenchPermissionRequestKind;
  readonly scope: CodingWorkbenchPolicyResourceScope;
  readonly risk: CodingWorkbenchApprovalRisk;
  /** Closed evidence label for the approval card and the log; never the resource text. */
  readonly label: NativeActionLabel;
}

type NativeActionLabel =
  | "native-read"
  | "native-edit"
  | "native-shell"
  | "native-egress"
  | "native-execute"
  | "native-mcp"
  | "native-schedule";

const SEARCH_ACTIONS = new Set(["glob", "grep"]);
/** A new managed task workspace's name: the task id the managed owner derives its branch from. */
const WORKTREE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const READ_ACTIONS = new Set([
  "read",
  "list",
  "skill",
  "subagent",
  "question",
  "todowrite",
  "doom_loop",
]);
const EDIT_ACTIONS = new Set(["edit", "write", "patch"]);
const EGRESS_ACTIONS = new Set(["webfetch"]);
/**
 * The original `websearch` (T15) calls the selected provider of the runtime's websearch service,
 * which Keiko's generated plugin sets to Keiko's own (nativeWebSearch.ts): the search runs in the
 * server, through the integration the operator admitted. With one admitted it is an internet action
 * like `webfetch` (Full access). Without one it is refused at once, in every mode, with the
 * alternative the model has: `webfetch` of a known URL (Full access).
 */
const WEBSEARCH_UNCONFIGURED: Classified = Object.freeze({
  reason: "unsupported-action",
  message:
    "Keiko refused this action: web search needs a search integration, and none is configured for this run. Fetch a known URL with webfetch instead (Full access only).",
});
const KNOWN_ACTIONS: ReadonlySet<string> = new Set(OPENCODE_NATIVE_PERMISSION_ACTIONS);
/** The closed log vocabulary of evaluated actions; anything unpinned is logged as `other`. */
const PERMISSION_LOG_VALUES = [
  "read",
  "glob",
  "grep",
  "list",
  "edit",
  "shell",
  "webfetch",
  "websearch",
  "skill",
  "subagent",
  "question",
  "todowrite",
  "execute",
  "external_directory",
  "doom_loop",
  "opencode_session_move",
  "opencode_session_rename",
  "opencode_worktree_create",
  "opencode_schedule",
] as const;
type PermissionLogValue = (typeof PERMISSION_LOG_VALUES)[number] | "other";
// An MCP tool is logged by its class alone: its server and tool names are the operator's words.
function loggedPermission(
  request: OpenCodeNativePolicyRequest,
  decision: OpenCodeNativePolicyDecision,
): PermissionLogValue | "mcp" {
  return decision.classification?.label === "native-mcp"
    ? "mcp"
    : permissionLogValue(request.permission);
}

function permissionLogValue(permission: string): PermissionLogValue {
  const known = PERMISSION_LOG_VALUES.find((value) => value === permission);
  return known ?? "other";
}
/**
 * The native tool a decision was about, in one closed vocabulary (O-13): `permission` names the
 * class the runtime asked about, so an `edit` is one of edit, write or patch and a `shell` is the
 * command tool, while `toolKind` is what a support reader needs to tell the calls apart. Derived
 * here from the permission the policy already evaluated (an MCP tool by its classification), never
 * from a path, command or tool argument.
 */
export const NATIVE_POLICY_TOOL_KINDS = [
  "read",
  "glob",
  "grep",
  "list",
  "edit",
  "bash",
  "webfetch",
  "websearch",
  "skill",
  "task",
  "question",
  "todo",
  "program",
  "schedule",
  "session",
  "worktree",
  "mcp",
  "other",
] as const;
type NativePolicyToolKind = (typeof NATIVE_POLICY_TOOL_KINDS)[number];

const TOOL_KIND_BY_PERMISSION: Readonly<Record<string, NativePolicyToolKind>> = Object.freeze({
  read: "read",
  glob: "glob",
  grep: "grep",
  list: "list",
  edit: "edit",
  shell: "bash",
  webfetch: "webfetch",
  websearch: "websearch",
  skill: "skill",
  subagent: "task",
  question: "question",
  todowrite: "todo",
  execute: "program",
  opencode_schedule: "schedule",
  opencode_session_move: "session",
  opencode_session_rename: "session",
  opencode_worktree_create: "worktree",
});

function nativePolicyToolKind(
  request: OpenCodeNativePolicyRequest,
  decision: OpenCodeNativePolicyDecision,
): NativePolicyToolKind {
  if (decision.classification?.label === "native-mcp") return "mcp";
  return Object.hasOwn(TOOL_KIND_BY_PERMISSION, request.permission)
    ? (TOOL_KIND_BY_PERMISSION[request.permission] ?? "other")
    : "other";
}

const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,251}$/u;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/**
 * Git operations Keiko owns as product actions (signed commits, bounded refs, human-controlled
 * merge, ADR-0135): a native shell may read the repository but never deliver through it.
 */
export const RESERVED_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "commit",
  "push",
  "pull",
  "fetch",
  "merge",
  "rebase",
  "reset",
  "checkout",
  "switch",
  "branch",
  "tag",
  "remote",
  "stash",
  "cherry-pick",
  "revert",
  "am",
  "apply",
  "clean",
  "worktree",
  "submodule",
  "gc",
  "filter-branch",
  // Plumbing and configuration writes that reach the same outcome as the porcelain above (#3907).
  "update-ref",
  "symbolic-ref",
  "pack-refs",
  "reflog",
  "replace",
  "notes",
  "config",
  "fast-import",
  "send-pack",
  "http-push",
  // Subcommands that run or perform a reserved operation under another name.
  "bisect",
  "subtree",
  "svn",
  "lfs",
  "fetch-pack",
  "http-fetch",
]);
/** The package managers whose `test`, `run` and script shorthands are project checks. */
const VETTED_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
// `workflow` starts a pipeline that can deliver or publish, `auth` prints the GitHub token, and
// `alias` gives a reserved command another name; all three are reserved with the delivery commands.
const RESERVED_GH_SUBCOMMANDS = new Set([
  "pr",
  "repo",
  "release",
  "api",
  "workflow",
  "auth",
  "alias",
]);

// These aliases are evidence about a check on the Windows shell only. The permission
// decision, approval card and scope digest always use the command as originally written.
const WINDOWS_CHECK_LAUNCHERS = new Map([
  ["npm.cmd", "npm"],
  ["npx.cmd", "npx"],
  ["pnpm.cmd", "pnpm"],
  ["yarn.cmd", "yarn"],
  ["node.exe", "node"],
  ["bun.exe", "bun"],
  ["mvn.cmd", "mvn"],
  ["mvnw.cmd", "mvnw"],
  ["gradle.bat", "gradle"],
  ["gradlew.bat", "gradlew"],
  ["python.exe", "python"],
  ["python3.exe", "python3"],
  ["pytest.exe", "pytest"],
  ["go.exe", "go"],
  ["cargo.exe", "cargo"],
]);

function verificationTokens(segment: string, windows: boolean): readonly string[] {
  const tokens = commandTokens(segment);
  if (!windows || tokens[0] === undefined) return tokens;
  const program = WINDOWS_CHECK_LAUNCHERS.get(tokens[0].toLowerCase()) ?? tokens[0];
  const operand = tokens[1];
  if (program === "node" && operand !== undefined && operand !== "--test") {
    if (operand.includes(":")) return [];
    return [program, operand.replaceAll("\\", "/"), ...tokens.slice(2)];
  }
  return [program, ...tokens.slice(1)];
}

/**
 * The project check a native shell line runs (#3897 review, #3901). The runtime reports one exit
 * status for the whole line, so the line counts as verification only when that status is the
 * check's own: simple commands joined by `&&` alone, each a check or a `cd`, at least one a check.
 * An `&&` list exits zero only when every command in it did. `;`, `||`, a pipe, a background `&`
 * or a second line lets a later command decide the status (`npm test; cd .` exits zero after a
 * failed test), so such a line is no verification at all; it still runs under the shell policy.
 */
export function openCodeNativeVerificationKind(
  resources: readonly string[],
  windows = false,
): VerificationKind | undefined {
  let kind: VerificationKind | undefined;
  for (const resource of resources) {
    const segments = statusPreservingSegments(resource);
    if (segments === undefined) return undefined;
    for (const segment of segments) {
      const tokens = verificationTokens(segment, windows);
      if (tokens[0] === "cd") continue;
      const next = segmentVerificationKind(tokens);
      if (next === undefined) return undefined;
      kind ??= next;
    }
  }
  return kind;
}

// Only whole invocations with no test selector or configuration option can share a target
// across CI spellings. Keep the runner and the command, even when two checks share a kind.
const DEFAULT_CHECK_LINES = new Set([
  "node --test",
  "npx vitest run",
  "npx jest",
  "npx mocha",
  "npx playwright test",
  "npx tsc --noEmit",
  "npx eslint .",
  "pytest",
  "python -m pytest",
  "python3 -m pytest",
  "python -m unittest",
  "python3 -m unittest",
  "go test ./...",
  "go vet ./...",
  "go build ./...",
]);

function fullCheckLine(line: string, windows: boolean): string | undefined {
  const words = line.split(/[ \t]+/u);
  const invocation = words.join(" ");
  if (DEFAULT_CHECK_LINES.has(invocation)) return invocation;
  const [runner, task] = words;
  if (windows && runner?.toLowerCase() === "npm.cmd") {
    const npm = ["npm", ...words.slice(1)];
    const script = fullPackageCheck("npm", npm, npm.join(" "));
    return script?.replace(/^npm /u, "npm.cmd ");
  }
  if (runner === undefined) return undefined;
  if (words.length === 2 && BUILD_TOOL_VERIFICATION.get(runner)?.some(([name]) => name === task))
    return invocation;
  return fullPackageCheck(runner, words, invocation);
}

// The npm test shorthands all run the same package script. Other package managers may use
// their own runner for `test`. Never equate their different invocations or a named sub-suite.
const NPM_TEST_INVOCATIONS = new Set(["npm test", "npm t", "npm run test", "npm run-script test"]);

function fullPackageCheck(
  runner: string,
  words: readonly string[],
  invocation: string,
): string | undefined {
  if (NPM_TEST_INVOCATIONS.has(invocation)) return "npm test";
  const action = words[1];
  if (!VETTED_PACKAGE_MANAGERS.has(runner)) return undefined;
  if (words.length === 2 && action === "test") return invocation;
  if (words.length !== 3 || (action !== "run" && action !== "run-script")) return undefined;
  const name = invokedScriptName(words);
  return name?.includes(":") === false ? invocation : undefined;
}

/**
 * The private target of an already classified check. Unlike commandTokens, this preserves
 * every environment setting except a single affirmative CI prefix on a known full invocation.
 * A selector, coverage option, wrapper or second check keeps the exact line as its identity.
 */
export function openCodeNativeVerificationScope(command: string, windows = false): string {
  if (/[^A-Za-z0-9_=./& \t-]/u.test(command)) return command;
  const segments = statusPreservingSegments(command);
  const last = segments?.at(-1);
  if (segments === undefined || last === undefined) return command;
  const directories = segments.slice(0, -1);
  if (!directories.every((part) => /^cd [A-Za-z0-9_./][A-Za-z0-9_./-]*$/u.test(part)))
    return command;
  const check = fullCheckLine(last.replace(/^(?:env[ \t]+)?CI=(?:1|true)[ \t]+/u, ""), windows);
  return check === undefined ? command : [...directories, check].join(" && ");
}

// A red line is answered only by the same check: no other line is proven to run a file it named. A
// whole call can leave that file out (a subfolder default, a shard, `test.only`, a changed-files
// setting, the environment), and the configuration that decides is project code.
/** The in-memory identity of a check line: the directory it started in and its scope. */
export function openCodeNativeCheckDigest(
  command: string,
  workdir: string,
  windows = false,
): string {
  // `2>&1` only merges the output streams, so a line with it is the same check as without it.
  const scope = openCodeNativeVerificationScope(command.replace(/ 2>&1$/u, ""), windows);
  return createHash("sha256")
    .update(JSON.stringify([workdir, scope]), "utf8")
    .digest("hex");
}

/**
 * The digests of every line that is nothing but a call of the package script `name` in the run's
 * own directory. `bun test` is Bun's own runner, not the script.
 */
export function openCodeNativeScriptCallDigests(
  name: string,
  windows = false,
): ReadonlySet<string> {
  const runners = [...VETTED_PACKAGE_MANAGERS, ...(windows ? ["npm.cmd"] : [])];
  const lines = runners.flatMap((runner) => [
    `${runner} run ${name}`,
    `${runner} run-script ${name}`,
    ...(name === "test" && runner !== "bun" ? [`${runner} test`] : []),
  ]);
  return new Set(lines.map((line) => openCodeNativeCheckDigest(line, ".", windows)));
}

/** How many package scripts deep a passing line's credit follows `npm run` into `npm run`. */
const SCRIPT_CREDIT_DEPTH = 4;

/**
 * The other project checks a passing native check line proves, beside the one its exit status is
 * named for (`openCodeNativeVerificationKind`). An `&&` list exits zero only when every command in
 * it did, so a zero status proves each check of the line, and each check a package script it runs
 * chains with `&&`: `npm run check`, with `"check": "npm run typecheck && npm run lint && npm test"`,
 * proved a type check, a lint and a test. Keiko 1.3.1's qualification run failed as unverified
 * after exactly that line passed, because only its test was counted. A non-zero status proves
 * nothing about any single check, so the caller credits these only on a pass. `scripts` reads the
 * package.json of the directory the line starts in, at most once; a line that changes directory,
 * or a script invocation with options of its own (`--workspace`, `--prefix`), reads no script.
 */
export function openCodeNativeCreditedKinds(
  resources: readonly string[],
  scripts?: () => ReadonlyMap<string, string> | undefined,
  windows = false,
): readonly VerificationKind[] {
  const primary = openCodeNativeVerificationKind(resources, windows);
  if (primary === undefined) return [];
  const lines = resources
    .flatMap((resource) => statusPreservingSegments(resource) ?? [])
    .map((line) => verificationTokens(line, windows));
  const source = lines.some(([program]) => program === "cd") ? undefined : readOnce(scripts);
  const kinds = new Set<VerificationKind>();
  for (const tokens of lines) {
    for (const kind of creditedSegmentKinds(tokens, source, SCRIPT_CREDIT_DEPTH, windows)) {
      kinds.add(kind);
    }
  }
  kinds.delete(primary);
  return [...kinds];
}

type PackageScripts = () => ReadonlyMap<string, string> | undefined;

function readOnce(read: PackageScripts | undefined): PackageScripts | undefined {
  if (read === undefined) return undefined;
  let scripts: { readonly value: ReadonlyMap<string, string> | undefined } | undefined;
  return (): ReadonlyMap<string, string> | undefined => {
    scripts ??= { value: read() };
    return scripts.value;
  };
}

/**
 * The checks one command proves when it exits zero: its own, and those of the script it runs. In a
 * script body a program is resolved from the package's own `node_modules/.bin`, so `tsc --noEmit`
 * there is the same type check `npx tsc --noEmit` is on a line.
 */
function creditedSegmentKinds(
  tokens: readonly string[],
  scripts: PackageScripts | undefined,
  depth: number,
  windows: boolean,
): readonly VerificationKind[] {
  const own =
    segmentVerificationKind(tokens) ??
    (depth < SCRIPT_CREDIT_DEPTH ? scriptBinaryKind(tokens) : undefined);
  if (own === undefined) return [];
  const name = scripts === undefined || depth === 0 ? undefined : invokedScriptName(tokens);
  const body = name === undefined ? undefined : scripts?.()?.get(name);
  return body === undefined ? [own] : [own, ...scriptBodyKinds(body, scripts, depth - 1, windows)];
}

/**
 * The checks of a script body whose status is its last command's under `&&` alone. Its other
 * commands prove nothing, and after a `cd` its scripts belong to another package, so they are
 * credited by their own names only.
 */
function scriptBodyKinds(
  body: string,
  scripts: PackageScripts | undefined,
  depth: number,
  windows: boolean,
): readonly VerificationKind[] {
  const segments = statusPreservingSegments(body);
  if (segments === undefined) return [];
  const kinds: VerificationKind[] = [];
  let source = scripts;
  for (const segment of segments) {
    const tokens = verificationTokens(segment, windows);
    if (tokens[0] === "cd") source = undefined;
    kinds.push(...creditedSegmentKinds(tokens, source, depth, windows));
  }
  return kinds;
}

function scriptBinaryKind(tokens: readonly string[]): VerificationKind | undefined {
  const [program] = tokens;
  return program === undefined || nonExecutingCheck(tokens)
    ? undefined
    : NPX_VERIFICATION_KINDS.get(program);
}

const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["npm", "pnpm", "yarn", "bun"]);

/**
 * The package script a package-manager command runs: `npm test`, `npm run <name>`. An option before
 * `--` can point the manager at another package (`--workspace`, `--prefix`, `-C`), so a command
 * with one names no script here. `bun test` runs Bun's own test runner, not a script.
 */
function invokedScriptName(tokens: readonly string[]): string | undefined {
  const [program] = tokens;
  if (program === undefined || !SCRIPT_RUNNERS.has(program)) return undefined;
  const separator = tokens.indexOf("--");
  const own = tokens.slice(1, separator === -1 ? undefined : separator);
  if (own.some((token) => token.startsWith("-"))) return undefined;
  const [subcommand, script] = own;
  if (subcommand === "test" || subcommand === "t") return program === "bun" ? undefined : "test";
  return subcommand === "run" || subcommand === "run-script" ? script : undefined;
}

/**
 * The package scripts an admitted check line runs and the folder each runs in, from the folder the
 * line starts in. What the line does not say with certainty is not known (`packageScriptCalls`).
 */
export function openCodeNativeScriptRuns(
  resources: readonly string[],
  workspaceRoot: string,
  startFolder: string | undefined,
  windows = false,
): readonly PackageScriptRun[] {
  // A backslash separates folders in a Windows shell and escapes a character in any other.
  const read = (text: string): string => (windows ? text.replaceAll("\\", "/") : text);
  const start = startFolder === undefined ? undefined : read(startFolder);
  return packageScriptCalls(resources.map(read).join("\n"), workspaceRoot, start);
}

/**
 * The `&&`-joined simple commands of a line, or undefined when another operator could hand the
 * line's exit status to a command after the check. A descriptor duplication (`2>&1`) is not one.
 */
function statusPreservingSegments(command: string): readonly string[] | undefined {
  // Behind a comment nothing runs, so a line that holds one is never a check.
  if (COMMENT_START.test(command)) return undefined;
  const segments = command.split("&&").map((segment) => segment.trim());
  const decided = segments.some(
    (segment) =>
      segment.length === 0 || STATUS_HANDOVER.test(segment.replaceAll(DESCRIPTOR_DUPLICATION, "")),
  );
  return decided ? undefined : segments;
}

const DESCRIPTOR_DUPLICATION = /\d?>&\d/gu;
// A "#" that starts a word, or PowerShell's block comment. A quoted one fails closed as well.
const COMMENT_START = /(?:^|[\s;&|()<>])#|<#/u;
const STATUS_HANDOVER = /[;|&\n\r]/u;

const NPX_VERIFICATION_KINDS: ReadonlyMap<string, VerificationKind> = new Map([
  ["vitest", "test"],
  ["jest", "test"],
  ["mocha", "test"],
  ["playwright", "test"],
  ["tsc", "typecheck"],
  ["eslint", "lint"],
]);
type BuildToolChecks = readonly (readonly [string, VerificationKind])[];
const MAVEN_CHECKS: BuildToolChecks = [
  ["test", "test"],
  ["verify", "test"],
  ["compile", "build"],
  ["package", "build"],
];
const GRADLE_CHECKS: BuildToolChecks = [
  ["test", "test"],
  ["check", "test"],
  ["build", "build"],
  ["compileJava", "build"],
];
const BUILD_TOOL_VERIFICATION: ReadonlyMap<string, BuildToolChecks> = new Map<
  string,
  BuildToolChecks
>([
  ["mvn", MAVEN_CHECKS],
  ["mvnw", MAVEN_CHECKS],
  ["gradle", GRADLE_CHECKS],
  ["gradlew", GRADLE_CHECKS],
  [
    "cargo",
    [
      ["test", "test"],
      ["build", "build"],
      ["check", "build"],
      ["clippy", "lint"],
    ],
  ],
  [
    "go",
    [
      ["test", "test"],
      ["build", "build"],
      ["vet", "lint"],
    ],
  ],
  [
    "make",
    [
      ["test", "test"],
      ["check", "test"],
      ["build", "build"],
      ["lint", "lint"],
    ],
  ],
]);
/** A package script's check by its name: `test`, `test:unit`, `typecheck`, `lint:fix`, ... */
const SCRIPT_VERIFICATION: readonly (readonly [RegExp, VerificationKind])[] = [
  [/^(?:test|tests|spec|check|verify)(?::|$)/u, "test"],
  [/^(?:typecheck|type-check|types|tsc)(?::|$)/u, "typecheck"],
  [/^(?:lint|eslint)(?::|$)/u, "lint"],
  [/^(?:build|compile)(?::|$)/u, "build"],
];

/**
 * Options and subcommands that make a check print, list or plan instead of running (#3901): such a
 * line exits zero without testing, type-checking, linting or building anything, so its status
 * cannot be verification evidence.
 */
const NON_EXECUTING_FLAGS: ReadonlySet<string> = new Set([
  "--help",
  "-h",
  "--version",
  "--listTests",
  "--list-tests",
  "--list",
  "-list",
  "--showConfig",
  "--print-config",
  "--init",
  "--dry-run",
  "--collect-only",
  "--co",
  "--no-run",
  "--just-print",
  "--recon",
  "--question",
]);
const PROGRAM_NON_EXECUTING: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["make", new Set(["-n", "-q", "-t", "-v", "--touch"])],
  ["gradle", new Set(["-m", "-v", "--task-graph"])],
  ["gradlew", new Set(["-m", "-v", "--task-graph"])],
  ["./gradlew", new Set(["-m", "-v", "--task-graph"])],
  ["npx", new Set(["list"])],
]);
/** Stop at an operand: in `-fnotes` the `n` names a file, not make's dry-run switch. */
const PROGRAM_SHORT_OPTION_OPERANDS: ReadonlyMap<string, string> = new Map([
  ["make", "CEfIjloONW"],
  ["gradle", "bcgIpDPx"],
  ["gradlew", "bcgIpDPx"],
  ["./gradlew", "bcgIpDPx"],
]);

function nonExecutingShortOptions(token: string, program: string): boolean {
  const operands = PROGRAM_SHORT_OPTION_OPERANDS.get(program);
  if (operands === undefined || !/^-[^-]/u.test(token)) return false;
  const own = PROGRAM_NON_EXECUTING.get(program);
  for (const letter of token.slice(1)) {
    const option = `-${letter}`;
    if (NON_EXECUTING_FLAGS.has(option) || own?.has(option)) return true;
    if (operands.includes(letter)) return false;
  }
  return false;
}

function nonExecutingCheck(tokens: readonly string[]): boolean {
  const program = tokens[0] ?? "";
  const own = PROGRAM_NON_EXECUTING.get(program);
  return tokens.slice(1).some((token) => {
    const option = token.startsWith("-") ? (token.split("=", 1)[0] ?? token) : token;
    return (
      NON_EXECUTING_FLAGS.has(option) ||
      own?.has(option) === true ||
      nonExecutingShortOptions(token, program)
    );
  });
}

function segmentVerificationKind(tokens: readonly string[]): VerificationKind | undefined {
  const [program] = tokens;
  if (program === undefined || nonExecutingCheck(tokens) || pathOptionLeavesWorkspace(tokens))
    return undefined;
  const subcommand = subcommandOf(tokens);
  if (VETTED_PACKAGE_MANAGERS.has(program)) return packageCheckKind(tokens, subcommand);
  const check = PROGRAM_CHECKS.get(program);
  if (check !== undefined) return check(tokens, subcommand);
  return BUILD_TOOL_VERIFICATION.get(program)?.find(([name]) => name === subcommand)?.[1];
}

type ProgramCheck = (
  tokens: readonly string[],
  subcommand: string | undefined,
) => VerificationKind | undefined;

function pythonCheck(tokens: readonly string[]): VerificationKind | undefined {
  return tokens[1] === "-m" && (tokens[2] === "pytest" || tokens[2] === "unittest")
    ? "test"
    : undefined;
}

function npxCheck(
  _tokens: readonly string[],
  subcommand: string | undefined,
): VerificationKind | undefined {
  return NPX_VERIFICATION_KINDS.get(subcommand ?? "");
}

// A test file Node runs on its own (`node test/sum.test.js`) runs its `node:test` tests and exits
// non-zero when one fails, as `node --test` does for it. Only a workspace-relative operand right after
// `node` whose file name marks a test counts (#4491): `node src/cli.js` runs a program, not a check.
// The name is the only evidence, so a program named like a test (`load-test.js`) counts as well.
const NODE_TEST_FILE_NAME = /(?:^|[._-])(?:test|spec)s?\.[cm]?[jt]s$/iu;

function nodeTestFile(operand: string | undefined): boolean {
  if (operand === undefined || !/^[^-/~]/u.test(operand) || /[$`\\]/u.test(operand)) return false;
  const segments = operand.split("/");
  return !segments.includes("..") && NODE_TEST_FILE_NAME.test(segments.at(-1) ?? "");
}

function nodeCheck(tokens: readonly string[]): VerificationKind | undefined {
  return tokens[1] === "--test" || nodeTestFile(tokens[1]) ? "test" : undefined;
}

function pytestCheck(): VerificationKind {
  return "test";
}

const PROGRAM_CHECKS: ReadonlyMap<string, ProgramCheck> = new Map<string, ProgramCheck>([
  ["npx", npxCheck],
  ["node", nodeCheck],
  ["pytest", pytestCheck],
  ["python", pythonCheck],
  ["python3", pythonCheck],
]);

function packageCheckKind(
  tokens: readonly string[],
  subcommand: string | undefined,
): VerificationKind | undefined {
  if (subcommand === "test" || subcommand === "t") return "test";
  if (subcommand !== "run" && subcommand !== "run-script") return undefined;
  const script = tokens
    .slice(tokens.indexOf(subcommand) + 1)
    .find((token) => !token.startsWith("-"));
  return SCRIPT_VERIFICATION.find(([pattern]) => pattern.test(script ?? ""))?.[1];
}

export function parseOpenCodeNativePolicyRequest(
  value: unknown,
): OpenCodeNativePolicyRequest | undefined {
  const record = asRecord(value);
  if (record?.action !== OPENCODE_NATIVE_POLICY_ACTION) return undefined;
  const identity = parseIdentity(record);
  const bounded = boundedResources(record.resources);
  const optional = parseOptionalFields(record);
  const target = parseTargetSession(record.targetSessionID);
  if (identity === undefined || bounded === undefined || optional === undefined || target === null)
    return undefined;
  return {
    ...identity,
    ...optional,
    ...judgedResources(identity.permission, bounded, optional.shellLines),
    ...parseNativeMcpAction(
      identity.permission,
      record.mcpInput ??
        (MCP_RESOURCE_PERMISSIONS.has(identity.permission) ? { resources: bounded } : undefined),
    ),
    ...(target === undefined ? {} : { targetSessionID: target }),
  };
}

/** A shell call is judged as its whole line; any other ask as what the producer named. */
function judgedResources(
  permission: string,
  resources: readonly string[],
  shellLines: readonly string[] | undefined,
): NativeShellCommand | { readonly resources: readonly string[] } {
  return permission === "shell" ? wholeShellCommand(resources, shellLines) : { resources };
}

/** `undefined` when absent, `null` when malformed (not a session id). */
function parseTargetSession(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && SESSION_ID.test(value) ? value : null;
}

/** The optional request fields; `undefined` when any present one is malformed. */
function parseOptionalFields(
  record: Readonly<Record<string, unknown>>,
):
  | Pick<
      OpenCodeNativePolicyRequest,
      | "agent"
      | "source"
      | "directory"
      | "searchPath"
      | "patchBytes"
      | "changes"
      | "base"
      | "externalTarget"
      | "shellLines"
      | "shellDirectories"
    >
  | undefined {
  const agent = parseAgent(record.agent);
  const source = parseSource(record.source);
  const paths = parseMetadataPaths(record);
  const edit = parseEditFields(record);
  const shell = parseShellCall(record);
  if (agent === null || source === null || paths === undefined || edit === undefined)
    return undefined;
  if (shell === undefined) return undefined;
  return {
    ...shell,
    ...(agent === undefined ? {} : { agent }),
    ...(source === undefined ? {} : { source }),
    ...paths,
    ...edit,
  };
}

const SHELL_CALL_ENTRIES_MAX = 8;

/** `undefined` when a present list is malformed. */
function parseShellCall(
  record: Readonly<Record<string, unknown>>,
): Pick<OpenCodeNativePolicyRequest, "shellLines" | "shellDirectories"> | undefined {
  const shellLines = parseShellList(record.shellLines);
  const shellDirectories = parseShellList(record.shellDirectories);
  if (shellLines === null || shellDirectories === null) return undefined;
  return {
    ...(shellLines === undefined ? {} : { shellLines }),
    ...(shellDirectories === undefined ? {} : { shellDirectories }),
  };
}

function parseShellList(value: unknown): readonly string[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > SHELL_CALL_ENTRIES_MAX) return null;
  const entries: readonly unknown[] = value;
  const bounded = entries.every(
    (entry): entry is string =>
      typeof entry === "string" && entry.length <= OPENCODE_NATIVE_POLICY_MAX_SHELL_LINE_CHARS,
  );
  return bounded ? entries : null;
}

/** What the plugin forwards about a proposed edit; `undefined` when a present part is malformed. */
function parseEditFields(
  record: Readonly<Record<string, unknown>>,
): Pick<OpenCodeNativePolicyRequest, "patchBytes" | "changes" | "base"> | undefined {
  const patchBytes = parsePatchBytes(record.patchBytes);
  if (patchBytes === null) return undefined;
  const changes = parseNativeEditChanges(record.changes, patchBytes);
  const base = parseNativeEditBase(record.base);
  if (changes === null || base === null) return undefined;
  return {
    ...(patchBytes === undefined ? {} : { patchBytes }),
    ...(changes === undefined ? {} : { changes }),
    ...(base === undefined ? {} : { base }),
  };
}

/** The paths a permission's metadata names; `undefined` when a present one is malformed. */
function parseMetadataPaths(
  record: Readonly<Record<string, unknown>>,
): Pick<OpenCodeNativePolicyRequest, "directory" | "searchPath" | "externalTarget"> | undefined {
  const searchPath = parseSearchPath(record.searchPath);
  const externalTarget = parseSearchPath(record.externalTarget);
  const directory = parseSearchPath(record.directory);
  if (searchPath === null || externalTarget === null || directory === null) return undefined;
  if (directory !== undefined && !isAbsolute(directory)) return undefined;
  return {
    ...(directory === undefined ? {} : { directory }),
    ...(searchPath === undefined ? {} : { searchPath }),
    ...(externalTarget === undefined ? {} : { externalTarget }),
  };
}

/**
 * `undefined` when absent, `null` when malformed. The plugin reports an edit whose diff it could
 * not measure as `-1`, so a producer that changes its diff metadata is refused, never uncharged.
 */
function parsePatchBytes(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** `undefined` when absent, `null` when malformed (not a bounded string). */
function parseSearchPath(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS
    ? value
    : null;
}

function parseIdentity(
  record: Readonly<Record<string, unknown>>,
): Pick<OpenCodeNativePolicyRequest, "runId" | "sessionID" | "permission"> | undefined {
  const { runId, sessionID, permission } = record;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return undefined;
  if (typeof sessionID !== "string" || !SESSION_ID.test(sessionID)) return undefined;
  if (
    typeof permission !== "string" ||
    permission.length === 0 ||
    (permission.length > 64 && !isMcpToolActionName(permission))
  )
    return undefined;
  return { runId, sessionID, permission };
}

/** `undefined` for an absent agent, `null` for a malformed one. */
function parseAgent(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "string" && AGENT_ID.test(value) ? value : null;
}

function boundedResources(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length > OPENCODE_NATIVE_POLICY_MAX_RESOURCES)
    return undefined;
  const resources: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length > OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS)
      return undefined;
    resources.push(entry);
  }
  return resources;
}

function parseSource(
  value: unknown,
): { readonly messageID: string; readonly id: string } | undefined | null {
  if (value === undefined || value === null) return undefined;
  const record = asRecord(value);
  if (record?.type !== "tool") return null;
  const { messageID, id } = record;
  return typeof messageID === "string" &&
    messageID.length > 0 &&
    messageID.length <= 128 &&
    typeof id === "string" &&
    CODING_WORKBENCH_TOOL_CALL_ID_PATTERN.test(id)
    ? { messageID, id }
    : null;
}

export interface OpenCodeNativePolicyInput {
  readonly mode: unknown;
  readonly workspaceRoot: string;
  /**
   * The run-private directory where OpenCode's plan agent keeps its plan (`~/.opencode/plan` under
   * the run's private home), derived by the server, never by the runtime. Reads and edits there are
   * admitted like workspace paths; absent, only the workspace is admitted.
   */
  readonly planRoot?: string | undefined;
  /**
   * The run-private directory where the runtime saves the full output of a tool result it
   * shortened for the model, derived by the server. It is admitted for reads and searches only,
   * with the sensitive-path and link refusals of every other read root; an edit there is refused.
   */
  readonly toolOutputRoot?: string | undefined;
  /**
   * The operator's accepted external references for this run (#3900 AC5,
   * `opencodeNativeExternalRoots.ts`), the same roots the kernel allowlist reads. Absent, nothing
   * outside the workspace and the plan directory is admitted.
   */
  readonly externalRoots?: readonly string[] | undefined;
  /** The run has no shell: Windows while the sandbox helper runs. Every shell line is refused. */
  readonly shellWithheld?: boolean | undefined;
  /** The run searches with Keiko's tools (Windows): OpenCode's grep and glob are refused. */
  readonly keikoSearch?: boolean | undefined;
  /**
   * The person trusts the project's scripts. Windows confines nothing behind a shell line, so a
   * project check runs there without a question only then.
   */
  readonly projectScriptsTrusted?: boolean | undefined;
  readonly request: OpenCodeNativePolicyRequest;
  readonly nowMs: number;
  /**
   * The MCP tools the operator's registry admits for this run (#3903, parity row C04), derived by
   * the server: the action each tool reaches the policy under, with its declared risk and transport.
   * A tool, or a resource of a server, that it does not name stays an unsupported action.
   */
  readonly mcp?: OpenCodeNativeMcpGrants | undefined;
  /** Whether the operator admitted a web search integration (nativeWebSearch.ts, #3903 AC3). */
  readonly webSearch?: boolean | undefined;
  /**
   * The run's runtime decides every nested effect of a Code Mode program itself (its pin's
   * `decidesNestedEffects`, #4359). Only then does the program, which asserts nothing on its own,
   * pass without a card; absent or false keeps the program's own decision (fail closed).
   */
  readonly codeModeNestedEffectsDecided?: boolean | undefined;
}

export interface OpenCodeNativeMcpGrants {
  readonly actions: ReadonlyMap<
    string,
    {
      readonly risk: McpToolRisk;
      readonly remote: boolean;
      readonly managed?: boolean;
      /**
       * The human selected this managed server for this run (a Jira Pod chosen in the composer,
       * owner decision 2026-10-30): its read tools are allowed in every mode. The grant never
       * reaches a write tool, which keeps following the mode matrix.
       */
      readonly runGrantedRead?: boolean;
      readonly mutation?: import("./opencodeNativeMcpMutationJournal.js").NativeMcpMutationSource;
    }
  >;
  readonly servers: ReadonlyMap<
    string,
    {
      readonly remote: boolean;
      readonly managed?: boolean;
      /** The human chose this managed server for the run: the same grant as its read tools. */
      readonly runGrantedRead?: boolean;
    }
  >;
}

export function decideOpenCodeNativePolicy(
  input: OpenCodeNativePolicyInput,
): OpenCodeNativePolicyDecision {
  const { request } = input;
  if (!isCodingWorkbenchMode(input.mode))
    return deny("mode-denied", "Keiko refused this action: the run's autonomy mode is unknown.");
  const classification = classifiedOrUnresolvable(input);
  if ("reason" in classification) return deny(classification.reason, classification.message);
  // Reads and planning are allowed in every mode (ADR-0124 D1); only effects consult the matrix.
  if (alwaysAllowedRead(classification, request, input.mcp))
    return { effect: "allow", classification };
  // Below Full access the sandbox has no route beyond this machine, and customer networks are often
  // firewalled anyway: refuse at once with a clear reason instead of an approval the kernel would
  // then block (#3897), so the agent continues with local files and tools. Managed MCP uses the
  // existing loopback gateway route and can execute after the ordinary action approval.
  if (classification.scope === "internet" && nativeInternetUnavailable(input))
    return deny(
      "mode-denied",
      "Keiko refused this action: internet access is only available in Full access, and this run has no route outside the machine. Continue with the local files and tools.",
    );
  const effect = codingWorkbenchPolicyEffectFor(
    input.mode,
    classification.scope,
    classification.risk,
  );
  if (effect === "denied")
    return {
      effect: "deny",
      reason: "mode-denied",
      message: `Keiko refused this action: ${classification.label} is not permitted in the current autonomy mode.`,
      classification,
    };
  if (effect === "allowed" && !managedGitHubConfirmation(input))
    return { effect: "allow", classification };
  return reviewableAsk(input, classification);
}

function managedGitHubConfirmation(input: OpenCodeNativePolicyInput): boolean {
  const tool = input.mcp?.actions.get(input.request.permission)?.mutation;
  return (
    tool?.serverName === "keiko-github" &&
    (tool.toolName === "github.submit-review" || tool.toolName === "github.resolve-thread")
  );
}

/**
 * The ask a person decides, or an immediate refusal when the request names nothing to decide on.
 * A Code Mode program sent without its `code` reached the Workbench as an ask with no command, path,
 * program or address, which no one can approve: the run then waited for a Deny (lab T37, #4271).
 * Refusing at once tells the model what is missing while the turn is still running.
 */
function reviewableAsk(
  input: OpenCodeNativePolicyInput,
  classification: OpenCodeNativeActionClassification,
): OpenCodeNativePolicyDecision {
  const { request } = input;
  if (!request.resources.some((resource) => resource.trim().length > 0))
    return {
      effect: "deny",
      reason: "nothing-to-review",
      message: nothingToReviewMessage(input.shellWithheld === true),
      classification,
    };
  const unshown = unshownEdit(input);
  if (unshown !== undefined)
    return {
      effect: "deny",
      reason: "nothing-to-review",
      message: UNSHOWN_EDIT_MESSAGES[unshown],
      classification,
      editRefusal: unshown,
    };
  return {
    effect: "ask",
    classification,
    event: askEvent(input, classification),
    actionId:
      request.source === undefined ? undefined : `${request.sessionID}:${request.source.id}`,
  };
}

/**
 * Why a file edit cannot be put to a person: they are shown the change itself, never a bare file
 * name. The producer attaches no diff exactly when the edit cannot apply, so such an edit would
 * fail after the approval anyway. Removing a worktree also asserts `edit`, for the directory it
 * deletes: no file tool can edit a directory, so that ask is decided about its directory.
 */
function unshownEdit({
  request,
  workspaceRoot,
}: OpenCodeNativePolicyInput): keyof typeof UNSHOWN_EDIT_MESSAGES | undefined {
  if (!EDIT_ACTIONS.has(request.permission)) return undefined;
  if (request.changes !== undefined)
    return openCodeNativeEditReview(request.changes, workspaceRoot) === undefined
      ? "not-showable"
      : undefined;
  if (request.patchBytes !== undefined) return "not-showable";
  const named = request.resources.map((name) => resolve(workspaceRoot, name));
  if (named.every((path) => lstatIfPresent(path)?.isDirectory() === true)) return undefined;
  // A file tool writes through a link, so an edit of a linked file fails for its text as well.
  return named.every((path) => statSync(path, { throwIfNoEntry: false })?.isFile() === true)
    ? "no-change"
    : "no-file";
}

const UNSHOWN_EDIT_MESSAGES = {
  "no-change":
    "Keiko refused this action: the edit does not apply to the current file, so there is no change to review. Read the file again, repeat the edit with text that occurs exactly once, or set replaceAll.",
  "no-file":
    "Keiko refused this action: there is no file to change and no folder to delete at this path (a link to a folder is not one). Check the path and try again.",
  "not-showable":
    "Keiko refused this action: the change is too large, has too many files or cannot be read line by line, so it cannot be shown to the person who approves it. Split it into several smaller edits and try again.",
} as const;

/** Every reason an edit is not put to a person, or no longer counts after the answer. */
export type OpenCodeNativeEditRefusal =
  keyof typeof UNSHOWN_EDIT_MESSAGES | OpenCodeNativeEditMismatch;

function nothingToReviewMessage(shellWithheld: boolean): string {
  return `Keiko refused this action: it names no command, path, program or address, so nobody can review it. Repeat it with its complete input (a Code Mode program goes in \`code\`), or use the ${shellWithheld ? "read" : "shell, read"} or edit tool.`;
}

/**
 * The classification, or the closed `path-unresolvable` refusal when the filesystem cannot answer
 * for a path (a link loop, a name that is too long, no permission). A throw here used to reject
 * the hook's request with nothing on the log; now the decision line records the refusal.
 */
function classifiedOrUnresolvable(input: OpenCodeNativePolicyInput): Classified {
  try {
    return (
      classifyMcpAction(input.request, input.mcp) ??
      classifyNativeAction(input.request, admittedRootsOf(input))
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    return PATH_UNRESOLVABLE;
  }
}

/** Whether a `read` of this path would be refused for the run, whoever returned the path. */
export function openCodeNativeReadRefused(
  input: Omit<OpenCodeNativePolicyInput, "request">,
  path: string,
  sessionID: string,
): boolean {
  const request = { runId: "", sessionID, permission: "read", resources: [path] };
  return "reason" in classifiedOrUnresolvable({ ...input, request });
}

/**
 * A read tool of a managed server the human chose for this run, or the resource listing and reading
 * of such servers (#4359); a write never qualifies.
 */
function runGrantedRead(
  request: OpenCodeNativePolicyRequest,
  mcp: OpenCodeNativeMcpGrants | undefined,
): boolean {
  const grant = mcp?.actions.get(request.permission);
  if (grant !== undefined) {
    return grant.runGrantedRead === true && grant.managed === true && grant.risk === "read";
  }
  // Listing and reading resources is a read of each named server, so it needs the same grant as
  // that server's read tools; a registered or managed server nobody granted gets no free read.
  return (
    MCP_RESOURCE_PERMISSIONS.has(request.permission) &&
    request.resources.length > 0 &&
    request.resources.every((resource) => {
      const server = mcp?.servers.get(resource.split(":")[0] ?? "");
      return server?.managed === true && server.runGrantedRead === true;
    })
  );
}

function nativeInternetUnavailable(input: OpenCodeNativePolicyInput): boolean {
  return input.mode !== "autonomous-delivery" && !managedMcpRequest(input.request, input.mcp);
}

/** The managed MCP relay shares the admitted gateway route; its effects still use the mode matrix. */
function managedMcpRequest(
  request: OpenCodeNativePolicyRequest,
  mcp: OpenCodeNativeMcpGrants | undefined,
): boolean {
  if (mcp?.actions.get(request.permission)?.managed === true) return true;
  if (!MCP_RESOURCE_PERMISSIONS.has(request.permission) || request.resources.length === 0)
    return false;
  return request.resources.every(
    (resource) => mcp?.servers.get(resource.split(":")[0] ?? "")?.managed === true,
  );
}

function admittedRootsOf(input: OpenCodeNativePolicyInput): AdmittedRoots {
  return {
    workspaceRoot: input.workspaceRoot,
    planRoot: input.planRoot,
    toolOutputRoot: input.toolOutputRoot,
    externalRoots: input.externalRoots ?? [],
    webSearch: input.webSearch === true,
    codeModeNestedEffectsDecided: input.codeModeNestedEffectsDecided === true,
    shellWithheld: input.shellWithheld === true,
    keikoSearch: input.keikoSearch === true,
    projectScriptsTrusted: input.projectScriptsTrusted === true,
  };
}

// Reads and planning in the workspace are allowed in every mode (ADR-0124 D1); a read of an
// accepted external reference is an `external-file` action the mode decides (#3900 AC5). A read
// tool of a managed server the human chose for this run is the human's explicit grant (#3907).
function alwaysAllowedRead(
  classification: OpenCodeNativeActionClassification,
  request: OpenCodeNativePolicyRequest,
  mcp: OpenCodeNativeMcpGrants | undefined,
): boolean {
  return (
    (classification.actionClass === "workspace-read" && classification.scope !== "external-file") ||
    runGrantedRead(request, mcp)
  );
}

type Classified =
  | OpenCodeNativeActionClassification
  | { readonly reason: OpenCodeNativePolicyDenyReason; readonly message: string };

interface AdmittedRoots {
  readonly workspaceRoot: string;
  readonly planRoot?: string | undefined;
  readonly toolOutputRoot?: string | undefined;
  readonly externalRoots?: readonly string[] | undefined;
  /** The operator admitted a web search integration. */
  readonly webSearch?: boolean | undefined;
  readonly codeModeNestedEffectsDecided?: boolean | undefined;
  readonly shellWithheld?: boolean | undefined;
  readonly keikoSearch?: boolean | undefined;
  readonly projectScriptsTrusted?: boolean | undefined;
}

function classifyCodeModeProgram(roots: AdmittedRoots): Classified {
  return roots.codeModeNestedEffectsDecided === true ? CODE_MODE_PROGRAM : EXECUTE;
}

/** The management tools of Code Mode, each decided by its own rule. */
function classifyCodeModeAction(
  request: OpenCodeNativePolicyRequest,
  roots: AdmittedRoots,
): Classified | undefined {
  switch (request.permission) {
    case OPENCODE_CODE_MODE_SESSION_MOVE:
      return classifySessionMove(request, roots.workspaceRoot);
    case OPENCODE_CODE_MODE_SESSION_RENAME:
      return classifySessionRename(request);
    case OPENCODE_CODE_MODE_WORKTREE_CREATE:
      return classifyWorktreeCreate(request);
    case OPENCODE_CODE_MODE_SCHEDULE:
      return classifySchedule(request);
    case OPENCODE_CODE_MODE_PROGRAM:
      return classifyCodeModeProgram(roots);
    default:
      return undefined;
  }
}

const SEARCH_WITHHELD = {
  reason: "unsupported-action",
  message:
    "Keiko refused this action: this session has no grep or glob tool on this computer. Search file contents with keiko_repository_search and file paths with keiko_workspace_discover.",
} as const;

function classifyNativeAction(
  request: OpenCodeNativePolicyRequest,
  roots: AdmittedRoots,
): Classified {
  const { permission } = request;
  const codeMode = classifyCodeModeAction(request, roots);
  if (codeMode !== undefined) return codeMode;
  if (permission === "websearch") return roots.webSearch === true ? EGRESS : WEBSEARCH_UNCONFIGURED;
  if (roots.keikoSearch === true && SEARCH_ACTIONS.has(permission)) return SEARCH_WITHHELD;
  if (!KNOWN_ACTIONS.has(permission))
    return {
      reason: "unsupported-action",
      message: "Keiko refused this action: it is not a classified OpenCode action.",
    };
  const pathAction = classifyPathAction(request, roots);
  if (pathAction !== undefined) return pathAction;
  if (EGRESS_ACTIONS.has(permission)) return EGRESS;
  return permission === "shell" ? classifyShellRequest(request, roots) : EXECUTE;
}

const SHELL_WITHHELD = {
  reason: "unsupported-action",
  message:
    "Keiko refused this action: this session has no shell on this computer. Run the project's checks with keiko_verification.",
} as const;

function unreadShell(why: ShellLineUnread): Classified {
  const advice =
    why === "unshowable"
      ? "It holds invisible or line-return characters; write it without them."
      : "Use a shorter command with shorter lines, or split it into separate calls.";
  return {
    reason: "nothing-to-review",
    message: `Keiko refused this action: it could not read the whole command, so nobody could be shown what would run. ${advice}`,
  };
}

function classifyShellRequest(
  request: OpenCodeNativePolicyRequest,
  roots: AdmittedRoots,
): Classified {
  if (roots.shellWithheld === true) return SHELL_WITHHELD;
  if (request.shellLineUnread !== undefined) return unreadShell(request.shellLineUnread);
  const parts = request.reportedCommands ?? request.resources;
  return savedOutputWrite(parts, roots.toolOutputRoot) ?? classifyShell(request, roots);
}

/**
 * Code Mode's `session_move` (#3903 AC4): the run's own session may change its working directory to
 * an existing directory inside the task workspace, named by its absolute, normalized path with no
 * symbolic link on the way. That is navigation inside the workspace, so it is a read in every mode;
 * the run's session tree then follows the session (`admitNativeSessionLocation`). Moving another
 * session, or to any other place, stays refused.
 */
function classifySessionMove(
  request: OpenCodeNativePolicyRequest,
  workspaceRoot: string,
): Classified {
  const target = request.targetSessionID ?? request.sessionID;
  if (target !== request.sessionID)
    return {
      reason: "unsupported-action",
      message: "Keiko refused this action: a session may move only its own working directory.",
    };
  const [directory, ...rest] = request.resources;
  if (directory === undefined || rest.length > 0 || resolve(directory) !== directory)
    return {
      reason: "unsupported-action",
      message:
        "Keiko refused this action: name one directory inside the task workspace by its absolute path.",
    };
  const guarded = guardedPaths([directory], { workspaceRoot }, READ);
  if ("reason" in guarded) return guarded;
  return openCodeNativeSessionMoveDirectory(directory, workspaceRoot) === undefined
    ? {
        reason: "workspace-escape",
        message:
          "Keiko refused this action: the target is not an existing directory inside the task workspace.",
      }
    : guarded;
}

/**
 * Code Mode's `session_rename` (#4359): it sets the title of the run's own OpenCode session and
 * nothing else (no file, command, network or repository), so like a move it is allowed in every
 * mode for the run's own session and refused for another, with one bounded single-line title.
 */
const SESSION_TITLE_MAX_CHARS = 200;

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.codePointAt(index) ?? 0;
    // C0 and C1 controls (U+0085 NEXT LINE among them) and the Unicode line and paragraph breaks.
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029)
      return true;
  }
  return false;
}

function classifySessionRename(request: OpenCodeNativePolicyRequest): Classified {
  // The calling session must be known: two missing identities never "match".
  const own = typeof request.sessionID === "string" && request.sessionID.length > 0;
  const target = request.targetSessionID ?? request.sessionID;
  const [title, ...rest] = request.resources;
  if (
    !own ||
    target !== request.sessionID ||
    title === undefined ||
    rest.length > 0 ||
    title.trim().length === 0 ||
    title.length > SESSION_TITLE_MAX_CHARS ||
    hasControlCharacter(title)
  )
    return {
      reason: "unsupported-action",
      message:
        "Keiko refused this action: a session may set only its own title, one line of at most 200 characters.",
    };
  return READ;
}

/**
 * Code Mode's `worktree_create` (#3903 AC4): a new branch and worktree of the repository, so a
 * delivery-scoped action the human decides in every mode. An approved one is provisioned by the
 * managed task-workspace owner (`opencodeNativeWorktree.ts`), never by the producer's own git call.
 */
const NATIVE_WORKTREE: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "workspace-write",
  kind: "workspace-write",
  scope: "delivery",
  risk: "high",
  label: "native-edit",
});

/**
 * A native schedule (#4271, #4546): creating, pausing, resuming or deleting a time at which Keiko
 * continues this task on its own, in the mode the human chose for it. That starts later work nobody
 * watches, so it is risky contained work: Ask for approval and Supervised workspace ask, Full
 * access allows (`NATIVE_SCHEDULE`). The producer carries it as an automation, which can also run a
 * shell command or a Code Mode program, or fire on an MCP event. Those are refused in every mode:
 * they run outside any human run with the runtime server's whole environment, outside the shell
 * scrub. A prompt that names its own recipient is refused too: it would reach another session or
 * start a subagent, and Keiko wakes only this task.
 */
const SCHEDULE_REFUSALS: ReadonlyMap<string, string> = new Map([
  [
    "trigger",
    "Keiko refused this automation: Keiko continues a task at a time, in an interval or on a cron, but not when an MCP server sends an event. Schedule it by time instead.",
  ],
  [
    "action",
    "Keiko refused this automation: it may only prompt this task again. A shell command or a Code Mode program would run without a person. Create a prompt automation instead.",
  ],
  [
    "target",
    "Keiko refused this automation: it prompts this task. Leave out the recipient, so the prompt returns to this session.",
  ],
  [
    "shape",
    "Keiko refused this automation: it carries a field Keiko does not review. Create it with a name, a time, an interval or a cron, a prompt and, if needed, when it expires.",
  ],
]);

const SCHEDULE_OPERATIONS: ReadonlySet<string> = new Set(OPENCODE_CODE_MODE_SCHEDULE_OPERATIONS);

function classifySchedule(request: OpenCodeNativePolicyRequest): Classified {
  const [operation, ...rest] = request.resources;
  if (operation === undefined || !SCHEDULE_OPERATIONS.has(operation))
    return {
      reason: "unsupported-action",
      message: "Keiko refused this action: it is not a schedule change Keiko knows.",
    };
  // The plugin names a refusal alone, right after the operation; a later resource is a line of the
  // prompt the schedule would send, which is text to decide, never a refusal marker.
  const [refusal] = rest;
  if (refusal?.startsWith("refused:") === true) {
    return {
      reason: "unsupported-action",
      message:
        SCHEDULE_REFUSALS.get(refusal.slice("refused:".length)) ??
        "Keiko refused this action: it is not a schedule change Keiko knows.",
    };
  }
  return NATIVE_SCHEDULE;
}

function classifyWorktreeCreate(request: OpenCodeNativePolicyRequest): Classified {
  const [name, ...rest] = request.resources;
  return name !== undefined && rest.length === 0 && WORKTREE_NAME.test(name)
    ? NATIVE_WORKTREE
    : {
        reason: "unsupported-action",
        message:
          "Keiko refused this action: name the new task workspace with letters, digits, dots, dashes or underscores (at most 64 characters).",
      };
}

/**
 * `directory` when it is an existing directory inside the workspace that no symbolic link reaches:
 * its physical path is the workspace's physical path plus the same relative path.
 */
function openCodeNativeSessionMoveDirectory(
  directory: string,
  workspaceRoot: string,
): string | undefined {
  const contained = workspaceRelative(directory, workspaceRoot);
  if (contained === undefined || !isAbsolute(directory)) return undefined;
  const physical = physicalPathIfPresent(directory);
  if (physical === undefined || !statSync(physical).isDirectory()) return undefined;
  return physical === join(realpathSync(workspaceRoot), contained) ? directory : undefined;
}

function physicalPathIfPresent(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

export const MCP_RESOURCE_PERMISSIONS: ReadonlySet<string> = new Set([
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
]);
// A local MCP server is a process Keiko starts in the run's sandbox: its read tools are a vetted
// command, its write tools a risky one. A remote server is internet use, whatever the tool says.
const MCP_LOCAL_READ: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "command-execution",
  kind: "command-execution",
  scope: "workspace-contained",
  risk: "low",
  label: "native-mcp",
});
const MCP_LOCAL_WRITE: OpenCodeNativeActionClassification = Object.freeze({
  ...MCP_LOCAL_READ,
  risk: "high",
});
const MCP_REMOTE: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "network-egress",
  kind: "network-egress",
  scope: "internet",
  risk: "medium",
  label: "native-mcp",
});

/**
 * An MCP tool or resource action the registry admits, or undefined to fall through to the native
 * classification (which refuses what it does not know). A resource action names its servers in its
 * resources (`probe`, or `probe:<uri>` for a read); every one must be admitted.
 */
function classifyMcpAction(
  request: OpenCodeNativePolicyRequest,
  mcp: OpenCodeNativeMcpGrants | undefined,
): OpenCodeNativeActionClassification | undefined {
  if (mcp === undefined) return undefined;
  const grant = mcp.actions.get(request.permission);
  if (grant !== undefined) {
    if (grant.remote) return MCP_REMOTE;
    return grant.risk === "write" ? MCP_LOCAL_WRITE : MCP_LOCAL_READ;
  }
  if (!MCP_RESOURCE_PERMISSIONS.has(request.permission) || request.resources.length === 0)
    return undefined;
  const servers = request.resources.map((resource) =>
    mcp.servers.get(resource.split(":")[0] ?? ""),
  );
  if (servers.includes(undefined)) return undefined;
  return servers.some((server) => server?.remote === true) ? MCP_REMOTE : MCP_LOCAL_READ;
}

const READ: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "workspace-read",
  kind: "workspace-write",
  scope: "workspace-contained",
  risk: "low",
  label: "native-read",
});
/** A read in an accepted external reference: decided by the mode's `external-file` row. */
const EXTERNAL_READ: OpenCodeNativeActionClassification = Object.freeze({
  ...READ,
  scope: "external-file",
});
const EDIT: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "workspace-write",
  kind: "workspace-write",
  scope: "workspace-contained",
  risk: "medium",
  label: "native-edit",
});
/** A native schedule change (`classifySchedule`): risky contained work, never routine. */
const NATIVE_SCHEDULE: OpenCodeNativeActionClassification = Object.freeze({
  ...EDIT,
  risk: "high",
  label: "native-schedule",
});
const EGRESS: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "network-egress",
  kind: "network-egress",
  scope: "internet",
  risk: "medium",
  label: "native-egress",
});
/**
 * The Code Mode program itself (#4359). It asserts no permission and can do nothing but call its
 * nested tools, each of which reaches this policy as its own decision on a runtime whose pin says
 * so; such a program is a plain computation and passes in every mode. Anywhere else it keeps the
 * command-execution decision (ask below Full access) and its text for the human to review; a
 * request that offers none is refused as having nothing to review.
 */
const CODE_MODE_PROGRAM: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "workspace-read",
  kind: "workspace-write",
  scope: "workspace-contained",
  risk: "low",
  label: "native-read",
});
const EXECUTE: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "command-execution",
  kind: "command-execution",
  scope: "workspace-contained",
  risk: "high",
  label: "native-execute",
});
const SHELL_VETTED: OpenCodeNativeActionClassification = Object.freeze({
  actionClass: "command-execution",
  kind: "command-execution",
  scope: "workspace-contained",
  risk: "low",
  label: "native-shell",
});
const SHELL_UNVETTED: OpenCodeNativeActionClassification = Object.freeze({
  ...SHELL_VETTED,
  risk: "high",
});

/**
 * Path resources of read and edit actions: OpenCode reports workspace-relative or absolute paths.
 * A path that leaves the workspace is a hard denial in every mode, and so is a path the shared
 * sensitive-path policy denies (`.env`, keys, credential stores, ADR-0129 D3).
 */
function guardedPaths(
  resources: readonly string[],
  roots: AdmittedRoots,
  classification: OpenCodeNativeActionClassification,
  loadsInstructions = false,
): Classified {
  for (const resource of resources) {
    const refusal = refusedPath(resource, roots, loadsInstructions);
    if (refusal !== undefined) return refusal;
  }
  return classification;
}

interface PathRefusal {
  readonly reason: OpenCodeNativePolicyDenyReason;
  readonly message: string;
}

const PATH_ALIASED: PathRefusal = Object.freeze({
  reason: "path-unresolvable",
  message:
    "Keiko refused this action: Windows can read this spelling as another name. Use the file's plain path inside the task workspace, without a trailing dot or space, a colon after the file name or a device name.",
});
const PATH_ESCAPE: PathRefusal = Object.freeze({
  reason: "workspace-escape",
  message: "Keiko refused this action: the path is outside the task workspace.",
});
const PATH_SENSITIVE: PathRefusal = Object.freeze({
  reason: "sensitive-path",
  message: "Keiko refused this action: the path is a protected sensitive file.",
});
const PATH_LINK_ESCAPE: PathRefusal = Object.freeze({
  reason: "workspace-escape",
  message:
    "Keiko refused this action: the path leads outside the task workspace through a symbolic link.",
});
const PATH_LINK_SENSITIVE: PathRefusal = Object.freeze({
  reason: "sensitive-path",
  message:
    "Keiko refused this action: the path leads to a protected sensitive file through a symbolic link.",
});
const PATH_HARD_LINK: PathRefusal = Object.freeze({
  reason: "linked-file",
  message:
    "Keiko refused this action: the file, or an AGENTS.md instruction file the read would load, is a hard link that can name a file outside the task workspace.",
});
const PATH_UNRESOLVABLE: PathRefusal = Object.freeze({
  reason: "path-unresolvable",
  message:
    "Keiko refused this action: the path cannot be resolved (too many links, a name that is too long, or no permission). Use a plain path inside the task workspace.",
});

function refusedPath(
  resource: string,
  roots: AdmittedRoots,
  loadsInstructions: boolean,
): PathRefusal | undefined {
  const contained = admittedRelative(resource, roots);
  if (contained === undefined) return PATH_ESCAPE;
  if (contained.length > 0 && isDenied(contained)) return PATH_SENSITIVE;
  const physical = physicalRefusal(resource, roots.workspaceRoot);
  if (physical !== undefined) return physical;
  return linkedInWorkspace(resource, roots.workspaceRoot, loadsInstructions)
    ? PATH_HARD_LINK
    : undefined;
}

/**
 * The lexical checks read a pathname; a symbolic link inside the workspace can make it name
 * `~/.ssh/id_rsa`, `.env` or `.git/hooks/pre-commit`. The same containment and sensitive-path rules
 * therefore run again on where the path physically resolves (#4271). A plan-directory path is not
 * a workspace path and keeps its own link-free rule.
 */
function physicalRefusal(resource: string, workspaceRoot: string): PathRefusal | undefined {
  if (workspaceRelative(resource, workspaceRoot) === undefined) return undefined;
  const physical = physicalWorkspacePath(resource, workspaceRoot);
  if (physical.kind === "escape") return PATH_LINK_ESCAPE;
  return physical.relative.length > 0 && isDenied(physical.relative)
    ? PATH_LINK_SENSITIVE
    : undefined;
}

/** The instruction file the producer's read tool loads from every directory it passes. */
const READ_INSTRUCTION_FILE = "AGENTS.md";

/**
 * A pathname names exactly one file only while that file has one link (PR #4064 review): a hard
 * link inside the workspace can alias a protected file or one outside it, and no pathname or
 * realpath check resolves it. An existing regular file a read or edit touches must therefore have
 * one link, and so must every `AGENTS.md` between a read target and the workspace root, which the
 * producer's read tool loads as instructions without asking. The kernel refuses a sandboxed link to
 * a file the run may not read, so such an alias can only predate the run.
 */
function linkedInWorkspace(
  resource: string,
  workspaceRoot: string,
  instructions: boolean,
): boolean {
  const contained = workspaceRelative(resource, workspaceRoot);
  if (contained === undefined) return false;
  const root = resolve(workspaceRoot);
  const target = resolve(root, contained);
  const stat = lstatIfPresent(target);
  if (multiplyLinked(stat)) return true;
  if (!instructions) return false;
  let directory = stat?.isDirectory() === true ? target : dirname(target);
  while (!relative(root, directory).startsWith("..")) {
    if (instructionFileAliased(join(directory, READ_INSTRUCTION_FILE), root)) return true;
    if (directory === root) return false;
    directory = dirname(directory);
  }
  return false;
}

/**
 * An `AGENTS.md` the producer's read tool would load that is a hard link, or a symbolic link whose
 * target leaves the workspace or is a protected file (the link is followed when it is loaded).
 */
function instructionFileAliased(file: string, root: string): boolean {
  const stat = lstatIfPresent(file);
  if (multiplyLinked(stat)) return true;
  return stat?.isSymbolicLink() === true && physicalRefusal(file, root) !== undefined;
}

function multiplyLinked(stat: Stats | undefined): boolean {
  return stat?.isFile() === true && stat.nlink > 1;
}

/** The path-bearing actions; `undefined` for every other action. */
/** The paths a path action names; `undefined` for every other action. */
function namedPaths(request: OpenCodeNativePolicyRequest): readonly string[] | undefined {
  const { permission, resources, searchPath } = request;
  if (permission === "external_directory") return externalDirectoryPaths(resources);
  if (SEARCH_ACTIONS.has(permission)) return searchPath === undefined ? [] : [searchPath];
  return READ_ACTIONS.has(permission) || EDIT_ACTIONS.has(permission) ? resources : undefined;
}

/** `skill://…` and the like name a resource of the runtime, not a file Windows could respell. */
const RUNTIME_RESOURCE = /^(?!file:)[a-z][a-z\d+.-]+:\/\//iu;
/** Read-class actions whose resources are names (a skill, an agent, a question), not files. */
const NAME_ACTIONS = new Set(["skill", "subagent", "question", "todowrite", "doom_loop"]);

function aliasedOnWindows(request: OpenCodeNativePolicyRequest): boolean {
  if (process.platform !== "win32" || NAME_ACTIONS.has(request.permission)) return false;
  const target = request.externalTarget === undefined ? [] : [request.externalTarget];
  const named = namedPaths(request);
  if (named === undefined) return false;
  return [...named, ...target].some(
    (path) => !RUNTIME_RESOURCE.test(path) && windowsAliasingSpelling(path),
  );
}

function classifyPathAction(
  request: OpenCodeNativePolicyRequest,
  roots: AdmittedRoots,
): Classified | undefined {
  return aliasedOnWindows(request) ? PATH_ALIASED : classifyNamedPaths(request, roots);
}

function classifyNamedPaths(
  request: OpenCodeNativePolicyRequest,
  roots: AdmittedRoots,
): Classified | undefined {
  const { permission, resources } = request;
  if (permission === "external_directory") return externalDirectory(resources, roots);
  // A glob/grep resource is a search pattern (`/api/users`, `*.pem`), not a path: only the searched
  // directory is a path, and the kernel boundary keeps credential files unreadable regardless.
  if (SEARCH_ACTIONS.has(permission)) {
    const searched = request.searchPath === undefined ? [] : [request.searchPath];
    return outsideWorkspaceRead(searched, roots) ?? guardedPaths(searched, roots, READ);
  }
  if (READ_ACTIONS.has(permission))
    return (
      outsideWorkspaceRead(resources, roots) ??
      guardedPaths(resources, roots, READ, permission === "read" || permission === "list")
    );
  // The plan agent's notes live in the run's private plan directory, not in the workspace: writing
  // them is planning, allowed in every mode like a read (standalone OpenCode does not ask either).
  if (EDIT_ACTIONS.has(permission))
    return guardedPaths(resources, roots, onlyInPlanRoot(resources, roots) ? READ : EDIT);
  return undefined;
}

function onlyInPlanRoot(resources: readonly string[], roots: AdmittedRoots): boolean {
  const { planRoot } = roots;
  return (
    planRoot !== undefined &&
    resources.length > 0 &&
    resources.every((resource) => physicallyInPlanRoot(resource, planRoot))
  );
}

/**
 * A plan note is exempt from workspace-edit approval only when its path names a file physically
 * inside the plan directory (#3897 review): no existing component between the run's private state
 * and the target is a symbolic link, and an existing target is a regular file with one link. The
 * kernel's link-free rule on the plan directory keeps that true after this check.
 */
function physicallyInPlanRoot(target: string, planRoot: string): boolean {
  if (!isAbsolute(target) || workspaceRelative(target, planRoot) === undefined) return false;
  const trusted = dirname(dirname(dirname(planRoot)));
  const resolved = resolve(target);
  let current = trusted;
  for (const part of relative(trusted, resolved).split(sep)) {
    current = join(current, part);
    const stat = lstatIfPresent(current);
    if (stat === undefined) return true;
    if (stat.isSymbolicLink()) return false;
    const last = current === resolved;
    if (last ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory()) return false;
  }
  return true;
}

function lstatIfPresent(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Relative to the workspace, or to the plan root for an absolute path inside it. */
function admittedRelative(resource: string, roots: AdmittedRoots): string | undefined {
  const inWorkspace = workspaceRelative(resource, roots.workspaceRoot);
  if (inWorkspace !== undefined || roots.planRoot === undefined) return inWorkspace;
  return isAbsolute(resource) ? workspaceRelative(resource, roots.planRoot) : undefined;
}

/**
 * OpenCode checks a directory outside the workspace before reading or editing in it. The run's plan
 * directory is admitted like the workspace, an accepted external reference as an external read
 * (#3900 AC5); every other external directory stays a hard denial.
 */
function externalDirectory(resources: readonly string[], roots: AdmittedRoots): Classified {
  const directories = externalDirectoryPaths(resources);
  const within = (root: string | undefined): boolean =>
    root !== undefined &&
    directories.length > 0 &&
    directories.every(
      (directory) => isAbsolute(directory) && workspaceRelative(directory, root) !== undefined,
    );
  if (within(roots.planRoot)) return READ;
  if (within(roots.toolOutputRoot))
    return toolOutputRootLinkFree(roots.toolOutputRoot ?? "") ? READ : PATH_LINK_ESCAPE;
  if ((roots.externalRoots ?? []).some((root) => within(root))) return EXTERNAL_READ;
  return {
    reason: "workspace-escape",
    message: "Keiko refused this action: files outside the task workspace are not accessible.",
  };
}

function externalDirectoryPaths(resources: readonly string[]): readonly string[] {
  return resources.map((resource) => resource.replace(/[\\/]\*$/u, ""));
}

/** What a person approves on an `external_directory` card: one concrete target in its directories. */
export interface OpenCodeExternalTargetApproval {
  readonly target: string;
  readonly directories: readonly string[];
}

/**
 * The concrete target and the directories of an `external_directory` ask, or `undefined` for every
 * other ask and for one that names no absolute target. OpenCode asks it before a read, list or
 * search outside the workspace and then asks that tool's own permission from the same call, so
 * below Full access one read of an accepted external reference reached the person as two cards
 * (parity row C08). The card names the target, so the approval covers that target only.
 */
export function openCodeExternalDirectoryAsk(
  request: OpenCodeNativePolicyRequest,
): OpenCodeExternalTargetApproval | undefined {
  if (request.permission !== "external_directory") return undefined;
  const target = request.externalTarget;
  const directories = externalDirectoryPaths(request.resources);
  if (target === undefined || !isAbsolute(target) || directories.length === 0) return undefined;
  return directories.every((directory) => isAbsolute(directory))
    ? { target, directories }
    : undefined;
}

/**
 * Whether a person's approval of a call's external target covers this ask of the same call: a read
 * or list of exactly that target, which resolves physically inside one of the approved directories
 * (a link that leaves them needs a decision of its own). A search names a pattern the first card
 * did not show, and every other action is not a read: each is decided on its own.
 */
export function openCodeExternalReadCovered(
  request: OpenCodeNativePolicyRequest,
  approval: OpenCodeExternalTargetApproval,
): boolean {
  if (request.permission !== "read" && request.permission !== "list") return false;
  const [path, ...rest] = request.resources;
  return (
    path !== undefined &&
    rest.length === 0 &&
    openCodeSameExternalPath(path, approval.target) &&
    openCodeExternalTargetContained(approval)
  );
}

/** The host's path rules: `win32` on Windows, `posix` elsewhere. */
type HostPath = typeof posix;

const HOST_PATH: HostPath = sep === "\\" ? win32 : posix;

/**
 * Whether two absolute spellings name the same path under the host's own rules. The read call names
 * its path as the person's system spells it, while OpenCode writes a permission resource with `/`
 * (`FileAccess`), so on Windows `C:\ext\a.md` and `C:/ext/a.md` are one file, as are two spellings that
 * differ only in case (a Windows short name or a stripped trailing dot is not folded, so such a
 * spelling is asked again). A relative spelling, or one with a `.` or `..` segment, is never the
 * same: resolving `..` by text names the parent of a link's own folder, while the system opens the
 * parent of the link's target.
 */
export function openCodeSameExternalPath(
  left: string,
  right: string,
  host: HostPath = HOST_PATH,
): boolean {
  if (!host.isAbsolute(left) || !host.isAbsolute(right)) return false;
  if (hasDotSegment(left, host) || hasDotSegment(right, host)) return false;
  const a = host.resolve(left);
  const b = host.resolve(right);
  return host.sep === "\\" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function hasDotSegment(path: string, host: HostPath): boolean {
  const separators = host.sep === "\\" ? /[\\/]/u : /\//u;
  return path.split(separators).some((segment) => segment === "." || segment === "..");
}

/** Whether the approved target still resolves inside one of its approved directories. */
export function openCodeExternalTargetContained(approval: OpenCodeExternalTargetApproval): boolean {
  const physical = physicalPathIfPresent(approval.target);
  return (
    physical !== undefined &&
    approval.directories.some((directory) => {
      const root = physicalPathIfPresent(directory);
      return root !== undefined && workspaceRelative(physical, root) !== undefined;
    })
  );
}

/**
 * A read or search inside one accepted external reference (#3900 AC5): an `external-file` read the
 * run's mode decides, with the same sensitive-path and hard-link refusals as inside the workspace.
 * `undefined` when a path is not inside one, so the workspace rules decide it.
 */
function externalRead(paths: readonly string[], roots: AdmittedRoots): Classified | undefined {
  return readWithinRoots(paths, roots.externalRoots ?? [], EXTERNAL_READ);
}

/** A read inside a root outside the workspace the run admits: the saved output or a reference. */
function outsideWorkspaceRead(
  paths: readonly string[],
  roots: AdmittedRoots,
): Classified | undefined {
  return toolOutputRead(paths, roots) ?? externalRead(paths, roots);
}

/**
 * A read or search inside the directory the runtime saves a shortened result's full output in: an
 * ordinary read (the model's own output, not an external file), with the same refusals as an
 * accepted external reference.
 */
function toolOutputRead(paths: readonly string[], roots: AdmittedRoots): Classified | undefined {
  const root = roots.toolOutputRoot;
  if (root === undefined) return undefined;
  const inside = readWithinRoots(paths, [root], READ);
  return inside !== undefined && !toolOutputRootLinkFree(root) ? PATH_LINK_ESCAPE : inside;
}

/**
 * The saved-output directory is the model's own data, but its parents are inside the run's private
 * state, which a shell may write. It is admitted only while no component between the run's private
 * root and the directory is a link: a replaced directory would otherwise name any place its target
 * does (the physical check resolves the root itself). A missing directory has nothing to read.
 *
 * Defense in depth, not a security boundary: the lstat walk is check-then-use. That is acceptable
 * because the private state belongs to the same user and the kernel's read boundary still applies
 * to whatever the directory is replaced with after the check.
 */
function toolOutputRootLinkFree(root: string): boolean {
  const target = resolve(root);
  let current = resolve(target, "..", "..", "..", "..", "..");
  for (const part of relative(current, target).split(sep)) {
    current = join(current, part);
    const stat = lstatIfPresent(current);
    if (stat === undefined) return true;
    if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
  }
  return true;
}

function readWithinRoots(
  paths: readonly string[],
  candidates: readonly string[],
  admitted: OpenCodeNativeActionClassification,
): Classified | undefined {
  const root = candidates.find(
    (candidate) =>
      paths.length > 0 &&
      paths.every((path) => isAbsolute(path) && workspaceRelative(path, candidate) !== undefined),
  );
  if (root === undefined) return undefined;
  for (const path of paths) {
    const contained = workspaceRelative(path, root) ?? "";
    if (contained.length > 0 && isDenied(contained)) return PATH_SENSITIVE;
    const physical = physicalRefusal(path, root);
    if (physical !== undefined) return physical;
    if (linkedInWorkspace(path, root, false))
      return {
        reason: "linked-file",
        message:
          "Keiko refused this action: the file is a hard link that can name a file outside the accepted reference.",
      };
  }
  return admitted;
}

/**
 * The workspace files an admitted native `edit` check names, workspace-relative as the runtime's
 * own diff names them; plan notes and anything outside the workspace are not workspace files.
 */
export function openCodeNativeEditFiles(
  request: Pick<OpenCodeNativePolicyRequest, "permission" | "resources">,
  workspaceRoot: string,
): readonly string[] {
  if (!EDIT_ACTIONS.has(request.permission)) return [];
  return request.resources.flatMap((resource) => {
    const file = workspaceRelative(resource, workspaceRoot);
    return file === undefined || file === "" ? [] : [file];
  });
}

export { workspaceRelative };

/**
 * A reserved Git or gh invocation at a command position anywhere in the text: the start, after a
 * list operator, `(` or a backtick, or inside a quoted string that a shell or interpreter executes
 * (`sh -c "git push"`, `node -e "…execSync('git push')"`, `eval "git push"`). A quoted mention passed
 * to an ordinary program (`grep -rn "git push" docs`) is data, not a command. Each fragment is read
 * by the same tokenizer as a plain segment, so the scan stays linear in the command.
 */
function reservedInvocationInText(command: string): boolean {
  let start = 0;
  let opener = "";
  for (let index = 0; index <= command.length; index += 1) {
    const char = command.charAt(index);
    if (index < command.length && !COMMAND_DELIMITERS.has(char)) continue;
    const fragment = command.slice(start, index);
    if (executedFragment(opener, command.slice(0, Math.max(0, start - 1))))
      if (reservedInvocation(commandTokens(fragment))) return true;
    opener = char;
    start = index + 1;
  }
  return false;
}

const COMMAND_DELIMITERS = new Set([";", "&", "|", "(", "`", "'", '"']);
const QUOTES = new Set(["'", '"']);
const EXECUTING_PREFIX = /(?:(?:^|\s)-[A-Za-z]*[ceS]|\(|(?:^|\s)(?:eval|exec|xargs))\s*$/u;

function executedFragment(opener: string, before: string): boolean {
  return !QUOTES.has(opener) || EXECUTING_PREFIX.test(before);
}

/** Read-only forms of otherwise reserved Git subcommands stay available (status-like listings). */
const READ_ONLY_BRANCH_FLAGS = new Set([
  "--show-current",
  "-a",
  "--all",
  "-r",
  "--remotes",
  "-v",
  "-vv",
  "--verbose",
  "-l",
  "--list",
  "--no-color",
  "--color",
]);

const CONFIG_READ_OPTIONS = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l"]);
const CONFIG_WRITE_OPTIONS = new Set([
  "--add",
  "--replace-all",
  "--unset",
  "--unset-all",
  "--rename-section",
  "--remove-section",
  "--edit",
  "-e",
]);

/** `git config` reads only through an explicit read option or the `get`/`list` verbs. */
function readOnlyConfig(args: readonly string[]): boolean {
  const [first] = args;
  if (first === "get" || first === "list") return true;
  return (
    args.some((arg) => CONFIG_READ_OPTIONS.has(arg)) &&
    !args.some((arg) => CONFIG_WRITE_OPTIONS.has(arg))
  );
}

const READ_ONLY_GIT_FORMS: Readonly<Record<string, (args: readonly string[]) => boolean>> = {
  branch: (args) => args.every((arg) => READ_ONLY_BRANCH_FLAGS.has(arg)),
  stash: ([first]) => first === "list" || first === "show",
  remote: (args) =>
    args.every((arg) => arg === "-v" || arg === "--verbose") || args[0] === "get-url",
  tag: ([first]) => first === undefined || first === "-l" || first === "--list",
  worktree: ([first]) => first === "list",
  submodule: ([first]) => first === "status",
  config: readOnlyConfig,
  "symbolic-ref": (args) =>
    args.filter((arg) => !arg.startsWith("-")).length <= 1 &&
    args.every(
      (arg) => arg === "-q" || arg === "--quiet" || arg === "--short" || !arg.startsWith("-"),
    ),
  reflog: ([first]) => first === undefined || first === "show" || first === "exists",
  notes: ([first]) => first === undefined || first === "list" || first === "show",
};

function isReadOnlyGitForm(subcommand: string, args: readonly string[]): boolean {
  const form = Object.hasOwn(READ_ONLY_GIT_FORMS, subcommand)
    ? READ_ONLY_GIT_FORMS[subcommand]
    : undefined;
  return form?.(args) === true;
}

/** Configuration keys (any case) that make Git run a program, resolve another subcommand or load a file. */
const EXECUTING_CONFIG_KEYS: readonly RegExp[] = [
  /^alias\..+/iu,
  /^help\.autocorrect$/iu,
  /^core\.(?:fsmonitor|sshcommand|hookspath|pager|editor|askpass|gitproxy)$/iu,
  /^sequence\.editor$/iu,
  /^diff\.external$/iu,
  /^diff\..+\.(?:textconv|command)$/iu,
  /^(?:difftool|mergetool)\..+\.(?:cmd|path)$/iu,
  /^merge\..+\.driver$/iu,
  /^filter\..+\.(?:clean|smudge|process)$/iu,
  /^credential(?:\..+)?\.helper$/iu,
  /^gpg\.program$/iu,
  /^gpg\..+\.program$/iu,
  /^pager\..+/iu,
  /^include\.path$/iu,
  /^includeif\..+/iu,
  /^remote\..+\.(?:uploadpack|receivepack)$/iu,
  /^url\..+\.(?:insteadof|pushinsteadof)$/iu,
  /^uploadpack\.packobjectshook$/iu,
  /^(?:browser|man|trailer)\..+\.cmd$/iu,
  /^web\.browser$/iu,
];

function configKeyExecutes(assignment: string): boolean {
  const equals = assignment.indexOf("=");
  const key = equals < 0 ? assignment : assignment.slice(0, equals);
  return EXECUTING_CONFIG_KEYS.some((pattern) => pattern.test(key));
}

/** The `<key>=…` a global option carries: `-c <key>=…`, `--config-env <key>=…` or `--config-env=<key>=…`. */
function configAssignment(tokens: readonly string[], index: number): string | undefined {
  const token = tokens[index] ?? "";
  if (token.startsWith("--config-env=")) return token.slice(13);
  return token === "-c" || token === "--config-env" ? tokens[index + 1] : undefined;
}

/** A `-c <key>=…` or `--config-env <key>=…` among Git's global options whose key runs a program. */
function gitConfigExecutes(tokens: readonly string[]): boolean {
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (!token.startsWith("-")) return false;
    const assignment = configAssignment(tokens, index);
    if (assignment !== undefined && configKeyExecutes(assignment)) return true;
    if (GIT_OPTIONS_WITH_VALUE.has(token)) index += 1;
  }
  return false;
}

/** Git options that may precede the subcommand without changing what runs; anything else is risky. */
const GIT_KNOWN_FLAGS: ReadonlySet<string> = new Set([
  "--no-pager",
  "--no-optional-locks",
  "-P",
  "-p",
  "--paginate",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--no-advice",
  "--bare",
  "--version",
  "--help",
  "-v",
  "-h",
  "--html-path",
  "--man-path",
  "--info-path",
]);
const GH_KNOWN_FLAGS: ReadonlySet<string> = new Set(["--help", "--version", "-h"]);
const OPTION_WITH_ATTACHED_VALUE =
  /^(?:--git-dir|--work-tree|--namespace|--exec-path|--attr-source|--super-prefix|--config-env|--repo|--hostname)=/u;

/**
 * Fail closed before the subcommand: an option of Git or gh that is on no closed list may take a
 * value of its own, and then the word after it would be read as the subcommand wrongly.
 */
function unknownLeadingOption(tokens: readonly string[], program: "git" | "gh"): boolean {
  const known = program === "git" ? GIT_KNOWN_FLAGS : GH_KNOWN_FLAGS;
  const withValue = program === "git" ? GIT_OPTIONS_WITH_VALUE : GH_OPTIONS_WITH_VALUE;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    if (!token.startsWith("-")) return false;
    if (withValue.has(token)) index += 1;
    else if (!known.has(token) && !OPTION_WITH_ATTACHED_VALUE.test(token)) return true;
  }
  return false;
}

function reservedTokens(tokens: readonly string[]): boolean {
  const [program] = tokens;
  if ((program === "git" || program === "gh") && unknownLeadingOption(tokens, program)) return true;
  if (program === "git" && gitConfigExecutes(tokens)) return true;
  const subcommand = subcommandOf(tokens);
  if (subcommand === undefined) return false;
  if (program === "gh") return RESERVED_GH_SUBCOMMANDS.has(subcommand);
  if (program !== "git" || !RESERVED_GIT_SUBCOMMANDS.has(subcommand.toLowerCase())) return false;
  return !isReadOnlyGitForm(subcommand, tokens.slice(tokens.indexOf(subcommand) + 1));
}

/**
 * Programs that run another command given in their own arguments (`find -exec git push \;`,
 * `xargs git push`, `timeout 5 git push`, `npx git push`). The inner command is classified exactly
 * like a plain segment, so wrapping a delivery command in one never evades its reservation.
 */
const RUNNER_PROGRAMS = new Set([
  "find",
  "xargs",
  "timeout",
  "watch",
  "parallel",
  "setsid",
  "stdbuf",
  "ionice",
  "chrt",
  "taskset",
  "flock",
  "strace",
  "sudo",
  "doas",
  "npx",
  "bunx",
  "pnpx",
]);
/** `npm exec`, `pnpm exec`/`dlx`, `yarn exec`/`dlx` and `bun x` run a binary the same way. */
const PACKAGE_RUNNER_SUBCOMMANDS = new Set(["exec", "x", "dlx"]);

function runsAnotherCommand(tokens: readonly string[]): boolean {
  const [program] = tokens;
  if (program === undefined) return false;
  if (RUNNER_PROGRAMS.has(program)) return true;
  return VETTED_PACKAGE_MANAGERS.has(program) && PACKAGE_RUNNER_SUBCOMMANDS.has(tokens[1] ?? "");
}

/** A reserved Git or gh command at any argument position of a runner. */
function reservedInRunner(tokens: readonly string[]): boolean {
  if (!runsAnotherCommand(tokens)) return false;
  for (let index = 1; index < tokens.length; index += 1) {
    if (reservedTokens(invocationTokens(tokens.slice(index)))) return true;
  }
  return false;
}

function reservedInvocation(tokens: readonly string[]): boolean {
  return reservedTokens(tokens) || reservedInRunner(tokens);
}

/**
 * A segment is reserved when either reading of it is: the whitespace tokens (quotes uninterpreted,
 * the conservative view) or the words a shell reads (`git 'push'` is `git push`).
 */
function reservedSegment(segment: string): boolean {
  if (reservedInvocation(commandTokens(segment))) return true;
  const words = shellWords(segment);
  return words !== undefined && reservedInvocation(invocationTokens(words));
}

// ---------------------------------------------------------------------------------------------
// Reserved Git behind shell expansion
// ---------------------------------------------------------------------------------------------

/**
 * Everything above reads the command's source tokens, but the shell runs the words it builds from
 * them: expansion, substitution, quoting, variables, `eval`, nested shells, aliases and functions
 * all decide the executable and the subcommand after the classifier has looked. So the rule is:
 * when the exact words cannot be read from the text, a command that could invoke Git or gh is
 * refused like the reserved operation it may turn out to be. "Could invoke" means the executable is
 * not statically known (a variable, a substitution, a glob), or it is Git or gh whose subcommand is
 * not statically known, or it is a launcher, shell, `eval`, `source`, alias or function definition
 * through which a command line the classifier cannot read reaches a shell. A command whose
 * executable is statically something else keeps its ordinary classification, whatever its
 * arguments expand to. Script files, build tools and interpreters that call Git on their own are
 * outside what a source-text classifier can read.
 */
const MAX_INDIRECTION = 6;
const LINE_CONTINUATION = /\\\r?\n/gu;
const GIT_HINT = /git|\bgh\b|[$`]/iu;
/** Stand-ins for a word the shell builds: whole as one word, or possibly split into several. */
const OPAQUE = "\uE000";
const SPLITTING = "\uE001";
// The separator is optional, so the attached form (`-calias.x=…`) is covered as well.
const GIT_ALIAS_OPTION =
  /(?:^|\s)(?:-c|--config-env)[\s=]?(?:[Aa][Ll][Ii][Aa][Ss]\.|[\uE000\uE001])/u;
const GIT_CONFIG_ENVIRONMENT = /^GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_|VALUE_)/u;
/** Git environment that makes Git run a program or read another configuration file. */
const GIT_EXECUTING_ENVIRONMENT =
  /^(?:GIT_SSH_COMMAND|GIT_SSH|GIT_EXTERNAL_DIFF|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|GIT_PROXY_COMMAND|GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXEC_PATH|GIT_TEMPLATE_DIR)\+?=/iu;
/**
 * A pager or editor set to a program that takes no input from the model and runs nothing else: the
 * usual way to read Git output without a pager. Any other value, and any value the shell builds,
 * stays a risk.
 */
const HARMLESS_GIT_PROGRAM = /^(?:GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR)=(?:cat|true|:)?$/u;
const CONTROL_WORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "do",
  "while",
  "until",
  "!",
  "{",
  "coproc",
]);
const SHORT_OPTION_CLUSTER = /^-[A-Za-z]+$/u;
/** A short option cluster of a shell that carries `-c` (`-c`, `-lc`, `-ec`). */
function isShellCommandOption(text: string): boolean {
  return SHORT_OPTION_CLUSTER.test(text) && text.includes("c");
}
const STDIN_SCRIPT = /^(?:\/dev\/(?:stdin|fd\/\d+)|\/proc\/self\/fd\/\d+)$/u;
const FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/u;
const ENV_SPLIT_OPTION = /^(?:-S|--split-string=?)/u;
const COMMAND_OPTION_CLUSTER = /^-[pvV]+$/u;
/** `command -v` or `-V` in any cluster with `-p`: a lookup, which runs nothing. */
function isCommandLookupOption(text: string): boolean {
  return COMMAND_OPTION_CLUSTER.test(text) && /[vV]/u.test(text);
}

interface Launch {
  readonly depth: number;
  /** The arguments continue on standard input (`xargs git`): a missing subcommand may arrive there. */
  readonly openEnded: boolean;
  /** The here-document or here-string the command reads, when the text names it. */
  readonly stdin: string | undefined;
}
type ProgramRisk = (words: readonly ShellWord[], launch: Launch) => boolean;

/** The static text before a word's first expansion when it ends in `=` (`--git-dir=`, `color.ui=`). */
function staticPrefix(word: ShellWord): string {
  const cut = word.text.search(/[$`]/u);
  const prefix = cut < 0 ? "" : word.text.slice(0, cut);
  return prefix.endsWith("=") ? prefix : "";
}

/**
 * A word as the classifier reads it once the shell has expanded it. A word that stays one word keeps
 * its static option prefix (`--git-dir=…`), so only its value is unknown; one that may split into
 * several is wholly unknown.
 */
function placeholder(word: ShellWord): string {
  if (!word.dynamic) return word.text;
  return word.splits ? SPLITTING : staticPrefix(word) + OPAQUE;
}

/** A program by name: basename, without case or `.exe`, `hub` as `git`; `/usr/bin/Git.exe` is `git`. */
function programKey(written: string): string {
  return programIdentity(written)
    .toLowerCase()
    .replace(/\.exe$/u, "");
}

/** The program a word names by its basename; undefined when the shell decides it at run time. */
function programName(word: ShellWord): string | undefined {
  const tail = word.text.slice(
    Math.max(word.text.lastIndexOf("/"), word.text.lastIndexOf("\\")) + 1,
  );
  if (word.dynamic && !/^[\w.+-]+$/u.test(tail)) return undefined;
  return programKey(tail);
}

const GIT_FAMILY: ReadonlySet<string> = new Set(["git", "gh"]);

/** A static word that names Git or gh as a program (an option such as `--git-dir=/x/git` does not). */
function namesGit(word: ShellWord): boolean {
  return !word.dynamic && !word.text.startsWith("-") && GIT_FAMILY.has(programKey(word.text));
}

const LOOKUP_COMMAND = /^(?:command\s+-v|which|type\s+-p)\s+([\w.+-]+)$/u;

/** The inside of a word that is exactly one `$(…)` or one backtick substitution. */
function substitutionBody(text: string): string | undefined {
  if (text.startsWith("$(") && text.endsWith(")")) return text.slice(2, -1);
  if (text.length >= 2 && text.startsWith("`") && text.endsWith("`")) return text.slice(1, -1);
  return undefined;
}

/** The program a lookup substitution names (`$(command -v node)` names `node`). */
function lookedUpProgram(text: string): string | undefined {
  const body = substitutionBody(text);
  return body === undefined ? undefined : LOOKUP_COMMAND.exec(body.trim())?.[1];
}

/**
 * `$(command -v X)` and `$(which X)` name the program X: read as the static word X, unless X is Git
 * or gh, which keeps the word dynamic (a path to Git the shell builds is never an ordinary program).
 */
function resolveLookup(word: ShellWord): ShellWord {
  if (!word.dynamic) return word;
  const name = lookedUpProgram(word.text);
  if (name === undefined || GIT_FAMILY.has(programKey(name))) return word;
  return { text: name, dynamic: false, splits: false };
}

function withoutPrefix(words: readonly ShellWord[]): readonly ShellWord[] {
  const first = words.findIndex(
    (word) => !(ASSIGNMENT_WORD.test(word.text) || (!word.dynamic && CONTROL_WORDS.has(word.text))),
  );
  return first < 0 ? [] : words.slice(first);
}

const hasSplitting = (tokens: readonly string[]): boolean =>
  tokens.some((token) => token.includes(SPLITTING));

/** Git or gh whose subcommand, or a word before it, the shell decides at run time. */
function gitRisk(name: string, words: readonly ShellWord[], launch: Launch): boolean {
  const tokens = [name, ...words.slice(1).map(placeholder)];
  if (GIT_ALIAS_OPTION.test(tokens.join(" "))) return true;
  const subcommand = subcommandOf(tokens);
  if (subcommand === undefined) return launch.openEnded || hasSplitting(tokens);
  if (subcommand.includes(OPAQUE) || subcommand.includes(SPLITTING)) return true;
  if (hasSplitting(tokens.slice(0, tokens.lastIndexOf(subcommand)))) return true;
  return reservedTokens(tokens);
}

/** Options of a shell that take a separate value, so the value is never the script. */
const SHELL_VALUE_OPTIONS = new Set(["-o", "+o", "-O", "+O", "--rcfile", "--init-file"]);

/** The script of `sh -c`: the first operand after the options that follow `-c` (`--` ends them). */
function shellScript(args: readonly ShellWord[], from: number): ShellWord | undefined {
  for (let index = from; index < args.length; index += 1) {
    const word = args[index];
    if (word === undefined) break;
    if (word.dynamic || !/^[-+]./u.test(word.text)) return word;
    if (word.text === "--") return args[index + 1];
    if (SHELL_VALUE_OPTIONS.has(word.text)) index += 1;
  }
  return undefined;
}

/**
 * The script text a shell is given. A word the invoking shell builds is read as the text it was
 * written as, its expansions standing for words of the script; a script that is missing here
 * arrives on standard input after an `xargs`.
 */
function scriptRisk(script: ShellWord | undefined, launch: Launch): boolean {
  if (script === undefined) return launch.openEnded;
  return textRisk(script.text, launch.depth);
}

function shellRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const args = words.slice(1);
  if (args.some((word) => word.dynamic && word.text.startsWith("<("))) return true;
  const option = args.findIndex((word) => !word.dynamic && isShellCommandOption(word.text));
  if (option >= 0) return scriptRisk(shellScript(args, option + 1), launch);
  const readsStdin =
    args.some((word) => !word.dynamic && word.text === "-s") ||
    !args.some((word) => word.dynamic || !word.text.startsWith("-"));
  if (!readsStdin) return false;
  return launch.stdin === undefined || textRisk(launch.stdin, launch.depth);
}

/** `trap '<script>' SIGNAL…`: the first operand after the options is a script the shell runs later. */
function trapRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const script = words.slice(1).find((word) => word.dynamic || !word.text.startsWith("-"));
  return script !== undefined && textRisk(script.text, launch.depth);
}

/** `cmd /c <command line>`: everything after the switch is the command line. */
function cmdRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const index = words.findIndex(
    (word, at) => at > 0 && !word.dynamic && /^\/[ck]$/iu.test(word.text),
  );
  if (index < 0) return false;
  return textRisk(
    words
      .slice(index + 1)
      .map((word) => word.text)
      .join(" "),
    launch.depth,
  );
}

const POWERSHELL_ENCODED = /^-e(?:c|nc|ncodedcommand)?$/iu;

/** `powershell -Command <text>` and `pwsh <text>`: the operands are command text; an encoded one is opaque. */
function powershellRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const args = words.slice(1);
  if (args.some((word) => !word.dynamic && POWERSHELL_ENCODED.test(word.text))) return true;
  const script = args
    .filter((word) => word.dynamic || !word.text.startsWith("-"))
    .map((word) => word.text)
    .join(" ");
  return textRisk(script, launch.depth);
}

function evalRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const args = words.slice(1);
  return (
    args.some((word) => word.dynamic) ||
    textRisk(args.map((word) => word.text).join(" "), launch.depth)
  );
}

/**
 * `source FILE`: a path the shell builds is no more opaque than a static one, so only the places
 * the script text itself can come from are read: a process substitution, or standard input.
 */
function sourceRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const [, file] = words;
  if (file === undefined) return false;
  if (file.dynamic && file.text.startsWith("<(")) return true;
  if (file.dynamic) return launch.stdin !== undefined && textRisk(launch.stdin, launch.depth);
  if (!STDIN_SCRIPT.test(file.text)) return false;
  return launch.stdin === undefined || textRisk(launch.stdin, launch.depth);
}

function findRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const next = { ...launch, depth: launch.depth + 1 };
  return words.some(
    (word, index) =>
      !word.dynamic && FIND_EXEC.test(word.text) && invocationRisk(words.slice(index + 1), next),
  );
}

function isLaunched(name: string | undefined): boolean {
  return (
    name === "git" || name === "gh" || (name !== undefined && Object.hasOwn(PROGRAM_RISKS, name))
  );
}

interface LauncherSpec {
  /** Options that take a separate value: the value is never read as the program. */
  readonly valueOptions: ReadonlySet<string>;
  /** Leading operands that are not the program (`timeout 5 …`, `flock file …`). */
  readonly operands: number;
}

const optionWords = (list: string): ReadonlySet<string> =>
  new Set(list.split(/\s+/u).filter((entry) => entry.length > 0));
const runnerSpec = (valueOptions: string, operands = 0): LauncherSpec => ({
  valueOptions: optionWords(valueOptions),
  operands,
});

const WRAPPER_SPEC: LauncherSpec = { valueOptions: WRAPPER_OPTIONS_WITH_VALUE, operands: 0 };
/** Runners with their own options that take a value, so the value is not mistaken for the program. */
const RUNNER_SPECS: Readonly<Record<string, LauncherSpec>> = {
  xargs: runnerSpec(
    `-a --arg-file -d --delimiter -E --eof -I -J -L -n --max-args -P --max-procs -R -S -s
     --max-chars --max-lines --process-slot-var`,
  ),
  parallel: runnerSpec("-j --jobs -N -n -a --arg-file -L -S -I -d --colsep -C"),
  timeout: runnerSpec("-s --signal -k --kill-after", 1),
  watch: runnerSpec("-n --interval"),
  setsid: runnerSpec(""),
  stdbuf: runnerSpec("-i --input -o --output -e --error"),
  ionice: runnerSpec("-c --class -n --classdata -p --pid -P --pgid -u --uid"),
  chrt: runnerSpec("-p"),
  taskset: runnerSpec("-c --cpu-list"),
  flock: runnerSpec("-w --timeout -E --conflict-exit-code", 1),
  strace: runnerSpec("-e -o --output -p -s -u -E -a -O -P"),
  sudo: runnerSpec(
    `-u --user -g --group -h --host -p --prompt -C --close-from -D --chdir -R --chroot
     -T --command-timeout -U --other-user -r --role -t --type`,
  ),
  doas: runnerSpec("-u -C"),
  wsl: runnerSpec("-d --distribution -u --user --cd"),
};

const PROGRAM_LIKE = /^[A-Za-z_./~][\w.+/~-]*$/u;
const EXPANSION_TEXT = /\$\{[^}]*\}|\$\([^)]*\)|`[^`]*`|\$[A-Za-z_]\w*|\$[@*#?$!0-9-]/gu;

/** `NAME=value`, also when the shell builds it as one word: a runner reads it as an assignment. */
function assignmentLike(word: ShellWord): boolean {
  if (ASSIGNMENT_WORD.test(word.text)) return true;
  return word.dynamic && !word.splits && word.text.replaceAll(EXPANSION_TEXT, "").includes("=");
}

interface Scan {
  /** A static program has been named: the words after it are its own arguments. */
  named: boolean;
  operands: number;
}

function operandVerdict(word: ShellWord, scan: Scan): "risk" | "launched" | "next" {
  if (!word.dynamic && isLaunched(programName(word))) return "launched";
  if (scan.operands > 0) {
    scan.operands -= 1;
    return "next";
  }
  if (word.dynamic) return scan.named ? "next" : "risk";
  scan.named ||= PROGRAM_LIKE.test(word.text);
  return "next";
}

/**
 * A program that runs another command given in its own arguments. The scan stops at the first
 * argument that names Git or a program with a risk of its own, which then judges the rest. A word
 * the shell builds before a program is named may be the command itself; once a static program is
 * named, the words after it are that program's own arguments.
 */
function launcherRisk(words: readonly ShellWord[], launch: Launch, spec: LauncherSpec): boolean {
  const scan: Scan = { named: false, operands: spec.operands };
  for (const { word, index } of launcherOperands(words, spec)) {
    const verdict = operandVerdict(word, scan);
    if (verdict === "risk") return true;
    if (verdict === "launched")
      return invocationRisk(words.slice(index), { ...launch, depth: launch.depth + 1 });
  }
  return false;
}

/** The operands of a launcher in order: its options, their values and assignments left out. */
function launcherOperands(
  words: readonly ShellWord[],
  spec: LauncherSpec,
): readonly { readonly word: ShellWord; readonly index: number }[] {
  const operands: { word: ShellWord; index: number }[] = [];
  let valueFollows = false;
  for (const [index, word] of words.entries()) {
    if (index === 0) continue;
    if (valueFollows) valueFollows = false;
    else if (!word.dynamic && word.text.startsWith("-"))
      valueFollows = spec.valueOptions.has(word.text);
    else if (!assignmentLike(word)) operands.push({ word, index });
  }
  return operands;
}

const wrapperRisk: ProgramRisk = (words, launch) => launcherRisk(words, launch, WRAPPER_SPEC);

function envRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const index = words.findIndex(
    (word, at) => at > 0 && !word.dynamic && ENV_SPLIT_OPTION.test(word.text),
  );
  const split = words[index];
  if (split !== undefined) {
    const attached = split.text.replace(ENV_SPLIT_OPTION, "");
    const script = attached === "" ? words[index + 1] : { ...split, text: attached };
    if (script === undefined || script.dynamic || textRisk(script.text, launch.depth)) return true;
  }
  return wrapperRisk(words, launch);
}

function commandBuiltinRisk(words: readonly ShellWord[], launch: Launch): boolean {
  if (words.some((word) => !word.dynamic && isCommandLookupOption(word.text))) return false;
  return wrapperRisk(words, launch);
}

function packageRunnerRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const [, subcommand] = words;
  if (subcommand === undefined || subcommand.dynamic) return false;
  return PACKAGE_RUNNER_SUBCOMMANDS.has(subcommand.text)
    ? launcherRisk(words.slice(1), launch, WRAPPER_SPEC)
    : false;
}

// ---------------------------------------------------------------------------------------------
// Replacement runners: `xargs -I{} git {}`, `parallel git {}`
// ---------------------------------------------------------------------------------------------

const REPLACE_OPTION = /^(?:-I(.+)|-i(.*)|--replace(?:=(.*))?)$/u;
const PARALLEL_PLACEHOLDER = /\{[\w./#%+-]*\}/gu;
/** What a replacement placeholder stands for in the text the runner launches: any word at all. */
const REPLACED = "$_";

interface Replacement {
  readonly marker: string;
  /** The option words (and a separate value) the runner consumes itself. */
  readonly drop: ReadonlySet<number>;
}

function separateReplacement(words: readonly ShellWord[], index: number): Replacement | undefined {
  const value = words[index + 1];
  if (value === undefined || value.dynamic) return undefined;
  return { marker: value.text, drop: new Set([index, index + 1]) };
}

function replacementOption(words: readonly ShellWord[], index: number): Replacement | undefined {
  const word = words[index];
  if (word === undefined || word.dynamic) return undefined;
  if (word.text === "-I" || word.text === "-J") return separateReplacement(words, index);
  const match = REPLACE_OPTION.exec(word.text);
  if (match === null) return undefined;
  const marker = match[1] ?? match[2] ?? match[3] ?? "";
  return { marker: marker === "" ? "{}" : marker, drop: new Set([index]) };
}

/** The replacement option among the runner's own options (they end at the command). */
function findReplacement(
  words: readonly ShellWord[],
  valueOptions: ReadonlySet<string>,
): Replacement | undefined {
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined || word.dynamic || !word.text.startsWith("-")) return undefined;
    const found = replacementOption(words, index);
    if (found !== undefined) return found;
    if (valueOptions.has(word.text)) index += 1;
  }
  return undefined;
}

function replacedWord(word: ShellWord, replaced: string): ShellWord {
  return word.dynamic || replaced === word.text
    ? word
    : { text: replaced, dynamic: true, splits: true };
}

/** The words a replacement runner launches, each word holding its placeholder made dynamic. */
function replacementWords(words: readonly ShellWord[], name: string): readonly ShellWord[] {
  if (name === "parallel") {
    const cut = words.findIndex(
      (word, index) => index > 0 && !word.dynamic && word.text.startsWith(":::"),
    );
    return (cut < 0 ? words : words.slice(0, cut)).map((word, index) =>
      index === 0 ? word : replacedWord(word, word.text.replaceAll(PARALLEL_PLACEHOLDER, REPLACED)),
    );
  }
  const found = findReplacement(words, RUNNER_SPECS[name]?.valueOptions ?? NO_VALUE_OPTIONS);
  if (found === undefined) return words;
  return words
    .filter((_word, index) => !found.drop.has(index))
    .map((word, index) =>
      index === 0 ? word : replacedWord(word, word.text.replaceAll(found.marker, REPLACED)),
    );
}

const NO_VALUE_OPTIONS: ReadonlySet<string> = new Set();

/** Runners whose arguments continue on standard input or after `:::`: a missing subcommand may arrive there. */
function stdinRunner(name: string): ProgramRisk {
  const spec = RUNNER_SPECS[name] ?? runnerSpec("");
  return (words, launch) =>
    launcherRisk(replacementWords(words, name), { ...launch, openEnded: true }, spec);
}

// ---------------------------------------------------------------------------------------------
// Definitions: aliases and functions
// ---------------------------------------------------------------------------------------------

/** A definition of a name the policy reads by (Git, gh, a launcher, a shell) changes what it runs. */
function shadowsProgram(name: ShellWord | undefined): boolean {
  return name === undefined || name.dynamic || isLaunched(programKey(name.text));
}

function aliasValueRisk(value: string, depth: number): boolean {
  if (textRisk(value, depth)) return true;
  const [first] = parseShellProgram(value).commands[0]?.words ?? [];
  return first !== undefined && (first.dynamic || isLaunched(programName(first)));
}

/** `alias NAME=VALUE`: refused when NAME shadows a program or VALUE starts with Git or a launcher. */
function aliasRisk(words: readonly ShellWord[], launch: Launch): boolean {
  return words.slice(1).some((word) => {
    if (!word.dynamic && word.text.startsWith("-")) return false;
    const equals = word.text.indexOf("=");
    const name = equals < 0 ? word.text : word.text.slice(0, equals);
    if (/[$`]/u.test(name) || isLaunched(programKey(name))) return true;
    return equals >= 0 && aliasValueRisk(word.text.slice(equals + 1), launch.depth);
  });
}

/** `function NAME …`: refused when NAME shadows a program or the body itself is reserved. */
function functionRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const [, name, ...body] = words;
  return shadowsProgram(name) || wordsRisk(body, launch);
}

/** `NAME() …`: the same rule for the definition form (the body follows in the same command). */
function definitionRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const [name, ...body] = words;
  return shadowsProgram(name) || wordsRisk(body, launch);
}

const stdinRunnerNames = ["xargs", "parallel"];
const launcherNames = Object.keys(RUNNER_SPECS).filter((name) => !stdinRunnerNames.includes(name));

const PROGRAM_RISKS: Readonly<Record<string, ProgramRisk>> = Object.freeze({
  alias: aliasRisk,
  function: functionRisk,
  eval: evalRisk,
  source: sourceRisk,
  ".": sourceRisk,
  find: findRisk,
  env: envRisk,
  command: commandBuiltinRisk,
  trap: trapRisk,
  cmd: cmdRisk,
  powershell: powershellRisk,
  pwsh: powershellRisk,
  ...Object.fromEntries(
    ["exec", "nice", "nohup", "time", "builtin", "npx", "bunx", "pnpx"].map((name) => [
      name,
      wrapperRisk,
    ]),
  ),
  ...Object.fromEntries(
    ["sh", "bash", "zsh", "dash", "ash", "ksh", "mksh", "fish", "csh", "tcsh", "su", "runuser"].map(
      (name) => [name, shellRisk],
    ),
  ),
  ...Object.fromEntries(
    launcherNames.map((name) => [
      name,
      (words: readonly ShellWord[], launch: Launch): boolean =>
        launcherRisk(words, launch, RUNNER_SPECS[name] ?? WRAPPER_SPEC),
    ]),
  ),
  ...Object.fromEntries(stdinRunnerNames.map((name) => [name, stdinRunner(name)])),
  ...Object.fromEntries([...VETTED_PACKAGE_MANAGERS].map((name) => [name, packageRunnerRisk])),
});

function invocationRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const [head] = words;
  if (head === undefined) return false;
  if (launch.depth > MAX_INDIRECTION) return true;
  const name = programName(head);
  if (name === undefined) return true;
  if (name === "git" || name === "gh") return gitRisk(name, words, launch);
  return Object.hasOwn(PROGRAM_RISKS, name) && PROGRAM_RISKS[name]?.(words, launch) === true;
}

/** Programs that read their words as data: Git named among them is an argument, not a command. */
const DATA_PROGRAMS = optionWords(`
  printf cp mv rm mkdir touch ln chmod chown test [ [[ true false sleep export declare typeset
  local readonly unset set shift read type whereis man open tee sed awk tar zip unzip less more
  vim vi nano code
`);

/**
 * Any other program, a launcher the policy does not know (`caffeinate git push`, `xcrun git push`),
 * that carries Git by name among its words: Git's own reading of the words from there on decides.
 * A quoted mention is one word that does not name Git, and the programs above read their words as
 * data, so neither counts.
 */
function strayGitRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const [head] = words;
  if (head === undefined) return false;
  const name = programName(head);
  if (
    name !== undefined &&
    (isLaunched(name) || isOrdinaryProgram(name) || DATA_PROGRAMS.has(name))
  )
    return false;
  const index = words.findIndex(
    (word, at) =>
      at > 0 && (namesGit(word) || (!word.dynamic && dashedGitSubcommand(word.text) !== undefined)),
  );
  const found = words[index];
  if (found === undefined) return false;
  const rest = expandDashedGit(words.slice(index));
  return gitRisk(programKey(rest[0]?.text ?? "git"), rest, launch);
}

/** `git-push origin x` as the words `git push origin x`. */
function expandDashedGit(words: readonly ShellWord[]): readonly ShellWord[] {
  const [head, ...rest] = words;
  const dashed = head === undefined || head.dynamic ? undefined : dashedGitSubcommand(head.text);
  if (dashed === undefined) return words;
  return [
    { text: "git", dynamic: false, splits: false },
    { text: dashed, dynamic: false, splits: false },
    ...rest,
  ];
}

function wordsRisk(words: readonly ShellWord[], launch: Launch): boolean {
  const effective = expandDashedGit(withoutPrefix(words).map(resolveLookup));
  return (
    reservedInvocation(invocationTokens(words.map(placeholder))) ||
    invocationRisk(effective, launch) ||
    strayGitRisk(effective, launch)
  );
}

function commandRisk(command: ShellCommand, depth: number): boolean {
  const { words } = command;
  if (words.some((word) => GIT_CONFIG_ENVIRONMENT.test(word.text))) return true;
  const launch = { depth, openEnded: false, stdin: command.stdin };
  return command.definition ? definitionRisk(words, launch) : wordsRisk(words, launch);
}

/** Whether a command carries Git by name, or starts with a word the shell builds. */
function mentionsGit(command: ShellCommand): boolean {
  const [head] = withoutPrefix(command.words);
  return head?.dynamic === true || command.words.some(namesGit);
}

function setsExecutingGitEnvironment(word: ShellWord): boolean {
  if (!GIT_EXECUTING_ENVIRONMENT.test(word.text)) return false;
  return word.dynamic || !HARMLESS_GIT_PROGRAM.test(word.text);
}

/**
 * Environment that makes Git run a program or read another configuration file (`GIT_SSH_COMMAND`,
 * `GIT_CONFIG_GLOBAL`, `GIT_EXEC_PATH`, …) set in the same text as a Git invocation, as a prefix or
 * through `export`.
 */
function gitEnvironmentRisk(commands: readonly ShellCommand[]): boolean {
  return (
    commands.some((command) => command.words.some(setsExecutingGitEnvironment)) &&
    commands.some(mentionsGit)
  );
}

/**
 * The readings of a text. The reader joins a backslash-newline like a line continuation, except in
 * a comment, where it ends the comment: a text that has both is read without joining as well.
 */
function readingsOf(text: string): readonly string[] {
  const joined = text.replaceAll(LINE_CONTINUATION, "");
  return joined !== text && text.includes("#") ? [joined, text] : [joined];
}

function readingRisk(reading: string, depth: number): boolean {
  const program = parseShellProgram(reading);
  if (program.commands.some((command) => commandRisk(command, depth + 1))) return true;
  if (gitEnvironmentRisk(program.commands)) return true;
  return !program.complete && GIT_HINT.test(reading);
}

function textRisk(text: string, depth: number): boolean {
  if (depth >= MAX_INDIRECTION) return true;
  return readingsOf(text).some((reading) => readingRisk(reading, depth));
}

/** Whether the shell could run Git or gh for this text although no literal reserved word shows. */
function couldInvokeGit(command: string): boolean {
  return textRisk(command, 0);
}

// Viewers a shell may point at the saved output of a shortened result: they only read.
const SAVED_OUTPUT_VIEWERS: ReadonlySet<string> = new Set([
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
  "rg",
  "nl",
  "less",
]);
// Redirections, pipes, newlines, command chaining and substitution turn a viewer into something that can write.
const SHELL_WRITE_SYNTAX = /[<>;&|\n\r`]|\$\(|\btee\b/u;

/**
 * A shell command that names the saved-output directory by its absolute path may only read there:
 * the directory is the model's own data, readable by design, never a place to write or delete. A
 * viewer command without redirection or chaining is left to the ordinary shell rules; anything else
 * naming the directory is refused in every mode. A command that only changes into the directory and
 * writes a relative path names no absolute path and stays with the ordinary shell rules and the
 * kernel boundary (the run's private state is writable by design).
 *
 * This is defense in depth, not a security boundary: Full access may write its private state by
 * design, and the kernel's read boundary, not this guard, is what keeps the run inside its grants.
 */
function savedOutputWrite(
  resources: readonly string[],
  toolOutputRoot: string | undefined,
): Classified | undefined {
  if (toolOutputRoot === undefined) return undefined;
  const root = toolOutputRoot.replaceAll("\\", "/").toLowerCase();
  const names = (command: string): boolean =>
    command.replaceAll("\\", "/").toLowerCase().includes(root);
  const writes = resources.some(
    (command) =>
      names(command) &&
      !(
        SAVED_OUTPUT_VIEWERS.has(commandTokens(command)[0] ?? "") &&
        !SHELL_WRITE_SYNTAX.test(command)
      ),
  );
  return writes
    ? {
        reason: "workspace-escape",
        message:
          "Keiko refused this action: the saved output of a shortened result is read-only; use read, grep, head or tail on it.",
      }
    : undefined;
}

/**
 * OpenCode reports one resource per simple command of a shell line (`npm test && git push` arrives
 * as two), so every reported part is classified on its own, and the whole line with them: any
 * reserved delivery command refuses the line, and it is vetted only when every command in it is
 * (#3897 audit). `root` is the
 * workspace the path-valued options (`mvn -f`, `npm --prefix`) and `cd` targets must stay inside.
 */
function trimmedCommands(resources: readonly string[]): readonly string[] {
  return resources.map((resource) => resource.trim()).filter((r) => r.length > 0);
}

function classifyShell(request: OpenCodeNativePolicyRequest, roots: AdmittedRoots): Classified {
  const parts = trimmedCommands(request.reportedCommands ?? request.resources);
  const commands = trimmedCommands([...request.resources, ...parts]);
  if (commands.length === 0) return SHELL_UNVETTED;
  const runs = judgedShellText(request.resources.join("\n"));
  if (parts.some(reservedShellCommand) || isReservedCommand(runs))
    return {
      reason: "delivery-reserved",
      message: OPENCODE_NATIVE_DELIVERY_REFUSAL_MESSAGE,
    };
  const judged = [request.resources.join("\n"), ...parts];
  return runsUnasked(request, judged, roots) ? SHELL_VETTED : SHELL_UNVETTED;
}

/**
 * Whether a vetted command runs without a question. Windows confines nothing behind it, so there the
 * call's one line and working directory are judged; a call that was not seen, or two, asks.
 */
function runsUnasked(
  request: OpenCodeNativePolicyRequest,
  commands: readonly string[],
  { workspaceRoot: root, projectScriptsTrusted }: AdmittedRoots,
): boolean {
  if (process.platform !== "win32")
    return commands.every((command) =>
      shellSegments(judgedShellText(command)).every((segment) =>
        isVettedCommandSegment(segment, root),
      ),
    );
  const [line, ...otherLines] = request.shellLines ?? [];
  const [directory, ...otherDirectories] = request.shellDirectories ?? [];
  if (line === undefined || otherLines.length > 0 || otherDirectories.length > 0) return false;
  // A line longer than one review resource is always asked about.
  if (line.length > OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS) return false;
  return isVettedWindowsCall(
    line,
    directory,
    root,
    (segment) =>
      projectScriptsTrusted === true &&
      openCodeNativeVerificationKind([segment], true) !== undefined,
  );
}

function isReservedCommand(command: string): boolean {
  return shellSegments(command).some(reservedSegment);
}

/** The one decision every shell resource passes: a literal reserved command or one Git could hide in. */
function reservedShellCommand(command: string): boolean {
  return isReservedCommand(command) || reservedInvocationInText(command) || couldInvokeGit(command);
}

function askEvent(
  input: OpenCodeNativePolicyInput,
  classification: OpenCodeNativeActionClassification,
): SidecarPermissionEvent {
  const { request, nowMs } = input;
  const requestId = projectOpenCodePermissionRequestId(`per_${randomBytes(16).toString("hex")}`);
  if (requestId === undefined) throw new Error("native-policy-request-id-invalid");
  const edit =
    request.changes === undefined
      ? undefined
      : openCodeNativeEditReview(request.changes, input.workspaceRoot);
  return {
    type: "permission-request",
    requestId,
    kind: classification.kind,
    actionClass:
      classification.actionClass === "workspace-read"
        ? "workspace-write"
        : classification.actionClass,
    reasonCode: "approval-required",
    expiresAt: new Date(nowMs + GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS).toISOString(),
    scopeLabel: classification.scope === "internet" ? "network-egress" : "workspace-scope",
    risk: classification.risk,
    policyReason: "approval-required",
    ...(classification.kind === "command-execution" || classification.label === "native-mcp"
      ? { commandLabel: classification.label }
      : {}),
    nativeAction: {
      permission: removesWorktree(request) ? WORKTREE_REMOVAL : request.permission,
      resources: cardResources(request),
      ...(edit === undefined ? {} : { edit }),
    },
    ...(request.source === undefined ? {} : { callId: request.source.id }),
  };
}

// The effective tool name of the removal, which the card titles as what it is.
const WORKTREE_REMOVAL = "opencode_worktree_remove";

/** The one edit that is asked about without a change, see `unshownEdit`. */
function removesWorktree(request: OpenCodeNativePolicyRequest): boolean {
  return EDIT_ACTIONS.has(request.permission) && request.changes === undefined;
}

/** An external directory card names the concrete file or directory, not the directory pattern. */
function cardResources(request: OpenCodeNativePolicyRequest): readonly string[] {
  const asked = openCodeExternalDirectoryAsk(request);
  if (asked !== undefined) return [asked.target];
  // An invisible character in a file name is written out here as it is in the change's own path.
  return request.changes === undefined
    ? request.resources
    : request.resources.map(visibleFormatChars);
}

function deny(
  reason: OpenCodeNativePolicyDenyReason,
  message: string,
): OpenCodeNativePolicyDecision {
  return { effect: "deny", reason, message };
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

/** Body-free: the action name and its closed disposition, never a path, command or URL. */
export const CODING_RUNTIME_NATIVE_POLICY_DECIDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.native-policy.decided",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.opencodeNativePolicy.recordOpenCodeNativePolicyDecision",
  fields: {
    mode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["governed-assist", "supervised-coding", "autonomous-delivery", "unknown"],
    },
    permission: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "read",
        "glob",
        "grep",
        "list",
        "edit",
        "shell",
        "webfetch",
        "websearch",
        "skill",
        "subagent",
        "question",
        "todowrite",
        "execute",
        "external_directory",
        "doom_loop",
        "opencode_session_move",
        "opencode_session_rename",
        "opencode_worktree_create",
        "opencode_schedule",
        "mcp",
        "other",
      ],
    },
    effect: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["allow", "deny", "ask"],
    },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "allowed",
        "mode-denied",
        "unsupported-action",
        "workspace-escape",
        "sensitive-path",
        "linked-file",
        "delivery-reserved",
        "path-unresolvable",
        "nothing-to-review",
        "approved",
        "denied",
        "expired",
        "cancelled",
        "unavailable",
        "authority-refused",
        "template-refused",
        "workspace-busy",
        "check-unconfirmed",
        "file-changed",
        "disk-full",
      ],
    },
    // O-13: which native tool the decision was about, so a log tells a bash call from an edit.
    toolKind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [...NATIVE_POLICY_TOOL_KINDS],
    },
    sessionRelation: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["primary", "child"],
    },
    // #3903 AC4: how an approved Code Mode `worktree_create` ended at the managed owner.
    worktree: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["provisioned", "resumed", "unavailable", "workspace-changed", "provision-failed"],
    },
    risk: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["low", "medium", "high", "critical"],
    },
    resourceCount: { type: "integer", dataClass: "count", required: true },
    callIdSha256: { type: "string", dataClass: "digest", required: false, maxLength: 64 },
    resourceDigest: { type: "string", dataClass: "digest", required: true, maxLength: 64 },
    requestId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    // Why the live authority refused an allowed effect (outcome `authority-refused`): the budget,
    // an expired or revoked envelope, a class outside it, an edit over the changeset cap, a drifted
    // binding, or no owner at all.
    authorityReason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "authority-budget-exceeded",
        "authority-expired",
        "revoked",
        "authority-resolution-failed",
        "action-not-authorized",
        "patch-too-large",
        "drift",
        "unavailable",
        "other",
      ],
    },
    // How an admitted check was accounted against the run's tool-call budget: the invocation's
    // call reserved now, found reserved by an earlier check of the same invocation, or a check
    // that names no tool invocation and was charged on its own.
    invocationCharge: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["charged", "already-charged", "per-check"],
    },
    // A shell call refused because its whole line was not seen or cannot be shown as it is.
    shellLine: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["not-seen", "ambiguous", "unshowable", "too-long", "part-missing"],
    },
    // The UTF-8 size of the producer's diff for a proposed edit, charged to the patch budget.
    patchBytes: { type: "integer", dataClass: "count", required: false },
    // Why an edit was not put to a person, or no longer counted once it was answered: the change
    // could not be shown as a whole and true, or a file is not the one it was computed from.
    editRefusal: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [
        "no-change",
        "no-file",
        "not-showable",
        "changed",
        "occupied",
        "unfaithful",
        "unreadable",
        "reindented",
        "byte-order-mark",
      ],
    },
    // An ask approved with no card of its own: the person's approval of the same call's external
    // directory covers its read, list or search inside that directory (parity row C08).
    approvalCarried: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["external-directory"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-runtime-native-policy"],
  proofIds: ["coding-runtime.native-policy.decided.emitted-line"],
  releaseImpact: "minor",
});

export type OpenCodeNativePolicyOutcome =
  | "allowed"
  | OpenCodeNativePolicyDenyReason
  | "approved"
  | "denied"
  | "expired"
  | "cancelled"
  | "unavailable"
  | "authority-refused"
  | "template-refused"
  | "workspace-busy"
  | "check-unconfirmed"
  | "file-changed"
  | "disk-full";

/** The native session that asked: the run's own session or an admitted child session (#3897). */
export type OpenCodeNativeSessionRelation = "primary" | "child";

/** The live authority's answer to an allowed effect: how it was charged, or why it was refused. */
export interface OpenCodeNativeAuthorityEvidence {
  readonly charge?: CodingToolNativeCharge | undefined;
  readonly reason?: string | undefined;
}

type NativeAuthorityReasonLog =
  | "authority-budget-exceeded"
  | "authority-expired"
  | "revoked"
  | "authority-resolution-failed"
  | "action-not-authorized"
  | "patch-too-large"
  | "drift"
  | "unavailable"
  | "other";

/** The closed log word of a refusal reason; every binding drift is one word, anything else `other`. */
export function nativeAuthorityReasonLogValue(reason: string): NativeAuthorityReasonLog {
  switch (reason) {
    case "authority-budget-exceeded":
    case "authority-expired":
    case "revoked":
    case "authority-resolution-failed":
    case "action-not-authorized":
    case "patch-too-large":
    case "unavailable":
      return reason;
    default:
      return reason.endsWith("-drift") ? "drift" : "other";
  }
}

const AUTHORITY_REFUSAL_PREFIX = "Keiko refused this action:";
const AUTHORITY_REFUSAL_MESSAGES: Readonly<Record<NativeAuthorityReasonLog, string>> = {
  "patch-too-large": `${AUTHORITY_REFUSAL_PREFIX} this edit is larger than the run's patch limit. Split it into several smaller edits and try again.`,
  "authority-budget-exceeded": `${AUTHORITY_REFUSAL_PREFIX} the run's budget (tool calls or changed bytes) is exhausted. Finish with what is already done and report it.`,
  "authority-expired": `${AUTHORITY_REFUSAL_PREFIX} the run's authority has expired. Stop and report what is done.`,
  revoked: `${AUTHORITY_REFUSAL_PREFIX} the run's authority was revoked. Stop and report what is done.`,
  "action-not-authorized": `${AUTHORITY_REFUSAL_PREFIX} this kind of action is outside the run's Authority Envelope. Continue with actions the run is authorized for.`,
  drift: `${AUTHORITY_REFUSAL_PREFIX} the workspace or run changed after its authority was granted. Stop and report what is done.`,
  "authority-resolution-failed": `${AUTHORITY_REFUSAL_PREFIX} the run's authority could not be resolved. Stop and report what is done.`,
  unavailable: `${AUTHORITY_REFUSAL_PREFIX} the run's authority is not available right now.`,
  other: `${AUTHORITY_REFUSAL_PREFIX} the run's authority is no longer valid or its budget is exhausted.`,
};

/**
 * The model-facing message of an authority refusal: each admission reason names what the model can
 * do next (split the edit, stop, continue with authorized actions) instead of one catch-all. A
 * reason this build does not know reads as the generic `other` message.
 */
export function nativeAuthorityRefusalMessage(reason: string | undefined): string {
  return AUTHORITY_REFUSAL_MESSAGES[nativeAuthorityReasonLogValue(reason ?? "other")];
}

function authorityEvidenceFields(authority: OpenCodeNativeAuthorityEvidence | undefined): {
  readonly invocationCharge?: CodingToolNativeCharge;
  readonly authorityReason?: NativeAuthorityReasonLog;
} {
  return {
    ...(authority?.charge === undefined ? {} : { invocationCharge: authority.charge }),
    ...(authority?.reason === undefined
      ? {}
      : { authorityReason: nativeAuthorityReasonLogValue(authority.reason) }),
  };
}

export function recordOpenCodeNativePolicyDecision(
  sink: ServerLogSink,
  runId: string,
  input: {
    readonly mode: unknown;
    readonly request: OpenCodeNativePolicyRequest;
    readonly decision: OpenCodeNativePolicyDecision;
    readonly outcome: OpenCodeNativePolicyOutcome;
    readonly sessionRelation?: OpenCodeNativeSessionRelation | undefined;
    readonly authority?: OpenCodeNativeAuthorityEvidence | undefined;
    readonly worktree?: NativeWorktreeDisposition | undefined;
    /** Why an edit was not asked, or did not count, found while it was compared with the disk. */
    readonly editRefusal?: OpenCodeNativeEditRefusal | undefined;
    /** The approval came from the call's approved external directory; no card was shown. */
    readonly approvalCarried?: boolean | undefined;
  },
): void {
  const { request, decision } = input;
  const risk = decision.classification?.risk;
  sink.write(
    activityLogEvent(
      CODING_RUNTIME_NATIVE_POLICY_DECIDED_OPERATION,
      { correlationId: runId, level: decision.effect === "deny" ? "warn" : "info" },
      {
        mode: isCodingWorkbenchMode(input.mode) ? input.mode : "unknown",
        permission: loggedPermission(request, decision),
        toolKind: nativePolicyToolKind(request, decision),
        effect: decision.effect,
        outcome: input.outcome,
        ...(input.sessionRelation === undefined ? {} : { sessionRelation: input.sessionRelation }),
        ...(risk === undefined ? {} : { risk }),
        resourceCount: request.resources.length,
        ...(request.source === undefined ? {} : { callIdSha256: callIdDigest(request.source.id) }),
        resourceDigest: createHash("sha256")
          .update(JSON.stringify(request.resources), "utf8")
          .digest("hex"),
        ...approvalFields(decision, input.approvalCarried === true),
        ...shellLineField(request.shellLineUnread),
        ...(request.patchBytes === undefined ? {} : { patchBytes: request.patchBytes }),
        ...editRefusalField(input.editRefusal ?? unaskedEditRefusal(decision)),
        ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
        ...authorityEvidenceFields(input.authority),
      },
    ),
  );
}

function unaskedEditRefusal(
  decision: OpenCodeNativePolicyDecision,
): OpenCodeNativeEditRefusal | undefined {
  return decision.effect === "deny" ? decision.editRefusal : undefined;
}

function shellLineField(unread: ShellLineUnread | undefined): {
  readonly shellLine?: ShellLineUnread;
} {
  return unread === undefined ? {} : { shellLine: unread };
}

function editRefusalField(refusal: OpenCodeNativeEditRefusal | undefined): {
  readonly editRefusal?: OpenCodeNativeEditRefusal;
} {
  return refusal === undefined ? {} : { editRefusal: refusal };
}

/** The card an ask raised, or the carried approval that raised none (parity row C08). */
function approvalFields(
  decision: OpenCodeNativePolicyDecision,
  carried: boolean,
): { readonly requestId?: string; readonly approvalCarried?: "external-directory" } {
  if (carried) return { approvalCarried: "external-directory" };
  return decision.effect === "ask" ? { requestId: decision.event.requestId } : {};
}
