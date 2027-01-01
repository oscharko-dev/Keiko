import { makeTempDirectory, lendTempDirectories } from "@oscharko-dev/keiko-security";
import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, type BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type {
  GitChangedFile,
  GitOperationInProgress,
  GitDiffScope,
  GitEditorBlameRequest,
  GitEditorBlameResponse,
  GitEditorDiffResponse,
  GitEditorDiffScope,
  GitRepositoryDiffResponse,
  GitRepositoryStatusResponse,
  GitStatusCode,
} from "@oscharko-dev/keiko-contracts";
import {
  GIT_EDITOR_BLAME_MAX_BYTES,
  GIT_EDITOR_BLAME_MAX_LINES,
  GIT_EDITOR_DIFF_MAX_BYTES,
  GIT_EDITOR_DIFF_MAX_FILES,
  GIT_EDITOR_SCHEMA_VERSION,
  GIT_EDITOR_UNAVAILABLE_HEADER,
  parseGitEditorBlameRequest,
} from "@oscharko-dev/keiko-contracts/runtime/git-editor";
import {
  GIT_REPOSITORY_SCHEMA_VERSION,
  isSafeGitRefName,
  isGitObjectId,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { isRootRelativeFileIdentifier } from "@oscharko-dev/keiko-contracts/runtime/editor-workspace-path";
import {
  classifyGitFailure,
  containsPath,
  defaultGitProcessRunner,
  GIT_BASE_ARGS,
  resolveGitMembership,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { gitOperationInProgressKind } from "@oscharko-dev/keiko-workspace/internal/git-index";
import { errorBody } from "./route-error.js";
import { createRequestCancellation } from "./request-cancellation.js";
import type { RouteContext, RouteResult } from "./routes.js";
import type { UiHandlerDeps } from "./deps.js";
import { correlationIdOrUnknown, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  isCapTerminatedTruncation,
  observedGitRunner,
  stderrHoldsOnlyGitWarnings,
} from "./gitProcessActivity.js";
import type { ServerLogSink } from "./observability/index.js";
import { processServerLogSink } from "./process-log-sink.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSummary,
} from "./diagnostics-log.js";
import {
  delegationAdmitsRoot,
  FilesError,
  hasManagedRootReadAuthority,
  metadataIsSafe,
  requiresManagedRootAuthority,
  resolveRequestRoot,
  resolveRoot,
  runFilesHandler,
} from "./files.js";
import { DENIED_MESSAGE } from "./files-deny.js";
import { parseGitBlamePorcelain } from "./gitBlameParser.js";
import { mergedTailTotals, withDiffTotals, type DiffRun } from "./gitDiffTotals.js";
import { parseGitEditorUnifiedDiff } from "./gitDiffParser.js";
import { redactedDiffViewBody, type DiffViewLog } from "./gitDiffView.js";
import { isWriterStagingName } from "./gitPorcelainStatus.js";
import { keikoDataFolders } from "./keiko-data-folders.js";
import { keikoDataFolderNames, namesInstallationPayload } from "./launch-directory.js";
import { logHiddenKeikoFiles, settleCapCutStatus } from "./gitStatusBounded.js";

// The git core moved to @oscharko-dev/keiko-git (shared with keiko-tools). Route modules and
// their tests keep importing the process surface from here so the BFF has one seam for it.
//
// THESE RE-EXPORTS ARE UNOBSERVED. Calling one directly spawns git without the activity-log
// evidence AGENTS.md §8 Rule 1 requires — no `git.process.failed`, no `git.process.refused`, no
// correlation id. A route must reach git through `optionsWithDefaults(...).runner`, which wraps
// whichever runner it resolves; a non-route caller that legitimately owns its own runner (the sync
// executor, the clone route, the grounded evidence provider) wraps it itself with
// `observedGitRunner`. They are re-exported only because composition roots and tests need to NAME
// the underlying runner — to inject a fake, or to hand one to `observedGitRunner`. Nothing in the
// type system enforces that, which is why it is stated here rather than left to be inferred:
// `scripts/__tests__/git-runner-observation.test.mjs` fails if a production module under
// `packages/keiko-server/src` calls one of these without wrapping it.
export {
  createGitProcessRunner,
  defaultGitNetworkProcessRunner,
  defaultGitProcessRunner,
  gitEnv,
  networkGitEnv,
} from "@oscharko-dev/keiko-git";
export type {
  GitProcessOptions,
  GitProcessResult,
  GitProcessRunner,
} from "@oscharko-dev/keiko-git";

const DEFAULT_STATUS_MAX_BYTES = 512 * 1024;
const DEFAULT_DIFF_MAX_BYTES = 128 * 1024;
export const DEFAULT_MAX_CHANGES = 500;
// Long enough for a healthy read on a stalled machine; it only ends a Git that hangs.
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * Bound of one whole HTTP Git read (status, branches, blame, history, remotes): every Git run the
 * read makes shares it, so a read of several runs can no longer add one per-run timeout after the
 * other and leave Files waiting for minutes (#4795). The client gives up shortly after it.
 */
export const GIT_HTTP_READ_DEADLINE_MS = 60_000;

export interface GitRouteOptions {
  readonly runner?: GitProcessRunner | undefined;
  readonly maxStatusBytes?: number | undefined;
  readonly maxDiffBytes?: number | undefined;
  readonly maxChanges?: number | undefined;
  readonly timeoutMs?: number | undefined;
  /**
   * Bound shared by every Git run of one read, counted from the moment its options are normalized.
   * Each run gets the smaller of `timeoutMs` and the time left; once it is spent, a run settles as
   * timed out without starting Git.
   */
  readonly readDeadlineMs?: number | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  /** Optional deterministic observation seam for concurrent snapshot-read verification. */
  readonly snapshotReadObserver?: (() => Promise<void> | void) | undefined;
  /**
   * Activity-log sink for the git process boundary (AGENTS.md §8 Rule 1). Production leaves this
   * undefined so `optionsWithDefaults` binds the shared process log; tests inject a recording sink
   * to assert the emitted lines. Not a second logging mechanism — `processServerLogSink()` is the
   * same adapter every other BFF composition site hands to a domain package.
   */
  readonly activityLog?: ServerLogSink | undefined;
}

export interface NormalizedGitRouteOptions {
  /**
   * The OBSERVED runner. Every git invocation on a route goes through this one, so a failed run —
   * including the spawn-boundary security refusal — leaves a body-free line in the activity log
   * without any call site opting in. See `gitProcessActivity.ts` for why the observation lives
   * here rather than at each route.
   */
  readonly runner: GitProcessRunner;
  /**
   * The UNOBSERVED runner exactly as supplied (or the module default). Its identity is the only
   * thing this field is for: `gitRepositoryReads.ts` partitions the git-summary cache by runner so
   * two tests with different fake runners cannot share an entry, and `runner` above is a fresh
   * closure per request — keying the cache on it would give every request a unique key and
   * silently retire the cache. Never call this: a call through it is an unlogged git run.
   */
  readonly runnerIdentity: GitProcessRunner;
  readonly maxStatusBytes: number;
  readonly maxDiffBytes: number;
  readonly maxChanges: number;
  readonly timeoutMs: number;
  readonly abortSignal?: AbortSignal | undefined;
  readonly snapshotReadObserver?: (() => Promise<void> | void) | undefined;
}

export interface RepositoryContext {
  readonly root: string;
  readonly realRoot: string;
  readonly repositoryRoot: string;
  readonly selectedRootPrefix: string;
}

export interface GitBranchListEntry {
  readonly name: string;
  readonly headRefHash: string;
  readonly current: boolean;
}

export interface GitBranchListResponse {
  readonly schemaVersion: typeof GIT_REPOSITORY_SCHEMA_VERSION;
  readonly root: string;
  readonly repositoryRoot?: string | undefined;
  readonly available: boolean;
  readonly state: "available" | "unavailable" | "unsafe";
  readonly reason?: GitRepositoryStatusResponse["reason"];
  readonly message?: string | undefined;
  readonly branches: readonly GitBranchListEntry[];
  /** The branch HEAD names when that branch has no commit yet (a fresh `git init`); it is in no list. */
  readonly unbornBranch?: string | undefined;
  readonly truncated: boolean;
}

function genericUnavailable(
  root: string,
  reason: GitRepositoryStatusResponse["reason"],
  message?: string,
): GitRepositoryStatusResponse {
  return {
    schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
    root,
    state: reason === "unsafe-repository" ? "unsafe" : "unavailable",
    available: false,
    reason,
    message,
    detached: false,
    clean: true,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    changes: [],
    truncated: false,
    maxChanges: DEFAULT_MAX_CHANGES,
  };
}

// Every unavailable read keeps the process classification, including a deadline
// spent before Git could start. The typed return keeps new process reasons from
// silently reaching the client before the read contract can validate them.
export function classifyFailure(result: GitProcessResult): GitRepositoryStatusResponse["reason"] {
  return classifyGitFailure(result);
}

/**
 * Normalizes the route seams and binds the activity log to `correlationId`, so every git run a
 * handler makes reports under the same id as the request line `server.ts` writes for it.
 *
 * `correlationId` is REQUIRED rather than optional-with-a-default: a handler that forgot to thread
 * it would otherwise log a whole request's git failures under `UNKNOWN_CORRELATION_ID` and break
 * the join an operator reconstructs the defect with — silently, and only visibly in production.
 * The emitter handles `undefined` when test fixtures omit `RouteContext.correlationId`.
 */
// eslint-disable-next-line complexity
export function optionsWithDefaults(
  options: GitRouteOptions | undefined,
  correlationId: string | undefined,
): NormalizedGitRouteOptions {
  const runner = options?.runner ?? defaultGitProcessRunner;
  const readDeadlineMs = options?.readDeadlineMs;
  const observed = observedGitRunner(
    readDeadlineMs === undefined ? runner : deadlineBoundGitRunner(runner, readDeadlineMs),
    options?.activityLog ?? processServerLogSink(),
    correlationId,
  );
  return {
    runner: readDeadlineMs === undefined ? observed : completeGitReadRunner(observed),
    runnerIdentity: runner,
    maxStatusBytes: options?.maxStatusBytes ?? DEFAULT_STATUS_MAX_BYTES,
    maxDiffBytes: options?.maxDiffBytes ?? DEFAULT_DIFF_MAX_BYTES,
    maxChanges: options?.maxChanges ?? DEFAULT_MAX_CHANGES,
    timeoutMs: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(options?.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    ...(options?.snapshotReadObserver === undefined
      ? {}
      : { snapshotReadObserver: options.snapshotReadObserver }),
  };
}

/**
 * Purely lexical pre-check: does the RAW `root` query value name a path inside Keiko's managed
 * task-worktree root? No filesystem call, so it cannot itself leak existence. Returns false when no
 * managed root is composed or no root was requested — those fall through to the normal path.
 */
function requestsManagedRootAuthority(deps: UiHandlerDeps, requestedRoot: string | null): boolean {
  const managedRoot = deps.managedTaskWorkspaceRoot;
  if (managedRoot === undefined || requestedRoot === null || requestedRoot.length === 0) {
    return false;
  }
  return containsPath(resolve(managedRoot), resolve(requestedRoot));
}

async function resolvesManagedRootAuthority(
  deps: UiHandlerDeps,
  requestedRoot: string,
): Promise<boolean> {
  const managedRoot = deps.managedTaskWorkspaceRoot;
  if (managedRoot === undefined || requestedRoot.length === 0) return false;
  const [realManagedRoot, realRequestedRoot] = await Promise.all([
    realpath(managedRoot).catch(() => undefined),
    realpath(requestedRoot).catch(() => undefined),
  ]);
  return (
    realManagedRoot !== undefined &&
    realRequestedRoot !== undefined &&
    containsPath(realManagedRoot, realRequestedRoot)
  );
}

function denyManagedRoot(): never {
  throw new FilesError(403, "DENIED", DENIED_MESSAGE);
}

async function resolveManagedCandidateDirectory(
  deps: UiHandlerDeps,
  requestedRoot: string,
): Promise<string> {
  if (!metadataIsSafe(requestedRoot, deps.redactor)) denyManagedRoot();
  let resolved: string;
  try {
    resolved = await realpath(requestedRoot);
    if (!(await stat(resolved)).isDirectory()) {
      throw new Error("managed Git root is not a directory");
    }
  } catch {
    throw new FilesError(400, "INVALID_DIRECTORY", "The directory does not exist.");
  }
  if (!metadataIsSafe(resolved, deps.redactor)) denyManagedRoot();
  return resolved;
}

/**
 * Admits a paired managed-worktree root spelling only after mapping its canonical target back to
 * the persisted WorkspaceInstance. This keeps trailing separators, dot segments, case aliases, and
 * repository subfolders usable without letting the `.keiko` deny-list become an authorization
 * bypass: the exact owning worktree still passes Files' managed-root identity gate first.
 */
async function resolveManagedRepositoryRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  requestedRoot: string,
): Promise<{ readonly root: string; readonly realRoot: string }> {
  if (!hasManagedRootReadAuthority(deps, ctx)) denyManagedRoot();
  const managedRoot = deps.managedTaskWorkspaceRoot;
  if (managedRoot === undefined) denyManagedRoot();
  const realManagedRoot = await realpath(managedRoot).catch(() => denyManagedRoot());
  const realCandidate = await resolveManagedCandidateDirectory(deps, requestedRoot);
  if (!containsPath(realManagedRoot, realCandidate)) denyManagedRoot();
  const segments = relative(realManagedRoot, realCandidate)
    .split(/[\\/]/u)
    .filter((segment) => segment.length > 0);
  const repositoryId = segments[0];
  const workspaceId = segments[1];
  if (repositoryId === undefined || workspaceId === undefined) denyManagedRoot();
  const persistedRoot = await resolveRequestRoot(
    ctx,
    deps,
    join(managedRoot, repositoryId, workspaceId),
  );
  if (!containsPath(persistedRoot.realRoot, realCandidate)) denyManagedRoot();
  return { root: requestedRoot, realRoot: realCandidate };
}

async function resolveSelectedRepositoryRoot(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  requestedRoot: string | null,
): Promise<{ readonly root: string; readonly realRoot: string }> {
  const paired = hasManagedRootReadAuthority(deps, ctx);
  const needsManagedAuthority =
    requestsManagedRootAuthority(deps, requestedRoot) ||
    (paired && requestedRoot !== null && (await resolvesManagedRootAuthority(deps, requestedRoot)));
  if (needsManagedAuthority) {
    return resolveManagedRepositoryRequest(ctx, deps, requestedRoot ?? "");
  }
  return resolveRequestRoot(ctx, deps, requestedRoot, {
    managedRootAuthority: "defer-to-caller",
  });
}

async function isResolvedManagedRoot(
  managedRoot: string | undefined,
  resolvedTarget: string,
): Promise<boolean> {
  if (managedRoot === undefined) return false;
  const resolvedManagedRoot = await realpath(managedRoot).catch(() => resolve(managedRoot));
  return requiresManagedRootAuthority(resolvedManagedRoot, resolvedTarget);
}

async function lacksManagedRootReadAuthority(
  deps: UiHandlerDeps,
  ctx: RouteContext,
  resolvedTarget: string,
): Promise<boolean> {
  return (
    (await isResolvedManagedRoot(deps.managedTaskWorkspaceRoot, resolvedTarget)) &&
    (!hasManagedRootReadAuthority(deps, ctx) || !delegationAdmitsRoot(ctx, resolvedTarget))
  );
}

function repositoryRootOutsideRoot(root: string): ReturnType<typeof genericUnavailable> {
  return genericUnavailable(
    root,
    "repository-root-outside-root",
    "Git status is unavailable because the repository root is outside the selected folder.",
  );
}

export async function resolveRepository(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  options: NormalizedGitRouteOptions,
): Promise<RepositoryContext | GitRepositoryStatusResponse> {
  const requestedRoot = ctx.url.searchParams.get("root");
  // Classify the RAW input before touching the filesystem. `resolveRoot` throws for a missing or
  // invalid directory, so resolving first let an unpaired caller tell "exists under the managed
  // root" (content-free unavailable) from "does not exist" (a 400) — an existence oracle for
  // managed worktree paths, which is exactly what this gate exists to prevent. The post-realpath
  // check below stays as defence in depth for symlink and alias forms the raw prefix cannot see.
  if (
    requestsManagedRootAuthority(deps, requestedRoot) &&
    !hasManagedRootReadAuthority(deps, ctx)
  ) {
    return genericUnavailable(requestedRoot ?? "", "unknown");
  }
  // A launcher-paired request inside a managed worktree must use Files' persisted-identity
  // authorization path. Falling through to the arbitrary-folder resolver rejects the production
  // `<project>/.keiko/...` layout at the deny-list before the owning managed-root identity can be
  // proven. Canonicalization preserves Git's established trailing/dot/subfolder root semantics.
  const selectedRoot = await resolveSelectedRepositoryRoot(ctx, deps, requestedRoot);
  // Issue #2482 / ADR-0141 W1.9: any generic Git read whose RESOLVED root is inside Keiko's
  // managed task-worktree root requires the launcher-attested app session. Classifying after
  // resolveRoot closes trailing-separator, `.`-segment, and outside-symlink aliases of a managed
  // worktree. An unpaired, forged, revoked, or expired session receives the same schema-valid,
  // content-free unavailable projection as an unavailable repository; ordinary roots retain the
  // existing generic Git behavior. This is uniform content posture, not an OS read-authority claim.
  if (await lacksManagedRootReadAuthority(deps, ctx, selectedRoot.realRoot)) {
    return genericUnavailable(selectedRoot.root, "unknown");
  }
  return resolveAuthorizedGitRepository(selectedRoot, options);
}

export async function resolveConnectedGitRepository(
  root: string,
  correlationId: string,
  deps: UiHandlerDeps,
  options: NormalizedGitRouteOptions,
): Promise<RepositoryContext | GitRepositoryStatusResponse> {
  if (requestsManagedRootAuthority(deps, root)) return genericUnavailable(root, "unknown");
  const selected = await resolveRoot(deps.store, root, deps.redactor, correlationId);
  if (await isResolvedManagedRoot(deps.managedTaskWorkspaceRoot, selected.realRoot))
    return genericUnavailable(root, "unknown");
  const repository = await resolveAuthorizedGitRepository(selected, options);
  return "available" in repository || repository.selectedRootPrefix === ""
    ? repository
    : repositoryRootOutsideRoot(selected.root);
}

async function resolveAuthorizedGitRepository(
  selectedRoot: { readonly root: string; readonly realRoot: string },
  options: NormalizedGitRouteOptions,
): Promise<RepositoryContext | GitRepositoryStatusResponse> {
  const membership = await resolveGitMembership(selectedRoot.realRoot, options.runner, {
    timeoutMs: options.timeoutMs,
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
  });
  if (!membership.ok) {
    if (membership.redirected === true) return repositoryRootOutsideRoot(selectedRoot.root);
    const reason = classifyFailure(membership.result);
    return genericUnavailable(
      selectedRoot.root,
      reason,
      reason === "unsafe-repository"
        ? "Git blocked this repository because its ownership is unsafe."
        : "Git status is unavailable for this folder.",
    );
  }
  const rawRepositoryRoot = resolve(membership.membership.repositoryRoot);
  const repositoryRoot = await realpath(rawRepositoryRoot).catch(() => rawRepositoryRoot);
  // Membership and the selected-root prefix come from git itself (rev-parse --show-prefix), so a
  // letter-case or Unicode-normalization spelling difference between the stored root and the
  // on-disk path can no longer misclassify a valid subfolder. The containment check stays as
  // defense-in-depth only, with platform filesystem identity rules (see keiko-git containsPath).
  if (!containsPath(repositoryRoot, selectedRoot.realRoot)) {
    return repositoryRootOutsideRoot(selectedRoot.root);
  }
  return {
    root: selectedRoot.root,
    realRoot: selectedRoot.realRoot,
    repositoryRoot,
    selectedRootPrefix: membership.membership.prefix,
  };
}

export type GitReadParameter =
  | "hideKeikoFiles"
  | "includeIgnored"
  | "path"
  | "scope"
  | "startLine"
  | "maxLines"
  | "limit"
  | "skip";

export interface GitReadRequest {
  readonly correlationId: RouteContext["correlationId"];
  readonly pairedStatus?: boolean;
  readonly exactDiffPath?: true;
  readonly parameter: (name: GitReadParameter) => string | null;
  readonly resolve: (options: NormalizedGitRouteOptions) => ReturnType<typeof resolveRepository>;
}

export function gitHttpReadRequest(ctx: RouteContext, deps: UiHandlerDeps): GitReadRequest {
  return {
    correlationId: ctx.correlationId,
    pairedStatus: ctx.url.pathname === "/api/git/status" && hasManagedRootReadAuthority(deps, ctx),
    parameter: (name) => ctx.url.searchParams.get(name),
    resolve: (options) => resolveRepository(ctx, deps, options),
  };
}

const DEADLINE_SPENT_RESULT: GitProcessResult = {
  exitCode: null,
  signal: null,
  stdout: "",
  stderr: "",
  truncated: true,
  timedOut: true,
  aborted: false,
  readDeadlineSpent: true,
};

/**
 * Shares one deadline across every run made through the returned runner. A read's runs all go
 * through `optionsWithDefaults(...).runner`, so this is the one place the whole read is bounded.
 */
export function deadlineBoundGitRunner(
  runner: GitProcessRunner,
  deadlineMs: number,
  now: () => number = (): number => performance.now(),
): GitProcessRunner {
  const deadline = now() + deadlineMs;
  return (args, options): Promise<GitProcessResult> => {
    const remaining = Math.floor(deadline - now());
    if (remaining <= 0) return Promise.resolve(DEADLINE_SPENT_RESULT);
    // A silence-bounded run ignores `timeoutMs`; a read never uses one, and none may outlive it.
    return runner(args, {
      ...options,
      stallTimeoutMs: undefined,
      timeoutMs: Math.min(options.timeoutMs, remaining),
    });
  };
}

/** The options of one HTTP Git read: the supplied ones, bounded by the whole-read deadline. */
export function gitHttpReadOptions(
  options: GitRouteOptions | undefined,
  deps: UiHandlerDeps,
): GitRouteOptions {
  const supplied = options ?? deps.gitRouteOptions;
  return { ...supplied, readDeadlineMs: supplied?.readDeadlineMs ?? GIT_HTTP_READ_DEADLINE_MS };
}

export function gitHttpReadHandler(
  read: (
    ctx: GitReadRequest,
    deps: UiHandlerDeps,
    options?: GitRouteOptions,
  ) => Promise<RouteResult>,
): (ctx: RouteContext, deps: UiHandlerDeps, options?: GitRouteOptions) => Promise<RouteResult> {
  return (ctx, deps, options): Promise<RouteResult> =>
    read(gitHttpReadRequest(ctx, deps), deps, gitHttpReadOptions(options, deps));
}

const GIT_READ_CANCELLED = { code: "GIT_READ_CANCELLED", message: "The Git read was cancelled." };
const GIT_DIFF_CANCELLED = {
  code: "GIT_DIFF_CANCELLED",
  message: "The Git diff read was cancelled.",
};

function gitReadCancellation(
  signal: AbortSignal | undefined,
  correlationId: string | undefined,
  { code, message } = GIT_READ_CANCELLED,
): RouteResult | undefined {
  if (signal?.aborted !== true) return undefined;
  return { status: 499, body: errorBody(code, message, correlationId) };
}

/** Bind a Git read to the real HTTP connection at its route entry point. */
export function withGitReadCancellation(
  handle: ReturnType<typeof gitHttpReadHandler>,
  cancellation = GIT_READ_CANCELLED,
): ReturnType<typeof gitHttpReadHandler> {
  return async (ctx, deps, options = deps.gitRouteOptions): Promise<RouteResult> => {
    const request = createRequestCancellation(ctx, "Git read client disconnected");
    const upstream = options?.abortSignal;
    const signal =
      upstream === undefined ? request.signal : AbortSignal.any([request.signal, upstream]);
    try {
      const alreadyCancelled = gitReadCancellation(signal, ctx.correlationId, cancellation);
      if (alreadyCancelled !== undefined) return alreadyCancelled;
      const result = await handle(ctx, deps, { ...options, abortSignal: signal });
      return gitReadCancellation(signal, ctx.correlationId, cancellation) ?? result;
    } finally {
      request.dispose();
    }
  };
}

const WHITESPACE = /\s/u;

// Strips a trailing whitespace-run-then-`[...]` tracking annotation (e.g. " [ahead 1]") by
// scanning for the first `[` immediately preceded by whitespace and cutting there. The regex
// equivalent, `/\s+\[.*$/`, pairs an unanchored `\s+` with a following literal it may not find,
// forcing the engine to retry the whitespace-run scan at every offset in the string — quadratic
// on adversarial input with no `[` at all (S8786). Each whitespace test here is single-character,
// so there is nothing left to backtrack.
function stripTrackingSuffix(value: string): string {
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "[" && i > 0 && WHITESPACE.test(value[i - 1] ?? "")) {
      let start = i;
      while (start > 0 && WHITESPACE.test(value[start - 1] ?? "")) start--;
      return value.slice(0, start);
    }
  }
  return value;
}

function parseBranch(header: string): {
  readonly branch?: string;
  readonly detached: boolean;
} {
  if (header.includes("HEAD (no branch)") || header.includes("HEAD detached")) {
    return { detached: true };
  }
  const trimmed = header.replace(/^##\s*/u, "");
  const beforeTracking = trimmed.split("...")[0];
  const branch =
    beforeTracking === undefined ? undefined : stripTrackingSuffix(beforeTracking).trim();
  if (branch === undefined || branch.length === 0 || branch.startsWith("No commits yet on ")) {
    const unborn = branch?.replace(/^No commits yet on\s+/u, "");
    return unborn === undefined || unborn.length === 0
      ? { detached: false }
      : { branch: unborn, detached: false };
  }
  return { branch, detached: false };
}

function stripSelectedPrefix(path: string, prefix: string): string | null {
  if (prefix.length === 0 || prefix === ".") return path;
  if (path === prefix) return "";
  const start = `${prefix}/`;
  return path.startsWith(start) ? path.slice(start.length) : null;
}

function toStatusCode(value: string | undefined): GitStatusCode {
  if (value === undefined || value === "") return " ";
  // T (typechange: file↔symlink) is not part of the wire vocabulary; the closest truthful code
  // is a modification. Anything unknown degrades to " " so future porcelain codes cannot crash.
  if (value === "T") return "M";
  return [" ", "M", "A", "D", "R", "C", "U", "?", "!"].includes(value)
    ? (value as GitStatusCode)
    : " ";
}

interface ParsedStatusRecord {
  readonly path: string;
  readonly oldRawPath: string | undefined;
  readonly indexStatus: GitStatusCode;
  readonly worktreeStatus: GitStatusCode;
  readonly consumedOldPathRecord: boolean;
}

// Parses one non-branch porcelain record ("XY path", with an optional NUL-separated old-path
// field for renames/copies). Returns null when the record should be skipped entirely.
function parseStatusRecord(
  record: string,
  nextRecord: string | undefined,
  selectedRootPrefix: string,
): ParsedStatusRecord | null {
  if (record.length < 4) return null;
  const indexStatus = toStatusCode(record[0]);
  const worktreeStatus = toStatusCode(record[1]);
  const rawPath = record.slice(3);
  const path = stripSelectedPrefix(rawPath, selectedRootPrefix);
  if (path === null || path.length === 0) return null;
  // Renames/copies carry a NUL-separated original-path field. Since git 2.18 unstaged rename
  // detection can put R/C in the WORKTREE column too — that field must be skipped either way,
  // or the old path surfaces as a phantom change record.
  const hasOldPath =
    indexStatus === "R" || indexStatus === "C" || worktreeStatus === "R" || worktreeStatus === "C";
  const oldRawPath = hasOldPath ? nextRecord : undefined;
  return {
    path,
    oldRawPath,
    indexStatus,
    worktreeStatus,
    consumedOldPathRecord: oldRawPath !== undefined,
  };
}

function isIgnoredStatus(indexStatus: GitStatusCode, worktreeStatus: GitStatusCode): boolean {
  return indexStatus === "!" && worktreeStatus === "!";
}

function isStagedStatus(indexStatus: GitStatusCode, ignored: boolean): boolean {
  return !ignored && indexStatus !== " " && indexStatus !== "?";
}

function isUnstagedStatus(worktreeStatus: GitStatusCode, ignored: boolean): boolean {
  return !ignored && worktreeStatus !== " " && worktreeStatus !== "?";
}

function isUntrackedStatus(indexStatus: GitStatusCode, worktreeStatus: GitStatusCode): boolean {
  return indexStatus === "?" && worktreeStatus === "?";
}

function isConflictedStatus(indexStatus: GitStatusCode, worktreeStatus: GitStatusCode): boolean {
  return (
    indexStatus === "U" ||
    worktreeStatus === "U" ||
    (indexStatus === "A" && worktreeStatus === "A") ||
    (indexStatus === "D" && worktreeStatus === "D")
  );
}

function buildChangedFile(parsed: ParsedStatusRecord, selectedRootPrefix: string): GitChangedFile {
  const { path, oldRawPath, indexStatus, worktreeStatus } = parsed;
  const oldPath =
    oldRawPath === undefined
      ? undefined
      : (stripSelectedPrefix(oldRawPath, selectedRootPrefix) ?? undefined);
  const ignored = isIgnoredStatus(indexStatus, worktreeStatus);
  return {
    path,
    oldPath,
    indexStatus,
    worktreeStatus,
    staged: isStagedStatus(indexStatus, ignored),
    unstaged: isUnstagedStatus(worktreeStatus, ignored),
    untracked: isUntrackedStatus(indexStatus, worktreeStatus),
    conflicted: isConflictedStatus(indexStatus, worktreeStatus),
  };
}

interface StatusCounts {
  readonly stagedCount: number;
  readonly unstagedCount: number;
  readonly untrackedCount: number;
  readonly conflictedCount: number;
  readonly dirty: boolean;
}

function computeStatusCounts(changes: readonly GitChangedFile[]): StatusCounts {
  const stagedCount = changes.filter((change) => change.staged).length;
  const unstagedCount = changes.filter((change) => change.unstaged).length;
  const untrackedCount = changes.filter((change) => change.untracked).length;
  const conflictedCount = changes.filter((change) => change.conflicted).length;
  const dirty = changes.some(
    (change) => change.staged || change.unstaged || change.untracked || change.conflicted,
  );
  return { stagedCount, unstagedCount, untrackedCount, conflictedCount, dirty };
}

interface CollectedStatusChanges {
  readonly branch: string | undefined;
  readonly detached: boolean;
  readonly changes: GitChangedFile[];
  readonly scopedChangeCount: number;
  readonly hiddenKeikoCount: number;
}

function hiddenWriterRecord(record: string): boolean {
  return (
    (record.startsWith("?? ") || record.startsWith("!! ")) && isWriterStagingName(record.slice(3))
  );
}

// The reviewed root is a real path, while a data folder may be configured through a link (macOS
// temporary and home folders). Git can report a folder's rows before this process sees it, so a
// missing folder is named through its nearest existing ancestor.
function folderSpellings(folder: string): string[] {
  let existing = folder;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  const rest = relative(existing, folder);
  return keikoDataFolderNames([existing]).map((name) => join(name, rest));
}

// Only descendants of the running server's data folders and installation payloads
// qualify. A project may itself be a managed checkout *inside* a data folder.
export function keikoFileFilter(
  root: string,
  folders: readonly string[],
): (path: string) => boolean {
  const spell = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const prefixes = folders
    .flatMap(folderSpellings)
    .filter((folder) => containsPath(root, folder))
    .map((folder) => relative(root, folder).split(sep).join("/"))
    .filter((name) => name !== "")
    .map((name) => `${spell(name)}/`);
  return (path) =>
    prefixes.some((prefix) => spell(path).startsWith(prefix)) ||
    namesInstallationPayload(path.split("/"));
}

// Never hide an index entry, conflict or rename. A commit includes the whole index.
function hideFromChanges(record: ParsedStatusRecord, owns?: (path: string) => boolean): boolean {
  return (
    owns !== undefined &&
    (record.indexStatus === " " || isUntrackedStatus(record.indexStatus, record.worktreeStatus)) &&
    record.oldRawPath === undefined &&
    !isConflictedStatus(record.indexStatus, record.worktreeStatus) &&
    owns(record.path)
  );
}

function matchesStatusScope(record: ParsedStatusRecord, path: string | undefined): boolean {
  return path === undefined || record.path === path;
}

// Walks the NUL-separated porcelain records once, splitting out the branch header from the
// per-file XY records (including the old-path lookahead for renames/copies).
function collectStatusChanges(
  records: readonly string[],
  selectedRootPrefix: string,
  maxChanges: number,
  scopedPath: string | undefined,
  owns?: (path: string) => boolean,
): CollectedStatusChanges {
  const hidden: string[] = [];
  let branch: string | undefined;
  let detached = false;
  let scopedChangeCount = 0;
  const changes: GitChangedFile[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? "";
    if (record.startsWith("## ")) {
      const parsedBranch = parseBranch(record);
      branch = parsedBranch.branch;
      detached = parsedBranch.detached;
      continue;
    }
    if (hiddenWriterRecord(record)) continue;
    const parsed = parseStatusRecord(record, records[index + 1], selectedRootPrefix);
    if (parsed === null) continue;
    if (parsed.consumedOldPathRecord) index += 1;
    if (!matchesStatusScope(parsed, scopedPath)) continue;
    if (hideFromChanges(parsed, owns)) {
      hidden.push(parsed.path);
      continue;
    }
    scopedChangeCount += 1;
    if (changes.length < maxChanges) {
      changes.push(buildChangedFile(parsed, selectedRootPrefix));
    }
  }
  return {
    branch,
    detached,
    scopedChangeCount,
    hiddenKeikoCount: hidden.length,
    changes: protectHiddenDescendants(changes, hidden),
  };
}

// Even :(literal) descends into a directory that replaced a tracked file. Never
// let its checkbox or Stage all select the hidden files through that ancestor.
function protectHiddenDescendants(
  changes: GitChangedFile[],
  hidden: readonly string[],
): GitChangedFile[] {
  if (hidden.length === 0) return changes;
  return changes.map((change) => {
    if (change.worktreeStatus !== "D") return change;
    const prefix = `${change.path}/`;
    return hidden.some((path) => path.startsWith(prefix))
      ? { ...change, containsHiddenKeikoFiles: true }
      : change;
  });
}

/** Which changes a status answer is about: one path, and only the files a window may show. */
interface StatusScope {
  readonly scopedPath?: string | undefined;
  readonly owns?: ((path: string) => boolean) | undefined;
}

// Porcelain parsing is intentionally centralized so Git XY semantics stay audited in one place.
export function parseStatus(
  stdout: string,
  root: string,
  repositoryRoot: string,
  selectedRootPrefix: string,
  maxChanges: number,
  processTruncated: boolean,
  { scopedPath, owns }: StatusScope = {},
): GitRepositoryStatusResponse {
  const records = stdout.split("\0").filter((record) => record.length > 0);
  const collected = collectStatusChanges(records, selectedRootPrefix, maxChanges, scopedPath, owns);
  const counts = computeStatusCounts(collected.changes);
  return {
    schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
    root,
    repositoryRoot,
    state: "available",
    available: true,
    branch: collected.branch,
    detached: collected.detached,
    // A cut listing proves only the records it shows; the unseen remainder is not "clean".
    clean: !counts.dirty && !processTruncated && collected.hiddenKeikoCount === 0,
    ...(owns === undefined ? {} : { hiddenKeikoCount: collected.hiddenKeikoCount }),
    stagedCount: counts.stagedCount,
    unstagedCount: counts.unstagedCount,
    untrackedCount: counts.untrackedCount,
    conflictedCount: counts.conflictedCount,
    changes: collected.changes,
    selectedRootIgnored: selectedRootIsIgnored(records, selectedRootPrefix),
    // A rename's old name shares its row. Count only eligible changes against the list bound.
    truncated: processTruncated || collected.scopedChangeCount > maxChanges,
    maxChanges,
    // A byte-cut listing proves only the records it shows: the total is unknown, never a count.
    ...(processTruncated ? {} : { totalChanges: collected.scopedChangeCount }),
  };
}

function selectedRootIsIgnored(records: readonly string[], prefix: string): boolean {
  if (prefix.length === 0) return false;
  return records.some(
    (record) => record.startsWith("!! ") && record.slice(3).replace(/\/$/u, "") === prefix,
  );
}

function parentGitDirectories(path: string): readonly string[] {
  const parts = path.split("/");
  return parts.slice(0, -1).map((_part, index) => parts.slice(0, index + 1).join("/"));
}

async function untrackedDirectoryMetadata(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
  status: GitRepositoryStatusResponse,
): Promise<readonly string[] | undefined> {
  if (status.truncated || !status.changes.some((change) => change.untracked)) return undefined;
  const cached = await options.runner(
    [
      ...GIT_BASE_ARGS,
      "-C",
      repo.repositoryRoot,
      "ls-files",
      "--cached",
      "-z",
      ...selectedRootPathspecArgs(repo.selectedRootPrefix),
    ],
    {
      cwd: repo.repositoryRoot,
      maxBytes: options.maxStatusBytes,
      timeoutMs: options.timeoutMs,
      ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    },
  );
  if (cached.exitCode !== 0 || cached.truncated || cached.timedOut) return undefined;
  return fullyUntrackedDirectories(
    cached.stdout,
    repo.selectedRootPrefix,
    status.changes,
    options.maxChanges,
  );
}

function fullyUntrackedDirectories(
  cachedPaths: string,
  selectedRootPrefix: string,
  changes: readonly GitChangedFile[],
  maxChanges: number,
): readonly string[] | undefined {
  const trackedDirectories = new Set(
    cachedPaths.split("\0").flatMap((raw) => {
      const path = stripSelectedPrefix(raw, selectedRootPrefix);
      return path === null ? [] : parentGitDirectories(path);
    }),
  );
  const untracked = new Set<string>();
  for (const change of changes.filter((entry) => entry.untracked)) {
    for (const directory of parentGitDirectories(change.path)) {
      if (!trackedDirectories.has(directory)) untracked.add(directory);
      if (untracked.size > maxChanges) return undefined;
    }
  }
  return [...untracked].sort((left, right) => left.localeCompare(right));
}

function redacted<T>(deps: UiHandlerDeps, value: T): T {
  return deps.redactor(value) as T;
}

function unavailableBranchList(repo: GitRepositoryStatusResponse): GitBranchListResponse {
  return {
    schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
    root: repo.root,
    available: false,
    state: repo.state === "error" ? "unavailable" : repo.state,
    reason: repo.reason,
    message: repo.message,
    branches: [],
    truncated: false,
  };
}

// Issue #2228 defect fix (Epic #2093 audit): GitEditorDiffResponse/GitEditorBlameResponse (unlike
// GitRepositoryStatusResponse/GitBranchListResponse) carry no "unavailable" state fields at all —
// they are pure success shapes. Membership failures are projected before these handlers run. If an
// admitted repository subsequently fails Git's unsafe-ownership check, the correct representation
// is a schema-valid zero-value response. The response header also identifies it as unavailable
// for retry evidence. A timeout or any other operational failure returns a correlated error.
function unavailableEditorGitRead(
  deps: UiHandlerDeps,
  body: GitEditorDiffResponse | GitEditorBlameResponse,
): RouteResult {
  return {
    status: 200,
    body: redacted(deps, body),
    headers: { [GIT_EDITOR_UNAVAILABLE_HEADER]: "1" },
  };
}

function unavailableStructuredDiff(scope: GitEditorDiffScope): GitEditorDiffResponse {
  return {
    schemaVersion: GIT_EDITOR_SCHEMA_VERSION,
    scope,
    files: [],
    truncated: false,
    totalFiles: 0,
    totalBytes: 0,
    maxBytes: GIT_EDITOR_DIFF_MAX_BYTES,
    maxFiles: GIT_EDITOR_DIFF_MAX_FILES,
  };
}

function unavailableBlame(request: GitEditorBlameRequest): GitEditorBlameResponse {
  return {
    schemaVersion: GIT_EDITOR_SCHEMA_VERSION,
    path: request.path,
    startLine: request.startLine,
    lines: [],
    truncated: false,
    totalLines: 0,
    totalBytes: 0,
    maxBytes: GIT_EDITOR_BLAME_MAX_BYTES,
    maxLines: GIT_EDITOR_BLAME_MAX_LINES,
  };
}

function parseBranches(stdout: string): readonly GitBranchListEntry[] {
  const fields = stdout.split("\0");
  const branches: GitBranchListEntry[] = [];
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const name = fields[index]?.trim() ?? "";
    const headRefHash = fields[index + 1]?.trim() ?? "";
    const headMarker = fields[index + 2]?.trim() ?? "";
    if (name.length === 0 || headRefHash.length === 0) continue;
    branches.push({ name, headRefHash, current: headMarker === "*" });
  }
  return branches;
}

function branchListFailure(
  repo: RepositoryContext,
  result: GitProcessResult,
): GitBranchListResponse {
  const reason = classifyFailure(result);
  return {
    schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
    root: repo.root,
    repositoryRoot: repo.repositoryRoot,
    available: false,
    state: reason === "unsafe-repository" ? "unsafe" : "unavailable",
    reason,
    message: "Git branches are unavailable for this folder.",
    branches: [],
    truncated: result.truncated,
  };
}

// HEAD is symbolic on a branch that has no commit yet: `for-each-ref` lists nothing for it, so the
// Workbench would show no branch for a fresh `git init` (#4491). Asked only when the list has no
// current entry, and then only of a repository that is provably unborn (`rev-parse --verify
// --quiet HEAD` exits 1): a truncated list or a detached HEAD is never read as an unborn branch.
// A read the deadline cut is returned as such: it must not pass for a repository without branches.
async function readUnbornBranch(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
): Promise<string | GitProcessResult | undefined> {
  const run = (args: readonly string[]): ReturnType<GitProcessRunner> =>
    options.runner([...GIT_BASE_ARGS, "-C", repo.repositoryRoot, ...args], {
      cwd: repo.repositoryRoot,
      maxBytes: options.maxStatusBytes,
      timeoutMs: options.timeoutMs,
      ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    });
  const head = await run(["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (gitReadTimedOut(head)) return head;
  if (head.exitCode !== 1) return undefined;
  const symbolic = await run(["symbolic-ref", "--quiet", "HEAD"]);
  if (gitReadTimedOut(symbolic)) return symbolic;
  const reference = symbolic.exitCode === 0 ? symbolic.stdout.trim() : "";
  if (!reference.startsWith("refs/heads/")) return undefined;
  const name = reference.slice("refs/heads/".length);
  return name.length > 0 && isSafeGitRefName(name) ? name : undefined;
}

export const handleGitBranches = gitHttpReadHandler(readGitBranches);
export const handleHttpGitBranches = withGitReadCancellation(handleGitBranches);

function listGitBranches(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
): Promise<GitProcessResult> {
  return options.runner(
    [
      ...GIT_BASE_ARGS,
      "-C",
      repo.repositoryRoot,
      "for-each-ref",
      "--format=%(refname:short)%00%(objectname)%00%(HEAD)%00",
      "refs/heads",
    ],
    gitProcessOptions(repo, options, options.maxStatusBytes),
  );
}

export async function readGitBranches(
  ctx: GitReadRequest,
  deps: UiHandlerDeps,
  rawOptions?: GitRouteOptions,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const options = optionsWithDefaults(rawOptions ?? deps.gitRouteOptions, ctx.correlationId);
    const repo = await ctx.resolve(options);
    if ("available" in repo) {
      return { status: 200, body: redacted(deps, unavailableBranchList(repo)) };
    }
    const result = await listGitBranches(repo, options);
    if (result.exitCode !== 0) {
      return {
        status: 200,
        body: redacted(deps, branchListFailure(repo, result)),
      };
    }
    const branches = parseBranches(result.stdout);
    const unbornBranch = branches.some((entry) => entry.current)
      ? undefined
      : await readUnbornBranch(repo, options);
    if (typeof unbornBranch === "object") {
      return { status: 200, body: redacted(deps, branchListFailure(repo, unbornBranch)) };
    }
    return {
      status: 200,
      body: redacted(deps, {
        schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
        root: repo.root,
        repositoryRoot: repo.repositoryRoot,
        available: true,
        state: "available",
        branches,
        ...(unbornBranch === undefined ? {} : { unbornBranch }),
        truncated: result.truncated,
      } satisfies GitBranchListResponse),
    };
  });
}

function validatePath(path: string | null): string | undefined {
  const trimmed = path?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  if (!isRootRelativeFileIdentifier(trimmed)) {
    throw new FilesError(400, "BAD_PATH", "The path must be relative to the selected root.");
  }
  return trimmed;
}

function requiredPath(path: string | null): string {
  const validated = validatePath(path);
  if (validated === undefined) {
    throw new FilesError(400, "BAD_PATH", "A path relative to the selected root is required.");
  }
  return validated;
}

function parseBooleanOption(value: string | null, name: string): boolean {
  if (value === null || value === "false") return false;
  if (value === "true") return true;
  throw new FilesError(400, "BAD_REQUEST", `${name} must be true or false.`);
}

function parsePositiveInteger(value: string | null, name: string): number {
  if (value === null || !/^[1-9]\d*$/u.test(value)) {
    throw new FilesError(400, "BAD_REQUEST", `${name} must be a positive integer.`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new FilesError(400, "BAD_REQUEST", `${name} must be a safe positive integer.`);
  }
  return parsed;
}

const GIT_PATH_UNVERIFIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.path.containment-unverified",
  category: "security",
  owner: "keiko-server",
  emitter: "gitRoutes.unverifiedGitPath",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["access-denied", "unresolvable"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-path-containment-unverified"],
  proofIds: ["git.path.containment-unverified.emitted-line"],
  releaseImpact: "patch",
});

// These say that the path leads nowhere: it is missing, or a loop of links nobody can follow. Only
// then does its folder decide whether it lies inside the selected root.
const NO_TARGET_ERROR_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

// Any other failure hides where the path leads. Windows, for one, refuses to follow a folder link
// that an ordinary account made during a remote session. A guard without an answer must not permit.
function unverifiedGitPath(error: unknown, log: DiffViewLog): FilesError {
  const code = fileSystemErrorCode(error) ?? "";
  log.sink.write(
    activityLogEvent(
      GIT_PATH_UNVERIFIED_OPERATION,
      { correlationId: correlationIdOrUnknown(log.correlationId) },
      { reason: ["EACCES", "EPERM"].includes(code) ? "access-denied" : "unresolvable" },
    ),
  );
  return new FilesError(
    400,
    "BAD_PATH",
    "Keiko could not verify that the path stays inside the selected root.",
  );
}

async function nearestExistingPath(
  path: string,
  boundary: string,
  log: DiffViewLog,
): Promise<string> {
  let current = path;
  while (containsPath(boundary, current)) {
    const resolved = await realpath(current).catch((error: unknown): undefined => {
      if (NO_TARGET_ERROR_CODES.has(fileSystemErrorCode(error) ?? "")) return undefined;
      throw unverifiedGitPath(error, log);
    });
    if (resolved !== undefined) return resolved;
    if (current === boundary) break;
    current = dirname(current);
  }
  return path;
}

async function assertContainedGitPath(
  repo: RepositoryContext,
  path: string,
  log: DiffViewLog,
): Promise<void> {
  const candidate = resolve(repo.realRoot, path);
  const resolved = await nearestExistingPath(candidate, repo.realRoot, log);
  if (!containsPath(repo.realRoot, resolved)) {
    throw new FilesError(400, "BAD_PATH", "The path must stay inside the selected root.");
  }
}

async function assertOptionalContainedGitPath(
  repo: RepositoryContext,
  path: string | undefined,
  log: DiffViewLog,
): Promise<void> {
  if (path !== undefined) await assertContainedGitPath(repo, path, log);
}

function gitPath(prefix: string, path: string | undefined): string | undefined {
  const normalizedPrefix = prefix === "." ? "" : prefix;
  if (path === undefined) return normalizedPrefix.length > 0 ? normalizedPrefix : undefined;
  const normalizedPath = platformGitPath(path, process.platform);
  return normalizedPrefix.length > 0 ? `${normalizedPrefix}/${normalizedPath}` : normalizedPath;
}

export function platformGitPath(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.replaceAll("\\", "/") : path;
}

function literalGitPathspec(path: string): string {
  return `:(literal)${path}`;
}

/**
 * The `-- <pathspec>` tail that confines a repository-wide git read to the SELECTED root. Empty
 * when the selected root IS the repository root — `rev-parse --show-prefix` reports "" there, an
 * unscoped read is already exactly the selected root, and appending a pathspec would only add
 * noise. `:(literal)` keeps a prefix that starts with `-` or with a pathspec-magic character from
 * being re-read by git as an option or a magic signature.
 *
 * This is the one translation from `RepositoryContext.selectedRootPrefix` to a WHOLE-root pathspec;
 * per-file reads compose the same prefix through `gitPath(prefix, path)` instead.
 */
export function selectedRootPathspecArgs(selectedRootPrefix: string): readonly string[] {
  const prefix = gitPath(selectedRootPrefix, undefined);
  return prefix === undefined ? [] : ["--", literalGitPathspec(prefix)];
}

function parseScope(input: string | null): GitDiffScope {
  if (input === null || input.length === 0) return "all";
  if (input === "all" || input === "worktree" || input === "staged") return input;
  throw new FilesError(400, "BAD_REQUEST", "The diff scope must be all, worktree, or staged.");
}

function parseStructuredScope(input: string | null): GitEditorDiffScope {
  if (input === "staged" || input === "unstaged") return input;
  throw new FilesError(400, "BAD_REQUEST", "The diff scope must be staged or unstaged.");
}

function gitProcessOptions(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
  maxBytes: number,
): GitProcessOptions {
  return {
    cwd: repo.repositoryRoot,
    maxBytes,
    timeoutMs: options.timeoutMs,
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
  };
}

function isExactUntrackedPath(result: GitProcessResult, path: string): boolean {
  return result.stdout.split("\0").includes(path);
}

interface UntrackedFileSnapshot {
  readonly bytes: Buffer;
  readonly mode: number;
  readonly truncated: boolean;
}

const NOFOLLOW_READ_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

interface SnapshotReadable {
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesRead: number }>;
}

export async function readBoundedSnapshotBytes(
  descriptor: SnapshotReadable,
  maxBytes: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(maxBytes + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const read = await descriptor.read(buffer, offset, buffer.length - offset, offset);
    if (read.bytesRead === 0) break;
    offset += read.bytesRead;
  }
  return buffer.subarray(0, offset);
}

function sameOpenFile(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.isFile() &&
    right.isFile() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function staleUntrackedPath(): FilesError {
  return new FilesError(
    409,
    "STALE_PATH",
    "The file changed before its Git diff could be prepared.",
  );
}

const STALE_PATH_ERROR_CODES = new Set(["ENOENT", "ENOTDIR", "ESTALE"]);

function fileSystemErrorCode(error: unknown): string | undefined {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}

export function rethrowSnapshotPathError(error: unknown): never {
  if (STALE_PATH_ERROR_CODES.has(fileSystemErrorCode(error) ?? "")) {
    throw staleUntrackedPath();
  }
  throw error;
}

export function rethrowSnapshotRaceError(error: unknown): never {
  if (fileSystemErrorCode(error) === "ELOOP") throw staleUntrackedPath();
  return rethrowSnapshotPathError(error);
}

async function readOpenSnapshot(
  candidate: string,
  resolved: string,
  boundary: string,
  maxBytes: number,
  observer: (() => Promise<void> | void) | undefined,
): Promise<UntrackedFileSnapshot> {
  const descriptor = await open(resolved, constants.O_RDONLY | NOFOLLOW_READ_FLAG).catch(
    rethrowSnapshotRaceError,
  );
  try {
    const before = await descriptor.stat({ bigint: true });
    const current = await realpath(candidate).catch(rethrowSnapshotRaceError);
    if (!containsPath(boundary, current)) {
      throw new FilesError(400, "BAD_PATH", "The path must stay inside the selected root.");
    }
    const currentStats = await stat(current, { bigint: true }).catch(rethrowSnapshotRaceError);
    if (!sameOpenFile(before, currentStats)) throw staleUntrackedPath();
    const buffer = await readBoundedSnapshotBytes(descriptor, maxBytes);
    const after = await descriptor.stat({ bigint: true });
    if (!sameOpenFile(before, after)) throw staleUntrackedPath();
    await observer?.();
    const finalPath = await realpath(candidate).catch(rethrowSnapshotRaceError);
    if (!containsPath(boundary, finalPath)) {
      throw new FilesError(400, "BAD_PATH", "The path must stay inside the selected root.");
    }
    const finalStats = await stat(finalPath, { bigint: true }).catch(rethrowSnapshotRaceError);
    if (!sameOpenFile(after, finalStats)) throw staleUntrackedPath();
    return {
      bytes: buffer.subarray(0, Math.min(buffer.length, maxBytes)),
      mode: Number(before.mode & 0o777n),
      truncated: buffer.length > maxBytes,
    };
  } finally {
    await descriptor.close();
  }
}

async function readContainedUntrackedSnapshot(
  repo: RepositoryContext,
  path: string,
  maxBytes: number,
  observer: (() => Promise<void> | void) | undefined,
): Promise<UntrackedFileSnapshot> {
  const candidate = resolve(repo.realRoot, path);
  const resolved = await realpath(candidate).catch(rethrowSnapshotPathError);
  if (!containsPath(repo.realRoot, resolved)) {
    throw new FilesError(400, "BAD_PATH", "The path must stay inside the selected root.");
  }
  return readOpenSnapshot(candidate, resolved, repo.realRoot, maxBytes, observer);
}

function hasCleanDiffStatus(result: GitProcessResult): boolean {
  return (
    result.refusal === undefined &&
    result.aborted !== true &&
    result.timedOut !== true &&
    stderrHoldsOnlyGitWarnings(result.stderr)
  );
}

// A close event can report zero even after the runner cancelled the read.
function failedDiff(result: GitProcessResult): GitProcessResult {
  return result.exitCode === 0 ? { ...result, exitCode: 1 } : result;
}

function normalizeNoIndexDiff(
  result: GitProcessResult,
  sourceTruncated: boolean,
  abortSignal: AbortSignal | undefined,
): GitProcessResult {
  // The snapshot is outside the checkout, but Git still reads the host's line-ending policy.
  // Exit 1 with only a warning is a real diff. A partial failed read is never a preview.
  const expectedDifference =
    (result.exitCode === 1 || isCapTerminatedTruncation(result)) &&
    abortSignal?.aborted !== true &&
    hasCleanDiffStatus(result) &&
    result.stdout.startsWith("diff --git ");
  return expectedDifference
    ? { ...result, exitCode: 0, truncated: result.truncated || sourceTruncated }
    : failedDiff(result);
}

/**
 * The runner kills git once its output reaches the byte cap, so a large tracked diff ends with a
 * signal. That cut is the bounded, truncated view the routes report, not a failed diff (#4113).
 * Only a run the cap itself ended counts (`isCapTerminatedTruncation`): a timeout, an abort, a
 * refusal, git error output or an exit status git chose on its own stays a failure. Git's own
 * `warning:` notices (a skipped rename search, an unreadable `.gitattributes`) are not error output
 * and must not turn a large diff into a failed one.
 */
function byteCapCutAsBoundedDiff(result: GitProcessResult): GitProcessResult {
  if (!hasCleanDiffStatus(result)) return failedDiff(result);
  if (!result.truncated) return result;
  return isCapTerminatedTruncation(result) && result.stdout.startsWith("diff --git ")
    ? { ...result, exitCode: 0 }
    : failedDiff(result);
}

async function runSnapshotDiff(
  options: NormalizedGitRouteOptions,
  path: string,
  snapshot: UntrackedFileSnapshot,
  maxBytes: number,
): Promise<DiffRun> {
  const snapshotRoot = makeTempDirectory("keiko-git-diff-");
  try {
    const snapshotPath = resolve(snapshotRoot, ...path.split("/"));
    if (!containsPath(snapshotRoot, snapshotPath)) throw staleUntrackedPath();
    await mkdir(dirname(snapshotPath), { recursive: true, mode: 0o700 });
    await writeFile(snapshotPath, snapshot.bytes, { flag: "wx", mode: 0o600 });
    await chmod(snapshotPath, snapshot.mode);
    lendTempDirectories([snapshotRoot]);
    const args = [
      ...GIT_BASE_ARGS,
      "-C",
      snapshotRoot,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-index",
      "--",
      "/dev/null",
      path,
    ];
    const processOptions: GitProcessOptions = {
      cwd: snapshotRoot,
      maxBytes,
      timeoutMs: options.timeoutMs,
      ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
      // `git diff --no-index` exits 1 to say "the files differ" — the successful outcome this
      // call exists to produce, which `normalizeNoIndexDiff` below turns back into exit 0.
      // Without declaring it, the observation layer would write a `warn` line under every
      // healthy untracked-file diff and the log would contradict the 200 the route returns.
      expectedExitCodes: [1],
    };
    const result = await options.runner(args, processOptions);
    const normalized = normalizeNoIndexDiff(result, snapshot.truncated, options.abortSignal);
    if (snapshot.truncated) return normalized;
    return await withDiffTotals(normalized, args, options.runner, processOptions);
  } finally {
    await rm(snapshotRoot, { recursive: true, force: true });
  }
}

async function runUntrackedDiff(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
  gitRelativePath: string,
  selectedPath: string,
  original: GitProcessResult,
  maxBytes: number,
): Promise<DiffRun> {
  const untracked = await options.runner(
    [
      ...GIT_BASE_ARGS,
      "-C",
      repo.repositoryRoot,
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      literalGitPathspec(gitRelativePath),
    ],
    gitProcessOptions(repo, options, options.maxStatusBytes),
  );
  if (untracked.exitCode !== 0 || !hasCleanDiffStatus(untracked)) return failedDiff(untracked);
  if (untracked.truncated) return { ...untracked, exitCode: 1, stdout: "" };
  if (!isExactUntrackedPath(untracked, gitRelativePath) || isWriterStagingName(gitRelativePath))
    return original;
  const snapshot = await readContainedUntrackedSnapshot(
    repo,
    selectedPath,
    maxBytes,
    options.snapshotReadObserver,
  );
  return runSnapshotDiff(options, gitRelativePath, snapshot, maxBytes);
}

function diffPathArgs(path: string | undefined, exact: boolean): readonly string[] {
  if (path === undefined) return [];
  const args = ["--", literalGitPathspec(path)];
  // Git descends directory pathspecs even in literal mode. Exclude children while keeping
  // the exact leaf, including a deleted file that cannot be checked on the current disk.
  if (exact) args.push(`:(exclude,literal)${path}/`);
  return args;
}

// Between two files Git notes a file in conflict as `* Unmerged path …`. That is no part of a diff,
// and a reader took it for a broken line of the file above. A diff's own lines never start with `*`.
function withoutUnmergedNotes(result: GitProcessResult): GitProcessResult {
  if (!result.stdout.includes("* Unmerged path ")) return result;
  return { ...result, stdout: result.stdout.replace(/^\* Unmerged path .*\n?/gmu, "") };
}

async function runDiff(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
  staged: boolean,
  path: string | undefined,
  bounds: { readonly maxBytes?: number; readonly exactPath?: true } = {},
): Promise<DiffRun> {
  const maxBytes = bounds.maxBytes ?? options.maxDiffBytes;
  const relativePath = gitPath(repo.selectedRootPrefix, path);
  const args = [
    ...GIT_BASE_ARGS,
    "-C",
    repo.repositoryRoot,
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    // A file in conflict has no staged version. Without a side to compare with, Git answers with its
    // three-column form, which no reader here shows; against "ours" the conflict is an ordinary
    // change that names both sides. A file without a conflict is compared as before.
    staged ? "--cached" : "--ours",
    ...diffPathArgs(relativePath, bounds.exactPath === true),
  ];
  const result = byteCapCutAsBoundedDiff(
    withoutUnmergedNotes(
      await options.runner(args, {
        ...gitProcessOptions(repo, options, maxBytes),
        expectedTruncation: true,
      }),
    ),
  );
  if (
    staged ||
    path === undefined ||
    relativePath === undefined ||
    result.exitCode !== 0 ||
    result.truncated ||
    result.stdout.length > 0
  ) {
    return withDiffTotals(result, args, options.runner, gitProcessOptions(repo, options, maxBytes));
  }
  return runUntrackedDiff(repo, options, relativePath, path, result, maxBytes);
}

// A branch switch or commit keeps the checkout. Reinitialising at the same path or replacing
// the linked worktree marker does not. Never follow a redirected marker to obtain an identity.
export async function gitCommitDraftOwner(
  root: string,
  report: (error: unknown) => void,
): Promise<string | undefined> {
  const marker = await lstat(join(root, ".git"), { bigint: true }).catch((error: unknown) => {
    // A folder without a marker has no identity to prove; any other failure is worth a record.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error);
    return undefined;
  });
  if (!marker || marker.ino === 0n || !(marker.isDirectory() || marker.isFile())) return undefined;
  const identity = [root, marker.dev, marker.ino, marker.birthtimeNs];
  if (marker.isFile()) identity.push(marker.ctimeNs);
  return createHash("sha256").update(identity.join("\0")).digest("hex");
}

async function pairedDraftIdentity(
  ctx: GitReadRequest,
  deps: UiHandlerDeps,
  root: string,
): Promise<{ readonly commitDraftOwner?: string }> {
  if (ctx.pairedStatus !== true) return {};
  const report = operationStateReporter(ctx, deps, "/api/git/status");
  const commitDraftOwner = await gitCommitDraftOwner(root, report);
  return commitDraftOwner === undefined ? {} : { commitDraftOwner };
}

function windowStatusFilter(
  ctx: GitReadRequest,
  root: string,
  includeIgnored: boolean,
  path: string | undefined,
): ((path: string) => boolean) | undefined {
  const hide = parseBooleanOption(ctx.parameter("hideKeikoFiles"), "hideKeikoFiles");
  return hide && !includeIgnored && path === undefined
    ? keikoFileFilter(root, keikoDataFolders())
    : undefined;
}

export const handleGitStatus = gitHttpReadHandler(readGitStatus);
export const handleHttpGitStatus = withGitReadCancellation(handleGitStatus);

// eslint-disable-next-line max-lines-per-function
export async function readGitStatus(
  ctx: GitReadRequest,
  deps: UiHandlerDeps,
  rawOptions?: GitRouteOptions,
): Promise<RouteResult> {
  return runFilesHandler(
    // eslint-disable-next-line max-lines-per-function
    async () => {
      const options = optionsWithDefaults(rawOptions ?? deps.gitRouteOptions, ctx.correlationId);
      const includeIgnored = parseBooleanOption(ctx.parameter("includeIgnored"), "includeIgnored");
      const path = validatePath(ctx.parameter("path"));
      const repo = await ctx.resolve(options);
      if ("available" in repo) {
        const body = { ...repo, maxChanges: options.maxChanges };
        return { status: 200, body: redacted(deps, body) };
      }
      await assertOptionalContainedGitPath(repo, path, diffViewLog(ctx, deps, rawOptions));
      const relativePath = gitPath(repo.selectedRootPrefix, path);
      const statusRun = await options.runner(
        [
          ...GIT_BASE_ARGS,
          "-C",
          repo.repositoryRoot,
          "status",
          "--porcelain=v1",
          "-z",
          "--branch",
          "--untracked-files=all",
          ...(includeIgnored ? ["--ignored=matching"] : []),
          "--",
          ...(relativePath === undefined ? [] : [literalGitPathspec(relativePath)]),
        ],
        {
          cwd: repo.repositoryRoot,
          maxBytes: options.maxStatusBytes,
          timeoutMs: options.timeoutMs,
          // A cap-terminated status is the bounded, truncated answer, not a failed git run (#4113).
          expectedTruncation: true,
          ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
        },
      );
      const status = settleCapCutStatus(statusRun, {
        format: "v1",
        surface: "status",
        maxBytes: options.maxStatusBytes,
        log: diffViewLog(ctx, deps, rawOptions),
      });
      if (status.exitCode !== 0) {
        const reason = classifyFailure(status);
        const body = genericUnavailable(
          repo.root,
          reason,
          reason === "unsafe-repository"
            ? "Git blocked this repository because its ownership is unsafe."
            : "Git status is unavailable for this folder.",
        );
        return {
          status: 200,
          body: redacted(deps, { ...body, maxChanges: options.maxChanges }),
        };
      }
      const body = parseStatus(
        status.stdout,
        repo.root,
        repo.repositoryRoot,
        repo.selectedRootPrefix,
        options.maxChanges,
        status.truncated,
        { scopedPath: path, owns: windowStatusFilter(ctx, repo.realRoot, includeIgnored, path) },
      );
      logHiddenKeikoFiles(diffViewLog(ctx, deps, rawOptions), body, options.maxStatusBytes);
      const untrackedDirectories = includeIgnored
        ? await untrackedDirectoryMetadata(repo, options, body)
        : undefined;
      const headState = await readHeadState(
        repo,
        options,
        operationStateReporter(ctx, deps, "/api/git/status"),
      );
      const redactedBody = redacted(deps, {
        ...body,
        ...headState,
        ...(untrackedDirectories === undefined ? {} : { untrackedDirectories }),
      });

      const pathFiltered = path !== undefined;
      return {
        status: 200,
        body: await withStagedDigest(
          repo,
          options,
          { ...redactedBody, ...(await pairedDraftIdentity(ctx, deps, repo.repositoryRoot)) },
          pathFiltered,
        ),
      };
    },
  );
}

/**
 * Records, with the route's correlation id, a repository whose operation state Keiko could not
 * read. The read itself goes on without the fact; every write refuses on the same state.
 */
export function operationStateReporter(
  ctx: Pick<RouteContext, "correlationId">,
  deps: UiHandlerDeps,
  routeTemplate: string,
): (error: unknown) => void {
  return (error) => {
    emitServerDiagnostic(
      deps.diagnostics,
      serverDiagnosticFromError({
        correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
        operation: `GET ${routeTemplate}`,
        source: "git-routes",
        error,
        redact: (value): string => String(deps.redactor(value)),
      }),
    );
  };
}

/**
 * The merge, rebase, cherry-pick or revert the repository is in the middle of. A state Keiko cannot
 * read is reported and left out of the read; the write paths refuse on the same state.
 */
export async function readOperationInProgress(
  repositoryRoot: string,
  reportUnreadable: (error: unknown) => void,
): Promise<GitOperationInProgress | undefined> {
  try {
    return await gitOperationInProgressKind(repositoryRoot);
  } catch (error) {
    reportUnreadable(error);
    return undefined;
  }
}

/**
 * The commit HEAD names and the operation the repository is in the middle of. The v1 status header
 * carries neither, so they are read apart; a read that fails leaves the field out.
 */
async function readHeadState(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
  reportUnreadable: (error: unknown) => void,
): Promise<{
  readonly headCommit?: string;
  readonly operationInProgress?: GitOperationInProgress;
}> {
  const [head, operationInProgress] = await Promise.all([
    options.runner(
      [...GIT_BASE_ARGS, "-C", repo.repositoryRoot, "rev-parse", "--verify", "--quiet", "HEAD"],
      {
        cwd: repo.repositoryRoot,
        maxBytes: 1024,
        timeoutMs: options.timeoutMs,
        // An unborn branch has no commit: exit 1 is the answer, not a failed run.
        expectedExitCodes: [1],
        ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
      },
    ),
    readOperationInProgress(repo.repositoryRoot, reportUnreadable),
  ]);
  const headCommit = head.exitCode === 0 ? head.stdout.trim() : "";
  return {
    ...(isGitObjectId(headCommit) ? { headCommit } : {}),
    ...(operationInProgress === undefined ? {} : { operationInProgress }),
  };
}

// The identity of what is staged: Git's raw listing of the staged changes names each path with its
// modes and object ids, never its content, so the same path staged again with other content gets
// another digest (PR #4568 review). A listing Git cannot give, or one cut at its cap, yields none.
// The digest names the whole index, which is what a commit takes. The shown `stagedCount` counts
// only the capped, possibly folder- or path-scoped change list, so a cut, folder-scoped or
// `path`-filtered status reads the digest even when it shows nothing staged (PR #4568 audit and
// review); a complete, unfiltered repository-wide status with nothing staged needs none.
async function withStagedDigest<
  Body extends { readonly stagedCount: number; readonly truncated: boolean },
>(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
  body: Body,
  pathFiltered: boolean,
): Promise<Body & { readonly stagedDigest?: string }> {
  const partialView = body.truncated || pathFiltered || repo.selectedRootPrefix !== "";
  if (body.stagedCount === 0 && !partialView) return body;
  const stagedDigest = await stagedChangesDigest(repo, options);
  return stagedDigest === undefined ? body : { ...body, stagedDigest };
}

async function stagedChangesDigest(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
): Promise<string | undefined> {
  const listing = await options.runner(
    [
      ...GIT_BASE_ARGS,
      "-C",
      repo.repositoryRoot,
      "diff",
      "--cached",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-ext-diff",
      "--no-textconv",
    ],
    gitProcessOptions(repo, options, options.maxStatusBytes),
  );
  // An empty listing: nothing is staged anywhere in the repository.
  if (listing.exitCode !== 0 || listing.truncated || listing.stdout.length === 0) return undefined;
  return createHash("sha256").update(listing.stdout).digest("hex");
}

function prepareDiffContext<Scope>(
  ctx: GitReadRequest,
  deps: UiHandlerDeps,
  rawOptions: GitRouteOptions | undefined,
  scopeParser: (value: string | null) => Scope,
): {
  readonly options: ReturnType<typeof optionsWithDefaults>;
  readonly scope: Scope;
  readonly path: string | undefined;
  readonly repository: ReturnType<typeof resolveRepository>;
} {
  const options = optionsWithDefaults(rawOptions ?? deps.gitRouteOptions, ctx.correlationId);
  const scope = scopeParser(ctx.parameter("scope"));
  const path = validatePath(ctx.parameter("path"));
  return { options, scope, path, repository: ctx.resolve(options) };
}

function diffViewLog(
  ctx: Pick<RouteContext, "correlationId">,
  deps: UiHandlerDeps,
  rawOptions: GitRouteOptions | undefined,
): DiffViewLog {
  const sink = (rawOptions ?? deps.gitRouteOptions)?.activityLog ?? processServerLogSink();
  return { sink, correlationId: ctx.correlationId };
}

export const handleGitDiff = withGitReadCancellation(
  gitHttpReadHandler(readGitDiff),
  GIT_DIFF_CANCELLED,
);

// eslint-disable-next-line max-lines-per-function
export async function readGitDiff(
  ctx: GitReadRequest,
  deps: UiHandlerDeps,
  rawOptions?: GitRouteOptions,
): Promise<RouteResult> {
  return runGitDiffHandler(
    ctx,
    deps,
    // eslint-disable-next-line max-lines-per-function
    async () => {
      const { options, scope, path, repository } = prepareDiffContext(
        ctx,
        deps,
        rawOptions,
        parseScope,
      );
      const repo = await repository;
      const cancelledBeforeRead = gitReadCancellation(
        options.abortSignal,
        ctx.correlationId,
        GIT_DIFF_CANCELLED,
      );
      if (cancelledBeforeRead !== undefined) return cancelledBeforeRead;
      if ("available" in repo) {
        const body: GitRepositoryDiffResponse = {
          schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
          root: repo.root,
          state: repo.state,
          available: false,
          reason: repo.reason,
          path,
          scope,
          diff: "",
          truncated: false,
          maxBytes: options.maxDiffBytes,
        };
        return { status: 200, body: redacted(deps, body) };
      }
      await assertOptionalContainedGitPath(repo, path, diffViewLog(ctx, deps, rawOptions));
      const bounds = ctx.exactDiffPath === true ? { exactPath: true as const } : undefined;
      const runs =
        scope === "all"
          ? await Promise.all([
              runDiff(repo, options, true, path, bounds),
              runDiff(repo, options, false, path, bounds),
            ])
          : [await runDiff(repo, options, scope === "staged", path, bounds)];
      const cancelledAfterRead = gitReadCancellation(
        options.abortSignal,
        ctx.correlationId,
        GIT_DIFF_CANCELLED,
      );
      if (cancelledAfterRead !== undefined) return cancelledAfterRead;
      if (runs.some(gitReadTimedOut)) return rawDiffFailure(ctx, deps, "GIT_READ_TIMEOUT");
      const failed = runs.find((result) => result.exitCode !== 0);
      if (failed !== undefined) {
        const reason = unavailableDiffReason(failed);
        if (reason !== undefined) {
          const body: GitRepositoryDiffResponse = {
            schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
            root: repo.root,
            repositoryRoot: repo.repositoryRoot,
            state: reason === "unsafe-repository" ? "unsafe" : "unavailable",
            available: false,
            reason,
            path,
            scope,
            diff: "",
            truncated: failed.truncated,
            maxBytes: options.maxDiffBytes,
          };
          return { status: 200, body: redacted(deps, body) };
        }
        return rawDiffFailure(ctx, deps, "GIT_DIFF_FAILED");
      }
      const body: GitRepositoryDiffResponse = {
        schemaVersion: GIT_REPOSITORY_SCHEMA_VERSION,
        root: repo.root,
        repositoryRoot: repo.repositoryRoot,
        state: "available",
        available: true,
        path,
        scope,
        ...boundedMergedGitDiff(runs, options.maxDiffBytes),
        maxBytes: options.maxDiffBytes,
      };
      return {
        status: 200,
        body: redactedDiffViewBody(deps, body, diffViewLog(ctx, deps, rawOptions)),
      };
    },
    GIT_DIFF_ROUTE_TEMPLATE,
  );
}

function boundedMergedGitDiff(
  runs: readonly DiffRun[],
  maxBytes: number,
): Pick<GitRepositoryDiffResponse, "diff" | "truncated" | "lineTotals"> {
  const rawDiff = runs
    .map((result) => result.stdout)
    .filter((entry) => entry.length > 0)
    .join("\n");
  const exceedsLimit = Buffer.byteLength(rawDiff, "utf8") > maxBytes;
  const diff = exceedsLimit
    ? Buffer.from(rawDiff, "utf8").subarray(0, maxBytes).toString("utf8")
    : rawDiff;
  const truncated = exceedsLimit || runs.some((result) => result.truncated);
  const lineTotals = truncated ? mergedTailTotals(runs, diff) : undefined;
  return {
    ...(lineTotals === undefined ? {} : { lineTotals }),
    diff,
    truncated,
  };
}

function boundedProcessOutput(
  result: GitProcessResult,
  maxBytes: number,
): {
  readonly text: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
} {
  const bytes = Buffer.byteLength(result.stdout, "utf8");
  return {
    text:
      bytes <= maxBytes
        ? result.stdout
        : Buffer.from(result.stdout, "utf8").subarray(0, maxBytes).toString("utf8"),
    totalBytes: result.truncated ? Math.max(bytes, maxBytes + 1) : bytes,
    truncated: result.truncated || bytes > maxBytes,
  };
}

function isUnavailableReadFailure(result: GitProcessResult): boolean {
  return classifyGitFailure(result) === "unsafe-repository";
}

function correlatedGitError(
  ctx: Pick<RouteContext, "correlationId">,
  code: string,
  message: string,
): RouteResult {
  return {
    status: 500,
    body: errorBody(code, message, ctx.correlationId ?? randomUUID()),
  };
}

const GIT_READ_TIMEOUT_MESSAGE = "The Git read timed out.";

// A combined view runs two Git processes. Keep their individual failure lines and report
// one body-free diagnostic for the read the person requested, including a deadline failure.
function rawDiffFailure(
  ctx: Pick<RouteContext, "correlationId">,
  deps: UiHandlerDeps,
  code: "GIT_READ_TIMEOUT" | "GIT_DIFF_FAILED",
): RouteResult {
  const timeout = code === "GIT_READ_TIMEOUT";
  return {
    status: timeout ? 504 : 500,
    body: gitReadErrorBody(
      ctx,
      deps,
      new GitRouteReadError(timeout ? "ETIMEDOUT" : code),
      code,
      timeout ? GIT_READ_TIMEOUT_MESSAGE : "Git diff is unavailable for this folder.",
      "The bounded diff read was unavailable.",
      GIT_DIFF_ROUTE_TEMPLATE,
    ),
  };
}

class GitRouteReadError extends Error {
  public constructor(public readonly code: string) {
    super("Git read failed.");
    this.name = "GitRouteReadError";
  }
}

// The declared route templates `gitReadErrorBody` reports as `operation` — literal constants, not
// derived from any live request, so the two routes sharing `runGitDiffHandler` can never be
// confused for one another and neither can ever carry a request-supplied segment. Exported so
// `routes.ts` registers these exact strings as the route `pattern` too: one declaration used by
// both the route table and this diagnostic, so a renamed route pattern cannot leave this file
// silently reporting the old path.
export const GIT_DIFF_ROUTE_TEMPLATE = "/api/git/diff";
export const GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE = "/api/git/diff/structured";

// `routeTemplate` is the DECLARED route pattern the caller is answering for (e.g.
// `"/api/git/diff"`), never `ctx.url.pathname` — the live request path is not read here, so a
// route registered without path parameters can never leak one, and a future dynamic segment on
// one of these routes could not smuggle a customer-chosen value through this diagnostic either.
function gitReadErrorBody(
  ctx: Pick<RouteContext, "correlationId">,
  deps: UiHandlerDeps,
  error: unknown,
  code: string,
  message: string,
  summary: ServerDiagnosticSummary,
  routeTemplate: string,
): ReturnType<typeof errorBody> {
  const correlationId = ctx.correlationId ?? randomUUID();
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: `GET ${routeTemplate}`,
      source: "git-routes",
      error,
      summary,
      redact: (value): string => String(deps.redactor(value)),
    }),
  );
  return errorBody(code, message, correlationId);
}

async function runGitDiffHandler(
  ctx: Pick<RouteContext, "correlationId">,
  deps: UiHandlerDeps,
  work: () => Promise<RouteResult>,
  routeTemplate: string,
): Promise<RouteResult> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof FilesError)) {
      return {
        status: 500,
        body: gitReadErrorBody(
          ctx,
          deps,
          error,
          "GIT_DIFF_FAILED",
          "Git diff is unavailable for this folder.",
          "The bounded diff read was unavailable.",
          routeTemplate,
        ),
      };
    }
    const correlated = error.code === "BAD_PATH" || error.code === "STALE_PATH";
    return {
      status: error.status,
      body: correlated
        ? gitReadErrorBody(
            ctx,
            deps,
            error,
            error.code,
            error.message,
            "The bounded diff read was unavailable.",
            routeTemplate,
          )
        : errorBody(error.code, error.message),
    };
  }
}

function stageableFile(file: GitEditorDiffResponse["files"][number]): boolean {
  return file.layer === "worktree" && file.status === "modified" && !file.binary && !file.truncated;
}

function offerHunkStaging(
  parsed: ReturnType<typeof parseGitEditorUnifiedDiff>,
  patch: string,
  deps: UiHandlerDeps,
): GitEditorDiffResponse["files"] {
  const file = parsed.files[0];
  if (
    parsed.truncated ||
    parsed.files.length !== 1 ||
    file === undefined ||
    !stageableFile(file) ||
    !patch.startsWith("diff --git ")
  )
    return parsed.files;
  // The field named header is always suppressed on the wire and carries
  // Git's optional function heading, outside the patch body. Only admit
  // selections whose displayed path and every content line are unmasked.
  const preview = { path: file.path, lines: file.hunks.map((hunk) => hunk.lines) };
  if (JSON.stringify(redacted(deps, preview)) !== JSON.stringify(preview)) return parsed.files;
  const digest = createHash("sha256").update(patch).digest("hex");
  return [
    {
      ...file,
      hunks: file.hunks.map((hunk) => ({
        ...hunk,
        stageId: digest + ":" + String(hunk.oldStart),
      })),
    },
  ];
}

function structuredDiffBody(
  deps: UiHandlerDeps,
  scope: GitEditorDiffScope,
  repo: RepositoryContext,
  result: DiffRun,
): GitEditorDiffResponse {
  const output = boundedProcessOutput(result, GIT_EDITOR_DIFF_MAX_BYTES);
  const parsed = parseGitEditorUnifiedDiff(output.text, {
    scope,
    selectedRootPrefix: repo.selectedRootPrefix,
    processTruncated: output.truncated,
    lineTotals: result.lineTotals,
  });
  return {
    schemaVersion: GIT_EDITOR_SCHEMA_VERSION,
    scope,
    files: offerHunkStaging(parsed, output.text, deps),
    truncated: parsed.truncated,
    totalFiles: parsed.totalFiles,
    totalBytes: output.totalBytes,
    maxBytes: GIT_EDITOR_DIFF_MAX_BYTES,
    maxFiles: GIT_EDITOR_DIFF_MAX_FILES,
  };
}

// A deadline or cancellation can occur while Git is closing. Keep the actual exit code in the
// Activity Log, then reject incomplete output before any HTTP read parses it.
function completeGitReadRunner(observed: GitProcessRunner): GitProcessRunner {
  return async (args, options): Promise<GitProcessResult> => {
    const result = await observed(args, options);
    if (result.exitCode !== 0 || (result.aborted !== true && !gitReadTimedOut(result)))
      return result;
    return { ...result, exitCode: null, stdout: "" };
  };
}

function gitReadTimedOut(result: GitProcessResult): boolean {
  return result.timedOut === true && classifyGitFailure(result) === "timeout";
}

// Only these process failures have a repository-level unavailable diff response.
function unavailableDiffReason(
  result: GitProcessResult,
): "unsafe-repository" | "git-missing" | undefined {
  const reason = classifyFailure(result);
  return reason === "unsafe-repository" || reason === "git-missing" ? reason : undefined;
}

// Diff and blame cannot represent a failed process as a partial or empty success.
function gitReadTimeout(ctx: Pick<RouteContext, "correlationId">): RouteResult {
  return {
    status: 504,
    body: errorBody(
      "GIT_READ_TIMEOUT",
      GIT_READ_TIMEOUT_MESSAGE,
      ctx.correlationId ?? randomUUID(),
    ),
  };
}

function editorGitError(
  ctx: Pick<RouteContext, "correlationId">,
  operation: "diff" | "blame",
): RouteResult {
  return operation === "diff"
    ? correlatedGitError(ctx, "GIT_DIFF_FAILED", "Git diff is unavailable for this folder.")
    : correlatedGitError(ctx, "GIT_BLAME_FAILED", "Git blame is unavailable for this folder.");
}

function editorRepositoryError(
  ctx: Pick<RouteContext, "correlationId">,
  reason: GitRepositoryStatusResponse["reason"],
  operation: "diff" | "blame",
): RouteResult | undefined {
  if (reason === "timeout") return gitReadTimeout(ctx);
  if (reason === "git-missing" || reason === "git-error") return editorGitError(ctx, operation);
  return undefined;
}

export async function handleGitStructuredDiff(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  rawOptions?: GitRouteOptions,
): Promise<RouteResult> {
  return runGitDiffHandler(
    ctx,
    deps,
    async () => {
      const { options, scope, path, repository } = prepareDiffContext(
        gitHttpReadRequest(ctx, deps),
        deps,
        gitHttpReadOptions(rawOptions, deps),
        parseStructuredScope,
      );
      const repo = await repository;
      if ("available" in repo) {
        return (
          editorRepositoryError(ctx, repo.reason, "diff") ??
          unavailableEditorGitRead(deps, unavailableStructuredDiff(scope))
        );
      }
      if (path !== undefined)
        await assertContainedGitPath(repo, path, diffViewLog(ctx, deps, rawOptions));
      const result = await runDiff(repo, options, scope === "staged", path, {
        maxBytes: GIT_EDITOR_DIFF_MAX_BYTES,
      });
      if (gitReadTimedOut(result)) return gitReadTimeout(ctx);
      if (result.exitCode !== 0) {
        if (isUnavailableReadFailure(result)) {
          return unavailableEditorGitRead(deps, unavailableStructuredDiff(scope));
        }
        return editorGitError(ctx, "diff");
      }
      return {
        status: 200,
        body: redacted(deps, structuredDiffBody(deps, scope, repo, result)),
      };
    },
    GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE,
  );
}

export const handleHttpGitStructuredDiff = withGitReadCancellation(
  handleGitStructuredDiff,
  GIT_DIFF_CANCELLED,
);

function parseBlameRequest(ctx: GitReadRequest): GitEditorBlameRequest {
  const request = {
    schemaVersion: GIT_EDITOR_SCHEMA_VERSION,
    path: requiredPath(ctx.parameter("path")),
    startLine: parsePositiveInteger(ctx.parameter("startLine"), "startLine"),
    maxLines: parsePositiveInteger(ctx.parameter("maxLines"), "maxLines"),
  };
  const parsed = parseGitEditorBlameRequest(request);
  if (!parsed.ok) {
    throw new FilesError(400, "BAD_REQUEST", "The blame range is invalid.");
  }
  if (parsed.value.startLine + parsed.value.maxLines - 1 > Number.MAX_SAFE_INTEGER) {
    throw new FilesError(400, "BAD_REQUEST", "The blame range is too large.");
  }
  return parsed.value;
}

async function runBlame(
  repo: RepositoryContext,
  options: NormalizedGitRouteOptions,
  request: GitEditorBlameRequest,
): Promise<GitProcessResult> {
  const endLine = request.startLine + request.maxLines - 1;
  const path = gitPath(repo.selectedRootPrefix, request.path) ?? request.path;
  return await options.runner(
    [
      ...GIT_BASE_ARGS,
      "-C",
      repo.repositoryRoot,
      "blame",
      "--line-porcelain",
      "--no-textconv",
      "-L",
      `${String(request.startLine)},${String(endLine)}`,
      "--",
      path,
    ],
    {
      cwd: repo.repositoryRoot,
      maxBytes: GIT_EDITOR_BLAME_MAX_BYTES,
      timeoutMs: options.timeoutMs,
      ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    },
  );
}

function blameBody(
  request: GitEditorBlameRequest,
  result: GitProcessResult,
): GitEditorBlameResponse {
  const output = boundedProcessOutput(result, GIT_EDITOR_BLAME_MAX_BYTES);
  const parsed = parseGitBlamePorcelain(output.text, {
    maxLines: request.maxLines,
    processTruncated: output.truncated,
  });
  return {
    schemaVersion: GIT_EDITOR_SCHEMA_VERSION,
    path: request.path,
    startLine: request.startLine,
    lines: parsed.lines,
    truncated: parsed.truncated,
    totalLines: parsed.totalLines,
    totalBytes: output.totalBytes,
    maxBytes: GIT_EDITOR_BLAME_MAX_BYTES,
    maxLines: GIT_EDITOR_BLAME_MAX_LINES,
  };
}

export const handleGitBlame = gitHttpReadHandler(readGitBlame);
export const handleHttpGitBlame = withGitReadCancellation(handleGitBlame);

export async function readGitBlame(
  ctx: GitReadRequest,
  deps: UiHandlerDeps,
  rawOptions?: GitRouteOptions,
): Promise<RouteResult> {
  return runFilesHandler(async () => {
    const options = optionsWithDefaults(rawOptions ?? deps.gitRouteOptions, ctx.correlationId);
    const request = parseBlameRequest(ctx);
    const repo = await ctx.resolve(options);
    if ("available" in repo) {
      return (
        editorRepositoryError(ctx, repo.reason, "blame") ??
        unavailableEditorGitRead(deps, unavailableBlame(request))
      );
    }
    await assertContainedGitPath(repo, request.path, diffViewLog(ctx, deps, rawOptions));
    const result = await runBlame(repo, options, request);
    if (gitReadTimedOut(result)) return gitReadTimeout(ctx);
    if (result.exitCode !== 0) {
      if (isUnavailableReadFailure(result)) {
        return unavailableEditorGitRead(deps, unavailableBlame(request));
      }
      return editorGitError(ctx, "blame");
    }
    return { status: 200, body: redacted(deps, blameBody(request, result)) };
  });
}
