import type { GitSyncPreview } from "@oscharko-dev/keiko-contracts";
import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  classifyGitRemoteFailure,
  GIT_BASE_ARGS,
  type GitProcessOptions,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  inspectGitHubWorkspaceRemote,
  type GitHubWorkspaceBinding,
} from "../github/workspaceBinding.js";
import {
  classifyWorkspaceRemoteHost,
  isHostedGitHubHostname,
  type WorkspaceRemoteHost,
} from "../github/workspaceRemote.js";
import { createGitHubNativeFetch } from "./githubNativeFetch.js";
import {
  GITHUB_FETCH_NEGOTIATION_OUTCOMES,
  type GitHubFetchNegotiationOutcome,
} from "./githubFetchNegotiation.js";
import { processServerLogSink } from "../process-log-sink.js";

export type GitHubNativeSyncDeps = Parameters<typeof inspectGitHubWorkspaceRemote>[0] & {
  readonly githubConnections?:
    | Pick<
        NonNullable<UiHandlerDeps["githubConnections"]>,
        "prepareFetchCredential" | "nativeFetchScratch"
      >
    | undefined;
};

export type GitHubSyncTransportResult = GitProcessResult | "github-connection-required";

const GITHUB_SYNC_PREFLIGHT = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.sync.preflight",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/githubNativeSync.recordPreflight",
  fields: {
    bindingOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "connected",
        "no-pod",
        "ambiguous",
        "not-in-scope",
        "url-mismatch",
        "authority",
        "credential-unavailable",
      ],
    },
    negotiation: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: GITHUB_FETCH_NEGOTIATION_OUTCOMES,
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["github-connection-custody"],
  proofIds: ["github.sync.preflight.body-free"],
  releaseImpact: "minor",
});

type BindingOutcome = (typeof GITHUB_SYNC_PREFLIGHT.fields.bindingOutcome.values)[number];

// Each refusal's closed error kind, so a log-first investigation reads why a sync stopped.
const PREFLIGHT_ERROR_KIND: Readonly<
  Record<Exclude<BindingOutcome, "connected">, ActivityLogErrorKind>
> = {
  "no-pod": "authority-denied",
  ambiguous: "authority-denied",
  "not-in-scope": "authority-denied",
  "url-mismatch": "authority-denied",
  authority: "authority-denied",
  "credential-unavailable": "unavailable",
};

function recordPreflight(
  invocation: SyncInvocation,
  bindingOutcome: BindingOutcome,
  negotiation?: GitHubFetchNegotiationOutcome,
): void {
  const correlationId = invocation.correlationId ?? UNKNOWN_CORRELATION_ID;
  const context =
    bindingOutcome === "connected"
      ? { correlationId }
      : {
          correlationId,
          level: "warn" as const,
          errorKind: PREFLIGHT_ERROR_KIND[bindingOutcome],
        };
  (invocation.activityLog ?? processServerLogSink()).write(
    activityLogEvent(GITHUB_SYNC_PREFLIGHT, context, {
      bindingOutcome,
      ...(negotiation === undefined ? {} : { negotiation }),
    }),
  );
}

function connectedPreflightReporter(
  invocation: SyncInvocation,
): (negotiation?: GitHubFetchNegotiationOutcome) => void {
  let recorded = false;
  return (negotiation): void => {
    if (recorded) return;
    recorded = true;
    recordPreflight(invocation, "connected", negotiation);
  };
}

interface SyncInvocation {
  readonly options: GitProcessOptions;
  readonly args: readonly string[];
  readonly preview: GitSyncPreview;
  readonly read: GitProcessRunner;
  readonly fallback: GitProcessRunner;
  readonly activityLog?: ServerLogSink | undefined;
  readonly correlationId?: string | undefined;
}

function addressedToGitHub(
  host: WorkspaceRemoteHost | undefined,
  webUrls: GitProcessOptions["githubCredentialWebUrls"],
): boolean {
  return (
    host?.kind === "host" &&
    (isHostedGitHubHostname(host.hostname) || connectionOwned(host.hostname, webUrls))
  );
}

async function localRead(
  args: readonly string[],
  { options, read }: SyncInvocation,
): Promise<string | undefined> {
  const result = await read([...GIT_BASE_ARGS, "-C", options.cwd, ...args], {
    ...options,
    timeoutMs: Math.min(options.timeoutMs, 5000),
    maxBytes: 16_384,
    expectedExitCodes: [0, 1],
  });
  return result.exitCode === 0 && !result.truncated ? result.stdout : undefined;
}

async function syncAlias(invocation: SyncInvocation): Promise<string | undefined> {
  const { preview } = invocation;
  if (preview.remote !== undefined) return preview.remote;
  if (preview.branch !== undefined && isSafeGitRefName(preview.branch)) {
    const config = await localRead(
      ["config", "--get", `branch.${preview.branch}.remote`],
      invocation,
    );
    if (config !== undefined) return config.trim();
  }
  const remotes = (await localRead(["remote"], invocation))?.trim().split(/\r?\n/u);
  return remotes?.length === 1 ? remotes[0] : "origin";
}

async function fetchTarget(
  invocation: SyncInvocation,
): Promise<{ readonly alias: string; readonly url: string } | undefined> {
  const alias = await syncAlias(invocation);
  if (alias === undefined || !isSafeGitRefName(alias) || alias === ".") return undefined;
  const listing = await localRead(["remote", "get-url", "--", alias], invocation);
  const url = listing?.trim();
  return url === undefined || url === "" || /[\r\n]/u.test(url) ? undefined : { alias, url };
}

function connectionOwned(
  hostname: string,
  webUrls: GitProcessOptions["githubCredentialWebUrls"],
): boolean {
  return (
    webUrls?.some((url) => {
      const origin = classifyWorkspaceRemoteHost(url);
      return origin.kind === "host" && origin.hostname === hostname;
    }) === true
  );
}

function directHttps(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed?.protocol === "https:" && parsed.username === "" && parsed.password === "";
}

async function samePullBranch(invocation: SyncInvocation): Promise<boolean> {
  const { preview } = invocation;
  if (preview.operation !== "pull") return true;
  const [branch, upstream] = await Promise.all([
    localRead(["symbolic-ref", "--quiet", "--short", "HEAD"], invocation),
    localRead(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], invocation),
  ]);
  return branch?.trim() === preview.branch && upstream?.trim() === preview.upstream?.ref;
}

function unavailableSync(timedOut: boolean): GitProcessResult {
  return {
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    truncated: true,
    aborted: !timedOut,
    timedOut,
  };
}

async function scopedFetch(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
  target: { readonly alias: string; readonly url: string },
  binding: GitHubWorkspaceBinding,
): Promise<GitHubSyncTransportResult> {
  const { options, args, correlationId } = invocation;
  const signal = options.abortSignal ?? new AbortController().signal;
  const current = (): boolean =>
    !signal.aborted && binding.current() && options.beforeNetworkDispatch?.() !== false;
  if (!current()) {
    recordPreflight(invocation, "authority");
    return unavailableSync(false);
  }
  const credential = deps.githubConnections?.prepareFetchCredential?.(binding, {
    signal,
    current,
    correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
  });
  if (credential === undefined) return fetchWithoutConnection(invocation, "credential-unavailable");
  const { owner, name } = binding.repository;
  const reportNegotiation = connectedPreflightReporter(invocation);
  try {
    return await createGitHubNativeFetch({
      remoteAlias: target.alias,
      remoteUrl: `${binding.endpoints.webUrl}/${owner}/${name}.git`,
      credential,
      scratchRoot: deps.githubConnections?.nativeFetchScratch,
      fetchIsCurrent: current,
      activityLog: invocation.activityLog,
      correlationId,
      reportNegotiation,
      importIsCurrent: async () => {
        const live = await fetchTarget(invocation);
        return (
          live?.alias === target.alias &&
          live.url === target.url &&
          (await samePullBranch(invocation)) &&
          current()
        );
      },
    })(args, options);
  } finally {
    reportNegotiation();
  }
}

async function fetchWithoutConnection(
  invocation: SyncInvocation,
  outcome: Exclude<BindingOutcome, "connected" | "authority">,
): Promise<GitHubSyncTransportResult> {
  recordPreflight(invocation, outcome);
  const { args, options, fallback } = invocation;
  const result = await fallback(args, { ...options, withoutCredentialHelpers: true });
  const failure = classifyGitRemoteFailure(result);
  return failure === "auth-failed" ||
    failure === "permission-denied" ||
    failure === "repository-not-found"
    ? "github-connection-required"
    : result;
}

async function dispatchSync(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
): Promise<GitHubSyncTransportResult> {
  const { args, options, fallback } = invocation;
  if (options.githubCredentialWebUrls === null) return fallback(args, options);
  const target = await fetchTarget(invocation);
  const host = target === undefined ? undefined : classifyWorkspaceRemoteHost(target.url);
  const github = addressedToGitHub(host, options.githubCredentialWebUrls);
  if (options.abortSignal?.aborted === true) return unavailableSync(false);
  if (target !== undefined && github) {
    if (!directHttps(target.url)) return fetchWithoutConnection(invocation, "url-mismatch");
    const inspection = inspectGitHubWorkspaceRemote(deps, target.url);
    return inspection.kind === "bound"
      ? scopedFetch(deps, invocation, target, inspection.binding)
      : fetchWithoutConnection(invocation, inspection.reason);
  }
  return fallback(args, {
    ...options,
    withoutCredentialHelpers: host?.kind === "unrecognized",
  });
}

/** GitHub uses its own fetch grant or an anonymous request. Other remotes keep normal Git auth. */
export async function runGitHubNativeSync(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
): Promise<GitHubSyncTransportResult> {
  const { options } = invocation;
  const deadline = AbortSignal.timeout(Math.ceil(options.timeoutMs));
  const signal =
    options.abortSignal === undefined ? deadline : AbortSignal.any([options.abortSignal, deadline]);
  const result = await dispatchSync(deps, {
    ...invocation,
    options: { ...options, abortSignal: signal },
  });
  return typeof result !== "string" &&
    result.aborted === true &&
    deadline.aborted &&
    options.abortSignal?.aborted !== true
    ? unavailableSync(true)
    : result;
}
