import { machineTransport } from "../gitMachineTransport.js";
import {
  isGitObjectId,
  isSafeGitRefName,
} from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { readGitHubFetchRefspecs, standardTrackingRefspec } from "./githubFetchRefspecs.js";
// Bounded fetch/pull sync execution core (Issue #1573, Epic #1572).
//
// fetch/pull are NOT governed mutations: they have no `GitDeliveryActionKind` and do NOT enter the
// #472 `runGitMutation` kernel. That taxonomy is frozen (#1572 reuse contract §3); widening it to add
// fetch/pull would weaken the governed control plane. Instead this module mirrors the push route
// STRUCTURE while reusing the hardened, fixed-arg process runner (`defaultGitProcessRunner`) and the
// shared porcelain-v2 parser. Two operations:
//
//   * buildSyncPreview — READ-ONLY readiness: parse `status --porcelain=v2 --branch` + remote names to
//       compute branch/detached/upstream/ahead/behind/hasRemote/hasUpstream/dirty + an executable gate
//       and a typed blockReason.
//   * runSyncExecute — requires an executable preview before running the bounded fetch/pull command,
//       classifies exitCode/stderr/stdout/truncated, and re-reads ahead/behind after success.
//
// Pure parsing lives in gitPorcelainStatus.ts; this module owns only the bounded process effect and
// the deterministic outcome classifier. Both are seam-injectable for tests.

import type {
  GitSyncBlockReason,
  GitSyncOperation,
  GitSyncOutcome,
  GitSyncPreview,
  GitUpstreamSummary,
} from "@oscharko-dev/keiko-contracts";
import { GIT_SYNC_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-sync";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import {
  classifyGitRemoteFailure,
  createGitProcessRunner,
  GIT_BASE_ARGS,
  gitWorktreeWriteRunner,
  networkGitEnv,
  type GitProcessOptions,
  type GitRemoteFailureReason,
} from "@oscharko-dev/keiko-git";
import {
  defaultGitNetworkProcessRunner,
  defaultGitProcessRunner,
  type GitProcessResult,
  type GitProcessRunner,
} from "../gitRoutes.js";
import {
  HumanWriteGateTimeoutError,
  WorkspaceWriteWaitCancelledError,
  runHumanWorkspaceWrite,
} from "../coding-runtime/nativeWriteGate.js";
import {
  withReservedCodingCheckout,
  type ReserveCodingCheckout,
} from "../coding-runtime/codingRunAdmission.js";
import { recordWriteGateTimeout } from "../coding-runtime/opencodeRevert.js";
import { parsePorcelainV2Branch, type PorcelainV2Status } from "../gitPorcelainStatus.js";
import { observedGitRunner } from "../gitProcessActivity.js";
import { settleCapCutStatus, type BoundedStatusLog } from "../gitStatusBounded.js";
import type { ServerLogSink } from "../observability/index.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { GitDeliveryApprovalStore } from "./approvalStore.js";
import { releaseAbandonedLocksBefore } from "./abandonedGitLocks.js";
import { logGitDeliveryNoSpawnRefusal } from "./execution.js";
import {
  configuredSyncRemote,
  connectedSyncDestination,
  runGitHubNativeSync,
  type GitHubNativeSyncDeps,
  type GitHubSyncTransportResult,
} from "./githubNativeSync.js";
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  gitOperationInProgressKind,
  type GitOperationInProgressKind,
} from "@oscharko-dev/keiko-workspace/internal/git-index";
import { isDenied } from "@oscharko-dev/keiko-workspace";
import {
  readHeadCommit,
  recoverStoppedPull,
  createPullJoinWitness,
  type PullJoinWitness,
  type PullConflictRecovery,
  type PullRecoveryPorts,
} from "./syncPullRecovery.js";
import { IGNORED_FILE_IN_THE_WAY, JOIN_TIMEOUT_MS, trackingRef } from "./syncIntegration.js";
import { pullInTwoSteps } from "./syncUnreviewedPull.js";
import {
  pinSyncDestination,
  plannedUpstream,
  readPullUpstream,
  recordPullUndone,
  type PinnedSyncDestination,
  type SyncDestinationPin,
} from "./syncDestinationPin.js";

const DEFAULT_SYNC_MAX_BYTES = 128 * 1024;
/** The time a sync has; each local Git read around it has as long. */
export const DEFAULT_SYNC_TIMEOUT_MS = 30_000;

export interface GitDeliverySyncSeams {
  readonly runner?: GitProcessRunner | undefined;
  readonly now?: (() => number) | undefined;
  readonly maxBytes?: number | undefined;
  readonly timeoutMs?: number | undefined;
  readonly beforeRemoteDispatch?: (() => boolean) | undefined;
  readonly reserveCheckoutMutation?: ReserveCodingCheckout | undefined;
  readonly expectedPullTarget?: string | undefined;
  readonly adoptSuccessfulPull?: (() => Promise<void>) | undefined;
  readonly githubCredentialWebUrls?:
    ((correlationId?: string) => readonly string[] | undefined) | undefined;
  readonly githubNativeSync?: GitHubNativeSyncDeps | undefined;
  readonly abortSignal?: AbortSignal | undefined;
  /**
   * The request's correlation id, supplied per request by the route handlers (AGENTS.md §8 Rule 1).
   * Unlike the other members this is not a test seam: a fetch/pull answers a failure with a
   * content-free typed code, so without the activity-log lines below an auth failure, an
   * unreachable remote, a non-fast-forward or a spawn-boundary refusal on this path left no trace
   * at all — and a line that cannot be joined to the request that caused it answers nothing.
   */
  readonly correlationId?: string | undefined;
  /** Activity-log sink, defaulting to the shared process log. A test seam like `runner`. */
  readonly activityLog?: ServerLogSink | undefined;
  // Final-audit F2 repair (#3390): the approval store fetch/pull's own admission redemption (a
  // non-consuming peek, then a single real consume — see syncRoutes.ts) reads/writes. Defaults to
  // `DEFAULT_GIT_DELIVERY_APPROVAL_STORE` (approvalStore.ts) the same way pushExecution.ts's
  // `GitDeliveryPublishSeams.approvalStore` does, so a mint issued into the default store is
  // redeemable by execute without the caller wiring an explicit instance.
  readonly approvalStore?: GitDeliveryApprovalStore | undefined;
  /**
   * The remote and fetch address a fetch or pull card showed: the run reaches that address and no
   * other, whatever the remote's configuration says by the time Git contacts the network.
   */
  readonly destinationPin?: SyncDestinationPin | undefined;
}

type SyncRunner<Result> = (
  args: Parameters<GitProcessRunner>[0],
  options: Parameters<GitProcessRunner>[1],
) => Promise<Result>;

interface NormalizedSyncSeams {
  // Local config-isolated reads (status / remote / post-op re-read): never authenticate.
  readonly readRunner: GitProcessRunner;
  // The undo of a stopped pull: the person's own configuration, as the pull ran with, hooks off.
  readonly worktreeRunner: GitProcessRunner;
  // The actual `git fetch` / `git pull` network command: credential-capable, still fail-closed.
  readonly networkRunner: SyncRunner<GitHubSyncTransportResult>;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  // Where a byte-cap-cut status read records that it was bounded (never a failed run).
  readonly statusLog: BoundedStatusLog;
}

function syncGitHubWebUrls(seams: GitDeliverySyncSeams): readonly string[] | null {
  if (seams.githubCredentialWebUrls === undefined) return [];
  return seams.githubCredentialWebUrls(seams.correlationId) ?? null;
}

async function readPrunableRefspec(
  read: GitProcessRunner,
  alias: string | undefined,
  args: readonly string[],
  options: GitProcessOptions,
): Promise<string | undefined> {
  if (alias === undefined || !isSafeGitRefName(alias) || alias === ".") return undefined;
  const plan = await readGitHubFetchRefspecs(read, alias, args, options);
  return plan?.pruneTrackingRefs === true
    ? standardTrackingRefspec(alias, plan.refspecs)
    : undefined;
}

/** Pin the prune mapping in argv so changing Git config cannot turn it into tag or local-branch deletion. */
function pruneTrackingFetch(
  network: GitProcessRunner,
  read: GitProcessRunner,
  preview: GitSyncPreview | undefined,
): GitProcessRunner {
  return async (args, options) => {
    const index = args.indexOf("fetch");
    if (preview?.operation !== "fetch" || index < 0 || !args.includes("--no-tags"))
      return network(args, options);
    const alias = preview.remote ?? (await configuredSyncRemote(preview.branch, { options, read }));
    const refspec = await readPrunableRefspec(read, alias, args, options);
    return network(
      refspec === undefined || alias === undefined
        ? args
        : [
            ...args.slice(0, index),
            "fetch",
            "--no-tags",
            "--no-prune-tags",
            "--prune",
            "--refmap=",
            "--",
            alias,
            refspec,
          ],
      options,
    );
  };
}

/**
 * Read the reviewed destination and its settings in the network run's configuration scope.
 * The comparison sees URL rewrites and the private remote keeps the settings of a plain fetch.
 */
function syncPin(
  seams: GitDeliverySyncSeams,
  readRunner: GitProcessRunner,
  observe: (runner: GitProcessRunner) => GitProcessRunner,
  sink: ServerLogSink,
  joinWitness: PullJoinWitness | undefined,
): PinnedSyncDestination | undefined {
  if (seams.destinationPin === undefined) return undefined;
  return pinSyncDestination(seams.destinationPin, {
    resolve:
      seams.runner === undefined ? observe(createGitProcessRunner(networkGitEnv)) : readRunner,
    activityLog: sink,
    correlationId: seams.correlationId,
    joinWitness,
  });
}

// An injected `seams.runner` overrides BOTH runners so tests stay deterministic; in production the
// local reads use the hardened `defaultGitProcessRunner` while the fetch/pull command uses the
// credential-capable `defaultGitNetworkProcessRunner` (see networkGitEnv in gitRoutes.ts).
function defaultTrackingFetch(
  network: GitProcessRunner,
  observe: (runner: GitProcessRunner) => GitProcessRunner,
  pin: PinnedSyncDestination | undefined,
  preview: GitSyncPreview | undefined,
): GitProcessRunner {
  return pin === undefined
    ? pruneTrackingFetch(network, observe(createGitProcessRunner(networkGitEnv)), preview)
    : network;
}

interface MachineRunners {
  readonly transport: ReturnType<typeof machineTransport>;
  readonly pin: PinnedSyncDestination | undefined;
  readonly readRunner: GitProcessRunner;
  readonly fallback: GitProcessRunner;
  readonly network: GitProcessRunner;
  readonly sink: ServerLogSink;
}

function observedNetwork(
  seams: GitDeliverySyncSeams,
  preview: GitSyncPreview | undefined,
  beforeNetworkDispatch: (() => boolean) | undefined,
  { transport, pin, readRunner, fallback, network, sink }: MachineRunners,
): NormalizedSyncSeams["networkRunner"] {
  return (args, options) => {
    const networkOptions = {
      ...options,
      transport,
      checkoutRemote: preview?.remote,
      abortSignal: seams.abortSignal,
      githubCredentialWebUrls: syncGitHubWebUrls(seams),
      beforeNetworkDispatch,
    };
    // Refuse through the network runner before any destination or refspec checks.
    if (networkOptions.githubCredentialWebUrls === null) return network(args, networkOptions);
    return seams.githubNativeSync === undefined || preview === undefined
      ? fallback(args, networkOptions)
      : runGitHubNativeSync(seams.githubNativeSync, {
          args,
          options: networkOptions,
          preview,
          read: readRunner,
          fallback,
          reviewed: pin,
          activityLog: sink,
          correlationId: seams.correlationId,
        });
  };
}

function normalizeSeams(
  seams: GitDeliverySyncSeams,
  beforeNetworkDispatch?: () => boolean,
  preview?: GitSyncPreview,
  joinWitness?: PullJoinWitness,
): NormalizedSyncSeams {
  // Both runners are observed here, at the one place they are resolved, so every git run this
  // module makes — the local status/remote reads AND the credential-capable fetch/pull — reports
  // its own failure without any of the four call sites below opting in. Same helper the read-only
  // git routes use; this is not a second logging mechanism (AGENTS.md §5).
  const sink = seams.activityLog ?? processServerLogSink();
  const observe = (runner: GitProcessRunner): GitProcessRunner =>
    observedGitRunner(runner, sink, seams.correlationId);
  const readRunner = observe(seams.runner ?? defaultGitProcessRunner);
  const pin = syncPin(seams, readRunner, observe, sink, joinWitness);
  // A pull with a card runs through the pin; any other pull fetches and then fast-forwards, so a
  // file Git ignores is never replaced (`git pull` itself has no flag that keeps it).
  const transport = machineTransport(seams.githubNativeSync ?? {}, sink, seams.correlationId);
  const joinRunner =
    seams.runner === undefined
      ? observe((args, options) => gitWorktreeWriteRunner(args, { ...options, transport }))
      : readRunner;
  const diagnostics = { activityLog: sink, correlationId: seams.correlationId };
  const pinned = (runner: GitProcessRunner): GitProcessRunner =>
    pin?.wrap(runner) ?? pullInTwoSteps(runner, joinRunner, readRunner, diagnostics);
  const network = observe((args, options) =>
    defaultGitNetworkProcessRunner(args, {
      ...options,
      transport,
    }),
  );
  const fallback = pinned(defaultTrackingFetch(network, observe, pin, preview));
  const networkRunner = observedNetwork(seams, preview, beforeNetworkDispatch, {
    transport,
    pin,
    readRunner,
    fallback,
    network,
    sink,
  });
  return {
    readRunner,
    worktreeRunner: seams.runner === undefined ? joinRunner : readRunner,
    networkRunner: seams.runner === undefined ? networkRunner : pinned(observe(seams.runner)),
    maxBytes: seams.maxBytes ?? DEFAULT_SYNC_MAX_BYTES,
    timeoutMs: seams.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS,
    statusLog: {
      sink,
      correlationId: seams.correlationId,
    },
  };
}

// `git status` over a large untracked tree can outgrow the sync byte cap. The cut is a bounded
// read: the branch header (branch, upstream, ahead, behind) survives and only the change records
// are partial, so the read must not fail the preview or the post-sync re-read (#4113).
function readStatus(
  repoRoot: string,
  seams: NormalizedSyncSeams,
  surface: "sync-preview" | "sync-post-state",
): Promise<GitProcessResult> {
  return runWith(
    seams.readRunner,
    repoRoot,
    seams,
    ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
    undefined,
    true,
  ).then((result) =>
    settleCapCutStatus(result, {
      format: "v2",
      surface,
      maxBytes: seams.maxBytes,
      log: seams.statusLog,
    }),
  );
}

function runWith<Result>(
  runner: SyncRunner<Result>,
  repoRoot: string,
  seams: NormalizedSyncSeams,
  args: readonly string[],
  classifyFailure?: (result: GitProcessResult) => string | undefined,
  expectedTruncation = false,
): Promise<Result> {
  return runner([...GIT_BASE_ARGS, "-C", repoRoot, ...args], {
    cwd: repoRoot,
    maxBytes: seams.maxBytes,
    timeoutMs: seams.timeoutMs,
    ...(expectedTruncation ? { expectedTruncation: true } : {}),
    ...(classifyFailure === undefined ? {} : { classifyFailure }),
  });
}

// Local read (status / remote / post-op re-read): config-isolated, never authenticates.
function runGit(
  repoRoot: string,
  seams: NormalizedSyncSeams,
  args: readonly string[],
): Promise<GitProcessResult> {
  return runWith(seams.readRunner, repoRoot, seams, args);
}

// The actual fetch/pull network command: credential-capable env, still GIT_TERMINAL_PROMPT=0.
//
// `classifyOutcome` (below) layers `classifyPullStderr` on top of the generic remote classifier to
// tell a non-fast-forward pull from a dirty worktree from a missing upstream — Keiko-side
// vocabulary the shared `classifyGitRemoteFailure` cannot express. Without threading the SAME
// function into the observed runner's `classifyFailure` override, the activity log reported the
// generic remote kind for all of them while the response and evidence already named the specific
// one — the log unable to reconstruct the exact outcome its own caller had already determined.
function runNetworkGit(
  repoRoot: string,
  seams: NormalizedSyncSeams,
  args: readonly string[],
  operation: GitSyncOperation,
): Promise<GitHubSyncTransportResult> {
  const classifyFailure =
    operation === "pull"
      ? (result: GitProcessResult): string | undefined => classifyPullStderr(result.stderr)
      : undefined;
  return runWith(seams.networkRunner, repoRoot, seams, args, classifyFailure);
}

// `git remote` (names only — never URLs) tells us whether a fetch target exists at all.
function parseRemoteNames(stdout: string): readonly string[] {
  return stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

// --- preview ---------------------------------------------------------------

function hasRequestedRemote(remoteNames: readonly string[], remote: string | undefined): boolean {
  return remote === undefined ? remoteNames.length > 0 : remoteNames.includes(remote);
}

function previewBlockReason(
  operation: GitSyncOperation,
  status: PorcelainV2Status,
  hasRemote: boolean,
): GitSyncBlockReason | undefined {
  if (!hasRemote) return "no-remote";
  if (operation === "fetch") return undefined;
  if (status.detached) return "detached-head";
  if (status.upstream === undefined) return "no-upstream";
  return undefined;
}

function previewFor(
  operation: GitSyncOperation,
  status: PorcelainV2Status,
  remote: string | undefined,
  hasRemote: boolean,
): GitSyncPreview {
  const blockReason = previewBlockReason(operation, status, hasRemote);
  return {
    schemaVersion: GIT_SYNC_SCHEMA_VERSION,
    operation,
    available: true,
    state: "available",
    branch: status.branch,
    detached: status.detached,
    upstream: status.upstream,
    remote,
    ahead: status.ahead,
    behind: status.behind,
    hasRemote,
    hasUpstream: status.upstream !== undefined,
    dirty: status.dirty,
    executable: blockReason === undefined,
    blockReason,
  };
}

/**
 * Read-only fetch/pull readiness. Runs `status --porcelain=v2 --branch -z` + `git remote` (names only)
 * and projects a content-free preview with an executable gate. Throws only when the status read fails
 * (not a repository / unsafe owner); the caller maps that to a 409.
 */
export async function buildSyncPreview(
  operation: GitSyncOperation,
  repoRoot: string,
  remote: string | undefined,
  seams: GitDeliverySyncSeams = {},
): Promise<GitSyncPreview> {
  const normalized = normalizeSeams(seams);
  const status = await readStatus(repoRoot, normalized, "sync-preview");
  if (status.exitCode !== 0) {
    throw new Error("git status failed for the sync preview");
  }
  const parsed = parsePorcelainV2Branch(status.stdout);
  const remotesResult = await runGit(repoRoot, normalized, ["remote"]);
  const remoteNames = remotesResult.exitCode === 0 ? parseRemoteNames(remotesResult.stdout) : [];
  // A cut status proves the tree changed: only a longer-than-cap listing is ever cut, and the
  // header (branch/upstream/ahead/behind) it carried is complete, so `dirty` stays truthful.
  const complete = { ...parsed, dirty: parsed.dirty || status.truncated };
  return previewFor(operation, complete, remote, hasRequestedRemote(remoteNames, remote));
}

/** Projects the opaque target the Git Client must return before applying the previewed Pull. */
export async function buildClientPullPreview(
  repoRoot: string,
  remote: string | undefined,
  seams: GitDeliverySyncSeams,
): Promise<GitSyncPreview> {
  const checkoutRoot = await realpath(repoRoot);
  const preview = await buildSyncPreview("pull", checkoutRoot, remote, seams);
  if (!preview.executable) return preview;
  const pullTarget = await pullTargetDigest(checkoutRoot, preview, seams);
  return pullTarget === undefined
    ? { ...preview, executable: false, blockReason: "unavailable" }
    : { ...preview, pullTarget };
}

async function pullTargetDigest(
  checkoutRoot: string,
  preview: GitSyncPreview,
  seams: GitDeliverySyncSeams,
): Promise<string | undefined> {
  const branch = preview.branch;
  if (branch === undefined) return undefined;
  const { read, options } = localSyncRead(checkoutRoot, seams);
  const configured = await readPullUpstream(read, preview.remote ?? "", branch, options);
  const remote = preview.remote ?? configured?.remote;
  if (remote === undefined || remote.length === 0) return undefined;
  // A tracking name alone can stay unchanged when a custom refspec changes its remote source.
  const upstream = plannedUpstream(configured, preview.upstream?.ref, remote);
  if (upstream === undefined) return undefined;
  return sha256Hex(
    JSON.stringify([checkoutRoot, branch, remote, upstream.name, upstream.ref, preview.remote]),
  );
}

function localSyncRead(
  repoRoot: string,
  seams: GitDeliverySyncSeams,
): { readonly options: GitProcessOptions; readonly read: GitProcessRunner } {
  const normalized = normalizeSeams(seams);
  return {
    read: normalized.readRunner,
    options: {
      cwd: repoRoot,
      maxBytes: normalized.maxBytes,
      timeoutMs: normalized.timeoutMs,
      abortSignal: seams.abortSignal,
      githubCredentialWebUrls: syncGitHubWebUrls(seams),
    },
  };
}

/**
 * The remote a fetch or pull given none reads from, as the sync's own transport resolves it: the
 * branch's configured remote, else the only remote, else `origin`. Read locally, config-isolated.
 */
export function syncRemote(
  repoRoot: string,
  branch: string | undefined,
  seams: GitDeliverySyncSeams = {},
): Promise<string | undefined> {
  return configuredSyncRemote(branch, localSyncRead(repoRoot, seams));
}

/**
 * The address the connected GitHub transport fetches this sync from, selected as the run selects
 * it; `undefined` when Git carries the sync and Git's own reading of the remote applies.
 */
export function connectedSyncAddress(
  repoRoot: string,
  preview: GitSyncPreview,
  seams: GitDeliverySyncSeams = {},
): Promise<string | undefined> {
  if (seams.githubNativeSync === undefined) return Promise.resolve(undefined);
  return connectedSyncDestination(seams.githubNativeSync, {
    ...localSyncRead(repoRoot, seams),
    preview,
  });
}

// --- execute ---------------------------------------------------------------

export interface SyncExecuteResult {
  readonly outcome: GitSyncOutcome;
  readonly branch?: string | undefined;
  readonly upstream?: GitUpstreamSummary | undefined;
  readonly ahead?: number | undefined;
  readonly behind?: number | undefined;
  readonly truncated: boolean;
  /** A strategy pull that stopped on a conflict: the files, and whether Keiko undid it. */
  readonly conflict?: PullConflictRecovery | undefined;
  /** A fetch of an explicit refspec found no such ref on the remote. */
  readonly remoteRefMissing?: true | undefined;
}

function syncArgs(operation: GitSyncOperation, remote: string | undefined): readonly string[] {
  const remoteArgs = remote === undefined ? [] : [remote];
  return operation === "fetch"
    ? ["fetch", "--no-tags", ...remoteArgs]
    : ["pull", "--ff-only", "--no-edit", ...remoteArgs];
}

// The remote-access half of the taxonomy is NOT re-derived here. `classifyGitRemoteFailure`
// (keiko-git) owns the single phrase table and the single precedence order shared with clone and any
// other remote-facing surface, and it is the one place that keeps the runner's two self-imposed stops
// apart: `timedOut` (the wall clock fired) versus `truncated` (the byte cap fired). This module only
// projects that reason onto the sync wire vocabulary. The Record is TOTAL: a new remote reason is a
// compile error here rather than a silent fall-through into "succeeded" or "timeout".
const SYNC_OUTCOME_FOR_REMOTE_FAILURE: Readonly<
  Record<GitRemoteFailureReason, GitSyncOutcome | undefined>
> = {
  // `undefined` = not a remote-access verdict; the operation-level classifier below decides.
  none: undefined,
  "git-error": undefined,
  "output-truncated": undefined,
  "credential-discovery-unavailable": "git-error",
  "transport-unavailable": "git-error",
  // A caller-aborted run is neither a byte-cap event nor a timeout — flow through to the
  // unresolved-remote fallback so it lands as "git-error" on the wire outcome without ever
  // being misreported as an output-cap or wall-clock stop. The typed reason survives in the
  // classifier for anyone reading the underlying process result directly.
  cancelled: undefined,
  "git-missing": "git-missing",
  timeout: "timeout",
  "unsafe-repository": "unsafe-repository",
  "untrusted-host-key": "untrusted-host-key",
  "certificate-not-trusted": "certificate-not-trusted",
  "auth-failed": "auth-failed",
  // Sync has no separate authorization member; an authorization denial is still a credential problem
  // the user must fix, and this preserves the pre-existing mapping for "permission denied".
  "permission-denied": "auth-failed",
  // A remote alias that resolves to nothing and a URL that is not a repository are the same thing to
  // fetch/pull: there is no remote to sync with.
  "repository-not-found": "no-remote",
  "not-a-repository": "no-remote",
  "remote-unavailable": "remote-unavailable",
};

// The stop the byte cap imposes is a real, distinct outcome — it must never be reported as a timeout
// and must never be reported as success.
function unresolvedRemoteOutcome(reason: GitRemoteFailureReason): GitSyncOutcome {
  return reason === "output-truncated" ? "output-truncated" : "git-error";
}

// Pull-only refusal reasons layered on top of the shared classifier.
function classifyPullStderr(stderr: string): GitSyncOutcome | undefined {
  const text = stderr.toLowerCase();
  // A pull on a detached HEAD aborts with "You are not currently on a branch." — the execute-side
  // mirror of the preview block reason, keeping the sync taxonomy fully live from execute.
  if (text.includes("not currently on a branch")) return "detached-head";
  if (
    text.includes("there is no tracking information") ||
    text.includes("no tracking information for the current branch")
  ) {
    return "no-upstream";
  }
  if (text.includes("not possible to fast-forward")) return "not-fast-forward";
  // The pull names its upstream branch, and the remote no longer has it (merged, then deleted).
  if (text.includes("couldn't find remote ref")) return "upstream-branch-missing";
  // Only Keiko's own read of the ignored files says an ignored one is in the way; a file Git does
  // not track at all (what a pull killed half-way leaves behind) is Git's own stop and falls to
  // the general case below.
  if (text.includes(IGNORED_FILE_IN_THE_WAY)) return "ignored-file-overwrite";
  if (text.includes("local changes") || text.includes("would be overwritten")) {
    return "dirty-worktree";
  }
  return undefined;
}

function isAlreadyUpToDate(stdout: string): boolean {
  const text = stdout.toLowerCase();
  // A rebase says "Current branch main is up to date."
  return text.includes("already up to date") || text.includes("is up to date");
}

/** A run that ended by itself with exit 0: what it printed names no failure, whatever words it holds. */
function endedCleanly(result: GitProcessResult): boolean {
  return (
    result.exitCode === 0 &&
    !result.truncated &&
    result.timedOut !== true &&
    result.aborted !== true
  );
}

function classifyOutcome(operation: GitSyncOperation, result: GitProcessResult): GitSyncOutcome {
  // A diffstat that names `publickey.ts` or `permission denied.md` is output, not a failure.
  if (endedCleanly(result))
    return operation === "pull" && isAlreadyUpToDate(result.stdout) ? "up-to-date" : "succeeded";
  const remote = classifyGitRemoteFailure(result);
  const remoteOutcome = SYNC_OUTCOME_FOR_REMOTE_FAILURE[remote];
  if (remoteOutcome !== undefined) return remoteOutcome;
  if (operation === "pull") {
    const pullReason = classifyPullStderr(result.stderr);
    if (pullReason !== undefined) return pullReason;
  }
  if (remote === "none") {
    if (operation === "pull" && isAlreadyUpToDate(result.stdout)) return "up-to-date";
    return "succeeded";
  }
  return unresolvedRemoteOutcome(remote);
}

function isSettledOk(outcome: GitSyncOutcome): boolean {
  return outcome === "succeeded" || outcome === "up-to-date";
}

function blockedOutcomeFor(preview: GitSyncPreview): GitSyncOutcome {
  switch (preview.blockReason) {
    case "no-remote":
      return "no-remote";
    case "no-upstream":
      return "no-upstream";
    case "detached-head":
      return "detached-head";
    case "git-missing":
      return "git-missing";
    case "unsafe-repository":
      return "unsafe-repository";
    case "unavailable":
    case undefined:
      return "git-error";
  }
}

function blockedResultFor(preview: GitSyncPreview): SyncExecuteResult {
  return {
    outcome: blockedOutcomeFor(preview),
    branch: preview.branch,
    upstream: preview.upstream,
    ahead: preview.ahead,
    behind: preview.behind,
    truncated: false,
  };
}

function dispatchStoppedResultFor(
  preview: GitSyncPreview,
  outcome: "authority-denied" | "checkout-busy",
): SyncExecuteResult {
  return {
    outcome,
    branch: preview.branch,
    upstream: preview.upstream,
    ahead: preview.ahead,
    behind: preview.behind,
    truncated: false,
  };
}

// Re-reads branch/upstream/ahead/behind after a settled op so the response reflects the post-sync
// position. Best-effort: any failure tolerates and omits the counts.
async function readPostState(
  repoRoot: string,
  seams: NormalizedSyncSeams,
): Promise<Pick<SyncExecuteResult, "branch" | "upstream" | "ahead" | "behind">> {
  try {
    const status = await readStatus(repoRoot, seams, "sync-post-state");
    if (status.exitCode !== 0) return {};
    const parsed = parsePorcelainV2Branch(status.stdout);
    return {
      branch: parsed.branch,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
    };
  } catch {
    return {};
  }
}

/** A network run, and the undo of a pull it stopped in the middle of a merge or rebase. */
interface NetworkRun {
  readonly result: GitHubSyncTransportResult | "authority-denied";
  readonly conflict?: PullConflictRecovery | undefined;
}

/**
 * A pull rewrites the worktree: it waits for a runtime revert write in flight and never runs beside
 * one (`busy` when that write does not end in time), and the undo of a pull it stopped runs inside
 * the same hold. A fetch touches no worktree file.
 */
async function runSyncNetworkGit(
  operation: GitSyncOperation,
  repoRoot: string,
  seams: ReturnType<typeof normalizeSeams>,
  remote: string | undefined,
  report: Pick<
    GitDeliverySyncSeams,
    "activityLog" | "correlationId" | "beforeRemoteDispatch" | "abortSignal"
  >,
  recovery?: () => Promise<PullConflictRecovery | undefined>,
): Promise<NetworkRun | "busy" | "cancelled"> {
  const run = async (): Promise<NetworkRun | "cancelled"> => {
    if (report.abortSignal?.aborted === true) return "cancelled";
    if (report.beforeRemoteDispatch?.() === false) return { result: "authority-denied" };
    if (operation === "pull")
      releaseAbandonedLocksBefore(
        "pull",
        repoRoot,
        report.activityLog ?? processServerLogSink(),
        report.correlationId,
      );
    const result = await runNetworkGit(repoRoot, seams, syncArgs(operation, remote), operation);
    const stopped = typeof result === "object" && !isSettledOk(classifyOutcome(operation, result));
    return { result, conflict: stopped ? await recovery?.() : undefined };
  };
  if (operation !== "pull") return run();
  try {
    return await runHumanWorkspaceWrite(repoRoot, run, undefined, {
      abortSignal: report.abortSignal,
      onTimeout: (_side, waitedMs) => {
        recordWriteGateTimeout(report.activityLog, waitedMs, report.correlationId);
      },
    });
  } catch (error) {
    if (error instanceof HumanWriteGateTimeoutError) return "busy";
    if (error instanceof WorkspaceWriteWaitCancelledError) return "cancelled";
    throw error;
  }
}

const OPERATION_TARGET_FILES: Readonly<Record<GitOperationInProgressKind, readonly string[]>> = {
  merge: ["MERGE_HEAD"],
  rebase: ["rebase-merge/onto", "rebase-apply/onto"],
  "cherry-pick": [],
  revert: [],
};

/**
 * The commit the merge or rebase in progress names as its other side, from Git's own state file;
 * undefined when none can be read, which keeps the operation from being taken as the pull's own.
 */
async function readOperationTarget(
  repoRoot: string,
  seams: NormalizedSyncSeams,
  kind: GitOperationInProgressKind,
): Promise<string | undefined> {
  return await readFirstTarget(repoRoot, seams, OPERATION_TARGET_FILES[kind]);
}

/** The commit the first of these state files names, tried in order; undefined when none does. */
async function readFirstTarget(
  repoRoot: string,
  seams: NormalizedSyncSeams,
  names: readonly string[],
): Promise<string | undefined> {
  const [name, ...rest] = names;
  if (name === undefined) return undefined;
  const sha = await readTargetFile(repoRoot, seams, name);
  return sha ?? (await readFirstTarget(repoRoot, seams, rest));
}

async function readTargetFile(
  repoRoot: string,
  seams: NormalizedSyncSeams,
  name: string,
): Promise<string | undefined> {
  const located = await runGit(repoRoot, seams, ["rev-parse", "--git-path", name]);
  const path = located.exitCode === 0 ? located.stdout.trim() : "";
  if (path === "") return undefined;
  try {
    const sha = (await readFile(resolve(repoRoot, path), "utf8")).split("\n")[0]?.trim() ?? "";
    return isGitObjectId(sha) ? sha : undefined;
  } catch (error) {
    // No such state file for this backend: the next one is tried, and none means "not provable".
    // Any other read failure is not an absent file and is not passed over.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

function recoveryPorts(repoRoot: string, seams: NormalizedSyncSeams): PullRecoveryPorts {
  return {
    run: (args) => runGit(repoRoot, seams, args),
    // The undo of a join gets the join's own time: a bound that ends it first leaves the merge or
    // rebase in progress, with the join's half-written files behind it.
    abort: (args) =>
      runWith(
        seams.worktreeRunner,
        repoRoot,
        { ...seams, timeoutMs: Math.max(seams.timeoutMs, JOIN_TIMEOUT_MS) },
        args,
      ),
    operationInProgress: () => gitOperationInProgressKind(repoRoot),
    operationTarget: (kind) => readOperationTarget(repoRoot, seams, kind),
    nameable: (path) => !isDenied(path),
    undone: (kind, restored): void => {
      recordPullUndone(
        { activityLog: seams.statusLog.sink, correlationId: seams.statusLog.correlationId },
        restored ? `${kind}-aborted` : "abort-not-proven",
      );
    },
  };
}

const REMOTE_REF_MISSING = /couldn't find remote ref/iu;

/** What a strategy pull is checked against once it ends: the undo of what it left, and whether it joined. */
interface PullWatch {
  /** The undo of a merge or rebase the pull stopped in the middle of. */
  readonly recover: () => Promise<PullConflictRecovery | undefined>;
  /** Whether the branch moved to a finished join: HEAD is not what it was and nothing is half done. */
  readonly joined: () => Promise<boolean>;
}

/**
 * For a pull with a strategy: the head before it runs, and the undo of a merge or rebase it stops
 * in the middle of. Undefined for every other run.
 */
async function pullRecovery(
  operation: GitSyncOperation,
  repoRoot: string,
  seams: NormalizedSyncSeams,
  requested: GitDeliverySyncSeams,
  witness: PullJoinWitness,
): Promise<PullWatch | undefined> {
  const pin = requested.destinationPin;
  if (operation !== "pull" || pin?.pullStrategy === undefined) return undefined;
  const ports = recoveryPorts(repoRoot, seams);
  // An operation already in progress is the person's: the recovery never aborts it.
  if ((await ports.operationInProgress()) !== undefined) return undefined;
  const headBefore = await readHeadCommit(ports.run);
  const tracking = trackingRef(pin.upstream?.name);
  const strategy = pin.pullStrategy;
  return {
    // Only a join that started in this run, with nothing in progress before it, is ever undone.
    recover: () =>
      recoverStoppedPull(ports, headBefore, {
        strategy,
        tracking,
        joinStarted: witness.started(),
      }),
    joined: () => pullJoined(ports, headBefore, tracking),
  };
}

async function isAncestor(
  run: PullRecoveryPorts["run"],
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  return (await run(["merge-base", "--is-ancestor", ancestor, descendant])).exitCode === 0;
}

/**
 * Whether the pull itself joined: HEAD moved, nothing is half done, and HEAD now holds the fetched
 * upstream tip that it did not hold before. A commit the person made meanwhile moves HEAD too, and
 * is never taken for the pull's join.
 */
async function pullJoined(
  ports: PullRecoveryPorts,
  headBefore: string | undefined,
  tracking: string | undefined,
): Promise<boolean> {
  if (headBefore === undefined || tracking === undefined) return false;
  if ((await ports.operationInProgress()) !== undefined) return false;
  const head = await readHeadCommit(ports.run);
  if (head === undefined || head === headBefore) return false;
  return (
    (await isAncestor(ports.run, tracking, head)) &&
    !(await isAncestor(ports.run, tracking, headBefore))
  );
}

function stoppedResult(
  outcome: GitSyncOutcome,
  result: GitProcessResult,
  conflict: PullConflictRecovery | undefined,
): SyncExecuteResult {
  return {
    outcome,
    truncated: result.truncated,
    // A strategy pull stopped in the middle of a merge or rebase was undone before this report.
    ...(conflict === undefined ? {} : { conflict }),
    ...(REMOTE_REF_MISSING.test(result.stderr) ? { remoteRefMissing: true as const } : {}),
  };
}

/**
 * What a run came to. A merge or rebase pull that moved the branch to a finished join succeeded,
 * whatever its output says: the timeout or the output cap can end `git pull` while its own merge or
 * rebase finishes, and the person must not be told to repeat what is done.
 */
async function settledOutcome(
  operation: GitSyncOperation,
  result: GitProcessResult,
  conflict: PullConflictRecovery | undefined,
  watch: PullWatch | undefined,
): Promise<GitSyncOutcome> {
  const outcome = classifyOutcome(operation, result);
  if (isSettledOk(outcome) || conflict !== undefined || watch === undefined) return outcome;
  return (await watch.joined()) ? "succeeded" : outcome;
}

/** What a pull's join reports about itself: the branch it was reviewed for, and who learns it left. */
function joinWitnessFor(
  operation: GitSyncOperation,
  preview: GitSyncPreview,
  seams: GitDeliverySyncSeams,
): PullJoinWitness {
  return createPullJoinWitness({
    reviewedBranch: operation === "pull" ? preview.branch : undefined,
    onHeadChanged: seams.destinationPin?.onChanged,
  });
}

/**
 * Runs ONE bounded fetch/pull and classifies the outcome. Never governs (no kernel, no policy) — the
 * control surface is the fixed argv + hardened env of the reused runner. After a settled op the
 * branch/upstream/ahead/behind are re-read best-effort for the response.
 */
export async function runSyncExecute(
  operation: GitSyncOperation,
  repoRoot: string,
  remote: string | undefined,
  seams: GitDeliverySyncSeams = {},
  preflight?: GitSyncPreview,
): Promise<SyncExecuteResult> {
  if (seams.abortSignal?.aborted === true) return cancelledSync(operation, seams);
  const preview = preflight ?? (await buildSyncPreview(operation, repoRoot, remote, seams));
  if (!preview.executable) return blockedResultFor(preview);
  return operation === "pull"
    ? runReservedPull(preview, repoRoot, remote, seams)
    : runAdmittedSync(operation, preview, repoRoot, remote, seams);
}

function runReservedPull(
  preview: GitSyncPreview,
  repoRoot: string,
  remote: string | undefined,
  seams: GitDeliverySyncSeams,
): Promise<SyncExecuteResult> {
  return withReservedCodingCheckout(
    repoRoot,
    seams.reserveCheckoutMutation,
    async (admitted, effectRoot) => {
      if (!admitted) return refusedPullCheckout(preview, seams);
      const expected = seams.expectedPullTarget;
      const checkoutRoot =
        expected === undefined ? effectRoot : await realpath(effectRoot).catch(() => undefined);
      if (checkoutRoot === undefined) return refusedPullCheckout(preview, seams);
      if (expected !== undefined || seams.reserveCheckoutMutation !== undefined) {
        const current = await buildSyncPreview("pull", checkoutRoot, remote, seams);
        if (
          !samePullTarget(preview, current) ||
          !(await matchesClientPullTarget(expected, checkoutRoot, current, seams))
        ) {
          return refusedPullCheckout(preview, seams);
        }
      }
      const result = await runAdmittedSync("pull", preview, checkoutRoot, remote, seams);
      if (result.outcome === "succeeded") await seams.adoptSuccessfulPull?.();
      return result;
    },
  );
}

async function matchesClientPullTarget(
  expected: string | undefined,
  checkoutRoot: string,
  current: GitSyncPreview,
  seams: GitDeliverySyncSeams,
): Promise<boolean> {
  return (
    expected === undefined || expected === (await pullTargetDigest(checkoutRoot, current, seams))
  );
}

function samePullTarget(preview: GitSyncPreview, current: GitSyncPreview): boolean {
  return (
    current.executable &&
    current.branch !== undefined &&
    current.branch === preview.branch &&
    current.upstream?.ref === preview.upstream?.ref
  );
}

function refusedPullCheckout(
  preview: GitSyncPreview,
  seams: GitDeliverySyncSeams,
): SyncExecuteResult {
  logGitDeliveryNoSpawnRefusal(
    seams.activityLog ?? processServerLogSink(),
    "pull",
    seams.correlationId,
    "checkout-busy",
  );
  return dispatchStoppedResultFor(preview, "checkout-busy");
}

async function runAdmittedSync(
  operation: GitSyncOperation,
  preview: GitSyncPreview,
  repoRoot: string,
  remote: string | undefined,
  seams: GitDeliverySyncSeams,
): Promise<SyncExecuteResult> {
  const authority = { denied: false };
  const checkAuthority = (): boolean => {
    authority.denied ||= seams.beforeRemoteDispatch?.() === false;
    return !authority.denied;
  };
  const witness = joinWitnessFor(operation, preview, seams);
  const normalized = normalizeSeams(seams, checkAuthority, preview, witness);
  const watch = await pullRecovery(operation, repoRoot, normalized, seams, witness);
  // ONLY the network fetch/pull uses the credential-capable runner; the post-state re-read below
  // stays on the hardened local read runner.
  const ran = await runSyncNetworkGit(
    operation,
    repoRoot,
    normalized,
    remote,
    { ...seams, beforeRemoteDispatch: checkAuthority },
    watch?.recover,
  );
  // A Coding run is still writing the files: nothing was started, the person retries.
  if (ran === "busy") return refusedPullCheckout(preview, seams);
  if (ran === "cancelled") return cancelledSync(operation, seams);
  const { result } = ran;
  if (result === "authority-denied" || authority.denied)
    return dispatchStoppedResultFor(preview, "authority-denied");
  if (result === "github-connection-required") return { outcome: result, truncated: false };
  const outcome = await settledOutcome(operation, result, ran.conflict, watch);
  if (!isSettledOk(outcome)) return stoppedResult(outcome, result, ran.conflict);
  const post = await readPostState(repoRoot, normalized);
  return { outcome, ...post, truncated: result.truncated };
}

function cancelledSync(
  operation: GitSyncOperation,
  seams: GitDeliverySyncSeams,
): SyncExecuteResult {
  logGitDeliveryNoSpawnRefusal(
    seams.activityLog ?? processServerLogSink(),
    operation,
    seams.correlationId,
    "cancelled",
  );
  return { outcome: "git-error", truncated: false };
}
