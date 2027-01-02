// Node implementation of the narrow local Git mutation adapter (Issue #472, Epic #470) — AC3.
//
// This is the ONLY place governed local Git writes actually execute. Each typed adapter method
// builds a fixed argv plan from the pure builders (git-mutation-adapter.ts) and runs it through the
// single keiko-tools no-shell spawn boundary (`runCommand`, exec.ts) with a dedicated mutation
// allowlist. There is no method that accepts an arbitrary command string, and no parallel
// child_process path: the deny-by-default allowlist, env isolation, redaction, and cancellation of
// the shared boundary apply to every governed mutation exactly as they do to every other tool.
//
// Lives on the `./internal/git-mutation` subpath (mirroring `./internal/exec` and `./internal/writer`)
// because it carries the Node execution effect; the pure port, builders, and rules it implements are
// re-exported from the package's main barrel.

import { HOOKS_OFF_ARGS } from "@oscharko-dev/keiko-git";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
export { canonicalGitHubPushUrl } from "./git-push-destination.js";
import type {
  GitCommitSigningDecision,
  GitCommitSigningReadFailure,
  GitDeliveryExecutionErrorCode,
  GitDeliveryExecutionResult,
} from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type { CodingRuntimeGitStageCause } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import {
  buildAbortArgv,
  buildBranchCreateArgv,
  buildBranchSwitchArgv,
  buildCommitArgv,
  buildRecoveryArgv,
  buildStageArgv,
  buildUnstageArgv,
  GIT_MUTATION_COMMAND_RULES,
  type GitBranchCreateExecRequest,
  type GitCommitExecRequest,
  type GitStageExecRequest,
  type GitUnstageExecRequest,
  type GitLocalMutationAdapter,
  type GitMutationArgvPlan,
} from "./git-mutation-adapter.js";
import { CommandCancelledError, CommandDeniedError, CommandTimeoutError } from "./errors.js";
import {
  type CommandTerminationEvidence,
  type ExecutableResolver,
  type HomeProvider,
  nodeSpawnFn,
  runCommand,
  type RunCommandDeps,
  type SpawnFn,
  workspaceFsOf,
} from "./exec.js";
import {
  GOVERNED_GIT_IDENTITY_SANDBOX_POLICY,
  type CommandRule,
  type CommandResult,
  type SandboxPolicy,
} from "./types.js";
import {
  ensureGitLazyFetchGuardSupported,
  readGitFullRef,
  readGitIndexLineBreaks,
  readGitIndexTreeDigest,
  readGitCommitIdentity,
  readGitRevision,
  readGitTreeDigest,
  readGitHeadState,
  readGitStagedRows,
  readGitCheckoutBranch,
  readGitBranchRefFacts,
  readGitBaseState,
  readGitObjectIdLength,
  readGitWorktreeSnapshot,
  createGitReadSession,
  GIT_METADATA_READ_MAX_BYTES,
  GitWorktreeReadError as GitWorktreeReadFailure,
  type NodeGitWorktreeReaderDeps,
  type GitReadSession,
  type GitStagedObjectIdPort,
} from "./git-worktree-snapshot-node.js";
import {
  gitHeadObjectIdLength,
  gitHeadStateObjectId,
  gitZeroObjectId,
  sameGitHeadState,
  type GitHeadState,
} from "./git-head-state.js";
import { isSafeGitRefName } from "./git-worktree-adapter.js";
import {
  stageExactFiles,
  stageSelectedHunk,
  gitStageAttributeRefusal,
  gitStageFilesSupported,
  filterDriversOverridable,
  unstageExactFiles,
  indexInfoParts,
  gitStagedObjectIdOf,
  gitStagedObjectPortArgvAllowed,
  gitConversionAttributesText,
  type GitConversionAttribute,
  type GitStageEffectContext,
  type GitStageLineEndings,
} from "./git-stage-node.js";
// The size-proportional deadline of one large-file hash, so the outer catalog budget of a staging
// call is proven against the step it must not cut short.
export { largeHashTimeoutMs } from "./git-stage-node.js";
import type {
  GitCleanupOptions,
  GitObjectQuarantine,
  GitRefLockCleanupReport,
  RemovePath,
} from "@oscharko-dev/keiko-workspace/internal/git-index";
import { GIT_COMMIT_MESSAGE_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/git-commit-policy";
import { gitCommitMessageDigest } from "./git-index-identity.js";
import {
  GIT_REF_LOCK_HELD,
  GIT_HEAD_CHANGED,
  GIT_HEAD_AUTHORITY_LAPSED,
  gitSequencerOperationInProgress,
  repointSymbolicHead,
  removeGitCommitState,
  GIT_REF_LOCK_UNAVAILABLE,
  withGitBranchRefLocks,
  withGitIndexTransaction,
  isGitIndexLockHeld,
  releaseAbandonedGitLocks,
  withGitConversionSandbox,
  GIT_CONVERSION_EMPTY_CONFIG,
} from "@oscharko-dev/keiko-workspace/internal/git-index";

/** A failed `commit.gpgsign` read, reported once with its closed class and the cause. */
export interface GitCommitSigningReadFailureReport {
  readonly readFailure: GitCommitSigningReadFailure;
  readonly error: unknown;
}

/**
 * What a governed Git cleanup could not finish, body-free: which operation owned it and how many
 * leftovers stayed (counts and flags only, never a path). `quarantines`, `temporaryIndex` and `lock`
 * come from an index transaction; `refLocks` and `directories` from the branch ref locks of an unborn
 * branch creation.
 */
export interface GitCleanupIncompleteReport {
  readonly caller: "stage" | "unstage" | "branch-ref-lock" | "commit-state";
  readonly quarantines: number;
  readonly temporaryIndex: boolean;
  readonly lock: boolean;
  /** Lock descriptors that could not be closed (never a statement about the lock file). */
  readonly descriptors: number;
  readonly refLocks: number;
  readonly directories: number;
  /** Merge or squash state files a successful commit could not remove. */
  readonly stateFiles: number;
  /** The error that ended the cleanup, when one did (never a statement about its text). */
  readonly error?: unknown;
}

/**
 * The closed reasons a bound interactive commit writes nothing or fails: each is one distinct
 * statement about the repository or the request, never a free string.
 */
export const GIT_COMMIT_REFUSAL_CAUSES = [
  "not-on-prepared-branch",
  "authority-lapsed",
  "sequencer-in-progress",
  "sequencer-unreadable",
  "index-changed",
  "index-locked",
  "empty-message",
  "message-invalid",
  "message-too-large",
  "ref-symbolic",
  "cleanup-unavailable",
  "landed-after-failure",
  "nothing-to-commit",
  "ref-moved",
  "checkout-unreadable",
  "revision-unreadable",
  "git-command-failed",
  "interrupted",
  "unexpected-error",
] as const;
export type GitCommitRefusalCause = (typeof GIT_COMMIT_REFUSAL_CAUSES)[number];

/** One refused or failed interactive commit: the closed cause and, when a throw ended it, the error. */
export interface GitCommitRefusedReport {
  readonly cause: GitCommitRefusalCause;
  readonly error?: unknown;
}

export interface NodeGitMutationAdapterDeps {
  /**
   * The trusted branch-protection verdict for the branch a commit lands on: true only when the
   * trusted reader says the branch requires signatures. Supplied by the server, never by model
   * input; unknown, unavailable or no remote is `false`. A rejection propagates, so the commit is
   * not made on a state that could not be proved (ADR-0006).
   */
  readonly signingRequiredByBranchProtection?: (() => Promise<boolean | "unavailable">) | undefined;
  /** Injected log port for a failed `commit.gpgsign` read (frames and cause chain stay with the owner). */
  readonly onSigningReadFailure?: ((report: GitCommitSigningReadFailureReport) => void) | undefined;
  /** Injected log port for a cleanup the index transaction or the ref locks could not finish. */
  readonly onCleanupIncomplete?: ((report: GitCleanupIncompleteReport) => void) | undefined;
  /** Injected log port for locks of a dead Keiko process that were released before the operation. */
  readonly onAbandonedLocksReleased?: ((lockCount: number) => void) | undefined;
  /** Injected log port for an interactive commit that was refused or failed, with its closed cause. */
  readonly onCommitRefused?: ((report: GitCommitRefusedReport) => void) | undefined;
  /** A test seam: removes one path of a cleanup (default: the workspace owner's own removal). */
  readonly removePath?: RemovePath | undefined;
  /** Re-proves live server authority immediately before the sole ref-changing effect. */
  readonly beforeCommitRefUpdate?: (() => boolean) | undefined;
  readonly beforeIndexUpdate?: (() => boolean) | undefined;
  /**
   * The checkout an unverified (interactive) commit was prepared on: its signing decision is made
   * for this branch (`undefined` for a detached HEAD). The commit is refused when the checkout is
   * on another branch by the time the decision is made, so a switch during the signing read can
   * never land an unsigned commit on a branch that requires signatures.
   */
  readonly preparedCheckout?: { readonly branchName: string | undefined } | undefined;
  /** The filesystem port the repository's sequencer state is read through (default: workspace port). */
  readonly metadataFs?: WorkspaceFs | undefined;
  // The repository root the mutations run in. Reused as the spawn-boundary workspace root.
  readonly workspace: WorkspaceInfo;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly now?: (() => number) | undefined;
  readonly spawn?: SpawnFn | undefined;
  // Defaults to the governed IDENTITY lane, not the fully isolated default: a governed commit must
  // resolve the local human's own git identity and signing configuration (~/.gitconfig,
  // ~/.gnupg, an SSH signing agent). Under the isolated default the child's HOME is empty, so
  // `user.name`/`user.email` and `commit.gpgsign`/`user.signingkey` are unreadable — the commit
  // then lands under an auto-detected author and UNSIGNED, and a repository that requires a
  // signature is told the commit succeeded. Network stays inherited; local mutations never egress.
  readonly policy?: SandboxPolicy | undefined;
  readonly resolveExecutable?: ExecutableResolver | undefined;
  readonly home?: HomeProvider | undefined;
  // The termination-evidence port for every runCommand this lane performs (RunCommandDeps
  // deps-level seam, exec.ts): production composition boundaries wire it once so no call on the
  // lane is silently unobservable (PR #3354 review, comment 3887021650).
  readonly onTerminated?: ((evidence: CommandTerminationEvidence) => void) | undefined;
  // Optional cancellation signal threaded into every governed git invocation.
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  // The operation scope the governed reads of this adapter count their processes in.
  readonly readSession?: GitReadSession | undefined;
}

function executionResult(
  outcome: GitDeliveryExecutionResult["outcome"],
  durationMs: number,
  extra?: Partial<GitDeliveryExecutionResult>,
): GitDeliveryExecutionResult {
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    outcome,
    durationMs: Math.max(0, Math.trunc(durationMs)),
    ...extra,
  };
}

// A non-zero git exit at execution time means a precondition that the preflight snapshot did not
// capture failed against the live repository (a time-of-check/time-of-use gap) — classified as
// `precondition-failed`, which the taxonomy routes to recovery-required. Signing failures use their
// own code so the caller never presents them as a generic repository-state issue. When part of a
// multi-step plan already partially applied, the result is `partial` with the attempted/succeeded
// counts.
function failureFromExit(
  durationMs: number,
  stepIndex: number,
  errorCode: GitDeliveryExecutionErrorCode = "precondition-failed",
): GitDeliveryExecutionResult {
  if (stepIndex > 0) {
    return executionResult("partial", durationMs, {
      errorCode,
      partialDetail: { attemptedUnitCount: stepIndex + 1, succeededUnitCount: stepIndex },
    });
  }
  return executionResult("failed", durationMs, { errorCode });
}

const SIGNING_FAILURE_PATTERN =
  /(?:gpg failed to sign|failed to sign|couldn.t sign|couldn.t load public key|no signing key|user\.signingkey|ssh-keygen)/iu;

// Git's own refusal while another operation holds the index lock, under the pinned C locale
// ("Unable to create '<git-dir>/index.lock': File exists."). Like the verified lanes'
// `isGitIndexLockHeld`, it is a `conflict` the person can retry once that operation is done.
// The whole refusal line: a repository path may itself contain an apostrophe.
const INDEX_LOCK_HELD_PATTERN = /Unable to create '[^\n]*[\\/]index\.lock': File exists\./u;

function failureFromGitExit(
  result: CommandResult,
  durationMs: number,
  stepIndex: number,
  argv: readonly string[],
): GitDeliveryExecutionResult {
  return failureFromExit(durationMs, stepIndex, gitExitErrorCode(result, argv));
}

// Git switch uses checkout diagnostics. Match only its opening line, never a listed path.
const SWITCH_OVERWRITE =
  /^error: (?:Your local changes to the following files|The following untracked working tree files) would be overwritten by (?:checkout|switch):\r?\n/u;

function gitExitErrorCode(
  result: CommandResult,
  argv: readonly string[],
): GitDeliveryExecutionErrorCode {
  if (gitSigningFailure(argv, result)) return "signature-failed";
  if (!result.truncated && INDEX_LOCK_HELD_PATTERN.test(result.stderr)) return "conflict";
  if (argv[0] === "switch" && !result.truncated && SWITCH_OVERWRITE.test(result.stderr))
    return "switch-overwrite";
  return "precondition-failed";
}

function gitSigningFailure(argv: readonly string[], result: CommandResult): boolean {
  if (!argv.some((arg) => arg === "--gpg-sign" || arg === "-S")) return false;
  if (result.truncated) return false;
  return SIGNING_FAILURE_PATTERN.test(`${result.stderr}\n${result.stdout}`);
}

function failureFromThrow(
  error: unknown,
  durationMs: number,
  stepIndex: number,
): GitDeliveryExecutionResult {
  const partial =
    stepIndex > 0
      ? { partialDetail: { attemptedUnitCount: stepIndex + 1, succeededUnitCount: stepIndex } }
      : {};
  if (error instanceof CommandTimeoutError) {
    return executionResult(stepIndex > 0 ? "partial" : "failed", durationMs, {
      errorCode: "timeout",
      ...partial,
    });
  }
  if (error instanceof CommandCancelledError) {
    return executionResult("aborted", durationMs, partial);
  }
  // A denied command (our own argv hit the allowlist), an argv-construction fault, or any other
  // throw is an internal kernel error — it never means the user's repository is at fault.
  return executionResult(stepIndex > 0 ? "partial" : "failed", durationMs, {
    errorCode: "internal-error",
    ...partial,
  });
}

// The per-adapter run context: the resolved spawn-boundary deps, the cancellation signal, and the
// per-command timeout. Threaded into the module-level runners so the factory stays small.
interface RunContext {
  readonly runDeps: RunCommandDeps;
  readonly signal: AbortSignal;
  readonly timeoutMs: number | undefined;
  readonly beforeCommitRefUpdate: (() => boolean) | undefined;
  readonly beforeIndexUpdate: (() => boolean) | undefined;
  readonly preparedCheckout: { readonly branchName: string | undefined } | undefined;
  readonly metadataFs: WorkspaceFs | undefined;
  readonly readSession: GitReadSession | undefined;
  readonly signingRequiredByBranchProtection: (() => Promise<boolean | "unavailable">) | undefined;
  readonly onSigningReadFailure: ((report: GitCommitSigningReadFailureReport) => void) | undefined;
  readonly onCleanupIncomplete: ((report: GitCleanupIncompleteReport) => void) | undefined;
  readonly onCommitRefused: ((report: GitCommitRefusedReport) => void) | undefined;
  readonly removePath: RemovePath | undefined;
}

const GOVERNED_GIT_MUTATION_CONFIG_ARGS: readonly string[] = [
  // #4068 (W7): without core.longpaths Git for Windows cannot stage a path of MAX_PATH or more.
  ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
  "-c",
  "core.fsmonitor=false",
  ...HOOKS_OFF_ARGS,
  "-c",
  "core.pager=cat",
  "-c",
  "pager.commit=false",
  "-c",
  "alias.commit=",
  "-c",
  "gpg.program=gpg",
  "-c",
  "gpg.ssh.program=ssh-keygen",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "submodule.recurse=false",
];

const GIT_CONFIG_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "git",
    allowedSubcommands: Object.freeze(["config"]),
    valueFlags: Object.freeze([]),
    denyFlags: Object.freeze(["-c", "-C", "--config-env", "--file", "--blob", "--system"]),
  },
]);

/**
 * The deadline of a run that reads a large file by path: the size-proportional one, but never below
 * the lane's own deadline, which is the lane's `timeoutMs` or else the run policy's default.
 */
export function scaledRunTimeoutMs(
  scaledMs: number,
  laneMs: number | undefined,
  policyDefaultMs: number,
): number {
  return Math.max(scaledMs, laneMs ?? policyDefaultMs);
}
// Every mutating spawn goes through here, so the version-gated lazy-fetch/replace-objects guard
// (git-worktree-snapshot-node.ts, reviewer 3941836280) protects the write lane exactly the way it
// protects the read lane — cached after the first call, so this costs nothing beyond it. This
// REPLACES the CLI-flag prepends this lane used to build at each call site: `buildRunContext`
// below pins GIT_NO_LAZY_FETCH / GIT_NO_REPLACE_OBJECTS into every mutation's env, the equivalent
// per git's own docs, and `ensureGitLazyFetchGuardSupported` refuses the write outright (never
// silently unprotected) for an at-risk repository whose installed git cannot enforce them.
async function runOne(
  ctx: RunContext,
  argv: readonly string[],
  stdin?: string | Uint8Array,
  // A run that reads a large file by path gets time in proportion to the file; never less than the
  // lane's own deadline.
  scaledTimeoutMs?: number,
): Promise<CommandResult> {
  await ensureGitLazyFetchGuardSupported(commitReadDeps(ctx));
  if (ctx.readSession !== undefined) ctx.readSession.spawnCount += 1;
  return runCommand(
    {
      command: "git",
      args: [...GOVERNED_GIT_MUTATION_CONFIG_ARGS, ...argv],
      cwd: undefined,
      timeoutMs:
        scaledTimeoutMs === undefined
          ? ctx.timeoutMs
          : scaledRunTimeoutMs(scaledTimeoutMs, ctx.timeoutMs, ctx.runDeps.policy.defaultTimeoutMs),
      signal: ctx.signal,
      stdin,
    },
    ctx.runDeps,
  );
}

async function runPlan(
  ctx: RunContext,
  plan: GitMutationArgvPlan,
): Promise<GitDeliveryExecutionResult> {
  let totalDuration = 0;
  for (const [stepIndex, argv] of plan.entries()) {
    let result: CommandResult;
    try {
      result = await runOne(ctx, argv);
    } catch (error) {
      return failureFromThrow(error, totalDuration, stepIndex);
    }
    totalDuration += result.durationMs;
    if (result.exitCode !== 0) {
      return failureFromGitExit(result, totalDuration, stepIndex, argv);
    }
  }
  return executionResult("succeeded", totalDuration);
}

const STAGE_CONFIG_KEYS = String.raw`^(core\.(autocrlf|safecrlf)|filter\..+\.(clean|smudge|process|required))$`;

// One read of the configuration a verified staging depends on: the line-ending mode and every
// configured filter driver name. `undefined` fails closed (an unreadable, cut-short or unparsable
// answer proves nothing).
async function readStageConfig(ctx: RunContext): Promise<StageConfig | undefined> {
  const runDeps = {
    ...ctx.runDeps,
    commandRules: GIT_CONFIG_COMMAND_RULES,
    onTerminated: ctx.runDeps.onTerminated,
  };
  if (ctx.readSession !== undefined) ctx.readSession.spawnCount += 1;
  const result = await runCommand(
    {
      command: "git",
      args: ["config", "-z", "--get-regexp", STAGE_CONFIG_KEYS],
      cwd: undefined,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    },
    runDeps,
  );
  if (result.truncated) return undefined;
  if (result.exitCode === 1 && result.stdout.length === 0)
    return { lineEndings: "exact", filterDrivers: [] };
  return result.exitCode === 0 ? effectiveStageConfig(result.stdout) : undefined;
}

interface StageConfig {
  readonly lineEndings: GitStageLineEndings;
  readonly filterDrivers: readonly string[];
}

async function configuredStageLineEndings(
  ctx: RunContext,
): Promise<GitStageLineEndings | undefined> {
  return (await readStageConfig(ctx))?.lineEndings;
}

// `--get-regexp` lists every scope that sets a key, in Git's own precedence order (system, global,
// local, worktree, command line), and Git resolves a single-valued key to its LAST value. Only the
// effective value counts: judging every scope refused every repository on a stock Git for Windows
// host, whose SYSTEM scope sets `core.autocrlf=true`, even after the repository opts out locally.
// `core.safecrlf` must still resolve to `false`. `core.autocrlf` `false` stages the verified bytes
// as they are; `true` (also a bare key) and `input` admit a file only when Git's built-in conversion
// of it round-trips exactly (`stageExactFiles`). Any other value or unparsable record fails
// closed. `-z` ends each record with NUL and separates its key from its value with the first
// newline, so a value holding a newline (a filter command, say) can never pose as another key
// (PR #4568 review); a record without a newline is a bare key.
const FILTER_DRIVER_KEY = /^filter\.(.+)\.(?:clean|smudge|process|required)$/iu;
const CRLF_KEY = /^core\.(?:autocrlf|safecrlf)$/iu;

function effectiveStageConfig(stdout: string): StageConfig | undefined {
  const effective = new Map<string, string>();
  const drivers = new Set<string>();
  if (!stdout.endsWith("\0")) return undefined;
  for (const record of stdout.slice(0, -1).split("\0")) {
    const newline = record.indexOf("\n");
    const key = newline === -1 ? record : record.slice(0, newline);
    const driver = FILTER_DRIVER_KEY.exec(key)?.[1];
    if (driver !== undefined) {
      drivers.add(driver);
      continue;
    }
    if (!CRLF_KEY.test(key)) return undefined;
    effective.set(
      key.toLowerCase(),
      newline === -1 ? "true" : record.slice(newline + 1).toLowerCase(),
    );
  }
  return stageConfigOf(effective, drivers);
}

function stageConfigOf(
  effective: ReadonlyMap<string, string>,
  drivers: ReadonlySet<string>,
): StageConfig | undefined {
  if ((effective.get("core.safecrlf") ?? "false") !== "false") return undefined;
  const lineEndings = AUTOCRLF_LINE_ENDINGS.get(effective.get("core.autocrlf") ?? "false");
  return lineEndings === undefined ? undefined : { lineEndings, filterDrivers: [...drivers] };
}

const AUTOCRLF_LINE_ENDINGS: ReadonlyMap<string, GitStageLineEndings> = new Map([
  ["false", "exact"],
  ["true", "autocrlf-true"],
  ["input", "autocrlf-input"],
]);

async function execHunkStage(
  ctx: RunContext,
  request: GitStageExecRequest,
  selector: string,
): Promise<GitDeliveryExecutionResult> {
  buildStageArgv({ pathspecs: request.pathspecs });
  if (
    request.verified !== undefined ||
    request.worktreeDigest !== undefined ||
    request.pathspecs.length !== 1
  )
    return failureFromExit(0, 0);
  const lineEndings = await configuredStageLineEndings(ctx);
  if (lineEndings === undefined) return failureFromExit(0, 0);
  const effect = verifiedIndexEffect(
    ctx,
    request,
    lineEndings,
    await readGitIndexTreeDigest(commitReadDeps(ctx)),
  );
  const ok = await stageSelectedHunk(
    effect,
    commitReadDeps(ctx),
    request.pathspecs,
    selector,
    lineEndings,
  );
  return ok ? executionResult("succeeded", 0) : failureFromExit(0, 0);
}

async function execStage(
  ctx: RunContext,
  request: GitStageExecRequest,
): Promise<GitDeliveryExecutionResult> {
  try {
    if (request.hunkId !== undefined) return await execHunkStage(ctx, request, request.hunkId);
    if (request.verified === undefined) return await execPlan(ctx, () => buildStageArgv(request));
    const lineEndings = await configuredStageLineEndings(ctx);
    if (lineEndings === undefined || !(await verifiedFactsMatch(ctx, request)))
      return failureFromExit(0, 0);
    if (ctx.signal.aborted || ctx.beforeIndexUpdate?.() === false) return failureFromExit(0, 0);
    const succeeded = await stageExactFiles(
      verifiedIndexEffect(ctx, request, lineEndings),
      request,
      lineEndings,
    );
    return succeeded ? executionResult("succeeded", 0) : failureFromExit(0, 0);
  } catch (error) {
    return failureFromIndexThrow(error);
  }
}

// The index lock another Git operation holds is a `conflict` the person can retry once it is done;
// every other throw keeps its closed result.
function failureFromIndexThrow(error: unknown): GitDeliveryExecutionResult {
  if (isGitIndexLockHeld(error)) return failureFromExit(0, 0, "conflict");
  return failureFromThrow(error, 0, 0);
}

// The person's own unstaging takes back whole rows of the Git window. Git lists a staged rename as one
// row under its new name, while the index holds two changes: naming only the new file takes back
// one half (#3012). Every selected row's index entries are written exactly as HEAD holds them, never
// by pathspec, which would also match the files of a folder that carries a restored file's name.
// Both names of a rename share one Git process, so no failure leaves half a rename.
async function execUnstageRows(
  ctx: RunContext,
  pathspecs: readonly string[],
): Promise<GitDeliveryExecutionResult> {
  let rows: readonly GitStagedRow[] | undefined;
  try {
    const staged = await readGitStagedRows(commitReadDeps(ctx));
    rows = selectGitStagedRows(staged, pathspecs);
    if (rows === undefined || takesUnselectedEntry(staged, rows)) return failureFromExit(0, 0);
  } catch (error) {
    // Nothing was changed. A failed read carries the caller's own cancellation or timeout as cause.
    const cause = error instanceof GitWorktreeReadFailure ? (error.cause ?? error) : error;
    return failureFromThrow(cause, 0, 0);
  }
  const renameSourceCount = rows.filter(({ source }) => source !== undefined).length;
  const result = await runIndexInfo(ctx, indexInfoParts(rows.map(headEntriesOf)));
  const takenBack = result.outcome === "succeeded" && renameSourceCount > 0;
  return takenBack ? { ...result, renameSourceCount } : result;
}

// The `update-index --index-info` records that give one row back to HEAD's state.
function headEntriesOf({ path, source, headMode, headId }: GitStagedRow): string {
  const removed = `0 ${"0".repeat(headId.length)}\t${path}\0`;
  if (headMode === NO_FILE_MODE) return removed;
  const restored = `${headMode} ${headId}\t${source ?? path}\0`;
  return source === undefined ? restored : `${removed}${restored}`;
}

async function runIndexInfo(
  ctx: RunContext,
  parts: readonly Uint8Array[],
): Promise<GitDeliveryExecutionResult> {
  const argv = ["update-index", "-z", "--index-info"];
  let totalDuration = 0;
  for (const [stepIndex, part] of parts.entries()) {
    try {
      const result = await runOne(ctx, argv, part); // NOSONAR typescript:S9382 -- the parts write one index one after the other
      totalDuration += result.durationMs;
      if (result.exitCode !== 0) return failureFromGitExit(result, totalDuration, stepIndex, argv);
    } catch (error) {
      return failureFromThrow(error, totalDuration, stepIndex);
    }
  }
  return executionResult("succeeded", totalDuration);
}

// #3902 AC2 (PR #4064 review): an unstaging reviewed against a head, base and staged tree changes the
// index only while all three still hold, checked inside the same index transaction as staging and
// again, together with the run's authority, just before the reviewed index replaces the live one.
// An index lock another Git operation holds is a `conflict`; any other thrown failure (a Git read,
// an authority lapse at the swap) propagates to the
// orchestrator's adapter boundary, which reports the step as failed; the index stays as it was.
async function execUnstage(
  ctx: RunContext,
  request: GitUnstageExecRequest,
): Promise<GitDeliveryExecutionResult> {
  if (request.verified === undefined) return execUnstageRows(ctx, request.pathspecs);
  if (!(await verifiedFactsMatch(ctx, request))) return failureFromExit(0, 0);
  // Reviewed file by file: a name that by now is also a folder would take that folder's files along.
  if (takesUnnamedEntry(await readGitStagedRows(commitReadDeps(ctx)), request.pathspecs))
    return failureFromExit(0, 0);
  if (ctx.signal.aborted || ctx.beforeIndexUpdate?.() === false) return failureFromExit(0, 0);
  try {
    const succeeded = await unstageExactFiles(
      verifiedIndexEffect(ctx, request),
      buildUnstageArgv(request),
    );
    return succeeded ? executionResult("succeeded", 0) : failureFromExit(0, 0);
  } catch (error) {
    // Only the held index lock becomes a result here; every other throw still reaches the
    // orchestrator's adapter boundary as before.
    if (isGitIndexLockHeld(error)) return failureFromExit(0, 0, "conflict");
    throw error;
  }
}

// The index effect of a verified staging or unstaging: the reviewed facts, the run's authority, and
// Git runs that may target the transaction's private index copy.
function verifiedIndexEffect(
  ctx: RunContext,
  request: Pick<GitCommitExecRequest, "verified">,
  stagedLineEndings?: GitStageLineEndings,
  reviewedIndex?: string,
): GitStageEffectContext {
  let filterDrivers: Promise<readonly string[] | undefined> | undefined;
  return {
    workspaceRoot: ctx.runDeps.workspace.root,
    fs: workspaceFsOf(ctx.runDeps),
    // A staging also re-reads the effective line-ending mode its objects were hashed under: a
    // change after the selection stops the stage before the index is promoted.
    check: async () =>
      (reviewedIndex === undefined
        ? await verifiedFactsMatch(ctx, request)
        : reviewedIndex === (await readGitIndexTreeDigest(commitReadDeps(ctx)))) &&
      (stagedLineEndings === undefined ||
        (await configuredStageLineEndings(ctx)) === stagedLineEndings),
    // Read once per staging, not once per hashed file (PR #4568 audit: Windows spawn cost).
    filterDriverNames: () => (filterDrivers ??= readStageConfig(ctx).then((c) => c?.filterDrivers)),
    onIndexCleanupFailure: (report) =>
      ctx.onCleanupIncomplete?.({
        caller: stagedLineEndings === undefined ? "unstage" : "stage",
        refLocks: 0,
        directories: 0,
        stateFiles: 0,
        quarantines: report.quarantines,
        temporaryIndex: report.temporaryIndex,
        lock: report.lock,
        descriptors: report.descriptor ? 1 : 0,
      }),
    authorized: () => !ctx.signal.aborted && ctx.beforeIndexUpdate?.() !== false,
    signal: ctx.signal,
    run: (argv, stdin, indexPath, timeoutMs, quarantine, isolatedConversion) =>
      runStageGit(ctx, objectIdLengthOf(ctx, request), {
        argv,
        stdin,
        indexPath,
        timeoutMs,
        quarantine,
        isolatedConversion,
      }),
    indexLineBreaks: (paths) => readGitIndexLineBreaks(commitReadDeps(ctx), paths),
  };
}

interface StageGitRun {
  readonly argv: readonly string[];
  readonly stdin?: Uint8Array | string | undefined;
  readonly indexPath?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly quarantine?: GitObjectQuarantine | undefined;
  readonly isolatedConversion?: readonly GitConversionAttribute[] | undefined;
}

// The object-id length of the repository a staging runs in, asked at most once and only when a
// conversion run needs the private Git directory of the right object format.
function objectIdLengthOf(
  ctx: RunContext,
  request?: Pick<GitCommitExecRequest, "verified">,
): () => Promise<40 | 64> {
  const head = request?.verified?.head;
  if (head !== undefined) return () => Promise.resolve(gitHeadObjectIdLength(head));
  let length: Promise<40 | 64> | undefined;
  return () => (length ??= readGitObjectIdLength(commitReadDeps(ctx)));
}

// One Git run of a staging or of its read-only admission and settlement. A line-ending conversion
// (`isolatedConversion`) runs in a private Git directory with every user and system configuration
// scope off: the workspace's `.gitattributes` still choose the conversion, but no `filter.<name>`
// driver can be loaded, including one defined after the operation read its configuration (#4491).
async function runStageGit(
  ctx: RunContext,
  objectIdLength: () => Promise<40 | 64>,
  run: StageGitRun,
): Promise<CommandResult> {
  const base = withObjectQuarantine(
    run.indexPath === undefined ? ctx : withIndexPath(ctx, run.indexPath),
    run.quarantine,
  );
  if (run.isolatedConversion === undefined) return runOne(base, run.argv, run.stdin, run.timeoutMs);
  return withGitConversionSandbox(
    await objectIdLength(),
    (directory) =>
      runOne(withConversionSandbox(base, directory), run.argv, run.stdin, run.timeoutMs),
    {
      attributes: gitConversionAttributesText(run.isolatedConversion),
      onCleanupFailure: ({ error }) => {
        reportConversionCleanup(ctx, error);
      },
    },
  );
}

// A leftover private conversion directory is an empty repository skeleton outside the workspace. It
// goes to the cleanup log port; without one, or when the port throws, it surfaces as a closed Node
// process warning so the loss is never silent.
function reportConversionCleanup(ctx: RunContext, error: unknown): void {
  const port = ctx.onCleanupIncomplete;
  if (port === undefined) {
    warnConversionCleanupUnreported();
    return;
  }
  try {
    port({
      caller: "stage",
      refLocks: 0,
      directories: 1,
      stateFiles: 0,
      quarantines: 0,
      temporaryIndex: false,
      lock: false,
      descriptors: 0,
      error,
    });
  } catch {
    warnConversionCleanupUnreported();
  }
}

function warnConversionCleanupUnreported(): void {
  process.emitWarning("A Git conversion directory was not removed", {
    code: "KEIKO_GIT_CONVERSION_CLEANUP_UNREPORTED",
  });
}

// Git reads the private directory as its repository (no configuration, no hooks, no index) and the
// workspace as its work tree, so the `.gitattributes` it applies are the workspace's own. The user
// and system configuration scopes and the system attributes are off for the same reason.
function withConversionSandbox(ctx: RunContext, directory: string): RunContext {
  const empty = join(directory, GIT_CONVERSION_EMPTY_CONFIG);
  return {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      policy: {
        ...ctx.runDeps.policy,
        pinnedEnv: {
          ...ctx.runDeps.policy.pinnedEnv,
          GIT_DIR: directory,
          GIT_WORK_TREE: ctx.runDeps.workspace.root,
          GIT_CONFIG_GLOBAL: empty,
          GIT_CONFIG_SYSTEM: empty,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_ATTR_NOSYSTEM: "1",
        },
      },
    },
  };
}

// Objects the run writes go to the quarantine; the live store stays readable as an alternate so an
// object that already exists is recognised and not written again.
function withObjectQuarantine(
  ctx: RunContext,
  quarantine: GitObjectQuarantine | undefined,
): RunContext {
  if (quarantine === undefined) return ctx;
  return {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      policy: {
        ...ctx.runDeps.policy,
        pinnedEnv: {
          ...ctx.runDeps.policy.pinnedEnv,
          GIT_OBJECT_DIRECTORY: quarantine.directory,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: quarantine.liveDirectory,
        },
      },
    },
  };
}

function withIndexPath(ctx: RunContext, indexPath: string): RunContext {
  return {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      policy: {
        ...ctx.runDeps.policy,
        pinnedEnv: { ...ctx.runDeps.policy.pinnedEnv, GIT_INDEX_FILE: indexPath },
      },
    },
  };
}

async function execCommit(
  ctx: RunContext,
  request: GitCommitExecRequest,
): Promise<GitDeliveryExecutionResult> {
  // Contradictory verified operands are refused before any Git process starts, the signing read
  // included; such a refusal carries no `signing` field because no signing decision was made.
  if (request.verified !== undefined && !validVerifiedOperands(request))
    return failureFromExit(0, 0);
  const read = await readCommitSigning(ctx);
  const signing = {
    signing: read.decision,
    ...(read.failure === undefined ? {} : { signingReadFailure: read.failure.readFailure }),
  };
  const sign = !UNSIGNED_SIGNING_DECISIONS.has(read.decision);
  const outcome =
    request.verified === undefined
      ? await execInteractiveCommit(ctx, request, sign)
      : await execVerifiedCommit(ctx, request, sign);
  return { ...outcome, ...signing };
}

// The decision above was made for the prepared branch. A prepared branch is committed to through
// one explicit ref update that names that branch and the HEAD the commit was built on, so a
// checkout that moves on at any point can never land the commit on another branch. A checkout
// that has no branch to bind (detached) keeps the plain commit after its checkout read.
async function execInteractiveCommit(
  ctx: RunContext,
  request: GitCommitExecRequest,
  sign: boolean,
): Promise<GitDeliveryExecutionResult> {
  const branch = ctx.preparedCheckout?.branchName;
  if (branch !== undefined) return execBoundCommit(ctx, request, sign, branch);
  const sized = await plainLaneMessageRefusal(ctx, request.message);
  if (sized !== undefined) return sized;
  const prepared = await checkoutStillPrepared(ctx).catch((error: unknown) => error);
  if (prepared === false) return reportCommitRefusal(ctx, "not-on-prepared-branch");
  if (prepared !== true) {
    reportCommitRefusal(ctx, "checkout-unreadable", prepared);
    return failureFromThrow(prepared, 0, 0);
  }
  const result = await execPlan(ctx, () => buildCommitArgv(request, sign));
  if (result.outcome !== "succeeded") return result;
  try {
    return { ...result, externalId: await readGitRevision(commitReadDeps(ctx), "HEAD") };
  } catch (error) {
    reportCommitRefusal(ctx, "revision-unreadable", error);
    return failureFromThrow(error, result.durationMs, 1);
  }
}

// A refusal writes nothing: it is one closed cause on the adapter's log port and a closed result.
function reportCommitRefusal(
  ctx: RunContext,
  cause: GitCommitRefusalCause,
  error?: unknown,
  errorCode: GitDeliveryExecutionErrorCode = "precondition-failed",
): GitDeliveryExecutionResult {
  deliverCommitRefusal(ctx, error === undefined ? { cause } : { cause, error });
  return failureFromExit(0, 0, errorCode);
}

// A log port that throws can never replace the real failure it was told about; the lost line
// surfaces as a closed Node process warning instead.
function deliverCommitRefusal(ctx: RunContext, report: GitCommitRefusedReport): void {
  try {
    ctx.onCommitRefused?.(report);
  } catch {
    process.emitWarning("Git commit refusal was not recorded", {
      code: "KEIKO_GIT_COMMIT_REFUSAL_UNREPORTED",
    });
  }
}

// The interactive commit on a prepared branch, written with Git's own plumbing: the staged tree, one
// commit object on the HEAD read here (signed when the decision says so), then ONE ref update whose
// old value is that HEAD. The branch the signing decision was made for is the branch that moves, or
// nothing does. Hooks are off for every Keiko Git process, so no hook is skipped. A commit inside a
// merge, an empty commit without `allowEmpty` and a checkout that is not on the branch are refused
// before any object is written; a failed read is a failed commit, never a pass.
async function execBoundCommit(
  ctx: RunContext,
  request: GitCommitExecRequest,
  sign: boolean,
  branch: string,
): Promise<GitDeliveryExecutionResult> {
  const progress = { refAttempted: false };
  try {
    const prepared = await prepareBoundCommit(ctx, request, branch);
    if ("outcome" in prepared) return prepared;
    const { head, message, tree } = prepared;
    const commit = await checkedObjectCommand(
      ctx,
      [
        "commit-tree",
        tree,
        ...(sign ? ["-S"] : []),
        ...(head.kind === "born" ? ["-p", head.sha] : []),
        "-F",
        "-",
      ],
      Buffer.from(message, "utf8"),
    );
    return await landBoundCommit(ctx, branch, prepared, commit, progress);
  } catch (error) {
    reportCommitRefusal(ctx, boundFailureCause(error), error);
    return failureFromVerifiedCommitError(error, progress.refAttempted);
  }
}

// The final proof and the ref update run while Git's own `index.lock` is held (the repository's index
// transaction, which never promotes anything here: `accept` is false). A person's staging, merge,
// cherry-pick or revert needs that lock to touch the index, so none can land between the proof and
// the update. Under the lock the index must still be the tree the commit was built from, no
// sequencer state may exist, and only commit state proven unchanged is removed afterwards. A lock
// someone else holds is a refusal, never a wait.
async function landBoundCommit(
  ctx: RunContext,
  branch: string,
  prepared: PreparedBoundCommit,
  commit: string,
  progress: { refAttempted: boolean },
): Promise<GitDeliveryExecutionResult> {
  try {
    return await withGitIndexTransaction(
      ctx.runDeps.workspace.root,
      (transaction) =>
        finalBoundCommit(
          ctx,
          { branch, prepared, commit },
          transaction.temporaryIndexPath,
          progress,
        ),
      () => false,
      ctx.metadataFs ?? workspaceFsOf(ctx.runDeps),
      {
        onCleanupFailure: (report) =>
          ctx.onCleanupIncomplete?.({
            caller: "commit-state",
            quarantines: report.quarantines,
            temporaryIndex: report.temporaryIndex,
            lock: report.lock,
            descriptors: report.descriptor ? 1 : 0,
            refLocks: 0,
            directories: 0,
            stateFiles: 0,
          }),
      },
    );
  } catch (error) {
    // Another Git operation holds the index (a person's Git, another Workbench on this repository):
    // a `conflict`, as for a branch ref lock someone else holds, never a broken precondition.
    if (isGitIndexLockHeld(error))
      return reportCommitRefusal(ctx, "index-locked", error, "conflict");
    throw error;
  }
}

async function finalBoundCommit(
  ctx: RunContext,
  input: {
    readonly branch: string;
    readonly prepared: PreparedBoundCommit;
    readonly commit: string;
  },
  temporaryIndexPath: string,
  progress: { refAttempted: boolean },
): Promise<GitDeliveryExecutionResult> {
  const { branch, prepared, commit } = input;
  const sequencing = await sequencerRefusal(ctx);
  if (sequencing !== undefined) return reportCommitRefusal(ctx, sequencing.cause, sequencing.error);
  const gitdir = dirname(temporaryIndexPath);
  const state = commitStateDigest(commitMetadataFs(ctx), gitdir);
  if ((await indexTreeOf(ctx, temporaryIndexPath)) !== prepared.tree)
    return reportCommitRefusal(ctx, "index-changed");
  // The authority and the checkout are the last proof before the one ref update.
  const moved = await boundCheckoutRefusal(ctx, branch, prepared.head);
  if (moved !== undefined) return reportCommitRefusal(ctx, moved);
  progress.refAttempted = true;
  return updateBoundCommitRef(ctx, branch, prepared, commit, { gitdir, digest: state });
}

// The tree of the live index as it stands under the lock: Git writes it from the private copy the
// transaction made of that index, so a person's staging or an unmerged entry is seen, never skipped.
async function indexTreeOf(
  ctx: RunContext,
  temporaryIndexPath: string,
): Promise<string | undefined> {
  try {
    return await checkedObjectCommand(withIndexPath(ctx, temporaryIndexPath), ["write-tree"]);
  } catch (error) {
    if (error instanceof GitObjectCommandFailure) return undefined;
    throw error;
  }
}

function commitMetadataFs(ctx: RunContext): WorkspaceFs {
  return ctx.metadataFs ?? workspaceFsOf(ctx.runDeps);
}

function boundFailureCause(error: unknown): GitCommitRefusalCause {
  if (error instanceof CommandTimeoutError || error instanceof CommandCancelledError)
    return "interrupted";
  return error instanceof GitObjectCommandFailure ? "git-command-failed" : "unexpected-error";
}

// The commit object is written from a bounded standard input (64 KiB) that carries the message and
// its closing line break, so the effective message (after the cleanup Git itself would apply) is at
// most this many bytes with its line break. Both interactive lanes refuse the same input.
const COMMIT_INPUT_MAX_BYTES = GIT_COMMIT_MESSAGE_MAX_BYTES + 1;

// The plain lane hands the message to `git commit`, which cleans it itself; it only has to know
// whether the effective message fits. A message that fits before any cleanup needs no process.
async function plainLaneMessageRefusal(
  ctx: RunContext,
  raw: string,
): Promise<GitDeliveryExecutionResult | undefined> {
  if (Buffer.byteLength(raw, "utf8") <= GIT_COMMIT_MESSAGE_MAX_BYTES) return undefined;
  const effective = await effectiveCommitMessage(ctx, raw);
  return typeof effective === "string" ? undefined : effective;
}

// What `git commit --message` records, made by Git itself: the cleanup mode the repository's
// effective `commit.cleanup` names, applied by `git stripspace` (`strip` also drops comment lines
// with the configured comment character), or the message unchanged for `verbatim`. `default` and
// `scissors` clean like `whitespace` for a message that is not edited. The text ends with the line
// break `git commit` completes. Returns the refusal (already reported) when it cannot be produced.
async function effectiveCommitMessage(
  ctx: RunContext,
  raw: string,
): Promise<string | GitDeliveryExecutionResult> {
  if (raw === "") return reportCommitRefusal(ctx, "empty-message");
  if (raw.includes("\0")) return reportCommitRefusal(ctx, "message-invalid");
  if (Buffer.byteLength(raw, "utf8") > COMMIT_INPUT_MAX_BYTES)
    return reportCommitRefusal(ctx, "message-too-large");
  let cleaned: CleanedMessage;
  try {
    cleaned = await cleanedByGit(ctx, raw);
  } catch (error) {
    if (cleanupFailureCause(error) === "interrupted") {
      reportCommitRefusal(ctx, "interrupted", error);
      return failureFromThrow(error, 0, 0);
    }
    return reportCommitRefusal(ctx, "cleanup-unavailable", error);
  }
  // Verbatim keeps even a blank message, as Git does; the other modes refuse one that is empty once
  // cleaned (Git aborts such a commit).
  if (cleaned.text.trim() === "" && !cleaned.verbatim)
    return reportCommitRefusal(ctx, "empty-message");
  if (Buffer.byteLength(cleaned.text, "utf8") > COMMIT_INPUT_MAX_BYTES)
    return reportCommitRefusal(ctx, "message-too-large");
  return cleaned.text;
}

function cleanupFailureCause(error: unknown): GitCommitRefusalCause {
  if (error instanceof CommandTimeoutError || error instanceof CommandCancelledError)
    return "interrupted";
  return "cleanup-unavailable";
}

type CommitCleanupMode = "whitespace" | "strip" | "verbatim";

class GitCleanupUnavailable extends Error {
  public constructor() {
    super("git-commit-cleanup-unavailable");
    this.name = "GitCleanupUnavailable";
  }
}

interface CleanedMessage {
  readonly text: string;
  readonly verbatim: boolean;
}

async function cleanedByGit(ctx: RunContext, raw: string): Promise<CleanedMessage> {
  const config = await readCommitCleanupConfig(ctx);
  // Git refuses `auto` for a message that starts a line with every candidate in every mode.
  if (config.comment === "auto") autoCommentCharacter(raw);
  if (config.mode === "verbatim")
    return { text: raw.endsWith("\n") ? raw : `${raw}\n`, verbatim: true };
  const result = await runOne(
    stripspaceContext(ctx),
    config.mode === "strip" ? stripCommentsArgv(config.comment, raw) : ["stripspace"],
    Buffer.from(raw, "utf8"),
  );
  // The output is the commit text itself: a run that was cut short or altered by a scrub is not it.
  if (result.exitCode !== 0 || result.truncated || result.outputRedacted === true)
    throw new GitCleanupUnavailable();
  return { text: result.stdout, verbatim: false };
}

// `git stripspace` resolves `auto` to `#`, while `git commit` picks the first of these characters
// that starts no line of the message; every other value is handed over explicitly, so the comment
// marker is exactly the one `git commit` would use. A multi-character marker is `core.commentString`.
const AUTO_COMMENT_CHARACTERS = "#;@!$%^&|:";

function stripCommentsArgv(comment: string, raw: string): string[] {
  const marker = comment === "auto" ? autoCommentCharacter(raw) : comment;
  const key = marker.length === 1 ? "core.commentChar" : "core.commentString";
  return ["-c", `${key}=${marker}`, "stripspace", "--strip-comments"];
}

// The character `git commit` selects for `auto`; Git itself refuses a message that starts a line
// with every candidate, and so does the lane.
function autoCommentCharacter(raw: string): string {
  const lines = raw.split("\n");
  const free = Array.from(AUTO_COMMENT_CHARACTERS).find((c) => !lines.some((l) => l.startsWith(c)));
  if (free === undefined) throw new GitCleanupUnavailable();
  return free;
}

// This one read's stdout is the value the caller needs: only credentials are scrubbed, and nothing
// is dropped for size.
function stripspaceContext(ctx: RunContext): RunContext {
  return {
    ...ctx,
    runDeps: {
      ...ctx.runDeps,
      policy: {
        ...ctx.runDeps.policy,
        outputScrub: "credentials-only",
        maxOutputBytes: Math.max(ctx.runDeps.policy.maxOutputBytes, 4 * COMMIT_INPUT_MAX_BYTES),
      },
    },
  };
}

interface CommitCleanupConfig {
  readonly mode: CommitCleanupMode;
  /** The effective comment marker: `core.commentChar` or `core.commentString`, `auto` included. */
  readonly comment: string;
}

// The effective `commit.cleanup` and comment marker, read in ONE call through the repository's own
// Git (every config scope and include; the last entry of each wins, as Git reads them). Unset is
// `default` (which cleans a message that is not edited like `whitespace`) and `#`; a value Git itself
// would reject, a failed read or a cut-short or scrubbed answer is unavailable, never a guess.
async function readCommitCleanupConfig(ctx: RunContext): Promise<CommitCleanupConfig> {
  const runDeps = { ...ctx.runDeps, commandRules: GIT_CONFIG_COMMAND_RULES };
  if (ctx.readSession !== undefined) ctx.readSession.spawnCount += 1;
  const result = await runCommand(
    {
      command: "git",
      args: [
        "config",
        "--null",
        "--get-regexp",
        String.raw`^(commit\.cleanup|core\.comment(char|string))$`,
      ],
      cwd: undefined,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    },
    runDeps,
  );
  if (result.truncated || result.outputRedacted === true) throw new GitCleanupUnavailable();
  if (result.exitCode === 1) return { mode: "whitespace", comment: "#" };
  if (result.exitCode !== 0) throw new GitCleanupUnavailable();
  let mode = "default";
  let comment = "#";
  for (const entry of result.stdout.split("\0").filter((e) => e !== "")) {
    const split = entry.indexOf("\n");
    const key = split < 0 ? entry : entry.slice(0, split);
    const value = split < 0 ? "" : entry.slice(split + 1);
    if (key === "commit.cleanup") mode = value;
    else comment = value;
  }
  return { mode: cleanupModeOf(mode), comment: validCommentMarker(comment) };
}

function cleanupModeOf(value: string): CommitCleanupMode {
  switch (value) {
    case "default":
    case "whitespace":
    case "scissors":
      return "whitespace";
    case "strip":
      return "strip";
    case "verbatim":
      return "verbatim";
    default:
      throw new GitCleanupUnavailable();
  }
}

// Git refuses an empty marker and one with a line break; the lane never guesses at either.
function validCommentMarker(value: string): string {
  if (value === "" || /[\r\n\0]/u.test(value)) throw new GitCleanupUnavailable();
  return value;
}

interface PreparedBoundCommit {
  readonly head: GitHeadState;
  readonly message: string;
  readonly tree: string;
}

// Everything that can refuse the commit before an object is written, each with its own cause; the
// result is the refusal, or the facts the commit is built from.
async function prepareBoundCommit(
  ctx: RunContext,
  request: GitCommitExecRequest,
  branch: string,
): Promise<PreparedBoundCommit | GitDeliveryExecutionResult> {
  const bound = await boundCommitHead(ctx, branch);
  if ("outcome" in bound) return bound;
  const message = await effectiveCommitMessage(ctx, request.message);
  if (typeof message !== "string") return message;
  const tree = await checkedObjectCommand(ctx, ["write-tree"]);
  if (!request.allowEmpty && (await commitsNothing(ctx, bound.head, tree)))
    return reportCommitRefusal(ctx, "nothing-to-commit");
  return { head: bound.head, message, tree };
}

// The HEAD a bound commit builds on, or the refusal (already reported with its one closed cause) when
// it cannot be bound to the prepared branch. A state that cannot be read is refused like one that is
// there, and keeps its error.
async function boundCommitHead(
  ctx: RunContext,
  branch: string,
): Promise<{ readonly head: GitHeadState } | GitDeliveryExecutionResult> {
  const moved = await boundCheckoutRefusal(ctx, branch);
  if (moved !== undefined) return reportCommitRefusal(ctx, moved);
  // A merge, cherry-pick or revert in progress has state this commit does not bind.
  const sequencing = await sequencerRefusal(ctx);
  if (sequencing !== undefined) return reportCommitRefusal(ctx, sequencing.cause, sequencing.error);
  return { head: await readGitHeadState(commitReadDeps(ctx)) };
}

// The sequencer state of the repository as a refusal: in progress, or not readable (kept with its
// error: an unreadable state is refused like one that is there).
async function sequencerRefusal(
  ctx: RunContext,
): Promise<{ readonly cause: GitCommitRefusalCause; readonly error?: unknown } | undefined> {
  try {
    const sequencing = await gitSequencerOperationInProgress(
      ctx.runDeps.workspace.root,
      commitMetadataFs(ctx),
    );
    return sequencing ? { cause: "sequencer-in-progress" } : undefined;
  } catch (error) {
    return { cause: "sequencer-unreadable", error };
  }
}

// The checkout must be on the prepared branch and the run still authorized. The read right before
// the ref update of a born branch is one `for-each-ref` that also tells whether the destination is a
// symbolic ref; an unborn branch has no ref to read, and Git refuses a dangling symref by itself.
async function boundCheckoutRefusal(
  ctx: RunContext,
  branch: string,
  final?: GitHeadState,
): Promise<GitCommitRefusalCause | undefined> {
  const deps = commitReadDeps(ctx);
  if (final?.kind === "born") {
    const facts = await readGitBranchRefFacts(deps, branch);
    if (facts.symbolic) return "ref-symbolic";
    if (!facts.head) return "not-on-prepared-branch";
  } else if ((await readGitCheckoutBranch(deps)) !== branch) return "not-on-prepared-branch";
  return commitEffectAuthorized(ctx) ? undefined : "authority-lapsed";
}

async function commitsNothing(ctx: RunContext, head: GitHeadState, tree: string): Promise<boolean> {
  const deps = commitReadDeps(ctx);
  const current =
    head.kind === "born"
      ? (await readGitCommitIdentity(deps, head.sha)).treeDigest
      : await readGitTreeDigest(
          deps,
          await checkedObjectCommand(ctx, ["hash-object", "-t", "tree", "--stdin"], ""),
        );
  return (await readGitTreeDigest(deps, tree)) === current;
}

// The reflog entry `git commit` writes: its subject is the first line of the cleaned message, and
// the root commit of an unborn branch says so. Capped so the argument stays far below the
// command-line limit of the smallest platform; a first line that long is not a subject.
const REFLOG_SUBJECT_MAX_CODE_POINTS = 1_024;

function commitReflogMessage(head: GitHeadState, message: string): string {
  const subject = Array.from(message.split("\n")[0] ?? "")
    .slice(0, REFLOG_SUBJECT_MAX_CODE_POINTS)
    .join("");
  return `commit${head.kind === "born" ? "" : " (initial)"}: ${subject}`;
}

async function updateBoundCommitRef(
  ctx: RunContext,
  branch: string,
  prepared: PreparedBoundCommit,
  commit: string,
  proof: CommitStateProof,
): Promise<GitDeliveryExecutionResult> {
  const { head, message } = prepared;
  const oldValue = head.kind === "born" ? head.sha : gitZeroObjectId(head.objectIdLength);
  const result = await runOne(
    ctx,
    ["update-ref", "--no-deref", "-m", commitReflogMessage(head, message), "--stdin"],
    `start\nupdate refs/heads/${branch} ${commit} ${oldValue}\nprepare\ncommit\n`,
  );
  let landedAfterFailure = false;
  if (result.exitCode !== 0) {
    const failed = await classifyRefUpdateFailure(ctx, branch, head, commit);
    if (failed !== undefined) return failed;
    landedAfterFailure = true;
  }
  await removeProvenCommitState(ctx, proof);
  // The success carries a closed note, so a late Git error is never invisible to the person.
  return executionResult("succeeded", result.durationMs, {
    externalId: commit,
    ...(landedAfterFailure ? { completionNote: "recorded-despite-late-error" as const } : {}),
  });
}

// `update-ref` follows a symref by default, and with an expected old value it only verifies the
// resolved value, so every final update runs with `--no-deref` (it can never move a symref's target),
// and a symbolic destination is refused from the reads the lane already makes right before the update
// (the branch read of a born commit) and after a failed update (the re-read of the tip).
// A non-zero `update-ref` is a conflict only when the branch really is not at the value the commit
// was built on; a held ref lock or any other Git failure leaves it there and is a plain failure of
// the command (its exit class only, never its text), as the plain lane reports it.
//
// A branch that already names the commit just written means the update landed although the command
// reported failure (a late failure after the ref was written): the commit exists on the branch and a
// retry would duplicate it, so it is a success (`undefined`), and the late failure is recorded as the
// closed cause `landed-after-failure` rather than hidden.
async function classifyRefUpdateFailure(
  ctx: RunContext,
  branch: string,
  head: GitHeadState,
  commit: string,
): Promise<GitDeliveryExecutionResult | undefined> {
  const facts = await readGitBranchRefFacts(commitReadDeps(ctx), branch);
  if (facts.symbolic) return reportCommitRefusal(ctx, "ref-symbolic");
  const tip = facts.tip;
  if (tip === commit) {
    reportCommitRefusal(ctx, "landed-after-failure");
    return undefined;
  }
  const expected = head.kind === "born" ? head.sha : undefined;
  if (tip !== expected) return reportCommitRefusal(ctx, "ref-moved", undefined, "conflict");
  return reportCommitRefusal(ctx, "git-command-failed");
}

// A successful `git commit` removes the merge and squash message state it consumed. The state is
// removed only when it is still exactly what the final proof read under the index lock and no merge,
// cherry-pick or revert has begun since: a message a person's own operation wrote is never ours to
// delete. Anything unproven stays and is reported through the cleanup port, never as a failed commit.
interface CommitStateProof {
  readonly gitdir: string;
  readonly digest: string;
}

const COMMIT_STATE_FILES = ["MERGE_MSG", "MERGE_MODE", "SQUASH_MSG"] as const;

// One digest of the presence and bytes of every commit-state file. Only a missing file is "absent";
// any other read error propagates, so an unreadable state is never proved unchanged.
function commitStateDigest(fs: WorkspaceFs, gitdir: string): string {
  const hash = createHash("sha256");
  for (const name of COMMIT_STATE_FILES) {
    let content: string | undefined;
    try {
      content = fs.readFileUtf8(join(gitdir, name));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    const state = content === undefined ? "absent" : `present\0${content}`;
    hash.update(`${name}\0${state}\0`);
  }
  return hash.digest("hex");
}

async function removeProvenCommitState(ctx: RunContext, proof: CommitStateProof): Promise<void> {
  try {
    const unchanged = commitStateDigest(commitMetadataFs(ctx), proof.gitdir) === proof.digest;
    const sequencing = unchanged ? await sequencerRefusal(ctx) : undefined;
    if (unchanged && sequencing === undefined) {
      await removeCommitState(ctx);
      return;
    }
    reportCommitStateLeft(ctx, 1, sequencing?.error);
  } catch (error) {
    reportCommitStateLeft(ctx, 1, error);
  }
}

async function removeCommitState(ctx: RunContext): Promise<void> {
  try {
    const stayed = await removeGitCommitState(
      ctx.runDeps.workspace.root,
      ctx.metadataFs ?? workspaceFsOf(ctx.runDeps),
      ctx.removePath,
    );
    if (stayed > 0) reportCommitStateLeft(ctx, stayed);
  } catch (error) {
    // The state of the repository could not even be examined: one unit stayed unproven, and the
    // report carries the error for the log port's structured failure fields.
    reportCommitStateLeft(ctx, 1, error);
  }
}

function reportCommitStateLeft(ctx: RunContext, stateFiles: number, error?: unknown): void {
  ctx.onCleanupIncomplete?.({
    ...(error === undefined ? {} : { error }),
    caller: "commit-state",
    quarantines: 0,
    temporaryIndex: false,
    lock: false,
    descriptors: 0,
    refLocks: 0,
    directories: 0,
    stateFiles,
  });
}

// The decisions that commit exactly as Git would, with neither `--gpg-sign` nor `--no-gpg-sign`.
const UNSIGNED_SIGNING_DECISIONS: ReadonlySet<GitCommitSigningDecision> = new Set([
  "not-configured",
  "not-configured-protection-unavailable",
]);

async function checkoutStillPrepared(ctx: RunContext): Promise<boolean> {
  if (ctx.preparedCheckout === undefined) return true;
  return (await readGitCheckoutBranch(commitReadDeps(ctx))) === ctx.preparedCheckout.branchName;
}

interface CommitSigningRead {
  readonly decision: GitCommitSigningDecision;
  readonly failure?: GitCommitSigningReadFailureReport;
}

class GitSigningReadError extends Error {
  public readonly readFailure: GitCommitSigningReadFailure;

  public constructor(readFailure: GitCommitSigningReadFailure) {
    super(`git-signing-read-${readFailure}`);
    this.name = "GitSigningReadError";
    this.readFailure = readFailure;
  }
}

function failedSigningRead(
  readFailure: GitCommitSigningReadFailure,
  error: unknown = new GitSigningReadError(readFailure),
): CommitSigningRead {
  return { decision: "unknown-fail-closed", failure: { readFailure, error } };
}

// The signing decision (ADR-0006). Git's effective `commit.gpgsign` read as a Git boolean through
// the identity lane the commit itself runs in (system, global, repository and included scopes):
// true signs; unset or false means the person has not asked for signing, so the commit is made
// exactly as Git would make it, unless the trusted branch-protection verdict for the target branch
// requires signatures, which signs it too. A failed, cut-short or malformed read fails closed toward
// the strict behaviour: the commit attempts to sign, so any failure stays a visible
// `signature-failed`, and the cause is reported through the injected port.
async function readCommitSigning(ctx: RunContext): Promise<CommitSigningRead> {
  const configured = await readConfiguredCommitSigning(ctx);
  if (configured.failure !== undefined) ctx.onSigningReadFailure?.(configured.failure);
  if (configured.decision !== "not-configured") return configured;
  const protection = await ctx.signingRequiredByBranchProtection?.();
  if (protection === true) return { decision: "required-by-branch-protection" };
  return protection === "unavailable"
    ? { decision: "not-configured-protection-unavailable" }
    : configured;
}

function readConfiguredCommitSigning(ctx: RunContext): Promise<CommitSigningRead> {
  const runDeps = { ...ctx.runDeps, commandRules: GIT_CONFIG_COMMAND_RULES };
  if (ctx.readSession !== undefined) ctx.readSession.spawnCount += 1;
  // A read that throws (spawn failure, denial, timeout, cancellation) is not swallowed: its closed
  // class and the error itself travel with the decision to the injected port, and the commit that
  // follows attempts to sign (a cancellation is reported by that commit as an abort).
  return runCommand(
    {
      command: "git",
      args: ["config", "--type=bool", "--get", "commit.gpgsign"],
      cwd: undefined,
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
    },
    runDeps,
  ).then(commitSigningOfConfigRead, signingReadRejected);
}

function signingReadRejected(error: unknown): CommitSigningRead {
  if (error instanceof CommandTimeoutError) return failedSigningRead("timeout", error);
  if (error instanceof CommandCancelledError) return failedSigningRead("cancelled", error);
  if (error instanceof CommandDeniedError) return failedSigningRead("denied", error);
  return failedSigningRead("spawn", error);
}

const MALFORMED_CONFIG_PATTERN = /bad (?:boolean )?config (?:value|line)|bad numeric config/iu;

function commitSigningOfConfigRead(result: CommandResult): CommitSigningRead {
  if (result.truncated) return failedSigningRead("truncated");
  if (result.exitCode === 1) return { decision: "not-configured" };
  if (result.exitCode !== 0) {
    return failedSigningRead(MALFORMED_CONFIG_PATTERN.test(result.stderr) ? "malformed" : "exit");
  }
  const value = result.stdout.trim();
  if (value === "true") return { decision: "configured" };
  return value === "false" ? { decision: "not-configured" } : failedSigningRead("malformed");
}

// The kernel's own reads of the index, HEAD and refs: the run's command output allowance (256 KiB by
// default) bounds a Git command's output, not Keiko's metadata, so a verified stage or commit in a
// repository of a few thousand files no longer fails after its approval.
function commitReadDeps(
  ctx: RunContext,
): import("./git-worktree-snapshot-node.js").NodeGitWorktreeReaderDeps {
  const { policy } = ctx.runDeps;
  return {
    ...ctx.runDeps,
    policy: {
      ...policy,
      maxOutputBytes: Math.max(policy.maxOutputBytes, GIT_METADATA_READ_MAX_BYTES),
    },
    signal: ctx.signal,
    timeoutMs: ctx.timeoutMs,
    readSession: ctx.readSession,
  };
}

type VerifiedCommitExecRequest = GitCommitExecRequest & {
  readonly verified: NonNullable<GitCommitExecRequest["verified"]>;
};

function validRevisionState(state: GitHeadState): boolean {
  if (state.kind === "born") return /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(state.sha);
  return isSafeGitRefName(state.branch);
}

function validVerifiedOperands(
  request: GitCommitExecRequest,
): request is VerifiedCommitExecRequest {
  const v = request.verified;
  if (v === undefined) return false;
  return [
    validRevisionState(v.head),
    validRevisionState(v.base),
    // An unborn head is the branch being committed to. An unborn base is the base the run names:
    // the same branch, or the protected branch a task branch was cut from, which stays unborn
    // while the task branch gains commits (#4491).
    v.head.kind === "born" || v.head.branch === v.branchName,
    v.base.kind === "born" || v.base.branch === v.baseRef,
    /^[a-f0-9]{64}$/u.test(v.stagedTreeDigest),
    isSafeGitRefName(v.branchName),
    isSafeGitRefName(v.baseRef),
    request.message.length > 0,
    !request.message.includes("\0"),
  ].every(Boolean);
}

class GitObjectCommandFailure extends Error {
  public readonly result: CommandResult;
  public readonly argv: readonly string[];

  public constructor(result: CommandResult, argv: readonly string[]) {
    super("git-object-command-failed");
    this.name = "GitObjectCommandFailure";
    this.result = result;
    this.argv = argv;
  }
}

async function verifiedFactsMatch(
  ctx: RunContext,
  request: Pick<GitCommitExecRequest, "verified">,
  onSymbolic?: () => void,
): Promise<boolean> {
  const expected = request.verified;
  if (expected === undefined || ctx.signal.aborted || ctx.beforeCommitRefUpdate?.() === false)
    return false;
  const deps = commitReadDeps(ctx);
  // A head that was unborn and is born now (or the reverse) is drift like any moved head: the
  // comparison is on the whole state, branch included.
  const head = await readGitHeadState(deps);
  const branch =
    head.kind === "unborn"
      ? head.branch
      : await bornBranchName(deps, expected.branchName, onSymbolic);
  const indexDigest = await readGitIndexTreeDigest(deps);
  // The review-time fact is the record: a base that was never born then may still be absent now.
  const base = await readGitBaseState(
    deps,
    expected.baseRef,
    head,
    expected.base.kind === "unborn",
  );
  return (
    sameGitHeadState(head, expected.head) &&
    branch === expected.branchName &&
    indexDigest === expected.stagedTreeDigest &&
    sameGitHeadState(base, expected.base)
  );
}

// The branch a born HEAD is on, as the comparison with the reviewed branch needs it. One
// `for-each-ref` of the reviewed branch answers whether HEAD resolves to it (then it is that branch)
// and whether it is a symbolic ref, which a commit never moves (`onSymbolic` reports it).
async function bornBranchName(
  deps: NodeGitWorktreeReaderDeps,
  reviewed: string,
  onSymbolic: (() => void) | undefined,
): Promise<string | undefined> {
  const facts = await readGitBranchRefFacts(deps, reviewed);
  if (facts.symbolic) onSymbolic?.();
  return facts.present && facts.head && !facts.symbolic ? reviewed : undefined;
}

async function checkedObjectCommand(
  ctx: RunContext,
  argv: readonly string[],
  stdin?: string | Uint8Array,
): Promise<string> {
  const result = await runOne(ctx, argv, stdin);
  const objectId = result.stdout.trim();
  if (
    result.exitCode !== 0 ||
    result.truncated ||
    !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(objectId)
  ) {
    throw new GitObjectCommandFailure(result, argv);
  }
  return objectId;
}

interface PreparedVerifiedCommit {
  readonly baseRef: string;
  readonly head: string;
}

async function prepareVerifiedCommit(
  ctx: RunContext,
  request: VerifiedCommitExecRequest,
  sign: boolean,
): Promise<PreparedVerifiedCommit | undefined> {
  if (!(await verifiedFactsMatch(ctx, request, symbolicRefusal(ctx)))) return undefined;
  const tree = await checkedObjectCommand(ctx, ["write-tree"]);
  const deps = commitReadDeps(ctx);
  // An unborn base has no ref to resolve yet; its full name is the branch's own.
  const baseRef =
    request.verified.base.kind === "unborn"
      ? `refs/heads/${request.verified.base.branch}`
      : await readGitFullRef(deps, request.verified.baseRef);
  if ((await readGitTreeDigest(deps, tree)) !== request.verified.stagedTreeDigest) return undefined;
  // The first commit of an unborn branch is a root commit: no parent.
  const parent = request.verified.head.kind === "born" ? ["-p", request.verified.head.sha] : [];
  const head = await checkedObjectCommand(ctx, [
    "commit-tree",
    tree,
    ...(sign ? ["-S"] : []),
    ...parent,
    "-m",
    request.message,
  ]);
  if (!(await createdCommitMatches(ctx, request, head))) return undefined;
  if (!(await verifiedEffectReady(ctx, request))) return undefined;
  return { baseRef, head };
}

// Git refuses a transaction that names one ref twice ("multiple updates for ref"). A branch that is
// its own base (a human's local checkout of the task branch, #3907) is therefore guarded by the
// update's own old value alone, which is only sound while the verified base and head agree.
function verifiedCommitRefTransaction(
  verified: VerifiedCommitExecRequest["verified"],
  prepared: PreparedVerifiedCommit,
): string | undefined {
  const branchRef = `refs/heads/${verified.branchName}`;
  // An unborn branch is created with the all-zero old value, so a branch that appeared since the
  // review fails the compare-and-swap instead of being overwritten.
  const update =
    verified.head.kind === "born"
      ? `update ${branchRef} ${prepared.head} ${verified.head.sha}\n`
      : `update ${branchRef} ${prepared.head} ${gitZeroObjectId(verified.head.objectIdLength)}\n`;
  if (prepared.baseRef !== branchRef) {
    // An unborn base (the protected branch a task branch was cut from, #4491) must still not exist.
    return `start\nverify ${prepared.baseRef} ${gitHeadStateObjectId(verified.base)}\n${update}prepare\ncommit\n`;
  }
  return sameGitHeadState(verified.base, verified.head)
    ? `start\n${update}prepare\ncommit\n`
    : undefined;
}

async function updateVerifiedCommitRef(
  ctx: RunContext,
  request: VerifiedCommitExecRequest,
  prepared: PreparedVerifiedCommit,
): Promise<GitDeliveryExecutionResult> {
  const transaction = verifiedCommitRefTransaction(request.verified, prepared);
  if (transaction === undefined) return failureFromExit(0, 0);
  const result = await runOne(ctx, ["update-ref", "--no-deref", "--stdin"], transaction);
  if (result.exitCode !== 0) return failureFromExit(result.durationMs, 0);
  return executionResult("succeeded", result.durationMs, { externalId: prepared.head });
}

function failureFromVerifiedCommitError(
  error: unknown,
  refAttempted: boolean,
): GitDeliveryExecutionResult {
  if (error instanceof GitObjectCommandFailure) {
    return failureFromGitExit(
      error.result,
      error.result.durationMs,
      refAttempted ? 1 : 0,
      error.argv,
    );
  }
  return failureFromThrow(error, 0, refAttempted ? 1 : 0);
}

async function execVerifiedCommit(
  ctx: RunContext,
  request: GitCommitExecRequest,
  sign: boolean,
): Promise<GitDeliveryExecutionResult> {
  if (!validVerifiedOperands(request)) return failureFromExit(0, 0);
  let refAttempted = false;
  try {
    const prepared = await prepareVerifiedCommit(ctx, request, sign);
    if (prepared === undefined) return failureFromExit(0, 0);
    refAttempted = true;
    return await updateVerifiedCommitRef(ctx, request, prepared);
  } catch (error) {
    return failureFromVerifiedCommitError(error, refAttempted);
  }
}

function symbolicRefusal(ctx: RunContext): () => void {
  return () => {
    reportCommitRefusal(ctx, "ref-symbolic");
  };
}

async function verifiedEffectReady(
  ctx: RunContext,
  request: GitCommitExecRequest,
): Promise<boolean> {
  return (
    (await verifiedFactsMatch(ctx, request, symbolicRefusal(ctx))) && commitEffectAuthorized(ctx)
  );
}

function commitEffectAuthorized(ctx: RunContext): boolean {
  return !ctx.signal.aborted && ctx.beforeCommitRefUpdate?.() !== false;
}

async function createdCommitMatches(
  ctx: RunContext,
  request: GitCommitExecRequest,
  head: string,
): Promise<boolean> {
  const expected = request.verified;
  if (expected === undefined) return false;
  const actual = await readGitCommitIdentity(commitReadDeps(ctx), head);
  // Exactly the reviewed parent: one for a born head, none for the root commit of an unborn one.
  const parents = expected.head.kind === "born" ? [expected.head.sha] : [];
  return (
    actual.parentShas.length === parents.length &&
    actual.parentShas.every((sha, index) => sha === parents[index]) &&
    actual.treeDigest === expected.stagedTreeDigest &&
    actual.messageDigest === gitCommitMessageDigest(request.message)
  );
}

// A branch from an unborn HEAD re-points HEAD instead of branching from a commit. The unborn state
// and the absence of the new branch are proved again right before the write, while Git's own lock on
// the old and the new branch is held: a commit or branch another process creates meanwhile fails on
// that lock instead of being switched away from or onto. A state that cannot be proved, or a lock
// that cannot be taken, writes nothing.
async function execUnbornBranch(
  ctx: RunContext,
  req: GitBranchCreateExecRequest,
): Promise<GitDeliveryExecutionResult> {
  const fromBranch = req.fromUnbornBranch;
  if (fromBranch === undefined) return failureFromExit(0, 0);
  try {
    return await withGitBranchRefLocks(
      ctx.runDeps.workspace.root,
      [fromBranch, req.branchName],
      async () => {
        const deps = commitReadDeps(ctx);
        const head = await readGitHeadState(deps);
        if (head.kind !== "unborn" || head.branch !== fromBranch) return failureFromExit(0, 0);
        const snapshot = await readGitWorktreeSnapshot(deps);
        if (snapshot.existingLocalBranchNames.includes(req.branchName))
          return failureFromExit(0, 0);
        return await repointUnbornHead(ctx, fromBranch, req);
      },
      ctx.metadataFs ?? workspaceFsOf(ctx.runDeps),
      branchLockCleanupOptions(ctx),
    );
  } catch (error) {
    return failureFromUnbornBranchThrow(error);
  }
}

// The cleanup of the branch ref locks and of HEAD.lock reaches the adapter's cleanup port.
function branchLockCleanupOptions(ctx: RunContext): GitCleanupOptions<GitRefLockCleanupReport> {
  return {
    ...(ctx.removePath === undefined ? {} : { removePath: ctx.removePath }),
    onCleanupFailure: (report) =>
      ctx.onCleanupIncomplete?.({
        caller: "branch-ref-lock",
        quarantines: 0,
        temporaryIndex: false,
        lock: false,
        stateFiles: 0,
        ...report,
      }),
  };
}

// HEAD is re-pointed under Git's own HEAD.lock with the expected old symbolic value checked while
// the lock is held, so an ordinary checkout of another branch between the proof and this write is
// refused instead of overwritten (the branch ref locks do not cover HEAD itself). The live authority
// is re-proved immediately before the write; a name Git would not accept writes nothing.
async function repointUnbornHead(
  ctx: RunContext,
  fromBranch: string,
  req: GitBranchCreateExecRequest,
): Promise<GitDeliveryExecutionResult> {
  if (!isSafeGitRefName(req.branchName) || !commitEffectAuthorized(ctx))
    return failureFromExit(0, 0);
  const startedAtMs = ctx.runDeps.now();
  await repointSymbolicHead(
    ctx.runDeps.workspace.root,
    fromBranch,
    req.branchName,
    ctx.metadataFs ?? workspaceFsOf(ctx.runDeps),
    // The live authority is asked again after the metadata is resolved, after the old value is
    // proved and immediately before the publication: a Stop during any await writes nothing.
    { ...branchLockCleanupOptions(ctx), authorize: () => commitEffectAuthorized(ctx) },
  );
  return executionResult("succeeded", ctx.runDeps.now() - startedAtMs);
}

// Nothing was written when the lock or a state read throws. A branch ref lock another process holds
// is a `conflict`; a lock that cannot be created or a state that cannot be read or proved is
// `precondition-failed`; a timeout or cancellation keeps its own closed result; any other throw
// (a denied command, an argv fault) is an internal error, never a statement about the repository.
export function failureFromUnbornBranchThrow(error: unknown): GitDeliveryExecutionResult {
  if (error instanceof CommandTimeoutError || error instanceof CommandCancelledError)
    return failureFromThrow(error, 0, 0);
  const message = error instanceof Error ? error.message : undefined;
  // The run's authority lapsed (a Stop) while HEAD was being re-pointed: nothing was written.
  if (message === GIT_HEAD_AUTHORITY_LAPSED) return executionResult("aborted", 0);
  if (message === GIT_REF_LOCK_HELD || message === GIT_HEAD_CHANGED)
    return failureFromExit(0, 0, "conflict");
  const unproven = error instanceof GitWorktreeReadFailure || message === GIT_REF_LOCK_UNAVAILABLE;
  return unproven ? failureFromExit(0, 0, "precondition-failed") : failureFromThrow(error, 0, 0);
}

function execBranchCreate(
  ctx: RunContext,
  req: GitBranchCreateExecRequest,
): Promise<GitDeliveryExecutionResult> {
  return req.fromUnbornBranch === undefined
    ? execPlan(ctx, () => buildBranchCreateArgv(req))
    : execUnbornBranch(ctx, req);
}

// Builds the argv plan, then runs it. A builder throw (invalid operand) is an internal error that
// never reaches a spawn.
async function execPlan(
  ctx: RunContext,
  build: () => GitMutationArgvPlan,
): Promise<GitDeliveryExecutionResult> {
  let plan: GitMutationArgvPlan;
  try {
    plan = build();
  } catch {
    return executionResult("failed", 0, { errorCode: "internal-error" });
  }
  return runPlan(ctx, plan);
}

// The equivalent of the `--no-lazy-fetch --no-replace-objects` CLI flags this lane used to prepend
// to every argv (git's own docs: each flag "is equivalent to setting the GIT_NO_(LAZY_FETCH|
// REPLACE_OBJECTS) environment variable"). Pinned once here rather than per call site so `runOne`
// need only decide WHETHER the guard can be trusted (`ensureGitLazyFetchGuardSupported`), not build
// it into every argv.
function immutableMutationPolicy(policy: SandboxPolicy): SandboxPolicy {
  return {
    ...policy,
    pinnedEnv: {
      ...policy.pinnedEnv,
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_NO_LAZY_FETCH: "1",
    },
  };
}

function buildRunContext(deps: NodeGitMutationAdapterDeps): RunContext {
  return {
    runDeps: {
      workspace: deps.workspace,
      policy: immutableMutationPolicy(deps.policy ?? GOVERNED_GIT_IDENTITY_SANDBOX_POLICY),
      commandRules: GIT_MUTATION_COMMAND_RULES,
      spawn: deps.spawn ?? nodeSpawnFn,
      processEnv: deps.processEnv ?? process.env,
      now: deps.now ?? Date.now,
      ...(deps.resolveExecutable !== undefined
        ? { resolveExecutable: deps.resolveExecutable }
        : {}),
      ...(deps.home !== undefined ? { home: deps.home } : {}),
      ...(deps.onTerminated !== undefined ? { onTerminated: deps.onTerminated } : {}),
    },
    signal: deps.signal ?? new AbortController().signal,
    timeoutMs: deps.timeoutMs,
    beforeCommitRefUpdate: deps.beforeCommitRefUpdate,
    beforeIndexUpdate: deps.beforeIndexUpdate,
    preparedCheckout: deps.preparedCheckout,
    metadataFs: deps.metadataFs,
    readSession: deps.readSession,
    signingRequiredByBranchProtection: deps.signingRequiredByBranchProtection,
    onSigningReadFailure: deps.onSigningReadFailure,
    onCleanupIncomplete: deps.onCleanupIncomplete,
    onCommitRefused: deps.onCommitRefused,
    removePath: deps.removePath,
  };
}

/**
 * What a verified staging of `paths` can do: `supported`, or the one closed cause it refuses for
 * (the first found, in the order configuration, filter driver, attribute rule, file content).
 */
export type GitStageSupport = "supported" | CodingRuntimeGitStageCause;

export async function readGitStageSupport(
  deps: NodeGitMutationAdapterDeps,
  paths: readonly string[],
  fs?: WorkspaceFs,
): Promise<GitStageSupport> {
  const ctx = buildRunContext(deps);
  // One configuration read for the whole admission; a driver that cannot be neutralized refuses
  // here as an unsupported transformation instead of failing a hash (PR #4568 audit).
  const config = await readStageConfig(ctx);
  if (config === undefined) return "config-unsupported";
  if (!filterDriversOverridable(config.filterDrivers)) return "filter-driver";
  const { lineEndings, filterDrivers } = config;
  const effect: GitStageEffectContext = {
    workspaceRoot: deps.workspace.root,
    fs: fs ?? workspaceFsOf(ctx.runDeps),
    authorized: () => !ctx.signal.aborted,
    check: () => Promise.resolve(!ctx.signal.aborted),
    filterDriverNames: () => Promise.resolve(filterDrivers),
    signal: ctx.signal,
    run: (argv, stdin, indexPath, timeoutMs, quarantine, isolatedConversion) =>
      runStageGit(ctx, objectIdLengthOf(ctx), {
        argv,
        stdin,
        indexPath,
        timeoutMs,
        quarantine,
        isolatedConversion,
      }),
    indexLineBreaks: (paths) => readGitIndexLineBreaks(commitReadDeps(ctx), paths),
  };
  const attribute = await gitStageAttributeRefusal(effect, paths);
  if (attribute !== undefined) return attribute;
  return (await gitStageFilesSupported(effect, paths, lineEndings))
    ? "supported"
    : "content-conversion";
}

/**
 * The raw reader's staged-object port (#4491): what Git's staging would store for a file's bytes,
 * computed by the very conversion the verified staging uses (`gitStagedObjectIdOf`), under the same
 * governed lane, effective `core.autocrlf` and filter-driver neutralisation. It writes no object and
 * never touches the index, so "staged as X" and "the working tree reads as X" agree.
 */
export function createGitStagedObjectIdPort(
  deps: NodeGitWorktreeReaderDeps,
): GitStagedObjectIdPort {
  const ctx = buildRunContext({ ...deps, policy: deps.policy });
  return async (files, stats) => {
    const objectLength = objectIdLengthOf(ctx);
    const config = await readStageConfig(ctx);
    if (config === undefined) return "config-unreadable";
    const effect: GitStageEffectContext = {
      workspaceRoot: deps.workspace.root,
      fs: workspaceFsOf(ctx.runDeps),
      authorized: () => !ctx.signal.aborted,
      check: () => Promise.resolve(!ctx.signal.aborted),
      filterDriverNames: () => Promise.resolve(config.filterDrivers),
      signal: ctx.signal,
      run: (argv, stdin, _indexPath, timeoutMs, _quarantine, isolatedConversion) => {
        if (!gitStagedObjectPortArgvAllowed(argv)) throw new Error("git-staged-object-port-denied");
        return runStageGit(ctx, objectLength, { argv, stdin, timeoutMs, isolatedConversion });
      },
      indexLineBreaks: (paths) => readGitIndexLineBreaks(commitReadDeps(ctx), paths),
    };
    return gitStagedObjectIdOf(effect, config.lineEndings, files, stats);
  };
}

/**
 * The adapter's operations each run in a Git read session of their own unless the caller scopes one
 * (`deps.readSession`, a caller that owns one logical operation): the promisor probe that guards
 * every governed Git process runs once per operation instead of once per process, and the session
 * ends with the operation, so an earlier verdict never authorizes a later, riskier one (#4491).
 */
export function createNodeGitMutationAdapter(
  deps: NodeGitMutationAdapterDeps,
): GitLocalMutationAdapter {
  // Every operation starts here, whichever lane runs it: Git's own process and Keiko's index
  // transaction both refuse a checkout whose lock a crashed Keiko left.
  const scoped = (branches: readonly string[] = []): RunContext => {
    const fs = deps.metadataFs ?? workspaceFsOf(deps);
    const lockCount = releaseAbandonedGitLocks(deps.workspace.root, { fs, branches });
    if (lockCount > 0) deps.onAbandonedLocksReleased?.(lockCount);
    return buildRunContext({ ...deps, readSession: deps.readSession ?? createGitReadSession() });
  };
  return {
    createBranch: (req) => execBranchCreate(scoped([req.branchName]), req),
    switchBranch: (req) => execPlan(scoped(), () => buildBranchSwitchArgv(req)),
    stage: (req) => execStage(scoped(), req),
    unstage: (req) => execUnstage(scoped(), req),
    commit: (req) => execCommit(scoped(), req),
    abort: (req) => execPlan(scoped(), () => buildAbortArgv(req)),
    recover: (req) => execPlan(scoped(), () => buildRecoveryArgv(req)),
  };
}

// The read-only worktree snapshot reader (Issue #475) carries the same Node spawn effect as this
// adapter, so it is exposed on the SAME `./internal/git-mutation` subpath rather than the pure barrel.
// Its inspection allowlist is structurally separate from the mutation rules.
export {
  GIT_WORKTREE_READ_COMMAND_RULES,
  GitWorktreeReadError,
  GitLazyFetchGuardUnsupportedError,
  GitProbeFailedError,
  readGitRemoteUrl,
  readGitPushRemoteUrls,
  readGitFetchRemoteUrl,
  readGitLocalPushStepPaths,
  readGitRemoteAliases,
  readGitIndexTreeDigest,
  readGitIndexEntries,
  readGitTreeEntries,
  readGitUntrackedPaths,
  readGitBlobText,
  readGitBlobTextWithin,
  readGitBlobBytesWithin,
  scrubGitBlobText,
  type GitReadFailureReason,
  readGitCommitIdentity,
  readGitRevision,
  readGitLocalBranchTip,
  readGitHeadState,
  readGitBaseState,
  readGitObjectIdLength,
  readGitTreeDigest,
  readGitWorktreeSnapshot,
  readGitStagedDiff,
  readGitStagedDraft,
  GitStagedDraftScopeError,
  readGitStagedChangeSummary,
  type GitStagedChangeEntry,
  readStagedConflictMarkerFileCount,
  readStagedPaths,
  readGitStagedRows,
  readGitHeadIfBorn,
  createGitReadSession,
  type NodeGitWorktreeReaderDeps,
  type GitReadSession,
  type GitStagedObjectIdPort,
  type GitStagedConversionEvidence,
  GIT_INDEX_UNMERGED,
} from "./git-worktree-snapshot-node.js";
export { readGitStageCandidate } from "./git-stage-node.js";
export { gitCommitMessageDigest } from "./git-index-identity.js";

// The narrow managed-worktree lifecycle adapter (Issue #445, Epic #443) carries the same Node spawn
// effect through the same governed `runCommand` boundary with its OWN dedicated allowlist
// (`GIT_WORKTREE_COMMAND_RULES`: worktree/rev-parse/show-ref only — structurally separate from the
// mutation, read-inspection, publish, PR, and merge rule sets). It is exposed on the SAME
// `./internal/git-mutation` subpath. The pure argv builders, operand validators, and porcelain parser
// are re-exported alongside the node factory so the server can pre-validate operands without spawning.
export {
  buildAddExistingBranchArgv,
  buildAddWorktreeArgv,
  buildListWorktreesArgv,
  buildLocalBranchExistsArgv,
  buildPruneWorktreesArgv,
  buildRefResolvesArgv,
  buildRemoveWorktreeArgv,
  buildShowToplevelArgv,
  buildWorktreeStatusArgv,
  createNodeGitWorktreeAdapter,
  GIT_WORKTREE_COMMAND_RULES,
  GitWorktreeOperandError,
  GitWorktreeSpawnError,
  isSafeGitRefName,
  isSafeWorktreePathOperand,
  parseWorktreeListPorcelain,
  type AddExistingBranchOperands,
  type AddWorktreeOperands,
  type GitWorktreeAdapter,
  type NodeGitWorktreeAdapterDeps,
  type RemoveWorktreeOperands,
  type WorktreeListEntry,
  type WorktreeOperationResult,
  type WorktreeStatusResult,
} from "./git-worktree-adapter.js";

// The Node remote publish executor (Issue #476) carries the same Node spawn effect and a DEDICATED
// push allowlist; it is exposed on the SAME `./internal/git-mutation` subpath. Its allowlist is
// structurally separate from both the mutation and the read-only inspection rules.
export {
  createNodeGitPublishAdapter,
  type GitConnectedPushPreparation,
  type NodeGitPublishAdapterDeps,
} from "./git-publish-node.js";

// Provider adapters handle closed GitHub operations through their injected connector.
export {
  createGitPullRequestAdapter,
  type GitPullRequestProvider,
  type GitPullRequestProviderCall,
  type GitPullRequestAdapterDependencies,
} from "./git-pr-node.js";

export {
  createGitHubMergeAdapter,
  createGitHubCiReader,
  createGitHubJourneyReader,
  type GitMergeProvider,
  type GitMergeProviderCall,
  type GitDeliveryObservationPort,
  type GitHubObservationReaderDependencies,
  readGitHubBranchProtection,
  type GitBranchProtectionReadResult,
  type GitHubMergeAdapterDependencies,
} from "./git-merge-node.js";
export {
  evaluateMergeProviderReadiness,
  providerPullRequestMatchesCommand,
} from "./git-merge-gateway.js";

export {
  GitRawWorktreeReadError,
  readGitRawWorktreeSnapshot,
  readGitRawWorktreeSnapshotAtHead,
  readGitRawChanges,
  readGitRawChangesAtHead,
  readGitStagedChangesAtHead,
  type GitRawChangesAtHead,
  type GitStagedChangesAtHead,
} from "./git-raw-worktree-node.js";

export {
  gitHeadStateObjectId,
  gitZeroObjectId,
  isGitZeroObjectId,
  sameGitHeadState,
  type GitHeadState,
  type GitObjectIdLength,
} from "./git-head-state.js";

export { gitBlobObjectId } from "./git-index-identity.js";
export { blobIdOfLargeFile } from "./git-stage-stream.js";

export type { GitCiProviderReader, GitCiFactsResult, GitCiProviderFacts } from "./git-ci-facts.js";

export { assessGitCiFacts, gitCiCheckCounts, type GitCiAssessment } from "./git-ci-assessment.js";

export type {
  GitJourneyReader,
  GitJourneyFacts,
  GitJourneyFactsResult,
  GitJourneyReadTarget,
} from "./git-journey-facts.js";
import {
  NO_FILE_MODE,
  selectGitStagedRows,
  takesUnnamedEntry,
  takesUnselectedEntry,
  type GitStagedRow,
} from "./git-staged-rows.js";
export { takesUnnamedEntry, withGitStagedRenameSources } from "./git-staged-rows.js";

// The preparation of a run names a Git that is not installed.
export { ExecutableNotFoundError } from "./errors.js";
