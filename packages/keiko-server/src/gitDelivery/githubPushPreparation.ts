import { githubRepositorySlug } from "@oscharko-dev/keiko-connectors/github-provider";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  readGitPushRemoteUrls,
  readGitRemoteUrl,
  type GitConnectedPushPreparation,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { gitConnectorTransportSettings } from "@oscharko-dev/keiko-git";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { gitConnectorTransport } from "../gitCloneCredential.js";
import {
  inspectGitHubWorkspaceRemote,
  type GitHubWorkspaceBinding,
} from "../github/workspaceBinding.js";
import {
  classifyWorkspaceRemoteHost,
  githubWorkspaceRepository,
  isHostedGitHubHostname,
} from "../github/workspaceRemote.js";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";

type Deps = Parameters<typeof inspectGitHubWorkspaceRemote>[0] &
  Partial<Pick<UiHandlerDeps, "config" | "gatewayConfig" | "egress" | "diagnostics">> & {
    readonly env?: UiHandlerDeps["env"];
    readonly activityLog?: UiHandlerDeps["activityLog"];
    readonly githubConnections?:
      | Pick<
          NonNullable<UiHandlerDeps["githubConnections"]>,
          "preparePushCredential" | "listNativeSyncWebUrls"
        >
      | undefined;
  };

interface Options {
  readonly workspace: WorkspaceInfo;
  readonly correlationId?: string | undefined;
  readonly expectedRemoteUrl?: string | undefined;
  // The push addresses a person approved on a Chat push card (#4615) or in the Git window. The one read below decides
  // the destination Git pushes to, so a remote re-pointed after the card is refused here, not by a
  // second read before it.
  readonly reviewedPushUrls?: readonly string[] | undefined;
  /** The connection the person confirmed (`connectionIdentity`): another one sends nothing. */
  readonly reviewedConnection?: string | undefined;
  readonly current?: (() => boolean) | undefined;
}

type Preparation = Awaited<ReturnType<GitConnectedPushPreparation>>;
type GitReadDeps = Parameters<typeof readGitRemoteUrl>[0];

const GITHUB_PUSH_PREFLIGHT = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.push.preflight",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/githubPushPreparation.logGitHubPushPreflight",
  fields: {
    bindingOutcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "connected",
        "unconnected",
        "no-pod",
        "ambiguous",
        "not-in-scope",
        "url-mismatch",
        "multiple-push-urls",
        "missing-push-url",
        "expected-mismatch",
        "destination-changed",
        "authority",
        "aborted",
        "invalid-remote",
        "storage-unavailable",
        "credential-unavailable",
        "transport-unavailable",
        "preparation-unavailable",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["github-connection-custody"],
  proofIds: ["github.push.preflight.body-free"],
  releaseImpact: "minor",
});

type BindingOutcome = (typeof GITHUB_PUSH_PREFLIGHT.fields.bindingOutcome.values)[number];
type PreflightRefusal = Exclude<BindingOutcome, "connected" | "unconnected">;
interface PushDecision {
  readonly preparation: Preparation;
  readonly outcome: BindingOutcome;
}

// Each refusal's closed error kind, so a log-first investigation reads why a push stopped.
const PREFLIGHT_ERROR_KIND: Readonly<Record<PreflightRefusal, ActivityLogErrorKind>> = {
  "no-pod": "authority-denied",
  ambiguous: "authority-denied",
  "not-in-scope": "authority-denied",
  "url-mismatch": "authority-denied",
  "expected-mismatch": "authority-denied",
  authority: "authority-denied",
  "destination-changed": "target-mutated",
  "multiple-push-urls": "invalid-request",
  "missing-push-url": "invalid-request",
  "invalid-remote": "invalid-request",
  aborted: "cancelled",
  "storage-unavailable": "unavailable",
  "credential-unavailable": "unavailable",
  "transport-unavailable": "unavailable",
  "preparation-unavailable": "unavailable",
};

function logGitHubPushPreflight(deps: Deps, correlationId: string, outcome: BindingOutcome): void {
  const context =
    outcome === "connected" || outcome === "unconnected"
      ? { correlationId, level: "info" as const }
      : { correlationId, level: "warn" as const, errorKind: PREFLIGHT_ERROR_KIND[outcome] };
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(GITHUB_PUSH_PREFLIGHT, context, { bindingOutcome: outcome }),
  );
}

function refusalPreparation(outcome: PreflightRefusal): Preparation {
  if (outcome === "no-pod" || outcome === "credential-unavailable")
    return { kind: "refused", rejection: "github-connection-required" };
  return outcome === "destination-changed" || outcome === "transport-unavailable"
    ? { kind: "refused", rejection: outcome }
    : { kind: "refused" };
}

function refused(outcome: PreflightRefusal): PushDecision {
  return { outcome, preparation: refusalPreparation(outcome) };
}

function sameUrls(reviewed: readonly string[] | undefined, read: readonly string[]): boolean {
  return (
    reviewed === undefined ||
    (reviewed.length === read.length && reviewed.every((url, index) => url === read[index]))
  );
}

function configuredHostNames(deps: Deps, correlationId: string): ReadonlySet<string> | undefined {
  const read = deps.githubConnections?.listNativeSyncWebUrls;
  if (read === undefined) return new Set<string>();
  const webUrls = read(correlationId);
  if (webUrls === undefined) return undefined;
  const hosts = new Set<string>();
  for (const webUrl of webUrls) {
    const host = classifyWorkspaceRemoteHost(webUrl);
    if (host.kind !== "host") return undefined;
    hosts.add(host.hostname);
  }
  return hosts;
}

export type GitHubPushDestination =
  | { readonly kind: "unconnected" }
  | { readonly kind: "refused"; readonly outcome: PreflightRefusal }
  | { readonly kind: "bound"; readonly binding: GitHubWorkspaceBinding };

function inspectDestination(
  deps: Deps,
  remote: string,
  knownHosts: ReadonlySet<string>,
): GitHubPushDestination {
  const host = classifyWorkspaceRemoteHost(remote);
  if (host.kind === "local") return { kind: "unconnected" };
  if (host.kind !== "host") return { kind: "refused", outcome: "invalid-remote" };
  const target = inspectGitHubWorkspaceRemote(deps, remote);
  if (target.kind === "bound") return target;
  if (
    target.reason !== "no-pod" ||
    knownHosts.has(host.hostname) ||
    isHostedGitHubHostname(host.hostname)
  )
    return { kind: "refused", outcome: target.reason };
  return { kind: "unconnected" };
}

/** What a push to this address would meet, for the person's review before anything is sent. */
export function reviewGitHubPushDestination(
  deps: Deps,
  remote: string,
  correlationId: string,
): GitHubPushDestination {
  const knownHosts = configuredHostNames(deps, correlationId);
  return knownHosts === undefined
    ? { kind: "refused", outcome: "storage-unavailable" }
    : inspectDestination(deps, remote, knownHosts);
}

/**
 * The connection a credential would come from, as one comparable value: replaced, renewed or
 * pointing at another repository, a confirmation given for it is void.
 */
export function connectionIdentity(binding: GitHubWorkspaceBinding | undefined): string {
  if (binding === undefined) return "none";
  const { connection, repository } = binding;
  return JSON.stringify([connection.id, connection.generation, repository.id]);
}

/** Whether this address names the repository the binding holds. */
export function matchesTarget(binding: GitHubWorkspaceBinding, remote: string): boolean {
  const { owner, name } = binding.repository;
  const slug = githubWorkspaceRepository(remote, binding.endpoints.webUrl);
  return githubRepositorySlug(slug) === githubRepositorySlug(`${owner}/${name}`);
}

interface PushAttempt {
  readonly deps: Deps;
  readonly options: Options;
  readonly signal: AbortSignal;
  readonly remoteAlias: string;
  readonly read: GitReadDeps;
  readonly correlationId: string;
}

function prepareCredential(attempt: PushAttempt, binding: GitHubWorkspaceBinding): PushDecision {
  const { deps, options, signal, read, remoteAlias, correlationId } = attempt;
  const expected = options.expectedRemoteUrl;
  if (expected !== undefined && !matchesTarget(binding, expected))
    return refused("expected-mismatch");
  const current = (): boolean =>
    !signal.aborted && binding.current() && options.current?.() !== false;
  if (!current()) return refused(signal.aborted ? "aborted" : "authority");
  // Keiko's governed proxy and CA (ADR-0038, ADR-0128): the push runs with no global Git
  // configuration, so they reach Git only here. An unusable value stops before the credential.
  const transport = gitConnectorTransportSettings(
    gitConnectorTransport(deps, binding.endpoints.webUrl, correlationId),
  );
  if (transport === undefined) return refused("transport-unavailable");
  const credential = deps.githubConnections?.preparePushCredential?.(binding, {
    signal,
    current,
    correlationId,
  });
  if (credential === undefined) return refused("credential-unavailable");
  const { owner, name } = binding.repository;
  return {
    outcome: "connected",
    preparation: {
      kind: "connected",
      remoteUrl: `${binding.endpoints.webUrl}/${owner}/${name}.git`,
      credential: {
        ...credential,
        configArgs: [...transport.configArgs, ...credential.configArgs],
        pinnedEnv: transport.env,
      },
      current,
      trackingRemoteIsCurrent: async (): Promise<boolean> => {
        if (signal.aborted || !binding.current()) return false;
        return matchesTarget(binding, await readGitRemoteUrl(read, remoteAlias));
      },
    },
  };
}

async function prepareBoundDestination(
  attempt: PushAttempt,
  binding: GitHubWorkspaceBinding,
): Promise<PushDecision> {
  const fetchRemote = await readGitRemoteUrl(attempt.read, attempt.remoteAlias);
  if (attempt.signal.aborted) return refused("aborted");
  if (!matchesTarget(binding, fetchRemote)) return refused("url-mismatch");
  return prepareCredential(attempt, binding);
}

async function decidePushPreparation(attempt: PushAttempt): Promise<PushDecision> {
  const { deps, options, read, remoteAlias, signal, correlationId } = attempt;
  if (signal.aborted) return refused("aborted");
  const remotes = await readGitPushRemoteUrls(read, remoteAlias);
  if (read.signal?.aborted === true) return refused("aborted");
  if (remotes.length === 0) return refused("missing-push-url");
  if (!sameUrls(options.reviewedPushUrls, remotes)) return refused("destination-changed");
  const knownHosts = configuredHostNames(deps, correlationId);
  if (knownHosts === undefined) return refused("storage-unavailable");
  return decideDestination(attempt, remotes, knownHosts);
}

// The push addresses decide the destination: one connected GitHub address, or none at all.
async function decideDestination(
  attempt: PushAttempt,
  remotes: readonly string[],
  knownHosts: ReadonlySet<string>,
): Promise<PushDecision> {
  const target = remotes
    .map((url) => inspectDestination(attempt.deps, url, knownHosts))
    .find((destination) => destination.kind !== "unconnected");
  const bound = target?.kind === "bound" ? target.binding : undefined;
  const { reviewedConnection } = attempt.options;
  if (reviewedConnection !== undefined && reviewedConnection !== connectionIdentity(bound))
    return refused("destination-changed");
  if (target === undefined)
    return attempt.options.expectedRemoteUrl === undefined
      ? { outcome: "unconnected", preparation: { kind: "unconnected", remoteUrls: remotes } }
      : refused("expected-mismatch");
  if (remotes.length !== 1) return refused("multiple-push-urls");
  if (target.kind === "refused") return refused(target.outcome);
  return prepareBoundDestination(attempt, target.binding);
}

/** Match the exact configured push destination without exposing a credential to local Git callers. */
export function createGitHubPushPreparation(
  deps: Deps,
  options: Options,
): GitConnectedPushPreparation {
  const correlationId = correlationIdOrUnknown(options.correlationId);
  return async (remoteAlias, signal): Promise<Preparation> => {
    const read: GitReadDeps = {
      workspace: options.workspace,
      processEnv: deps.env,
      signal,
      onTerminated: (evidence): void => {
        logCommandTermination(deps.activityLog ?? processServerLogSink(), correlationId, evidence);
      },
    };
    let decision: PushDecision;
    try {
      decision = await decidePushPreparation({
        deps,
        options,
        read,
        remoteAlias,
        signal,
        correlationId,
      });
    } catch (error) {
      if (signal.aborted) {
        logGitHubPushPreflight(deps, correlationId, "aborted");
        return { kind: "refused" };
      }
      logGitHubPushPreflight(deps, correlationId, "preparation-unavailable");
      throw error;
    }
    logGitHubPushPreflight(deps, correlationId, decision.outcome);
    return decision.preparation;
  };
}
