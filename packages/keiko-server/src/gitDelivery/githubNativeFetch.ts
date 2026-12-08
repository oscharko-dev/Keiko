import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  GIT_BASE_ARGS,
  createGitConnectorFetchRunner,
  createGitProcessRunner,
  gitEnv,
  gitFileOnlySyncRunner,
  gitWorktreeWriteRunner,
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
import type { PinnedSyncDestination } from "./syncDestinationPin.js";
import { integrateTracking, UNTRACKED_OVERWRITE_PHRASE } from "./syncIntegration.js";

interface GitHubNativeFetchOptions {
  readonly remoteAlias: string;
  readonly remoteUrl: string;
  readonly credential: GitHubPushCredentialChannel;
  readonly scratchRoot?: string | undefined;
  readonly fetchIsCurrent: () => boolean;
  readonly importIsCurrent: () => Promise<boolean>;
  /**
   * The card a Chat pull runs under: the import merges exactly the remote branch its upstream
   * names, given to Git by name, or stops when the branch tracks another one by then.
   */
  readonly reviewed?:
    | (Pick<PinnedSyncDestination, "pullMerge" | "stop"> &
        Partial<Pick<PinnedSyncDestination, "pullStrategy">>)
    | undefined;
  /**
   * A pull request checkout's one refspec (`refs/pull/<n>/head`): fetched through the connection and
   * imported into FETCH_HEAD alone, instead of the remote's configured refspecs.
   */
  readonly explicitRefspec?: string | undefined;
  readonly removeScratch?: typeof rm | undefined;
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
  activityLog,
  correlationId,
}: GitHubNativeFetchOptions): GitProcessRunner {
  const spawn = credential.wrapSpawn(nodeSpawnFn);
  return observedGitRunner(
    createGitConnectorFetchRunner(credential.configArgs, (command, args, cwd, environment) => {
      const env: Record<string, string> = {};
      for (const [name, value] of Object.entries(environment)) {
        if (value !== undefined) env[name] = value;
      }
      return spawn(command, args, { cwd, env, shell: false, windowsHide: true, detached: false });
    }),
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
      ? await mkdtemp(join(tmpdir(), "keiko-github-fetch-"))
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

async function pullBranchConfig(
  branch: string | undefined,
  privateRemote: string,
  directory: string,
): Promise<readonly string[]> {
  if (branch === undefined) return [];
  // The admitted branch name can contain "=". Git's -c parser would split the key at that sign.
  const path = join(directory, "keiko-import.config");
  const quoted = branch.replaceAll("\\", String.raw`\\`).replaceAll('"', String.raw`\"`);
  await writeFile(path, `[branch "${quoted}"]\n\tremote = ${privateRemote}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  return ["-c", `include.path=${path}`];
}

/** The local import: one Git run; a pull of the card's upstream joins the fetched branch after it. */
type ImportRuns = readonly [readonly string[]];

async function importRuns(
  privateRemote: string,
  directory: string,
  plan: FetchRefspecs,
  merge: string | undefined,
): Promise<ImportRuns> {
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
    "--",
    privateRemote,
    ...(plan.explicit === undefined ? [] : [plan.explicit]),
  ];
  if (plan.branch === undefined) return [[...base, "fetch", ...tail]];
  if (merge === undefined) {
    const branchConfig = await pullBranchConfig(plan.branch, privateRemote, directory);
    return [[...base, ...branchConfig, "pull", "--ff-only", "--no-edit", ...tail]];
  }
  // Every refspec is imported first, as a plain pull does; the card's upstream is then joined from
  // the remote-tracking branch the import updated, so no branch setting and no second transfer.
  return [[...base, "fetch", ...tail]];
}

// The import configuration is written into the scratch directory; a failure there stops the fetch
// as a classified failure that keeps its cause, like the scratch directory itself.
async function preparedImportRuns(
  scope: GitHubNativeFetchOptions,
  privateRemote: string,
  directory: string,
  plan: FetchRefspecs,
  merge: string | undefined,
): Promise<ImportRuns | undefined> {
  try {
    return await importRuns(privateRemote, directory, plan, merge);
  } catch (error) {
    recordFetchFailure(scope, "scratch-unavailable", error);
    return undefined;
  }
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
  { readonly ref: string; readonly tracking?: string | undefined } | "changed" | "unread" | "none";

/**
 * A Chat pull reads, right before the import, which remote branch its branch tracks and holds it to
 * the card's upstream; a fetch, or a pull without a card, merges as its branch's settings say.
 */
async function importMerge(
  options: GitHubNativeFetchOptions,
  plan: FetchRefspecs,
  invocation: GitProcessOptions,
): Promise<ImportMerge> {
  if (plan.branch === undefined || options.reviewed === undefined) return "none";
  const merge = await options.reviewed.pullMerge(plan.branch, invocation);
  return merge ?? "unread";
}

interface PrivateImport {
  readonly privateRemote: string;
  readonly directory: string;
  readonly plan: FetchRefspecs;
  readonly started: number;
}

async function importPrivately(
  options: GitHubNativeFetchOptions,
  importFetched: GitProcessRunner,
  { privateRemote, directory, plan, started }: PrivateImport,
  invocation: GitProcessOptions,
): Promise<GitProcessResult> {
  const merge = await importMerge(options, plan, invocation);
  if (merge === "changed") return options.reviewed?.stop() ?? NOT_STARTED;
  if (merge === "unread") return stoppedFetch(options, "plan-unavailable");
  const ref = merge === "none" ? undefined : merge.ref;
  const tracking = merge === "none" ? undefined : merge.tracking;
  if (ref !== undefined && tracking === undefined) return stoppedFetch(options, "plan-unavailable");
  const runs = await preparedImportRuns(options, privateRemote, directory, plan, ref);
  // `preparedImportRuns` has recorded why it could not prepare the import.
  if (runs === undefined) return NOT_STARTED;
  return runImport(options, importFetched, runs, {
    invocation,
    started,
    join: tracking,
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
  },
): Promise<GitProcessResult> {
  const { invocation, started, join: tracking } = run;
  const within = (): GitProcessOptions | undefined => {
    const timeoutMs = timeRemaining(invocation.timeoutMs, started);
    return timeoutMs === 0
      ? undefined
      : { ...invocation, timeoutMs, beforeNetworkDispatch: options.fetchIsCurrent };
  };
  const firstOptions = within();
  if (firstOptions === undefined) return stoppedFetch(options, "deadline");
  const imported = await importFetched(first, firstOptions);
  if (tracking === undefined || imported.exitCode !== 0 || imported.truncated) return imported;
  const joinOptions = within();
  if (joinOptions === undefined) return stoppedFetch(options, "deadline");
  const log = options.activityLog ?? processServerLogSink();
  const worktree = observedGitRunner(gitWorktreeWriteRunner, log, options.correlationId);
  const joined = await integrateTracking(
    worktree,
    options.reviewed?.pullStrategy ?? "fast-forward",
    tracking,
    joinOptions,
  );
  if (joined.stderr.includes(UNTRACKED_OVERWRITE_PHRASE))
    recordFetchFailure(options, "ignored-file-overwrite");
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
      const fetched = await fetchPrivately(
        directory,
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
        importFetched,
        { privateRemote, directory, plan, started },
        invocation,
      );
    } finally {
      await removeFetchScratch(directory, options);
    }
  };
}
