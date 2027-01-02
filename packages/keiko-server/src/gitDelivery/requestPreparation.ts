// Shared request-preparation prologue for the governed Git delivery routes that resolve a project
// workspace (publish #476, pull request #477, merge #478, and the fetch/pull sync routes). Each of
// those route groups opens BOTH its preview and execute handler with the same three steps: read +
// JSON-parse the bounded body, validate it, then authorize the project workspace — differing only in
// the typed error envelope and the per-route validator. This module is the single home for that
// prologue so the handlers never re-duplicate it.
//
// The commit, local-mutation, and agent-operations routes take a different handler shape (a spec or
// composite-dispatch parameter) and share only the lower-level readParsedGitDeliveryBody guard, not
// this scaffold.

import { CommandCapacityError } from "@oscharko-dev/keiko-security/errors/tools";
import {
  GITHUB_COM_WEB_URL,
  sameGitHubOwnerAndRepo,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { GitRepositoryAgentOperationKind } from "@oscharko-dev/keiko-contracts";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { RouteContext, RouteResult } from "../routes.js";
import { errorBody } from "../route-error.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  CORRELATION_RESPONSE_HEADER,
  correlationIdOrUnknown,
  UNKNOWN_CORRELATION_ID,
} from "../correlation.js";
import {
  unrecognisedOriginRecorder,
  type GitHubIssueReaderAuthorizationObservation,
} from "../coding-context/githubIssueReaderAuthorization.js";
import { processServerLogSink } from "../process-log-sink.js";
import type { ServerLogSink } from "../observability/index.js";
import { errorKindOf, causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import { gitDeliveryActivityErrorKind, resolveProjectWorkspace } from "./execution.js";
import {
  hasOnlyAllowedKeys,
  isNonEmptyString,
  isPlainObject,
  isValidUserInitiatedMarker,
  readParsedGitDeliveryBody,
  scanForbiddenStrings,
  scanUnsafeFormatChars,
} from "./requestGuards.js";
import { readVerifiedGitHubOrigin } from "./verifiedRepositoryIdentity.js";
import {
  authorizeGitDelivery,
  type GitDeliveryApprovalRedemption,
  type GitDeliveryAuthorityDecision,
  type GitDeliveryAuthorityDenial,
  type GitDeliveryDescriptionAuthorityAdmission,
  type GitDeliveryDeliveredPullRequestAdmission,
} from "./runBoundAuthority.js";
import {
  githubOriginDigest,
  githubRepositoryOrigin,
  type GitHubRepositoryOrigin,
  type GitHubRepositoryOriginDeps,
} from "../github/repositoryOrigin.js";
import {
  DEFAULT_GIT_DELIVERY_APPROVAL_STORE,
  parseGitDeliveryApprovalRequest,
  type GitDeliveryApprovalOperation,
  type GitDeliveryApprovalStore,
  type ParsedGitDeliveryApprovalRequest,
} from "./approvalStore.js";

const GIT_DELIVERY_OPERATION_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: [
    "status",
    "diff",
    "branch-list",
    "branch-create",
    "branch-switch",
    "stage",
    "unstage",
    "commit",
    "fetch",
    "pull",
    "push",
    "pull-request",
    "merge",
  ],
} as const;

const GIT_DELIVERY_PHASE_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
  values: ["admission", "continuity"],
} as const;

const AUTHORITY_DENIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.authority.denied",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/requestPreparation.logGitDeliveryAuthorityDenial",
  fields: {
    operation: GIT_DELIVERY_OPERATION_FIELD,
    phase: GIT_DELIVERY_PHASE_FIELD,
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "accepted-run-unavailable",
        "authority-expired",
        "workspace-out-of-envelope",
        "repository-out-of-envelope",
        "mode-denied",
        "approval-required",
        "permission-scope-missing",
        "branch-out-of-envelope",
        "authority-changed",
        "workspace-unresolvable",
        "verified-commit-required",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-delivery-authority"],
  proofIds: ["git.delivery.authority.denied.emitted-line"],
  releaseImpact: "patch",
});

const AUTHORITY_ADMITTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.authority.admitted",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/requestPreparation.logGitDeliveryAuthorityAdmission",
  fields: {
    operation: GIT_DELIVERY_OPERATION_FIELD,
    phase: GIT_DELIVERY_PHASE_FIELD,
    runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
    source: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["local-user"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-delivery-authority-gap"],
  proofIds: ["git.delivery.authority.admitted.emitted-line"],
  releaseImpact: "patch",
});

const REPOSITORY_MISMATCH_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git.delivery.repository.mismatch",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/requestPreparation.logGitDeliveryRepositoryMismatch",
  fields: {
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
  failureClasses: ["git-delivery-repository-binding"],
  proofIds: ["git.delivery.repository.mismatch.emitted-line"],
  releaseImpact: "patch",
});

// The validator each route already exposes: it maps an unknown parsed body to either a typed request
// value (carrying the projectId) or a ready-to-return error result.
export type GitDeliveryValidation<V> =
  | { readonly kind: "ok"; readonly value: V }
  | { readonly kind: "err"; readonly result: RouteResult };

// The three route-specific error envelopes the prologue can return, pre-built by the caller so this
// module stays agnostic of each route's error-code union.
export interface GitDeliveryRequestErrors {
  readonly tooLarge: RouteResult;
  readonly badRequest: RouteResult;
  readonly unknownProject: RouteResult;
  // #3384 B5-8: present only for the route groups whose validated request names an explicit GitHub
  // mutation target (PR create/update, mark-ready, merge) — required together with `prepareGitHubDeliveryRequest`'s
  // `ownerAndRepoOf` extractor. Returned when the resolved workspace's own `origin` remote does not
  // resolve to the request's `ownerAndRepo` (or carries no verifiable GitHub origin at all), so a
  // client can never redirect a governed mutation at a repository the workspace does not own.
  readonly repositoryMismatch?: RouteResult | undefined;
}

const WORKTREE_REQUEST_LABEL = {
  PUSH: { invalid: "governed publish request", size: "governed publish" },
  SYNC: { invalid: "git sync request", size: "git sync" },
  PR: { invalid: "governed pull request", size: "governed pull request" },
  MERGE: { invalid: "governed merge", size: "governed merge" },
  PR_MARK_READY: { invalid: "mark-ready proposal", size: "mark-ready" },
} as const;
const WORKTREE_REQUEST_FAILURE = {
  badRequest: { status: 400, suffix: "BAD_REQUEST" },
  tooLarge: { status: 413, suffix: "PAYLOAD_TOO_LARGE" },
  forbiddenPayload: { status: 400, suffix: "FORBIDDEN_PAYLOAD" },
  unknownProject: { status: 404, suffix: "UNKNOWN_PROJECT" },
  worktreeUnavailable: { status: 409, suffix: "WORKTREE_UNAVAILABLE" },
  repositoryMismatch: { status: 403, suffix: "REPOSITORY_MISMATCH" },
} as const;

type WorktreeRequestRoute = keyof typeof WORKTREE_REQUEST_LABEL;
type WorktreeRequestFailure = keyof typeof WORKTREE_REQUEST_FAILURE;
type WorktreeOnlyRoute = "PUSH" | "SYNC";
type WorktreeOnlyFailure = Exclude<WorktreeRequestFailure, "repositoryMismatch">;

export type GitDeliveryWorktreeErrorCode<Route extends WorktreeRequestRoute> =
  `GIT_DELIVERY_${Route}_${(typeof WORKTREE_REQUEST_FAILURE)[Route extends WorktreeOnlyRoute
    ? WorktreeOnlyFailure
    : WorktreeRequestFailure]["suffix"]}`;

interface GitDeliveryWorktreeRequestErrors extends GitDeliveryRequestErrors {
  readonly forbiddenPayload: RouteResult;
  readonly worktreeUnavailable: RouteResult;
}

/** Worktree and repository-bound requests share refusal construction and keep their wire codes. */
export function createGitDeliveryWorktreeRequestErrors(
  route: WorktreeRequestRoute,
): GitDeliveryWorktreeRequestErrors {
  const label = WORKTREE_REQUEST_LABEL[route];
  const repositoryBound = route !== "PUSH" && route !== "SYNC";
  const forbidden = repositoryBound
    ? "credentials or auth headers"
    : "credentials, headers, or URLs";
  const result = (failure: WorktreeRequestFailure, message: string): RouteResult => {
    const { status, suffix } = WORKTREE_REQUEST_FAILURE[failure];
    return { status, body: errorBody(`GIT_DELIVERY_${route}_${suffix}`, message) };
  };
  return {
    badRequest: result("badRequest", `The request body is not a valid ${label.invalid}.`),
    tooLarge: result("tooLarge", `The ${label.size} request exceeds the maximum size.`),
    forbiddenPayload: result(
      "forbiddenPayload",
      `The request contained a forbidden field. Requests may not carry ${forbidden}.`,
    ),
    unknownProject: result("unknownProject", "The requested project is not a known workspace."),
    worktreeUnavailable: result(
      "worktreeUnavailable",
      "The repository worktree could not be inspected. Confirm the project is a Git repository.",
    ),
    ...(repositoryBound
      ? {
          repositoryMismatch: result(
            "repositoryMismatch",
            "The requested repository does not match this project's own Git remote, or the remote's GitHub server is not connected in Knowledge Pods.",
          ),
        }
      : {}),
  };
}

/** Keiko's own bound on running commands was full: says so instead of blaming the repository. */
export function busyRefusal(error: unknown): RouteResult | undefined {
  if (!(error instanceof CommandCapacityError)) return undefined;
  const message = "Keiko is still busy with other Git work. Try again in a moment.";
  return { status: 409, body: errorBody("GIT_DELIVERY_BUSY", message) };
}

type GitDeliveryPayloadErrors = Pick<
  GitDeliveryWorktreeRequestErrors,
  "badRequest" | "forbiddenPayload"
>;

export function scanGitDeliveryWorktreeRequest(
  parsed: Readonly<Record<string, unknown>>,
  errors: GitDeliveryPayloadErrors,
): RouteResult | undefined {
  if (scanForbiddenStrings(parsed)) return errors.forbiddenPayload;
  return scanUnsafeFormatChars(parsed) ? errors.badRequest : undefined;
}

interface GitDeliveryCommandValidation<Command> {
  readonly allowedKeys: ReadonlySet<string>;
  readonly errors: GitDeliveryPayloadErrors;
  readonly buildCommand: (parsed: Record<string, unknown>) => Command | undefined;
}

/** The person's own way (no accepted run): the explicit marker, and what they confirmed. */
export interface GitDeliveryPersonRequest {
  readonly reviewDigest?: string | undefined;
}

interface GitDeliveryCommandRequest<Command> {
  readonly projectId: string;
  readonly command: Command;
  /** Only an explicit `userInitiated: true` sets this; it is never inferred from a missing run. */
  readonly person?: GitDeliveryPersonRequest | undefined;
}

const REVIEW_DIGEST = /^[0-9a-f]{64}$/u;

// The keys reach here only on a route whose allow-list names them: push and pull request.
function personRequestOf(
  parsed: Readonly<Record<string, unknown>>,
): { readonly person?: GitDeliveryPersonRequest } | undefined {
  const { userInitiated, reviewDigest } = parsed;
  if (!isValidUserInitiatedMarker(userInitiated)) return undefined;
  if (userInitiated !== true) return reviewDigest === undefined ? {} : undefined;
  if (reviewDigest === undefined) return { person: {} };
  return typeof reviewDigest === "string" && REVIEW_DIGEST.test(reviewDigest)
    ? { person: { reviewDigest } }
    : undefined;
}

interface GitDeliveryApprovedCommandRequest<Command> extends GitDeliveryCommandRequest<Command> {
  readonly approval: ParsedGitDeliveryApprovalRequest;
}

function createGitDeliveryCommandValidator<
  Command,
  Request extends GitDeliveryCommandRequest<Command>,
>(
  { allowedKeys, errors, buildCommand }: GitDeliveryCommandValidation<Command>,
  complete: (
    request: GitDeliveryCommandRequest<Command>,
    parsed: Record<string, unknown>,
  ) => Request | undefined,
): (parsed: unknown) => GitDeliveryValidation<Request> {
  const bad: GitDeliveryValidation<Request> = { kind: "err", result: errors.badRequest };
  return (parsed): GitDeliveryValidation<Request> => {
    if (!isPlainObject(parsed) || !hasOnlyAllowedKeys(parsed, allowedKeys)) return bad;
    if (parsed.schemaVersion !== "1" || !isNonEmptyString(parsed.projectId)) return bad;
    const scanError = scanGitDeliveryWorktreeRequest(parsed, errors);
    if (scanError !== undefined) return { kind: "err", result: scanError };
    const command = buildCommand(parsed);
    if (command === undefined) return bad;
    const person = personRequestOf(parsed);
    if (person === undefined) return bad;
    const value = complete({ projectId: parsed.projectId, command, ...person }, parsed);
    return value === undefined ? bad : { kind: "ok", value };
  };
}

/** Preview shares the protected envelope but carries no approval and no client-supplied commit. */
export function createGitDeliveryPreviewValidator<Command>(
  options: GitDeliveryCommandValidation<Command>,
): (parsed: unknown) => GitDeliveryValidation<GitDeliveryCommandRequest<Command>> {
  return createGitDeliveryCommandValidator(
    options,
    (request): GitDeliveryCommandRequest<Command> => request,
  );
}

/** Approval mint and execute parse the same full command and validate the claim envelope. */
export function createGitDeliveryMutationValidator<Command>(
  options: GitDeliveryCommandValidation<Command>,
): (parsed: unknown) => GitDeliveryValidation<GitDeliveryApprovedCommandRequest<Command>> {
  return createGitDeliveryCommandValidator(
    options,
    (request, parsed): GitDeliveryApprovedCommandRequest<Command> | undefined => {
      const approval = parseGitDeliveryApprovalRequest(parsed.approval);
      return approval === undefined ? undefined : { ...request, approval };
    },
  );
}

export type PreparedGitDeliveryRequest<V> =
  | { readonly ok: true; readonly value: V; readonly workspace: WorkspaceInfo }
  | { readonly ok: false; readonly result: RouteResult };

export type PreparedGitHubDeliveryRequest<V> =
  | {
      readonly ok: true;
      readonly value: V;
      readonly workspace: WorkspaceInfo;
      readonly origin: GitHubRepositoryOrigin;
    }
  | { readonly ok: false; readonly result: RouteResult };

/**
 * The repository part of an approval binding. A request names only `owner/repository`, so on a
 * connected server the approval also carries the server: a checkout repointed to the same
 * `owner/repository` elsewhere no longer matches it. A github.com binding stays as it always was.
 */
export function approvedRepositoryDigest(origin: GitHubRepositoryOrigin): {
  readonly repositoryDigest?: string;
} {
  return origin.webUrl === GITHUB_COM_WEB_URL
    ? {}
    : { repositoryDigest: githubOriginDigest(origin) };
}

export interface GitDeliveryAuthorityTarget {
  readonly headBranchName?: string | undefined;
  readonly baseBranchName?: string | undefined;
  readonly remoteBranchName?: string | undefined;
  readonly repositoryDigest?: string | undefined;
  readonly descriptionApply?: boolean | undefined;
  readonly handoff?: "pr-mark-ready" | undefined;
}

// The exact per-operation approval binding this admission attempt corresponds to — the SAME
// operation + typed command the route's own approve/execute logic mints/consumes moments later.
// Paired with `GitDeliveryAuthorityAuditSeams.approval`/`approvalStore` for the non-consuming peek
// in `gitDeliveryApprovalRedemption` below; never consumed here (the route's own execute-time
// `resolveGitDeliveryApprovalRequirement` call is the single-use consumption).
export interface GitDeliveryApprovalBindingHint {
  readonly operation: GitDeliveryApprovalOperation;
  readonly command: unknown;
}

export interface GitDeliveryAuthorityAuditSeams {
  readonly nowIso?: string | undefined;
  readonly logSink?: ServerLogSink | undefined;
  readonly expectedAuthority?: GitDeliveryAuthorityIdentity | undefined;
  readonly phase?: GitDeliveryAuthorityPhase | undefined;
  // Final-audit F2/#3390 (ADR-0138 D2, epic #3384 correction 5): a delivery effect (commit, push,
  // pull-request, merge, pr-mark-ready, pr-description-apply) is designed to be approval-required,
  // never mode-denied, in every mode below `autonomous-delivery`. Every one of those operations'
  // OWN execute path already enforces a mandatory, mode-independent consumed approval claim
  // regardless of what the repo/org policy pack decides (policyPackMintability.ts documents each
  // one) — so this coarse admission layer does not need a SECOND, redundant claim of its own to
  // admit the attempt. Setting this true defers the "approval-required" disposition to that
  // downstream enforcement, exactly mirroring how `autonomous-delivery` already bypasses the same
  // matrix cell. It must be set at BOTH the mint (`/approve`) and execute admission calls for such
  // an operation (minting has no delivery effect of its own — the human's actual consent is
  // exercised once the minted claim is presented at execute — so it would be incoherent to admit
  // execute but refuse the mint that produces what execute needs) and at the continuity re-check
  // immediately before remote dispatch. Never set it for an operation without such downstream
  // enforcement (workspace-contained local mutations) — see `approval`/`approvalBinding` below for
  // that case instead.
  readonly deliveryApprovalDeferred?: boolean | undefined;
  // The workspace-contained-scope alternative to `deliveryApprovalDeferred` above: local mutations
  // (branch-create/switch, stage/unstage) have no operation-independent mandatory downstream
  // enforcement — the repo/org policy pack decides per command whether a consumed claim is even
  // required — so a lower mode's "approval-required" disposition can only be redeemed by an actual
  // matching claim, never by deferring unconditionally (that would let a routine local edit skip
  // human confirmation entirely in "Ask for approval" mode). `approval` is the SAME claim the
  // caller already parsed from its own request body; `approvalBinding` names the exact operation +
  // command it is bound to. Both are required together; either omitted leaves "approval-required" a
  // hard refusal. The check is a non-consuming peek (`GitDeliveryApprovalStore.matches`) — the
  // caller's own subsequent `resolveGitDeliveryApprovalRequirement` call is what actually consumes
  // the claim once, so it is never spent twice on the same request.
  readonly approval?: ParsedGitDeliveryApprovalRequest | undefined;
  readonly approvalStore?: GitDeliveryApprovalStore | undefined;
  readonly approvalBinding?: GitDeliveryApprovalBindingHint | undefined;
  // #3399 (epic #3384 correction 4): admits the "pull-request" body-only description apply outside
  // a running Code task, over the server-minted description authority, when no run is active. Has
  // no effect on any other operation — `authorizeGitDelivery` only consults it for "pull-request".
  readonly descriptionAuthority?: GitDeliveryDescriptionAuthorityAdmission | undefined;
  // #3390: admits the two handoff operations on a pull request a SETTLED run delivered --
  // ready-for-review and merge -- over that run's durable delivery record, when no run is active.
  // Consulted only for "merge" and the `handoff: "pr-mark-ready"`-tagged "pull-request" request;
  // a plain create/update keeps requiring a running accepted run.
  readonly deliveredPullRequest?: GitDeliveryDeliveredPullRequestAdmission | undefined;
}

export type GitDeliveryAuthorityPhase = (typeof GIT_DELIVERY_PHASE_FIELD.values)[number];

export interface GitDeliveryAuthorityIdentity {
  readonly runId: string;
  readonly envelopeDigest: string;
}

export type GitDeliveryAuthorityGate =
  | ({ readonly allowed: true } & GitDeliveryAuthorityIdentity)
  | {
      readonly allowed: false;
      readonly reason: GitDeliveryAuthorityDenial | "authority-changed";
      readonly result: RouteResult;
    };

interface GitDeliveryAuthorityContinuityInput {
  readonly ctx: RouteContext;
  readonly deps: Pick<UiHandlerDeps, "gitDeliveryAuthority">;
  readonly projectId: string;
  readonly workspace: WorkspaceInfo;
  readonly operation: GitRepositoryAgentOperationKind;
  readonly target?: GitDeliveryAuthorityTarget | undefined;
  readonly admitted: GitDeliveryAuthorityIdentity;
  readonly next?: (() => boolean) | undefined;
  readonly audit?:
    | Pick<
        GitDeliveryAuthorityAuditSeams,
        | "nowIso"
        | "deliveredPullRequest"
        | "logSink"
        | "deliveryApprovalDeferred"
        | "approval"
        | "approvalStore"
        | "approvalBinding"
      >
    | undefined;
  // Optional out-parameter: when the continuity re-check denies (the admitted authority changed or
  // was revoked between admission and remote dispatch), the denial's 403 RouteResult is written here
  // — see GitDeliveryAuthorityContinuityDenialCapture for why the caller needs it.
  readonly denialCapture?: GitDeliveryAuthorityContinuityDenialCapture | undefined;
}

// The continuity guard runs INSIDE the narrow remote adapter, right before the actual network or GitHub
// connection dispatch (see pushExecution.ts/prExecution.ts/mergeExecution.ts's authorityGuarded*Adapter). When it
// denies, the adapter never spawns: it logs the F4 no-spawn marker (logGitDeliveryNoSpawnRefusal in
// execution.ts) and resolves a synthetic, code-less "aborted" execution result instead of calling the
// real adapter — so the gateway's execute phase has something to return. But that synthetic result is
// NOT a real execution outcome: fed through the ordinary success/failure taxonomy it reads as a
// transient, retryable "internal-error" (persisted to the evidence ledger and returned to the client
// with HTTP 200), which is exactly wrong for a request that was refused before anything ran. The route
// already knows how to answer an authority denial correctly (the SAME 403 GIT_DELIVERY_AUTHORITY_DENIED
// body the admission gate returns for the up-front check) — this capture is how the continuity guard,
// which fires deep inside the adapter, hands that 403 back up to the route so it can return the SAME
// body instead of projecting the misleading synthetic result.
export interface GitDeliveryAuthorityContinuityDenialCapture {
  result?: RouteResult;
  reason?: GitDeliveryAuthorityDenial | "authority-changed";
  phase?: "continuity";
}

function deniedAuthorityGate(
  ctx: RouteContext,
  reason: GitDeliveryAuthorityDenial | "authority-changed",
): GitDeliveryAuthorityGate {
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  return {
    allowed: false,
    reason,
    result: {
      status: 403,
      body: errorBody(
        "GIT_DELIVERY_AUTHORITY_DENIED",
        "The accepted runtime authority does not admit this Git delivery operation.",
        correlationId,
      ),
      headers: {
        [CORRELATION_RESPONSE_HEADER]: correlationId,
      },
    },
  };
}

function authorityIdentityChanged(
  decision: GitDeliveryAuthorityIdentity,
  expected: GitDeliveryAuthorityIdentity | undefined,
): boolean {
  return (
    expected !== undefined &&
    (decision.runId !== expected.runId || decision.envelopeDigest !== expected.envelopeDigest)
  );
}

export function logGitDeliveryAuthorityDenial(
  ctx: RouteContext,
  operation: GitRepositoryAgentOperationKind,
  reason:
    | GitDeliveryAuthorityDenial
    | "authority-changed"
    | "workspace-unresolvable"
    | "verified-commit-required",
  phase: GitDeliveryAuthorityPhase = "admission",
  logSink: ServerLogSink = processServerLogSink(),
): void {
  logSink.write(
    activityLogEvent(
      AUTHORITY_DENIED_OPERATION,
      {
        correlationId: correlationIdOrUnknown(ctx.correlationId),
        status: 403,
        errorKind: "authority-denied",
      },
      { operation, phase, reason },
    ),
  );
}

export function logGitDeliveryAuthorityAdmission(
  ctx: RouteContext,
  operation: GitRepositoryAgentOperationKind,
  phase: GitDeliveryAuthorityPhase,
  logSink: ServerLogSink,
  evidence: { readonly runId?: string; readonly source?: "local-user" },
): void {
  logSink.write(
    activityLogEvent(
      AUTHORITY_ADMITTED_OPERATION,
      { correlationId: correlationIdOrUnknown(ctx.correlationId), status: 200 },
      {
        operation,
        phase,
        ...(evidence.runId === undefined ? {} : { runId: evidence.runId }),
        ...(evidence.source === undefined ? {} : { source: evidence.source }),
      },
    ),
  );
}

function authorityPhaseFor(audit: GitDeliveryAuthorityAuditSeams): GitDeliveryAuthorityPhase {
  if (audit.phase !== undefined) return audit.phase;
  return audit.expectedAuthority === undefined ? "admission" : "continuity";
}

function admittedAuthorityGate(
  ctx: RouteContext,
  operation: GitRepositoryAgentOperationKind,
  decision: GitDeliveryAuthorityIdentity,
  audit: GitDeliveryAuthorityAuditSeams,
  phase: GitDeliveryAuthorityPhase,
  logSink: ServerLogSink,
): GitDeliveryAuthorityGate {
  if (authorityIdentityChanged(decision, audit.expectedAuthority)) {
    logGitDeliveryAuthorityDenial(ctx, operation, "authority-changed", phase, logSink);
    return deniedAuthorityGate(ctx, "authority-changed");
  }
  logGitDeliveryAuthorityAdmission(ctx, operation, phase, logSink, { runId: decision.runId });
  return { allowed: true, runId: decision.runId, envelopeDigest: decision.envelopeDigest };
}

// Builds the caller-side redemption hook `authorizeGitDelivery` consults only when its own
// mode/resource-scope/risk matrix resolves "approval-required" for a lower mode (per
// `resolveModeDecision`'s own contract in runBoundAuthority.ts). Two independent mechanisms, never
// combined for one call:
//
//   1. `deliveryApprovalDeferred` — the delivery-scope path (commit/push/pr/merge/pr-mark-ready/
//      pr-description-apply). These operations already enforce a mandatory, mode-independent
//      approval consumption at their OWN execute layer, so admission simply defers to it instead of
//      demanding a second claim of its own — exactly like `autonomous-delivery` already bypasses
//      this same matrix cell.
//   2. `approval` + `approvalStore` + `approvalBinding` — the per-operation path used by local
//      mutations and fetch/pull. A non-consuming peek (`GitDeliveryApprovalStore.matches`) against
//      the SAME claim the caller already parsed from its own request body, bound to the exact
//      operation + command it names. Never `.consume()`s the record: the caller's own subsequent
//      `resolveGitDeliveryApprovalRequirement` call performs the single real consumption, so the
//      claim is spent exactly once even though it is checked here first.
//
// Returns undefined when the caller set neither, so a route that has not been threaded through this
// seam is unaffected: "approval-required" stays a hard refusal (fail-closed).
function gitDeliveryApprovalRedemption(
  projectId: string,
  audit: GitDeliveryAuthorityAuditSeams,
): GitDeliveryApprovalRedemption | undefined {
  if (audit.deliveryApprovalDeferred === true) {
    return (_active, request): boolean =>
      request.operation === "commit" ||
      request.operation === "fetch" ||
      request.operation === "pull" ||
      request.operation === "push" ||
      request.operation === "pull-request" ||
      request.operation === "merge";
  }
  if (audit.approval?.kind !== "claim" || audit.approvalBinding === undefined) return undefined;
  const claim = audit.approval.claim;
  const { operation, command } = audit.approvalBinding;
  const store = audit.approvalStore ?? DEFAULT_GIT_DELIVERY_APPROVAL_STORE;
  const nowMs = Date.parse(audit.nowIso ?? new Date().toISOString());
  // NOT run-bound: mirrors the EXACT binding shape `localMutationRoutes.ts`'s own subsequent
  // `resolveGitDeliveryApprovalRequirement` call already uses for "local-mutation" (project +
  // operation + command only, no runId/envelopeDigest) — the peek must match the same binding hash
  // the real consumption computes, or a claim minted against that shape would never redeem either
  // one.
  return (): boolean =>
    store.matches({
      approval: claim,
      binding: { projectId, operation, command },
      nowMs,
    });
}

/** Evaluates live server-owned authority without recording an admission or issuing a claim. */
export function inspectGitDeliveryAuthority(
  deps: Pick<UiHandlerDeps, "gitDeliveryAuthority">,
  projectId: string,
  workspace: WorkspaceInfo,
  operation: GitRepositoryAgentOperationKind,
  target: GitDeliveryAuthorityTarget,
  audit: GitDeliveryAuthorityAuditSeams,
): GitDeliveryAuthorityDecision {
  return authorizeGitDelivery(
    deps.gitDeliveryAuthority,
    { projectId, workspaceRoot: workspace.root, operation, ...target },
    audit.nowIso ?? new Date().toISOString(),
    gitDeliveryApprovalRedemption(projectId, audit),
    audit.descriptionAuthority,
    audit.deliveredPullRequest,
  );
}

/** Applies and records the delivery-write admission decision for a resolved workspace. */
export function gitDeliveryAuthorityGate(
  ctx: RouteContext,
  deps: Pick<UiHandlerDeps, "gitDeliveryAuthority">,
  projectId: string,
  workspace: WorkspaceInfo,
  operation: GitRepositoryAgentOperationKind,
  target: GitDeliveryAuthorityTarget = {},
  audit: GitDeliveryAuthorityAuditSeams = {},
): GitDeliveryAuthorityGate {
  const decision = inspectGitDeliveryAuthority(
    deps,
    projectId,
    workspace,
    operation,
    target,
    audit,
  );
  const logSink = audit.logSink ?? processServerLogSink();
  const phase = authorityPhaseFor(audit);
  if (decision.allowed) {
    return admittedAuthorityGate(ctx, operation, decision, audit, phase, logSink);
  }
  logGitDeliveryAuthorityDenial(ctx, operation, decision.reason, phase, logSink);
  return deniedAuthorityGate(ctx, decision.reason);
}

export function gitDeliveryAuthorityContinuityGuard(
  input: GitDeliveryAuthorityContinuityInput,
): () => boolean {
  // #3390: the guard runs before EVERY remote dispatch of one operation -- for a mark-ready or a
  // merge that is every CI-reader poll, fifty-odd times per operation -- and each admitted re-check
  // wrote its own identical `git.delivery.authority.admitted` line. One operation now writes one
  // continuity admission line: repeats are suppressed after the first, a denial always logs, and
  // the re-check itself still runs in full every time.
  let admittedLogged = false;
  return (): boolean => {
    const baseSink = input.audit?.logSink ?? processServerLogSink();
    const latest = gitDeliveryAuthorityGate(
      input.ctx,
      input.deps,
      input.projectId,
      input.workspace,
      input.operation,
      input.target,
      {
        ...input.audit,
        logSink: admittedLogged ? withoutRepeatedAdmission(baseSink) : baseSink,
        expectedAuthority: input.admitted,
        phase: "continuity",
      },
    );
    if (latest.allowed) admittedLogged = true;
    if (!latest.allowed) {
      if (input.denialCapture !== undefined) {
        input.denialCapture.result = latest.result;
        input.denialCapture.reason = latest.reason;
        input.denialCapture.phase = "continuity";
      }
      return false;
    }
    return input.next?.() ?? true;
  };
}

/** The sink a repeated, already-logged continuity admission writes through: everything but the
 * identical admission line still reaches the activity log. */
function withoutRepeatedAdmission(sink: ServerLogSink): ServerLogSink {
  return {
    write: (event): void => {
      if (event.op !== "git.delivery.authority.admitted") sink.write(event);
    },
  };
}

export function gitDeliveryAuthorityDenial(
  ctx: RouteContext,
  deps: Pick<UiHandlerDeps, "gitDeliveryAuthority">,
  projectId: string,
  workspace: WorkspaceInfo,
  operation: GitRepositoryAgentOperationKind,
  target: GitDeliveryAuthorityTarget = {},
  audit: GitDeliveryAuthorityAuditSeams = {},
): RouteResult | undefined {
  const gate = gitDeliveryAuthorityGate(ctx, deps, projectId, workspace, operation, target, audit);
  return gate.allowed ? undefined : gate.result;
}

// #3384 B5-8: the workspace's own `origin` remote is the ONLY repository a governed Git-delivery
// mutation may name — never the client-supplied `ownerAndRepo` alone, format-valid or not. Reuses
// the same origin-identity read `verifiedRepositoryIdentity.ts`'s commit-path producer performs
// (`readGitRemoteAliases`/`readGitRemoteUrl`/`githubRepositoryOrigin`), compared the way GitHub
// compares names — so a case-insensitive match still binds, exactly like every other repository-identity
// comparison in this package.
// Body-free evidence for a read failure underneath the repository-binding check (reviewer
// 3941877976): the closed `errorKind` vocabulary, the dist-anchored Keiko-code stack, and the
// cause chain — never the raw error message, which may embed a path or command output.
export interface GitDeliveryRepositoryReadFailure {
  readonly errorKind: string;
  readonly frames: readonly string[];
  readonly causeChain: readonly string[];
}

/**
 * The workspace's own live GitHub origin when the request names exactly that repository, else
 * `undefined`. Every digest a route derives comes from this answer, never from the request, so the
 * same `owner/repository` on another server is another repository. An origin that is not recognised
 * is logged with its reason, which the refusal alone does not carry.
 */
export async function requestedGitHubOrigin(
  deps: GitHubRepositoryOriginDeps,
  workspace: WorkspaceInfo,
  ownerAndRepo: string,
  observation: GitHubIssueReaderAuthorizationObservation,
  reportReadFailure?: (failure: GitDeliveryRepositoryReadFailure) => void,
): Promise<GitHubRepositoryOrigin | undefined> {
  // Fails closed on a read failure (an unreadable or non-Git worktree, a broken `git`) exactly like
  // `githubRemoteOriginFor`'s own resolver already does for the coding-context surface: a
  // denial that is really a broken read is still a denial, never a silent admit. The failure itself
  // is reported to `reportReadFailure` (when supplied) before translating it to the closed refusal, so
  // the caller can preserve structured evidence instead of the exception being discarded.
  try {
    const origin = await readVerifiedGitHubOrigin({ workspace }, (remoteUrl) =>
      githubRepositoryOrigin(deps, remoteUrl, unrecognisedOriginRecorder(remoteUrl, observation)),
    );
    return origin !== undefined && sameGitHubOwnerAndRepo(origin.ownerAndRepo, ownerAndRepo)
      ? origin
      : undefined;
  } catch (error) {
    reportReadFailure?.({
      errorKind: errorKindOf(error),
      frames: keikoStackFrames(error),
      causeChain: causeChain(error),
    });
    return undefined;
  }
}

export function logGitDeliveryRepositoryMismatch(
  ctx: RouteContext,
  logSink: ServerLogSink,
  readFailure?: GitDeliveryRepositoryReadFailure,
): void {
  logSink.write(
    activityLogEvent(
      REPOSITORY_MISMATCH_OPERATION,
      {
        level: readFailure === undefined ? "info" : "warn",
        correlationId: correlationIdOrUnknown(ctx.correlationId),
        status: 403,
        errorKind:
          readFailure === undefined
            ? "permission-denied"
            : gitDeliveryActivityErrorKind(readFailure.errorKind),
      },
      readFailure === undefined
        ? {}
        : {
            failureKind: readFailure.errorKind,
            frames: readFailure.frames,
            causeChain: readFailure.causeChain,
          },
    ),
  );
}

// Runs the shared read → validate → resolve-workspace prologue. Returns the validated request value
// together with its authorized workspace, or the first typed error result encountered. `V` must carry
// the `projectId` the workspace is resolved (and authorized) from. Used as it is by the route groups
// (push/sync) whose request names no explicit repository.
export const prepareGitDeliveryRequest = async <V extends { readonly projectId: string }>(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  errors: GitDeliveryRequestErrors,
  validate: (parsed: unknown) => GitDeliveryValidation<V>,
): Promise<PreparedGitDeliveryRequest<V>> => {
  const read = await readParsedGitDeliveryBody(
    ctx.req,
    () => errors.tooLarge,
    () => errors.badRequest,
  );
  if (!read.ok) return { ok: false, result: read.result };
  const validation = validate(read.value);
  if (validation.kind === "err") return { ok: false, result: validation.result };
  const workspace = resolveProjectWorkspace(deps, validation.value.projectId);
  if (workspace === undefined) return { ok: false, result: errors.unknownProject };
  return { ok: true, value: validation.value, workspace };
};

/**
 * The same prologue for a request that names its GitHub repository: `ownerAndRepoOf` extracts it for
 * the #3384 B5-8 repository-binding check above, and the prepared request carries the origin the
 * server verified.
 */
export const prepareGitHubDeliveryRequest = async <V extends { readonly projectId: string }>(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  errors: GitDeliveryRequestErrors,
  validate: (parsed: unknown) => GitDeliveryValidation<V>,
  ownerAndRepoOf: (value: V) => string,
): Promise<PreparedGitHubDeliveryRequest<V>> => {
  const prepared = await prepareGitDeliveryRequest(ctx, deps, errors, validate);
  return prepared.ok ? bindGitHubOrigin(ctx, deps, errors, prepared, ownerAndRepoOf) : prepared;
};

/** The second step of a GitHub mutation request: the checkout's own origin is the one it names. */
export async function bindGitHubOrigin<V>(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  errors: GitDeliveryRequestErrors,
  prepared: Extract<PreparedGitDeliveryRequest<V>, { readonly ok: true }>,
  ownerAndRepoOf: (value: V) => string,
): Promise<PreparedGitHubDeliveryRequest<V>> {
  let readFailure: GitDeliveryRepositoryReadFailure | undefined;
  const origin = await requestedGitHubOrigin(
    deps,
    prepared.workspace,
    ownerAndRepoOf(prepared.value),
    { correlationId: ctx.correlationId },
    (failure) => {
      readFailure = failure;
    },
  );
  if (origin !== undefined) return { ...prepared, origin };
  logGitDeliveryRepositoryMismatch(ctx, processServerLogSink(), readFailure);
  return { ok: false, result: errors.repositoryMismatch ?? errors.badRequest };
}
