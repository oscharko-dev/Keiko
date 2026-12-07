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
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import {
  causeChain,
  errorKindOf,
  keikoStackFrames,
  reportServerLogFailure,
  type ServerLogSink,
} from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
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
  privateFetchRefspecs,
  readGitHubFetchRefspecs,
  type FetchRefspecs,
} from "./githubFetchRefspecs.js";

interface GitHubNativeFetchOptions {
  readonly remoteAlias: string;
  readonly remoteUrl: string;
  readonly credential: GitHubPushCredentialChannel;
  readonly scratchRoot?: string | undefined;
  readonly fetchIsCurrent: () => boolean;
  readonly importIsCurrent: () => Promise<boolean>;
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
        { stage, ...thrownBy(error) },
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

function thrownBy(error: unknown): {
  readonly failureKind?: string;
  readonly frames?: readonly string[];
  readonly causeChain?: readonly string[];
} {
  if (error === undefined) return {};
  const frames = keikoStackFrames(error);
  const chain = causeChain(error);
  return {
    failureKind: errorKindOf(error),
    ...(frames.length > 0 ? { frames } : {}),
    ...(chain.length > 0 ? { causeChain: chain } : {}),
  };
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

async function importArgs(
  privateRemote: string,
  directory: string,
  plan: FetchRefspecs,
): Promise<readonly string[]> {
  // Git 2.39 keeps the first URL of a named remote even with a later command-line override.
  // A fresh name has just the isolated local URL, and the original tracking refspecs still apply.
  const privateUrl = pathToFileURL(directory).href.replaceAll("=", "%3D");
  const remoteKey = `remote.${privateRemote}`;
  const branchConfig = await pullBranchConfig(plan.branch, privateRemote, directory);
  const command = plan.branch === undefined ? ["fetch"] : ["pull", "--ff-only", "--no-edit"];
  return [
    ...GIT_BASE_ARGS,
    ...QUIET_PRIVATE_CONFIG,
    "-c",
    `${remoteKey}.url=${privateUrl}`,
    "-c",
    `url.${privateUrl}.insteadOf=${privateUrl}`,
    ...plan.refspecs.flatMap((refspec) => ["-c", `${remoteKey}.fetch=${refspec}`]),
    ...plan.pruning.flatMap(([key, value]) => ["-c", `${remoteKey}.${key}=${value}`]),
    ...branchConfig,
    ...command,
    ...plan.tags,
    "--",
    privateRemote,
  ];
}

// The import configuration is written into the scratch directory; a failure there stops the fetch
// as a classified failure that keeps its cause, like the scratch directory itself.
async function preparedImportArgs(
  scope: GitHubNativeFetchOptions,
  privateRemote: string,
  directory: string,
  plan: FetchRefspecs,
): Promise<readonly string[] | undefined> {
  try {
    return await importArgs(privateRemote, directory, plan);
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

/** Use the connector credential only in a fresh bare repository over the verified HTTPS URL. */
export function createGitHubNativeFetch(options: GitHubNativeFetchOptions): GitProcessRunner {
  const log = options.activityLog ?? processServerLogSink();
  const read = observedGitRunner(createGitProcessRunner(gitEnv), log, options.correlationId);
  const importFetched = observedGitRunner(gitFileOnlySyncRunner, log, options.correlationId);
  return async (args, invocation) => {
    const started = performance.now();
    const plan = await readGitHubFetchRefspecs(read, options.remoteAlias, args, invocation);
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
      const current = await readGitHubFetchRefspecs(read, options.remoteAlias, args, invocation);
      if (JSON.stringify(current) !== JSON.stringify(plan))
        return stoppedFetch(options, "plan-drift");
      const localArgs = await preparedImportArgs(options, privateRemote, directory, plan);
      // `preparedImportArgs` has recorded why it could not prepare the import.
      if (localArgs === undefined) return NOT_STARTED;
      if (!(await options.importIsCurrent())) return stoppedFetch(options, "authority-changed");
      const timeoutMs = timeRemaining(invocation.timeoutMs, started);
      if (timeoutMs === 0) return stoppedFetch(options, "deadline");
      return await importFetched(localArgs, {
        ...invocation,
        timeoutMs,
        beforeNetworkDispatch: options.fetchIsCurrent,
      });
    } finally {
      await removeFetchScratch(directory, options);
    }
  };
}
