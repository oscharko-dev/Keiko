import { githubResponseFailure } from "@oscharko-dev/keiko-connectors";
import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  gitDeliveryObservationFailure,
  type GitDeliveryObservationFailureReason,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import { gitPullRequestWebUrl } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  githubDeliveryObservationRequest,
  projectGitHubDeliveryObservation,
  type GitHubRepository,
  type GitHubHttpReadResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitDeliveryObservationPort } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { correlationIdOrUnknown } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  createGitHubDeliveryScope,
  gitHubDeliveryCallResult,
  gitHubDeliveryObject,
  stoppedBy,
  type GitHubDeliveryProviderOptions,
  type GitHubDeliveryScope,
  type GitHubDeliveryScopeRefusal,
  type GitHubDeliveryTransportDeps,
} from "./githubDeliveryTransport.js";

const REFUSAL = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.observation.refused",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/githubObservationProvider.refusedObservation",
  fields: {
    operation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["ci", "failure", "journey", "workflow-repository", "workflow-revision"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "connection-unavailable",
        "binding-unavailable",
        "repository-mismatch",
        "invalid-request",
        "authority-changed",
        "workflow-outside-scope",
        "repository-identity-mismatch",
        "graphql-errors",
        "rate-limited",
        "timed-out",
        "cancelled",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "timeline",
  failureClasses: ["github-connection-custody"],
  proofIds: ["github.observation.refused.body-free"],
  releaseImpact: "minor",
});

type ObservationRefusal = (typeof REFUSAL.fields.reason.values)[number];
type ObservationResult = Awaited<ReturnType<GitDeliveryObservationPort>>;
type RefusalMapping = readonly [number, GitDeliveryObservationFailureReason, ActivityLogErrorKind];
const REFUSAL_MAPPING = {
  "connection-unavailable": [403, "auth-required", "unavailable"],
  "binding-unavailable": [403, "invalid-binding", "authority-denied"],
  "repository-mismatch": [403, "invalid-binding", "authority-denied"],
  "invalid-request": [400, "invalid-binding", "invalid-request"],
  "authority-changed": [403, "authority-denied", "authority-denied"],
  "workflow-outside-scope": [403, "requirements-ambiguous", "authority-denied"],
  "repository-identity-mismatch": [409, "revision-changed", "conflict"],
  "graphql-errors": [409, "malformed-response", "unavailable"],
  "rate-limited": [429, "rate-limited", "rate-limited"],
  "timed-out": [504, "timeout", "timeout"],
  cancelled: [499, "cancelled", "cancelled"],
} as const satisfies Record<ObservationRefusal, RefusalMapping>;

type RefuseObservation = (reason: ObservationRefusal, retryAfterMs?: number) => ObservationResult;

function refusedObservation(
  deps: GitHubDeliveryTransportDeps,
  options: GitHubDeliveryProviderOptions,
  operation: GitDeliveryObservationRead["kind"],
  started: number,
): RefuseObservation {
  return (reason, retryAfterMs): ObservationResult => {
    const [status, failure, errorKind] = REFUSAL_MAPPING[reason];
    (deps.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        REFUSAL,
        { correlationId: correlationIdOrUnknown(options.correlationId), level: "warn", errorKind },
        { operation, reason },
      ),
    );
    return {
      ...gitHubDeliveryCallResult(status, started),
      observationFailure: gitDeliveryObservationFailure(failure, retryAfterMs),
    };
  };
}

function observationRepository(
  operation: GitDeliveryObservationRead,
  { binding }: GitHubDeliveryScope,
): GitHubRepository | undefined {
  const { repository, repositoryScope } = binding;
  if (operation.kind === "workflow-repository")
    return repositoryScope.repositories.find(({ id }) => id === operation.id);
  if (operation.kind === "workflow-revision")
    return repositoryScope.repositories.find(({ id }) => id === operation.repositoryId);
  return repository;
}

interface NamedPullRequest {
  readonly url: unknown;
  readonly repository: unknown;
  readonly number: unknown;
}

function restPullRequest(body: unknown): NamedPullRequest {
  const pull = gitHubDeliveryObject(body);
  const base = gitHubDeliveryObject(pull?.base);
  const repository = gitHubDeliveryObject(base?.repo)?.full_name;
  return { url: pull?.html_url, repository, number: pull?.number };
}

function graphPullRequest(body: unknown): NamedPullRequest {
  const data = gitHubDeliveryObject(gitHubDeliveryObject(body)?.data);
  const pull = gitHubDeliveryObject(gitHubDeliveryObject(data?.repository)?.pullRequest);
  const repository = gitHubDeliveryObject(pull?.repository)?.nameWithOwner;
  return { url: pull?.url, repository, number: pull?.number };
}

function namedPullRequest(
  operation: GitDeliveryObservationRead,
  body: unknown,
): NamedPullRequest | undefined {
  if (operation.kind === "journey") return graphPullRequest(body);
  return operation.kind === "ci" && operation.view === "pull-request"
    ? restPullRequest(body)
    : undefined;
}

// A well-formed pull request address on any other server than the bound one is never observed as
// this pull request. A malformed one stays the parser's to refuse.
function onAnotherServer(
  operation: GitDeliveryObservationRead,
  body: unknown,
  webUrl: string,
): boolean {
  const pull = namedPullRequest(operation, body);
  if (
    typeof pull?.url !== "string" ||
    typeof pull.repository !== "string" ||
    typeof pull.number !== "number"
  )
    return false;
  const named = gitPullRequestWebUrl(pull.url, pull.repository, pull.number);
  return named !== undefined && named !== webUrl;
}

function observationResult(
  operation: GitDeliveryObservationRead,
  response: GitHubHttpReadResult,
  started: number,
  { repositoryId, webUrl }: { readonly repositoryId: number; readonly webUrl: string },
  refuse: RefuseObservation,
): ObservationResult {
  if (response.kind === "response") {
    if (onAnotherServer(operation, response.body, webUrl))
      return refuse("repository-identity-mismatch");
    const refusal = providerRefusal(operation, response, refuse);
    if (refusal !== undefined) return refusal;
  }
  const project = (body: unknown): unknown =>
    projectGitHubDeliveryObservation(operation, body, repositoryId);
  if (operation.kind === "failure")
    return gitHubDeliveryCallResult(response, started, project, "diagnostic-text");
  if (
    operation.kind !== "journey" ||
    response.kind !== "response" ||
    response.status !== 200 ||
    response.truncated === true
  )
    return gitHubDeliveryCallResult(response, started, project);
  const journey = project(response.body);
  return journey === undefined
    ? refuse("repository-identity-mismatch")
    : gitHubDeliveryCallResult(response, started, () => journey);
}

type NativeResponse = Extract<GitHubHttpReadResult, { kind: "response" }>;

function rateLimitedGraphError(error: unknown): boolean {
  const entry = gitHubDeliveryObject(error);
  return (
    entry?.type === "RATE_LIMITED" ||
    gitHubDeliveryObject(entry?.extensions)?.code === "RATE_LIMITED"
  );
}

function providerRefusal(
  operation: GitDeliveryObservationRead,
  response: NativeResponse,
  refuse: RefuseObservation,
): ObservationResult | undefined {
  const graphBody = operation.kind === "journey" ? gitHubDeliveryObject(response.body) : undefined;
  const errors = graphBody?.errors;
  const graphRateLimit = Array.isArray(errors) && errors.some(rateLimitedGraphError);
  const failure = githubResponseFailure(graphRateLimit ? { ...response, status: 429 } : response);
  switch (failure?.reason) {
    case "primary-rate-limit":
    case "secondary-rate-limit":
      return refuse("rate-limited", retryAfterMilliseconds(failure));
    default:
      return errors === undefined ? undefined : refuse("graphql-errors");
  }
}

// A primary rate limit names its end as `x-ratelimit-reset` rather than `retry-after`.
function retryAfterMilliseconds(failure: {
  readonly retryAfterSeconds?: number | undefined;
  readonly resetAt?: number | undefined;
}): number | undefined {
  if (failure.retryAfterSeconds !== undefined) return failure.retryAfterSeconds * 1000;
  return failure.resetAt === undefined
    ? undefined
    : Math.max(0, failure.resetAt * 1000 - Date.now());
}

/** CI, diagnostics and the delivery journey share the checked workspace repository. */
export function createGitHubObservationProvider(
  deps: GitHubDeliveryTransportDeps,
  options: GitHubDeliveryProviderOptions,
): GitDeliveryObservationPort {
  const acquire = createGitHubDeliveryScope(deps, options);
  return async (operation, signal): Promise<ObservationResult> => {
    const started = performance.now();
    const refuse = refusedObservation(deps, options, operation.kind, started);
    const connections = deps.githubConnections;
    if (connections === undefined) return refuse("connection-unavailable");
    const workspaceRepository =
      operation.kind === "workflow-revision" ? operation.workspaceRepository : operation.repository;
    let scopeFailure: GitHubDeliveryScopeRefusal = "binding-unavailable";
    const scope = await acquire(workspaceRepository, signal, (reason) => {
      scopeFailure = reason;
    });
    if (scope === undefined) return refuse(stoppedBy(signal) ?? scopeFailure);
    const repository = observationRepository(operation, scope);
    if (repository === undefined) return refuse("workflow-outside-scope");
    const request = githubDeliveryObservationRequest(repository, operation);
    if (request === undefined) return refuse("invalid-request");
    const response = await connections.request(scope.binding.connection, request, scope.context);
    const stopped = stoppedBy(signal);
    if (stopped !== undefined) return refuse(stopped);
    if (!scope.context.current()) return refuse("authority-changed");
    const bound = { repositoryId: repository.id, webUrl: scope.binding.endpoints.webUrl };
    return observationResult(operation, response, started, bound, refuse);
  };
}
