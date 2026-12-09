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
import { gitConnectorTransport } from "../gitCloneCredential.js";
import { createGitHubNativeFetch } from "./githubNativeFetch.js";
import { personsCancel } from "./syncIntegration.js";
import {
  GITHUB_FETCH_NEGOTIATION_OUTCOMES,
  type GitHubFetchNegotiationOutcome,
} from "./githubFetchNegotiation.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { PinnedSyncDestination } from "./syncDestinationPin.js";

export type GitHubNativeSyncDeps = Parameters<typeof inspectGitHubWorkspaceRemote>[0] &
  Partial<Pick<UiHandlerDeps, "config" | "gatewayConfig" | "egress" | "env" | "diagnostics">> & {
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
  /** The destination the person approved; a connected fetch from any other repository stops. */
  readonly reviewed?:
    Pick<PinnedSyncDestination, "admits" | "stop" | "pullMerge" | "explicitRefspec"> | undefined;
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

/** What a sync's transport selection reads: the local, config-isolated view of the checkout. */
type SyncTargetRead = Pick<SyncInvocation, "options" | "preview" | "read">;

async function localRead(
  args: readonly string[],
  { options, read }: Pick<SyncInvocation, "options" | "read">,
): Promise<string | undefined> {
  const result = await read([...GIT_BASE_ARGS, "-C", options.cwd, ...args], {
    ...options,
    timeoutMs: Math.min(options.timeoutMs, 5000),
    maxBytes: 16_384,
    expectedExitCodes: [0, 1],
  });
  return result.exitCode === 0 && !result.truncated ? result.stdout : undefined;
}

/**
 * Whether a branch name Git itself reported may be put into a config key. It is not a name a person
 * typed, so a non-ASCII branch (`Prüfung`) is read like any other; only a control character, which
 * no config key holds, is turned away. The key always starts with `branch.`, so it is never an
 * option, and it is one argv element, never passed through a shell.
 */
function isReadableBranchName(branch: string): boolean {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is rejected
  return branch.length > 0 && !/[\u0000-\u001f\u007f]/u.test(branch);
}

/**
 * The remote a fetch or pull given none reads from, as Git chooses it: the branch's configured
 * `branch.<name>.remote`, else the only remote, else `origin`. The remote-tracking ref Git reports
 * names no remote: a fetch refspec may map `origin`'s branches under any other prefix.
 */
export async function configuredSyncRemote(
  branch: string | undefined,
  read: Pick<SyncInvocation, "options" | "read">,
): Promise<string | undefined> {
  if (branch !== undefined && isReadableBranchName(branch)) {
    const config = await localRead(["config", "--get", `branch.${branch}.remote`], read);
    if (config !== undefined) return config.trim();
  }
  const remotes = (await localRead(["remote"], read))?.trim().split(/\r?\n/u);
  return remotes?.length === 1 ? remotes[0] : "origin";
}

function syncAlias(invocation: SyncTargetRead): Promise<string | undefined> {
  const { preview } = invocation;
  if (preview.remote !== undefined) return Promise.resolve(preview.remote);
  return configuredSyncRemote(preview.branch, invocation);
}

async function fetchTarget(
  invocation: SyncTargetRead,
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
  const [head, upstream] = await Promise.all([
    localRead(["symbolic-ref", "--quiet", "HEAD"], invocation),
    localRead(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], invocation),
  ]);
  // The full ref: `--short` prints `heads/<name>` when a tag carries the branch's name.
  return (
    preview.branch !== undefined &&
    head?.trim() === `refs/heads/${preview.branch}` &&
    upstream?.trim() === preview.upstream?.ref
  );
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

/**
 * Whether the join of a pull may still start: it writes the checkout, so only the person's cancel
 * and the connection's currency stop it, never the transport deadline that bounded the fetch.
 */
function joinMayStart(options: GitProcessOptions, binding: GitHubWorkspaceBinding): boolean {
  return (
    personsCancel(options)?.aborted !== true &&
    binding.current() &&
    options.beforeNetworkDispatch?.() !== false
  );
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
  const reportNegotiation = connectedPreflightReporter(invocation);
  try {
    return await createGitHubNativeFetch({
      remoteAlias: target.alias,
      remoteUrl: connectedFetchUrl(binding),
      credential,
      scratchRoot: deps.githubConnections?.nativeFetchScratch,
      transport: gitConnectorTransport(deps, correlationId, binding.endpoints.webUrl),
      fetchIsCurrent: current,
      joinIsCurrent: () => joinMayStart(options, binding),
      reviewed: invocation.reviewed,
      explicitRefspec: invocation.reviewed?.explicitRefspec,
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

/** The repository address the connected fetch contacts: the one the GitHub Pod binds. */
function connectedFetchUrl(binding: GitHubWorkspaceBinding): string {
  const { owner, name } = binding.repository;
  return `${binding.endpoints.webUrl}/${owner}/${name}.git`;
}

type SyncRoute =
  | {
      readonly kind: "connected";
      readonly target: { readonly alias: string; readonly url: string };
      readonly binding: GitHubWorkspaceBinding;
    }
  | {
      readonly kind: "without-connection";
      readonly reason: Exclude<BindingOutcome, "connected" | "authority">;
    }
  | { readonly kind: "git"; readonly unrecognized: boolean };

/**
 * Which transport carries this sync. A remote addressed to a connected GitHub repository is fetched
 * natively from the address its Pod binds; everything else goes through Git, whose own reading of
 * the remote (the user's URL rewrites included) applies.
 */
async function syncRoute(
  deps: GitHubNativeSyncDeps,
  invocation: SyncTargetRead,
): Promise<SyncRoute> {
  const target = await fetchTarget(invocation);
  const host = target === undefined ? undefined : classifyWorkspaceRemoteHost(target.url);
  if (target === undefined || !addressedToGitHub(host, invocation.options.githubCredentialWebUrls))
    return { kind: "git", unrecognized: host?.kind === "unrecognized" };
  if (!directHttps(target.url)) return { kind: "without-connection", reason: "url-mismatch" };
  const inspection = inspectGitHubWorkspaceRemote(deps, target.url);
  return inspection.kind === "bound"
    ? { kind: "connected", target, binding: inspection.binding }
    : { kind: "without-connection", reason: inspection.reason };
}

/**
 * Where the connected GitHub transport would fetch this sync from, decided by the same selection
 * the run makes: the address the Pod binds, which no user URL rewrite reaches. `undefined` when Git
 * carries the sync and Git's own reading of the remote names its address.
 */
export async function connectedSyncDestination(
  deps: GitHubNativeSyncDeps,
  invocation: SyncTargetRead,
): Promise<string | undefined> {
  if (invocation.options.githubCredentialWebUrls === null) return undefined;
  const route = await syncRoute(deps, invocation);
  return route.kind === "connected" ? connectedFetchUrl(route.binding) : undefined;
}

async function connectedSync(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
  route: Extract<SyncRoute, { readonly kind: "connected" }>,
): Promise<GitHubSyncTransportResult> {
  const { reviewed } = invocation;
  // A pull request checkout's one refspec travels the same way: through the connection, from the
  // address its Pod binds, so a private repository needs no credential of the person's own.
  return reviewed === undefined ||
    reviewed.admits(route.target.alias, connectedFetchUrl(route.binding))
    ? await scopedFetch(deps, invocation, route.target, route.binding)
    : reviewed.stop();
}

async function dispatchSync(
  deps: GitHubNativeSyncDeps,
  invocation: SyncInvocation,
): Promise<GitHubSyncTransportResult> {
  const { args, options, fallback } = invocation;
  if (options.githubCredentialWebUrls === null) return fallback(args, options);
  const route = await syncRoute(deps, invocation);
  if (options.abortSignal?.aborted === true) return unavailableSync(false);
  switch (route.kind) {
    case "connected":
      return connectedSync(deps, invocation, route);
    case "without-connection":
      return fetchWithoutConnection(invocation, route.reason);
    case "git":
      return fallback(args, { ...options, withoutCredentialHelpers: route.unrecognized });
  }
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
  // The deadline bounds the network phase; the join that follows (it writes the checkout) stays
  // cancellable by the person alone, so a slow checkout is not cut off half-way (#4659 review).
  const bounded = { ...options, abortSignal: signal, joinAbortSignal: options.abortSignal };
  const result = await dispatchSync(deps, { ...invocation, options: bounded });
  return typeof result !== "string" &&
    result.aborted === true &&
    deadline.aborted &&
    options.abortSignal?.aborted !== true
    ? unavailableSync(true)
    : result;
}
