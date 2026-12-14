// Governed PR-description application routes (#3399, epic #3384 correction 4, ADR-0086).
//
//   * POST /api/git-delivery/pr-description/preview  — Captures the exact base-to-head snapshot,
//       generates a validated description artifact through the Model Gateway, and reconciles it
//       into the one versioned managed region — never mutating the remote PR. Returns the exact
//       rendered preview and a bounded proposal id.
//   * POST /api/git-delivery/pr-description/review  — Returns that exact server-held preview for a
//       proposal id without regenerating or reconstructing its body.
//   * POST /api/git-delivery/pr-description/approve  — Mints the one-use description-apply approval
//       claim `apply` consumes, bound to this exact proposal (repository, PR, base/head, current-body
//       and outside-region digests, draft version, final-body digest) — mirrors createHandleCommitApprove
//       /createHandlePushApprove/createHandlePrApprove, but through the description service's own
//       continuation (`PrDescriptionApprovals`) rather than a caller-presented claim object, since the
//       server retains the proposal server-side between these calls.
//   * POST /api/git-delivery/pr-description/apply  — Re-reads current PR base/head/body immediately
//       before the effect and, only on an exact match with a consumed approval, sends the body-only
//       PATCH through `GitPullRequestBodyAdapter`. Never includes title, base, or draft state.
//   * POST /api/git-delivery/pr-description/status  — Read-only. Reconciles and returns the current
//       `PrDescriptionApplicationStatus` for the bound repository/PR.
//
// Admission: exactly like every other Git delivery mutation, through `gitDeliveryAuthorityGate` for
// the "pull-request" operation — but that gate now also accepts the server-minted description
// authority when no run is active (#3399's addition to `authorizeGitDelivery`), so this route group
// is reachable from a running Code task AND from a Chat/post-terminal caller holding a live
// description authority for the exact (remoteDigest, PR, snapshotDigest) scope. Every other Git
// delivery route keeps requiring a running run; this is the only route group where the fallback
// applies. CSRF + JSON content type are enforced centrally by server.ts.
//
// Content-free in evidence and logs: only ids, digests, counts, and typed states — never PR body
// text, diffs, or prompts.

import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { PrDescription } from "@oscharko-dev/keiko-model-gateway";
import { PR_DESCRIPTION_LANGUAGES } from "@oscharko-dev/keiko-contracts/runtime/pr-description";
import type {
  PrDescriptionApplicationReason,
  PrDescriptionApplicationStatus,
} from "@oscharko-dev/keiko-contracts/runtime/pr-description-application";
import { GITHUB_ISSUE_NUMBER_MAX } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { isGitHubIssueReaderAuthorized } from "../coding-context/githubIssueReaderAuthorization.js";
import type { GitPullRequestBodyAdapter } from "@oscharko-dev/keiko-tools";
import { createGitPullRequestAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { createGitHubPullProvider, gitHubPullFailureReporter } from "./githubPullProvider.js";
import type { RouteContext, HumanRouteTableEntry, RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { processServerLogSink } from "../process-log-sink.js";
import type { GitChangeSnapshotService } from "../gitChangeSnapshotService.js";
import { codingWorkbenchRemoteDigest } from "../coding-context/githubIssueResolution.js";
import type { GitDeliveryApprovalStore } from "./approvalStore.js";
import { gitDeliveryActivityErrorKind, resolveProjectWorkspace } from "./execution.js";
import {
  hasOnlyAllowedKeys,
  isNonEmptyString,
  isOwnerAndRepo,
  isPlainObject,
  readParsedGitDeliveryBody,
  scanForbiddenStrings,
  scanUnsafeFormatChars,
} from "./requestGuards.js";
import {
  gitDeliveryAuthorityGate,
  gitDeliveryRepositoryBindingMismatch,
} from "./requestPreparation.js";
import {
  authorizeGitDeliveryModelEgress,
  DESCRIPTION_AUTHORITY_RUN_ID,
  descriptionAuthorityEnvelopeDigest,
} from "./runBoundAuthority.js";
import type {
  ActiveGitDeliveryRunAuthority,
  GitDeliveryDescriptionAuthorityScope,
} from "./runBoundAuthority.js";
import { depsRoot } from "../request-deps-root.js";
import { createPrDescriptionApplicationService } from "./prDescriptionService.js";
import type {
  PrDescriptionApplicationService,
  PrDescriptionContext,
  PrDescriptionServiceOptions,
} from "./prDescriptionTypes.js";

// ─── Error envelope ───────────────────────────────────────────────────────────────────────────

export type GitDeliveryPrDescriptionErrorCode =
  | "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST"
  | "GIT_DELIVERY_PR_DESCRIPTION_PAYLOAD_TOO_LARGE"
  | "GIT_DELIVERY_PR_DESCRIPTION_FORBIDDEN_PAYLOAD"
  | "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROJECT"
  | "GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE"
  | "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL"
  | "GIT_DELIVERY_PR_DESCRIPTION_MODEL_EGRESS_DENIED"
  | "GIT_DELIVERY_PR_DESCRIPTION_REPOSITORY_MISMATCH"
  | "GIT_DELIVERY_PR_DESCRIPTION_READER_UNAUTHORIZED";

const SAFE_MESSAGES: Readonly<Record<GitDeliveryPrDescriptionErrorCode, string>> = {
  GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST:
    "The request body is not a valid PR-description request.",
  GIT_DELIVERY_PR_DESCRIPTION_PAYLOAD_TOO_LARGE:
    "The PR-description request exceeds the maximum size.",
  GIT_DELIVERY_PR_DESCRIPTION_FORBIDDEN_PAYLOAD:
    "The request contained a forbidden field. Requests may not carry credentials or auth headers.",
  GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROJECT: "The requested project is not a known workspace.",
  GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE:
    "The PR-description application service is not configured for this deployment.",
  GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL:
    "The referenced proposal is unknown, expired, or no longer current.",
  GIT_DELIVERY_PR_DESCRIPTION_MODEL_EGRESS_DENIED:
    "Model egress for PR-description generation is not currently authorized.",
  // #3384 B5-8: the workspace's own `origin` remote does not resolve to the requested repository.
  GIT_DELIVERY_PR_DESCRIPTION_REPOSITORY_MISMATCH:
    "The requested repository does not match this project's own Git remote.",
  GIT_DELIVERY_PR_DESCRIPTION_READER_UNAUTHORIZED:
    "Reading this repository's pull requests is not authorized for this checkout.",
};

const errResult = (status: number, code: GitDeliveryPrDescriptionErrorCode): RouteResult => ({
  status,
  body: { error: { code, message: SAFE_MESSAGES[code] } },
});

// ─── Request validation ─────────────────────────────────────────────────────────────────────────

function isPrNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= GITHUB_ISSUE_NUMBER_MAX
  );
}
function isSnapshotDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

// Exported (final-audit F5, #3400) so a caller outside this route group -- chat-handlers.ts's
// git-change apply path -- can request the SAME admitted, per-(project, repository, PR) service
// instance this file's own routes use, rather than composing a second one (AGENTS.md §5).
export interface BaseFields {
  readonly projectId: string;
  readonly ownerAndRepo: string;
  readonly prNumber: number;
  readonly snapshotDigest?: string;
}
type Validation<V> =
  | { readonly kind: "ok"; readonly value: V }
  | { readonly kind: "err"; readonly result: RouteResult };

function scanError(parsed: Record<string, unknown>): RouteResult | undefined {
  if (scanForbiddenStrings(parsed)) {
    return errResult(400, "GIT_DELIVERY_PR_DESCRIPTION_FORBIDDEN_PAYLOAD");
  }
  if (scanUnsafeFormatChars(parsed)) {
    return errResult(400, "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST");
  }
  return undefined;
}

// Every field beyond this closed set is rejected before any adapter call — the "binding smuggling"
// hazard: a request that adds `mergeMethod`, `closeIssue`, `title`, `base`, or any other
// operation-shaped field this route never accepts is refused at validation, never silently ignored.
function baseFields(
  parsed: Record<string, unknown>,
  allowedExtra: ReadonlySet<string>,
): Validation<BaseFields> {
  const bad: Validation<BaseFields> = {
    kind: "err",
    result: errResult(400, "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST"),
  };
  const allowed = new Set([
    "schemaVersion",
    "projectId",
    "ownerAndRepo",
    "prNumber",
    ...allowedExtra,
  ]);
  if (!hasOnlyAllowedKeys(parsed, allowed)) return bad;
  if (parsed.schemaVersion !== "1" || !isNonEmptyString(parsed.projectId)) return bad;
  if (!isOwnerAndRepo(parsed.ownerAndRepo) || !isPrNumber(parsed.prNumber)) return bad;
  if (parsed.snapshotDigest !== undefined && !isSnapshotDigest(parsed.snapshotDigest)) return bad;
  return {
    kind: "ok",
    value: {
      projectId: parsed.projectId,
      ownerAndRepo: parsed.ownerAndRepo,
      prNumber: parsed.prNumber,
      ...(parsed.snapshotDigest === undefined ? {} : { snapshotDigest: parsed.snapshotDigest }),
    },
  };
}

interface PreviewRequest extends BaseFields {
  readonly language: unknown;
  readonly refinement: unknown;
}
function validatePreview(parsed: unknown): Validation<PreviewRequest> {
  const bad: Validation<PreviewRequest> = {
    kind: "err",
    result: errResult(400, "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST"),
  };
  if (!isPlainObject(parsed)) return bad;
  const scanErr = scanError(parsed);
  if (scanErr !== undefined) return { kind: "err", result: scanErr };
  const base = baseFields(parsed, new Set(["language", "refinement", "snapshotDigest"]));
  if (base.kind === "err") return base;
  if (
    !PR_DESCRIPTION_LANGUAGES.includes(parsed.language as (typeof PR_DESCRIPTION_LANGUAGES)[number])
  )
    return bad;
  return {
    kind: "ok",
    value: { ...base.value, language: parsed.language, refinement: parsed.refinement },
  };
}

interface ProposalRequest extends BaseFields {
  readonly proposalId: string;
}
function validateProposal(parsed: unknown): Validation<ProposalRequest> {
  const bad: Validation<ProposalRequest> = {
    kind: "err",
    result: errResult(400, "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST"),
  };
  if (!isPlainObject(parsed)) return bad;
  const scanErr = scanError(parsed);
  if (scanErr !== undefined) return { kind: "err", result: scanErr };
  const base = baseFields(parsed, new Set(["proposalId", "snapshotDigest"]));
  if (base.kind === "err") return base;
  if (!isNonEmptyString(parsed.proposalId)) return bad;
  return { kind: "ok", value: { ...base.value, proposalId: parsed.proposalId } };
}

function validateStatus(parsed: unknown): Validation<BaseFields> {
  const bad: Validation<BaseFields> = {
    kind: "err",
    result: errResult(400, "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST"),
  };
  if (!isPlainObject(parsed)) return bad;
  const scanErr = scanError(parsed);
  if (scanErr !== undefined) return { kind: "err", result: scanErr };
  return baseFields(parsed, new Set(["snapshotDigest"]));
}

// ─── Options ────────────────────────────────────────────────────────────────────────────────

export interface PrDescriptionRouteExecutionSeams {
  readonly now?: (() => number) | undefined;
  readonly approvalStore?: GitDeliveryApprovalStore | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly adapterFactory?: ((workspace: WorkspaceInfo) => GitPullRequestBodyAdapter) | undefined;
  readonly generation?:
    Omit<PrDescription.PrDescriptionDeps, "resolveSnapshot" | "revalidateAuthority"> | undefined;
  readonly snapshots?: GitChangeSnapshotService | undefined;
  readonly recordStatus?: PrDescriptionServiceOptions["recordStatus"] | undefined;
  readonly readStatus?: PrDescriptionServiceOptions["readStatus"] | undefined;
}

export interface PrDescriptionRouteOptions {
  readonly execution?: PrDescriptionRouteExecutionSeams | undefined;
  // Test-only escape hatch: inject a fully fake `PrDescriptionApplicationService` directly, bypassing
  // every production composition piece above. Production callers never set this.
  readonly serviceFactory?:
    | ((context: () => PrDescriptionContext | undefined) => PrDescriptionApplicationService)
    | undefined;
}

// ─── Admission ──────────────────────────────────────────────────────────────────────────────────

interface AdmittedScope {
  readonly runId: string | undefined;
  readonly authorityDigest: string;
}

function descriptionScopeFor(
  ownerAndRepo: string,
  prNumber: number,
  snapshotDigest: string,
): GitDeliveryDescriptionAuthorityScope {
  return {
    remoteDigest: codingWorkbenchRemoteDigest(ownerAndRepo),
    pr: { ownerAndRepo, prNumber },
    snapshotDigest,
  };
}

// Admits through the SAME `gitDeliveryAuthorityGate` every other Git delivery mutation uses, for the
// "pull-request" operation — extended (#3399) to also accept the description authority when no run
// is active AND the caller supplied a `snapshotDigest` matching a live grant for this exact PR.
function admitDescription(
  ctx: RouteContext,
  deps: Pick<UiHandlerDeps, "gitDeliveryAuthority" | "gitDeliveryDescriptionAuthority">,
  request: BaseFields,
  workspace: WorkspaceInfo,
  logSink: ServerLogSink,
  authorityScope?: GitDeliveryDescriptionAuthorityScope,
):
  | { readonly allowed: true; readonly scope: AdmittedScope }
  | { readonly allowed: false; readonly result: RouteResult } {
  const descriptionAuthority =
    deps.gitDeliveryDescriptionAuthority === undefined || request.snapshotDigest === undefined
      ? undefined
      : {
          port: deps.gitDeliveryDescriptionAuthority,
          scope:
            authorityScope ??
            descriptionScopeFor(request.ownerAndRepo, request.prNumber, request.snapshotDigest),
        };
  const gate = gitDeliveryAuthorityGate(
    ctx,
    deps,
    request.projectId,
    workspace,
    "pull-request",
    { descriptionApply: true },
    {
      logSink,
      descriptionAuthority,
      // Final-audit F2/#3390 (ADR-0138 D2, #3399): the apply route's own execute path already
      // enforces a mandatory, mode-independent consumed approval (`service.consumeApproval`), so
      // this coarse admission layer defers to it instead of demanding a second claim.
      deliveryApprovalDeferred: true,
    },
  );
  if (!gate.allowed) return { allowed: false, result: gate.result };
  // The description authority's fixed identity never matches a real run's `runId`, so `runId` is
  // omitted from the context exactly when this was admitted outside a running Code task.
  const runId = gate.runId === DESCRIPTION_AUTHORITY_RUN_ID ? undefined : gate.runId;
  return { allowed: true, scope: { runId, authorityDigest: gate.envelopeDigest } };
}

/**
 * The description authority's second admitted effect: model egress of snapshot content for
 * description generation. Consulted only when no run is active; a running run's own authority
 * already covers generation (it is not a Git operation, so `authorizeGitDelivery` never gates it).
 */
// #3384 B1-3/B1-13: a run's own authority admits model egress only for the PR it is actually bound
// to — an active run carries no blanket "any PR" grant. `active.pullRequest` is absent for a run
// that has not yet bound to a specific PR (the producer has not made that binding yet), in which
// case there is no narrower scope to compare against and the request is admitted unchanged; once
// populated, a request naming a different repository or PR number is refused, never silently
// widened to cover it.
function admittedForRunBoundPullRequest(
  active: Pick<ActiveGitDeliveryRunAuthority, "pullRequest">,
  request: BaseFields,
): boolean {
  if (active.pullRequest === undefined) return true;
  return (
    active.pullRequest.ownerAndRepo.toLowerCase() === request.ownerAndRepo.toLowerCase() &&
    active.pullRequest.prNumber === request.prNumber
  );
}

export function admitDescriptionModelEgress(
  deps: DescriptionAuthorityDependencies,
  request: BaseFields,
  nowIso: string,
  scope: AdmittedScope,
): boolean {
  const authority = bindDescriptionAuthority(deps, scope);
  if (scope.runId !== undefined) {
    const active = authority.gitDeliveryAuthority?.current(nowIso);
    return active !== undefined && admittedForRunBoundPullRequest(active, request);
  }
  if (
    authority.gitDeliveryDescriptionAuthority === undefined ||
    request.snapshotDigest === undefined
  ) {
    return false;
  }
  return authorizeGitDeliveryModelEgress(
    authority.gitDeliveryDescriptionAuthority,
    descriptionScopeFor(request.ownerAndRepo, request.prNumber, request.snapshotDigest),
    nowIso,
  ).allowed;
}

type DescriptionAuthorityDependencies = Pick<
  UiHandlerDeps,
  "gitDeliveryAuthority" | "gitDeliveryDescriptionAuthority" | "resolveCodingRun"
>;

function bindDescriptionAuthority(
  deps: DescriptionAuthorityDependencies,
  scope: AdmittedScope,
): DescriptionAuthorityDependencies {
  const runId = scope.runId;
  if (runId === undefined)
    return { gitDeliveryDescriptionAuthority: deps.gitDeliveryDescriptionAuthority };
  return {
    gitDeliveryAuthority: {
      current: (nowIso): ActiveGitDeliveryRunAuthority | undefined => {
        if (deps.resolveCodingRun !== undefined && deps.resolveCodingRun(runId) === undefined)
          return undefined;
        const active = deps.gitDeliveryAuthority?.current(nowIso, runId);
        return active?.runId === runId && active.envelopeDigest === scope.authorityDigest
          ? active
          : undefined;
      },
    },
  };
}

// ─── Service cache ──────────────────────────────────────────────────────────────────────────────
//
// One stateful `PrDescriptionApplicationService` per (project, repository, PR) key, created lazily
// and reused across the preview -> approve -> apply lifecycle: the service holds the in-flight
// proposal and its approval continuation server-side (prDescriptionService.ts), which a fresh
// instance per HTTP request would lose between steps. `context()` is re-derived fresh on every
// internal call (never cached), so a revoked or changed authority is observed on the very next call
// without needing to evict the cache entry itself.
interface CachedDescriptionService {
  readonly service: PrDescriptionApplicationService;
  readonly authorityScope: GitDeliveryDescriptionAuthorityScope | undefined;
}

let serviceCaches = new WeakMap<UiHandlerDeps, Map<string, CachedDescriptionService>>();
const MAX_CACHED_SERVICES = 512;

// Owner audit finding b3-13 (PR #3394): a NUL-separated template literal made this file
// binary-detected by `grep`/`rg` without `-a`, hiding its own symbols from searches. A digest of
// the canonicalised binding is printable and unambiguous. Snapshot and authority identity are
// part of that binding so a refreshed Chat scope cannot inherit the first request's context
// provider or held proposal.
function cacheKey(request: BaseFields, authorityIdentity: string): string {
  return sha256Hex(
    canonicalise([
      request.projectId,
      request.ownerAndRepo.toLowerCase(),
      request.prNumber,
      request.snapshotDigest ?? "run-bound",
      authorityIdentity,
    ]),
  );
}

function backgroundProposalPrefix(request: BaseFields): string {
  return `${cacheKey(request, DESCRIPTION_AUTHORITY_RUN_ID)}:`;
}

// Keyed on the composed graph (`depsRoot`), not on whichever request-scoped copy of it reached this
// call: a Chat turn holds its proposal on a per-request copy, and the review, approval and apply
// routes that follow resolve against the composed graph itself (or a copy of their own).
function serviceCacheFor(deps: UiHandlerDeps): Map<string, CachedDescriptionService> {
  const graph = depsRoot(deps);
  const cached = serviceCaches.get(graph);
  if (cached !== undefined) return cached;
  const created = new Map<string, CachedDescriptionService>();
  serviceCaches.set(graph, created);
  return created;
}

// Select the holder for this exact grant. The handlers still revalidate the proposal against its
// original context, including the originating Workbench run's workspace proof and live grant.
function heldDescriptionService(
  deps: UiHandlerDeps,
  request: BaseFields,
): CachedDescriptionService | undefined {
  const { snapshotDigest } = request;
  if (
    snapshotDigest === undefined ||
    !("proposalId" in request) ||
    typeof request.proposalId !== "string"
  ) {
    return undefined;
  }
  const scope = descriptionScopeFor(request.ownerAndRepo, request.prNumber, snapshotDigest);
  const key = cacheKey(
    request,
    `${DESCRIPTION_AUTHORITY_RUN_ID}:${descriptionAuthorityEnvelopeDigest(scope)}`,
  );
  return findHeldApplication(serviceCacheFor(deps), key, backgroundProposalPrefix(request), {
    proposalId: request.proposalId,
    snapshotDigest,
  });
}

function findHeldApplication(
  cache: ReadonlyMap<string, CachedDescriptionService>,
  scopeKey: string,
  backgroundPrefix: string,
  proposal: { readonly proposalId: string; readonly snapshotDigest: string },
): CachedDescriptionService | undefined {
  for (const [key, cached] of cache) {
    if (
      (key === scopeKey || key.startsWith(backgroundPrefix)) &&
      cached.service.hasHeldApplication(proposal.proposalId, proposal.snapshotDigest)
    ) {
      return cached;
    }
  }
  return undefined;
}

function pruneServiceCache(cache: Map<string, CachedDescriptionService>): void {
  while (cache.size > MAX_CACHED_SERVICES) {
    const first = cache.keys().next().value;
    if (first === undefined) break;
    cache.delete(first);
  }
}

function unavailableService(): RouteResult {
  return errResult(503, "GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE");
}

// Production defaults come from `deps`, never from a hard-coded value here — mirrors every other
// Git delivery route (pushExecution.ts/prExecution.ts's own `*AdapterFor`), which reads its real
// adapter/evidence/approval wiring from the request's `deps: UiHandlerDeps` rather than importing a
// composed value from deps.ts directly (route modules are never composition roots — ADR-0019).
function defaultAdapterFactory(
  deps: UiHandlerDeps,
  contextProvider: () => PrDescriptionContext | undefined,
): (workspace: WorkspaceInfo) => GitPullRequestBodyAdapter {
  return (workspace) => {
    const context = contextProvider();
    return createGitPullRequestAdapter({
      processEnv: deps.env,
      signal: context?.signal,
      reportFailure: gitHubPullFailureReporter(deps, context?.correlationId),
      provider: createGitHubPullProvider(deps, {
        workspace,
        correlationId: context?.correlationId,
        current: () => context?.stillAuthorized() === true,
      }),
    });
  };
}

function buildServiceOptions(
  deps: UiHandlerDeps,
  seams: PrDescriptionRouteExecutionSeams,
  workspace: WorkspaceInfo,
  contextProvider: () => PrDescriptionContext | undefined,
): PrDescriptionServiceOptions | undefined {
  const snapshots = seams.snapshots ?? deps.gitChangeSnapshotService;
  // #3398 owns real production Model Gateway composition (generatePrDescription config/gateway); no
  // seam and no `deps.prDescriptionGeneration` yet composed means this route fails closed as
  // unavailable rather than silently degrading to a fabricated or unvalidated description.
  const generation = seams.generation ?? deps.prDescriptionGeneration;
  if (snapshots === undefined || generation === undefined) return undefined;
  const adapterFactory = seams.adapterFactory ?? defaultAdapterFactory(deps, contextProvider);
  return {
    context: contextProvider,
    snapshots,
    generation,
    adapter: (): GitPullRequestBodyAdapter => adapterFactory(workspace),
    mutationDeps: deps,
    execution: {
      now: seams.now,
      approvalStore: seams.approvalStore,
      activityLog: seams.activityLog,
    },
    recordStatus: seams.recordStatus ?? deps.prDescriptionRecordStatus ?? ((): boolean => false),
    readStatus: seams.readStatus ?? deps.prDescriptionReadStatus ?? ((): undefined => undefined),
  };
}

interface PreparedPrDescriptionRequest<V extends BaseFields> {
  readonly value: V;
  readonly service: PrDescriptionApplicationService;
  readonly scope: AdmittedScope;
}

// Builds the `context()` closure passed into the (possibly newly created) service: re-derives
// admission fresh on every call, so a revoked or changed authority is observed by the SERVICE's own
// `current()`/`stillAuthorized()` checks on the very next call — never a value cached from the
// moment the route first admitted the request. Extracted purely to keep `prepare` under the
// repo's max-lines-per-function bar (AGENTS.md §6) — no behavioral seam of its own.
interface DescriptionContextProviderOptions {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly request: BaseFields;
  readonly workspace: WorkspaceInfo;
  readonly correlationId: string;
  readonly logSink: ServerLogSink;
  readonly key: string;
  readonly authorityScope?: GitDeliveryDescriptionAuthorityScope;
}

// The reader grant is the one admission a read-only observation needs (ADR-0086 D10, #3390): the
// same per-checkout grant `isGitHubIssueReaderAuthorized` applies for every other provider read.
// Its identity digest scopes the service instance to the checkout, never to a run or an authority.
function admitDescriptionReader(
  deps: UiHandlerDeps,
  workspace: WorkspaceInfo,
  correlationId: string,
  logSink: ServerLogSink,
):
  | { readonly allowed: true; readonly scope: AdmittedScope }
  | { readonly allowed: false; readonly result: RouteResult } {
  if (
    !isGitHubIssueReaderAuthorized(deps, workspace.root, { correlationId, activityLog: logSink })
  ) {
    return {
      allowed: false,
      result: errResult(403, "GIT_DELIVERY_PR_DESCRIPTION_READER_UNAUTHORIZED"),
    };
  }
  return {
    allowed: true,
    scope: { runId: undefined, authorityDigest: readerAuthorityDigest(workspace) },
  };
}

function readerAuthorityDigest(workspace: WorkspaceInfo): string {
  return sha256Hex(
    canonicalise({ domain: "keiko-pr-description-reader-v1", repositoryRoot: workspace.root }),
  );
}

function readerContextProvider({
  deps,
  request,
  workspace,
  correlationId,
  logSink,
  key,
}: Omit<DescriptionContextProviderOptions, "ctx" | "authorityScope">): () =>
  PrDescriptionContext | undefined {
  const accessScope = { key };
  const authorized = (): boolean =>
    isGitHubIssueReaderAuthorized(deps, workspace.root, { correlationId, activityLog: logSink });
  return (): PrDescriptionContext | undefined => {
    if (!authorized()) return undefined;
    return {
      workspace,
      repository: request.ownerAndRepo,
      prNumber: request.prNumber,
      accessScope,
      authorityDigest: readerAuthorityDigest(workspace),
      correlationId,
      stillAuthorized: authorized,
    };
  };
}

// One place chooses the admission source and the context that re-derives it per call, so the two
// can never disagree: a route admitted as a reader is re-checked as a reader, and a route admitted
// by the delivery authority is re-checked against that authority.
function resolveServiceForRoute(
  admission: DescriptionAdmission,
  input: Omit<DescriptionContextProviderOptions, "key" | "authorityScope">,
  options: PrDescriptionRouteOptions,
  seams: PrDescriptionRouteExecutionSeams,
):
  | {
      readonly ok: true;
      readonly service: PrDescriptionApplicationService;
      readonly scope: AdmittedScope;
    }
  | { readonly ok: false; readonly result: RouteResult } {
  const { ctx, deps, request, workspace, correlationId, logSink } = input;
  const held = heldDescriptionService(deps, request);
  if (held !== undefined) {
    const grant = admitDescription(
      ctx,
      { gitDeliveryDescriptionAuthority: deps.gitDeliveryDescriptionAuthority },
      request,
      workspace,
      logSink,
      held.authorityScope,
    );
    return grant.allowed
      ? { ok: true, service: held.service, scope: grant.scope }
      : { ok: false, result: grant.result };
  }
  const admitted =
    admission === "reader"
      ? admitDescriptionReader(deps, workspace, correlationId, logSink)
      : admitDescription(ctx, deps, request, workspace, logSink);
  if (!admitted.allowed) return { ok: false, result: admitted.result };
  const identity =
    admitted.scope.runId ?? (admission === "reader" ? "reader" : DESCRIPTION_AUTHORITY_RUN_ID);
  const key = cacheKey(request, `${identity}:${admitted.scope.authorityDigest}`);
  const contextProvider =
    admission === "reader"
      ? readerContextProvider({ deps, request, workspace, correlationId, logSink, key })
      : descriptionContextProvider({ ...input, key }, admitted.scope);
  const service = serviceFor(options, deps, seams, workspace, key, contextProvider);
  return service === undefined
    ? { ok: false, result: unavailableService() }
    : { ok: true, service, scope: admitted.scope };
}

function descriptionContextProvider(
  {
    ctx,
    deps,
    request,
    workspace,
    correlationId,
    logSink,
    key,
    authorityScope,
  }: DescriptionContextProviderOptions,
  admitted: AdmittedScope,
): () => PrDescriptionContext | undefined {
  // ONE object for this provider's whole lifetime (one prepared request), never rebuilt per call.
  // `PrDescriptionApplicationService.preview()`/`apply()` call `context()` more than once per
  // operation (`admittedContext()` then `current(context)`'s own re-fetch) and `sameDescriptionContext`
  // (prDescriptionPreparation.ts) compares `accessScope` by reference — a fresh `{ key }` literal on
  // every call would make that comparison fail on the very first `preview()`/`apply()` invocation,
  // never only on a genuinely revoked authority.
  const accessScope = { key };
  const authority = bindDescriptionAuthority(deps, admitted);
  const reAdmit = (): AdmittedScope | undefined => {
    const current = admitDescription(ctx, authority, request, workspace, logSink, authorityScope);
    return current.allowed && current.scope.authorityDigest === admitted.authorityDigest
      ? current.scope
      : undefined;
  };
  return (): PrDescriptionContext | undefined => {
    const reAdmitted = reAdmit();
    if (reAdmitted === undefined) return undefined;
    return {
      workspace,
      repository: request.ownerAndRepo,
      prNumber: request.prNumber,
      accessScope,
      authorityDigest: reAdmitted.authorityDigest,
      correlationId,
      ...(reAdmitted.runId === undefined ? {} : { runId: reAdmitted.runId }),
      stillAuthorized: () => reAdmit() !== undefined,
    };
  };
}

function serviceFor(
  options: PrDescriptionRouteOptions,
  deps: UiHandlerDeps,
  seams: PrDescriptionRouteExecutionSeams,
  workspace: WorkspaceInfo,
  key: string,
  contextProvider: () => PrDescriptionContext | undefined,
  authorityScope?: GitDeliveryDescriptionAuthorityScope,
): PrDescriptionApplicationService | undefined {
  const cache = serviceCacheFor(deps);
  const cached = cache.get(key);
  if (cached !== undefined) return cached.service;
  const built =
    options.serviceFactory !== undefined
      ? options.serviceFactory(contextProvider)
      : createServiceFromDeps(deps, seams, workspace, contextProvider);
  if (built === undefined) return undefined;
  cache.set(key, { service: built, authorityScope });
  pruneServiceCache(cache);
  return built;
}

function createServiceFromDeps(
  deps: UiHandlerDeps,
  seams: PrDescriptionRouteExecutionSeams,
  workspace: WorkspaceInfo,
  contextProvider: () => PrDescriptionContext | undefined,
): PrDescriptionApplicationService | undefined {
  const serviceOptions = buildServiceOptions(deps, seams, workspace, contextProvider);
  return serviceOptions === undefined
    ? undefined
    : createPrDescriptionApplicationService(serviceOptions);
}

export type PrDescriptionServiceResolution =
  | { readonly ok: true; readonly service: PrDescriptionApplicationService }
  | { readonly ok: false; readonly result: RouteResult };

export interface WorkbenchDraftDescriptionServiceRequest {
  readonly projectId: string;
  readonly runId: string;
  readonly snapshotDigest: string;
  readonly authorityDigest: string;
}

/** Resolves a generic Workbench draft holder through the same bounded service cache. */
export function resolveWorkbenchDraftDescriptionService(
  deps: UiHandlerDeps,
  request: WorkbenchDraftDescriptionServiceRequest,
): PrDescriptionServiceResolution {
  const workspace = resolveProjectWorkspace(deps, request.projectId);
  if (workspace === undefined) {
    return { ok: false, result: errResult(404, "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROJECT") };
  }
  const key = [
    "workbench-draft",
    request.projectId,
    request.runId,
    request.snapshotDigest,
    request.authorityDigest,
  ].join("\u0000");
  const service = serviceFor({}, deps, {}, workspace, key, () => undefined);
  return service === undefined
    ? { ok: false, result: unavailableService() }
    : { ok: true, service };
}

function matchingDescriptionContext(
  request: BaseFields,
  workspace: WorkspaceInfo,
  provider: () => PrDescriptionContext | undefined,
  authorityScope: GitDeliveryDescriptionAuthorityScope | undefined,
): () => PrDescriptionContext | undefined {
  return (): PrDescriptionContext | undefined => {
    const context = provider();
    if (
      context?.workspace.root !== workspace.root ||
      context.repository.toLowerCase() !== request.ownerAndRepo.toLowerCase() ||
      context.prNumber !== request.prNumber ||
      context.originatingRunId !== authorityScope?.originatingRunId
    ) {
      return undefined;
    }
    return authorityScope === undefined ||
      (authorityScope.snapshotDigest === request.snapshotDigest &&
        context.authorityDigest === descriptionAuthorityEnvelopeDigest(authorityScope))
      ? context
      : undefined;
  };
}

/**
 * Resolves the shared proposal holder for a server-owned background producer that already owns a
 * live description context. The same deps/key cache is used by HTTP preview/approve/apply.
 */
export function resolvePrDescriptionApplicationServiceForContext(
  deps: UiHandlerDeps,
  request: BaseFields,
  contextProvider: () => PrDescriptionContext | undefined,
  options: PrDescriptionRouteOptions = {},
  authorityScope?: GitDeliveryDescriptionAuthorityScope,
): PrDescriptionServiceResolution {
  const workspace = resolveProjectWorkspace(deps, request.projectId);
  if (workspace === undefined) {
    return { ok: false, result: errResult(404, "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROJECT") };
  }
  const current = matchingDescriptionContext(request, workspace, contextProvider, authorityScope);
  const initial = current();
  if (initial === undefined) {
    return { ok: false, result: errResult(403, "GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE") };
  }
  const authorityIdentity = `${initial.runId ?? DESCRIPTION_AUTHORITY_RUN_ID}:${initial.authorityDigest}`;
  const key =
    initial.originatingRunId === undefined
      ? cacheKey(request, authorityIdentity)
      : `${backgroundProposalPrefix(request)}${sha256Hex(
          canonicalise([initial.originatingRunId, initial.authorityDigest]),
        )}`;
  const seams = options.execution ?? {};
  const service = serviceFor(options, deps, seams, workspace, key, current, authorityScope);
  return service === undefined
    ? { ok: false, result: unavailableService() }
    : { ok: true, service };
}

// Final-audit F5 (#3400): the ONE reusable admission + service-cache path this route group's own
// handlers run through `prepare()` below, exposed for chat-handlers.ts's git-change apply path so
// a Chat-originated apply reaches the SAME cached, per-(project, repository, PR) service instance
// -- never a second, independently-composed surface (AGENTS.md §5's reuse-first rule). Reuses
// `resolveProjectWorkspace`, `admitDescription` and `serviceFor` unchanged: a Chat caller is
// admitted through the identical `gitDeliveryAuthorityGate` / description-authority fallback every
// other Git delivery mutation and this route group's own preview/approve/apply already are.
export function resolvePrDescriptionApplicationServiceForRequest(
  deps: UiHandlerDeps,
  ctx: RouteContext,
  request: BaseFields,
  correlationId: string,
  options: PrDescriptionRouteOptions = {},
  authorityScope?: GitDeliveryDescriptionAuthorityScope,
): PrDescriptionServiceResolution {
  const workspace = resolveProjectWorkspace(deps, request.projectId);
  if (workspace === undefined) {
    return { ok: false, result: errResult(404, "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROJECT") };
  }
  const seams = options.execution ?? {};
  const logSink = seams.activityLog ?? processServerLogSink();
  const admitted = admitDescription(ctx, deps, request, workspace, logSink, authorityScope);
  if (!admitted.allowed) return { ok: false, result: admitted.result };
  const authorityIdentity = `${admitted.scope.runId ?? DESCRIPTION_AUTHORITY_RUN_ID}:${admitted.scope.authorityDigest}`;
  const key = cacheKey(request, authorityIdentity);
  const contextProvider = descriptionContextProvider(
    {
      ctx,
      deps,
      request,
      workspace,
      correlationId,
      logSink,
      key,
      ...(authorityScope === undefined ? {} : { authorityScope }),
    },
    admitted.scope,
  );
  const service = serviceFor(options, deps, seams, workspace, key, contextProvider);
  return service === undefined
    ? { ok: false, result: unavailableService() }
    : { ok: true, service };
}

/**
 * #3390: the Issue handoff's journey refresh re-observes an APPLIED description whose last
 * observation has aged out, through the SAME reader admission and the SAME cached service instance
 * the governed PR card's "Refresh status" control uses -- one reconciliation path, never a second
 * reader. Returns the freshly observed status, or `null` when the reader grant is absent, no
 * service can be composed, or the reconciliation was refused; the caller keeps the persisted
 * status it already holds and reports it as it is.
 */
export async function reconcileDescriptionStatusAsReader(
  deps: UiHandlerDeps,
  workspace: WorkspaceInfo,
  target: Pick<BaseFields, "ownerAndRepo" | "prNumber">,
  correlationId: string,
  options: PrDescriptionRouteOptions = {},
): Promise<PrDescriptionApplicationStatus | null> {
  const seams = options.execution ?? {};
  const logSink = seams.activityLog ?? processServerLogSink();
  const request: BaseFields = { projectId: workspace.root, ...target };
  const admitted = admitDescriptionReader(deps, workspace, correlationId, logSink);
  if (!admitted.allowed) return null;
  const key = cacheKey(request, `reader:${admitted.scope.authorityDigest}`);
  const contextProvider = readerContextProvider({
    deps,
    request,
    workspace,
    correlationId,
    logSink,
    key,
  });
  const service = serviceFor(options, deps, seams, workspace, key, contextProvider);
  if (service === undefined) return null;
  const result = await service.reconcile();
  return result.outcome === "observed" ? result.status : null;
}

/**
 * #3390: which admission a route needs. Preview, review, approve and apply CHANGE the pull request
 * and are admitted by the delivery authority (a running run, or the bounded description authority).
 * The status refresh only READS the remote body and persists what it observed -- the same class of
 * effect as the Issue handoff's refresh -- so it is admitted by the per-checkout GitHub-reader grant
 * alone. Routing it through the mutation gate refused every refresh once the run had settled, which
 * is exactly when an operator reconciles a description against the now-ready pull request.
 */
type DescriptionAdmission = "mutation" | "reader";

async function prepare<V extends BaseFields>(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  options: PrDescriptionRouteOptions,
  correlationId: string,
  validate: (parsed: unknown) => Validation<V>,
  admission: DescriptionAdmission = "mutation",
): Promise<
  | { readonly ok: true; readonly value: PreparedPrDescriptionRequest<V> }
  | { readonly ok: false; readonly result: RouteResult }
> {
  const read = await readParsedGitDeliveryBody(
    ctx.req,
    () => errResult(413, "GIT_DELIVERY_PR_DESCRIPTION_PAYLOAD_TOO_LARGE"),
    () => errResult(400, "GIT_DELIVERY_PR_DESCRIPTION_BAD_REQUEST"),
  );
  if (!read.ok) return { ok: false, result: read.result };
  const validation = validate(read.value);
  if (validation.kind === "err") return { ok: false, result: validation.result };
  const request = validation.value;
  const workspace = resolveProjectWorkspace(deps, request.projectId);
  if (workspace === undefined) {
    return { ok: false, result: errResult(404, "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROJECT") };
  }
  const seams = options.execution ?? {};
  const logSink = seams.activityLog ?? processServerLogSink();
  if (await gitDeliveryRepositoryBindingMismatch(workspace, request.ownerAndRepo)) {
    logRepositoryMismatch(logSink, correlationId);
    return { ok: false, result: errResult(403, "GIT_DELIVERY_PR_DESCRIPTION_REPOSITORY_MISMATCH") };
  }
  const resolved = resolveServiceForRoute(
    admission,
    { ctx, deps, request, workspace, correlationId, logSink },
    options,
    seams,
  );
  return resolved.ok
    ? { ok: true, value: { value: request, service: resolved.service, scope: resolved.scope } }
    : resolved;
}

// ─── Body-free apply-lifecycle logging ─────────────────────────────────────────────────────────

type ApplyLifecyclePhase = "started" | "succeeded" | "blocked" | "failed";

const APPLY_FIELDS = {
  hasProposalId: { type: "boolean", dataClass: "closed-enum", required: false },
  reason: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: [
      "applied",
      "reconciled",
      "partial-applied",
      "fallback-applied",
      "approval-required",
      "approval-invalid",
      "authority-denied",
      "receipt-refused",
      "policy-blocked",
      "invalid-request",
      "malformed-region",
      "unsafe-content",
      "stale-pr",
      "stale-snapshot",
      "body-changed",
      "expired",
      "provider-failed",
      "recovery-required",
      "unchanged-after-write",
    ],
  },
  state: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: ["current", "partial", "fallback", "blocked", "stale", "failed"],
  },
} as const;

const APPLY_STARTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.apply.started",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/prDescriptionRoutes.logApplyLifecycle",
  fields: APPLY_FIELDS,
  causal: "correlation",
  lifecycle: "start",
  analyzerProjection: "timeline",
  failureClasses: ["pr-description-apply"],
  proofIds: ["pr-description.apply.started.emitted-line"],
  releaseImpact: "patch",
});
const APPLY_SUCCEEDED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.apply.succeeded",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/prDescriptionRoutes.logApplyLifecycle",
  fields: APPLY_FIELDS,
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["pr-description-apply"],
  proofIds: ["pr-description.apply.succeeded.emitted-line"],
  releaseImpact: "patch",
});
const APPLY_BLOCKED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.apply.blocked",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/prDescriptionRoutes.logApplyLifecycle",
  fields: APPLY_FIELDS,
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["pr-description-apply-blocked"],
  proofIds: ["pr-description.apply.blocked.emitted-line"],
  releaseImpact: "patch",
});
const APPLY_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.apply.failed",
  category: "process",
  owner: "keiko-server",
  emitter: "gitDelivery/prDescriptionRoutes.logApplyLifecycle",
  fields: APPLY_FIELDS,
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["pr-description-apply-failed"],
  proofIds: ["pr-description.apply.failed.emitted-line"],
  releaseImpact: "patch",
});

const MODEL_EGRESS_DENIED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.model-egress.denied",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/prDescriptionRoutes.logModelEgressDenied",
  fields: {},
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["pr-description-model-egress"],
  proofIds: ["pr-description.model-egress.denied.emitted-line"],
  releaseImpact: "patch",
});

const PR_DESCRIPTION_REPOSITORY_MISMATCH_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "pr-description.repository.mismatch",
  category: "security",
  owner: "keiko-server",
  emitter: "gitDelivery/prDescriptionRoutes.logRepositoryMismatch",
  fields: {},
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["pr-description-repository-binding"],
  proofIds: ["pr-description.repository.mismatch.emitted-line"],
  releaseImpact: "patch",
});

// Owner audit finding b2-12 (PR #3394): a template-literal `op` is invisible to
// `generate-op-catalog.mjs` (recorded as `<dynamic>`), so none of the four concrete ops below could
// be looked up by `keiko support analyze` (AGENTS.md §8). One literal `activityLog.write` call per
// phase instead, matching the catalog generator's Tier-1 object-literal-property shape.
function logApplyLifecycle(
  activityLog: ServerLogSink,
  correlationId: string,
  phase: ApplyLifecyclePhase,
  extra: {
    readonly hasProposalId?: boolean;
    readonly reason?: PrDescriptionApplicationReason;
    readonly state?: PrDescriptionApplicationStatus["state"];
  } = {},
): void {
  const envelope = { correlationId } as const;
  switch (phase) {
    case "started":
      activityLog.write(activityLogEvent(APPLY_STARTED_OPERATION, envelope, extra));
      return;
    case "succeeded":
      activityLog.write(activityLogEvent(APPLY_SUCCEEDED_OPERATION, envelope, extra));
      return;
    case "blocked": {
      const reason = extra.reason ?? "conflict";
      activityLog.write(
        activityLogEvent(
          APPLY_BLOCKED_OPERATION,
          { ...envelope, level: "warn", errorKind: gitDeliveryActivityErrorKind(reason) },
          extra,
        ),
      );
      return;
    }
    case "failed":
      activityLog.write(
        activityLogEvent(
          APPLY_FAILED_OPERATION,
          { ...envelope, level: "warn", errorKind: "internal" },
          extra,
        ),
      );
      return;
  }
}

// #3399 (epic #3384 correction 4): the description authority's model-egress denial is a security
// decision, not a request-shape one, so it logs on the SAME activity log every other Git delivery
// authority decision uses — body-free (no PR content, no snapshot text), correlated. `op` is new;
// the integrator regenerates docs/observability/op-catalog.generated.json (AGENTS.md §8).
function logModelEgressDenied(activityLog: ServerLogSink, correlationId: string): void {
  activityLog.write(
    activityLogEvent(
      MODEL_EGRESS_DENIED_OPERATION,
      { correlationId, level: "warn", status: 403, errorKind: "permission-denied" },
      {},
    ),
  );
}

// #3384 B5-8: the client-supplied `ownerAndRepo` is not the mutation target on its own say-so —
// it must bind to the resolved project workspace's own `origin` remote, the SAME check every other
// PR-lifecycle route (`prepareGitDeliveryRequest`'s `ownerAndRepoOf` seam) applies. Body-free,
// security-categorized, correlated — matches every other Git delivery authority denial in this file.
function logRepositoryMismatch(activityLog: ServerLogSink, correlationId: string): void {
  activityLog.write(
    activityLogEvent(
      PR_DESCRIPTION_REPOSITORY_MISMATCH_OPERATION,
      { correlationId, level: "warn", status: 403, errorKind: "permission-denied" },
      {},
    ),
  );
}

// ─── Handlers ───────────────────────────────────────────────────────────────────────────────────

export const createHandlePrDescriptionPreview = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepare(ctx, deps, options, correlationId, validatePreview);
    if (!prepared.ok) return prepared.result;
    const { value, service, scope } = prepared.value;
    // #3399 (epic #3384 correction 4): the description authority's SECOND admitted effect. The
    // "pull-request" admission `prepare()` already ran covers only the eventual body-only apply;
    // snapshot content is about to reach the Model Gateway (service.preview -> generatePrDescription),
    // so model egress is admitted separately and BEFORE that call — never after.
    const seams = options.execution ?? {};
    const nowIso = new Date((seams.now ?? Date.now)()).toISOString();
    if (!admitDescriptionModelEgress(deps, value, nowIso, scope)) {
      logModelEgressDenied(seams.activityLog ?? processServerLogSink(), correlationId);
      return errResult(403, "GIT_DELIVERY_PR_DESCRIPTION_MODEL_EGRESS_DENIED");
    }
    const result = await service.preview({
      language: value.language,
      refinement: value.refinement,
    });
    return { status: 200, body: deps.redactor(result) };
  };
};

export const createHandlePrDescriptionApprove = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepare(ctx, deps, options, correlationId, validateProposal);
    if (!prepared.ok) return prepared.result;
    const { value, service } = prepared.value;
    const issued = service.issueApproval(value.proposalId);
    if (issued === undefined) {
      return errResult(409, "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL");
    }
    return {
      status: 200,
      body: deps.redactor({
        schemaVersion: "1",
        proposalId: value.proposalId,
        expiresAt: new Date(issued.expiresAtMs).toISOString(),
      }),
    };
  };
};

export const createHandlePrDescriptionReview = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepare(ctx, deps, options, correlationId, validateProposal);
    if (!prepared.ok) return prepared.result;
    const { value, service } = prepared.value;
    const review = service.review(value.proposalId);
    return review === undefined
      ? errResult(409, "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL")
      : { status: 200, body: deps.redactor({ outcome: "preview", preview: review }) };
  };
};

export const createHandlePrDescriptionApply = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepare(ctx, deps, options, correlationId, validateProposal);
    if (!prepared.ok) return prepared.result;
    const { value, service } = prepared.value;
    const seams = options.execution ?? {};
    const activityLog = seams.activityLog ?? processServerLogSink();
    logApplyLifecycle(activityLog, correlationId, "started", { hasProposalId: true });
    const lease = service.consumeApproval(value.proposalId);
    if (lease === undefined) {
      logApplyLifecycle(activityLog, correlationId, "blocked", { reason: "approval-invalid" });
      return errResult(409, "GIT_DELIVERY_PR_DESCRIPTION_UNKNOWN_PROPOSAL");
    }
    const result = await service
      .executeApproved(value.proposalId, lease)
      .catch((error: unknown) => {
        // An apply that rejects instead of settling still closes its lifecycle before the top-level
        // catch answers with the opaque 500, so its timeline never ends at `started`.
        logApplyLifecycle(activityLog, correlationId, "failed");
        throw error;
      });
    if (result.outcome === "blocked") {
      logApplyLifecycle(activityLog, correlationId, "blocked", { reason: result.reason });
    } else {
      logApplyLifecycle(activityLog, correlationId, "succeeded", { state: result.status.state });
    }
    return { status: 200, body: deps.redactor(result) };
  };
};

export const createHandlePrDescriptionStatus = (
  options: PrDescriptionRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return async (ctx, deps): Promise<RouteResult> => {
    const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
    const prepared = await prepare(ctx, deps, options, correlationId, validateStatus, "reader");
    if (!prepared.ok) return prepared.result;
    const { service } = prepared.value;
    const result = await service.reconcile();
    return { status: 200, body: deps.redactor(result) };
  };
};

// ─── Route group ───────────────────────────────────────────────────────────────────────────────

export const createGitDeliveryPrDescriptionRouteGroup = (
  options: PrDescriptionRouteOptions = {},
): readonly HumanRouteTableEntry[] => [
  {
    method: "POST",
    pattern: "/api/git-delivery/pr-description/preview",
    handler: createHandlePrDescriptionPreview(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/pr-description/review",
    handler: createHandlePrDescriptionReview(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/pr-description/approve",
    handler: createHandlePrDescriptionApprove(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/pr-description/apply",
    handler: createHandlePrDescriptionApply(options),
  },
  {
    method: "POST",
    pattern: "/api/git-delivery/pr-description/status",
    handler: createHandlePrDescriptionStatus(options),
  },
];

export const GIT_DELIVERY_PR_DESCRIPTION_ROUTE_GROUP: readonly HumanRouteTableEntry[] =
  createGitDeliveryPrDescriptionRouteGroup();

// Test/diagnostic-only: clears the process-wide service cache between test files so one file's
// admitted scope can never leak a stateful proposal into another's.
export function clearPrDescriptionServiceCache(): void {
  serviceCaches = new WeakMap();
}
