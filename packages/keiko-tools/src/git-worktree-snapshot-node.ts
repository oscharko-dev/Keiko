// Read-only worktree snapshot reader for governed local Git flows (Issue #475, Epic #470).
//
// The #472 mutation kernel is PURE over an injected `GitWorktreeSnapshot`: it never reads the live
// repository itself. For the end-user-visible local flows (#475) the SERVER must build a TRUSTWORTHY
// snapshot from the real worktree before driving the kernel — a client must not be able to assert,
// e.g., a staged-file count that would slip a commit past preflight. This module is that reader.
//
// It runs ONLY read-only `git` inspection (status / rev-parse / branch / remote / diff) through the
// SAME no-shell spawn boundary as the mutation adapter, but with its OWN dedicated allowlist that is
// STRUCTURALLY SEPARATE from `GIT_MUTATION_COMMAND_RULES` — it can never reach a write subcommand, and
// the mutation rules can never reach a read subcommand. No generic exec, no shell, no direct FS.
//
// Output is content-free by construction (counts, flags, branch/remote NAMES only) for the snapshot;
// `readStagedPaths` additionally returns the staged relative paths, which stay inside the server for
// scope inference and are never persisted into evidence.

import { gitEnv } from "@oscharko-dev/keiko-git";
import { createHash } from "node:crypto";
import { posix } from "node:path";
import {
  isDenied,
  PathDeniedError,
  type WorkspaceFs,
  type WorkspaceInfo,
} from "@oscharko-dev/keiko-workspace";
import type { CommandRule, CommandResult, SandboxPolicy } from "./types.js";
import {
  DEFAULT_SANDBOX_POLICY,
  GOVERNED_GIT_IDENTITY_SANDBOX_POLICY,
  GOVERNED_GIT_REMOTE_SANDBOX_POLICY,
} from "./types.js";
import {
  nodeSpawnFn,
  runCommand,
  type ExecutableResolver,
  type HomeProvider,
  type RunCommandDeps,
  type SpawnFn,
  type CommandTerminationEvidence,
} from "./exec.js";
import type { GitWorktreeSnapshot } from "./git-mutation-preflight.js";
import { eachInSequence } from "./sequential.js";
import { CommandCancelledError, CommandDeniedError, CommandTimeoutError } from "./errors.js";
import { isSafeGitRefName } from "./git-worktree-adapter.js";
import type { GitStageFile } from "@oscharko-dev/keiko-workspace/internal/git-index";
import type { GitHeadState } from "./git-head-state.js";
import type { GitStagedConversionStats, GitStagedUndecidableReason } from "./git-stage-node.js";
import { gitIndexTreeDigest, parseGitIndexEntries, type IndexEntry } from "./git-index-identity.js";

// The dedicated READ-ONLY allowlist. Mirrors the mutation rules' defence-in-depth flag denials but
// permits only inspection subcommands — no `branch <name>`, no `add`, no `commit`, no network verb.
export const GIT_WORKTREE_READ_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "git",
    allowedSubcommands: Object.freeze([
      "status",
      "rev-parse",
      "branch",
      "remote",
      "diff",
      "ls-files",
      "ls-tree",
      "cat-file",
      "show-ref",
      "for-each-ref",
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
      "--config-env",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--exec-path",
      "--ext-diff",
      "--textconv",
      "--no-index",
      "--contents",
      "--output",
    ]),
  },
]);

// The `GIT_CONFIG_*` scope switches of keiko-git's `gitEnv` — the product's ONE config-isolated
// local-read git profile — picked by name so the platform null-device primitive behind
// `GIT_CONFIG_GLOBAL` keeps a single owner above the contracts leaf (KEIKO-0717 was exactly a
// hand-copied null device drifting on Windows).
function localReadConfigScopePins(): Readonly<Record<string, string>> {
  const pins: Record<string, string> = {};
  for (const [name, value] of Object.entries(gitEnv({}))) {
    if (name.startsWith("GIT_CONFIG_") && value !== undefined) pins[name] = value;
  }
  return Object.freeze(pins);
}

// The dedicated policy for `readGitRemoteUrl` — see its comment for why neither the default policy
// nor the identity lane is right for that ONE read. Built from the exported lane constants:
//   - the identity lane's `envAllowlist`, so the account names (`USER`, `LOGNAME`, ...) are not in
//     the output scrub set and an owner that contains them survives into the URL;
//   - an ISOLATED home (the default ephemeral one) plus `GIT_CONFIG_GLOBAL` = null device and
//     `GIT_CONFIG_NOSYSTEM`, so no user or host config scope can rewrite the checkout's remote;
//   - NO `credentialEnvAllowlist`: a local read authenticates to nothing, so no token reaches git.
//   - `outputScrub: "credentials-only"`: this read's stdout IS the value the caller needs. The
//     default mode scrubs the value of EVERY non-allowlisted parent variable, and a CI runner
//     exports the checkout's own owner/repo as GITHUB_REPOSITORY — so the URL came back as
//     `https://github.com/[REDACTED].git` and every consumer addressed a repository that does not
//     exist. The first repair only hid that from the tests. Credentials are still scrubbed, by
//     governed name, by credential-shaped name and by shape; a context name is not a secret.
export const GIT_REMOTE_URL_READ_SANDBOX_POLICY: SandboxPolicy = Object.freeze({
  ...DEFAULT_SANDBOX_POLICY,
  envAllowlist: GOVERNED_GIT_IDENTITY_SANDBOX_POLICY.envAllowlist,
  credentialEnvAllowlist: undefined,
  outputScrub: "credentials-only",
  homeIsolation: "ephemeral",
  pinnedEnv: Object.freeze({
    ...GOVERNED_GIT_IDENTITY_SANDBOX_POLICY.pinnedEnv,
    ...localReadConfigScopePins(),
  }),
});

/**
 * The object Git's own staging would store for each file's current bytes, computed without running
 * any repository-configured filter driver and without writing an object (git-stage-node.ts
 * `gitStagedObjectIdOf`). `undefined`, or an `undefined` entry, means "cannot tell": the raw reader
 * then keeps the file as modified.
 */
export type GitStagedObjectIdPort = (
  files: readonly (Pick<GitStageFile, "path" | "mode"> & { readonly size?: number })[],
  stats?: GitStagedConversionStats,
) => Promise<ReadonlyMap<string, string | undefined> | GitStagedUndecidableReason | undefined>;

/**
 * Body-free evidence of one raw scan's conversion settlement (#4491): how many stat-dirty regular
 * files were offered to the port, in how many sequential batches, how many settled clean, and whether the port answered, could not decide, or failed (`error` carries the
 * failure for the owner's classification; it is never serialised here).
 */
export interface GitStagedConversionEvidence {
  readonly convertible: number;
  readonly batches: number;
  readonly settledClean: number;
  // Attribute reads split after a truncated answer, and paths left undecided by the hash-run budget.
  readonly attributeSplitCount: number;
  readonly hashBudgetExhaustedCount: number;
  // `unavailable`: the port answered but at least one file could not be judged, so a caller that
  // needs the staged content (a stage review's counts) reports it unavailable (#4491).
  readonly outcome: "answered" | "undecidable" | "unavailable" | "error";
  readonly unavailableCount?: number;
  // Why an undecidable port could not answer (the first batch that said so), when it said.
  readonly reason?: GitStagedUndecidableReason;
  readonly error?: unknown;
  // Where the scan's time went up to the settlement (#4491, W-4: a status of six files took 14 s on
  // a host whose process creation is slow): the listing reads before the path scan, the path scan,
  // and the settlement itself, in whole milliseconds, with the Git processes the operation had
  // started by then (its session's count; 0 without a session).
  readonly timing?: {
    readonly listingMs: number;
    readonly scanMs: number;
    readonly settleMs: number;
    readonly gitSpawnCount: number;
  };
}

/**
 * The scope of ONE logical read operation (a status action, a facts read): it counts the Git
 * processes the operation starts and holds the repository's promisor verdict for its duration, so
 * the probe that guards every read runs once per operation instead of once per read (#4491, W-4:
 * half of a status's processes were that probe). A later operation has a session of its own and
 * probes again, so an earlier verdict never authorizes a later, riskier one.
 */
export interface GitReadSession {
  spawnCount: number;
  promisorAtRisk?: Promise<boolean> | undefined;
}

export function createGitReadSession(): GitReadSession {
  return { spawnCount: 0 };
}

export interface NodeGitWorktreeReaderDeps {
  readonly workspace: WorkspaceInfo;
  // The read-only port every containment check of this lane resolves through (exec.ts
  // `workspaceFsOf`, for the spawn boundary and the raw reader's filesystem helpers alike): explicit
  // here, else the owned-root port bound to `workspace`, else node.
  readonly fs?: WorkspaceFs | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly now?: (() => number) | undefined;
  readonly spawn?: SpawnFn | undefined;
  readonly policy?: SandboxPolicy | undefined;
  readonly resolveExecutable?: ExecutableResolver | undefined;
  readonly home?: HomeProvider | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  // The termination-evidence port for every runCommand this lane performs (RunCommandDeps
  // deps-level seam, exec.ts): production composition boundaries wire it once so no call on the
  // lane is silently unobservable (PR #3354 review, comment 3887021650).
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
  // How a stat-dirty file Git's staging converts is judged by the raw reader (#4491). Absent: such a
  // file stays modified.
  readonly stagedObjectIds?: GitStagedObjectIdPort | undefined;
  // Receives one body-free evidence record per scan that offered files to the port.
  readonly onStagedConversion?: ((evidence: GitStagedConversionEvidence) => void) | undefined;
  // The operation scope every read of this lane counts its processes in and shares its promisor
  // verdict through. Absent: each read probes on its own, as before.
  readonly readSession?: GitReadSession | undefined;
}

interface ReadContext {
  readonly runDeps: RunCommandDeps;
  readonly signal: AbortSignal;
  readonly timeoutMs: number | undefined;
  readonly rejectRedactedMetadata?: boolean;
  readonly session?: GitReadSession | undefined;
}

// #4068 (W7): Git for Windows opens no path of MAX_PATH or more unless core.longpaths is set, and a
// status or diff read then exits 0 and simply leaves such a file out of the snapshot.
const WINDOWS_LONG_PATH_CONFIG: Readonly<Record<string, string>> =
  process.platform === "win32"
    ? { GIT_CONFIG_COUNT: "3", GIT_CONFIG_KEY_2: "core.longpaths", GIT_CONFIG_VALUE_2: "true" }
    : {};

function immutableReadPolicy(policy: SandboxPolicy): SandboxPolicy {
  return {
    ...policy,
    pinnedEnv: {
      ...policy.pinnedEnv,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.fsmonitor",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "core.hooksPath",
      GIT_CONFIG_VALUE_1: process.platform === "win32" ? "NUL" : "/dev/null",
      ...WINDOWS_LONG_PATH_CONFIG,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
    },
  };
}

function buildReadContext(deps: NodeGitWorktreeReaderDeps): ReadContext {
  return {
    runDeps: {
      workspace: deps.workspace,
      policy: immutableReadPolicy(deps.policy ?? DEFAULT_SANDBOX_POLICY),
      commandRules: GIT_WORKTREE_READ_COMMAND_RULES,
      spawn: deps.spawn ?? nodeSpawnFn,
      processEnv: deps.processEnv ?? process.env,
      now: deps.now ?? Date.now,
      ...(deps.resolveExecutable !== undefined
        ? { resolveExecutable: deps.resolveExecutable }
        : {}),
      ...(deps.home !== undefined ? { home: deps.home } : {}),
      ...(deps.onTerminated !== undefined ? { onTerminated: deps.onTerminated } : {}),
      // An explicit port must reach the spawn boundary too, not only the raw reader's own
      // filesystem helpers (review of PR #3452).
      ...(deps.fs !== undefined ? { fs: deps.fs } : {}),
    },
    signal: deps.signal ?? new AbortController().signal,
    timeoutMs: deps.timeoutMs,
    session: deps.readSession,
  };
}

// Thrown when a read-only inspection command exits non-zero (e.g. not a git repository). The caller
// translates this into a content-free server error rather than leaking git's stderr.
/** Why a read-only Git inspection failed, as a closed value the activity log can carry. */
export type GitReadFailureReason = "truncated" | "exit-nonzero" | "spawn-failed";

export class GitWorktreeReadError extends Error {
  public constructor(
    message: string,
    public readonly reason?: GitReadFailureReason,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "GitWorktreeReadError";
  }
}

export class GitStagedDraftScopeError extends GitWorktreeReadError {
  public constructor() {
    super("a staged draft requires the repository root");
    this.name = "GitStagedDraftScopeError";
  }
}

// ─── lazy-fetch / replace-objects guard: version-gated, fail-closed ────────────────────────────
//
// `immutableReadPolicy` above pins GIT_NO_LAZY_FETCH / GIT_NO_REPLACE_OBJECTS into every read this
// lane performs — the equivalent of the `--no-lazy-fetch --no-replace-objects` CLI flags, per git's
// own docs. But git's environment.c gained the GIT_NO_LAZY_FETCH check in the SAME release that
// added the CLI flag (2.45): on the git 2.43 that `ubuntu-latest` ships, the pinned env var is
// silently IGNORED, not merely a redundant duplicate of an absent flag. That only matters for a
// PROMISOR (partial) clone — an ordinary clone has no promisor remote to lazily fetch from, so the
// guard protects nothing there and must not refuse those reads (every read in this lane's own test
// suite runs against a plain `git init` repository on whatever git the host happens to have). So a
// read here is refused ONLY when BOTH hold: this repository has a promisor remote configured, AND
// the installed git is too old to enforce the pinned env vars — reviewer 3941836280.
export class GitLazyFetchGuardUnsupportedError extends GitWorktreeReadError {
  public constructor(gitVersion: string | undefined) {
    super(
      gitVersion === undefined
        ? "git lazy-fetch guard support could not be determined for a promisor repository; refusing read to fail closed"
        : `git ${gitVersion} does not enforce GIT_NO_LAZY_FETCH on this promisor repository; refusing read to fail closed`,
    );
    this.name = "GitLazyFetchGuardUnsupportedError";
  }
}

// The Git release that added BOTH the `--no-lazy-fetch`/`--no-replace-objects` CLI flags and the
// GIT_NO_(LAZY_FETCH|REPLACE_OBJECTS) environment-variable handling in environment.c.
const GIT_LAZY_FETCH_GUARD_MIN_VERSION = Object.freeze({ major: 2, minor: 45 });

interface ParsedGitVersion {
  readonly major: number;
  readonly minor: number;
}

// Exported so keiko-server's independent GitProcessRunner-based lane (gitChangeSnapshotService.ts)
// can apply the identical version gate against its own `git version` probe without sharing this
// module's spawn/child_process machinery.
export function parseGitVersionOutput(output: string): ParsedGitVersion | undefined {
  const match = /git version (\d+)\.(\d+)/u.exec(output);
  if (match?.[1] === undefined || match[2] === undefined) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

function versionAtLeast(version: ParsedGitVersion, min: ParsedGitVersion): boolean {
  return version.major !== min.major ? version.major > min.major : version.minor >= min.minor;
}

export function gitLazyFetchGuardSupportedForVersion(output: string): boolean {
  const version = parseGitVersionOutput(output);
  return version !== undefined && versionAtLeast(version, GIT_LAZY_FETCH_GUARD_MIN_VERSION);
}

interface GitLazyFetchGuardSupport {
  readonly supported: boolean;
  readonly gitVersion: string | undefined;
}

// A dedicated, narrow rule set for the guard's own two probes (git's version banner and a read-only
// effective-config lookup) — STRUCTURALLY SEPARATE from the main read allowlist above (mirrors
// git-mutation-node.ts's GLOBAL_SIGNING_POLICY_COMMAND_RULES) so neither probe widens what an
// ordinary snapshot read may invoke, and "config" here can never reach a value-setting form: every
// scope/write flag is denied, and the only argv this module ever builds for it is a fixed, literal
// `--get-regexp` lookup.
const GIT_LAZY_FETCH_GUARD_PROBE_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "git",
    allowedSubcommands: Object.freeze(["version", "config"]),
    valueFlags: Object.freeze([]),
    denyFlags: Object.freeze([
      "-c",
      "-C",
      "--config-env",
      "--file",
      "--blob",
      "--system",
      "--global",
      "--worktree",
      "--add",
      "--replace-all",
      "--unset",
      "--unset-all",
      "--rename-section",
      "--remove-section",
      "--edit",
    ]),
  },
]);

async function runGuardProbe(ctx: ReadContext, argv: readonly string[]): Promise<CommandResult> {
  const runDeps: RunCommandDeps = {
    ...ctx.runDeps,
    commandRules: GIT_LAZY_FETCH_GUARD_PROBE_COMMAND_RULES,
    onTerminated: ctx.runDeps.onTerminated,
  };
  countProcess(ctx);
  return runCommand(
    {
      command: "git",
      args: [...argv],
      cwd: undefined,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    },
    runDeps,
  );
}

// A promisor remote is what makes lazy fetch possible at all — a repository without one has
// nothing for GIT_NO_LAZY_FETCH to guard, in any git version. Git treats a remote as a promisor
// remote from EITHER an explicit `remote.<name>.promisor` (true by git's own boolean grammar — a
// bare key with no value at all is true, same as `= true`/`yes`/`on`/`1`) OR from
// `remote.<name>.partialclonefilter` being configured AT ALL, independent of any `promisor` key
// (https://github.com/git/git/blob/v2.43.0/promisor-remote.c). The probe reads git's EFFECTIVE
// configuration — no `--local` scope restriction — so system/global/worktree config and any
// `include.path`/`includeIf` directive are honoured exactly as a real `git` invocation would
// (reviewer 3941943601). Any ambiguity (probe failure, non-zero/truncated exit) is treated as
// "cannot rule out a promisor remote" rather than as "safe", so a broken probe falls through to the
// strict version gate instead of silently skipping it. This is re-evaluated on EVERY call, never
// cached: the repository's own config can change while Keiko runs, and an earlier safe verdict must
// never authorize a later, riskier one (reviewer 3941943603).
function countProcess(ctx: ReadContext): void {
  if (ctx.session !== undefined) ctx.session.spawnCount += 1;
}

async function repositoryHasPromisorRemote(ctx: ReadContext): Promise<boolean> {
  const session = ctx.session;
  if (session === undefined) return probePromisorRemote(ctx);
  const held = session.promisorAtRisk;
  if (held !== undefined) {
    const atRisk = await held;
    // A repository at risk stays at risk for the operation, and the version gate judges it at every
    // effect. A negative verdict is only as durable as Git's own enforcement of the guard: on a Git
    // that ignores GIT_NO_LAZY_FETCH the repository configuration is the sole guard, and it can
    // change between two effects of one operation, so the next effect probes it again.
    if (atRisk || (await cachedVersionGuardSupport(ctx)).supported) return atRisk;
  }
  // One verdict per logical operation while it stays trustworthy. A failed probe (a cancelled
  // caller) is evicted so the next read of the session probes again instead of replaying the
  // rejection.
  const fresh = probePromisorRemote(ctx);
  const stored = fresh.catch((error: unknown) => {
    if (session.promisorAtRisk === stored) session.promisorAtRisk = undefined;
    throw error;
  });
  session.promisorAtRisk = stored;
  return stored;
}

async function probePromisorRemote(ctx: ReadContext): Promise<boolean> {
  let result: CommandResult;
  try {
    result = await runGuardProbe(ctx, [
      "config",
      "--get-regexp",
      String.raw`^remote\..*\.(promisor|partialclonefilter)$`,
    ]);
  } catch (error) {
    // A cancelled/timed-out probe is not "ambiguous risk" — it is the caller's OWN signal firing,
    // and must reach the real command's cancellation handling unchanged, not be relabelled as a
    // guard failure. The same holds for the spawn boundary refusing the probe before it runs (a
    // denied command, a denied or escaping workspace root): that refusal is the finding, and
    // relabelling it as "cannot rule out a promisor remote" sent the caller through the version
    // probe — refused the same way — into a `GitLazyFetchGuardUnsupportedError` that named a
    // guard which was never the problem (2026-09-10, a managed task worktree below `.keiko`).
    if (isCallerBoundaryFailure(error)) throw error;
    return true;
  }
  if (result.exitCode === 1 && result.stdout.trim().length === 0) return false;
  if (result.exitCode !== 0 || result.truncated) return true;
  return gitConfigIndicatesPromisorRemote(result.stdout);
}

// Parses the raw `git config --get-regexp '^remote\..*\.(promisor|partialclonefilter)$'` stdout
// this probe (and keiko-server's independent GitProcessRunner-based gitChangeSnapshotService.ts
// lane) produces, into a single promisor-risk verdict. Exported so BOTH lanes share this ONE
// reading of git's config-value grammar instead of two independent parsers that can silently drift
// apart — exactly reviewer 3941943601's failure mode.
export function gitConfigIndicatesPromisorRemote(getRegexpStdout: string): boolean {
  // Deliberately NOT `.trim()`-ed as a whole blob first: `git config --get-regexp` prints an
  // explicit empty-string value (`git config remote.origin.promisor ""`) as the key followed by a
  // single trailing space and nothing else — trimming the blob (or the line) would erase exactly
  // the space that distinguishes that FALSE value from a bare key's TRUE. Splitting on "\n" and
  // dropping only the wholly-empty trailing entry (from the final newline) preserves it.
  return getRegexpStdout
    .split("\n")
    .filter((line) => line.length > 0)
    .some((line) => isPromisorRiskConfigLine(line));
}

function isPromisorRiskConfigLine(rawLine: string): boolean {
  const line = rawLine.replace(/^\s+/u, "");
  if (line.length === 0) return false;
  const spaceIndex = line.indexOf(" ");
  const key = (spaceIndex === -1 ? line : line.slice(0, spaceIndex)).toLowerCase();
  // A configured partial-clone filter makes the remote a promisor remote to git on its own, with
  // no `promisor` key required — the filter spec (its value) carries no boolean meaning.
  if (key.endsWith(".partialclonefilter")) return true;
  if (!key.endsWith(".promisor")) return false;
  // git's config boolean grammar (https://git-scm.com/docs/git-config#_values): a variable with no
  // value at all is true; explicit "yes"/"on"/"true"/"1" (case-insensitive) are true; anything else
  // (including "no"/"off"/"false"/"0"/empty) is false.
  if (spaceIndex === -1) return true;
  return /^(?:true|yes|on|1)$/iu.test(line.slice(spaceIndex + 1).replace(/\r$/u, ""));
}

// The version probe is MEMOIZED across every future call on this spawn function (below), so it
// must never inherit one particular caller's own cancellation signal or timeout — a caller who
// aborts their own read must not poison this shared, cached probe for every later, unrelated
// caller (reviewer 3941928444). It gets its own short, independent, bounded budget instead.
const GIT_LAZY_FETCH_GUARD_VERSION_PROBE_TIMEOUT_MS = 5_000;

async function runVersionProbe(ctx: ReadContext): Promise<CommandResult> {
  const runDeps: RunCommandDeps = {
    ...ctx.runDeps,
    commandRules: GIT_LAZY_FETCH_GUARD_PROBE_COMMAND_RULES,
    onTerminated: ctx.runDeps.onTerminated,
  };
  countProcess(ctx);
  return runCommand(
    {
      command: "git",
      args: ["version"],
      cwd: undefined,
      timeoutMs: GIT_LAZY_FETCH_GUARD_VERSION_PROBE_TIMEOUT_MS,
      signal: new AbortController().signal,
    },
    runDeps,
  );
}

// The refusals that belong to the caller, not to the guard: its own cancellation or timeout, and
// the spawn boundary denying the probe before it runs. Each is rethrown as itself.
function isCallerBoundaryFailure(error: unknown): boolean {
  return (
    error instanceof CommandCancelledError ||
    error instanceof CommandTimeoutError ||
    error instanceof CommandDeniedError ||
    error instanceof PathDeniedError
  );
}

async function probeGitVersionGuardSupport(ctx: ReadContext): Promise<GitLazyFetchGuardSupport> {
  let result: CommandResult;
  try {
    result = await runVersionProbe(ctx);
  } catch (error) {
    if (isCallerBoundaryFailure(error)) throw error;
    return { supported: false, gitVersion: undefined };
  }
  if (result.exitCode !== 0) return { supported: false, gitVersion: undefined };
  const version = parseGitVersionOutput(result.stdout);
  if (version === undefined) return { supported: false, gitVersion: undefined };
  return {
    supported: versionAtLeast(version, GIT_LAZY_FETCH_GUARD_MIN_VERSION),
    gitVersion: `${String(version.major)}.${String(version.minor)}`,
  };
}

// The installed git's version is a property of the PROCESS (keyed by the spawn function — one real
// binary in production, a fresh fake per test) and cannot change mid-process, so a DETERMINATE
// reading (git actually answered with a parseable version) is cached for the spawn function's
// lifetime. An INDETERMINATE probe (spawn failure — e.g. a workspace root that briefly is not a
// directory — non-zero exit, the probe's own bounded timeout, or an unparseable banner) is the
// opposite of a durable fact and is never cached: `gitVersion` stays `undefined` for exactly these
// cases, and the eviction below removes the entry the moment it settles, so the very next call
// gets a fresh probe instead of replaying one bad probe as a permanent "guard unsupported" verdict
// for every later, unrelated workspace on the same spawn function (reviewer 3941928444). Promisor-
// remote status is NOT cached the same way — see `repositoryHasPromisorRemote` above.
const gitVersionGuardSupportCache = new WeakMap<SpawnFn, Promise<GitLazyFetchGuardSupport>>();

function cachedVersionGuardSupport(ctx: ReadContext): Promise<GitLazyFetchGuardSupport> {
  const spawn = ctx.runDeps.spawn;
  const cached = gitVersionGuardSupportCache.get(spawn);
  if (cached !== undefined) return cached;
  const probe = probeGitVersionGuardSupport(ctx);
  gitVersionGuardSupportCache.set(spawn, probe);
  // A rethrown boundary refusal is as indeterminate as a failed probe: evict it too, or one refused
  // caller's rejection would replay for every later, unrelated workspace on the same spawn function.
  void probe.then(
    (support) => {
      if (support.gitVersion === undefined) gitVersionGuardSupportCache.delete(spawn);
    },
    () => {
      gitVersionGuardSupportCache.delete(spawn);
    },
  );
  return probe;
}

async function detectGitLazyFetchGuardSupport(ctx: ReadContext): Promise<GitLazyFetchGuardSupport> {
  const atRisk = await repositoryHasPromisorRemote(ctx);
  if (!atRisk) return { supported: true, gitVersion: undefined };
  return cachedVersionGuardSupport(ctx);
}

// Reused by git-mutation-node.ts (a structurally separate command-rule lane) so the SAME
// version-gated fail-closed check protects the write path too, without that lane needing a
// `version`/`config` allowlist entry of its own — this probes through the read-only lane's own
// dedicated rules regardless of which lane's deps are handed in.
export async function ensureGitLazyFetchGuardSupported(
  deps: NodeGitWorktreeReaderDeps,
): Promise<void> {
  // Already cancelled: let the real command's own runCommand call throw CommandCancelledError
  // exactly as it always did, rather than spending a probe spawn on a call that cannot proceed
  // either way.
  if (deps.signal?.aborted === true) return;
  const guard = await detectGitLazyFetchGuardSupport(buildReadContext(deps));
  if (!guard.supported) throw new GitLazyFetchGuardUnsupportedError(guard.gitVersion);
}

async function runRead(
  ctx: ReadContext,
  argv: readonly string[],
  stdin?: Uint8Array,
): Promise<string> {
  const result = await runReadResult(ctx, argv, [0], stdin);
  if (ctx.rejectRedactedMetadata === true && result.stdout.includes("[REDACTED]"))
    throw new GitWorktreeReadError("git metadata was redacted");
  return result.stdout;
}

async function runReadResult(
  ctx: ReadContext,
  argv: readonly string[],
  acceptedExitCodes: readonly number[] = [0],
  stdin?: Uint8Array,
): Promise<CommandResult> {
  if (!ctx.signal.aborted) {
    const guard = await detectGitLazyFetchGuardSupport(ctx);
    if (!guard.supported) throw new GitLazyFetchGuardUnsupportedError(guard.gitVersion);
  }
  const runDeps: RunCommandDeps = { ...ctx.runDeps, onTerminated: ctx.runDeps.onTerminated };
  let result: CommandResult;
  countProcess(ctx);
  try {
    // No `--no-lazy-fetch` / `--no-replace-objects` CLI flags here: git's own docs state each is
    // "equivalent to setting the GIT_NO_(LAZY_FETCH|REPLACE_OBJECTS) environment variable", and
    // `immutableReadPolicy` above already pins both env vars into every read this lane performs.
    // The CLI form of `--no-lazy-fetch` is a newer global option (absent on the git 2.43 that
    // `ubuntu-latest` ships): passing it made every read here exit 129 ("unknown option") on CI
    // while the same read stayed green on a workstation with a newer git — the guard itself is
    // unweakened, only its incompatible, redundant CLI duplicate is gone. The check above refuses
    // to reach this spawn at all for an at-risk (promisor) repository whose installed git is too
    // old for the pinned env vars to do anything.
    result = await runCommand(
      {
        command: "git",
        args: [...argv],
        cwd: undefined,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
        stdin,
      },
      runDeps,
    );
  } catch (error) {
    // The cause tells a cancelled caller from a refused or failed start; the log carries its class.
    throw new GitWorktreeReadError(`git ${argv[0] ?? "?"} failed to run`, "spawn-failed", {
      cause: error,
    });
  }
  if (result.truncated)
    throw new GitWorktreeReadError("git inspection output was truncated", "truncated");
  if (result.exitCode === null || !acceptedExitCodes.includes(result.exitCode)) {
    throw new GitWorktreeReadError(
      `git ${argv[0] ?? "?"} exited ${String(result.exitCode)}`,
      "exit-nonzero",
    );
  }
  return result;
}

// ─── porcelain=v2 parsing ───────────────────────────────────────────────────────────────────

interface PorcelainCounts {
  headDetached: boolean;
  currentBranchName: string | undefined;
  staged: number;
  unstaged: number;
  unmerged: number;
  untracked: number;
  hasUpstream: boolean;
  ahead: number;
  behind: number;
}

function parseAheadBehind(value: string, counts: PorcelainCounts): void {
  // Format: "+<ahead> -<behind>"
  for (const token of value.trim().split(/\s+/)) {
    const n = Number.parseInt(token.slice(1), 10);
    if (token.startsWith("+") && Number.isFinite(n)) counts.ahead = Math.max(0, n);
    if (token.startsWith("-") && Number.isFinite(n)) counts.behind = Math.max(0, n);
  }
}

function applyHeaderLine(line: string, counts: PorcelainCounts): void {
  if (line.startsWith("# branch.head ")) {
    const head = line.slice("# branch.head ".length).trim();
    if (head === "(detached)") counts.headDetached = true;
    else counts.currentBranchName = head;
  } else if (line.startsWith("# branch.upstream ")) {
    counts.hasUpstream = true;
  } else if (line.startsWith("# branch.ab ")) {
    parseAheadBehind(line.slice("# branch.ab ".length), counts);
  }
}

// A "1"/"2" entry carries a two-char XY status field after the type token: X = index (staged), Y =
// worktree (unstaged). A "." in a slot means "unmodified there".
function applyChangedEntry(line: string, counts: PorcelainCounts): void {
  const xy = line.slice(2, 4);
  const staged = xy[0] ?? ".";
  const worktree = xy[1] ?? ".";
  if (staged !== ".") counts.staged += 1;
  if (worktree !== ".") counts.unstaged += 1;
}

function parsePorcelain(stdout: string): PorcelainCounts {
  const counts: PorcelainCounts = {
    headDetached: false,
    currentBranchName: undefined,
    staged: 0,
    unstaged: 0,
    unmerged: 0,
    untracked: 0,
    hasUpstream: false,
    ahead: 0,
    behind: 0,
  };
  for (const line of stdout.split("\n")) {
    if (line.length === 0) continue;
    if (line.startsWith("# ")) applyHeaderLine(line, counts);
    else if (line.startsWith("1 ") || line.startsWith("2 ")) applyChangedEntry(line, counts);
    else if (line.startsWith("u ")) {
      counts.unstaged += 1; // unmerged path: needs resolution
      counts.unmerged += 1;
    } else if (line.startsWith("? ")) counts.untracked += 1;
  }
  return counts;
}

function parseLines(stdout: string): readonly string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function machineReadContext(deps: NodeGitWorktreeReaderDeps): ReadContext {
  return {
    ...buildReadContext({
      ...deps,
      // Ordinary task/CI context can equal a Git identity. Credential values and patterns remain
      // scrubbed; reject their marker before parsing or hashing. Child authority is unchanged.
      // `machine-metadata` is the credential floor without the source-language projection. Most
      // reads here are parsed and never shown; `readStagedPaths` (the commit draft's staged files,
      // seen by the model) and the snapshot's branch and remote names (the action sheet) are shown,
      // and keep the credential floor a person-visible read gets. Nothing on this lane is evidence
      // or Activity Log content.
      policy: { ...(deps.policy ?? DEFAULT_SANDBOX_POLICY), outputScrub: "machine-metadata" },
    }),
    rejectRedactedMetadata: true,
  };
}

// ─── Public reader ───────────────────────────────────────────────────────────────────────────

/**
 * The message of the error a snapshot throws for an index with unresolved conflicts: such an index
 * holds several versions of a path and so has no single tree a commit or a review could bind.
 */
export const GIT_INDEX_UNMERGED = "git-index-unmerged";

/**
 * Reads the live worktree into a content-free `GitWorktreeSnapshot` via read-only git inspection.
 * An index with unresolved conflicts throws `GIT_INDEX_UNMERGED` before any further read.
 * `operationInProgress` is not probed by this reader (it affects only advisory preflight findings for
 * the local branch/stage/commit flow); abort/recovery flows that require it are out of #475 scope.
 */
export async function readGitWorktreeSnapshot(
  deps: NodeGitWorktreeReaderDeps,
): Promise<GitWorktreeSnapshot> {
  const ctx = machineReadContext(deps);
  const metadataCtx = metadataReadContext(deps);
  // Sequential on purpose: Windows admits at most MAX_CONCURRENT_WINDOWS_COMMANDS (3) children per
  // process before spawn, so four parallel reads refused every snapshot there (#4068 W8).
  const statusOut = await runRead(ctx, ["status", "--porcelain=v2", "--branch"]);
  const c = parsePorcelain(statusOut);
  if (c.unmerged > 0) throw new Error(GIT_INDEX_UNMERGED);
  const branchOut = await runRead(ctx, ["branch", "--list", "--format=%(refname:short)"]);
  const remoteOut = await runRead(ctx, ["remote"]);
  const indexOut = await runRead(metadataCtx, ["ls-files", "--stage", "-z"]);
  return {
    ...(statusOut.includes("# branch.oid (initial)")
      ? {}
      : { headSha: await readGitRevision(deps, "HEAD") }),
    stagedTreeDigest: gitIndexTreeDigest(indexOut),
    headDetached: c.headDetached,
    ...(c.currentBranchName !== undefined ? { currentBranchName: c.currentBranchName } : {}),
    stagedFileCount: c.staged,
    unstagedFileCount: c.unstaged,
    untrackedFileCount: c.untracked,
    hasUpstream: c.hasUpstream,
    aheadCount: c.ahead,
    behindCount: c.behind,
    existingLocalBranchNames: parseLines(branchOut),
    remoteAliases: parseLines(remoteOut),
  };
}

/**
 * The ceiling of Keiko's own listings of the index, a tree, refs and staged paths. It protects
 * memory only (owner decision 2026-11-24), so a repository of hundreds of thousands of files still
 * reads; a command tool's smaller output allowance is no bound for these reads.
 */
export const GIT_METADATA_READ_MAX_BYTES = 67_108_864;

/** Bounded configured aliases only; this never contacts a remote. */
function metadataReadContext(deps: NodeGitWorktreeReaderDeps): ReadContext {
  const policy = deps.policy ?? DEFAULT_SANDBOX_POLICY;
  return machineReadContext({
    ...deps,
    policy: {
      ...policy,
      maxOutputBytes: Math.min(
        deps.policy?.maxOutputBytes ?? GIT_METADATA_READ_MAX_BYTES,
        GIT_METADATA_READ_MAX_BYTES,
      ),
    },
  });
}

export async function readGitIndexTreeDigest(deps: NodeGitWorktreeReaderDeps): Promise<string> {
  return gitIndexTreeDigest(
    await runRead(metadataReadContext(deps), ["ls-files", "--stage", "-z", "--"]),
  );
}

export async function readGitIndexStat(deps: NodeGitWorktreeReaderDeps): Promise<string> {
  return runRead(metadataReadContext(deps), ["ls-files", "--debug", "-z", "--"]);
}

export async function readGitIndexEntries(
  deps: NodeGitWorktreeReaderDeps,
): Promise<readonly IndexEntry[]> {
  return parseGitIndexEntries(
    await runRead(metadataReadContext(deps), ["ls-files", "--stage", "-z", "--"]),
    false,
  );
}
const INDEX_EOL_ENTRY = /^i\/(\S*)\s+w\/\S*\s+attr\/[^\t]*\t([^\0]+)$/u;
/**
 * The line-break class Git reports for each named path's index entry (`git ls-files --eol`):
 * `lf`, `crlf`, `mixed`, `none` or `-text`. A path without an index entry is absent from the map; a
 * path listed more than once (an unresolved merge) maps to `conflict`. Unparseable output throws.
 */
// The pathspecs of one `ls-files --eol` run stay far below Windows' CreateProcess limit (about 32 K
// UTF-16 units for the whole command line).
const INDEX_EOL_ARGV_BUDGET = 8000;
function pathspecChunks(paths: readonly string[]): readonly (readonly string[])[] {
  const chunks: string[][] = [];
  let used = INDEX_EOL_ARGV_BUDGET;
  for (const path of paths) {
    const spec = `:(literal)${path}`;
    used += spec.length + 1;
    if (used > INDEX_EOL_ARGV_BUDGET) {
      chunks.push([]);
      used = spec.length + 1;
    }
    chunks.at(-1)?.push(spec);
  }
  return chunks;
}
export async function readGitIndexLineBreaks(
  deps: NodeGitWorktreeReaderDeps,
  paths: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const classes = new Map<string, string>();
  // Sequential chunks keep the spawn count and memory bounded.
  await eachInSequence(pathspecChunks(paths), async (chunk) => {
    const output = await runRead(metadataReadContext(deps), [
      "ls-files",
      "--eol",
      "-z",
      "--",
      ...chunk,
    ]);
    if (output === "") return;
    if (!output.endsWith("\0")) throw new GitWorktreeReadError("git eol listing is incomplete");
    for (const line of output.slice(0, -1).split("\0")) {
      const match = INDEX_EOL_ENTRY.exec(line);
      if (match?.[1] === undefined || match[2] === undefined)
        throw new GitWorktreeReadError("git eol listing is malformed");
      classes.set(match[2], classes.has(match[2]) ? "conflict" : match[1]);
    }
  });
  return classes;
}
export async function readGitTreeEntries(
  deps: NodeGitWorktreeReaderDeps,
  sha: string,
): Promise<readonly IndexEntry[]> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha)) throw new TypeError("git-tree-sha-invalid");
  return parseGitIndexEntries(
    await runRead(metadataReadContext(deps), ["ls-tree", "-r", "-z", "--full-tree", sha]),
    true,
  );
}
export async function readGitUntrackedPaths(
  deps: NodeGitWorktreeReaderDeps,
): Promise<readonly string[]> {
  const output = await runRead(metadataReadContext(deps), [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
  ]);
  return parseNulPathList(output);
}

function parseNulPathList(output: string): readonly string[] {
  if (output === "") return [];
  if (!output.endsWith("\0") || output.includes("\uFFFD"))
    throw new TypeError("git-path-list-incomplete");
  return output.slice(0, -1).split("\0");
}
export async function readGitBlobText(
  deps: NodeGitWorktreeReaderDeps,
  sha: string,
): Promise<string> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha)) throw new TypeError("git-blob-sha-invalid");
  return runRead(
    buildReadContext({ ...deps, policy: { ...DEFAULT_SANDBOX_POLICY, maxOutputBytes: 65_536 } }),
    ["cat-file", "blob", sha],
  );
}

/**
 * One blob's text when it is at most `maxBytes` long, `undefined` when it is longer. The size is
 * asked first (`cat-file -s`), so a large blob is never loaded and never fails the read: the caller
 * decides what a side too large to count means.
 */
export async function readGitBlobTextWithin(
  deps: NodeGitWorktreeReaderDeps,
  sha: string,
  maxBytes: number,
): Promise<string | undefined> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha)) throw new TypeError("git-blob-sha-invalid");
  const size = Number((await runRead(machineReadContext(deps), ["cat-file", "-s", sha])).trim());
  if (!Number.isSafeInteger(size) || size < 0)
    throw new GitWorktreeReadError("git blob size is unreadable");
  if (size > maxBytes) return undefined;
  return readBlobOfKnownSize(deps, sha, size);
}

// One blob whose size is already known: one process, with the output bound set from that size.
function readBlobOfKnownSize(
  deps: NodeGitWorktreeReaderDeps,
  sha: string,
  size: number,
): Promise<string> {
  return runRead(
    buildReadContext({
      ...deps,
      policy: { ...DEFAULT_SANDBOX_POLICY, maxOutputBytes: Math.max(size, 1) + 1024 },
    }),
    ["cat-file", "blob", sha],
  );
}

// The most blob bytes one `cat-file --batch` run carries; more travel in further runs.
const BLOB_BATCH_MAX_BYTES = 16 * 1024 * 1024;
const BLOB_BATCH_MAX_OBJECTS = 400;
const BLOB_BATCH_HEADER = /^([a-f0-9]{40}|[a-f0-9]{64}) blob (\d+)$/u;

interface BlobSize {
  readonly sha: string;
  readonly size: number;
}

function utf8BytesOfCodePoint(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  return codePoint < 0x10000 ? 3 : 4;
}

// The text that starts at `from` and is exactly `size` UTF-8 bytes long, and where it ends; `undefined`
// when the decoded answer does not add up to the announced size.
function blobTextAt(
  stdout: string,
  from: number,
  size: number,
): { readonly text: string; readonly end: number } | undefined {
  let end = from;
  let bytes = 0;
  while (bytes < size && end < stdout.length) {
    const codePoint = stdout.codePointAt(end) ?? 0;
    bytes += utf8BytesOfCodePoint(codePoint);
    end += codePoint > 0xffff ? 2 : 1;
  }
  return bytes === size && stdout[end] === "\n"
    ? { text: stdout.slice(from, end), end }
    : undefined;
}

// The blob texts of one `cat-file --batch` answer, or `undefined` when the answer does not read back
// exactly as the sizes announced (a byte sequence that is not UTF-8, or a scrubbed secret, changes the
// decoded length): the caller then reads the blobs one by one.
function parseBlobBatch(
  stdout: string,
  batch: readonly BlobSize[],
): ReadonlyMap<string, string> | undefined {
  const texts = new Map<string, string>();
  let at = 0;
  for (const { sha, size } of batch) {
    const lineEnd = stdout.indexOf("\n", at);
    const header = lineEnd < 0 ? null : BLOB_BATCH_HEADER.exec(stdout.slice(at, lineEnd));
    if (header?.[1] !== sha || Number(header[2]) !== size) return undefined;
    const body = blobTextAt(stdout, lineEnd + 1, size);
    if (body === undefined) return undefined;
    texts.set(sha, body.text);
    at = body.end + 1;
  }
  return at === stdout.length ? texts : undefined;
}

async function readBlobBatch(
  deps: NodeGitWorktreeReaderDeps,
  batch: readonly BlobSize[],
): Promise<ReadonlyMap<string, string> | undefined> {
  const total = batch.reduce((sum, blob) => sum + blob.size + 160, 1024);
  const result = await runReadResult(
    buildReadContext({ ...deps, policy: { ...DEFAULT_SANDBOX_POLICY, maxOutputBytes: total } }),
    ["cat-file", "--batch"],
    [0],
    new TextEncoder().encode(`${batch.map((blob) => blob.sha).join("\n")}\n`),
  );
  return parseBlobBatch(result.stdout, batch);
}

// The most object ids one `cat-file --batch-check` carries on stdin: 400 ids of at most 64 hex digits
// are about 26 KiB, below the 64 KiB a byte input may be, so the bound holds for every caller.
const BLOB_SIZE_CHECK_MAX_OBJECTS = 400;

// The size of every blob, from `cat-file --batch-check` runs of at most BLOB_SIZE_CHECK_MAX_OBJECTS
// ids; a missing or non-blob object is unreadable.
async function readBlobSizes(
  deps: NodeGitWorktreeReaderDeps,
  shas: readonly string[],
): Promise<readonly BlobSize[]> {
  const sizes = new Map<string, number>();
  const starts = Array.from(
    { length: Math.ceil(shas.length / BLOB_SIZE_CHECK_MAX_OBJECTS) },
    (_, at) => at * BLOB_SIZE_CHECK_MAX_OBJECTS,
  );
  // The checks run one after the other.
  await eachInSequence(starts, async (from) => {
    const checked = await runRead(
      machineReadContext(deps),
      ["cat-file", "--batch-check"],
      new TextEncoder().encode(
        `${shas.slice(from, from + BLOB_SIZE_CHECK_MAX_OBJECTS).join("\n")}\n`,
      ),
    );
    for (const line of parseLines(checked)) {
      const [sha, type, size] = line.split(" ");
      if (sha !== undefined && type === "blob" && /^\d+$/u.test(size ?? ""))
        sizes.set(sha, Number(size));
    }
  });
  return shas.map((sha) => {
    const size = sizes.get(sha);
    if (size === undefined)
      throw new GitWorktreeReadError("git blob size is unreadable", "exit-nonzero");
    return { sha, size };
  });
}

// The blobs in runs bounded in bytes and in objects.
function blobRuns(blobs: readonly BlobSize[]): readonly (readonly BlobSize[])[] {
  const runs: BlobSize[][] = [];
  let bytes = 0;
  for (const blob of blobs) {
    const last = runs.at(-1);
    if (
      last === undefined ||
      last.length >= BLOB_BATCH_MAX_OBJECTS ||
      bytes + blob.size > BLOB_BATCH_MAX_BYTES
    ) {
      runs.push([blob]);
      bytes = blob.size;
    } else {
      last.push(blob);
      bytes += blob.size;
    }
  }
  return runs;
}

// How many failed batch runs one call may spend isolating the blobs a decoder cannot carry through.
interface BatchFailureBudget {
  remaining: number;
}

// One run's texts. A run whose answer does not read back is halved until the blob that cannot be
// carried through the decoder (a binary file) stands alone, so a few binary files among hundreds cost
// a few more processes and not one per blob. The halving is paid from a budget of half the call's
// blobs: when binary files are the rule, not the exception, the rest is read blob by blob at ONE
// process each (the sizes are known), so a selection of nothing but binaries never costs more than
// the two processes per blob the one-by-one read always took.
async function readRunTexts(
  deps: NodeGitWorktreeReaderDeps,
  run: readonly BlobSize[],
  budget: BatchFailureBudget,
): Promise<ReadonlyMap<string, string | undefined>> {
  if (run.length === 1 || budget.remaining <= 0) {
    const texts = new Map<string, string | undefined>();
    for (const blob of run)
      texts.set(blob.sha, await readBlobOfKnownSize(deps, blob.sha, blob.size)); // NOSONAR typescript:S9382 -- one blob at a time
    return texts;
  }
  const answered = await readBlobBatch(deps, run);
  if (answered !== undefined) return answered;
  budget.remaining -= 1;
  const middle = Math.ceil(run.length / 2);
  return new Map([
    ...(await readRunTexts(deps, run.slice(0, middle), budget)),
    ...(await readRunTexts(deps, run.slice(middle), budget)), // NOSONAR typescript:S9382 -- the halves are read one after the other
  ]);
}

/**
 * The texts of many blobs for the price of a few processes: one `cat-file --batch-check` for every
 * size, then `cat-file --batch` runs bounded in bytes and objects, where `readGitBlobTextWithin` costs
 * two processes per blob. A blob above `maxBytes` answers `undefined`, as there; an answer that does
 * not read back exactly as announced is read blob by blob instead, so the texts are never guessed.
 */
export async function readGitBlobTextsWithin(
  deps: NodeGitWorktreeReaderDeps,
  shas: readonly string[],
  maxBytes: number,
): Promise<ReadonlyMap<string, string | undefined>> {
  const unique = [...new Set(shas)];
  for (const sha of unique)
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(sha)) throw new TypeError("git-blob-sha-invalid");
  const texts = new Map<string, string | undefined>();
  if (unique.length === 0) return texts;
  const sizes = await readBlobSizes(deps, unique);
  for (const blob of sizes) if (blob.size > maxBytes) texts.set(blob.sha, undefined);
  const readable = sizes.filter((blob) => blob.size <= maxBytes);
  const budget = { remaining: Math.ceil(readable.length / 2) };
  for (const run of blobRuns(readable))
    for (const [sha, text] of await readRunTexts(deps, run, budget)) texts.set(sha, text); // NOSONAR typescript:S9382 -- runs are bounded, one after the other
  return texts;
}

export async function readGitRemoteAliases(
  deps: NodeGitWorktreeReaderDeps,
): Promise<readonly string[]> {
  return parseLines(await runRead(machineReadContext(deps), ["remote"]));
}

/** Resolves a caller-validated ref to an exact immutable commit; never permits revision options. */
export async function readGitRevision(
  deps: NodeGitWorktreeReaderDeps,
  ref: string,
): Promise<string> {
  if (!isSafeGitRefName(ref)) throw new GitWorktreeReadError("git revision is unsafe");
  const value = (
    await runRead(machineReadContext(deps), [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${ref}^{commit}`,
    ])
  ).trim();
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) {
    throw new GitWorktreeReadError("git revision did not resolve uniquely");
  }
  return value;
}

/**
 * The object id the local branch `refs/heads/<branch>` names, or `undefined` when no such branch
 * exists: one `rev-parse --verify --quiet` (exit 1 with no output is the absent branch), where a
 * full worktree snapshot answered the same question with about six processes including `status`.
 * The ref is spelled out in full, so a tag or remote branch of the same name can never answer.
 */
export async function readGitLocalBranchTip(
  deps: NodeGitWorktreeReaderDeps,
  branch: string,
): Promise<string | undefined> {
  if (!isSafeGitRefName(branch)) throw new GitWorktreeReadError("git branch name is unsafe");
  const result = await runReadResult(
    machineReadContext(deps),
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}`],
    [0, 1],
  );
  const value = result.stdout.trim();
  if (result.exitCode === 1 && value === "") return undefined;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value))
    throw new GitWorktreeReadError("git branch did not resolve uniquely");
  return value;
}

/**
 * What one `for-each-ref` of `refs/heads/<branch>` says about it: whether it exists (a dangling
 * symref and an absent branch both read as absent), whether HEAD resolves to it, whether it is a
 * symbolic ref, and its tip. One process answers what a tip read, a checkout read and a symbolic-ref
 * read would each answer.
 */
export interface GitBranchRefFacts {
  readonly present: boolean;
  readonly head: boolean;
  readonly symbolic: boolean;
  readonly tip: string | undefined;
}

export async function readGitBranchRefFacts(
  deps: NodeGitWorktreeReaderDeps,
  branch: string,
): Promise<GitBranchRefFacts> {
  if (!isSafeGitRefName(branch)) throw new GitWorktreeReadError("git branch name is unsafe");
  const ref = `refs/heads/${branch}`;
  const output = await runRead(machineReadContext(deps), [
    "for-each-ref",
    "--format=%(refname)%09%(HEAD)%09%(symref)%09%(objectname)",
    ref,
  ]);
  for (const line of output.split("\n")) {
    const [name, head, symref, tip] = line.split("\t");
    if (name !== ref) continue;
    if (tip === undefined || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(tip))
      throw new GitWorktreeReadError("git branch did not resolve uniquely");
    return { present: true, head: head === "*", symbolic: symref !== "", tip };
  }
  return { present: false, head: false, symbolic: false, tip: undefined };
}

/**
 * Resolves HEAD like `readGitRevision`, but answers `undefined` for an unborn HEAD (a fresh
 * repository: `rev-parse --verify --quiet` exits 1 with no output) so a caller can name that state
 * instead of reporting a generic exit code. Any other failure still throws.
 */
export async function readGitHeadIfBorn(
  deps: NodeGitWorktreeReaderDeps,
): Promise<string | undefined> {
  const result = await runReadResult(
    machineReadContext(deps),
    ["rev-parse", "--verify", "--quiet", "--end-of-options", "HEAD^{commit}"],
    [0, 1],
  );
  const value = result.stdout.trim();
  if (result.exitCode === 1 && value === "") return undefined;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value))
    throw new GitWorktreeReadError("git revision did not resolve uniquely");
  return value;
}

/**
 * The branch the checkout is on right now, or `undefined` for a detached HEAD. One process; a
 * name that is not a safe ref name fails the read.
 */
export async function readGitCheckoutBranch(
  deps: NodeGitWorktreeReaderDeps,
): Promise<string | undefined> {
  const branch = (await runRead(machineReadContext(deps), ["branch", "--show-current"])).trim();
  if (branch === "") return undefined;
  if (!isSafeGitRefName(branch)) throw new GitWorktreeReadError("git head names no branch");
  return branch;
}

/**
 * The state of HEAD: its commit when born, or the branch it names when that branch has no commit
 * yet (a fresh repository, #4491). A detached or otherwise unreadable HEAD still fails closed.
 */
export async function readGitHeadState(deps: NodeGitWorktreeReaderDeps): Promise<GitHeadState> {
  const sha = await readGitHeadIfBorn(deps);
  if (sha !== undefined) return { kind: "born", sha };
  const ctx = machineReadContext(deps);
  const branch = (await runRead(ctx, ["branch", "--show-current"])).trim();
  if (branch === "" || !isSafeGitRefName(branch))
    throw new GitWorktreeReadError("git head names no branch");
  // A HEAD that did not resolve is unborn only when its branch ref is absent. A ref that exists
  // but could not be read as a commit is damage, never a fresh repository.
  const ref = await runReadResult(
    ctx,
    ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
    [0, 1],
  );
  if (ref.exitCode === 0) throw new GitWorktreeReadError("git-head-ref-unreadable");
  const format = (await runRead(ctx, ["rev-parse", "--show-object-format"])).trim();
  if (format !== "sha1" && format !== "sha256")
    throw new GitWorktreeReadError("git object format is unsupported");
  return { kind: "unborn", branch, objectIdLength: format === "sha256" ? 64 : 40 };
}

/**
 * The state of a base ref relative to the HEAD it is compared with. An unborn branch is its own
 * base (a fresh repository has nothing older); a base that names no commit is itself unborn, and
 * stays so once the task branch cut from it has its own commit, but only on the caller's record
 * that it was never born (`neverBorn`, #4491). Any other base must resolve to a commit.
 */
export async function readGitBaseState(
  deps: NodeGitWorktreeReaderDeps,
  baseRef: string,
  head: GitHeadState,
  neverBorn = false,
): Promise<GitHeadState> {
  if (head.kind === "unborn" && baseRef === head.branch) return head;
  // Under an unborn HEAD an absent base is the fresh repository's own. Under a born HEAD it is never
  // born only when the caller holds a record that says so (`neverBorn`); otherwise a base that
  // resolves to nothing is a deleted branch or a typo and the read fails closed.
  if ((head.kind === "unborn" || neverBorn) && (await baseRefIsAbsent(deps, baseRef))) {
    const objectIdLength =
      head.kind === "unborn" ? head.objectIdLength : await readGitObjectIdLength(deps);
    return { kind: "unborn", branch: baseRef, objectIdLength };
  }
  return { kind: "born", sha: await readGitRevision(deps, baseRef) };
}

/**
 * The repository's object-id length (40 for SHA-1, 64 for SHA-256), asked of Git itself. It does not
 * depend on HEAD, so an unreadable HEAD or an empty index never changes the answer.
 */
export async function readGitObjectIdLength(deps: NodeGitWorktreeReaderDeps): Promise<40 | 64> {
  const format = (
    await runRead(machineReadContext(deps), ["rev-parse", "--show-object-format"])
  ).trim();
  if (format !== "sha1" && format !== "sha256")
    throw new GitWorktreeReadError("git object format is unsupported");
  return format === "sha256" ? 64 : 40;
}

// A base that names no commit is itself unborn: a task branch cut from an unborn protected branch
// has nothing older to be based on (#4491). Only a local branch ref that is
// absent and resolves to nothing counts; a ref that exists but does not read is damage and fails.
async function baseRefIsAbsent(deps: NodeGitWorktreeReaderDeps, baseRef: string): Promise<boolean> {
  if (!isSafeGitRefName(baseRef)) return false;
  const ctx = machineReadContext(deps);
  const resolved = await runReadResult(
    ctx,
    ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`],
    [0, 1],
  );
  if (resolved.exitCode === 0) return false;
  const local = await runReadResult(
    ctx,
    ["show-ref", "--verify", "--quiet", `refs/heads/${baseRef}`],
    [0, 1],
  );
  return local.exitCode === 1;
}

export type GitReadConfigKey = "core.filemode";
/**
 * The repository's effective value of one closed boolean config key, canonicalized by Git to
 * `true` or `false` (a value Git cannot read as a boolean fails), `undefined` when unset. It runs
 * through the same isolated lane as every other read (global and system scopes pinned off), so it
 * reports what the Git this reader consults would see. Read-only; the key set is closed.
 */
export async function readGitConfigValue(
  deps: NodeGitWorktreeReaderDeps,
  key: GitReadConfigKey,
): Promise<string | undefined> {
  const ctx = metadataReadContext(deps);
  const result = await runGuardProbe(ctx, ["config", "--type=bool", "--get", key]).catch(
    (error: unknown) => {
      if (isCallerBoundaryFailure(error)) throw error;
      throw new GitWorktreeReadError("git config failed to run");
    },
  );
  if (result.truncated || (result.exitCode !== 0 && result.exitCode !== 1))
    throw new GitWorktreeReadError(`git config exited ${String(result.exitCode)}`);
  return result.exitCode === 1 ? undefined : result.stdout.trim();
}

/** Resolves the exact named ref used by a compare-and-swap ref transaction. */
export async function readGitFullRef(
  deps: NodeGitWorktreeReaderDeps,
  ref: string,
): Promise<string> {
  if (!isSafeGitRefName(ref)) throw new GitWorktreeReadError("git revision is unsafe");
  const value = (
    await runRead(machineReadContext(deps), [
      "rev-parse",
      "--symbolic-full-name",
      "--verify",
      "--end-of-options",
      ref,
    ])
  ).trim();
  if (!/^refs\/(?:heads|remotes)\//u.test(value) || !isSafeGitRefName(value))
    throw new GitWorktreeReadError("git named revision is unavailable");
  return value;
}

/** Reads the same full-tree digest from an immutable tree or commit object. */
export async function readGitTreeDigest(
  deps: NodeGitWorktreeReaderDeps,
  objectId: string,
): Promise<string> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(objectId))
    throw new GitWorktreeReadError("git tree identity is invalid");
  return gitIndexTreeDigest(
    await runRead(machineReadContext(deps), ["ls-tree", "-r", "-z", "--full-tree", objectId]),
    true,
  );
}

export interface GitCommitIdentity {
  readonly headSha: string;
  readonly parentShas: readonly string[];
  readonly treeDigest: string;
  readonly messageDigest: string;
}

/** Body-free identity for reconciling an uncertain commit. Raw commit data stays inside this lane. */
export async function readGitCommitIdentity(
  deps: NodeGitWorktreeReaderDeps,
  ref: string,
): Promise<GitCommitIdentity> {
  const headSha = await readGitRevision(deps, ref);
  const output = await runRead(machineReadContext(deps), ["cat-file", "commit", headSha]);
  const boundary = output.indexOf("\n\n");
  if (boundary < 0) throw new GitWorktreeReadError("git commit object is incomplete");
  const parentShas = output
    .slice(0, boundary)
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice(7));
  if (parentShas.some((sha) => !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(sha)))
    throw new GitWorktreeReadError("git commit parent is invalid");
  return {
    headSha,
    parentShas,
    treeDigest: await readGitTreeDigest(deps, headSha),
    messageDigest: createHash("sha256")
      .update(output.slice(boundary + 2))
      .digest("hex"),
  };
}

// A pure rename is one rename record with no content, not a full delete and a full add. The limit
// travels as the diff's own `-l` operand because the read allowlist denies `-c`; it only bounds how
// many inexact renames Git pairs, never what is staged.
const STAGED_DIFF_RENAME_DETECTION = "-M";
const STAGED_DIFF_RENAME_LIMIT = "-l2000";

function stagedPatchContext(deps: NodeGitWorktreeReaderDeps): ReadContext {
  // Stage-all selections routinely include lockfiles larger than the generic 256 KiB command
  // output allowance. Keep the read bounded to the existing Git metadata ceiling; explicit
  // narrower policies still win, and runRead rejects truncation instead of returning a prefix.
  const policy = {
    ...(deps.policy ?? DEFAULT_SANDBOX_POLICY),
    maxOutputBytes: Math.min(deps.policy?.maxOutputBytes ?? 4_194_304, 4_194_304),
  };
  return buildReadContext({ ...deps, policy });
}

function stagedPatchArgs(format: readonly string[]): readonly string[] {
  return [
    "diff",
    "--cached",
    ...format,
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--submodule=short",
    "--ignore-submodules=none",
    "--unified=3",
    STAGED_DIFF_RENAME_DETECTION,
    STAGED_DIFF_RENAME_LIMIT,
    "--",
  ];
}

/** Bounded staged patch for the existing interactive review parser; never persisted. */
export function readGitStagedDiff(deps: NodeGitWorktreeReaderDeps): Promise<string> {
  return runRead(stagedPatchContext(deps), stagedPatchArgs(["--patch"]));
}

interface GitStagedDraft {
  readonly paths: readonly string[];
  readonly patch: string;
}

const STAGED_RAW_RECORD = /^:[0-7]{6} [0-7]{6} [a-f0-9]+ [a-f0-9]+ ([ACDMRT])\d*$/u;
const STAGED_RAW_TWO_PATHS: ReadonlySet<string> = new Set(["R", "C"]);

function admittedDraftPath(source: string | undefined, path: string | undefined): string {
  if (!source || !path) throw new GitWorktreeReadError("staged draft path missing");
  if (isDenied(source) || isDenied(path))
    throw new PathDeniedError("staged draft includes a denied path", "");
  return path;
}

function stagedDraftPaths(raw: string): readonly string[] {
  if (raw.includes("[REDACTED]"))
    throw new GitWorktreeReadError("staged draft paths were redacted");
  const records = parseNulPathList(raw);
  const paths = new Set<string>();
  for (let index = 0; index < records.length;) {
    const kind = STAGED_RAW_RECORD.exec(records[index++] ?? "")?.[1];
    if (kind === undefined) throw new GitWorktreeReadError("staged draft status unavailable");
    const source = records[index++];
    const path = STAGED_RAW_TWO_PATHS.has(kind) ? records[index++] : source;
    paths.add(admittedDraftPath(source, path));
  }
  return [...paths];
}

/** One Git invocation binds the paths and patch to the same HEAD and index read. */
export async function readGitStagedDraft(deps: NodeGitWorktreeReaderDeps): Promise<GitStagedDraft> {
  const ctx = stagedPatchContext(deps);
  const scope = (
    await runRead(ctx, ["rev-parse", "--is-inside-work-tree", "--show-prefix"])
  ).replaceAll("\r\n", "\n");
  if (!scope.startsWith("true\n"))
    throw new GitWorktreeReadError("staged draft worktree unavailable");
  if (scope !== "true\n\n") throw new GitStagedDraftScopeError();
  const output = await runRead(ctx, stagedPatchArgs(["--patch-with-raw", "-z", "--no-relative"]));
  if (output === "") return { paths: [], patch: "" };
  const separator = output.indexOf("\0\0");
  const patch = output.slice(separator + 2);
  if (separator < 0 || !patch.startsWith("diff --git "))
    throw new GitWorktreeReadError("staged draft patch unavailable");
  return { paths: stagedDraftPaths(output.slice(0, separator + 1)), patch };
}

/** One staged change as `diff --cached --numstat` counts it; a rename is one entry. */
export interface GitStagedChangeEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly addedLines: number;
  readonly deletedLines: number;
  readonly binary: boolean;
}

const NUMSTAT_COUNTS = /^(\d+|-)\t(\d+|-)\t(.*)$/su;

/**
 * Exact staged change counts (`--numstat -z`), independent of any display bound: every file is
 * listed once with its true line counts, a rename shows both names, and no path is quoted. A record
 * that does not parse throws, so a review never presents a partial list as complete.
 */
export async function readGitStagedChangeSummary(
  deps: NodeGitWorktreeReaderDeps,
): Promise<readonly GitStagedChangeEntry[]> {
  const policy = {
    ...(deps.policy ?? DEFAULT_SANDBOX_POLICY),
    maxOutputBytes: Math.min(deps.policy?.maxOutputBytes ?? 4_194_304, 4_194_304),
  };
  const output = await runRead(buildReadContext({ ...deps, policy }), [
    "diff",
    "--cached",
    "--numstat",
    "-z",
    "--no-ext-diff",
    "--no-textconv",
    STAGED_DIFF_RENAME_DETECTION,
    STAGED_DIFF_RENAME_LIMIT,
    "--",
  ]);
  return parseNumstatRecords(output.split("\0"));
}

function numstatEntry(
  match: RegExpExecArray,
  oldPath: string | undefined,
  newPath: string | undefined,
): GitStagedChangeEntry {
  if (newPath === undefined || newPath === "")
    throw new GitWorktreeReadError("git numstat record is incomplete");
  const binary = match[1] === "-" || match[2] === "-";
  return {
    path: newPath,
    ...(oldPath === undefined ? {} : { oldPath }),
    addedLines: binary ? 0 : Number(match[1]),
    deletedLines: binary ? 0 : Number(match[2]),
    binary,
  };
}

function parseNumstatRecords(fields: readonly string[]): readonly GitStagedChangeEntry[] {
  const entries: GitStagedChangeEntry[] = [];
  let index = 0;
  while (index < fields.length) {
    const field = fields[index] ?? "";
    index += 1;
    if (field === "") continue;
    const match = NUMSTAT_COUNTS.exec(field);
    if (match === null) throw new GitWorktreeReadError("git numstat record is malformed");
    if (match[3] === "") {
      entries.push(numstatEntry(match, fields[index], fields[index + 1]));
      index += 2;
    } else entries.push(numstatEntry(match, undefined, match[3]));
  }
  return entries;
}

/** Relative staged paths for commit-intent scope inference; never persisted. */
export async function readStagedPaths(deps: NodeGitWorktreeReaderDeps): Promise<readonly string[]> {
  const output = await runRead(metadataReadContext(deps), [
    "diff",
    "--cached",
    "--name-only",
    "--ignore-submodules=none",
    "-z",
    "--",
  ]);
  return parseNulPathList(output);
}

/** One staged change as `git status` lists it, with what HEAD holds for it. Paths are repository paths. */
export interface GitStagedRow {
  readonly path: string;
  /** The old name of a staged rename; a copy has none, its source is a change of its own. */
  readonly source?: string;
  /** HEAD's mode and object for `source` or else `path`; mode `000000` when HEAD has no such file. */
  readonly headMode: string;
  readonly headId: string;
}

export interface GitStagedRows {
  /** The opened folder below the repository's top: empty, or ending in a slash. */
  readonly prefix: string;
  readonly rows: readonly GitStagedRow[];
  /** A changed name reads like a credential and was withheld, so its row is not listed. */
  readonly withheld: boolean;
}

const STAGED_ROW = /^([12]) (.)\S (?:\S+) (\d{6}) \d{6} \d{6} ([0-9a-f]+) [0-9a-f]+ (.+)$/su;

// Which staged changes Git lists as one rename depends on its settings. The Git window reads its list
// without the person's global and system settings (`gitEnv`), so this read leaves them out as well;
// with them, a global `status.renames=false` made one row here two (#3012).
function windowStatusContext(deps: NodeGitWorktreeReaderDeps): ReadContext {
  const policy = deps.policy ?? DEFAULT_SANDBOX_POLICY;
  const { GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, GIT_OPTIONAL_LOCKS } = gitEnv({});
  const context = metadataReadContext({
    ...deps,
    policy: {
      ...policy,
      pinnedEnv: {
        ...policy.pinnedEnv,
        GIT_CONFIG_GLOBAL: GIT_CONFIG_GLOBAL ?? "",
        GIT_CONFIG_NOSYSTEM: GIT_CONFIG_NOSYSTEM ?? "",
        GIT_OPTIONAL_LOCKS: GIT_OPTIONAL_LOCKS ?? "",
      },
    },
  });
  // A withheld name drops its own row below instead of failing the read for every other file.
  return { ...context, rejectRedactedMetadata: false };
}

/** The staged changes as the Git window lists them, one per row. */
export async function readGitStagedRows(deps: NodeGitWorktreeReaderDeps): Promise<GitStagedRows> {
  const context = windowStatusContext(deps);
  const argv = ["status", "--porcelain=v2", "-z", "--untracked-files=no", "--"];
  const records = (await runRead(context, argv)).split("\0");
  if (records.pop() !== "") throw new GitWorktreeReadError("git status listing is incomplete");
  const rows: GitStagedRow[] = [];
  let withheld = false;
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? "";
    // A rename or copy on either side is followed by one record with its old name.
    const source = record.startsWith("2 ") ? records[(index += 1)] : undefined;
    if (`${record}${source ?? ""}`.includes("[REDACTED]")) withheld = true;
    else rows.push(...stagedRow(record, source));
  }
  const prefix = await runRead(context, ["rev-parse", "--show-prefix"]);
  return { prefix: prefix.replace(/\n$/u, ""), rows, withheld };
}

function stagedRow(record: string, source: string | undefined): readonly GitStagedRow[] {
  if (!/^[12] /u.test(record)) return [];
  const match = STAGED_ROW.exec(record);
  if (match === null) throw new GitWorktreeReadError("git status listing is malformed");
  const field = (index: number): string => match[index] ?? "";
  const [staged, mode, headId, name] = [field(2), field(3), field(4), field(5)];
  if (staged === ".") return [];
  // A rename or copy carries its similarity ("R100 ") before the name.
  const path = field(1) === "2" ? name.slice(name.indexOf(" ") + 1) : name;
  if (staged === "R" && source !== undefined) return [{ path, source, headMode: mode, headId }];
  return [{ path, headMode: staged === "C" ? "000000" : mode, headId }];
}

/** The rows a selection of folder-relative files or folders names; `undefined` when it misses one. */
export function selectGitStagedRows(
  { prefix, rows }: GitStagedRows,
  pathspecs: readonly string[],
): readonly GitStagedRow[] | undefined {
  const files = new Map(rows.map((row) => [row.path, row]));
  const selected = new Set<GitStagedRow>();
  for (const pathspec of pathspecs) {
    const file = files.get(`${prefix}${pathspec}`);
    const folder = pathspec === "." ? prefix : `${prefix}${pathspec}/`;
    const named = file === undefined ? rows.filter(({ path }) => path.startsWith(folder)) : [file];
    if (named.length === 0) return undefined;
    for (const row of named) selected.add(row);
  }
  return [...selected];
}

/**
 * The old names of the staged renames a selection names, relative to the opened folder. A selection
 * that is reviewed path by path has to list both names of such a change.
 */
export async function readGitStagedRenameSources(
  deps: NodeGitWorktreeReaderDeps,
  pathspecs: readonly string[],
): Promise<readonly string[]> {
  const staged = await readGitStagedRows(deps);
  return pathspecs
    .flatMap((pathspec) => selectGitStagedRows(staged, [pathspec]) ?? [])
    .flatMap(({ source }) => (source === undefined ? [] : [posix.relative(staged.prefix, source)]));
}

/**
 * Resolves one configured remote URL for a trusted remote alias. The URL never crosses the tools
 * boundary into a response or evidence document; the server consumes it only to derive the bounded
 * GitHub owner/repository operand used by its branch-protection reader.
 */
export async function readGitRemoteUrl(
  deps: NodeGitWorktreeReaderDeps,
  remoteAlias: string,
): Promise<string> {
  if (!isSafeGitRefName(remoteAlias)) {
    throw new GitWorktreeReadError("remote alias is unsafe");
  }
  // This read is the ONE reader here whose payload is content-bearing: the caller needs the remote
  // URL itself to derive an `owner/repo` operand, and the consumers use that operand for
  // AUTHORIZATION (which repository a checkout may read). Two things follow, and neither the
  // default policy nor the identity lane satisfies both — hence the dedicated policy above.
  //
  // 1. The account names must not be scrubbed. `runCommand` scrubs the value of every env var that
  //    is NOT on the policy's `envAllowlist`, so under the default policy a user whose GitHub owner
  //    contains their OS user name (`USER=alice` owning `alice-dev/App`) got
  //    `https://github.com/[REDACTED]-dev/App` back, and every consumer derived a repository that
  //    does not exist. The identity lane's allowlist names exactly those account variables.
  //
  // 2. The URL must be the one the CHECKOUT configures, so HOME is deliberately NOT inherited and
  //    the global and system config scopes are switched off. The identity lane inherits HOME
  //    because a commit needs the user's signing configuration; this read needs none of it, and
  //    with the user's config in scope `git remote get-url` applies every `url.<base>.insteadOf`
  //    rewrite from `~/.gitconfig`, `$XDG_CONFIG_HOME/git/config` or the host's system gitconfig.
  //    An enterprise mirror rule then resolved a non-GitHub URL (every consumer denied) and an
  //    owner-rewriting rule changed the owner the consumers authorized against. An authorization
  //    operand must come from the checkout, never from a global rewrite of it.
  //
  // The policy grants NO credential and NO network: it carries no `credentialEnvAllowlist`, so no
  // token reaches the git child and every token value stays in the scrub set. A caller that passes
  // its own policy keeps it.
  const readDeps =
    deps.policy === undefined ? { ...deps, policy: GIT_REMOTE_URL_READ_SANDBOX_POLICY } : deps;
  const lines = parseLines(
    await runRead(buildReadContext(readDeps), ["remote", "get-url", "--", remoteAlias]),
  );
  if (lines.length !== 1) {
    throw new GitWorktreeReadError("remote URL could not be resolved uniquely");
  }
  return lines[0] ?? "";
}

/**
 * Effective destinations use the publish lane's config scope, including user URL rewrites.
 * This local inspection carries no credential and never contacts a destination. Multiplicity is
 * retained for the caller to refuse; the checkout's isolated fetch-identity reader is unchanged.
 */
export function readGitPushRemoteUrls(
  deps: NodeGitWorktreeReaderDeps,
  remoteAlias: string,
): Promise<readonly string[]> {
  return readEffectiveRemoteUrls(deps, remoteAlias, ["--push", "--all"]);
}

/**
 * Where a fetch or pull from this remote goes, read in the config scope of the network fetch that
 * follows (keiko-git `networkGitEnv`): the user's URL rewrites apply, the system scope does not, as
 * the fetch itself sets GIT_CONFIG_NOSYSTEM. No credential, no network. Git fetches from the
 * remote's first URL only, so exactly one address comes back.
 */
export async function readGitFetchRemoteUrl(
  deps: NodeGitWorktreeReaderDeps,
  remoteAlias: string,
): Promise<string> {
  const urls = await readEffectiveRemoteUrls(deps, remoteAlias, [], FETCH_CONFIG_SCOPE_ENV);
  if (urls.length !== 1 || urls[0] === undefined)
    throw new GitWorktreeReadError("fetch destination metadata invalid");
  return urls[0];
}

/**
 * Where Git would look for this checkout's pre-push hook and Git LFS data when the person pushes
 * themselves: their account's and the host's `core.hooksPath` count, as a company sets it there.
 */
export async function readGitLocalPushStepPaths(
  deps: NodeGitWorktreeReaderDeps,
): Promise<readonly string[]> {
  const policy = deps.policy ?? GOVERNED_GIT_REMOTE_SANDBOX_POLICY;
  const ctx = buildReadContext({
    ...deps,
    policy: { ...policy, credentialEnvAllowlist: undefined, outputScrub: "credentials-only" },
  });
  const { policy: pinned } = ctx.runDeps;
  // The one read that asks where hooks are, so the pin that hides them gives way to its neighbour's.
  // `rev-parse` starts no hook.
  const visible = {
    ...pinned,
    pinnedEnv: {
      ...pinned.pinnedEnv,
      GIT_CONFIG_KEY_1: "core.fsmonitor",
      GIT_CONFIG_VALUE_1: "false",
    },
  };
  return parseLines(
    await runRead({ ...ctx, runDeps: { ...ctx.runDeps, policy: visible } }, [
      "rev-parse",
      "--git-path",
      "hooks/pre-push",
      "--git-path",
      "lfs",
    ]),
  );
}

/** The config-scope switch the network fetch sets and the push lane deliberately does not. */
const FETCH_CONFIG_SCOPE_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_CONFIG_NOSYSTEM: "1",
});

async function readEffectiveRemoteUrls(
  deps: NodeGitWorktreeReaderDeps,
  remoteAlias: string,
  flags: readonly string[],
  scopeEnv: Readonly<Record<string, string>> = {},
): Promise<readonly string[]> {
  if (!isSafeGitRefName(remoteAlias)) throw new GitWorktreeReadError("remote alias is unsafe");
  const policy = deps.policy ?? GOVERNED_GIT_REMOTE_SANDBOX_POLICY;
  const ctx = buildReadContext({
    ...deps,
    policy: {
      ...policy,
      pinnedEnv: { ...policy.pinnedEnv, ...scopeEnv },
      credentialEnvAllowlist: undefined,
      outputScrub: "credentials-only",
      maxOutputBytes: Math.min(policy.maxOutputBytes, 8192),
    },
  });
  const output = await runRead(ctx, ["remote", "get-url", ...flags, "--", remoteAlias]);
  if (!output.endsWith("\n"))
    throw new GitWorktreeReadError("push destination metadata incomplete");
  const urls = output.slice(0, -1).split("\n");
  // More addresses than one bounded read holds read as a truncated answer; an empty address or one
  // with a carriage return cannot be read as one address at all.
  if (urls.length > 32)
    throw new GitWorktreeReadError("push destination metadata too long", "truncated");
  if (urls.some((url) => url.length === 0 || url.includes("\r")))
    throw new GitWorktreeReadError("push destination metadata invalid");
  return urls;
}

// Matches git's own "leftover conflict marker" diagnostic line, e.g.
// "src/foo.ts:12: leftover conflict marker". Anchored to git's exact phrase so a `--check` line about
// a DIFFERENT problem (trailing whitespace, space-before-tab) is never mistaken for a conflict marker
// and does not block a commit that has nothing to do with an unresolved merge.
const LEFTOVER_CONFLICT_MARKER_LINE = /^(.+):\d+: leftover conflict marker/;

function countConflictMarkerPaths(checkOutput: string): number {
  const paths = new Set<string>();
  for (const line of checkOutput.split("\n")) {
    const match = LEFTOVER_CONFLICT_MARKER_LINE.exec(line);
    if (match?.[1] !== undefined) paths.add(match[1]);
  }
  return paths.size;
}

/**
 * Counts staged files that still contain an unresolved `<<<<<<<`/`=======`/`>>>>>>>` merge-conflict
 * marker, via `git diff --cached --check` (git's OWN conflict-marker + whitespace-error detector —
 * not a bespoke regex scan of file content, which would either miss git's exact marker-size handling
 * or trip on legitimate `=======` text unrelated to a conflict). `--check` exits non-zero when it
 * finds ANY problem (conflict markers OR whitespace errors); this reader distinguishes the two by
 * matching only git's "leftover conflict marker" line, so a whitespace-only violation never blocks a
 * commit through this path. Returns the COUNT of distinct affected paths only — never the paths
 * themselves, never file content — so the content-free invariant holds even for this read.
 *
 * A `git diff --check` failure that is NOT itself a "no problems" (exit 0) or a recognizable
 * conflict-marker/whitespace report (e.g. "not a git repository") is surfaced as a thrown
 * GitWorktreeReadError — the same fail-closed contract as every other reader in this module — rather
 * than silently reporting "no markers found".
 */
export async function readStagedConflictMarkerFileCount(
  deps: NodeGitWorktreeReaderDeps,
): Promise<number> {
  const ctx = buildReadContext(deps);
  let result: CommandResult;
  try {
    result = await runCommand(
      {
        command: "git",
        args: ["diff", "--cached", "--check"],
        cwd: undefined,
        timeoutMs: ctx.timeoutMs,
        signal: ctx.signal,
      },
      ctx.runDeps,
    );
  } catch {
    throw new GitWorktreeReadError("git diff --check failed to run");
  }
  // TRUNCATION FIRST, before the exit code is read — this reader FAILED OPEN without it, and it
  // guards whether a commit may proceed.
  //
  // When the output cap trips, `runCommand` kills git and returns `stdout` replaced by the literal
  // "[TRUNCATED OUTPUT REDACTED]". That placeholder is non-empty, so the emptiness check below lets
  // it through, and it matches no `path:line: leftover conflict marker` line, so the count came back
  // as 0 — indistinguishable from "this staged changeset is clean". `conflictMarkerBlockResult` then
  // allowed the commit and baked the marker lines into history.
  //
  // Checked BEFORE `exitCode`, because a truncated run can also report 0: either way the output is
  // incomplete, so no count can be derived from it and the only honest answer is to refuse.
  if (result.truncated) {
    throw new GitWorktreeReadError(
      "git diff --check output was truncated; the conflict-marker count cannot be trusted",
    );
  }
  if (result.exitCode === 0) return 0;
  // `--check` exits non-zero both when it reports a problem (its diagnostic lines go to stdout, e.g.
  // "path:line: leftover conflict marker.") AND on a genuine command/environment failure (e.g. "fatal:
  // not a git repository", which goes to stderr with EMPTY stdout). Only the former is this reader's
  // concern; the latter fails closed like every other reader here rather than silently reporting "no
  // markers found" for a repository this process could not actually inspect.
  if (result.stdout.trim().length === 0) {
    throw new GitWorktreeReadError("git diff --check exited non-zero with no diagnostic output");
  }
  return countConflictMarkerPaths(result.stdout);
}
