import { interruptChangedChatGenerations } from "./chat-turn-serializer.js";
// Issue #3400 (epic #3384): connect a Git change to Chat for iterative pull-request description
// refinement. Two mutating routes:
//
//   POST /api/git-change/connect  — resolve an exact server-side base/head comparison, or one
//     existing same-repository open pull request, capture its immutable snapshot, record a
//     `reads-context` relationship (chat -> git-change) through the existing relationship engine,
//     and persist the resulting scope on the chat row.
//   POST /api/git-change/refresh  — re-check a connected scope's snapshot against the live
//     repository. `reads-context` is immutable/non-reconnectable (relationships.ts lifecycle
//     flags), so a changed comparison archives the existing relationship and creates a NEW one
//     (contract correction 4) rather than mutating it; the chat's scope entry is updated to
//     "current" or "stale" accordingly.
//
// V1 selection (issue text, Baseline Delta): an exact server-resolved local base/head comparison,
// or one existing same-repository PR whose commits are available in the trusted checkout. Detached
// or unborn heads, missing refs and ambiguous PR matches block with a closed reason. This route
// neither fetches nor silently adopts a remote-only head — the existing explicit Git refresh flow
// owns that. "Same repository" keys on `remoteDigest` (contract correction 6), never
// `repositoryId`, which is a per-checkout locator only.
//
// The browser sends only a chat id and a ref/mode selection — never a filesystem path, a resolved
// SHA, or a repository identity. The trusted repository root is the CHAT's own already-validated
// `projectPath` (set at project-creation time), matched by the exact same membership check the
// snapshot service itself performs internally, never a fresh browser-authored root.

import type {
  Chat,
  ChatGitChangeScope,
  GitChangeBlockedReason,
  GitChangeConnectResponse,
  GitChangeRefreshResponse,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { GitChangeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/git-change-snapshot";
import { isGitChangeSnapshot } from "@oscharko-dev/keiko-contracts/runtime/git-change-snapshot";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { defaultGitProcessRunner } from "@oscharko-dev/keiko-git";
import type { GitProcessRunner } from "@oscharko-dev/keiko-git";
import { createGitPullRequestAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import {
  createGitHubPullProvider,
  gitHubPullFailureReporter,
} from "./gitDelivery/githubPullProvider.js";
import type { GitPullRequestIdentity } from "@oscharko-dev/keiko-contracts/runtime/git-pull-request";
import type { UiHandlerDeps } from "./deps.js";
import type { RouteContext, RouteDefinition, RouteResult } from "./routes.js";
import { errorBody } from "./routes.js";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { observedGitRunner } from "./gitProcessActivity.js";
import { processServerLogSink } from "./process-log-sink.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { parsePorcelainV2Branch } from "./gitPorcelainStatus.js";
import { codingWorkbenchRemoteDigest } from "./coding-context/githubIssueResolution.js";
import {
  contentFreeWorkspaceFor,
  githubRemoteOwnerAndRepoFor,
  isGitHubIssueReaderAuthorized,
} from "./coding-context/githubIssueReaderAuthorization.js";
import {
  hasOnlyAllowedKeys,
  isPlainObject,
  isSafeGitRef,
  readParsedGitDeliveryBody,
} from "./gitDelivery/requestGuards.js";
import type {
  CreateRelationshipInput,
  RelationshipMutationResult,
} from "./relationship-handlers.js";
import type { StoredRelationship } from "./store/relationships.js";
import { resolveChatRepository } from "./gitChangeRepository.js";
import { MAX_GIT_CHANGE_SCOPES } from "./store/chats.js";
import { UiStoreError } from "./store/errors.js";

const GIT_CHANGE_CHAT_CONNECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git-change.chat.connected",
  category: "process",
  owner: "keiko-server",
  emitter: "gitChangeRoutes.logGitChangeConnected",
  fields: {
    fileCount: { type: "integer", dataClass: "count", required: true },
    hasPullRequest: { type: "boolean", dataClass: "closed-enum", required: true },
    relationshipId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    remoteDigestPrefix: { type: "string", dataClass: "digest", required: true, maxLength: 8 },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["git-change-chat-connect"],
  proofIds: ["git-change.chat.connected.scope"],
  releaseImpact: "patch",
});

const GIT_CHANGE_CHAT_REFRESHED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git-change.chat.refreshed",
  category: "process",
  owner: "keiko-server",
  emitter: "gitChangeRoutes.logGitChangeRefreshed",
  fields: {
    relationshipId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-change-chat-refresh"],
  proofIds: ["git-change.chat.refreshed.scope"],
  releaseImpact: "patch",
});

const GIT_CHANGE_CHAT_STALE_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git-change.chat.stale",
  category: "process",
  owner: "keiko-server",
  emitter: "gitChangeRoutes.logGitChangeStale",
  fields: {
    relationshipId: { type: "string", dataClass: "opaque-id", required: true, maxLength: 128 },
    remoteDigestPrefix: { type: "string", dataClass: "digest", required: true, maxLength: 8 },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["git-change-chat-refresh"],
  proofIds: ["git-change.chat.stale.scope"],
  releaseImpact: "patch",
});

const GIT_CHANGE_CHAT_BLOCKED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "git-change.chat.blocked",
  category: "process",
  owner: "keiko-server",
  emitter: "gitChangeRoutes.logGitChangeBlocked",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "detached-head",
        "unborn-head",
        "missing-ref",
        "identical-refs",
        "no-pull-request",
        "ambiguous-pull-request",
        "reader-unauthorized",
        "remote-unresolved",
        "repository-unavailable",
        "snapshot-unavailable",
        "snapshot-failed",
        "chat-project-unavailable",
        "GIT_CHANGE_CHAT_NOT_FOUND",
        "GIT_CHANGE_SCOPE_LIMIT_REACHED",
        "GIT_CHANGE_SCOPE_PERSIST_FAILED",
        "relationship-conflict",
      ],
    },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["git-change-chat-connect", "git-change-chat-refresh"],
  proofIds: ["git-change.chat.blocked.reason"],
  releaseImpact: "patch",
});

// ─── Error envelope ───────────────────────────────────────────────────────────────────────────

type GitChangeErrorCode =
  | "GIT_CHANGE_BAD_REQUEST"
  | "GIT_CHANGE_PAYLOAD_TOO_LARGE"
  | "GIT_CHANGE_CHAT_NOT_FOUND"
  | "GIT_CHANGE_SCOPE_NOT_FOUND"
  | "GIT_CHANGE_SCOPE_LIMIT_REACHED"
  | "GIT_CHANGE_SCOPE_PERSIST_FAILED"
  | "GIT_CHANGE_RELATIONSHIP_CONFLICT"
  | "GIT_CHANGE_ENGINE_UNAVAILABLE";

const SAFE_MESSAGES: Readonly<Record<GitChangeErrorCode, string>> = {
  GIT_CHANGE_BAD_REQUEST: "The request body is not a valid git-change request.",
  GIT_CHANGE_PAYLOAD_TOO_LARGE: "The git-change request exceeds the maximum size.",
  GIT_CHANGE_CHAT_NOT_FOUND: "The chat does not exist.",
  GIT_CHANGE_SCOPE_NOT_FOUND: "No connected git-change scope matches this relationship.",
  GIT_CHANGE_ENGINE_UNAVAILABLE: "The relationship engine is not available.",
  GIT_CHANGE_SCOPE_LIMIT_REACHED:
    "This chat already has the maximum number of connected git-change scopes.",
  GIT_CHANGE_SCOPE_PERSIST_FAILED: "The connected git-change scope could not be persisted.",
  GIT_CHANGE_RELATIONSHIP_CONFLICT:
    "The connected git-change relationship changed before the update completed.",
};

function errResult(status: number, code: GitChangeErrorCode): RouteResult {
  return { status, body: errorBody(code, SAFE_MESSAGES[code]) };
}

// The closed set of reasons a connect/refresh request may block on (`GitChangeBlockedReason`,
// keiko-contracts/bff-wire.ts) is owned once there and imported here — the browser client
// (packages/keiko-ui/src/lib/api.ts) imports the same constant/type rather than each
// hand-restating the same 11-member set (F30 in the epic #3384 final audit).

// ─── Request parsing ────────────────────────────────────────────────────────────────────────────

const CONNECT_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "chatId",
  "mode",
  "headRef",
  "baseRef",
]);
const REFRESH_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "chatId", "relationshipId"]);
const CHAT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const RELATIONSHIP_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

interface ConnectRequest {
  readonly chatId: string;
  readonly mode: "comparison" | "pull-request";
  readonly headRef: string;
  readonly baseRef?: string;
}

function parseConnectMode(
  mode: unknown,
  headRef: string,
  baseRef: unknown,
): Pick<ConnectRequest, "mode" | "headRef" | "baseRef"> | undefined {
  if (mode === "comparison") {
    if (!isSafeGitRef(baseRef)) return undefined;
    return { mode, headRef, baseRef };
  }
  if (mode === "pull-request" && baseRef === undefined) {
    return { mode, headRef };
  }
  return undefined;
}

function parseConnectRequest(value: unknown): ConnectRequest | undefined {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, CONNECT_KEYS)) return undefined;
  if (value.schemaVersion !== "1") return undefined;
  const { chatId, mode, headRef, baseRef } = value;
  if (typeof chatId !== "string" || !CHAT_ID_PATTERN.test(chatId)) return undefined;
  if (!isSafeGitRef(headRef)) return undefined;
  const rest = parseConnectMode(mode, headRef, baseRef);
  return rest === undefined ? undefined : { chatId, ...rest };
}

interface RefreshRequest {
  readonly chatId: string;
  readonly relationshipId: string;
}

function parseRefreshRequest(value: unknown): RefreshRequest | undefined {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, REFRESH_KEYS)) return undefined;
  if (value.schemaVersion !== "1") return undefined;
  const { chatId, relationshipId } = value;
  if (typeof chatId !== "string" || !CHAT_ID_PATTERN.test(chatId)) return undefined;
  if (typeof relationshipId !== "string" || !RELATIONSHIP_ID_PATTERN.test(relationshipId)) {
    return undefined;
  }
  return { chatId, relationshipId };
}

const HEAD_STATE_BLOCKED_REASON = Object.freeze({
  unborn: "unborn-head",
  detached: "detached-head",
  unavailable: "repository-unavailable",
}) satisfies Record<"unborn" | "detached" | "unavailable", GitChangeBlockedReason>;

// ─── Head-state precondition (detached / unborn) ───────────────────────────────────────────────
// The issue's Baseline Delta blocks a detached or unborn HEAD before capture ever runs, rather
// than surfacing it as a generic snapshot failure: neither state names a stable branch a later
// refresh or PR match could re-resolve.
// `git rev-parse -q --verify HEAD` exits 1 for "no such ref", which IS the unborn case, and any
// other non-zero code for an operational failure: a sandbox preflight refusal, a lock contention
// error, a permissions problem, a crashed binary. `expectedExitCodes` is advisory for a downstream
// observer and changes nothing about the raw code (keiko-git/src/types.ts), so collapsing "not 0"
// into "unborn" told the operator "this repository has no commits yet" for every one of those.
// Only exit 1 is unborn; everything else is `unavailable`, which the caller blocks as
// `repository-unavailable`.
async function detectHeadState(
  runner: GitProcessRunner,
  repositoryRoot: string,
  timeoutMs: number,
): Promise<"attached" | "detached" | "unborn" | "unavailable"> {
  const verify = await runner(["rev-parse", "-q", "--verify", "HEAD"], {
    cwd: repositoryRoot,
    maxBytes: 4096,
    timeoutMs,
    expectedExitCodes: [1],
  });
  if (verify.exitCode === 1) return "unborn";
  if (verify.exitCode !== 0) return "unavailable";
  const status = await runner(["status", "--porcelain=v2", "--branch", "-z"], {
    cwd: repositoryRoot,
    maxBytes: 65536,
    timeoutMs,
  });
  // A failing `status` probe is likewise an operational fault, not evidence of an unborn HEAD:
  // this line is only reached once `rev-parse` already resolved HEAD successfully.
  if (status.exitCode !== 0) return "unavailable";
  return parsePorcelainV2Branch(status.stdout).detached ? "detached" : "attached";
}

// ─── Same-repository PR-by-head resolution (contract correction 7) ────────────────────────────
// Keyed on `remoteDigest` (correction 6), gated by the existing per-checkout GitHub-reader grant.
// An ambiguous match (more than one open PR for the same head branch) or a missing grant blocks —
// it is never downgraded to a local comparison the user did not select.
interface ResolvedPullRequest {
  readonly identity: GitPullRequestIdentity;
  readonly remoteDigest: string;
}

async function resolvePullRequestByHead(
  deps: UiHandlerDeps,
  repositoryRoot: string,
  headRef: string,
  correlationId: string,
): Promise<ResolvedPullRequest | GitChangeBlockedReason> {
  if (!isGitHubIssueReaderAuthorized(deps, repositoryRoot, { correlationId })) {
    return "reader-unauthorized";
  }
  const ownerAndRepo = await githubRemoteOwnerAndRepoFor(repositoryRoot, deps.env, undefined, {
    correlationId,
  });
  if (ownerAndRepo === undefined) return "remote-unresolved";
  const workspace = contentFreeWorkspaceFor(repositoryRoot);
  const adapter = createGitPullRequestAdapter({
    processEnv: deps.env,
    reportFailure: gitHubPullFailureReporter(deps, correlationId),
    provider: createGitHubPullProvider(deps, {
      workspace,
      correlationId,
      current: () => isGitHubIssueReaderAuthorized(deps, repositoryRoot, { correlationId }),
    }),
  });
  const result = await adapter.findPullRequestsByHead({ ownerAndRepo, headBranchName: headRef });
  if (!result.ok) return "remote-unresolved";
  const open = result.value.filter((pr) => pr.state === "open");
  if (open.length === 0) return "no-pull-request";
  if (open.length > 1) return "ambiguous-pull-request";
  const identity = open[0];
  if (identity === undefined) return "no-pull-request";
  return { identity, remoteDigest: codingWorkbenchRemoteDigest(ownerAndRepo) };
}

// ─── Snapshot capture ───────────────────────────────────────────────────────────────────────────

interface CapturedComparison {
  readonly snapshot: GitChangeSnapshot;
  readonly remoteDigest: string;
}

async function captureComparison(
  deps: UiHandlerDeps,
  repositoryRoot: string,
  baseRef: string,
  headRef: string,
  correlationId: string,
): Promise<CapturedComparison | GitChangeBlockedReason> {
  const service = deps.gitChangeSnapshotService;
  if (service === undefined) return "repository-unavailable";
  const capture = await service.capture({
    workspace: contentFreeWorkspaceFor(repositoryRoot),
    baseRef,
    headRef,
    accessScope: {},
    correlationId,
    // B2-8 — this comparison only ever reads `capture.snapshot`/`.remoteDigest`, never
    // `.reference` (see `CapturedComparison`, which has no `reference` field), so retaining it in
    // the shared registry would only churn a slot every connect/refresh call can never read back.
    retain: false,
  });
  if (!isGitChangeSnapshot(capture.snapshot)) {
    return capture.snapshot.outcome === "unavailable" ? "snapshot-unavailable" : "snapshot-failed";
  }
  if (capture.snapshot.remoteDigest === undefined) return "remote-unresolved";
  return { snapshot: capture.snapshot, remoteDigest: capture.snapshot.remoteDigest };
}

// ─── Relationship engine bridge (existing Connect relationship infrastructure) ─────────────────

// Exported so store-handlers.ts's PATCH-time relationship binding check (#3400-AC3) derives the
// same target object id this file uses when creating the relationship, rather than restating the
// `gc_` prefix formula (AGENTS.md §7).
export function gitChangeObjectId(snapshotDigest: string): string {
  return `gc_${snapshotDigest}`;
}

function createdAuditFor(
  stored: StoredRelationship,
  etag: string,
): Parameters<NonNullable<UiHandlerDeps["relationship"]>["store"]["recordAuditEntry"]>[0] {
  return {
    workspaceId: stored.workspaceId,
    kind: "relationship.created",
    relationshipId: stored.id,
    actor: { surface: "chat", redactedActorId: "git-change-connect" },
    summary: "git-change relationship created",
    payload: {
      relationshipType: stored.type,
      sourceKind: stored.source.kind,
      targetKind: stored.target.kind,
      lifecycle: stored.lifecycleState,
      etag,
    },
  };
}

function createGitChangeRelationship(
  deps: UiHandlerDeps,
  workspaceId: string,
  chatId: string,
  snapshotDigest: string,
): RelationshipMutationResult | undefined {
  const relationship = deps.relationship;
  if (relationship === undefined) return undefined;
  const input: CreateRelationshipInput = {
    workspaceId,
    scope: { kind: "workspace", workspaceId },
    type: "reads-context",
    source: { kind: "chat", id: chatId },
    target: { kind: "git-change", id: gitChangeObjectId(snapshotDigest) },
    lifecycleState: "active",
  };
  return relationship.store.createRelationship(input, (result) =>
    createdAuditFor(result.relationship, result.etag),
  );
}

function archiveGitChangeRelationship(
  deps: UiHandlerDeps,
  workspaceId: string,
  id: string,
): boolean {
  const relationship = deps.relationship;
  if (relationship === undefined) return false;
  const etag = relationship.store.getEtag(workspaceId, id);
  if (etag === undefined) return false;
  relationship.store.updateLifecycle(
    { workspaceId, id, currentEtag: etag, to: "archived" },
    (result) => ({
      workspaceId,
      kind: "relationship.updated",
      relationshipId: result.relationship.id,
      actor: { surface: "chat", redactedActorId: "git-change-refresh" },
      summary: "git-change relationship archived on refresh",
      payload: { lifecycle: result.relationship.lifecycleState },
    }),
  );
  return true;
}

// ─── Scope assembly ─────────────────────────────────────────────────────────────────────────────

function comparisonLabel(baseRef: string, headRef: string, prNumber: number | undefined): string {
  return prNumber === undefined ? `${baseRef}...${headRef}` : `PR #${String(prNumber)}`;
}

function buildScope(
  relationshipId: string,
  snapshot: GitChangeSnapshot,
  remoteDigest: string,
  prNumber: number | undefined,
  now: number,
): ChatGitChangeScope {
  return {
    kind: "git-change",
    relationshipId,
    remoteDigest,
    comparisonLabel: comparisonLabel(snapshot.baseRef, snapshot.headRef, prNumber),
    baseRef: snapshot.baseRef,
    headRef: snapshot.headRef,
    baseSha: snapshot.baseSha,
    headSha: snapshot.headSha,
    mergeBaseSha: snapshot.mergeBaseSha,
    snapshotDigest: snapshot.snapshotDigest,
    ...(prNumber === undefined ? {} : { pullRequestNumber: prNumber }),
    fileCount: snapshot.completeness.files,
    totalFiles: snapshot.completeness.totalFiles,
    omittedFiles: snapshot.completeness.omittedFiles,
    truncatedFiles: snapshot.completeness.truncatedFiles,
    descriptionStatus: "current",
    connectedAtMs: now,
  };
}

// ─── Activity log (AGENTS.md §8 Rule 1 — body-free) ────────────────────────────────────────────

type GitChangeBlockedLogReason =
  | GitChangeBlockedReason
  | "GIT_CHANGE_CHAT_NOT_FOUND"
  | "GIT_CHANGE_SCOPE_LIMIT_REACHED"
  | "GIT_CHANGE_SCOPE_PERSIST_FAILED"
  | "relationship-conflict";

function gitChangeActivity(deps: UiHandlerDeps): ServerLogSink {
  return deps.activityLog ?? processServerLogSink();
}

const GIT_CHANGE_BLOCKED_ERROR_KINDS = {
  "detached-head": "conflict",
  "unborn-head": "conflict",
  "missing-ref": "validation-failed",
  "identical-refs": "validation-failed",
  "no-pull-request": "validation-failed",
  "ambiguous-pull-request": "conflict",
  "reader-unauthorized": "authority-denied",
  "remote-unresolved": "unavailable",
  "repository-unavailable": "unavailable",
  "snapshot-unavailable": "unavailable",
  "snapshot-failed": "unavailable",
  "chat-project-unavailable": "unavailable",
  GIT_CHANGE_CHAT_NOT_FOUND: "validation-failed",
  GIT_CHANGE_SCOPE_LIMIT_REACHED: "rate-limited",
  GIT_CHANGE_SCOPE_PERSIST_FAILED: "unavailable",
  "relationship-conflict": "conflict",
} as const satisfies Record<GitChangeBlockedLogReason, ActivityLogErrorKind>;

export function gitChangeBlockedErrorKind(reason: GitChangeBlockedLogReason): ActivityLogErrorKind {
  return GIT_CHANGE_BLOCKED_ERROR_KINDS[reason];
}

function logGitChangeBlocked(
  deps: UiHandlerDeps,
  correlationId: string,
  reason: GitChangeBlockedLogReason,
): void {
  gitChangeActivity(deps).write(
    activityLogEvent(
      GIT_CHANGE_CHAT_BLOCKED_OPERATION,
      { correlationId, errorKind: gitChangeBlockedErrorKind(reason) },
      { reason },
    ),
  );
}

function logGitChangeConnected(
  deps: UiHandlerDeps,
  correlationId: string,
  scope: ChatGitChangeScope,
): void {
  gitChangeActivity(deps).write(
    activityLogEvent(
      GIT_CHANGE_CHAT_CONNECTED_OPERATION,
      { correlationId },
      {
        relationshipId: scope.relationshipId,
        remoteDigestPrefix: scope.remoteDigest.slice(0, 8),
        fileCount: scope.fileCount,
        hasPullRequest: scope.pullRequestNumber !== undefined,
      },
    ),
  );
}

function logGitChangeRefreshed(
  deps: UiHandlerDeps,
  correlationId: string,
  relationshipId: string,
): void {
  gitChangeActivity(deps).write(
    activityLogEvent(GIT_CHANGE_CHAT_REFRESHED_OPERATION, { correlationId }, { relationshipId }),
  );
}

function logGitChangeStale(
  deps: UiHandlerDeps,
  correlationId: string,
  scope: ChatGitChangeScope,
): void {
  gitChangeActivity(deps).write(
    activityLogEvent(
      GIT_CHANGE_CHAT_STALE_OPERATION,
      { correlationId },
      {
        relationshipId: scope.relationshipId,
        remoteDigestPrefix: scope.remoteDigest.slice(0, 8),
      },
    ),
  );
}

// ─── Connect handler ────────────────────────────────────────────────────────────────────────────

async function resolveConnectComparison(
  deps: UiHandlerDeps,
  repositoryRoot: string,
  request: ConnectRequest,
  correlationId: string,
): Promise<
  | { readonly baseRef: string; readonly headRef: string; readonly prNumber: number | undefined }
  | GitChangeBlockedReason
> {
  if (request.mode === "comparison") {
    if (request.baseRef === request.headRef) return "identical-refs";
    return { baseRef: request.baseRef ?? "", headRef: request.headRef, prNumber: undefined };
  }
  const resolved = await resolvePullRequestByHead(
    deps,
    repositoryRoot,
    request.headRef,
    correlationId,
  );
  if (typeof resolved === "string") return resolved;
  return {
    baseRef: resolved.identity.baseRef,
    headRef: resolved.identity.headRef,
    prNumber: resolved.identity.number,
  };
}

async function resolveConnectSnapshot(
  deps: UiHandlerDeps,
  projectPath: string,
  request: ConnectRequest,
  correlationId: string,
): Promise<CapturedComparison & { readonly prNumber: number | undefined }> {
  const runner = observedGitRunner(
    defaultGitProcessRunner,
    deps.activityLog ?? processServerLogSink(),
    correlationId,
  );
  const timeoutMs = 30_000;
  const repository = await resolveChatRepository(projectPath, runner, timeoutMs);
  if (repository === undefined) throw new GitChangeBlocked("chat-project-unavailable");
  const headState = await detectHeadState(runner, repository.repositoryRoot, timeoutMs);
  if (headState !== "attached") throw new GitChangeBlocked(HEAD_STATE_BLOCKED_REASON[headState]);
  const comparison = await resolveConnectComparison(
    deps,
    repository.repositoryRoot,
    request,
    correlationId,
  );
  if (typeof comparison === "string") throw new GitChangeBlocked(comparison);
  const captured = await captureComparison(
    deps,
    repository.repositoryRoot,
    comparison.baseRef,
    comparison.headRef,
    correlationId,
  );
  if (typeof captured === "string") throw new GitChangeBlocked(captured);
  return { ...captured, prNumber: comparison.prNumber };
}

// Blocked outcomes are expected, closed-vocabulary results rather than defects — thrown only to
// unwind the resolve pipeline above in one place instead of threading a discriminated return
// through every intermediate `await`, and caught immediately by each route handler below.
class GitChangeBlocked extends Error {
  public constructor(public readonly reason: GitChangeBlockedReason) {
    super(reason);
  }
}

// Owner audit b3-9 — check the store-owned `MAX_GIT_CHANGE_SCOPES` cap before capture so a chat
// already at the cap is rejected with a closed error BEFORE a relationship is created for a scope
// the store would then refuse to persist, leaving no orphaned relationship behind. The store's own
// `validatePatchGitChangeScopes` stays the authoritative enforcement — the catch around
// `updateChat` below is a fail-closed backstop if the two limits are ever allowed to drift.
function persistConnectedScope(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  chatId: string,
  captured: CapturedComparison & { readonly prNumber: number | undefined },
  correlationId: string,
): RouteResult {
  const workspaceId = deps.relationship?.scopeResolver(ctx.req)?.workspaceId;
  if (workspaceId === undefined) return errResult(503, "GIT_CHANGE_ENGINE_UNAVAILABLE");
  const mutation = createGitChangeRelationship(
    deps,
    workspaceId,
    chatId,
    captured.snapshot.snapshotDigest,
  );
  if (mutation === undefined) return errResult(503, "GIT_CHANGE_ENGINE_UNAVAILABLE");
  const now = Date.now();
  const scope = buildScope(
    mutation.relationship.id,
    captured.snapshot,
    captured.remoteDigest,
    captured.prNumber,
    now,
  );
  const previous = deps.store.findChatById(chatId);
  let chat: Chat;
  try {
    // Appends against the list as it is at write time, not against the array captured before
    // `resolveConnectSnapshot`'s multi-second await: two concurrent connects for one chat both
    // read the same list, and writing a stale copy back dropped the other's scope while leaving
    // its relationship edge behind (#3384 review).
    chat = deps.store.mutateGitChangeScopes(chatId, (current) => [...current, scope]);
  } catch (error) {
    if (error instanceof UiStoreError) {
      archiveGitChangeRelationship(deps, workspaceId, scope.relationshipId);
      const code =
        error.code === "NOT_FOUND"
          ? "GIT_CHANGE_CHAT_NOT_FOUND"
          : "GIT_CHANGE_SCOPE_PERSIST_FAILED";
      logGitChangeBlocked(deps, correlationId, code);
      return errResult(code === "GIT_CHANGE_CHAT_NOT_FOUND" ? 404 : 409, code);
    }
    throw error;
  }
  interruptChangedChatGenerations(deps, previous, chat, correlationId);
  logGitChangeConnected(deps, correlationId, scope);
  const result: GitChangeConnectResponse = { status: "connected", scope, chat };
  return { status: 200, body: result };
}

// The rollback removes exactly the replacement it created and restores the entry it replaced,
// against the current list, instead of writing back a whole array captured before the failed
// attempt: a scope another request connected meanwhile must not be undone by this compensation.
function compensateFailedStaleReplacement(
  deps: UiHandlerDeps,
  workspaceId: string,
  chatId: string,
  restored: ChatGitChangeScope,
  replacementRelationshipId: string,
): void {
  deps.store.mutateGitChangeScopes(chatId, (current) => [
    ...current.filter((entry) => entry.relationshipId !== replacementRelationshipId),
    restored,
  ]);
  archiveGitChangeRelationship(deps, workspaceId, replacementRelationshipId);
}

function replaceStaleScope(
  deps: UiHandlerDeps,
  workspaceId: string,
  chatId: string,
  found: FoundGitChangeScope,
  staleScope: ChatGitChangeScope,
): RouteResult | { readonly chat: Chat } {
  let chat: Chat;
  try {
    // Same rule on the refresh path: the entry being replaced is identified by its relationship
    // id and removed from the CURRENT list inside the write, so a scope another request connected
    // during `captureComparison`'s await survives.
    chat = deps.store.mutateGitChangeScopes(chatId, (current) => [
      ...current.filter((entry) => entry.relationshipId !== found.scope.relationshipId),
      staleScope,
    ]);
  } catch (error) {
    archiveGitChangeRelationship(deps, workspaceId, staleScope.relationshipId);
    throw error;
  }
  let archived: boolean;
  try {
    archived = archiveGitChangeRelationship(deps, workspaceId, found.scope.relationshipId);
  } catch (error) {
    compensateFailedStaleReplacement(
      deps,
      workspaceId,
      chatId,
      found.scope,
      staleScope.relationshipId,
    );
    throw error;
  }
  if (archived) return { chat };
  compensateFailedStaleReplacement(
    deps,
    workspaceId,
    chatId,
    found.scope,
    staleScope.relationshipId,
  );
  return errResult(409, "GIT_CHANGE_RELATIONSHIP_CONFLICT");
}

export async function handleGitChangeConnect(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const parsed = await readParsedGitDeliveryBody(
    ctx.req,
    () => errResult(413, "GIT_CHANGE_PAYLOAD_TOO_LARGE"),
    () => errResult(400, "GIT_CHANGE_BAD_REQUEST"),
  );
  if (!parsed.ok) return parsed.result;
  const request = parseConnectRequest(parsed.value);
  if (request === undefined) return errResult(400, "GIT_CHANGE_BAD_REQUEST");
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  const chatResult = connectChat(deps, request.chatId);
  if (!chatResult.ok) {
    logGitChangeBlocked(deps, correlationId, chatResult.reason);
    return errResult(
      chatResult.reason === "GIT_CHANGE_CHAT_NOT_FOUND" ? 404 : 409,
      chatResult.reason,
    );
  }
  const { chat } = chatResult;

  let captured: CapturedComparison & { readonly prNumber: number | undefined };
  try {
    captured = await resolveConnectSnapshot(deps, chat.projectPath, request, correlationId);
  } catch (error) {
    if (!(error instanceof GitChangeBlocked)) throw error;
    return blockedConnectResult(deps, correlationId, error.reason);
  }
  return persistConnectedScope(ctx, deps, chat.id, captured, correlationId);
}

function connectChat(
  deps: UiHandlerDeps,
  chatId: string,
):
  | { readonly ok: true; readonly chat: Chat }
  | {
      readonly ok: false;
      readonly reason: "GIT_CHANGE_CHAT_NOT_FOUND" | "GIT_CHANGE_SCOPE_LIMIT_REACHED";
    } {
  const chat = deps.store.findChatById(chatId);
  if (chat === undefined) return { ok: false, reason: "GIT_CHANGE_CHAT_NOT_FOUND" };
  return (chat.gitChangeScopes?.length ?? 0) >= MAX_GIT_CHANGE_SCOPES
    ? { ok: false, reason: "GIT_CHANGE_SCOPE_LIMIT_REACHED" }
    : { ok: true, chat };
}

function blockedConnectResult(
  deps: UiHandlerDeps,
  correlationId: string,
  reason: GitChangeBlockedReason,
): RouteResult {
  logGitChangeBlocked(deps, correlationId, reason);
  const result: GitChangeConnectResponse = { status: "blocked", reason };
  return { status: 200, body: result };
}

// ─── Refresh handler ────────────────────────────────────────────────────────────────────────────

function findGitChangeScope(
  deps: UiHandlerDeps,
  chatId: string,
  relationshipId: string,
):
  | {
      readonly chatProjectPath: string;
      readonly existing: readonly ChatGitChangeScope[];
      readonly scope: ChatGitChangeScope;
    }
  | undefined {
  const chat = deps.store.findChatById(chatId);
  if (chat === undefined) return undefined;
  const existing = chat.gitChangeScopes ?? [];
  const scope = existing.find((entry) => entry.relationshipId === relationshipId);
  if (scope === undefined) return undefined;
  return { chatProjectPath: chat.projectPath, existing, scope };
}

function blockedRefreshResult(
  deps: UiHandlerDeps,
  correlationId: string,
  reason: GitChangeBlockedReason,
): RouteResult {
  logGitChangeBlocked(deps, correlationId, reason);
  const result: GitChangeRefreshResponse = { status: "blocked", reason };
  return { status: 200, body: result };
}

type FoundGitChangeScope = NonNullable<ReturnType<typeof findGitChangeScope>>;

// Correction 4: `reads-context` is immutable/non-reconnectable. A drifted comparison archives the
// stale edge and creates a fresh one bound to the new snapshot rather than mutating the existing
// record; the chat's scope entry is replaced with a "stale" projection of the new facts.
function persistStaleScope(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  chatId: string,
  found: FoundGitChangeScope,
  captured: CapturedComparison,
  correlationId: string,
): RouteResult {
  const workspaceId = deps.relationship?.scopeResolver(ctx.req)?.workspaceId;
  if (workspaceId === undefined) return errResult(503, "GIT_CHANGE_ENGINE_UNAVAILABLE");
  // Owner audit b3-8 — create the replacement relationship BEFORE archiving the one it replaces.
  // `reads-context` is immutable/non-reconnectable (correction 4 above), so a drifted comparison
  // still needs two edges (archive old, create new); creating first means a failing create (e.g. a
  // store-level conflict) leaves the chat pointing at the still-active OLD relationship instead of
  // one that was just archived out from under it.
  const mutation = createGitChangeRelationship(
    deps,
    workspaceId,
    chatId,
    captured.snapshot.snapshotDigest,
  );
  if (mutation === undefined) return errResult(503, "GIT_CHANGE_ENGINE_UNAVAILABLE");
  const staleScope: ChatGitChangeScope = {
    ...buildScope(
      mutation.relationship.id,
      captured.snapshot,
      captured.remoteDigest,
      found.scope.pullRequestNumber,
      found.scope.connectedAtMs,
    ),
    descriptionStatus: "stale",
  };
  const previous = deps.store.findChatById(chatId);
  const committed = replaceStaleScope(deps, workspaceId, chatId, found, staleScope);
  if (!("chat" in committed)) {
    logGitChangeBlocked(deps, correlationId, "relationship-conflict");
    return committed;
  }
  interruptChangedChatGenerations(deps, previous, committed.chat, correlationId);
  logGitChangeStale(deps, correlationId, staleScope);
  const result: GitChangeRefreshResponse = {
    status: "stale",
    scope: staleScope,
    chat: committed.chat,
  };
  return { status: 200, body: result };
}

function isCurrentComparison(captured: CapturedComparison, found: FoundGitChangeScope): boolean {
  return (
    captured.snapshot.snapshotDigest === found.scope.snapshotDigest &&
    captured.remoteDigest === found.scope.remoteDigest
  );
}

function currentComparisonResult(
  deps: UiHandlerDeps,
  chatId: string,
  relationshipId: string,
  correlationId: string,
): RouteResult {
  const chat = deps.store.findChatById(chatId);
  const current = chat?.gitChangeScopes?.find((scope) => scope.relationshipId === relationshipId);
  if (chat === undefined || chat.status === "closed" || current === undefined) {
    logGitChangeBlocked(deps, correlationId, "relationship-conflict");
    return errResult(409, "GIT_CHANGE_RELATIONSHIP_CONFLICT");
  }
  logGitChangeRefreshed(deps, correlationId, current.relationshipId);
  const result: GitChangeRefreshResponse = { status: "current", scope: current, chat };
  return { status: 200, body: result };
}

export async function handleGitChangeRefresh(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const parsed = await readParsedGitDeliveryBody(
    ctx.req,
    () => errResult(413, "GIT_CHANGE_PAYLOAD_TOO_LARGE"),
    () => errResult(400, "GIT_CHANGE_BAD_REQUEST"),
  );
  if (!parsed.ok) return parsed.result;
  const request = parseRefreshRequest(parsed.value);
  if (request === undefined) return errResult(400, "GIT_CHANGE_BAD_REQUEST");
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;
  const found = findGitChangeScope(deps, request.chatId, request.relationshipId);
  if (found === undefined) return errResult(404, "GIT_CHANGE_SCOPE_NOT_FOUND");

  const runner = observedGitRunner(
    defaultGitProcessRunner,
    deps.activityLog ?? processServerLogSink(),
    correlationId,
  );
  const repository = await resolveChatRepository(found.chatProjectPath, runner, 30_000);
  if (repository === undefined) {
    return blockedRefreshResult(deps, correlationId, "chat-project-unavailable");
  }
  const captured = await captureComparison(
    deps,
    repository.repositoryRoot,
    found.scope.baseRef,
    found.scope.headRef,
    correlationId,
  );
  if (typeof captured === "string") return blockedRefreshResult(deps, correlationId, captured);

  if (isCurrentComparison(captured, found)) {
    return currentComparisonResult(deps, request.chatId, request.relationshipId, correlationId);
  }
  return persistStaleScope(ctx, deps, request.chatId, found, captured, correlationId);
}

// ─── Route group ────────────────────────────────────────────────────────────────────────────────

export const GIT_CHANGE_ROUTE_GROUP: readonly RouteDefinition[] = [
  {
    authority: "human",
    method: "POST",
    pattern: "/api/git-change/connect",
    handler: handleGitChangeConnect,
  },
  {
    authority: "human",
    method: "POST",
    pattern: "/api/git-change/refresh",
    handler: handleGitChangeRefresh,
  },
];
