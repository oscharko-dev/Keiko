// Single hardened git spawn path. Owns process lifecycle, a shared stdout/stderr byte cap,
// wall-clock timeout with SIGTERM→SIGKILL escalation, and spawn-error mapping. `buildEnv` is the
// only seam: local reads pass the config-isolated `gitEnv`, network sync passes the
// credential-capable `networkGitEnv`; everything else is identical, so every consumer inherits
// the same bounded-output behaviour.

import { spawn, type ChildProcess } from "node:child_process";
import {
  addressDestination,
  connectsTo,
  remoteDestination,
  withoutSignIn,
  type DestinationRead,
} from "./effective-destination.js";
import { resolveMachineTransport, type GitTransportTarget } from "./machine-transport.js";
import { classifyGitRemoteFailure } from "./classify.js";
import { isAbsolute, join } from "node:path";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { StringDecoder } from "node:string_decoder";
import {
  gitHubCredentialResetArgs,
  hostCredentialConfigArgs,
  HOST_CREDENTIAL_CONFIG_QUERY,
} from "./network-credentials.js";
import { gitEnv, networkGitEnv } from "./env.js";
import { LINE_ENDING_CONFIG_QUERY, lineEndingConfigArgs } from "./line-ending-config.js";
import { resolveGitExecutable } from "./git-executable.js";
import type {
  GitProcessOptions,
  GitProcessResult,
  GitProcessRunner,
  GitRefusalClass,
} from "./types.js";
import { transportOutsideRepository, NO_REDIRECTED_DOWNLOAD_ARGS } from "./repository-transport.js";
import { HOOKS_OFF_ARGS } from "./hooks-off.js";

// Grace period between SIGTERM and SIGKILL: a git process that ignores SIGTERM (stuck on a dead
// filesystem, wedged hook) must never wedge the caller for longer than the timeout plus this.
const KILL_GRACE_MS = 2_000;

// Args every git invocation should carry: never page, and never take optional locks — a Keiko
// read must not block the user's own concurrent git commands on the same repository.
export const GIT_BASE_ARGS: readonly string[] = ["--no-pager", "--no-optional-locks"];

// Repository-local configuration is intentionally still visible for ordinary repository data,
// but executable read helpers must never run. This fixed override is injected by the local runner
// before every caller-supplied argument, so no route can accidentally omit it. `diff.external` is
// deliberately NOT here as a blanket `-c diff.external=`: git treats an explicit empty override as
// "the external diff command is the empty string" and fails the whole invocation at exec time
// (exit 128) instead of falling back to the internal differ, which would turn every `git diff` on
// this runner into a hard failure. That helper is neutralized per diff-family subcommand instead —
// see `withDiffFamilyNeutralized` below. `core.editor=true` has no reachable local-read path (no
// subcommand this runner uses launches an editor) but costs nothing and closes the config value
// for good if one is ever added.
// #4068 (W7): Git for Windows opens no path of MAX_PATH (260 characters) or more unless
// core.longpaths is set. `status` and `ls-files` then exit 0 with a warning and simply leave such a
// file out, so a dirty worktree reads as clean. The setting only lets Git use the long-path APIs.
const PLATFORM_GIT_CONFIG_ARGS: readonly string[] =
  process.platform === "win32" ? ["-c", "core.longpaths=true"] : [];
const LOCAL_READ_CONFIG_ARGS: readonly string[] = [
  ...PLATFORM_GIT_CONFIG_ARGS,
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.editor=true",
  ...HOOKS_OFF_ARGS,
  // Neither may hand a nested repository a child process (see NESTED_REPOSITORY_ISOLATION_ARGS).
  "-c",
  "diff.submodule=short",
  "-c",
  "status.submoduleSummary=false",
];
const NETWORK_CONFIG_ARGS: readonly string[] = [
  ...PLATFORM_GIT_CONFIG_ARGS,
  "-c",
  "core.fsmonitor=false",
  ...HOOKS_OFF_ARGS,
  "-c",
  "core.sshCommand=",
  "-c",
  "credential.helper=",
  "-c",
  "core.pager=cat",
  "-c",
  "pager.fetch=false",
  "-c",
  "pager.pull=false",
  "-c",
  "alias.fetch=",
  "-c",
  "alias.pull=",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "fetch.recurseSubmodules=false",
  "-c",
  "submodule.recurse=false",
  ...NO_REDIRECTED_DOWNLOAD_ARGS,
];

// Git options that make a remote-facing subcommand run a local command of the caller's choosing:
// `git clone --upload-pack=<cmd>` / `--receive-pack=<cmd>` / `git send-pack --exec=<cmd>`. No Keiko
// git invocation ever needs these, so the single spawn boundary refuses them for EVERY command —
// defense in depth against option injection that does not depend on any one call site validating
// its positionals. The `=`-or-word-boundary anchor keeps legitimate flags like `--exec-path` and
// `--upload-archive` allowed; `-c` (config override) is a separate, permitted option.
const FORBIDDEN_GIT_OPTION = /^--(?:upload-pack|receive-pack|exec)(?:=|$)/u;

function forbiddenGitOption(args: readonly string[]): string | undefined {
  return args.find((arg) => FORBIDDEN_GIT_OPTION.test(arg));
}

// `--ext-diff`/`--textconv` re-enable exactly the external helpers `withDiffFamilyNeutralized`
// below otherwise neutralizes for every diff-family subcommand. Checked anywhere in the caller's
// args, not only after a resolved subcommand: this is the literal override audit finding #3348
// reproduces (`[...GIT_BASE_ARGS, "diff", "--ext-diff"]` must never reach spawn), and neither flag
// has any other meaning at any argv position in git's grammar, so there is no legitimate call
// shape this could reject by mistake.
const FORBIDDEN_DIFF_ENABLING_FLAG = /^--(?:ext-diff|textconv)(?:=|$)/u;

function forbiddenDiffEnablingFlag(args: readonly string[]): string | undefined {
  return args.find((arg) => FORBIDDEN_DIFF_ENABLING_FLAG.test(arg));
}

// Diff-family subcommands whose default behaviour can shell out to a repository-local
// `diff.external` helper, or run a repository-local `textconv` filter, unless the invocation
// carries `--no-ext-diff --no-textconv`. Injected right after the subcommand token at the single
// spawn boundary so no caller can silently reopen the gap by omitting the flags — mirroring how
// NETWORK_CONFIG_ARGS neutralizes remote-facing repository config regardless of the call site.
// `show` and `log` render diffs too (a bare `git show <commit>` and `git log -p` both honour
// diff.external/textconv by default) and both are reachable through the agent-facing git tool
// allowlist (keiko-contracts DEFAULT_COMMAND_RULES) alongside `diff` itself — audit finding on
// #3348: the neutralization must cover every porcelain surface that can render a diff, not only
// the literal `diff` subcommand.
const DIFF_FAMILY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "diff",
  "diff-files",
  "diff-index",
  "diff-tree",
  "log",
  "show",
]);
const DIFF_NO_EXTERNAL_ARGS: readonly string[] = ["--no-ext-diff", "--no-textconv"];

// Global flags this codebase's callers pass before the subcommand: GIT_BASE_ARGS'
// `--no-pager`/`--no-optional-locks` take no value; `-C <path>` and `-c <key>=<value>` each take
// one (the latter is how gitHistoryArgs() in grounded-git-history-evidence.ts passes
// `-c core.quotepath=false` ahead of `log`). Extend the relevant set before any caller adds
// another pre-subcommand flag, or subcommand detection below stops one token early and the
// diff-family injection silently becomes a no-op for that call shape.
const PRE_SUBCOMMAND_FLAG_NO_VALUE: ReadonlySet<string> = new Set([
  "--no-pager",
  "--no-optional-locks",
  // Exact snapshot reads prohibit lazy network fetches and mutable local object replacement.
  "--no-lazy-fetch",
  "--no-replace-objects",
]);

// The config-override flags, named ONCE. `forbiddenTwoTokenConfigOverride` below reads this set to
// decide which flags carry a config key, and `PRE_SUBCOMMAND_FLAG_ONE_VALUE` reads it to decide
// which flags consume the token after them. Those two lived as independent literals, and they
// disagreed: the override check knew `--config-env`, the subcommand scan did not. So
// `git --config-env <key>=<envvar> diff` resolved to NO subcommand, `withDiffFamilyNeutralized`
// treated it as a non-diff command, and the invocation reached git without
// `--no-ext-diff --no-textconv` — silently reopening the repository-local `diff.external` /
// `textconv` path that #3348 closed, for any key the deny-list does not name. One set now, so a
// flag added to the grammar cannot be known to one half of it and invisible to the other.
const CONFIG_OVERRIDE_FLAGS: ReadonlySet<string> = new Set(["-c", "--config-env"]);
const CONFIG_ENV_JOINED_PREFIX = "--config-env=";

const PRE_SUBCOMMAND_FLAG_ONE_VALUE: ReadonlySet<string> = new Set([
  "-C",
  ...CONFIG_OVERRIDE_FLAGS,
]);

function findSubcommandIndex(args: readonly string[]): number | undefined {
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg !== undefined && PRE_SUBCOMMAND_FLAG_ONE_VALUE.has(arg)) {
      index += 2;
      continue;
    }
    // `--config-env=<name>=<envvar>` carries its value in the same token, so it consumes one slot,
    // not two. Its documented single-token form is why this is a prefix test and not a set lookup.
    if (
      arg !== undefined &&
      (PRE_SUBCOMMAND_FLAG_NO_VALUE.has(arg) || arg.startsWith(CONFIG_ENV_JOINED_PREFIX))
    ) {
      index += 1;
      continue;
    }
    return arg !== undefined && !arg.startsWith("-") ? index : undefined;
  }
  return undefined;
}

// git subcommand names are lower-case ASCII words (`status`, `for-each-ref`, `rev-parse`). The
// shape guard is what makes the answer safe to LOG: every Keiko call site passes a literal here,
// but this function reads whatever token sits at the subcommand position, so a value that is not a
// plausible subcommand name is reported as `undefined` rather than copied into an activity log.
// Bounded alphabet, bounded length, no separators, no whitespace — a token that passes cannot
// carry a path, a config value, or a secret.
const GIT_SUBCOMMAND_SHAPE = /^[a-z][a-z0-9-]{0,31}$/u;

/**
 * The git subcommand `args` resolves to (`status`, `diff`, `for-each-ref`, …), or `undefined` when
 * the array has no subcommand token or the token is not a plausible subcommand name.
 *
 * Exported because a consumer that wants to name the failing command must not restate this
 * module's pre-subcommand argv grammar (`-C`/`-c` take a value, `--no-pager` does not): a second
 * copy of that table drifts silently the moment a caller adds a global flag, and the copy would
 * then name the wrong token. One grammar, one reader.
 */
export function gitSubcommand(args: readonly string[]): string | undefined {
  const index = findSubcommandIndex(args);
  const token = index === undefined ? undefined : args[index];
  return token !== undefined && GIT_SUBCOMMAND_SHAPE.test(token) ? token : undefined;
}

function withDiffFamilyNeutralized(args: readonly string[]): readonly string[] {
  const index = findSubcommandIndex(args);
  const subcommand = index === undefined ? undefined : args[index];
  if (index === undefined || subcommand === undefined || !DIFF_FAMILY_SUBCOMMANDS.has(subcommand)) {
    return args;
  }
  if (DIFF_NO_EXTERNAL_ARGS.every((flag) => args.includes(flag))) return args;
  return [...args.slice(0, index + 1), ...DIFF_NO_EXTERNAL_ARGS, ...args.slice(index + 1)];
}

// ─── `-c`/`--config-env` config-key preflight (audit finding on #3348) ────────────────────────
//
// Reuse decision (AGENTS.md §5): packages/keiko-contracts/src/tools.ts already denies `-c` and
// `--config-env` OUTRIGHT for the agent-facing git TOOL surface (DEFAULT_COMMAND_RULES) — no call
// through that narrow, read-only allowlist ever needs a config override, so it can afford to
// blanket-deny the flag by NAME via a flat denyFlags list. This runner sits one layer lower and is
// consumed by more than that tool surface (gitRoutes.ts, gitDelivery/syncExecution.ts, and
// grounded-git-history-evidence.ts's gitHistoryArgs(), which legitimately passes
// `-c core.quotepath=false` ahead of `log` — a real production call), so it cannot deny `-c`
// wholesale without breaking that caller. The only sound boundary here is to permit `-c`/
// `--config-env` in general and deny by the config KEY the value carries — a check that operates
// on a wholly different shape of data (parsed key patterns, several with a caller/repo-chosen
// middle segment such as a diff driver or protocol name) than tools.ts's flat flag-name list. The
// two lists are kept separate on purpose, not duplicated silently: if the set of enabling flag
// NAMES (--ext-diff/--textconv/--config-env) ever changes, update both this file and tools.ts's
// git denyFlags together (see the cross-reference comment left on that list).
//
// git only treats `-c`/`--config-env` as a GLOBAL config override when it appears before the
// resolved subcommand — verified empirically against git 2.50: `git diff -c core.pager=cat`
// parses `-c` as diff's OWN combined-format flag and `core.pager=cat` as a revision argument,
// never touching config. The scan below is therefore bounded to the pre-subcommand region (the
// same region findSubcommandIndex resolves for withDiffFamilyNeutralized above), which also
// matches the one real production call shape. When no subcommand boundary can be resolved at all,
// the whole array is treated as pre-subcommand — fail closed rather than silently narrow the scan.

const DENIED_CONFIG_EXACT_KEYS: readonly string[] = [
  "diff.external",
  "core.pager",
  "core.editor",
  "sequence.editor",
  "core.sshCommand",
  "core.fsmonitor",
  "core.hooksPath",
  "uploadpack.packObjectsHook",
  "http.proxy",
  "credential.helper",
  "init.templateDir",
  "safe.directory",
];
const DENIED_CONFIG_EXACT_KEYS_LOWER: ReadonlySet<string> = new Set(
  DENIED_CONFIG_EXACT_KEYS.map((key) => key.toLowerCase()),
);

// Per-driver / per-remote-protocol / per-alias keys: the middle segment is caller- or
// repository-chosen (a diff driver name, a protocol name, an alias name), so no exact string can
// enumerate them. `[\s\S]*` (not just "no dot") is deliberate: a subsection that itself contains a
// dot must still match rather than slip past a narrower pattern — fail closed.
const DENIED_CONFIG_WILDCARD_PATTERNS: readonly RegExp[] = [
  /^filter\.[\s\S]*\.(clean|smudge|process|required)$/u,
  /^diff\.[\s\S]*\.textconv$/u,
  /^diff\.[\s\S]*\.command$/u,
  /^pager\.[\s\S]+$/u,
  /^alias\.[\s\S]+$/u,
  /^credential\.[\s\S]*\.helper$/u,
  /^protocol\.[\s\S]*\.allow$/u,
];

function configKeyFromSpec(spec: string): string {
  const equalsIndex = spec.indexOf("=");
  return equalsIndex === -1 ? spec : spec.slice(0, equalsIndex);
}

// git config section/variable names are case-insensitive (git-config(1)); compare lowercase so
// `-c DIFF.External=...` cannot bypass the checks above by casing alone.
function isDangerousConfigKey(rawKey: string): boolean {
  const key = rawKey.toLowerCase();
  if (DENIED_CONFIG_EXACT_KEYS_LOWER.has(key)) return true;
  return DENIED_CONFIG_WILDCARD_PATTERNS.some((pattern) => pattern.test(key));
}

function preSubcommandRegion(args: readonly string[]): readonly string[] {
  const boundary = findSubcommandIndex(args);
  return boundary === undefined ? args : args.slice(0, boundary);
}

// Two-token form: `-c key=value` / `--config-env key=value`. The value token belongs to the flag
// immediately before it, so this walks by index rather than using Array#find. A dangling flag
// with no following token is denied too — there is no value to prove safe.
function forbiddenTwoTokenConfigOverride(region: readonly string[]): string | undefined {
  for (let index = 0; index < region.length; index += 1) {
    const arg = region[index];
    if (arg === undefined || !CONFIG_OVERRIDE_FLAGS.has(arg)) continue;
    const value = region[index + 1];
    if (value === undefined) return arg;
    const key = configKeyFromSpec(value);
    if (isDangerousConfigKey(key)) return `${arg} ${key}`;
    index += 1; // the value token is this flag's argument, never re-scanned as one of its own
  }
  return undefined;
}

// --config-env's documented single-token form: `--config-env=<name>=<envvar>`.
function forbiddenConfigEnvJoinedOverride(region: readonly string[]): string | undefined {
  for (const arg of region) {
    if (!arg.startsWith(CONFIG_ENV_JOINED_PREFIX)) continue;
    const key = configKeyFromSpec(arg.slice(CONFIG_ENV_JOINED_PREFIX.length));
    if (isDangerousConfigKey(key)) return `--config-env ${key}`;
  }
  return undefined;
}

// Defensive: this git build rejects a joined `-cKEY=VALUE` token today (verified: "unknown
// option: -c...") but an input this preflight cannot positively classify as safe is denied, never
// silently allowed — never assume today's parser behaviour holds for every git version this
// runner may execute against.
function forbiddenShortFlagJoinedOverride(region: readonly string[]): string | undefined {
  for (const arg of region) {
    if (arg === "-c" || !arg.startsWith("-c")) continue;
    const key = configKeyFromSpec(arg.slice(2).replace(/^=/u, ""));
    if (isDangerousConfigKey(key)) return `-c ${key}`;
  }
  return undefined;
}

function forbiddenConfigOverride(args: readonly string[]): string | undefined {
  const region = preSubcommandRegion(args);
  return (
    forbiddenTwoTokenConfigOverride(region) ??
    forbiddenConfigEnvJoinedOverride(region) ??
    forbiddenShortFlagJoinedOverride(region)
  );
}

interface OutputAccumulator {
  readonly chunks: Buffer[];
}

interface RunState {
  readonly stdout: OutputAccumulator;
  readonly stderr: OutputAccumulator;
  capturedBytes: number;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  settled: boolean;
  killTimer: NodeJS.Timeout | undefined;
  stallTimer: NodeJS.Timeout | undefined;
}

function newRunState(): RunState {
  return {
    stdout: { chunks: [] },
    stderr: { chunks: [] },
    capturedBytes: 0,
    truncated: false,
    timedOut: false,
    aborted: false,
    settled: false,
    killTimer: undefined,
    stallTimer: undefined,
  };
}

/** Why a run is ended before its own end. */
export type GitRunEndReason = "abort" | "timeout" | "output-cap";

/** Ends a Windows process with everything it started; true once that has happened. */
export type EndWindowsProcessTree = (
  pid: number,
  env: NodeJS.ProcessEnv,
  reason: GitRunEndReason,
) => boolean;

let endWindowsProcessTree: EndWindowsProcessTree | undefined;

/** Hands the runner the verified tree kill, which this leaf package may not import; the server does. */
export function endGitProcessTreesWith(end: EndWindowsProcessTree | undefined): void {
  endWindowsProcessTree = end;
}

/**
 * Whether a Git child is started detached: in a group of its own on macOS and Linux, so that ending
 * it reaches the helpers it started. On Windows `detached` would open a console and groups do not
 * exist; the tree is ended by process id there.
 */
export const GIT_CHILD_DETACHED: boolean = process.platform !== "win32";

/** The running children that lead a group of their own. */
const groupLeaders = new Set<ChildProcess>();
let endsGroupsAtExit = false;

/**
 * Registers a child started with `detached: GIT_CHILD_DETACHED`. Every dispatch that starts Git for
 * this runner passes its child through here. The terminal no longer reaches such a group when the
 * person stops Keiko there, so Keiko ends what still runs when it goes.
 */
export function ownGitProcessGroup<T extends ChildProcess>(child: T): T {
  if (!GIT_CHILD_DETACHED) return child;
  groupLeaders.add(child);
  child.once("close", () => groupLeaders.delete(child));
  if (!endsGroupsAtExit) {
    endsGroupsAtExit = true;
    process.once("exit", endRunningGitGroups);
  }
  return child;
}

/** Ends every Git run that is still going, with its helpers. Runs when Keiko's process ends. */
export function endRunningGitGroups(): void {
  for (const child of groupLeaders) signalGitTree(child, "SIGTERM");
}

/**
 * Signals Git and every process it started. Git hands a transfer to a helper (`git-remote-https`,
 * ssh) that outlives a signalled Git: it keeps talking to the server and holds the output pipes, so
 * the run would never be reported as ended.
 */
export function signalGitTree(
  child: ChildProcess,
  signal: "SIGTERM" | "SIGKILL",
  reason: GitRunEndReason = "abort",
  platform: NodeJS.Platform = process.platform,
): void {
  if (child.pid !== undefined) {
    // Windows has no signal a tree could answer, so the first one already ends it.
    if (platform === "win32" && endWindowsProcessTree?.(child.pid, process.env, reason) === true)
      return;
    if (groupLeaders.has(child) && signalledGroup(child.pid, signal)) return;
  }
  child.kill(signal);
}

function signalledGroup(leader: number, signal: "SIGTERM" | "SIGKILL"): boolean {
  try {
    process.kill(-leader, signal);
    return true;
  } catch {
    // The group is gone or was never formed: the child itself still gets the signal.
    return false;
  }
}

function endReason(state: RunState): GitRunEndReason {
  if (state.aborted) return "abort";
  return state.timedOut ? "timeout" : "output-cap";
}

function terminateWithEscalation(state: RunState, child: ChildProcess): void {
  if (state.killTimer !== undefined) return;
  const reason = endReason(state);
  signalGitTree(child, "SIGTERM", reason);
  state.killTimer = setTimeout(() => {
    signalGitTree(child, "SIGKILL", reason);
  }, KILL_GRACE_MS);
  state.killTimer.unref();
}

function captureChunk(
  state: RunState,
  child: ChildProcess,
  sink: OutputAccumulator,
  chunk: Buffer,
  maxBytes: number,
): void {
  const remaining = maxBytes - state.capturedBytes;
  if (remaining > 0) {
    sink.chunks.push(chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk);
    state.capturedBytes = Math.min(maxBytes, state.capturedBytes + chunk.byteLength);
  }
  if (chunk.byteLength > remaining) {
    state.truncated = true;
    terminateWithEscalation(state, child);
  }
}

// KEIKO-0733: a raw byte-index cut (captureChunk) can bisect a multi-byte UTF-8 codepoint, leaving
// a dangling lead byte (or lead byte plus a partial run of continuation bytes) at the very end of
// the captured buffer. `Buffer#toString("utf8")` decodes that dangling tail as U+FFFD, which is a
// decoding artifact of the cut, not anything git actually emitted. Scan back up to 3 bytes from the
// end to find and drop an incomplete trailing lead-byte sequence before decoding, so a truncated
// capture never surfaces a replacement character it didn't earn.
function trimIncompleteUtf8Tail(buffer: Buffer): Buffer {
  const length = buffer.length;
  const maxScan = Math.min(3, length);
  for (let distanceFromEnd = 1; distanceFromEnd <= maxScan; distanceFromEnd += 1) {
    const byte = buffer[length - distanceFromEnd];
    if (byte === undefined) break;
    if ((byte & 0xc0) === 0x80) continue; // continuation byte — keep scanning back for its lead byte
    const sequenceLength = utf8LeadByteSequenceLength(byte);
    if (sequenceLength === undefined) return buffer; // not a multi-byte lead byte — nothing to trim
    return sequenceLength > distanceFromEnd ? buffer.subarray(0, length - distanceFromEnd) : buffer;
  }
  return buffer;
}

// Returns the total codepoint byte length a UTF-8 lead byte announces, or undefined for an ASCII
// byte / a byte that is not a valid multi-byte lead byte.
function utf8LeadByteSequenceLength(byte: number): number | undefined {
  if ((byte & 0xe0) === 0xc0) return 2;
  if ((byte & 0xf0) === 0xe0) return 3;
  if ((byte & 0xf8) === 0xf0) return 4;
  return undefined;
}

function decodeCapturedStream(sink: OutputAccumulator, truncated: boolean): string {
  const buffer = Buffer.concat(sink.chunks);
  return (truncated ? trimIncompleteUtf8Tail(buffer) : buffer).toString("utf8");
}

function runResult(
  state: RunState,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): GitProcessResult {
  return {
    exitCode,
    signal,
    stdout: decodeCapturedStream(state.stdout, state.truncated),
    stderr: decodeCapturedStream(state.stderr, state.truncated),
    truncated: state.truncated,
    timedOut: state.timedOut,
    aborted: state.aborted,
  };
}

const SPAWN_ERROR_RESULT: Omit<GitProcessResult, "truncated" | "timedOut" | "aborted"> = {
  exitCode: 127,
  signal: null,
  stdout: "",
  stderr: "git executable unavailable",
};

// KEIKO-0263: a resolver rejection whose cause is "an executable exists on PATH but it lives in
// a location this process must not trust" (workspace-contained, group- or world-writable) is a
// distinct operator concern from "git is not installed". Callers see the same exit-127 shape as
// today (existing consumers unchanged), but the stderr now names the class so a planted-binary
// indicator is not silently squashed into "git executable unavailable". No filesystem path is
// leaked — the message states the class, never the location.
const SPAWN_UNTRUSTED_RESULT: Omit<GitProcessResult, "truncated" | "timedOut" | "aborted"> = {
  exitCode: 127,
  signal: null,
  stdout: "",
  stderr: "git executable in untrusted location refused",
  // The structured half of the same fact. The stderr above already names the class, but stderr is
  // not body-free and never reaches an activity log, so without this field a planted-binary
  // indicator and a plain "git is not installed" are the same exit-127 `git-missing` to every
  // consumer that cannot read the message (AGENTS.md §8 Rule 1).
  refusal: "untrusted-executable",
};

function refusedOptionResult(forbidden: string, refusal: GitRefusalClass): GitProcessResult {
  return {
    exitCode: 128,
    signal: null,
    stdout: "",
    stderr: `refused git option: ${forbidden.split("=")[0] ?? forbidden}`,
    truncated: false,
    timedOut: false,
    // `aborted` is optional only so pre-existing fake literals stay assignable; types.ts states the
    // real runner always sets it, and this is a real-runner terminal result. Setting it explicitly
    // means a consumer never has to read "absent" as a third state on this path.
    aborted: false,
    refusal,
  };
}

function timedOutProcessResult(): GitProcessResult {
  return {
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: true,
    timedOut: true,
    aborted: false,
  };
}

function abortedProcessResult(): GitProcessResult {
  return {
    exitCode: null,
    signal: "SIGTERM",
    stdout: "",
    stderr: "",
    truncated: true,
    timedOut: false,
    aborted: true,
  };
}

function signalIsAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

interface GitRefusal {
  readonly forbidden: string;
  readonly refusal: GitRefusalClass;
}

// Three fixed checks, first match wins — the same predicates and the same order as the `??` chain
// this replaces. Each `if` tags its own class on the return line, so the class still travels with
// the predicate that decides it, without a tuple-typed table and a loop earning their keep on
// three non-configurable entries.
function firstRefusal(args: readonly string[]): GitRefusal | undefined {
  const remoteCommand = forbiddenGitOption(args);
  if (remoteCommand !== undefined) {
    return { forbidden: remoteCommand, refusal: "remote-command-option" };
  }
  const diffEnabling = forbiddenDiffEnablingFlag(args);
  if (diffEnabling !== undefined) return { forbidden: diffEnabling, refusal: "diff-enabling-flag" };
  const configOverride = forbiddenConfigOverride(args);
  if (configOverride !== undefined)
    return { forbidden: configOverride, refusal: "config-override" };
  return undefined;
}

function gitSpawnPreflight(
  args: readonly string[],
  options: GitProcessOptions,
): GitProcessResult | undefined {
  // Fail closed before the spawn: a remote-command option, an external-diff/textconv enabling
  // flag, or a `-c`/`--config-env` override of a dangerous config key is refused here so none of
  // them can ever reach the child process — however they got into `args` (audit finding #3348).
  // Each check names its own `GitRefusalClass` so the refusal stays a structured fact a consumer
  // can log body-free (AGENTS.md §8 Rule 1); the raw token stays in `stderr` and goes no further.
  const refused = firstRefusal(args);
  if (refused !== undefined) return refusedOptionResult(refused.forbidden, refused.refusal);
  return signalIsAborted(options.abortSignal) ? abortedProcessResult() : undefined;
}

interface ProcessActivity {
  /** Called for every chunk, before it is captured: re-arms the stall bound, feeds `onOutput`. */
  readonly onChunk: (stream: "stdout" | "stderr", chunk: Buffer) => void;
}

function wireGitProcessEvents(
  child: ChildProcess,
  state: RunState,
  maxBytes: number,
  settle: (result: GitProcessResult) => void,
  activity: ProcessActivity,
): void {
  child.stdout?.on("data", (chunk: Buffer) => {
    activity.onChunk("stdout", chunk);
    captureChunk(state, child, state.stdout, chunk, maxBytes);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    activity.onChunk("stderr", chunk);
    captureChunk(state, child, state.stderr, chunk, maxBytes);
  });
  const settleSpawnError = (): void => {
    settle({
      ...SPAWN_ERROR_RESULT,
      truncated: state.truncated,
      timedOut: state.timedOut,
      aborted: state.aborted,
    });
  };
  child.on("error", settleSpawnError);
  // #4068: on Windows a refused spawn (a cwd at or above MAX_PATH) destroys both pipes with
  // `read ENOTCONN` before the child's own `error`. Unheard, a pipe error is an uncaught exception
  // that terminates the server, so a pipe failure ends the run as a spawn failure instead.
  const onStreamError = (): void => {
    terminateWithEscalation(state, child);
    settleSpawnError();
  };
  child.stdout?.on("error", onStreamError);
  child.stderr?.on("error", onStreamError);
  child.on("close", (exitCode, signal) => {
    settle(runResult(state, exitCode, signal));
  });
}

export type GitProcessSpawn = (
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
) => ChildProcess;

const spawnGitProcess: GitProcessSpawn = (command, args, cwd, env) => {
  return ownGitProcessGroup(
    spawn(command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      detached: GIT_CHILD_DETACHED,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
};

function superviseGitProcess(
  child: ChildProcess,
  options: GitProcessOptions,
  resolveResult: (result: GitProcessResult) => void,
): void {
  const state = newRunState();
  const onAbort = (): void => {
    state.truncated = true;
    state.aborted = true;
    terminateWithEscalation(state, child);
  };
  options.abortSignal?.addEventListener("abort", onAbort, { once: true });
  if (signalIsAborted(options.abortSignal)) onAbort();
  const expire = (): void => {
    state.truncated = true;
    state.timedOut = true;
    terminateWithEscalation(state, child);
  };
  // A run that reports its silence is bounded by that alone; any other run by its total time.
  const armStall = (): void => {
    clearTimeout(state.stallTimer);
    state.stallTimer = setTimeout(expire, options.stallTimeoutMs);
  };
  const stalls = options.stallTimeoutMs !== undefined;
  const timer = stalls ? undefined : setTimeout(expire, options.timeoutMs);
  if (stalls) armStall();
  const settle = (result: GitProcessResult): void => {
    if (state.settled) return;
    state.settled = true;
    clearTimeout(timer);
    clearTimeout(state.stallTimer);
    if (state.killTimer !== undefined) clearTimeout(state.killTimer);
    options.abortSignal?.removeEventListener("abort", onAbort);
    resolveResult(result);
  };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const activity: ProcessActivity = {
    onChunk: (stream, chunk) => {
      if (stalls && !state.settled && !state.timedOut) armStall();
      const text = decoders[stream].write(chunk);
      if (text.length > 0) options.onOutput?.(text);
    },
  };
  wireGitProcessEvents(child, state, options.maxBytes, settle, activity);
}

function createGitProcessRunnerWithFixedArgs(
  buildEnv: () => NodeJS.ProcessEnv,
  fixedArgs: readonly string[],
  dispatch: GitProcessSpawn = spawnGitProcess,
): GitProcessRunner {
  return (args, options) =>
    new Promise((resolveResult) => {
      // Fail closed before the spawn: a remote-command option (`--upload-pack`/`--receive-pack`/
      // `--exec`) in the args — however it got there — is refused, so git can never be steered
      // into executing an arbitrary local command via a hostile URL argument.
      const preflight = gitSpawnPreflight(args, options);
      if (preflight !== undefined) {
        resolveResult(preflight);
        return;
      }
      const env = buildEnv();
      const resolution = resolveGitExecutable(env, options.cwd);
      if (!resolution.ok) {
        const base =
          resolution.reason === "untrusted-location" ? SPAWN_UNTRUSTED_RESULT : SPAWN_ERROR_RESULT;
        resolveResult({ ...base, truncated: false, timedOut: false, aborted: false });
        return;
      }
      const child = dispatch(
        resolution.path,
        [...fixedArgs, ...withDiffFamilyNeutralized(args)],
        options.cwd,
        env,
      );
      superviseGitProcess(child, options, resolveResult);
    });
}

export function createGitProcessRunner(buildEnv: () => NodeJS.ProcessEnv): GitProcessRunner {
  return createGitProcessRunnerWithFixedArgs(buildEnv, []);
}

/**
 * Keiko's governed outbound transport for a connected transfer (ADR-0038, ADR-0128): the proxy and
 * the CA bundle its own GitHub API calls use. The transfer runs with no global Git configuration,
 * so these reach Git only as explicit `-c` values; the token never rides along with a setting the
 * person's own configuration could redirect.
 */
export interface GitConnectorTransport {
  /** `http(s)://host:port` of the governed HTTPS proxy; credentials must not be embedded. */
  readonly httpsProxy?: string | undefined;
  /**
   * Set when the governed configuration exempts this process's one target from its proxy. Keiko's
   * own rule matcher decides that (`proxyForTarget`); Git never sees a rule, because curl reads
   * `NO_PROXY` differently (no port, no `*.domain`, trailing dots ignored).
   */
  readonly direct?: true | undefined;
  /** Absolute path of the governed PEM bundle Git must trust in addition to its own roots. */
  readonly caBundlePath?: string | undefined;
}

/** The `-c` values and environment one governed transport adds to a connected Git process. */
export interface GitConnectorTransportSettings {
  readonly configArgs: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    // A code point at or above U+10000 (a surrogate pair) is never a control character.
    const code = value.codePointAt(index) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validProxyUrl(value: string): boolean {
  if (hasControlCharacter(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" &&
    url.password === ""
  );
}

/**
 * The settings a governed transport adds to a connected Git process (fetch, clone or push). Returns
 * undefined when a value is unusable: the transfer then fails closed instead of running bare.
 */
export function gitConnectorTransportSettings(
  transport: GitConnectorTransport | undefined,
): GitConnectorTransportSettings | undefined {
  const { httpsProxy, direct, caBundlePath } = transport ?? {};
  const trust = caConfigArgs(caBundlePath);
  const proxy = proxyConfigArgs(httpsProxy, caBundlePath);
  if (trust === undefined || proxy === undefined) return undefined;
  // `*` alone is how curl reads "every host"; the process has one target and follows no redirect.
  const env = direct === true ? { NO_PROXY: "*", no_proxy: "*" } : {};
  return { configArgs: [...proxy, ...trust], env };
}

function caConfigArgs(caBundlePath: string | undefined): readonly string[] | undefined {
  if (caBundlePath === undefined) return [];
  if (caBundlePath.length === 0 || hasControlCharacter(caBundlePath)) return undefined;
  return ["-c", `http.sslCAInfo=${caBundlePath}`];
}

function proxyConfigArgs(
  httpsProxy: string | undefined,
  caBundlePath: string | undefined,
): readonly string[] | undefined {
  if (httpsProxy === undefined) return [];
  if (!validProxyUrl(httpsProxy)) return undefined;
  const args = ["-c", `http.proxy=${httpsProxy}`];
  // An HTTPS proxy presents its own certificate, which Git checks against `http.proxySSLCAInfo`,
  // never against `http.sslCAInfo`: the governed bundle must reach both.
  if (caBundlePath !== undefined && new URL(httpsProxy).protocol === "https:")
    args.push("-c", `http.proxySSLCAInfo=${caBundlePath}`);
  return args;
}

/**
 * Connector-owned spawn and fixed credential settings for an isolated HTTPS fetch. `transport` is
 * Keiko's governed proxy and CA (see `GitConnectorTransport`); the caller passes it from the
 * server's egress configuration.
 */
export function createGitConnectorFetchRunner(
  credentialConfig: readonly string[],
  dispatch: GitProcessSpawn,
  transport?: GitConnectorTransport,
): GitProcessRunner {
  const resolved = gitConnectorTransportSettings(transport);
  if (resolved === undefined)
    return () => Promise.resolve(refusedOptionResult("transport", "config-override"));
  const run = createGitProcessRunnerWithFixedArgs(
    () => ({ ...gitEnv(), ...resolved.env, GIT_ALLOW_PROTOCOL: "https" }),
    [...NO_REDIRECTED_DOWNLOAD_ARGS, ...resolved.configArgs, ...credentialConfig],
    dispatch,
  );
  return async (args, options) => {
    const command = gitSubcommand(args);
    return command === "fetch"
      ? await run(args, options)
      : refusedOptionResult(command ?? "fetch", "config-override");
  };
}

/**
 * Connector-owned TRANSFER of one HTTPS repository (ADR-0128: a configuration-isolated Git receives
 * the connection's token, like the connected fetch). The environment and the global configuration
 * are the isolated ones (`gitEnv`), so a global `http.<url>.sslVerify=false` or `insteadOf` rewrite
 * can neither carry the token to an untrusted server nor redirect the clone, and redirects are never
 * followed. Keiko's governed proxy and CA arrive only through `transport`. Nothing is checked out:
 * the caller checks the files out afterwards with `createGitConnectorCheckoutRunner`, under the
 * person's own configuration and with no credential.
 */
export function createGitConnectorCloneRunner(
  credentialConfig: readonly string[],
  dispatch: GitProcessSpawn,
  transport?: GitConnectorTransport,
): GitProcessRunner {
  const resolved = gitConnectorTransportSettings(transport);
  if (resolved === undefined)
    return () => Promise.resolve(refusedOptionResult("transport", "config-override"));
  const run = createGitProcessRunnerWithFixedArgs(
    () => ({ ...gitEnv(), ...resolved.env, GIT_ALLOW_PROTOCOL: "https" }),
    [
      ...NETWORK_CONFIG_ARGS,
      "-c",
      "http.followRedirects=false",
      ...resolved.configArgs,
      ...credentialConfig,
    ],
    dispatch,
  );
  return async (args, options) => {
    const index = findSubcommandIndex(args);
    if (index === undefined || args[index] !== "clone")
      return refusedOptionResult(gitSubcommand(args) ?? "clone", "config-override");
    // The transfer never checks out: smudge filters would need the credential again, and the
    // person's configuration must never run next to it.
    const transfer = args.includes("--no-checkout")
      ? args
      : [...args.slice(0, index + 1), "--no-checkout", ...args.slice(index + 1)];
    return await run(transfer, options);
  };
}

const CHECKOUT_LISTING_MAX_BYTES = 1024 * 1024;

// Every checkout command and probe runs in the folder's own repository and nowhere else: Git never
// searches upward, so a folder without its own `.git` fails instead of checking out (and
// discarding the uncommitted work of) a repository that encloses it.
function checkoutRunnerIn(folder: string): (extra: readonly string[]) => GitProcessRunner {
  const buildEnv = (): NodeJS.ProcessEnv => ({
    ...networkGitEnv(),
    GIT_ALLOW_PROTOCOL: "",
    GIT_NO_LAZY_FETCH: "1",
    GIT_LFS_SKIP_SMUDGE: "1",
    GIT_DIR: join(folder, ".git"),
    GIT_WORK_TREE: folder,
  });
  return (extra) =>
    createGitProcessRunnerWithFixedArgs(buildEnv, [...NETWORK_CONFIG_ARGS, ...extra]);
}

/**
 * Checks out the files of a repository the connector already transferred. It runs under the
 * person's own Git configuration (line endings, attributes) but with no credential helper, no
 * hooks, no network protocol and no smudge: every configured filter driver is neutralized and Git
 * LFS is told to skip its smudge, so a filter that would need the one-use credential again cannot
 * fail the clone. The result reports how many drivers were neutralized.
 */
export function createGitConnectorCheckoutRunner(): GitProcessRunner {
  return async (args, options) => {
    const command = gitSubcommand(args);
    if (command !== "checkout")
      return refusedOptionResult(command ?? "checkout", "config-override");
    if (options.beforeNetworkDispatch?.() === false) return abortedProcessResult();
    const runWith = checkoutRunnerIn(options.cwd);
    const queryOptions: GitProcessOptions = {
      ...options,
      maxBytes: CHECKOUT_LISTING_MAX_BYTES,
      onOutput: undefined,
      stallTimeoutMs: undefined,
    };
    const unborn = await unbornHeadResult(runWith([]), args, queryOptions);
    if (unborn !== undefined) return unborn;
    const names = await configuredFilterDrivers(runWith([]), args, queryOptions);
    if ("exitCode" in names) return names;
    const result = await runWith(filterNeutralizingArgs(names))(args, options);
    if (result.exitCode !== 0 || names.length === 0) return { ...result, skippedFilterDrivers: 0 };
    const used = await usedFilterDrivers(runWith([]), args, queryOptions, names);
    return { ...result, skippedFilterDrivers: used };
  };
}

// The configured filter drivers, or the refusal or stop that ends the checkout.
async function configuredFilterDrivers(
  run: GitProcessRunner,
  args: readonly string[],
  options: GitProcessOptions,
): Promise<readonly string[] | GitProcessResult> {
  const listing = await run(configNamesArgs(args), options);
  if (listing.timedOut === true || listing.aborted === true)
    return { ...listing, stdout: "", stderr: "" };
  if (listing.truncated || listing.exitCode !== 0)
    return refusedOptionResult("filter", "config-override");
  const names = filterDriverNames(listing.stdout);
  return names.every((name) => FILTER_DRIVER_NAME_OVERRIDABLE.test(name))
    ? names
    : refusedOptionResult("filter", "config-override");
}

// The remote's HEAD may name a branch it does not have (an emptied or renamed default). A plain
// `git clone` then succeeds with a warning and leaves no checkout, and so does the connected one.
async function unbornHeadResult(
  run: GitProcessRunner,
  args: readonly string[],
  options: GitProcessOptions,
): Promise<GitProcessResult | undefined> {
  const probe = await run(
    configQueryArgs(args, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
    options,
  );
  if (probe.timedOut === true || probe.aborted === true)
    return { ...probe, stdout: "", stderr: "" };
  // `--verify --quiet` answers an unresolvable name with exit 1; any other failure is not "no branch".
  if (probe.exitCode !== 1 || probe.truncated) return undefined;
  return {
    exitCode: 0,
    signal: null,
    stdout: "",
    stderr: "warning: remote HEAD refers to nonexistent ref, unable to checkout",
    truncated: false,
    timedOut: false,
    aborted: false,
    skippedFilterDrivers: 0,
  };
}

const ATTRIBUTE_PATH_CHUNK_BYTES = 16 * 1024;
const ATTRIBUTE_MAX_PATHS = 200_000;

function chunkPaths(paths: readonly string[]): readonly (readonly string[])[] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let size = 0;
  for (const path of paths) {
    if (size + path.length + 1 > ATTRIBUTE_PATH_CHUNK_BYTES && current.length > 0) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(path);
    size += path.length + 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

// `git check-attr -z filter` prints `<path>\0filter\0<value>\0` per path.
function attributeValues(output: string): readonly string[] {
  const fields = output.split("\0");
  const values: string[] = [];
  for (let index = 2; index < fields.length; index += 3) values.push(fields[index] ?? "");
  return values;
}

// The characters Git accepts in an `attr:` pathspec value; another driver name is read path by path.
const PATHSPEC_ATTRIBUTE_VALUE = /^[A-Za-z0-9_-]+$/u;

/**
 * How many of the neutralised drivers a checked-out path actually names in its `filter` attribute.
 * A repository that uses no filter reports 0 however many drivers the person configured (a global
 * `git lfs install`) and however many files it holds: Git itself selects the paths carrying each
 * driver (`:(attr:filter=<name>)`), so one listed path, or more than fit, means the driver is used.
 * When Git cannot answer, the answer stays the configured count, so a possible pointer file is
 * still announced.
 */
async function usedFilterDrivers(
  run: GitProcessRunner,
  args: readonly string[],
  options: GitProcessOptions,
  names: readonly string[],
): Promise<number> {
  if (!names.every((name) => PATHSPEC_ATTRIBUTE_VALUE.test(name)))
    return checkedFilterDrivers(run, args, options, names);
  const listings = await Promise.all(
    names.map((name) =>
      run(configQueryArgs(args, ["ls-files", "-z", "--", `:(attr:filter=${name})`]), options),
    ),
  );
  if (listings.some((listing) => listing.exitCode !== 0)) return names.length;
  return listings.filter((listing) => listing.truncated || listing.stdout.length > 0).length;
}

// A driver name Git cannot match in a pathspec: each checked-out path's attribute is read instead,
// in bounds; past them the configured count stands.
async function checkedFilterDrivers(
  run: GitProcessRunner,
  args: readonly string[],
  options: GitProcessOptions,
  names: readonly string[],
): Promise<number> {
  const listing = await run(configQueryArgs(args, ["ls-files", "-z"]), options);
  const paths = listing.stdout.split("\0").filter((path) => path.length > 0);
  if (listing.exitCode !== 0 || listing.truncated || paths.length > ATTRIBUTE_MAX_PATHS)
    return names.length;
  const wanted = new Set(names);
  const found = new Set<string>();
  for (const chunk of chunkPaths(paths)) {
    const result = await run(
      configQueryArgs(args, ["check-attr", "-z", "filter", "--", ...chunk]),
      options,
    );
    if (result.exitCode !== 0 || result.truncated) return names.length;
    for (const value of attributeValues(result.stdout)) if (wanted.has(value)) found.add(value);
    if (found.size === wanted.size) break;
  }
  return found.size;
}

// A filter driver is a program named by repository-local configuration, under a name the repository
// chooses, and `status` and the diff family run its `clean` command on any modified file carrying
// the attribute. A folder can hold a repository whose configuration an agent or a download wrote
// (#4271 audit, reproduced), and a person opening that folder must not run it. The local reads
// already ignore global configuration, where a filter such as Git LFS is normally installed, so a
// local driver is treated the same way: its names are read first and each is overridden to nothing.
const FILTER_APPLYING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "blame",
  "status",
  "diff",
  "diff-files",
  "diff-index",
  "ls-files",
]);
// A nested repository is another repository: to learn whether its work tree is dirty, Git starts a
// child process there, under that repository's configuration, so the listing below cannot name its
// drivers (#4271). A commit it moved to stays visible, read from its refs with no child; only its
// uncommitted changes are left to the person opening it. The flag, not `diff.ignoreSubmodules`:
// a repository's `submodule.<name>.ignore` outranks that setting.
const NESTED_REPOSITORY_ASKING_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "diff-files",
  "diff-index",
]);
const NESTED_REPOSITORY_ISOLATION_ARGS: readonly string[] = ["--ignore-submodules=dirty"];
const NESTED_REPOSITORY_REOPENING_FLAG = /^--(?:ignore-submodules|submodule)(?:=|$)/u;
// A caller may still name a value that asks no nested repository anything: `dirty` and `all` skip
// the work-tree question, and `short` only prints the recorded commit, which the superproject holds.
const NESTED_REPOSITORY_ISOLATED_FLAGS: ReadonlySet<string> = new Set([
  "--ignore-submodules=dirty",
  "--ignore-submodules=all",
  "--submodule=short",
]);

function nestedRepositoryReopeningFlag(args: readonly string[]): string | undefined {
  return args.find(
    (arg) =>
      NESTED_REPOSITORY_REOPENING_FLAG.test(arg) && !NESTED_REPOSITORY_ISOLATED_FLAGS.has(arg),
  );
}

function withNestedRepositoriesIsolated(args: readonly string[]): readonly string[] {
  const index = findSubcommandIndex(args);
  if (index === undefined || !NESTED_REPOSITORY_ASKING_SUBCOMMANDS.has(args[index] ?? "")) {
    return args;
  }
  return [
    ...args.slice(0, index + 1),
    ...NESTED_REPOSITORY_ISOLATION_ARGS,
    ...args.slice(index + 1),
  ];
}

const FILTER_DRIVER_KEY = /^filter\.(.+)\.(?:clean|smudge|process|required)$/iu;
const FILTER_DRIVER_NAME_OVERRIDABLE = /^[^=\n\r\0]+$/u;
const FILTER_LISTING_MAX_BYTES = 1024 * 1024;

// The listing must read the configuration the read itself will use, so it keeps the caller's `-C`.
function configQueryArgs(args: readonly string[], query: readonly string[]): readonly string[] {
  const index = findSubcommandIndex(args) ?? 0;
  return [...args.slice(0, index), ...query];
}

function configNamesArgs(args: readonly string[]): readonly string[] {
  return configQueryArgs(args, ["config", "--name-only", "--list"]);
}

function filterDriverNames(listing: string): readonly string[] {
  const names = listing
    .split("\n")
    .map((key) => FILTER_DRIVER_KEY.exec(key)?.[1])
    .filter((name): name is string => name !== undefined);
  return [...new Set(names)];
}

function filterNeutralizingArgs(names: readonly string[]): readonly string[] {
  return names.flatMap((name) => [
    "-c",
    `filter.${name}.clean=`,
    "-c",
    `filter.${name}.smudge=`,
    "-c",
    `filter.${name}.process=`,
    "-c",
    `filter.${name}.required=false`,
  ]);
}

// Local reads use the hardened, config-isolated env; network sync needs credential account state
// but command-overrides repository-controlled executable config and never prompts — see env.ts.
const localGitProcessRunner = createGitProcessRunnerWithFixedArgs(gitEnv, LOCAL_READ_CONFIG_ARGS);

// The line-ending keys are read per call, in the read's own directory, because a repository-local
// `core.autocrlf` outranks the user's scopes and `-c` outranks the repository file: forwarding the
// value Git itself resolves (in the caller's `-C` directory) keeps that precedence. The query
// executes nothing and is bounded by the read's own deadline, so no cache (and no stale value after
// the person edits their configuration) is needed. It has no shorter limit of its own: a slow answer
// would otherwise report every CRLF file as changed. A query that uses up the deadline times the
// read out; any other failure forwards nothing, the previous fully isolated behaviour.
const LINE_ENDING_QUERY_MAX_BYTES = 4 * 1024;

async function resolveLineEndingArgs(
  hostEnv: () => NodeJS.ProcessEnv,
  args: readonly string[],
  options: Parameters<GitProcessRunner>[1],
): Promise<readonly string[]> {
  const listing = await createGitProcessRunnerWithFixedArgs(
    () => ({ ...networkGitEnv(hostEnv()), GIT_CONFIG_NOSYSTEM: "0" }),
    PLATFORM_GIT_CONFIG_ARGS,
  )(configQueryArgs(args, LINE_ENDING_CONFIG_QUERY), {
    ...options,
    maxBytes: LINE_ENDING_QUERY_MAX_BYTES,
  });
  if (listing.exitCode !== 0 || listing.truncated || listing.timedOut || listing.aborted) return [];
  return lineEndingConfigArgs(listing.stdout);
}

export function createLocalGitProcessRunner(
  hostEnv: () => NodeJS.ProcessEnv = () => process.env,
): GitProcessRunner {
  return async (args, options) => {
    if (!FILTER_APPLYING_SUBCOMMANDS.has(gitSubcommand(args) ?? ""))
      return await localGitProcessRunner(args, options);
    const reopening = nestedRepositoryReopeningFlag(args);
    if (reopening !== undefined) return refusedOptionResult(reopening, "config-override");
    return await runWithEffectiveLineEndings(
      hostEnv,
      withNestedRepositoriesIsolated(args),
      options,
    );
  };
}

export const defaultGitProcessRunner: GitProcessRunner = createLocalGitProcessRunner();

// Answers whether a host kept Keiko's own runner, without handing that runner to the caller.
export function isDefaultGitProcessRunner(runner: GitProcessRunner): boolean {
  return runner === defaultGitProcessRunner;
}

async function runWithEffectiveLineEndings(
  hostEnv: () => NodeJS.ProcessEnv,
  args: readonly string[],
  options: Parameters<GitProcessRunner>[1],
): Promise<GitProcessResult> {
  const startedAt = Date.now();
  const lineEndings = await resolveLineEndingArgs(hostEnv, args, options);
  // The configuration lookup and checkout share the caller's deadline.
  const timeoutMs = options.timeoutMs - (Date.now() - startedAt);
  if (timeoutMs <= 0) return timedOutProcessResult();
  return await runFilterNeutralized(args, { ...options, timeoutMs }, lineEndings);
}

// With a line-ending conversion in effect, Git names every file it would convert on stderr. Those
// notices share the caller's byte limit with the answer, so a change to many files returned no diff
// at all. A read converts nothing, so it does not ask for them; staging reads the person's own value.
const NO_LINE_ENDING_NOTICE_ARGS: readonly string[] = ["-c", "core.safecrlf=false"];

async function runFilterNeutralized(
  args: readonly string[],
  options: Parameters<GitProcessRunner>[1],
  lineEndings: readonly string[],
): Promise<GitProcessResult> {
  const startedAt = Date.now();
  // The caller's byte bound is about the read's own answer; the listing has its own. The two share
  // the caller's time, so this step cannot extend a deadline.
  const listing = await localGitProcessRunner(configNamesArgs(args), {
    ...options,
    maxBytes: FILTER_LISTING_MAX_BYTES,
  });
  // Outside a repository the listing is empty and the read fails on its own. A listing cut short
  // cannot prove there is no driver, so that read does not run, and configuration names never
  // stand in for the read's answer.
  if (listing.timedOut || listing.aborted) return { ...listing, stdout: "", stderr: "" };
  if (listing.truncated) return refusedOptionResult("filter", "config-override");
  // `config --list` fails only when the configuration cannot be read, and then proves nothing.
  if (listing.exitCode !== 0) return { ...listing, stdout: "" };
  const read = { ...options, timeoutMs: Math.max(1, options.timeoutMs - (Date.now() - startedAt)) };
  const names = filterDriverNames(listing.stdout);
  if (!names.every((name) => FILTER_DRIVER_NAME_OVERRIDABLE.test(name)))
    return refusedOptionResult("filter", "config-override");
  if (options.beforeNetworkDispatch?.() === false) return abortedProcessResult();
  return await createGitProcessRunnerWithFixedArgs(gitEnv, [
    ...LOCAL_READ_CONFIG_ARGS,
    ...NO_LINE_ENDING_NOTICE_ARGS,
    ...lineEndings,
    ...filterNeutralizingArgs(names),
  ])(args, read);
}

/**
 * Integrate Git data already fetched by the connector. The import reads a local scratch repository
 * only (`file` protocol) and never any credential helper, but otherwise runs with the person's own
 * Git configuration, exactly like their ordinary pull: line endings and checkout filters convert the
 * files the same way.
 */
export const gitFileOnlySyncRunner: GitProcessRunner = async (args, options) => {
  const command = gitSubcommand(args);
  if (command !== "fetch" && command !== "pull")
    return refusedOptionResult(command ?? "sync", "config-override");
  if (options.beforeNetworkDispatch?.() === false) return abortedProcessResult();
  const env = { ...networkGitEnv(), GIT_ALLOW_PROTOCOL: "file" };
  return await createGitProcessRunnerWithFixedArgs(() => env, NETWORK_CONFIG_ARGS)(args, options);
};

// The subcommands that rewrite the person's checkout from commits already in the repository, and
// the two reads (`diff`, `ls-files`) that tell whether such a rewrite would overwrite an ignored file, and
// the removal of the one ref a pull request checkout fetched into (`update-ref`).
const WORKTREE_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "switch",
  "merge",
  "rebase",
  "diff",
  "ls-files",
  "update-ref",
]);

// The one ref a pull request checkout fetches into: `refs/keiko/pr-checkout/` and 24 hex digits.
const OWNED_PULL_REQUEST_REF = /^refs\/keiko\/pr-checkout\/[0-9a-f]{24}$/u;

/**
 * `update-ref` is allowed for exactly one thing: deleting a checkout's own ref. Any other form
 * (moving a branch, `--stdin`, another ref) would let this runner rewrite the person's history.
 */
function isOwnedPullRequestRefRemoval(args: readonly string[]): boolean {
  const index = findSubcommandIndex(args);
  if (index === undefined) return false;
  const rest = args.slice(index + 1);
  return rest.length === 2 && rest[0] === "-d" && OWNED_PULL_REQUEST_REF.test(rest[1] ?? "");
}

/**
 * A run that rewrites the person's checkout from commits already in the repository: the pull
 * request switch, the merge or rebase after a pinned fetch, and the undo of a pull that stopped.
 * It runs with the person's own Git configuration, as their pull does, so checkout filters such as
 * Git LFS convert files the same way and an undo sees the tree the pull made, and with hooks off,
 * so a hook a pull request brings along never runs. Nothing remote-facing is allowed.
 */
export const gitWorktreeWriteRunner: GitProcessRunner = async (args, options) => {
  const command = gitSubcommand(args);
  if (command === undefined || !WORKTREE_WRITE_SUBCOMMANDS.has(command))
    return refusedOptionResult(command ?? "worktree-write", "config-override");
  if (command === "update-ref" && !isOwnedPullRequestRefRemoval(args))
    return refusedOptionResult(command, "config-override");
  if (options.beforeNetworkDispatch?.() === false) return abortedProcessResult();
  if (options.transport !== undefined && command !== "update-ref")
    return runMachineGit(
      args,
      { ...options, withoutCredentialHelpers: true },
      networkGitEnv(),
      true,
    );
  const env = networkGitEnv();
  return await createGitProcessRunnerWithFixedArgs(() => env, NETWORK_CONFIG_ARGS)(args, options);
};

const CREDENTIAL_LISTING_EXIT_CODES: ReadonlySet<number | null> = new Set([0, 1]);
const NETWORK_CREDENTIAL_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "clone",
  "fetch",
  "pull",
  "push",
  "ls-remote",
]);

/** A helper probe is not the requested remote command: its exit zero must never imply success. */
function credentialDiscoveryUnavailable(listing?: GitProcessResult): GitProcessResult {
  const aborted = listing?.aborted === true;
  const timedOut = listing?.timedOut === true;
  return {
    exitCode: 128,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: aborted || timedOut,
    aborted,
    timedOut,
    ...(aborted || timedOut ? {} : { refusal: "credential-discovery-unavailable" as const }),
    credentialHelperSource: "unavailable",
  };
}

function credentialDiscoveryFailure(listing: GitProcessResult): GitProcessResult | undefined {
  // A spawn/trust failure has no configuration output; preserve that specific closed cause.
  if (listing.exitCode === 127 || listing.refusal !== undefined)
    return { ...listing, stdout: "", stderr: "", credentialHelperSource: "unavailable" };
  if (
    listing.timedOut ||
    listing.aborted ||
    listing.truncated ||
    !CREDENTIAL_LISTING_EXIT_CODES.has(listing.exitCode)
  )
    return credentialDiscoveryUnavailable(listing);
  return undefined;
}

function networkDispatchBudget(
  options: GitProcessOptions,
  listing: GitProcessResult,
  startedAt: number,
): number | GitProcessResult {
  if (signalIsAborted(options.abortSignal) || options.beforeNetworkDispatch?.() === false)
    return { ...abortedProcessResult(), credentialHelperSource: "unavailable" };
  const remainingMs = options.timeoutMs - (performance.now() - startedAt);
  return remainingMs > 0
    ? remainingMs
    : credentialDiscoveryUnavailable({ ...listing, timedOut: true });
}

// A network operation may use the user's direct system/global helpers, never executable settings
// owned by the repository. Read only that narrow configuration, then append it after the existing
// empty helper reset. No includes, ambient GIT_CONFIG_* overrides or other system settings cross
// the boundary. Discovery and the remote operation share one environment snapshot and deadline.
export const defaultGitNetworkProcessRunner: GitProcessRunner = async (args, options) => {
  const preflight = gitSpawnPreflight(args, options);
  if (preflight !== undefined) return preflight;
  const env = networkGitEnv();
  const run = createGitProcessRunnerWithFixedArgs(() => env, NETWORK_CONFIG_ARGS);
  if (WORKTREE_WRITE_SUBCOMMANDS.has(gitSubcommand(args) ?? "") && options.transport !== undefined)
    return gitWorktreeWriteRunner(args, options);
  if (!NETWORK_CREDENTIAL_SUBCOMMANDS.has(gitSubcommand(args) ?? ""))
    return await run(args, options);
  if (options.githubCredentialWebUrls === null) return credentialDiscoveryUnavailable();
  return await runMachineGit(args, options, env);
};

export function machineGitTransport(
  targets: readonly GitTransportTarget[],
  options: GitProcessOptions,
  host: NodeJS.ProcessEnv,
): ReturnType<typeof resolveMachineTransport> {
  return resolveMachineTransport(targets, options, host, (env) =>
    createGitProcessRunnerWithFixedArgs(() => env, NETWORK_CONFIG_ARGS),
  );
}

async function defaultFetchRemote(options: GitProcessOptions): Promise<string | undefined> {
  const local: GitProcessRunner = (args, opts) =>
    defaultGitProcessRunner(["-C", opts.cwd, ...args], { ...opts, onOutput: undefined });
  const branch = await local(["symbolic-ref", "-q", "--short", "HEAD"], options);
  if (branch.exitCode === 1) return "origin";
  if (branch.exitCode !== 0 || branch.truncated) return undefined;
  const remote = await local(
    ["config", "--get", `branch.${branch.stdout.trimEnd()}.remote`],
    options,
  );
  if (remote.exitCode === 0 && !remote.truncated) return remote.stdout.trimEnd();
  if (remote.exitCode !== 1) return undefined;
  const names = await local(["remote"], options);
  if (names.exitCode !== 0 || names.truncated) return undefined;
  const listed = names.stdout.trimEnd().split(/\r?\n/u);
  return listed.length === 1 ? listed[0] : "origin";
}

function destinationRead(env: NodeJS.ProcessEnv, options: GitProcessOptions): DestinationRead {
  const run = createGitProcessRunnerWithFixedArgs(() => env, NETWORK_CONFIG_ARGS);
  return (query) =>
    run(query, { ...options, onOutput: undefined, maxBytes: 16384, stallTimeoutMs: undefined });
}

// `git clone` reads no repository around the folder it runs in, only the new one. The lookup runs in
// an empty repository beside the destination, so conditional rules of that place apply as in Git.
async function cloneDestination(
  address: string,
  env: NodeJS.ProcessEnv,
  options: GitProcessOptions,
): ReturnType<typeof addressDestination> {
  const folder = await mkdtemp(join(options.cwd, ".keiko-address-")).catch(() => undefined);
  if (folder === undefined) return undefined;
  try {
    const inside = destinationRead(env, { ...options, cwd: folder });
    const made = await inside(["init", "-q", "--template="]);
    return made.exitCode === 0 ? await addressDestination(inside, address) : undefined;
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function networkTarget(
  args: readonly string[],
  options: GitProcessOptions,
  env: NodeJS.ProcessEnv,
): Promise<GitTransportTarget | undefined> {
  if (options.transportTarget !== undefined) return options.transportTarget;
  const index = findSubcommandIndex(args);
  if (index === undefined) return undefined;
  const command = args[index];
  if (command === undefined) return undefined;
  const name = await networkRemote(args, index, command, options);
  if (!name) return undefined;
  const read = destinationRead(env, options);
  if (command === "clone") {
    const found = await cloneDestination(name, env, options);
    return found && { ...found, alias: "origin", dispatchAlias: "origin" };
  }
  if (name.includes(":") || /^(?:[/\\]|\.{1,2}[/\\])/u.test(name)) {
    return await addressDestination(read, name);
  }
  const found = await remoteDestination(read, options.cwd, name, command === "push");
  return found && { ...found, alias: name, dispatchAlias: name, repository: options.cwd };
}

async function networkRemote(
  args: readonly string[],
  index: number,
  command: string,
  options: GitProcessOptions,
): Promise<string | undefined> {
  const explicit = WORKTREE_WRITE_SUBCOMMANDS.has(command)
    ? undefined
    : args.slice(index + 1).find((arg) => !arg.startsWith("-"));
  return explicit ?? options.checkoutRemote ?? defaultFetchRemote(options);
}

function transportRefusal(): GitProcessResult {
  return {
    ...refusedOptionResult("transport-unavailable", "transport-unavailable"),
    transportSource: "unavailable",
  };
}

function withoutProxyOutput(
  result: GitProcessResult,
  secrets: readonly string[],
): GitProcessResult {
  if (secrets.length === 0) return result;
  // A bounded tail or server echo can contain a fragment. Preserve a whole listing
  // only when it contains none of the original, encoded or decoded secret values.
  return {
    ...result,
    privateFailure: classifyGitRemoteFailure(result),
    stdout:
      result.exitCode === 0 &&
      !result.truncated &&
      secrets.every((value) => !result.stdout.includes(value))
        ? result.stdout
        : "",
    stderr: "",
  };
}

// A worktree conversion inherits the child environment. Do not grant a repository-defined
// filter or merge driver the proxy credentials admitted for a host driver.
async function hasLocalConversionCommand(
  args: readonly string[],
  options: GitProcessOptions,
): Promise<boolean> {
  const listing = await localGitProcessRunner(configNamesArgs(args), {
    ...options,
    onOutput: undefined,
    maxBytes: FILTER_LISTING_MAX_BYTES,
  });
  return (
    listing.exitCode !== 0 ||
    listing.truncated ||
    filterDriverNames(listing.stdout).length > 0 ||
    /^merge\..+\.driver$/imu.test(listing.stdout)
  );
}

function unavailableRoute(options: GitProcessOptions, count: number): GitProcessResult {
  options.transport?.report?.("unavailable", count, 0);
  return transportRefusal();
}

const REMOTE_TRANSFERS: ReadonlySet<string> = new Set(["fetch", "pull", "push", "ls-remote"]);

// Every address the transfer would reach: a push goes to each push address of its remote.
async function transferUrls(
  read: DestinationRead,
  args: readonly string[],
  cwd: string,
  target: GitTransportTarget,
): Promise<readonly string[]> {
  // Only a push reaches more than the first address of its remote.
  if (target.repository === undefined || gitSubcommand(args) !== "push") return [target.url];
  const listed = await read([
    "-C",
    cwd,
    "remote",
    "get-url",
    "--all",
    "--push",
    "--",
    target.dispatchAlias ?? "",
  ]);
  const urls = listed.exitCode === 0 ? listed.stdout.split(/\r?\n/u).filter(Boolean) : [];
  return [...new Set([target.url, ...urls])];
}

// A clone has no repository yet; a merge or rebase contacts no server.
async function heldTransport(
  args: readonly string[],
  options: GitProcessOptions,
  { env, transport, target }: Omit<MachineDispatch, "started" | "checkout">,
): Promise<MachineDispatch["transport"] | undefined> {
  if (target === undefined || !REMOTE_TRANSFERS.has(gitSubcommand(args) ?? "")) return transport;
  const run = createGitProcessRunnerWithFixedArgs(
    () => ({ ...env, ...transport.env }),
    [...NETWORK_CONFIG_ARGS, ...transport.configArgs],
  );
  const read: DestinationRead = (query) =>
    run(query, { ...options, onOutput: undefined, maxBytes: 16384, stallTimeoutMs: undefined });
  const urls = await transferUrls(read, args, options.cwd, target);
  const pins = await transportOutsideRepository(read, options.cwd, urls);
  return pins && { ...transport, configArgs: [...transport.configArgs, ...pins] };
}

function repositoryRefusal(options: GitProcessOptions): GitProcessResult {
  options.transport?.report?.("unavailable", 1, 0);
  return {
    ...refusedOptionResult("repository-transport-setting", "repository-transport-setting"),
    transportSource: "unavailable",
  };
}

function lacksDestination(
  target: GitTransportTarget | undefined,
  checkout: boolean,
  options: GitProcessOptions,
): boolean {
  return target === undefined && (!checkout || options.checkoutRemote !== undefined);
}

function reportRedirect(target: GitTransportTarget | undefined, options: GitProcessOptions): void {
  if (target?.rewrittenFrom !== undefined) options.onRedirect?.(withoutSignIn(target.url));
}

// The lookups before a transfer share its one deadline: each gets what is left of it, and one that
// was cancelled or used it up is reported as that, never as settings that cannot be used.
function remainingTime(options: GitProcessOptions, started: number): GitProcessOptions {
  const left = options.timeoutMs - (performance.now() - started);
  return { ...options, timeoutMs: Math.max(1, left) };
}

function lookupStop(options: GitProcessOptions, started: number): GitProcessResult | undefined {
  if (signalIsAborted(options.abortSignal)) return abortedProcessResult();
  return performance.now() - started >= options.timeoutMs ? timedOutProcessResult() : undefined;
}

type MachineLookup = Pick<MachineDispatch, "target" | "transport">;

async function lookUpRoute(
  args: readonly string[],
  options: GitProcessOptions,
  env: NodeJS.ProcessEnv,
  checkout: boolean,
  started: number,
): Promise<MachineLookup | GitProcessResult> {
  const left = (): GitProcessOptions => remainingTime(options, started);
  const target = await networkTarget(args, left(), env);
  if (lacksDestination(target, checkout, options)) return unavailableRoute(options, 0);
  const transport = await machineGitTransport(
    target === undefined ? [] : [target],
    left(),
    process.env,
  );
  if (transport === undefined) return transportRefusal();
  const held = await heldTransport(args, left(), { env, target, transport });
  if (held === undefined) return repositoryRefusal(options);
  reportRedirect(target, options);
  const converts = checkout || gitSubcommand(args) === "pull";
  if (transport.secrets.length > 0 && converts && (await hasLocalConversionCommand(args, left()))) {
    return unavailableRoute(options, 1);
  }
  return { target, transport: held };
}

async function runMachineGit(
  args: readonly string[],
  options: GitProcessOptions,
  env: NodeJS.ProcessEnv,
  checkout = false,
): Promise<GitProcessResult> {
  const started = performance.now();
  const route = await lookUpRoute(args, options, env, checkout, started);
  const stopped = lookupStop(options, started);
  if (stopped !== undefined) return stopped;
  if ("exitCode" in route) return route;
  return executeMachineTransfer(args, options, { env, ...route, started, checkout });
}

interface MachineDispatch {
  readonly env: NodeJS.ProcessEnv;
  readonly target: GitTransportTarget | undefined;
  readonly transport: NonNullable<Awaited<ReturnType<typeof machineGitTransport>>>;
  readonly started: number;
  readonly checkout: boolean;
}

function machineTransferPlan(
  args: readonly string[],
  { target, checkout, env, transport }: MachineDispatch,
): { readonly split: boolean; readonly child: NodeJS.ProcessEnv } {
  // The account's file applies to the transfer as it does for Git; the settings handed over decide
  // proxy and certificate. A clone's files are checked out in a second step without them.
  const child = { ...env, ...transport.env };
  const split =
    !checkout &&
    /^https?:\/\//iu.test(target?.url ?? "") &&
    args[0] === "clone" &&
    !args.includes("--no-checkout");
  return { child, split };
}

// The checkout's own rules stay in force during the transfer. One that ties with or outranks the
// rule handed over would lead somewhere else than decided, reported and shown.
async function keepsDestination(
  args: readonly string[],
  options: GitProcessOptions,
  target: GitTransportTarget | undefined,
  child: NodeJS.ProcessEnv,
): Promise<boolean> {
  const command = gitSubcommand(args);
  if (target?.rewrittenFrom === undefined || command === "clone") return true;
  const reached = await connectsTo(
    destinationRead(child, options),
    options.cwd,
    { alias: target.dispatchAlias, stored: target.rewrittenFrom },
    command === "push",
  );
  return reached === target.url;
}

async function executeMachineTransfer(
  args: readonly string[],
  options: GitProcessOptions,
  dispatch: MachineDispatch,
): Promise<GitProcessResult> {
  const { env, transport, started } = dispatch;
  const { child, split } = machineTransferPlan(args, dispatch);
  if (!(await keepsDestination(args, options, dispatch.target, child))) {
    return unavailableRoute(options, 1);
  }
  const timeoutMs = options.timeoutMs - (performance.now() - started);
  if (timeoutMs <= 0) return timedOutProcessResult();
  const result = await runMachineCommand(
    split ? ["clone", "--no-checkout", ...args.slice(1)] : args,
    {
      ...options,
      timeoutMs,
      onOutput: transport.secrets.length === 0 ? options.onOutput : undefined,
    },
    { env, child, configArgs: transport.configArgs },
  );
  const outcome =
    split && result.exitCode === 0
      ? await checkoutMachineClone(args, options, { ...env, ...transport.env }, started, transport)
      : result;
  return { ...withoutProxyOutput(outcome, transport.secrets), transportSource: transport.source };
}

async function ownCloneDirectory(folder: string): Promise<boolean> {
  if (!isAbsolute(folder)) return false;
  const metadata = await lstat(join(folder, ".git")).catch(() => undefined);
  return metadata?.isDirectory() === true;
}

// Isolate the HTTP transfer from account configuration. Restore normal conversion only
// in the new clone, after Git's helpers and network-specific overrides have gone away.
async function checkoutMachineClone(
  args: readonly string[],
  options: GitProcessOptions,
  env: NodeJS.ProcessEnv,
  started: number,
  { secrets, configArgs }: MachineDispatch["transport"],
): Promise<GitProcessResult> {
  const privateProxy = secrets.length > 0;
  const folder = args.at(-1);
  if (!folder || !(await ownCloneDirectory(folder))) return transportRefusal();
  // A streaming transfer spends only the stall clock. Its discovery timeout does not
  // become a total work limit once the last pack arrives.
  const timeoutMs =
    options.stallTimeoutMs === undefined
      ? options.timeoutMs - (performance.now() - started)
      : options.timeoutMs;
  if (timeoutMs <= 0) return timedOutProcessResult();
  const run = createGitProcessRunnerWithFixedArgs(
    () => ({
      ...env,
      GIT_DIR: join(folder, ".git"),
      GIT_WORK_TREE: folder,
      GIT_NO_LAZY_FETCH: "1",
    }),
    [...NETWORK_CONFIG_ARGS, ...configArgs],
  );
  const checkout = {
    ...options,
    cwd: folder,
    timeoutMs,
    onOutput: privateProxy ? undefined : options.onOutput,
  };
  const argsCheckout = ["checkout", "--progress", "-f"];
  const empty = await unbornHeadResult(run, argsCheckout, { ...checkout, onOutput: undefined });
  if (empty !== undefined) return empty;
  const result = await run(argsCheckout, checkout);
  if (result.exitCode === 0 || result.aborted || result.timedOut) return result;
  return { ...result, machineCheckoutFailed: true };
}

interface MachineCommand {
  readonly env: NodeJS.ProcessEnv;
  readonly child: NodeJS.ProcessEnv;
  readonly configArgs: readonly string[];
}

async function runMachineCommand(
  args: readonly string[],
  options: GitProcessOptions,
  command: MachineCommand,
): Promise<GitProcessResult> {
  if (options.withoutCredentialHelpers === true) {
    const run = createGitProcessRunnerWithFixedArgs(
      () => command.child,
      [...NETWORK_CONFIG_ARGS, ...command.configArgs],
    );
    if (options.beforeNetworkDispatch?.() === false) return abortedProcessResult();
    const result = await run(args, options);
    return { ...result, credentialHelperSource: "none" };
  }
  return runWithHostCredentialConfig(args, options, command);
}

async function runWithHostCredentialConfig(
  args: readonly string[],
  options: GitProcessOptions,
  { env, child, configArgs }: MachineCommand,
): Promise<GitProcessResult> {
  const resets = gitHubCredentialResetArgs(options.githubCredentialWebUrls);
  if (resets === undefined) return credentialDiscoveryUnavailable();
  const startedAt = performance.now();
  const listing = await createGitProcessRunnerWithFixedArgs(
    () => ({ ...env, GIT_CONFIG_NOSYSTEM: "0", GIT_CONFIG_SYSTEM: options.transport?.systemFile }),
    NETWORK_CONFIG_ARGS,
  )(HOST_CREDENTIAL_CONFIG_QUERY, {
    ...options,
    maxBytes: 32 * 1024,
    onOutput: undefined,
    stallTimeoutMs: undefined,
  });
  const failure = credentialDiscoveryFailure(listing);
  if (failure !== undefined) return failure;
  const helpers = hostCredentialConfigArgs(listing.stdout);
  if (helpers === undefined) return credentialDiscoveryUnavailable();
  const remainingMs = networkDispatchBudget(options, listing, startedAt);
  if (typeof remainingMs !== "number") return remainingMs;
  const result = await createGitProcessRunnerWithFixedArgs(
    () => child,
    // A final origin-specific empty helper neutralizes earlier matching helper values.
    [...NETWORK_CONFIG_ARGS, ...helpers, ...resets, ...configArgs],
  )(args, { ...options, timeoutMs: remainingMs });
  return { ...result, credentialHelperSource: helpers.length === 0 ? "none" : "host-config" };
}
