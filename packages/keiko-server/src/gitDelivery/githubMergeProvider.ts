import type { CommandResult, GitDeliveryMergeStrategyHint } from "@oscharko-dev/keiko-contracts";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  createGitHubRepositoryScope,
  githubDeliveryHeadRequest,
  githubDeliveryMergeReadRequest,
  githubPullVerificationRequest,
  nativeRefusalStatus,
  previewGitHubBranchDeletion,
  projectGitHubDeliveryMergeRead,
  readGitHubDeliveryMergeChecks,
  readGitHubDeliveryMergeReviews,
  type GitHubDeliveryMergeRead,
  type GitHubHttpReadResult,
  type GitHubBranchDeletionPin,
  type GitHubRepository,
  type GitHubReviewWriteRequest,
  type GitHubReviewWriteResult,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { isGitHubBranchName } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { reportServerLogFailure } from "@oscharko-dev/keiko-activity-log";
import type {
  GitMergeProvider,
  GitMergeProviderCall,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { logGitDeliveryMutationFailure, logGitDeliveryNoSpawnRefusal } from "./execution.js";
import { processServerLogSink } from "../process-log-sink.js";
import { correlationIdOrUnknown } from "../correlation.js";
import {
  createGitHubDeliveryScope,
  gitHubDeliveryCallResult,
  gitHubDeliveryObject,
  gitHubDeliveryPullNumber,
  stoppedBy,
  type GitHubDeliveryProviderOptions,
  type GitHubDeliveryScope,
  type GitHubDeliveryTransportDeps,
} from "./githubDeliveryTransport.js";

type Read = Exclude<GitMergeProviderCall, { kind: "merge" | "delete-branch" }>;
type Write = Extract<GitMergeProviderCall, { kind: "merge" | "delete-branch" }>;
type Connections = NonNullable<GitHubDeliveryTransportDeps["githubConnections"]>;
type ProviderResult = Awaited<ReturnType<GitMergeProvider>>;

function mergeRead(call: Read): GitHubDeliveryMergeRead | undefined {
  switch (call.kind) {
    case "merge-settings":
      return { kind: call.kind };
    case "merge-protection":
    case "merge-branch-facts":
      return { kind: call.kind, branch: call.target.baseBranchName };
    case "merge-pull-facts": {
      const number = gitHubDeliveryPullNumber(call.target.prExternalId);
      return number === undefined ? undefined : { kind: call.kind, number };
    }
    case "merge-check-facts":
    case "merge-review-facts":
      return undefined;
  }
}

async function observe(
  connections: Connections,
  scope: GitHubDeliveryScope,
  call: Read,
  started: number,
): Promise<CommandResult> {
  if (call.kind === "merge-review-facts")
    return observeReviews(connections, scope, call.target.prExternalId, started);
  if (call.kind === "merge-check-facts")
    return observeChecks(connections, scope, call.target.head, started);
  const operation = mergeRead(call);
  if (operation === undefined) return gitHubDeliveryCallResult(400, started);
  const request = githubDeliveryMergeReadRequest(scope.binding.repository, operation);
  if (request === undefined) return gitHubDeliveryCallResult(400, started);
  const result = await connections.request(scope.binding.connection, request, scope.context);
  return gitHubDeliveryCallResult(result, started, (body) =>
    projectGitHubDeliveryMergeRead(operation, body),
  );
}

async function observeChecks(
  connections: Connections,
  scope: GitHubDeliveryScope,
  head: string,
  started: number,
): Promise<CommandResult> {
  const { connection, repository } = scope.binding;
  const checks = await readGitHubDeliveryMergeChecks(
    (request) => connections.request(connection, request, scope.context),
    repository,
    head,
  );
  return checks === undefined
    ? gitHubDeliveryCallResult(503, started)
    : gitHubDeliveryCallResult(200, started, () => checks);
}

async function observeReviews(
  connections: Connections,
  scope: GitHubDeliveryScope,
  pullId: string,
  started: number,
): Promise<CommandResult> {
  const number = gitHubDeliveryPullNumber(pullId);
  if (number === undefined) return gitHubDeliveryCallResult(400, started);
  const { connection, repository } = scope.binding;
  const reviews = await readGitHubDeliveryMergeReviews(
    (request) => connections.request(connection, request, scope.context),
    repository,
    number,
  );
  return reviews === undefined
    ? gitHubDeliveryCallResult(503, started)
    : gitHubDeliveryCallResult(200, started, () => reviews);
}

const STRATEGIES = {
  squash: "squash",
  rebase: "rebase",
  "merge-commit": "merge",
  "provider-default": "provider-default",
} as const satisfies Readonly<Record<GitDeliveryMergeStrategyHint, string>>;

type MergeOperation = Extract<GitHubReviewWriteRequest, { kind: "merge-pull" }>;

interface MergeTarget {
  readonly operation: MergeOperation;
  readonly baseBranch: string;
  readonly headBranch: string;
}

function mergeTarget(call: Write, repository: GitHubRepository): MergeTarget | undefined {
  const number = gitHubDeliveryPullNumber(call.target.prExternalId);
  const {
    baseBranchName: baseBranch,
    headBranchName: headBranch,
    expectedHeadRefHash,
  } = call.target;
  const head = nativeGitHubCommit(expectedHeadRefHash);
  if (number === undefined || head === undefined || !isGitHubBranchName(baseBranch))
    return undefined;
  return {
    operation: {
      kind: "merge-pull",
      repositoryId: repository.id,
      number,
      head,
      strategy: STRATEGIES[call.target.mergeStrategy],
    },
    baseBranch,
    headBranch,
  };
}

export function nativeGitHubCommit(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-f0-9]{40}$/iu.test(value)
    ? value.toLowerCase()
    : undefined;
}

interface MergedPull {
  readonly number: number;
  readonly head: string;
  readonly branch: string;
  readonly branchInRepository: boolean;
}

interface MergeProviderOptions extends GitHubDeliveryProviderOptions {
  readonly beforeMergeFollowUp?: (() => boolean) | undefined;
  readonly activityLog?: GitHubDeliveryTransportDeps["activityLog"];
}

interface MergeFollowUp {
  readonly scope: GitHubDeliveryScope;
  readonly log: ServerLogSink;
}

function guardMergeScope(
  scope: GitHubDeliveryScope,
  current: (() => boolean) | undefined,
): GitHubDeliveryScope {
  return {
    ...scope,
    context: {
      ...scope.context,
      current: () => scope.context.current() && current?.() !== false,
    },
  };
}

function readBackMerge(
  result: GitHubReviewWriteResult,
  target: MergeTarget,
  acknowledgedCommit: string | undefined,
): MergedPull | undefined {
  if (result.kind !== "response" || result.status !== 200 || result.truncated === true)
    return undefined;
  const pull = gitHubDeliveryObject(result.body);
  const commit = nativeGitHubCommit(pull?.merge_commit_sha);
  if (commit === undefined || (acknowledgedCommit !== undefined && commit !== acknowledgedCommit))
    return undefined;
  return matchesMergedPull(pull, target) ? mergedPullHead(pull, target) : undefined;
}

function matchesMergedPull(
  pull: Readonly<Record<string, unknown>> | undefined,
  target: MergeTarget,
): pull is Readonly<Record<string, unknown>> {
  return pull?.state === "closed" && pull.merged === true && matchesPullDestination(pull, target);
}

function sourceRepositoryId(value: unknown): unknown {
  return gitHubDeliveryObject(gitHubDeliveryObject(value)?.repo)?.id;
}

function matchesPullIdentity(
  pull: Readonly<Record<string, unknown>>,
  { operation }: MergeTarget,
): boolean {
  return (
    pull.number === operation.number && sourceRepositoryId(pull.base) === operation.repositoryId
  );
}

function matchesPullDestination(
  pull: Readonly<Record<string, unknown>>,
  target: MergeTarget,
): boolean {
  return (
    matchesPullIdentity(pull, target) && gitHubDeliveryObject(pull.base)?.ref === target.baseBranch
  );
}

function mergedPullHead(
  pull: Readonly<Record<string, unknown>>,
  { operation, headBranch }: MergeTarget,
): MergedPull | undefined {
  const head = gitHubDeliveryObject(pull.head);
  if (head?.sha !== operation.head || head.ref !== headBranch) return undefined;
  return {
    number: operation.number,
    head: operation.head,
    branch: headBranch,
    branchInRepository: sourceRepositoryId(head) === operation.repositoryId,
  };
}

const DISPATCH_REFUSALS = [
  "already-merged",
  "closed",
  "draft",
  "head-moved",
  "base-moved",
  "destination-changed",
  "verification-unavailable",
  "cancelled",
  "timed-out",
] as const;
type DispatchRefusalReason = (typeof DISPATCH_REFUSALS)[number];
const DISPATCH_STATUS_CLASSES = [
  "2xx",
  "3xx",
  "4xx",
  "5xx",
  "other",
  "transport",
  "truncated",
  "malformed",
] as const;
type DispatchStatusClass = (typeof DISPATCH_STATUS_CLASSES)[number];
interface LoggedRefusal {
  readonly reason: DispatchRefusalReason;
  readonly status: number;
  readonly statusClass?: DispatchStatusClass;
}
// A revoked authority is logged by `logGitDeliveryNoSpawnRefusal`, never as a dispatch refusal.
interface RevokedRefusal {
  readonly reason: "authority-changed";
  readonly status: 403;
}
type DispatchRefusal = LoggedRefusal | RevokedRefusal;

const DISPATCH_REFUSED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "github.merge.dispatch-refused",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "gitDelivery/githubMergeProvider.recordDispatchRefusal",
  fields: {
    reason: { type: "string", dataClass: "closed-enum", required: true, values: DISPATCH_REFUSALS },
    statusClass: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: DISPATCH_STATUS_CLASSES,
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "timeline",
  failureClasses: ["github-connection-custody"],
  proofIds: ["github.merge.dispatch-refused.body-free"],
  releaseImpact: "patch",
});

// Each refusal reads as the merge rejection it is: a moved head or base as `head-modified`, a merged
// pull as `already-merged`, a closed or draft pull, or one that is no longer the approved pull, as
// `not-mergeable`. A verification read that failed keeps its HTTP status, so a revoked token reads
// as a permission problem, not an outage.
const DISPATCH_REFUSAL_TEXT: Readonly<Partial<Record<DispatchRefusalReason, string>>> = {
  "already-merged": "HTTP 409 Pull request is already merged",
  closed: "HTTP 409 Pull request is closed and not mergeable",
  draft: "HTTP 409 Pull request is a draft and not mergeable",
  "head-moved": "HTTP 409 Head branch was modified after the approval",
  "base-moved": "HTTP 409 Base branch was modified after the approval",
  "destination-changed": "HTTP 409 Pull request is no longer the approved pull and not mergeable",
};

function moved(
  pull: Readonly<Record<string, unknown>>,
  target: MergeTarget,
): DispatchRefusalReason | undefined {
  if (pull.merged === true) return "already-merged";
  if (pull.state !== "open") return "closed";
  if (pull.draft !== false) return "draft";
  if (!matchesPullIdentity(pull, target)) return "destination-changed";
  if (gitHubDeliveryObject(pull.base)?.ref !== target.baseBranch) return "base-moved";
  const head = gitHubDeliveryObject(pull.head);
  if (head?.ref !== target.headBranch || nativeGitHubCommit(head.sha) !== target.operation.head)
    return "head-moved";
  return undefined;
}

function statusClassOf(status: number): DispatchStatusClass {
  if (status >= 500 && status < 600) return "5xx";
  if (status >= 400 && status < 500) return "4xx";
  if (status >= 300 && status < 400) return "3xx";
  return status >= 200 && status < 300 ? "2xx" : "other";
}

// Only a 4xx or 5xx answer keeps its own status: a 2xx or 3xx the verification cannot read is an
// unknown, and passing it through would read as a dispatched success.
function unverifiable(response: GitHubHttpReadResult | undefined): LoggedRefusal {
  const reason = "verification-unavailable";
  if (response?.kind !== "response") return { reason, status: 503, statusClass: "transport" };
  if (response.status === 200)
    return {
      reason,
      status: 503,
      statusClass: response.truncated === true ? "truncated" : "malformed",
    };
  const statusClass = statusClassOf(response.status);
  const keepsStatus = statusClass === "4xx" || statusClass === "5xx";
  return { reason, status: keepsStatus ? response.status : 503, statusClass };
}

// A deadline or a cancelled request also ends the scope's authority; it is named for what it is.
function stoppedRefusal(signal: AbortSignal): LoggedRefusal | undefined {
  const stopped = stoppedBy(signal);
  return stopped === undefined ? undefined : { reason: stopped, status: 503 };
}

function revokedOrStopped(scope: GitHubDeliveryScope): DispatchRefusal | undefined {
  const stopped = stoppedRefusal(scope.context.signal);
  if (stopped !== undefined) return stopped;
  return scope.context.current() ? undefined : { reason: "authority-changed", status: 403 };
}

async function verifyMergeDispatchTarget(
  connections: Connections,
  scope: GitHubDeliveryScope,
  target: MergeTarget,
  log: ServerLogSink,
): Promise<DispatchRefusal | undefined> {
  const before = revokedOrStopped(scope);
  if (before !== undefined) return before;
  const { connection, repository } = scope.binding;
  try {
    const response = await connections.request(
      connection,
      githubPullVerificationRequest(repository, target.operation.number),
      scope.context,
    );
    const after = revokedOrStopped(scope);
    if (after !== undefined) return after;
    if (response.kind !== "response" || response.status !== 200 || response.truncated === true)
      return unverifiable(response);
    const pull = gitHubDeliveryObject(response.body);
    if (pull === undefined) return unverifiable(response);
    const reason = moved(pull, target);
    return reason === undefined ? undefined : { reason, status: 409 };
  } catch (error) {
    const stopped = stoppedRefusal(scope.context.signal);
    if (stopped !== undefined) return stopped;
    logGitDeliveryMutationFailure(log, "merge", "readiness", error, scope.context.correlationId);
    return unverifiable(undefined);
  }
}

// The closed error kind follows what the refusal says: a stopped call is `cancelled` or `timeout`,
// a rejected credential `authority-denied`, a throttled one `rate-limited`, a moved target
// `target-mutated`; everything else the verification could not read is `unavailable`.
function refusalErrorKind(refusal: LoggedRefusal): ActivityLogErrorKind {
  if (refusal.reason === "cancelled") return "cancelled";
  if (refusal.reason === "timed-out") return "timeout";
  switch (refusal.status) {
    case 401:
    case 403:
      return "authority-denied";
    case 429:
      return "rate-limited";
    case 409:
      return "target-mutated";
    default:
      return "unavailable";
  }
}

function recordDispatchRefusal(
  log: ServerLogSink,
  refusal: LoggedRefusal,
  correlationId: string | undefined,
): void {
  const id = correlationIdOrUnknown(correlationId);
  const errorKind = refusalErrorKind(refusal);
  try {
    log.write(
      activityLogEvent(
        DISPATCH_REFUSED,
        { correlationId: id, level: "warn", errorKind },
        {
          reason: refusal.reason,
          ...(refusal.statusClass === undefined ? {} : { statusClass: refusal.statusClass }),
        },
      ),
    );
  } catch (error) {
    reportServerLogFailure(error, {
      op: DISPATCH_REFUSED.op,
      correlationId: id,
      loss: "event-dropped",
    });
  }
}

function mergeDispatchRefusal(
  refusal: DispatchRefusal,
  started: number,
  correlationId: string | undefined,
  log: ServerLogSink,
): ProviderResult {
  const result = gitHubDeliveryCallResult(refusal.status, started);
  if (refusal.reason === "authority-changed") {
    logGitDeliveryNoSpawnRefusal(log, "merge", correlationId);
    return { ...result, notDispatched: true };
  }
  recordDispatchRefusal(log, refusal, correlationId);
  return {
    ...result,
    notDispatched: true,
    stderr: DISPATCH_REFUSAL_TEXT[refusal.reason] ?? result.stderr,
  };
}

async function performMerge(
  connections: Connections,
  scope: GitHubDeliveryScope,
  call: Write,
  started: number,
  followUp: MergeFollowUp,
): Promise<{ readonly result: ProviderResult; readonly merged?: MergedPull }> {
  const target = mergeTarget(call, scope.binding.repository);
  if (target === undefined || connections.write === undefined)
    return { result: gitHubDeliveryCallResult(403, started) };
  const refusal = await verifyMergeDispatchTarget(connections, scope, target, followUp.log);
  if (refusal !== undefined) {
    return {
      result: mergeDispatchRefusal(refusal, started, scope.context.correlationId, followUp.log),
    };
  }
  const write = await requestMergeWrite(connections.write, scope, target.operation, followUp.log);
  if (
    write !== undefined &&
    (write.notDispatched === true || nativeRefusalStatus(write) !== undefined)
  )
    return { result: gitHubDeliveryCallResult(write, started) };
  const acknowledgedCommit = mergeAcknowledgement(write);
  const merged = await confirmMerge(connections, target, acknowledgedCommit, followUp);
  if (merged !== undefined)
    return { merged, result: gitHubDeliveryCallResult(200, started, () => true) };
  return { result: unconfirmedMergeResult(write, acknowledgedCommit, started) };
}

async function requestMergeWrite(
  write: NonNullable<Connections["write"]>,
  scope: GitHubDeliveryScope,
  operation: MergeOperation,
  log: ServerLogSink,
): Promise<GitHubReviewWriteResult | undefined> {
  try {
    return await write(scope.binding.connection, operation, scope.context);
  } catch (error) {
    logGitDeliveryMutationFailure(log, "merge", "dispatch", error, scope.context.correlationId);
    return undefined;
  }
}

function mergeAcknowledgement(write: GitHubReviewWriteResult | undefined): string | undefined {
  if (write?.kind !== "response" || write.status !== 200 || write.truncated === true)
    return undefined;
  const body = gitHubDeliveryObject(write.body);
  return body?.merged === true ? nativeGitHubCommit(body.sha) : undefined;
}

function unconfirmedMergeResult(
  write: GitHubReviewWriteResult | undefined,
  acknowledgedCommit: string | undefined,
  started: number,
): ProviderResult {
  return {
    ...gitHubDeliveryCallResult(503, started),
    timedOut: write?.kind === "transport-failure" && write.timedOut === true,
    mergeConfirmation: acknowledgedCommit === undefined ? "unknown" : "unconfirmed",
  };
}

async function confirmMerge(
  connections: Connections,
  target: MergeTarget,
  acknowledgedCommit: string | undefined,
  { scope, log }: MergeFollowUp,
): Promise<MergedPull | undefined> {
  try {
    if (!scope.context.current()) return undefined;
    const { connection, repository } = scope.binding;
    const read = await connections.request(
      connection,
      githubPullVerificationRequest(repository, target.operation.number),
      scope.context,
    );
    return readBackMerge(read, target, acknowledgedCommit);
  } catch (error) {
    logGitDeliveryMutationFailure(
      log,
      "merge",
      "post-observation",
      error,
      scope.context.correlationId,
    );
    return undefined;
  }
}

async function removeMergedBranch(
  connections: Connections,
  scope: GitHubDeliveryScope,
  call: Write,
  merged: MergedPull | undefined,
  started: number,
): Promise<CommandResult> {
  if (!approvedCleanupTarget(merged, call) || connections.write === undefined)
    return gitHubDeliveryCallResult(403, started);
  const { repository, connection } = scope.binding;
  const read = (
    operation: Parameters<Connections["request"]>[1],
  ): ReturnType<Connections["request"]> =>
    connections.request(connection, operation, scope.context);
  const binding = {
    scope: createGitHubRepositoryScope([repository], repository.id, connection.generation),
  };
  const preview = (): ReturnType<typeof previewGitHubBranchDeletion> =>
    previewGitHubBranchDeletion(binding, { branch: merged.branch }, read);
  const impact = await preview();
  if (!safeMergeCleanupImpact(impact, merged.head)) return gitHubDeliveryCallResult(409, started);
  const ref = githubDeliveryHeadRequest(repository, merged.branch, "commit");
  if (ref === undefined) return gitHubDeliveryCallResult(400, started);
  if (!isMergedBranchHead(await read(ref), merged)) return gitHubDeliveryCallResult(409, started);
  const fresh = await preview();
  if (!safeMergeCleanupImpact(fresh, merged.head) || fresh.impactDigest !== impact.impactDigest)
    return gitHubDeliveryCallResult(409, started);
  if (!scope.context.current()) return gitHubDeliveryCallResult(403, started);
  const write = await connections.write(
    connection,
    {
      kind: "everyday",
      repositoryId: repository.id,
      tool: "github.delete-branch",
      args: { branch: merged.branch },
    },
    scope.context,
  );
  return gitHubDeliveryCallResult(write, started);
}

function approvedCleanupTarget(merged: MergedPull | undefined, call: Write): merged is MergedPull {
  return (
    merged !== undefined &&
    merged.branchInRepository &&
    merged.number === gitHubDeliveryPullNumber(call.target.prExternalId) &&
    merged.head === call.target.expectedHeadRefHash?.toLowerCase() &&
    merged.branch === call.target.headBranchName
  );
}

function safeMergeCleanupImpact(
  impact: Awaited<ReturnType<typeof previewGitHubBranchDeletion>>,
  head: string,
): impact is GitHubBranchDeletionPin {
  // The merge approval carries no consent to affect another open pull request.
  return "headSha" in impact && impact.headSha === head && impact.openPullCount === 0;
}

function isMergedBranchHead(result: GitHubReviewWriteResult, merged: MergedPull): boolean {
  if (result.kind !== "response" || result.status !== 200 || result.truncated === true)
    return false;
  const ref = gitHubDeliveryObject(result.body);
  const object = gitHubDeliveryObject(ref?.object);
  return (
    ref?.ref === `refs/heads/${merged.branch}` &&
    object?.type === "commit" &&
    object.sha === merged.head
  );
}

// A merge stopped before its scope was bound is a deadline or a cancellation, not a refusal of the
// authority; every other unbound call keeps the plain refusal.
function unboundResult(
  call: GitMergeProviderCall,
  signal: AbortSignal,
  started: number,
  correlationId: string | undefined,
  log: ServerLogSink,
): ProviderResult {
  const stopped = call.kind === "merge" ? stoppedRefusal(signal) : undefined;
  return stopped === undefined
    ? gitHubDeliveryCallResult(403, started)
    : mergeDispatchRefusal(stopped, started, correlationId, log);
}

/** Keep Git Delivery's approval and readiness gate, and dispatch on its verified connector binding. */
export function createGitHubMergeProvider(
  deps: GitHubDeliveryTransportDeps,
  options: MergeProviderOptions,
): GitMergeProvider {
  const acquire = createGitHubDeliveryScope(deps, { ...options, current: undefined });
  const followUpGuard = options.beforeMergeFollowUp ?? options.current;
  const log = options.activityLog ?? deps.activityLog ?? processServerLogSink();
  let merged: MergedPull | undefined;
  return async (call, signal): Promise<ProviderResult> => {
    const started = performance.now();
    const proof = merged;
    if (call.kind === "merge" || call.kind === "delete-branch") merged = undefined;
    const bound = await acquire(call.target.ownerAndRepo, signal);
    const connections = deps.githubConnections;
    if (bound === undefined || connections === undefined)
      return unboundResult(call, signal, started, options.correlationId, log);
    const scope = guardMergeScope(
      bound,
      call.kind === "delete-branch" ? followUpGuard : options.current,
    );
    if (!scope.context.current()) return gitHubDeliveryCallResult(403, started);
    if (call.kind === "delete-branch") {
      return removeMergedBranch(connections, scope, call, proof, started);
    }
    if (call.kind === "merge") {
      const outcome = await performMerge(connections, scope, call, started, {
        scope: guardMergeScope(bound, followUpGuard),
        log,
      });
      merged = outcome.merged;
      return outcome.result;
    }
    return observe(connections, scope, call, started);
  };
}
