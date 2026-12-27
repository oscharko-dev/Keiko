// Read-only Git delivery journey observation route (#3389 AC5/AC6, epic #3384).
//
//   * POST /api/git-delivery/journey/refresh — READ-ONLY. Reconciles the observed GitHub facts for
//       one accepted draft delivery run's confirmed pull request: canonical PR identity, merged /
//       draft / base / head state, required approvals, unresolved review conversations and the bound
//       issue's actual open/closed state, joined with a CI readiness observation this route itself
//       renews (the persisted projection is written only while the run is live and expires 60s
//       later, so a settled run's handoff would otherwise report `readiness-stale` forever) and the
//       current PR-description status. Produces a JourneyOutcome or a typed unavailable reason.
//       Never mutates, never grants merge or issue-close authority.
//
// Admitted by the per-checkout GitHub-reader grant alone (`isGitHubIssueReaderAuthorized`, reused
// through `createProductionJourneyReader`), never `gitDeliveryAuthorityGate` — the run-bound mutation
// authority a terminated or recovered run no longer holds. Restart/reopen/refresh therefore keeps
// working without resuming mutation authority (AC6): the accepted draft/PR binding is read from the
// existing durable `coding_runtime_snapshots` row, and the provider read is admitted by the same
// persisted read grant every checkout-scoped read already consults.
//
// Content-free in evidence: only ids, digests, states, reasons and counts leave the observation on
// the activity log (JourneyObservationController); the response body carries the typed JourneyOutcome
// contract, never a raw provider payload.

import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-contracts";
import type {
  GitDeliveryObservationFailureReason,
  ReadinessSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { PrDescriptionApplicationStatus } from "@oscharko-dev/keiko-contracts/runtime/pr-description-application";
import type { JourneyOutcome } from "@oscharko-dev/keiko-contracts/runtime/git-journey-outcome";
import {
  isIssueBoundDraftDeliveryRecord,
  type IssueBoundDraftDeliveryRecord,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type { GitCiProviderReader } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { RouteContext, HumanRouteTableEntry, RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import { depsRoot } from "../request-deps-root.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { processServerLogSink } from "../process-log-sink.js";
import { describeError } from "../diagnostics-log.js";
import type {
  createProductionJourneyCiReader as ProductionJourneyCiReaderFn,
  createProductionJourneyReader as ProductionJourneyReaderFn,
  resolveJourneyDescriptionCheckoutRoots as ResolveJourneyDescriptionCheckoutRootsFn,
} from "../coding-runtime/productionDraftDeliveryDependencies.js";
import { hasOnlyAllowedKeys, isPlainObject, readParsedGitDeliveryBody } from "./requestGuards.js";
import { contentFreeWorkspaceFor } from "../coding-context/githubIssueReaderAuthorization.js";
import {
  JourneyObservationController,
  logJourneyObservationActivity,
  type JourneyObservationContext,
  type JourneyObservationOptions,
  type JourneyObservationResult,
} from "./journeyObservationService.js";
import type { GitJourneyOutcomeStore } from "./journeyOutcome.js";
import {
  APPLIED_PR_DESCRIPTION_STATES,
  journeyEvidenceFresh,
} from "@oscharko-dev/keiko-contracts/runtime/git-journey-freshness";
import {
  reconcileDescriptionStatusAsReader,
  type PrDescriptionRouteOptions,
} from "./prDescriptionRoutes.js";
import { produceCiReadinessSnapshot } from "./ciReadinessSnapshot.js";
import { createPrDescriptionReceiptStore } from "./prDescriptionReceiptStore.js";
import type { PrDescriptionContext } from "./prDescriptionTypes.js";

const GIT_JOURNEY_OPERATION_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  category: "process",
  owner: "keiko-server",
  causal: "correlation",
  analyzerProjection: "timeline",
  releaseImpact: "patch",
} as const;

const JOURNEY_RUN_ID_FIELD = {
  type: "string",
  dataClass: "opaque-id",
  required: true,
  maxLength: 128,
} as const;

const JOURNEY_RECORDED_FIELD = {
  type: "boolean",
  dataClass: "closed-enum",
  required: true,
} as const;

const REQUIRED_CLOSED_ENUM_FIELD = {
  type: "string",
  dataClass: "closed-enum",
  required: true,
} as const;

const OPTIONAL_CLOSED_ENUM_FIELD = {
  ...REQUIRED_CLOSED_ENUM_FIELD,
  required: false,
} as const;

const OPTIONAL_ERROR_KIND_FIELD = {
  type: "string",
  dataClass: "error-kind",
  required: false,
  maxLength: 64,
} as const;

const JOURNEY_FRAMES_FIELD = {
  type: "string-array",
  dataClass: "safe-platform-class",
  required: false,
  maxLength: 512,
  maxItems: 8,
} as const;

const JOURNEY_CAUSE_CHAIN_FIELD = {
  type: "string-array",
  dataClass: "error-kind",
  required: false,
  maxLength: 128,
  maxItems: 5,
} as const;

const JOURNEY_ERROR_FIELDS = {
  failureKind: OPTIONAL_ERROR_KIND_FIELD,
  errorClass: OPTIONAL_ERROR_KIND_FIELD,
  code: OPTIONAL_ERROR_KIND_FIELD,
  frames: JOURNEY_FRAMES_FIELD,
  causeChain: JOURNEY_CAUSE_CHAIN_FIELD,
} as const;

const JOURNEY_READINESS_STATES = [
  "technical-ready",
  "pending",
  "failed",
  "blocked",
  "unknown",
] as const;

const JOURNEY_READINESS_REASONS = [
  "observed",
  "reader-unavailable",
  "not-observed",
  "read-failed",
] as const;

const CI_READINESS_REASONS = [
  "authority-denied",
  "auth-required",
  "invalid-binding",
  "cancelled",
  "provider-forbidden",
  "provider-not-found",
  "rate-limited",
  "provider-unavailable",
  "timeout",
  "pagination-exhausted",
  "output-truncated",
  "malformed-response",
  "visibility-unknown",
  "requirements-ambiguous",
  "revision-changed",
  "required-checks-passed",
  "required-checks-pending",
  "required-checks-failed",
  "required-checks-blocked",
  "required-checks-unknown",
  "pull-request-closed",
  "merge-conflict",
  "base-outdated",
  "merge-context-unknown",
  "repair-budget-exhausted",
] as const;

const JOURNEY_OUTCOME_STATES = [
  "awaiting-ready-approval",
  "keiko-technical-ready",
  "ready-for-human-review",
  "awaiting-human-requirements",
  "merged-awaiting-issue-closure",
  "completed",
  "blocked",
  "cancelled",
  "recovery-required",
] as const;

const JOURNEY_OUTCOME_REASONS = [
  "ready-approval-required",
  "technical-ready",
  "human-review-ready",
  "required-reviews-missing",
  "changes-requested",
  "unresolved-conversations",
  "review-visibility-unknown",
  "issue-closure-pending",
  "merge-and-closure-observed",
  "closed-unmerged",
  "issue-closed-without-merge",
  "retargeted",
  "head-changed",
  "readiness-unavailable",
  "readiness-stale",
  "checks-not-ready",
  "description-unavailable",
  "description-stale",
  "description-not-applied",
  "provider-unavailable",
  "authority-denied",
  "observation-superseded",
  "cancelled",
  "ready-effect-uncertain",
] as const;

const JOURNEY_READINESS_REFRESHED_OPERATION = defineActivityLogOperation({
  ...GIT_JOURNEY_OPERATION_BASE,
  op: "git.journey-readiness.refreshed",
  emitter: "gitDelivery/journeyRoutes",
  fields: {
    runId: JOURNEY_RUN_ID_FIELD,
    state: {
      ...OPTIONAL_CLOSED_ENUM_FIELD,
      values: JOURNEY_READINESS_STATES,
    },
    reason: {
      ...REQUIRED_CLOSED_ENUM_FIELD,
      values: JOURNEY_READINESS_REASONS,
    },
    readinessReason: {
      ...OPTIONAL_CLOSED_ENUM_FIELD,
      values: CI_READINESS_REASONS,
    },
    recorded: JOURNEY_RECORDED_FIELD,
    store: {
      ...OPTIONAL_CLOSED_ENUM_FIELD,
      values: ["available", "unavailable"],
    },
    ...JOURNEY_ERROR_FIELDS,
  },
  lifecycle: "state",
  diagnosticWhen: [{ field: "store", values: ["unavailable"] }],
  failureClasses: ["git-journey-readiness"],
  proofIds: ["git.journey-readiness.refreshed.emitted-line"],
});

const JOURNEY_OUTCOME_RECORDED_OPERATION = defineActivityLogOperation({
  ...GIT_JOURNEY_OPERATION_BASE,
  op: "git.journey-outcome.recorded",
  emitter: "gitDelivery/journeyRoutes.recordJourneyOutcome",
  fields: {
    runId: JOURNEY_RUN_ID_FIELD,
    state: {
      ...REQUIRED_CLOSED_ENUM_FIELD,
      values: JOURNEY_OUTCOME_STATES,
    },
    reason: {
      ...REQUIRED_CLOSED_ENUM_FIELD,
      values: JOURNEY_OUTCOME_REASONS,
    },
    recorded: JOURNEY_RECORDED_FIELD,
    store: {
      ...OPTIONAL_CLOSED_ENUM_FIELD,
      values: ["unavailable"],
    },
  },
  lifecycle: "end",
  failureClasses: ["git-journey-outcome-persistence"],
  proofIds: ["git.journey-outcome.recorded.emitted-line"],
});

// ─── Error envelope ─────────────────────────────────────────────────────────────────────────────

type GitDeliveryJourneyErrorCode =
  "GIT_DELIVERY_JOURNEY_BAD_REQUEST" | "GIT_DELIVERY_JOURNEY_PAYLOAD_TOO_LARGE";

const SAFE_MESSAGES: Readonly<Record<GitDeliveryJourneyErrorCode, string>> = {
  GIT_DELIVERY_JOURNEY_BAD_REQUEST: "The request body is not a valid journey observation request.",
  GIT_DELIVERY_JOURNEY_PAYLOAD_TOO_LARGE:
    "The journey observation request exceeds the maximum size.",
};

function errResult(status: number, code: GitDeliveryJourneyErrorCode): RouteResult {
  return { status, body: { error: { code, message: SAFE_MESSAGES[code] } } };
}

// ─── Request parsing ────────────────────────────────────────────────────────────────────────────

const TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(["schemaVersion", "runId"]);
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

function parseRunId(value: unknown): string | undefined {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, TOP_LEVEL_KEYS)) return undefined;
  if (value.schemaVersion !== "1") return undefined;
  const { runId } = value;
  return typeof runId === "string" && RUN_ID_PATTERN.test(runId) ? runId : undefined;
}

function unavailableResult(
  reason: Extract<JourneyObservationResult, { status: "unavailable" }>["reason"],
): RouteResult {
  return {
    status: 200,
    body: { status: "unavailable", reason } satisfies JourneyObservationResult,
  };
}

// ─── Description-status read (#3389 AC9) ───────────────────────────────────────────────────────

/** The repository a run delivered to, with the digest that also names its server. */
type JourneyRepository = Pick<
  ConfirmedDraftDeliveryRecord["binding"],
  "repository" | "remoteDigest"
>;

/**
 * Reads the current PR-description status through the existing receipt store read hook. Never
 * generates, refines or applies a description — a missing or unreadable receipt is a closed
 * "unavailable" fact (mapped to JourneyOutcome's own "description-unavailable" reason), never a
 * fabricated current state.
 */
function readDescriptionStatus(
  deps: UiHandlerDeps,
  workspace: WorkspaceInfo,
  { repository, remoteDigest }: JourneyRepository,
  prNumber: number,
  correlationId: string,
  stillAuthorized: () => boolean,
): PrDescriptionApplicationStatus | null {
  const store = createPrDescriptionReceiptStore({
    evidenceStore: deps.evidenceStore,
    // Inlined rather than importing `redactEvidenceString` from `../deps.js`: `deps.ts` composes
    // nearly every server subsystem, and pulling any real (non-type) binding from it into a
    // `gitDelivery/*Routes.ts` module reintroduces the exact ESM load-order cycle `routes.ts`
    // already breaks by importing every route group as a TYPE-ONLY dependency of `deps.js`. The
    // guard below is the whole of `redactEvidenceString`'s body.
    redact: (value: string): string => {
      const redacted = deps.redactor(value);
      if (typeof redacted !== "string")
        throw new TypeError("Evidence redactor returned a non-string value.");
      return redacted;
    },
  });
  const context: PrDescriptionContext = {
    workspace,
    repository,
    remoteDigest,
    prNumber,
    accessScope: {},
    // A read-only lookup mints no authority of its own; this digest only satisfies the receipt
    // store's shape guard (a valid 64-hex string) and is never compared against a real authority.
    authorityDigest: sha256Hex(
      canonicalise({ domain: "keiko-journey-description-read-v1", repository, prNumber }),
    ),
    correlationId,
    stillAuthorized,
  };
  const read = store.readStatus(context);
  return read.ok && read.status !== undefined ? read.status : null;
}

// ─── Options (test-only override seam, mirrors GitDeliveryPrRouteOptions) ─────────────────────

export interface GitDeliveryJourneyRouteOptions {
  readonly reader?: JourneyObservationOptions["reader"];
  readonly readiness?: JourneyObservationOptions["readiness"];
  /**
   * Test-only override seam for the run-independent CI reader the readiness resolution uses to
   * renew CI facts once the coding run has settled to `succeeded` (mirrors `reader` above).
   * Production composition never sets this — it defaults to `createProductionJourneyCiReader`. A
   * caller that wants to exercise the fresh-read-then-fallback logic under test (rather than
   * bypassing it entirely via the `readiness` override above) supplies a deterministic
   * `GitCiProviderReader` here, without a live network/`gh` call.
   */
  readonly ciReader?: (context: JourneyObservationContext) => GitCiProviderReader | undefined;
  readonly description?: JourneyObservationOptions["description"];
  /**
   * Test-only seam for the description service the aged-status re-observation below resolves
   * (mirrors `PrDescriptionRouteOptions.serviceFactory`). Production composition never sets this.
   */
  readonly prDescription?: PrDescriptionRouteOptions;
  /**
   * Durable CAS projection (#3389 AC6). Test-only override seam; production composition never sets
   * this — it defaults to `deps.codingRuntimeSnapshotStore.journeyOutcomes`, the SQLite-backed
   * `createGitJourneyOutcomeStore` (journeyOutcome.ts) exposed on the live, durable
   * `coding_runtime_snapshots` database the same way `ciReadiness`/`ciRepairBudget` already are.
   * That makes the route's CAS write durable across a process restart, not merely at the store's
   * own unit level.
   */
  readonly outcomes?: GitJourneyOutcomeStore;
}

/** Production default: the durable projection on the live snapshot store, when one is wired. */
function outcomesFor(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
): GitJourneyOutcomeStore | undefined {
  return options.outcomes ?? deps.codingRuntimeSnapshotStore?.journeyOutcomes;
}

// `../coding-runtime/productionDraftDeliveryDependencies.js` is loaded lazily (never as a top-level
// value import) because `deps.ts` — a real dependency of that module — composes nearly every server
// subsystem, and a `gitDelivery/*Routes.ts` module pulling it in as a static import reintroduces an
// ESM load-order cycle with `routes.ts` (which imports every route group, this one included, before
// any of them has finished initializing). A dynamic import resolves after module graph load has
// settled, so it carries no such ordering risk; Node caches the module after the first call.
interface DraftDeliveryReaderModule {
  readonly createProductionJourneyReader: typeof ProductionJourneyReaderFn;
  readonly createProductionJourneyCiReader: typeof ProductionJourneyCiReaderFn;
  readonly resolveJourneyDescriptionCheckoutRoots: typeof ResolveJourneyDescriptionCheckoutRootsFn;
}
let draftDeliveryReaderModule: Promise<DraftDeliveryReaderModule> | undefined;
function loadDraftDeliveryReaderModule(): Promise<DraftDeliveryReaderModule> {
  draftDeliveryReaderModule ??= import("../coding-runtime/productionDraftDeliveryDependencies.js");
  return draftDeliveryReaderModule;
}

/** The registered checkout a journey reads through, and the repository that was delivered. */
interface DeliveredRepository {
  readonly repositoryId: string;
  readonly repositoryDigest: string;
}

function readerFor(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
  delivered: DeliveredRepository,
  createReader: typeof ProductionJourneyReaderFn,
): JourneyObservationOptions["reader"] {
  return (
    options.reader ??
    ((context): ReturnType<typeof ProductionJourneyReaderFn> =>
      createReader(deps, {
        ...delivered,
        correlationId: context.correlationId,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      }))
  );
}

// ─── Readiness renewal (defect: the persisted CI readiness snapshot is written only by the run's
// own in-run CI tool call and expires 60s later, so it can never be renewed once the run has
// settled to `succeeded` and a human reaches the issue-handoff stage). Mirrors the composition
// `prMarkReadyExecution.ts` already uses after a mark-ready transition: a run-independent CI read,
// `produceCiReadinessSnapshot`, then a best-effort durable write through
// `recordPostDeliveryObservation` — but the freshly observed snapshot is always the value this
// observation uses, whether or not the durable write is admitted (e.g. the PR is still a draft; see
// `codingRuntimeCiReadinessStore.ts`'s `postDeliverySubjectMatches`, which durably records a
// post-delivery observation only once the PR is no longer a draft). Falls back to the existing
// cached snapshot ONLY when the fresh read itself fails or is unavailable — never fabricating
// readiness and never widening authority; a genuinely stale or not-ready state still blocks. ───

function ciReaderFor(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
  delivered: DeliveredRepository,
  createCiReader: typeof ProductionJourneyCiReaderFn,
): (context: JourneyObservationContext) => GitCiProviderReader | undefined {
  return (
    options.ciReader ??
    ((context): ReturnType<typeof ProductionJourneyCiReaderFn> =>
      createCiReader(deps, {
        ...delivered,
        correlationId: context.correlationId,
        ...(context.signal === undefined ? {} : { signal: context.signal }),
      }))
  );
}

function journeyCiTarget(draft: ConfirmedDraftDeliveryRecord): {
  readonly ownerAndRepo: string;
  readonly prExternalId: string;
  readonly baseBranchName: string;
  readonly headSha: string;
} {
  return {
    ownerAndRepo: draft.binding.repository,
    // The provider read matches the pull request by NUMBER: `revisionMatches` in
    // `keiko-tools/git-ci-facts.ts` compares `identity.number === Number(target.prExternalId)`.
    // The record's `externalId` is the provider's opaque node id, which coerces to NaN and makes
    // every read report `revision-changed`; the mark-ready path passes the number for the same
    // reason (`isPrNumberString` guards its own command).
    prExternalId: String(draft.pullRequest.number),
    baseBranchName: draft.binding.baseRef,
    headSha: draft.binding.headSha,
  };
}

/** Best-effort durable write (#3389 AC6 continuity): the returned fresh snapshot is used for THIS
 * observation regardless of whether the write is admitted — see the module comment above. */
function persistJourneyReadiness(
  deps: UiHandlerDeps,
  runId: string,
  correlationId: string,
  snapshot: ReadinessSnapshot,
): void {
  const store = deps.codingRuntimeSnapshotStore?.ciReadiness;
  const recorded = store?.recordPostDeliveryObservation(runId, snapshot) ?? false;
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      JOURNEY_READINESS_REFRESHED_OPERATION,
      { correlationId },
      {
        runId,
        state: snapshot.state,
        reason: "observed",
        readinessReason: snapshot.reason,
        recorded,
        store: store === undefined ? "unavailable" : "available",
      },
    ),
  );
}

function logJourneyReadinessFallback(
  deps: UiHandlerDeps,
  correlationId: string,
  runId: string,
  reason: "reader-unavailable" | "not-observed" | "read-failed",
  observationReason?: GitDeliveryObservationFailureReason,
  error?: unknown,
): void {
  const detail = error === undefined ? undefined : describeError(error);
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      JOURNEY_READINESS_REFRESHED_OPERATION,
      {
        correlationId,
        level: "warn",
        errorKind: error === undefined ? "unavailable" : "internal",
      },
      {
        runId,
        recorded: false,
        reason,
        ...(observationReason === undefined ? {} : { readinessReason: observationReason }),
        ...(detail === undefined
          ? {}
          : {
              failureKind: detail.errorClass,
              errorClass: detail.errorClass,
              ...(detail.code === undefined ? {} : { code: detail.code }),
              ...(detail.frames === undefined ? {} : { frames: detail.frames }),
              ...(detail.causeChain === undefined ? {} : { causeChain: detail.causeChain }),
            }),
      },
    ),
  );
}

/** Why a renewal did not produce a snapshot. The provider's own failure reason is carried through
 * verbatim: collapsing "no reader was available" and "the read reported X" into one word hides the
 * only fact that tells an operator which of the two happened. */
type JourneyReadinessRenewal =
  | { readonly kind: "observed"; readonly snapshot: ReadinessSnapshot }
  | { readonly kind: "reader-unavailable" }
  | { readonly kind: "not-observed"; readonly reason: GitDeliveryObservationFailureReason };

async function freshJourneyReadiness(
  deps: UiHandlerDeps,
  draft: ConfirmedDraftDeliveryRecord,
  context: JourneyObservationContext,
  resolveCiReader: (context: JourneyObservationContext) => GitCiProviderReader | undefined,
): Promise<JourneyReadinessRenewal> {
  const reader = resolveCiReader(context);
  if (reader === undefined) return { kind: "reader-unavailable" };
  const facts = await reader.readFacts(journeyCiTarget(draft));
  if (facts.status !== "observed") {
    return { kind: "not-observed", reason: facts.failure.reason };
  }
  const { snapshot } = produceCiReadinessSnapshot(draft, facts, Date.now());
  persistJourneyReadiness(deps, draft.binding.runId, context.correlationId, snapshot);
  memoizeJourneyReadiness(deps, draft.binding.runId, snapshot);
  return { kind: "observed", snapshot };
}

// The durable store deliberately declines a post-delivery observation while the pull request is
// still a draft (`codingRuntimeCiReadinessStore.ts`), which is exactly the handoff phase this route
// serves — so without a process-local tier every poll of the handoff card would spend a fresh
// provider read (several `gh` calls each, every few seconds) to reproduce a snapshot that is still
// inside its own 60s TTL. Bounded and keyed per deps like `prDescriptionRoutes.ts`'s service cache,
// so it cannot outlive the composition or grow without limit. It is a cache of an OBSERVED value,
// never a substitute for one: nothing is served from it once the TTL has elapsed.
const MAX_MEMOIZED_READINESS = 64;
let readinessMemos = new WeakMap<UiHandlerDeps, Map<string, ReadinessSnapshot>>();

function readinessMemoFor(deps: UiHandlerDeps): Map<string, ReadinessSnapshot> {
  const existing = readinessMemos.get(deps);
  if (existing !== undefined) return existing;
  const created = new Map<string, ReadinessSnapshot>();
  readinessMemos.set(deps, created);
  return created;
}

function memoizeJourneyReadiness(
  deps: UiHandlerDeps,
  runId: string,
  snapshot: ReadinessSnapshot,
): void {
  const memo = readinessMemoFor(deps);
  memo.set(runId, snapshot);
  while (memo.size > MAX_MEMOIZED_READINESS) {
    const oldest = memo.keys().next().value;
    if (oldest === undefined) break;
    memo.delete(oldest);
  }
}

/** Test-only: drops the process-local readiness memo so one test file's fresh snapshot can never
 * satisfy another's expectation of a fresh provider read. */
export function clearJourneyReadinessMemo(): void {
  readinessMemos = new WeakMap();
}

/** A snapshot still inside its own TTL, observed for the run and head this observation is about, is
 * the answer — re-reading the provider would spend an API call to reproduce a value that is by
 * definition still current. Anything else — expired, or observed for a different run or head —
 * falls through to a fresh read, so the renewal this route owns still happens the moment the
 * evidence stops being current. */
function reusableJourneyReadiness(
  deps: UiHandlerDeps,
  draft: ConfirmedDraftDeliveryRecord,
  cached: ReadinessSnapshot | undefined,
  now: number,
): ReadinessSnapshot | undefined {
  const binding = draft.binding;
  const current = (candidate: ReadinessSnapshot | undefined): boolean =>
    candidate !== undefined &&
    journeyEvidenceFresh(candidate, now) &&
    candidate.runId === binding.runId &&
    candidate.headSha === binding.headSha;
  const memoized = readinessMemoFor(deps).get(binding.runId);
  if (current(memoized)) return memoized;
  return current(cached) ? cached : undefined;
}

async function refreshJourneyReadiness(
  deps: UiHandlerDeps,
  draft: ConfirmedDraftDeliveryRecord,
  cached: ReadinessSnapshot | undefined,
  context: JourneyObservationContext,
  resolveCiReader: (context: JourneyObservationContext) => GitCiProviderReader | undefined,
): Promise<ReadinessSnapshot | null> {
  const reusable = reusableJourneyReadiness(deps, draft, cached, Date.now());
  if (reusable !== undefined) return reusable;
  const runId = draft.binding.runId;
  try {
    const fresh = await freshJourneyReadiness(deps, draft, context, resolveCiReader);
    if (fresh.kind === "observed") return fresh.snapshot;
    if (fresh.kind === "reader-unavailable") {
      logJourneyReadinessFallback(deps, context.correlationId, runId, "reader-unavailable");
    } else {
      logJourneyReadinessFallback(deps, context.correlationId, runId, "not-observed", fresh.reason);
    }
  } catch (error) {
    logJourneyReadinessFallback(
      deps,
      context.correlationId,
      runId,
      "read-failed",
      undefined,
      error,
    );
  }
  return cached ?? null;
}

function readinessFor(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
  repositoryId: string,
  draft: ConfirmedDraftDeliveryRecord,
  cached: ReadinessSnapshot | undefined,
  createCiReader: typeof ProductionJourneyCiReaderFn,
): JourneyObservationOptions["readiness"] {
  if (options.readiness !== undefined) return options.readiness;
  const resolveCiReader = ciReaderFor(
    deps,
    options,
    { repositoryId, repositoryDigest: draft.binding.remoteDigest },
    createCiReader,
  );
  return (context): Promise<ReadinessSnapshot | null> =>
    refreshJourneyReadiness(deps, draft, cached, context, resolveCiReader);
}

function descriptionFor(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
  repositoryId: string,
  delivered: JourneyRepository,
  prNumber: number,
  resolveCheckoutRoots: typeof ResolveJourneyDescriptionCheckoutRootsFn,
): JourneyObservationOptions["description"] {
  if (options.description !== undefined) return options.description;
  return async (context): Promise<PrDescriptionApplicationStatus | null> => {
    // Tries every local checkout that could hold this repository's receipt (#3389 AC9 correction,
    // epic #3384 issue-to-PR), not only the durable, run-independent registered project: a
    // worktree-isolated run's description apply is scoped to its OWN managed worktree, a different
    // local root than the one `repositoryId` (captured from the original repository) resolves to.
    // Read-only and safe to try in order — a wrong candidate can only ever come back "not found",
    // never a fabricated or foreign status (see `resolveJourneyDescriptionCheckoutRoots`).
    for (const root of resolveCheckoutRoots(deps, repositoryId)) {
      const workspace = contentFreeWorkspaceFor(root);
      const status = readDescriptionStatus(
        deps,
        workspace,
        delivered,
        prNumber,
        context.correlationId,
        context.stillAuthorized,
      );
      if (status === null) continue;
      if (!agedAppliedDescription(status, Date.now())) return status;
      // #3390: an APPLIED status whose observation window has lapsed is re-observed, exactly as
      // the readiness above renews its own facts -- never reported as `description-stale` merely
      // because a minute has passed. The observation window bounds how long a READ of the remote
      // body may be trusted (ADR-0174 D4); it says nothing about whether the description is still
      // applied, which only a fresh read can answer. Rehearsal run-13 blocked here 60 s after the
      // post-ready reconcile with the body unchanged. Admission is the same per-checkout reader
      // grant this refresh itself runs under; a refused re-observation keeps the aged status.
      const reobserved = await reconcileDescriptionStatusAsReader(
        deps,
        workspace,
        { ownerAndRepo: delivered.repository, remoteDigest: delivered.remoteDigest, prNumber },
        context.correlationId,
        options.prDescription ?? {},
      );
      return reobserved ?? status;
    }
    return null;
  };
}

/** An applied description whose last observation is older than the contract's trust window. */
function agedAppliedDescription(status: PrDescriptionApplicationStatus, now: number): boolean {
  return APPLIED_PR_DESCRIPTION_STATES.has(status.state) && !journeyEvidenceFresh(status, now);
}

/**
 * CAS write into the durable projection (#3389 AC6), body-free logged so a support timeline can
 * tell a genuinely recorded outcome from one rejected as stale without ever carrying the outcome's
 * own content. `outcomes` is only absent when no `codingRuntimeSnapshotStore` is wired at all (see
 * `outcomesFor`); an absent store never fails the request — the observation still reports its
 * result, it is just not made durable.
 */
function recordJourneyOutcome(
  deps: UiHandlerDeps,
  outcomes: GitJourneyOutcomeStore | undefined,
  correlationId: string,
  outcome: JourneyOutcome,
): boolean {
  if (outcomes === undefined) {
    (deps.activityLog ?? processServerLogSink()).write(
      activityLogEvent(
        JOURNEY_OUTCOME_RECORDED_OPERATION,
        { correlationId, level: "warn", errorKind: "unavailable" },
        {
          runId: outcome.binding.runId,
          state: outcome.state,
          reason: outcome.reason,
          recorded: false,
          store: "unavailable",
        },
      ),
    );
    return false;
  }
  const recorded = outcomes.record(outcome);
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      JOURNEY_OUTCOME_RECORDED_OPERATION,
      {
        correlationId,
        ...(recorded ? {} : { level: "warn", errorKind: "conflict" }),
      },
      {
        runId: outcome.binding.runId,
        state: outcome.state,
        reason: outcome.reason,
        recorded,
      },
    ),
  );
  return recorded;
}

// ─── Handler ────────────────────────────────────────────────────────────────────────────────────

type ConfirmedDraftDeliveryRecord = IssueBoundDraftDeliveryRecord & {
  readonly pullRequest: NonNullable<IssueBoundDraftDeliveryRecord["pullRequest"]>;
};

function journeyContext(
  draft: ConfirmedDraftDeliveryRecord,
  correlationId: string,
  reader: JourneyObservationOptions["reader"],
): JourneyObservationContext {
  const context: JourneyObservationContext = {
    draft,
    accessScope: {},
    correlationId,
    stillAuthorized: (): boolean => reader(context) !== undefined,
  };
  return context;
}

function buildJourneyObservationOptions(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
  repositoryId: string,
  draft: ConfirmedDraftDeliveryRecord,
  ciReadiness: ReadinessSnapshot | undefined,
  correlationId: string,
  draftDelivery: DraftDeliveryReaderModule,
): JourneyObservationOptions {
  const reader = readerFor(
    deps,
    options,
    { repositoryId, repositoryDigest: draft.binding.remoteDigest },
    draftDelivery.createProductionJourneyReader,
  );
  const context = journeyContext(draft, correlationId, reader);
  return {
    context: () => context,
    reader,
    readiness: readinessFor(
      deps,
      options,
      repositoryId,
      draft,
      ciReadiness,
      draftDelivery.createProductionJourneyCiReader,
    ),
    description: descriptionFor(
      deps,
      options,
      repositoryId,
      draft.binding,
      draft.pullRequest.number,
      draftDelivery.resolveJourneyDescriptionCheckoutRoots,
    ),
    recordOutcome: (observeContext, outcome): boolean =>
      recordJourneyOutcome(deps, outcomesFor(deps, options), observeContext.correlationId, outcome),
    ...(deps.activityLog === undefined ? {} : { activityLog: deps.activityLog }),
  };
}

interface ConfirmedJourneySubject {
  readonly draft: ConfirmedDraftDeliveryRecord;
  readonly repositoryId: string;
  readonly ciReadiness: ReadinessSnapshot | undefined;
}

/** The persisted, run-independent facts a journey observation needs: the confirmed accepted draft
 * PR and the checkout identity to admit reads against — read straight from the durable
 * `coding_runtime_snapshots` row, so this resolves the same after the originating run terminates. */
function confirmedJourneySubject(
  deps: UiHandlerDeps,
  runId: string,
): ConfirmedJourneySubject | undefined {
  const snapshot = deps.resolveCodingRun?.(runId)?.record;
  const draft = snapshot?.draftDelivery;
  const issueBinding = snapshot?.issueBinding;
  if (
    snapshot === undefined ||
    draft?.pullRequest === undefined ||
    issueBinding === undefined ||
    !isIssueBoundDraftDeliveryRecord(draft)
  ) {
    return undefined;
  }
  return {
    draft: draft as ConfirmedDraftDeliveryRecord,
    repositoryId: issueBinding.repositoryId,
    ciReadiness: snapshot.ciReadiness,
  };
}

// Owner audit finding b2-9: `JourneyObservationController` is built fresh per request (its
// per-request `correlationId`/CI-readiness snapshot legitimately differ call to call, so a single
// long-lived instance with frozen `options` cannot serve every request correctly), so the
// controller's own `this.active` in-flight guard can never see two overlapping calls for the same
// run and never fires in production. This module-scoped map is the per-run mutex
// `productionCiObservationRuntime.ts` gets from binding one persistent object per accepted run
// (there, the CI observation service itself IS long-lived); enforced here at the route layer,
// keyed by the same runId the controller's draft binding is scoped to, a double-click or retried
// refresh for one run never dispatches two concurrent provider observations.
//
// A refresh that lands while one runs for the same run joins it and answers with its result
// (PR #3625). The Coding Workbench card starts its own first observation the moment a confirmed
// draft pull request appears; a click during it used to be answered `observation-in-flight`, so the
// clicked refresh observed nothing, and the card, whose newest request wins, dropped the running
// read's result as well. The entry keeps the running observation's request correlation: its reads
// and outcome are logged under it, and a joined line names it as the parent (PR #3625 review).
interface ActiveJourneyObservation {
  readonly correlationId: string;
  readonly result: Promise<RouteResult>;
}
const activeJourneyRefreshes = new WeakMap<UiHandlerDeps, Map<string, ActiveJourneyObservation>>();

function journeyRefreshesFor(deps: UiHandlerDeps): Map<string, ActiveJourneyObservation> {
  const graph = depsRoot(deps);
  const existing = activeJourneyRefreshes.get(graph);
  if (existing !== undefined) return existing;
  const created = new Map<string, ActiveJourneyObservation>();
  activeJourneyRefreshes.set(graph, created);
  return created;
}

// Owner audit finding b3-20: a request that never reaches the controller (an unbound run) still ran
// an operation and must leave a body-free activity-log line, on the observation op the controller
// itself uses for every other terminal phase — never a silent early return.
function logJourneyRefreshUnavailable(
  deps: UiHandlerDeps,
  correlationId: string,
  runId: string,
): void {
  logJourneyObservationActivity(
    deps.activityLog ?? processServerLogSink(),
    correlationId,
    { phase: "unavailable", runId, reason: "draft-unavailable" },
    { errorKind: "unavailable" },
  );
}

// The joining request's own line: it dispatched nothing and answers with the running observation's
// result, so the line names that observation's correlation as its parent.
function logJourneyRefreshJoined(
  deps: UiHandlerDeps,
  correlationId: string,
  runId: string,
  observation: ActiveJourneyObservation,
): void {
  logJourneyObservationActivity(
    deps.activityLog ?? processServerLogSink(),
    correlationId,
    { phase: "joined", runId },
    undefined,
    observation.correlationId === correlationId
      ? undefined
      : { parentCorrelationId: observation.correlationId },
  );
}

async function observeJourney(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
  runId: string,
  correlationId: string,
  subject: ConfirmedJourneySubject,
): Promise<RouteResult> {
  const refreshes = journeyRefreshesFor(deps);
  const observation: ActiveJourneyObservation = {
    correlationId,
    result: observeJourneyOnce(deps, options, correlationId, subject),
  };
  refreshes.set(runId, observation);
  try {
    return await observation.result;
  } finally {
    if (refreshes.get(runId) === observation) refreshes.delete(runId);
  }
}

async function observeJourneyOnce(
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
  correlationId: string,
  subject: ConfirmedJourneySubject,
): Promise<RouteResult> {
  const draftDelivery = await loadDraftDeliveryReaderModule();
  const observationOptions = buildJourneyObservationOptions(
    deps,
    options,
    subject.repositoryId,
    subject.draft,
    subject.ciReadiness,
    correlationId,
    draftDelivery,
  );
  const result = await new JourneyObservationController(observationOptions).observe();
  return { status: 200, body: result };
}

async function handleJourneyRefresh(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  options: GitDeliveryJourneyRouteOptions,
): Promise<RouteResult> {
  const parsed = await readParsedGitDeliveryBody(
    ctx.req,
    () => errResult(413, "GIT_DELIVERY_JOURNEY_PAYLOAD_TOO_LARGE"),
    () => errResult(400, "GIT_DELIVERY_JOURNEY_BAD_REQUEST"),
  );
  if (!parsed.ok) return parsed.result;
  const runId = parseRunId(parsed.value);
  if (runId === undefined) return errResult(400, "GIT_DELIVERY_JOURNEY_BAD_REQUEST");
  const correlationId = ctx.correlationId ?? UNKNOWN_CORRELATION_ID;

  const subject = confirmedJourneySubject(deps, runId);
  if (subject === undefined) {
    logJourneyRefreshUnavailable(deps, correlationId, runId);
    return unavailableResult("draft-unavailable");
  }
  const running = journeyRefreshesFor(deps).get(runId);
  if (running !== undefined) {
    logJourneyRefreshJoined(deps, correlationId, runId, running);
    return running.result;
  }
  return observeJourney(deps, options, runId, correlationId, subject);
}

// ─── Route group ────────────────────────────────────────────────────────────────────────────────

const createHandleJourneyRefresh = (
  options: GitDeliveryJourneyRouteOptions,
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  return (ctx, deps) => handleJourneyRefresh(ctx, deps, options);
};

export const createGitDeliveryJourneyRouteGroup = (
  options: GitDeliveryJourneyRouteOptions = {},
): readonly HumanRouteTableEntry[] => [
  {
    method: "POST",
    pattern: "/api/git-delivery/journey/refresh",
    handler: createHandleJourneyRefresh(options),
  },
];

export const GIT_DELIVERY_JOURNEY_ROUTE_GROUP: readonly HumanRouteTableEntry[] =
  createGitDeliveryJourneyRouteGroup();
