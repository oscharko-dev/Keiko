import { makeTempDirectory, lendTempDirectories } from "@oscharko-dev/keiko-security";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  GIT_BASE_ARGS,
  createGitConnectorFetchRunner,
  createGitProcessRunner,
  gitEnv,
  gitFileOnlySyncRunner,
  gitWorktreeWriteRunner,
  type GitConnectorTransport,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { reportServerLogFailure, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { thrownActivityFields } from "../activity-line-fields.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { observedGitRunner } from "../gitProcessActivity.js";
import { fetchSourceDirectory } from "./fetchedBranchHeads.js";
import { makeGitHubFetchScratch } from "../github/nativeFetchScratch.js";
import type { GitHubPushCredentialChannel } from "../github/pushCredentialChannel.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  prepareGitHubFetchNegotiation,
  type GitHubFetchNegotiationOutcome,
} from "./githubFetchNegotiation.js";
import {
  explicitFetchRefspecs,
  privateFetchRefspecs,
  readGitHubFetchRefspecs,
  type FetchRefspecs,
} from "./githubFetchRefspecs.js";
import {
  readPullUpstream,
  recordDestinationChanged,
  recordOtherRemoteRefusal,
  type PinnedSyncDestination,
} from "./syncDestinationPin.js";
import {
  ignoredFileCheckUnavailable,
  headChangedBeforeJoin,
  integrateTracking,
  trackingRef,
  IGNORED_FILE_IN_THE_WAY,
} from "./syncIntegration.js";
import { BRANCH_UPSTREAM, OTHER_REMOTE_REFUSAL } from "./syncUnreviewedPull.js";

interface GitHubNativeFetchOptions {
  readonly remoteAlias: string;
  readonly remoteUrl: string;
  readonly credential: GitHubPushCredentialChannel;
  readonly scratchRoot?: string | undefined;
  readonly fetchIsCurrent: () => boolean;
  /**
   * Whether the join of a pull may still start: the person's cancel and the connection's currency,
   * never the transport deadline, which bounds the network phase only. With it the join is not bound
   * by the transport's remaining time either; it keeps its own timeout. Defaults to `fetchIsCurrent`.
   */
  readonly joinIsCurrent?: (() => boolean) | undefined;
  readonly importIsCurrent: () => Promise<boolean>;
  /**
   * The card a Chat pull runs under: the import merges exactly the remote branch its upstream
   * names, given to Git by name, or stops when the branch tracks another one by then.
   */
  readonly reviewed?:
    | (Pick<PinnedSyncDestination, "pullMerge" | "stop"> &
        Partial<Pick<PinnedSyncDestination, "pullStrategy" | "joinWitness">>)
    | undefined;
  /**
   * A pull request checkout's one refspec (`refs/pull/<n>/head`): fetched through the connection and
   * imported into FETCH_HEAD alone, instead of the remote's configured refspecs.
   */
  readonly explicitRefspec?: string | undefined;
  readonly removeScratch?: typeof rm | undefined;
  /**
   * The governed proxy and CA the transfer goes through (ADR-0038, ADR-0128), the same egress the
   * GitHub API calls use; undefined when none is configured.
   */
  readonly transport?: GitConnectorTransport | undefined;
  readonly reportNegotiation?: ((outcome: GitHubFetchNegotiationOutcome) => void) | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
}

const QUIET_PRIVATE_CONFIG = [
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
  "-c",
  "fetch.recurseSubmodules=false",
] as const;

function nativeFetchRunner({
  credential,
  transport,
  activityLog,
  correlationId,
}: GitHubNativeFetchOptions): GitProcessRunner {
  const spawn = credential.wrapSpawn(nodeSpawnFn);
  return observedGitRunner(
    createGitConnectorFetchRunner(
      credential.configArgs,
      (command, args, cwd, environment) => {
        const env: Record<string, string> = {};
        for (const [name, value] of Object.entries(environment)) {
          if (value !== undefined) env[name] = value;
        }
        const record = lendTempDirectories([cwd, ...args]);
        const child = spawn(command, args, {
          cwd,
          env,
          shell: false,
          windowsHide: true,
          detached: false,
        });
        record(child.pid);
        return child;
      },
      transport,
    ),
    activityLog ?? processServerLogSink(),
    correlationId,
  );
}

function cancelled(): GitProcessResult {
  return { exitCode: 128, signal: null, stdout: "", stderr: "", truncated: true, aborted: true };
}

function timeRemaining(timeoutMs: number, started: number): number {
  return Math.max(0, timeoutMs - (performance.now() - started));
}

function timedOut(): GitProcessResult {
  return { exitCode: 128, signal: null, stdout: "", stderr: "", truncated: true, timedOut: true };
}

const NOT_STARTED: GitProcessResult = {
  exitCode: 128,
  signal: null,
  stdout: "",
  stderr: "",
  truncated: false,
};

const FETCH_STAGE_ERROR = {
  "plan-unavailable": "unavailable",
  "plan-drift": "target-mutated",
  "authority-changed": "authority-denied",
  deadline: "timeout",
  "scratch-unavailable": "write-failed",
  "transport-unavailable": "unavailable",
  "ignored-file-overwrite": "conflict",
  "ignored-file-check-unavailable": "unavailable",
  cleanup: "write-failed",
} as const satisfies Readonly<Record<string, ActivityLogErrorKind>>;
type FetchFailureStage = keyof typeof FETCH_STAGE_ERROR;

const FETCH_STAGE_FAILURE = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.fetch.stage-failed",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/githubNativeFetch.recordFetchFailure",
  fields: {
    stage: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "plan-unavailable",
        "plan-drift",
        "authority-changed",
        "deadline",
        "scratch-unavailable",
        "transport-unavailable",
        "ignored-file-overwrite",
        "ignored-file-check-unavailable",
        "cleanup",
      ],
    },
    // A stage a throw ended carries the error's class, frames and cause chain; never its message.
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    frames: {
      type: "string-array",
      dataClass: "safe-platform-class",
      required: false,
      maxLength: 512,
      maxItems: 8,
    },
    causeChain: {
      type: "string-array",
      dataClass: "error-kind",
      required: false,
      maxLength: 128,
      maxItems: 5,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["github-connection-custody"],
  proofIds: ["github.fetch.stage-failed.body-free"],
  releaseImpact: "patch",
});

function recordFetchFailure(
  scope: GitHubNativeFetchOptions,
  stage: FetchFailureStage,
  error?: unknown,
): void {
  const correlationId = correlationIdOrUnknown(scope.correlationId);
  try {
    (scope.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        FETCH_STAGE_FAILURE,
        { correlationId, level: "warn", errorKind: FETCH_STAGE_ERROR[stage] },
        { stage, ...thrownActivityFields(error) },
      ),
    );
  } catch (error) {
    reportServerLogFailure(error, {
      op: FETCH_STAGE_FAILURE.op,
      correlationId,
      loss: "event-dropped",
    });
  }
}

function stoppedFetch(
  scope: GitHubNativeFetchOptions,
  stage: Exclude<FetchFailureStage, "cleanup">,
): GitProcessResult {
  recordFetchFailure(scope, stage);
  if (stage === "deadline") return timedOut();
  return stage === "plan-drift" || stage === "authority-changed" ? cancelled() : NOT_STARTED;
}

// The private repository and its import configuration live in a fresh scratch directory; a full or
// read-only disk stops the fetch as a classified failure instead of rejecting the request.
async function fetchScratch(scope: GitHubNativeFetchOptions): Promise<string | undefined> {
  try {
    return scope.scratchRoot === undefined
      ? makeTempDirectory("keiko-github-fetch-")
      : await makeGitHubFetchScratch(scope.scratchRoot);
  } catch (error) {
    recordFetchFailure(scope, "scratch-unavailable", error);
    return undefined;
  }
}

async function removeFetchScratch(
  directory: string,
  scope: GitHubNativeFetchOptions,
): Promise<void> {
  try {
    await (scope.removeScratch ?? rm)(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    recordFetchFailure(scope, "cleanup", error);
  }
}

/** The local import: one Git run; a pull joins the fetched branch after it, never as part of it. */
type ImportRuns = readonly [readonly string[]];

function importRuns(
  privateRemote: string,
  directory: string,
  plan: FetchRefspecs,
  upstream: { readonly ref: string; readonly tracking: string } | undefined,
): ImportRuns {
  // Git 2.39 keeps the first URL of a named remote even with a later command-line override.
  // A fresh name has just the isolated local URL, and the original tracking refspecs still apply.
  const privateUrl = pathToFileURL(directory).href.replaceAll("=", "%3D");
  const remoteKey = `remote.${privateRemote}`;
  const base = [
    ...GIT_BASE_ARGS,
    ...QUIET_PRIVATE_CONFIG,
    "-c",
    `${remoteKey}.url=${privateUrl}`,
    "-c",
    `url.${privateUrl}.insteadOf=${privateUrl}`,
    ...plan.refspecs.flatMap((refspec) => ["-c", `${remoteKey}.fetch=${refspec}`]),
    ...plan.pruning.flatMap(([key, value]) => ["-c", `${remoteKey}.${key}=${value}`]),
  ];
  const tail = [
    ...plan.tags,
    ...(plan.pruneTrackingRefs === true ? ["--prune", "--no-prune-tags"] : []),
    "--",
    privateRemote,
    ...(plan.explicit === undefined ? [] : [plan.explicit]),
    // The upstream branch is named too: a remote that deleted it fails the import instead of
    // leaving a stale remote-tracking ref the join would read as "already up to date".
    ...(upstream === undefined || plan.explicit !== undefined
      ? []
      : [...new Set([...plan.refspecs, `+${upstream.ref}:${upstream.tracking}`])]),
  ];
  // Every refspec is imported first, as a plain pull does; the branch is then joined from the
  // remote-tracking branch the import updated, so no branch setting and no second transfer, and
  // the join can refuse to replace a file Git ignores, which `git pull` itself cannot.
  return [[...base, "fetch", ...tail]];
}

async function fetchPrivately(
  directory: string,
  options: GitProcessOptions,
  scope: GitHubNativeFetchOptions,
  read: GitProcessRunner,
  plan: FetchRefspecs,
  privateHead: string,
): Promise<GitProcessResult> {
  const started = performance.now();
  const initialization = await read(
    [
      ...GIT_BASE_ARGS,
      "init",
      "--bare",
      "--template=",
      `--initial-branch=${privateHead}`,
      "--quiet",
    ],
    { ...options, cwd: directory },
  );
  if (initialization.exitCode !== 0 || initialization.truncated) return initialization;
  if (!scope.fetchIsCurrent()) return stoppedFetch(scope, "authority-changed");
  const negotiation = await prepareGitHubFetchNegotiation(
    read,
    directory,
    scope.remoteAlias,
    options,
    scope.reportNegotiation,
  );
  scope.reportNegotiation?.(negotiation.outcome);
  const timeoutMs = timeRemaining(options.timeoutMs, started);
  if (timeoutMs === 0) return stoppedFetch(scope, "deadline");
  if (!scope.fetchIsCurrent()) return stoppedFetch(scope, "authority-changed");
  try {
    return await nativeTransfer(scope, plan, privateHead, negotiation.args, {
      ...options,
      timeoutMs,
      cwd: directory,
    });
  } catch (error) {
    // A revoked authority: the channel refused the attachment and recorded `authorization-changed`,
    // and the fetch stops as at the two checks above, never as a transport fault.
    if (!scope.fetchIsCurrent()) return stoppedFetch(scope, "authority-changed");
    // The credential channel refused a second attachment or could not open its endpoint.
    recordFetchFailure(scope, "transport-unavailable", error);
    return NOT_STARTED;
  }
}

function nativeTransfer(
  scope: GitHubNativeFetchOptions,
  plan: FetchRefspecs,
  privateHead: string,
  negotiation: readonly string[],
  options: GitProcessOptions,
): Promise<GitProcessResult> {
  return nativeFetchRunner(scope)(
    [
      ...GIT_BASE_ARGS,
      ...QUIET_PRIVATE_CONFIG,
      "-c",
      "http.followRedirects=false",
      "fetch",
      ...plan.tags,
      "--no-write-fetch-head",
      ...negotiation,
      "--",
      scope.remoteUrl,
      ...privateFetchRefspecs(plan, privateHead),
    ],
    options,
  );
}

/** The remote branch a pull merges: the card's, the branch tracking another one, unread, or none. */
type ImportMerge =
  | { readonly ref: string; readonly tracking?: string | undefined }
  | "changed"
  | "unread"
  | "none"
  | "other-remote";

/**
 * A Chat pull reads, right before the import, which remote branch its branch tracks and holds it to
 * the card's upstream; a fetch, or a pull without a card, merges as its branch's settings say.
 */
async function importMerge(
  options: GitHubNativeFetchOptions,
  read: GitProcessRunner,
  plan: FetchRefspecs,
  invocation: GitProcessOptions,
): Promise<ImportMerge> {
  if (plan.branch === undefined) return "none";
  if (options.reviewed === undefined)
    return unreviewedMerge(options, read, plan.branch, invocation);
  const merge = await options.reviewed.pullMerge(plan.branch, invocation);
  return merge ?? "unread";
}

/** A pull no card reviewed joins its branch's own upstream, read now; none when it is not readable. */
async function unreviewedMerge(
  options: GitHubNativeFetchOptions,
  read: GitProcessRunner,
  branch: string,
  invocation: GitProcessOptions,
): Promise<ImportMerge> {
  const upstream = await readPullUpstream(read, options.remoteAlias, branch, invocation);
  const tracking = trackingRef(upstream?.name);
  // The pull names a remote that is not its branch's upstream remote: the upstream is a ref this
  // fetch never refreshed, so joining it would report a stale branch as current.
  if (
    upstream?.remote !== undefined &&
    upstream.remote !== "." &&
    upstream.remote !== options.remoteAlias
  )
    return "other-remote";
  return upstream?.remote !== options.remoteAlias ||
    upstream.ref === undefined ||
    tracking === undefined
    ? "none"
    : { ref: upstream.ref, tracking };
}

/** The join of a pull no card reviewed: the branch's upstream; none for a fetch. */
function undefinedUnlessPull(plan: FetchRefspecs): string | undefined {
  return plan.branch === undefined ? undefined : BRANCH_UPSTREAM;
}

interface PrivateImport {
  readonly privateRemote: string;
  readonly directory: string;
  readonly plan: FetchRefspecs;
  readonly started: number;
}

type StoppedMerge = "changed" | "unread" | "other-remote";

function isStoppedMerge(merge: ImportMerge): merge is StoppedMerge {
  return merge === "changed" || merge === "unread" || merge === "other-remote";
}

/** The result of a pull whose merge cannot be joined: the card changed, unread, or another remote. */
function stoppedImportMerge(
  options: GitHubNativeFetchOptions,
  merge: StoppedMerge,
): GitProcessResult {
  if (merge === "changed") return options.reviewed?.stop() ?? NOT_STARTED;
  if (merge === "unread") return stoppedFetch(options, "plan-unavailable");
  recordOtherRemoteRefusal(options.activityLog ?? processServerLogSink(), options.correlationId);
  return OTHER_REMOTE_REFUSAL;
}

async function importPrivately(
  options: GitHubNativeFetchOptions,
  read: GitProcessRunner,
  importFetched: GitProcessRunner,
  { privateRemote, directory, plan, started }: PrivateImport,
  invocation: GitProcessOptions,
): Promise<GitProcessResult> {
  const merge = await importMerge(options, read, plan, invocation);
  if (isStoppedMerge(merge)) return stoppedImportMerge(options, merge);
  // A pull with a card joins the card's upstream; a pull without one joins the branch's own.
  const tracking = merge === "none" ? undefinedUnlessPull(plan) : merge.tracking;
  if (merge !== "none" && tracking === undefined) return stoppedFetch(options, "plan-unavailable");
  const upstream =
    merge === "none" || merge.tracking === undefined
      ? undefined
      : { ref: merge.ref, tracking: merge.tracking };
  const runs = importRuns(privateRemote, directory, plan, upstream);
  return runImport(options, importFetched, runs, {
    invocation,
    started,
    join: tracking,
    read,
  });
}

/** Runs the import within the fetch's own time, the join of a pull only after the import settled. */
async function runImport(
  options: GitHubNativeFetchOptions,
  importFetched: GitProcessRunner,
  [first]: ImportRuns,
  run: {
    readonly invocation: GitProcessOptions;
    readonly started: number;
    /** The remote-tracking ref a pull joins into the checked-out branch once the import is done. */
    readonly join: string | undefined;
    /** The local read runner of the checkout, for the reads the join's own runner may not make. */
    readonly read: GitProcessRunner;
  },
): Promise<GitProcessResult> {
  const { invocation, started, join: tracking, read } = run;
  const within = (isCurrent: () => boolean): GitProcessOptions | undefined => {
    const timeoutMs = timeRemaining(invocation.timeoutMs, started);
    return timeoutMs === 0
      ? undefined
      : { ...invocation, timeoutMs, beforeNetworkDispatch: isCurrent };
  };
  const firstOptions = within(options.fetchIsCurrent);
  if (firstOptions === undefined) return stoppedFetch(options, "deadline");
  const imported = await importFetched(first, firstOptions);
  if (tracking === undefined || imported.exitCode !== 0 || imported.truncated) return imported;
  const joinOptions =
    options.joinIsCurrent === undefined
      ? within(options.fetchIsCurrent)
      : { ...invocation, beforeNetworkDispatch: options.joinIsCurrent };
  if (joinOptions === undefined) return stoppedFetch(options, "deadline");
  return joinImported(options, tracking, joinOptions, read);
}

/** The join of a pull into the checked-out branch, run with hooks off. */
async function joinImported(
  options: GitHubNativeFetchOptions,
  tracking: string,
  joinOptions: GitProcessOptions,
  read: GitProcessRunner,
): Promise<GitProcessResult> {
  const log = options.activityLog ?? processServerLogSink();
  const worktree = observedGitRunner(gitWorktreeWriteRunner, log, options.correlationId);
  const joined = await integrateTracking(
    worktree,
    options.reviewed?.pullStrategy ?? "fast-forward",
    tracking,
    joinOptions,
    { witness: options.reviewed?.joinWitness, read },
  );
  if (joined.stderr.includes(IGNORED_FILE_IN_THE_WAY))
    recordFetchFailure(options, "ignored-file-overwrite");
  if (ignoredFileCheckUnavailable(joined))
    recordFetchFailure(options, "ignored-file-check-unavailable");
  // HEAD left the reviewed branch after the fetch: nothing was joined, and the card is stale.
  if (headChangedBeforeJoin(joined)) recordDestinationChanged(log, options.correlationId);
  return joined;
}

/** A pull request checkout names its one refspec; every other sync follows the checkout's config. */
function fetchPlan(
  options: GitHubNativeFetchOptions,
  read: GitProcessRunner,
  args: readonly string[],
  invocation: GitProcessOptions,
): Promise<FetchRefspecs | undefined> {
  return options.explicitRefspec === undefined
    ? readGitHubFetchRefspecs(read, options.remoteAlias, args, invocation)
    : Promise.resolve(explicitFetchRefspecs(options.explicitRefspec));
}

/** Use the connector credential only in a fresh bare repository over the verified HTTPS URL. */
export function createGitHubNativeFetch(options: GitHubNativeFetchOptions): GitProcessRunner {
  const log = options.activityLog ?? processServerLogSink();
  const read = observedGitRunner(createGitProcessRunner(gitEnv), log, options.correlationId);
  const importFetched = observedGitRunner(gitFileOnlySyncRunner, log, options.correlationId);
  return async (args, invocation) => {
    const started = performance.now();
    const plan = await fetchPlan(options, read, args, invocation);
    if (plan === undefined) return stoppedFetch(options, "plan-unavailable");
    const fetchTimeout = timeRemaining(invocation.timeoutMs, started);
    if (fetchTimeout === 0) return stoppedFetch(options, "deadline");
    const directory = await fetchScratch(options);
    // `fetchScratch` has recorded why it could not make the directory.
    if (directory === undefined) return NOT_STARTED;
    const privateRemote = `keiko-fetch-${randomBytes(12).toString("hex")}`;
    try {
      const source = join(
        directory,
        fetchSourceDirectory(options.remoteUrl, plan.pruneTrackingRefs === true),
      );
      try {
        await mkdir(source, { mode: 0o700 });
      } catch (error) {
        recordFetchFailure(options, "scratch-unavailable", error);
        return NOT_STARTED;
      }
      const fetched = await fetchPrivately(
        source,
        { ...invocation, timeoutMs: fetchTimeout },
        options,
        read,
        plan,
        privateRemote,
      );
      if (fetched.exitCode !== 0 || fetched.truncated) return fetched;
      const current = await fetchPlan(options, read, args, invocation);
      if (JSON.stringify(current) !== JSON.stringify(plan))
        return stoppedFetch(options, "plan-drift");
      if (!(await options.importIsCurrent())) return stoppedFetch(options, "authority-changed");
      return await importPrivately(
        options,
        read,
        importFetched,
        { privateRemote, directory: source, plan, started },
        invocation,
      );
    } finally {
      await removeFetchScratch(directory, options);
    }
  };
}
