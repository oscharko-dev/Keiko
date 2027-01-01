// Public, content-free lifecycle boundary for the Coding Workbench runtime.
// POST CSRF and JSON content-type enforcement is centralized in server.ts.

import { askWindowsPowerShellAgain } from "@oscharko-dev/keiko-security";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  CODING_SESSION_READ_FAILURE_CODES,
  CODING_WORKBENCH_SLOT_HOLDS,
  type CodingWorkbenchRuntimeGitOutcome,
  type CodingWorkbenchSlotHold,
  type CodingWorkbenchUnprotectedReason,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  isSessionReadFailureCode,
  type SessionReadFailureCode,
} from "./opencodeReadinessFailure.js";
import type {
  CodingWorkbenchIssueBindingFailure,
  CodingWorkbenchMode,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchRevertRefusalReason,
  CodingWorkbenchRetryWidenedField,
  CodingWorkbenchRuntimeStartFailureCode,
  CodingWorkbenchRuntimeQuestionsChannelPayload,
  CodingWorkbenchRuntimeReadiness,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStateName,
  CodingWorkbenchScheduleControlResponse,
  CodingWorkbenchSchedulesResponse,
} from "@oscharko-dev/keiko-contracts";
import {
  isCodingWorkbenchScheduleAction,
  isCodingWorkbenchScheduleId,
  isCodingWorkbenchTaskIdForSchedules,
  parseCodingWorkbenchScheduleControlRequest,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-schedules";
import { CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { resolveEffectiveCodingWorkbenchMode } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  CODING_WORKBENCH_PROMPT_REQUEST_MAX_BYTES,
  isCodingWorkbenchRuntimeRequestId,
  lastAllowedCodingRunMode,
  parseCodingWorkbenchRuntimeReadinessRequest,
  unpairedCodingWorkbenchRunMemoriesChannelPayload,
  unpairedCodingWorkbenchRuntimeCommandsChannelPayload,
  unpairedCodingWorkbenchRuntimeInboxChannelPayload,
  unpairedCodingWorkbenchRuntimeRevertChannelPayload,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { codingUndoUnavailable, publicRevertState } from "./codingRuntimeRevert.js";
import { unpairedCodingWorkbenchRuntimeApprovalReviewChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { unpairedCodingWorkbenchRuntimeQuestionsChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-questions";
import { unpairedCodingWorkbenchRuntimeMcpChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { unpairedCodingWorkbenchRuntimeSkillsChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-skill-discovery";
import { unpairedCodingWorkbenchRuntimeResearchChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-research";
import {
  activityLogEvent,
  defineActivityLogOperation,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  RequestBodyTooLargeError,
  readBoundedRequestBody,
  readJsonRequestBodyOutcome,
  type JsonRequestBodyOutcome,
} from "../bounded-request-body.js";
import {
  beginAppSessionAdmission,
  resolveAppSessionReadAuthority,
} from "../coding-app-session/appSessionReadAuthority.js";
import { holdAppSessionForCodingRun } from "../coding-app-session/codingRunSessionLease.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { productionOpenCodeToolProfile, type UiHandlerDeps } from "../deps.js";
import { processServerLogSink } from "../process-log-sink.js";
import {
  errorBody,
  STREAMING,
  type HandlerOutcome,
  type RouteContext,
  type HumanRouteTableEntry,
  type RouteResult,
} from "../routes.js";
import { startSseHeartbeat, openSseResponse } from "../sse.js";
import { markSseStreamServerErrored, writeSseFrame } from "../sse-write.js";
import type { CodingRunEvents, CodingRunHost, CodingRunOperations } from "./codingRunHost.js";
import type {
  CodingRuntimeEventHubSubscriber,
  CodingRuntimeEventHubSubscribeResult,
} from "./codingRuntimeEventHub.js";
import type {
  CodingRuntimeAdmissionAuthority,
  CodingRuntimeStartResult,
} from "./codingRuntimeOrchestratorTypes.js";
import type { ScheduleControlReason } from "./codingScheduledWakes.js";
import {
  openCodeSelectableAgents,
  runtimeServesMappedKnowledge,
  runtimeServesPods,
} from "./opencodeAgents.js";
import { unguardedStartReason } from "./unguardedRunChoice.js";
import { openCodePromptInputs } from "./opencodePromptInputs.js";

const MAX_BODY_BYTES = 64 * 1024;

type RuntimeMutationRefusalReason =
  CodingWorkbenchRuntimeStartFailureCode | "payload-too-large" | "start-abandoned";

// Every state-changing coding-runtime route the `mutation()` funnel below serves. Named after the
// route it backs so a log line names exactly which mutation was refused.
const RUNTIME_MUTATION_OPERATIONS = [
  "start",
  "approval",
  "stop",
  "takeover",
  "retry",
  "pause",
  "resume",
  "research-revoke",
  "follow-up",
  "revert",
  "inbox",
  "answer",
  "reject",
  "mcp-authorization",
] as const;

type RuntimeMutationOperationName = (typeof RUNTIME_MUTATION_OPERATIONS)[number];

const RUNTIME_REFUSAL_REASONS = [
  "runtime-unavailable",
  "active-run-conflict",
  "invalid-intent",
  "approval-activation-failed",
  "authority-resolution-failed",
  "authority-expired",
  "authority-replayed",
  "task-drift",
  "workspace-drift",
  "project-drift",
  "branch-drift",
  "scope-drift",
  "budget-drift",
  "authority-budget-exceeded",
  "source-drift",
  "runtime-failed",
  "native-memory-bound",
  "native-process-bound",
  "native-resource-monitor-unavailable",
  "revoked",
  "recovery-required",
  "replay-cap-exhausted",
  "issue-context-unavailable",
  "question-answer-rejected",
  "delivery-not-evidenced",
  "verification-not-evidenced",
  "model-unavailable",
  "workspace-unqualified",
  "workspace-selection-mismatch",
  "expected-workspace-missing",
  "workspace-location-unsupported",
  "workspace-volume-unsupported",
  "unprotected-choice-required",
  "git-unavailable",
  "knowledge-pod-unavailable",
  "pod-runtime-unsupported",
  "jira-pod-unavailable",
  "github-pod-unavailable",
  "mcp-runtime-unsupported",
  "mcp-server-name-reserved",
  "mcp-server-unavailable",
  "retry-selection-widened",
  "retry-predecessor-unreadable",
  "retry-binding-changed",
  "start-abandoned",
  "prompt-allowance-exhausted",
  "envelope-duration-exhausted",
  "output-exhausted-repeated",
  "output-limit-reached",
  "provider-unavailable",
  "model-turn-failed",
  "edits-blocked",
  "edit-retries-exhausted",
  "runtime-supervisor-grants-acl",
  "runtime-supervisor-grants-directory",
  "runtime-supervisor-grants-capability",
  "runtime-supervisor-gateway-connect",
  "runtime-supervisor-gateway-admit",
  "runtime-supervisor-no-desktop",
  "runtime-supervisor-image-path",
  "runtime-supervisor-refused",
  "runtime-path-lookup-denied",
  "session-read-failed",
  "payload-too-large",
] as const satisfies readonly (
  Exclude<RuntimeMutationRefusalReason, SessionReadFailureCode> | "session-read-failed"
)[];

const CODING_RUNTIME_OPERATION_REFUSED_BASE = {
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.operation.refused",
  category: "process",
  owner: "keiko-server",
  emitter: "coding-runtime.codingRuntimeRoutes.logRuntimeOperationRefusal",
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-runtime-operation-refusal"],
  proofIds: ["coding-runtime.operation.refused.emitted-line"],
  releaseImpact: "patch",
} as const;

const CODING_RUNTIME_OPERATION_REFUSED_FIELDS = {
  operation: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: RUNTIME_MUTATION_OPERATIONS,
  },
  reason: {
    type: "string",
    dataClass: "closed-enum",
    required: true,
    values: RUNTIME_REFUSAL_REASONS,
  },
  slotHold: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: CODING_WORKBENCH_SLOT_HOLDS,
  },
  readFailure: {
    type: "string",
    dataClass: "closed-enum",
    required: false,
    values: CODING_SESSION_READ_FAILURE_CODES,
  },
  runId: { type: "string", dataClass: "opaque-id", required: false, maxLength: 128 },
} as const;

const CODING_RUNTIME_OPERATION_REFUSED_OPERATION = defineActivityLogOperation({
  ...CODING_RUNTIME_OPERATION_REFUSED_BASE,
  fields: {
    ...CODING_RUNTIME_OPERATION_REFUSED_FIELDS,
  },
});

const RUNTIME_REFUSAL_ERROR_KINDS: Partial<
  Readonly<Record<RuntimeMutationRefusalReason, ActivityLogErrorKind>>
> = {
  "runtime-unavailable": "unavailable",
  "session-read-timeout": "timeout",
  "session-read-unavailable": "unavailable",
  "session-read-incomplete": "unavailable",
  "session-read-invalid": "validation-failed",
  "session-read-oversized": "validation-failed",
  "start-abandoned": "cancelled",
  "issue-context-unavailable": "unavailable",
  "model-unavailable": "unavailable",
  "workspace-unqualified": "conflict",
  "workspace-selection-mismatch": "conflict",
  "expected-workspace-missing": "conflict",
  "workspace-location-unsupported": "conflict",
  "workspace-volume-unsupported": "conflict",
  "unprotected-choice-required": "conflict",
  "git-unavailable": "unavailable",
  "knowledge-pod-unavailable": "unavailable",
  "pod-runtime-unsupported": "conflict",
  "jira-pod-unavailable": "unavailable",
  "github-pod-unavailable": "unavailable",
  "mcp-runtime-unsupported": "conflict",
  "mcp-server-name-reserved": "conflict",
  "mcp-server-unavailable": "unavailable",
  "retry-selection-widened": "conflict",
  "retry-predecessor-unreadable": "conflict",
  "retry-binding-changed": "conflict",
  "active-run-conflict": "conflict",
  "recovery-required": "conflict",
  "task-drift": "conflict",
  "workspace-drift": "conflict",
  "project-drift": "conflict",
  "branch-drift": "conflict",
  "scope-drift": "conflict",
  "budget-drift": "conflict",
  "source-drift": "conflict",
  "replay-cap-exhausted": "rate-limited",
  "authority-budget-exceeded": "rate-limited",
  "prompt-allowance-exhausted": "rate-limited",
  "envelope-duration-exhausted": "timeout",
  "output-exhausted-repeated": "validation-failed",
  "output-limit-reached": "validation-failed",
  "provider-unavailable": "unavailable",
  "model-turn-failed": "validation-failed",
  "authority-resolution-failed": "authority-denied",
  "authority-expired": "authority-denied",
  "authority-replayed": "authority-denied",
  revoked: "authority-denied",
  "invalid-intent": "invalid-request",
  "question-answer-rejected": "invalid-request",
  "payload-too-large": "invalid-request",
};

function runtimeRefusalErrorKind(reason: RuntimeMutationRefusalReason): ActivityLogErrorKind {
  return RUNTIME_REFUSAL_ERROR_KINDS[reason] ?? "internal";
}

// KEIKO-0534: helper wrappers now accept the request's correlation id so 4xx/404/503 error
// bodies match manual-pod-routes.ts's convention (errorBody(code, message, ctx.correlationId)).
function unavailable(correlationId?: string): RouteResult {
  return {
    status: 503,
    body: errorBody(
      "CODING_RUNTIME_UNAVAILABLE",
      "Coding runtime is not configured for this server.",
      correlationId,
    ),
  };
}

function requireWindowRuntime(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): CodingRunHost | RouteResult {
  if (deps.codingRunHost !== undefined) return deps.codingRunHost;
  const { codingRuntimeOrchestrator, codingRuntimeEventHub } = deps;
  if (!codingRuntimeOrchestrator || !codingRuntimeEventHub) return unavailable(correlationId);
  return {
    operations: codingRuntimeOrchestrator,
    events: {
      subscribe: (runId, cursor, subscriber) =>
        codingRuntimeEventHub.subscribe(runId, cursor, subscriber),
    },
  };
}

function requireRunRuntime(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  runId: string | undefined,
): CodingRunHost | RouteResult {
  if (runId === undefined) return notFound(correlationId);
  if (deps.resolveCodingRun === undefined) return unavailable(correlationId);
  return deps.resolveCodingRun(runId)?.host ?? notFound(correlationId);
}

function isRouteResult(value: CodingRunHost | RunChannelRead | RouteResult): value is RouteResult {
  return "status" in value;
}

interface RunChannelRead {
  readonly operations: CodingRunOperations;
  readonly runId: string;
}

/**
 * The live run a read of one of its Workbench channels addresses. An unpaired caller receives the
 * channel's one constant payload BEFORE any run resolution, so no read is an existence oracle
 * (ADR-0141 D6); an unknown run is not found. Reading consumes no revision and no request id.
 */
/**
 * A passive read is one the UI polls on its own, without a person acting: it leaves the browser
 * session's inactivity unchanged, so watching a finished run never keeps a session paired past its
 * idle deadline (ADR-0141 D2, #4698 review).
 */
interface RunChannelReadOptions {
  readonly passive?: boolean;
}

async function runChannelRead(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  unpaired: () => unknown,
  options: RunChannelReadOptions = {},
): Promise<RunChannelRead | RouteResult> {
  const refresh = options.passive === true ? { refreshInactivity: false } : undefined;
  if (resolveAppSessionReadAuthority(deps, ctx.req, refresh) === undefined) {
    return { status: 200, body: unpaired() };
  }
  const runId = ctx.params.runId;
  if (runId === undefined) return notFound(ctx.correlationId);
  const required = requireRunRuntime(deps, ctx.correlationId, runId);
  if (isRouteResult(required)) return required;
  if ((await required.operations.getSnapshot(runId)) === undefined)
    return notFound(ctx.correlationId);
  return { operations: required.operations, runId };
}

// Git is asked once the run has settled: a running turn has no end state to report yet.
const SETTLED_STATES: ReadonlySet<string> = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "taken-over",
  "recovery-required",
]);

async function settledTurnGit(
  operations: CodingRunOperations,
  deps: UiHandlerDeps,
  runId: string,
): Promise<CodingWorkbenchRuntimeGitOutcome | undefined> {
  const state = (await operations.getSnapshot(runId))?.state;
  if (state === undefined || !SETTLED_STATES.has(state)) return undefined;
  return deps.codingTurnGit?.outcome(runId);
}

function runChannelProjection<Payload extends { readonly session: string }>(
  unpaired: () => Payload,
  project: (
    read: RunChannelRead,
    ctx: RouteContext,
    deps: UiHandlerDeps,
  ) => Promise<Omit<NoInfer<Payload>, "session">>,
  options: RunChannelReadOptions = {},
): (ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult> {
  return async (ctx, deps): Promise<RouteResult> => {
    const read = await runChannelRead(ctx, deps, unpaired, options);
    if (isRouteResult(read)) return read;
    const fields: Record<string, unknown> = { ...(await project(read, ctx, deps)) };
    const defined = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    );
    return { status: 200, body: { session: "active", ...defined } };
  };
}

// A start refused for a state the person can change answers 409; a malformed request 400.
const CONFLICT_START_FAILURES: ReadonlySet<CodingWorkbenchRuntimeStartFailureCode> = new Set([
  "active-run-conflict",
  ...CODING_SESSION_READ_FAILURE_CODES,
  "recovery-required",
  "model-unavailable",
  "workspace-unqualified",
  "workspace-selection-mismatch",
  "expected-workspace-missing",
  "workspace-location-unsupported",
  "workspace-volume-unsupported",
  "unprotected-choice-required",
  "git-unavailable",
  "knowledge-pod-unavailable",
  "pod-runtime-unsupported",
  "jira-pod-unavailable",
  "github-pod-unavailable",
  "mcp-runtime-unsupported",
  "mcp-server-name-reserved",
  "mcp-server-unavailable",
  "retry-selection-widened",
  "retry-predecessor-unreadable",
  "retry-binding-changed",
]);

function failureStatus(failureCode: CodingWorkbenchRuntimeStartFailureCode): number {
  if (failureCode === "authority-resolution-failed") return 403;
  return CONFLICT_START_FAILURES.has(failureCode) ? 409 : 400;
}

interface FailureDetails {
  readonly issueBindingFailure?: CodingWorkbenchIssueBindingFailure | undefined;
  readonly modelRefusalReason?: CodingWorkbenchModelRefusalReason | undefined;
  readonly widenedSelectionField?: CodingWorkbenchRetryWidenedField | undefined;
  readonly slotHold?: CodingWorkbenchSlotHold | undefined;
  readonly unprotectedReason?: CodingWorkbenchUnprotectedReason | undefined;
  readonly revertRefusalReason?: CodingWorkbenchRevertRefusalReason | undefined;
}

function failureResult(
  failureCode: CodingWorkbenchRuntimeStartFailureCode,
  correlationId?: string,
  details: FailureDetails = {},
): RouteResult {
  const {
    issueBindingFailure,
    modelRefusalReason,
    widenedSelectionField,
    slotHold,
    unprotectedReason,
    revertRefusalReason,
  } = details;
  const status = failureStatus(failureCode);
  return {
    status,
    body: {
      ...errorBody(
        `CODING_RUNTIME_${failureCode.replaceAll("-", "_").toUpperCase()}`,
        // A window opened before an upgrade shows only this sentence: it must name the next step.
        failureCode === "expected-workspace-missing"
          ? "This window is out of date. Reload this window, then start again."
          : "Runtime request was rejected.",
        correlationId,
      ),
      ...(issueBindingFailure === undefined ? {} : { issueBindingFailure }),
      ...(modelRefusalReason === undefined ? {} : { modelRefusalReason }),
      ...(slotHold === undefined ? {} : { slotHold }),
      ...(unprotectedReason === undefined ? {} : { unprotectedReason }),
      ...(widenedSelectionField === undefined ? {} : { widenedSelectionField }),
      ...(revertRefusalReason === undefined ? {} : { revertRefusalReason }),
    },
  };
}

function notFound(correlationId?: string): RouteResult {
  return {
    status: 404,
    body: errorBody("CODING_RUNTIME_RUN_NOT_FOUND", "Runtime run was not found.", correlationId),
  };
}

function refusalReason(
  result: Extract<CodingRuntimeStartResult, { readonly ok: false }>,
): RuntimeMutationRefusalReason {
  return result.startAbandoned === true ? "start-abandoned" : result.failureCode;
}

// AGENTS.md §8 rule 1 / epic #3384 defect B: a refused runtime operation (a malformed body, a
// replay-cap exhaustion, a question answer the runtime rejected, ...) used to return its 400/403
// with NOTHING in the activity log -- an operator-visible refusal an agent replaying the log could
// never reconstruct. ONE body-free warn line, closed op, from the single mutation() funnel so no
// route can forget it. `reason` is always a closed CodingWorkbenchRuntimeFailureCode value, never
// free text; `runId` is absent for the run-creating `start` mutation, which names none.
function logRuntimeOperationRefusal(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  operation: RuntimeMutationOperationName,
  runId: string | undefined,
  reason: RuntimeMutationRefusalReason,
  slotHold?: CodingWorkbenchSlotHold,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      CODING_RUNTIME_OPERATION_REFUSED_OPERATION,
      {
        level: "warn",
        correlationId: correlationId ?? UNKNOWN_CORRELATION_ID,
        errorKind: runtimeRefusalErrorKind(reason),
      },
      {
        operation,
        ...(slotHold === undefined ? {} : { slotHold }),
        ...(isSessionReadFailureCode(reason)
          ? { reason: "session-read-failed" as const, readFailure: reason }
          : { reason }),
        ...(runId === undefined ? {} : { runId }),
      },
    ),
  );
}

function logMutationRefusal(
  deps: UiHandlerDeps,
  ctx: RouteContext,
  operation: RuntimeMutationOperationName,
  runId: string | undefined,
  reason: RuntimeMutationRefusalReason,
  slotHold?: CodingWorkbenchSlotHold,
): void {
  logRuntimeOperationRefusal(deps, ctx.correlationId, operation, runId, reason, slotHold);
}

// A request that carries a prompt may carry the images and PDFs the human attached to it, inline;
// every other mutation is a small control body.
const PROMPT_OPERATIONS: ReadonlySet<RuntimeMutationOperationName> = new Set([
  "start",
  "retry",
  "follow-up",
]);

function bodyLimitOf(operation: RuntimeMutationOperationName): number {
  return PROMPT_OPERATIONS.has(operation)
    ? CODING_WORKBENCH_PROMPT_REQUEST_MAX_BYTES
    : MAX_BODY_BYTES;
}

// The shared bounded reader refuses a body the moment it crosses the limit, drops what it buffered
// and drains the rest through the request's own lifecycle, so the client gets its 413 at once.
async function readBody(req: IncomingMessage, limit: number = MAX_BODY_BYTES): Promise<unknown> {
  const raw = await readBoundedRequestBody(req, limit);
  if (raw.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

async function withBody(
  work: () => Promise<RouteResult>,
  correlationId?: string,
): Promise<RouteResult> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) return payloadTooLarge(correlationId);
    throw error;
  }
}

function payloadTooLarge(correlationId?: string): RouteResult {
  return {
    status: 413,
    body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit.", correlationId),
  };
}

// PR #3394 review: the two denial shapes below used to be selected purely by whether `runId` was
// defined, which is exactly right for the ten lifecycle mutations (a per-run route always has one,
// the run-creating `start` never does) but left no way for a call site to STATE the existence-
// concealing requirement it is under. `concealment` makes that contract explicit and closed instead
// of an incidental consequence of `runId`'s presence, so a route documented to never answer with a
// distinct auth error (ADR-0141 D6) can declare it and inherit the shape from this one function.
interface MutationConcealment {
  readonly conceal: "not-found";
}

/**
 * The single authority choke point for every state-changing coding-runtime route.
 *
 * ADR-0141 D1 fixes loopback, same-origin `Origin`, the constant CSRF header, and `runId` knowledge
 * as routing facts that never grant a route; D2 makes the launcher-attested app session the
 * authority. Enforcement was scoped to the content-bearing question and research reads (W1.5,
 * #2478), which left the authority-GRANTING lifecycle mutations — start, approve, stop, takeover,
 * retry, pause, resume, follow-up, research revoke, answer, reject — reachable by any
 * same-user local process that replayed those routing facts. Every one of them funnels through this
 * helper, so the boundary lives here once: a route that cannot mutate without `mutation()` cannot
 * forget the guard, and a future lifecycle route inherits it by construction.
 *
 * The check runs BEFORE run resolution and before the body is read (ADR-0141 F1 ordering), and it
 * fails closed: an absent channel, an absent cookie, a forged, revoked, rotated-away, or expired
 * session all resolve to no authority and are denied. The denial shape is deliberately split:
 *   - a per-run mutation answers with the existence-concealing not-found result, byte-identical to
 *     the response an unknown `runId` yields, so the denial is not a run-existence oracle
 *     (ADR-0141 D6);
 *   - the run-creating `POST /runs` names no run and conceals no existence, so it answers with the
 *     honest `authority-resolution-failed` response for a stale or hostile caller, never a
 *     silent success;
 *   - `concealment: { conceal: "not-found" }` forces the first shape even on a call otherwise shaped
 *     like the second, for a route whose documented posture (ADR-0141 D6) requires it explicitly —
 *     the question `answer`/`reject` mutations below pass it and call `mutation()` directly, so they
 *     inherit both the concealing 404 and its refusal log from this function by construction.
 */
function requireMutationAuthority(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string | undefined,
  concealment?: MutationConcealment,
): RouteResult | undefined {
  if (resolveAppSessionReadAuthority(deps, ctx.req) !== undefined) return undefined;
  return runId === undefined && concealment?.conceal !== "not-found"
    ? {
        status: 403,
        body: {
          ...errorBody(
            "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
            "Runtime request was rejected.",
            ctx.correlationId,
          ),
          // This branch runs before readBody. Only this refusal can safely be replayed.
          preBodySessionDenied: true,
        },
      }
    : notFound(ctx.correlationId);
}

// An admitted mutation that leaves its run active keeps the requesting session active for the run
// (ADR-0141 D5): a quiet model turn must not unpair the window that started it.
function admittedMutation(
  deps: UiHandlerDeps,
  ctx: RouteContext,
  operations: CodingRunOperations,
  snapshot: CodingWorkbenchRuntimeSnapshot,
): RouteResult {
  const resolve = deps.resolveCodingRun;
  holdAppSessionForCodingRun(deps, ctx.req, snapshot, (id, signal) => {
    const owner = resolve === undefined ? operations : resolve(id)?.host.operations;
    return owner?.getSnapshot(id, signal);
  });
  return { status: 200, body: snapshot };
}

type InvokeRuntimeMutation = (
  runtime: CodingRunOperations,
  body: unknown,
  correlationId?: string,
  authority?: CodingRuntimeAdmissionAuthority,
) => ReturnType<CodingRunOperations["start"]>;

interface RuntimeMutation {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly runId: string | undefined;
  readonly operationName: RuntimeMutationOperationName;
  readonly invoke: InvokeRuntimeMutation;
  readonly abandoned: AbortSignal | undefined;
}

function refuseLostAdmission({
  ctx,
  deps,
  runId,
  operationName,
  abandoned,
}: RuntimeMutation): RouteResult {
  const startAbandoned =
    abandoned?.aborted === true && (operationName === "start" || operationName === "retry");
  const reason = startAbandoned ? "start-abandoned" : "authority-resolution-failed";
  logMutationRefusal(deps, ctx, operationName, undefined, reason);
  if (runId !== undefined) return notFound(ctx.correlationId);
  return failureResult(
    startAbandoned ? "runtime-unavailable" : "authority-resolution-failed",
    ctx.correlationId,
  );
}

function isPairedControl(operation: RuntimeMutationOperationName): boolean {
  return operation === "pause" || operation === "resume" || operation === "approval";
}

function runtimeMutationResult(
  input: RuntimeMutation,
  operations: CodingRunOperations,
  result: CodingRuntimeStartResult,
): RouteResult {
  const { ctx, deps, runId, operationName } = input;
  if (result.ok) return admittedMutation(deps, ctx, operations, result.snapshot);
  if (result.controlAdmissionLost === true) return refuseLostAdmission(input);
  // A refused start or retry may name a new run. Join the refusal to that run's own evidence.
  const hold = result.failureCode === "active-run-conflict" ? result.slotHold : undefined;
  logMutationRefusal(deps, ctx, operationName, result.runId ?? runId, refusalReason(result), hold);
  return failureResult(result.failureCode, ctx.correlationId, {
    issueBindingFailure: result.issueBindingFailure,
    modelRefusalReason: result.modelRefusalReason,
    widenedSelectionField: result.widenedSelectionField,
    slotHold: hold,
    unprotectedReason:
      result.failureCode === "unprotected-choice-required"
        ? unguardedStartReason(result.runId ?? ctx.correlationId)
        : undefined,
    revertRefusalReason: result.revertRefusalReason,
  });
}

function refuseMutationBody(
  { ctx, deps, runId, operationName }: RuntimeMutation,
  rejection: 400 | 413,
): RouteResult {
  const reason = rejection === 413 ? "payload-too-large" : "invalid-intent";
  logMutationRefusal(deps, ctx, operationName, runId, reason);
  return rejection === 413
    ? payloadTooLarge(ctx.correlationId)
    : failureResult("invalid-intent", ctx.correlationId);
}

async function mutateReadBody(
  input: RuntimeMutation,
  operations: CodingRunOperations,
  body: JsonRequestBodyOutcome,
): Promise<RouteResult> {
  const { ctx, deps, operationName, invoke, abandoned } = input;
  const { correlationId } = ctx;
  // A control checks paired admission before projecting any bounded-body outcome.
  const admissionSignal =
    body.kind === "rejected" && !isPairedControl(operationName) ? undefined : abandoned;
  const admission =
    admissionSignal === undefined
      ? undefined
      : beginAppSessionAdmission(deps, ctx.req, admissionSignal, correlationId);
  if (admissionSignal !== undefined && admission === undefined) return refuseLostAdmission(input);
  try {
    if (body.kind === "rejected") return refuseMutationBody(input, body.response.status);
    const result = await invoke(operations, body.value, correlationId, admission?.authority);
    return runtimeMutationResult(input, operations, result);
  } finally {
    // Transfer inactivity protection to a successful run before dropping the request's lease.
    admission?.release();
  }
}

async function mutation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  runId: string | undefined,
  operationName: RuntimeMutationOperationName,
  invoke: InvokeRuntimeMutation,
  concealment?: MutationConcealment,
  abandoned?: AbortSignal,
): Promise<RouteResult> {
  const denied = requireMutationAuthority(ctx, deps, runId, concealment);
  if (denied !== undefined) {
    // The request is refused before a per-run identifier can be resolved. Keep the evidence
    // content-free by logging only the closed operation and reason, never the caller-supplied id.
    logMutationRefusal(deps, ctx, operationName, undefined, "authority-resolution-failed");
    return denied;
  }
  const required =
    runId === undefined && operationName === "start"
      ? requireWindowRuntime(deps, ctx.correlationId)
      : requireRunRuntime(deps, ctx.correlationId, runId);
  if (isRouteResult(required)) {
    if (required.status === 503)
      logMutationRefusal(deps, ctx, operationName, runId, "runtime-unavailable");
    return required;
  }
  if (runId !== undefined && (await required.operations.getSnapshot(runId)) === undefined)
    return notFound(ctx.correlationId);
  return mutateReadBody(
    { ctx, deps, runId, operationName, invoke, abandoned },
    required.operations,
    await readJsonRequestBodyOutcome(ctx.req, bodyLimitOf(operationName), ctx.correlationId),
  );
}

// A fully read body closes the request side. Only an unfinished response closing means
// the client abandoned a run or control, possibly before this handler took ownership.
function clientAbandonSignal(ctx: RouteContext): AbortSignal {
  const abandoned = new AbortController();
  const close = (): void => {
    if (!ctx.res.writableFinished) abandoned.abort();
  };
  if (ctx.res.destroyed) close();
  else ctx.res.once("close", close);
  return abandoned.signal;
}

export function handleCreateCodingRuntimeRun(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const abandoned = clientAbandonSignal(ctx);
  return mutation(
    ctx,
    deps,
    undefined,
    "start",
    (runtime, body, correlationId, authority) =>
      runtime.start(body, correlationId, abandoned, authority),
    undefined,
    abandoned,
  );
}

export async function handleCodingRuntimeStatus(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const { searchParams } = ctx.url;
  const requestId = searchParams.get("admission");
  if (
    searchParams.size !== 0 &&
    (searchParams.size !== 1 || !isCodingWorkbenchRuntimeRequestId(requestId))
  )
    return failureResult("invalid-intent", ctx.correlationId);
  const required = requireWindowRuntime(deps, ctx.correlationId);
  return isRouteResult(required)
    ? required
    : {
        status: 200,
        body: await readCodingRuntimeStatus(ctx, deps, required.operations, requestId),
      };
}

/** Only the owner of the unfinished request can observe a first-launch wait. */
async function readCodingRuntimeStatus(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  operations: CodingRunOperations,
  requestId: string | null,
): Promise<CodingWorkbenchRuntimeSnapshot> {
  if (requestId === null) return operations.status();
  const observe = (): string | undefined =>
    resolveAppSessionReadAuthority(deps, ctx.req, { refreshInactivity: false })?.sessionId;
  const ownerId = observe();
  if (ownerId === undefined) return operations.status();
  const snapshot = await operations.status({ ownerId, requestId });
  return snapshot.startupMemoryWait === undefined || observe() === ownerId
    ? snapshot
    : { ...snapshot, startupMemoryWait: undefined };
}

function windowsCommandsReadiness(
  target: UiHandlerDeps["codingRuntimePortableTarget"],
  profile: CodingWorkbenchRuntimeReadiness["toolProfile"],
): Pick<CodingWorkbenchRuntimeReadiness, "windowsNativeCommands"> {
  return target === "windows-x64" && profile === "native" ? { windowsNativeCommands: true } : {};
}

/**
 * What the composed OpenCode tool profile can honour, from the same registry the backend takes its
 * profile from. An unthreaded registry fails closed to the baseline: `plan` is never advertised for
 * a runtime nobody has shown can run it read-only (#3897), and no prompt input is offered for one
 * nobody has shown can govern it (ADR-0137 D10: Send now, Queue and the `@` file picker).
 */
function composedProfileReadiness(
  deps: UiHandlerDeps,
): Pick<
  CodingWorkbenchRuntimeReadiness,
  | "selectableAgents"
  | "promptInputs"
  | "toolProfile"
  | "windowsNativeCommands"
  | "podTools"
  | "knowledgePodTools"
  | "configuredMcpSelection"
> {
  const configured = deps.openCodeGatewayReadinessRegistry?.toolProfile;
  const profile = configured ?? "direct";
  // A mapped profile is never labeled native (#4068 W12).
  const toolProfile = profile === "native" ? "native" : "mapped";
  const target =
    deps.codingRuntimeHostQualified === true && configured !== undefined
      ? deps.codingRuntimePortableTarget
      : undefined;
  return {
    selectableAgents: openCodeSelectableAgents(profile, target),
    promptInputs: openCodePromptInputs(profile),
    toolProfile,
    ...windowsCommandsReadiness(target, toolProfile),
    // The same rule the resolver binds Pods by (`runtimeServesPods`), for Keiko's sidecar, the
    // runtime this profile composes; a Codex subscription run never serves Pods, and the browser
    // offers none for it (`offeredCodingWorkbenchPodTools`) (#4698 review).
    podTools: runtimeServesPods("keiko-sidecar", profile),
    ...(runtimeServesMappedKnowledge(
      "keiko-sidecar",
      profile,
      target,
      deps.codingRuntimeConfiguredMcpSelection,
    )
      ? { knowledgePodTools: true }
      : {}),
    ...(deps.codingRuntimeHostQualified === true
      ? { configuredMcpSelection: deps.codingRuntimeConfiguredMcpSelection ?? "unavailable" }
      : {}),
  };
}

// Both branches name themselves. The available branch's `??` is the fail-closed default: an
// unthreaded dep yields `undefined`, and `undefined` must never serialize into a verified claim
// (audit F-01).
export function codingRuntimeAvailability(
  deps: UiHandlerDeps,
): Pick<
  CodingWorkbenchRuntimeReadiness,
  "runtimeAvailable" | "runtimeEvidenceClass" | "runtimeUnavailableReason"
> {
  if (deps.codingRuntimeHostQualified !== true) {
    return {
      runtimeAvailable: false,
      runtimeUnavailableReason: deps.codingRuntimeUnavailableReason ?? "runtime-unqualified",
    };
  }
  return {
    runtimeAvailable: true,
    runtimeEvidenceClass: deps.codingRuntimeEvidenceClass ?? "functional-not-platform-qualified",
  };
}

export async function handleCodingRuntimeReadiness(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const values = ctx.url.searchParams.getAll("requestedMode");
  const opened = ctx.url.searchParams.getAll("opened");
  const parsed = parseCodingWorkbenchRuntimeReadinessRequest({ requestedMode: values[0] });
  if (!validReadinessQuery(ctx.url.searchParams, values, opened))
    return failureResult("invalid-intent", ctx.correlationId);
  if (!parsed.ok) return failureResult("invalid-intent", ctx.correlationId);
  const availability = codingRuntimeAvailability(deps);
  // A PowerShell that ended without an answer may have been unblocked since. The Workbench reads this
  // answer often; only its first read after opening lets the next check try once more.
  if (opened[0] === "1") askWindowsPowerShellAgain();
  if (availability.runtimeAvailable && opened[0] === "1")
    deps.codingRuntimeWarmWindowsSupervisor?.(ctx.correlationId);
  return {
    status: 200,
    body: {
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      requestedMode: parsed.value.requestedMode,
      ...(await runtimeReadinessAuthority(deps, parsed.value.requestedMode)),
      ...availability,
      ...(availability.runtimeAvailable && deps.codingRuntimeVersion !== undefined
        ? { runtimeVersion: deps.codingRuntimeVersion }
        : {}),
      ...composedProfileReadiness(deps),
    },
  };
}

function validReadinessQuery(
  query: URLSearchParams,
  modes: readonly string[],
  openings: readonly string[],
): boolean {
  return (
    modes.length === 1 &&
    openings.length <= 1 &&
    (openings.length === 0 || openings[0] === "1") &&
    [...query.keys()].every((key) => key === "requestedMode" || key === "opened")
  );
}

async function runtimeReadinessAuthority(
  deps: UiHandlerDeps,
  requestedMode: CodingWorkbenchMode,
): Promise<
  Pick<CodingWorkbenchRuntimeReadiness, "deploymentCeiling" | "effectiveMode" | "liveRunAnchored">
> {
  // The Workbench must report the same ceiling the coding-runtime mint clamp enforces.
  const deploymentCeiling = deps.codingRuntimeDeploymentCeiling ?? "governed-assist";
  const operations = deps.codingRunHost?.operations ?? deps.codingRuntimeOrchestrator;
  const anchoredMode = liveRunAuthority(await operations?.status());
  return {
    deploymentCeiling,
    effectiveMode: resolveEffectiveCodingWorkbenchMode(
      anchoredMode ?? requestedMode,
      deploymentCeiling,
    ),
    ...(anchoredMode === undefined ? {} : { liveRunAnchored: true as const }),
  };
}

/**
 * States in which a run still holds the Authority Envelope minted for it. The envelope's mode is
 * fixed at mint and may only narrow afterwards: a Resume can re-admit the run under a narrower mode
 * (`CodingRuntimeAuthorityService` resume admission), and the orchestrator persists that mode in the
 * same transition. So for these states the run's last allowed mode is the only truthful answer to
 * "what authority does this run actually hold".
 */
const RUN_STATES_HOLDING_MINTED_AUTHORITY: ReadonlySet<CodingWorkbenchRuntimeStateName> = new Set([
  "starting",
  "ready",
  "running",
  "awaiting-approval",
  "paused",
  "stopping",
]);

/**
 * The server-confirmed effective mode is anchored to the live run (#2386), so the browser can
 * never display an authority the server did not grant — in EITHER direction. While a run holds a
 * minted envelope the answer is the mode that run was last allowed (`lastAllowedCodingRunMode`: the
 * launch's clamped mode, narrowed by any accepted Resume): a widening request is not granted, and a
 * narrowing selection that no Resume accepted is not reported either. Once no envelope is held, the
 * next start or retry mints from the request, so the clamped request is the truth.
 */
function liveRunAuthority(
  current: CodingWorkbenchRuntimeSnapshot | undefined,
): CodingWorkbenchMode | undefined {
  return current !== undefined && RUN_STATES_HOLDING_MINTED_AUTHORITY.has(current.state)
    ? lastAllowedCodingRunMode(current)
    : undefined;
}

export async function handleGetCodingRuntimeRun(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const runId = ctx.params.runId ?? "";
  const required = requireRunRuntime(deps, ctx.correlationId, runId);
  if (isRouteResult(required)) return required;
  const snapshot = await required.operations.getSnapshot(runId);
  return snapshot ? { status: 200, body: snapshot } : notFound(ctx.correlationId);
}

function runMutationRoute(
  operationName: RuntimeMutationOperationName,
  invoke: (
    runtime: CodingRunOperations,
    runId: string,
    body: unknown,
    correlationId?: string,
    authority?: CodingRuntimeAdmissionAuthority,
    abandoned?: AbortSignal,
  ) => ReturnType<CodingRunOperations["start"]>,
  concealment?: MutationConcealment,
): (ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult> {
  return (ctx, deps): Promise<RouteResult> => {
    const runId = ctx.params.runId;
    if (runId === undefined) return Promise.resolve(notFound(ctx.correlationId));
    const abandoned = isPairedControl(operationName) ? clientAbandonSignal(ctx) : undefined;
    return mutation(
      ctx,
      deps,
      runId,
      operationName,
      (runtime, body, correlationId, authority) =>
        invoke(runtime, runId, body, correlationId, authority, abandoned),
      concealment,
      abandoned,
    );
  };
}

export const handleCodingRuntimeApproval = runMutationRoute(
  "approval",
  (runtime, runId, body, _correlationId, authority, abandoned) =>
    runtime.decideApproval(runId, body, authority, abandoned),
);

export const handleCodingRuntimeStop = runMutationRoute("stop", (runtime, runId, body) =>
  runtime.stop(runId, body),
);

export const handleCodingRuntimeTakeover = runMutationRoute("takeover", (runtime, runId, body) =>
  runtime.takeover(runId, body),
);

export function handleCodingRuntimeRetry(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const runId = ctx.params.runId;
  if (runId === undefined) return Promise.resolve(notFound(ctx.correlationId));
  const abandoned = clientAbandonSignal(ctx);
  return mutation(
    ctx,
    deps,
    runId,
    "retry",
    (runtime, body, correlationId, authority) =>
      runtime.retry(runId, body, correlationId, abandoned, authority),
    undefined,
    abandoned,
  );
}
export const handleCodingRuntimePause = runMutationRoute(
  "pause",
  (runtime, runId, body, _correlationId, authority, abandoned) =>
    runtime.pause(runId, body, authority, abandoned),
);

export const handleCodingRuntimeResume = runMutationRoute(
  "resume",
  (runtime, runId, body, _correlationId, authority, abandoned) =>
    runtime.resume(runId, body, authority, abandoned),
);

// Revoking the #2387 internet research grant drops it for the parent run and every child in one
// revision bump; the response is the revision-bumped, grant-absent snapshot. A stale revision or a
// grant id the server does not hold fails closed as invalid intent.
export const handleCodingRuntimeResearchRevoke = runMutationRoute(
  "research-revoke",
  (runtime, runId, body) => runtime.revokeResearch(runId, body),
);

// Inline follow-up: a drafted message is admitted while the run is running or paused; the
// orchestrator's operation coordinator enforces the revision and one-use request-id serial
// admission, so exactly one turn is admitted per revision. A message that carries `delivery`
// (ADR-0137 D10) starts no turn: it joins the one in flight, and the only queue is the runtime's
// own inbox for that turn, filled one admitted message per revision.
export const handleCodingRuntimeFollowUp = runMutationRoute(
  "follow-up",
  (runtime, runId, body, correlationId) => runtime.submitFollowUp(runId, body, correlationId),
);

/**
 * Undo or restore of the run's newest turn (B3, S04). The orchestrator's operation coordinator
 * admits it exactly like a follow-up: revision and one-use request id, a live run, the live
 * authority guard in the dispatcher. It is a workspace write the human asked for, so the click is
 * the approval in every mode; it never reaches outside the run's task workspace.
 */
export const handleCodingRuntimeRevert = runMutationRoute(
  "revert",
  (runtime, runId, body, correlationId) => runtime.submitRevert(runId, body, correlationId),
);

/**
 * Withdraws or promotes a message the operator sent into the running turn and the runtime has not
 * handed to the model yet (S07, ADR-0137 D10). The orchestrator's operation coordinator admits it
 * exactly like an undo: revision and one-use request id, a running run, the live authority guard in
 * the dispatcher. It changes only the runtime's own inbox, for a message the operator delivered
 * themselves; the run port proves that and answers one the runtime already took as delivered.
 */
export const handleCodingRuntimeInboxAction = runMutationRoute(
  "inbox",
  (runtime, runId, body, correlationId) => runtime.submitInboxAction(runId, body, correlationId),
);

/**
 * The messages the operator sent into the running turn that the runtime has not handed to the model
 * yet: the id, the delivery and the operator's own one-line preview, in the order the model will
 * receive them. Absent `items` means the run offers none (a mapped profile, a run whose turn is not
 * running, a listing the runtime could not give). Reading consumes no revision and no request id. An
 * unpaired caller receives the one constant payload before any run resolution, so this read is never
 * an existence oracle (ADR-0141 D6).
 */
export const handleCodingRuntimeInbox = runChannelProjection(
  unpairedCodingWorkbenchRuntimeInboxChannelPayload,
  async ({ operations, runId }, { correlationId }) => ({
    items: await operations.listInbox(runId, correlationId),
  }),
);

/**
 * What the newest turn changed, by file and changed lines, or the counts of what a staged undo
 * restored. For a settled run it also states what Git holds: Keiko's commit id, the branch name, and
 * how many files are not committed. Never a patch or message. An unpaired caller receives the one constant payload before
 * any run resolution (ADR-0141 D6), so this read is never an existence oracle.
 */
export const handleCodingRuntimeRevertState = runChannelProjection(
  unpairedCodingWorkbenchRuntimeRevertChannelPayload,
  async ({ operations, runId }, _ctx, deps) => {
    const state = await operations.revertState(runId);
    const git = await settledTurnGit(operations, deps, runId);
    const reason = state?.unavailable;
    const unavailable =
      reason === "keiko-restarted" || reason === "run-stopped"
        ? reason
        : codingUndoUnavailable(process.platform, productionOpenCodeToolProfile());
    return {
      revert: publicRevertState(state, git),
      git,
      // A pending write always takes precedence over a run-wide reason.
      unavailable: state?.interrupted === undefined ? unavailable : undefined,
    };
  },
);

/**
 * The slash commands the run's runtime lists right now (C02, ADR-0137 D10): the names and one-line
 * descriptions the Workbench's `/` menu shows. Both are the runtime's own untrusted display text,
 * bounded by the contract; the templates behind them never leave the runtime. Absent `commands`
 * means the run offers none (a mapped profile, a run that is not live, a listing the runtime could
 * not give). Reading consumes no revision and no request id. An unpaired caller receives the one
 * constant payload before any run resolution, so this read is never an existence oracle (ADR-0141 D6).
 */
export const handleCodingRuntimeCommands = runChannelProjection(
  unpairedCodingWorkbenchRuntimeCommandsChannelPayload,
  async ({ operations, runId }, { correlationId }) => {
    const [commands, mentionables] = await Promise.all([
      operations.listCommands(runId, correlationId),
      operations.listMentions(runId, correlationId),
    ]);
    return {
      commands,
      agents: mentionables?.agents,
      skills: mentionables?.skills,
      primaryAgents: mentionables?.primaryAgents,
    };
  },
);

/**
 * A live run's MCP servers (#3903 AC3): each admitted server's name, a closed status and whether
 * it authorizes through OAuth. A failed runtime read returns `unavailable` in place of the list.
 * Reading consumes no revision or request id. An unpaired caller receives the constant payload
 * before run resolution, so this read is never an existence oracle (ADR-0141 D6).
 */
export const handleCodingRuntimeMcpServers = runChannelProjection(
  unpairedCodingWorkbenchRuntimeMcpChannelPayload,
  async ({ operations, runId }, { correlationId }) => ({
    servers: await operations.listMcpServers(runId, correlationId),
  }),
);

/**
 * The human's OAuth authorization of one MCP server of a live native run (#3903 AC3): start the
 * runtime's own attempt and receive its validated authorization URL, then read or cancel that
 * attempt. Each is a paired-session action on the run's own runtime; the run port admits only a
 * server with a validated issuer and only a URL that addresses that issuer's endpoint.
 */
export function handleCodingRuntimeMcpAuthorization(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return mcpAuthorizationRoute(ctx, deps, (orchestrator, runId, body) =>
    orchestrator.startMcpAuthorization(runId, body, ctx.correlationId),
  );
}

export function handleCodingRuntimeMcpAuthorizationStatus(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return mcpAuthorizationRoute(ctx, deps, async (orchestrator, runId, body) => ({
    state: await orchestrator.mcpAuthorizationStatus(runId, body, false, ctx.correlationId),
  }));
}

export function handleCodingRuntimeMcpAuthorizationCancel(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return mcpAuthorizationRoute(ctx, deps, async (orchestrator, runId, body) => ({
    state: await orchestrator.mcpAuthorizationStatus(runId, body, true, ctx.correlationId),
  }));
}

// The paired-session gate and the run's existence, as every runtime mutation; the orchestrator
// reads the body, so a malformed one is refused with the same closed answer as an unknown server.
async function mcpAuthorizationRoute(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  act: (orchestrator: CodingRunOperations, runId: string, body: unknown) => Promise<unknown>,
): Promise<RouteResult> {
  const runId = ctx.params.runId;
  const denied = requireMutationAuthority(ctx, deps, runId);
  if (denied !== undefined) {
    logMutationRefusal(deps, ctx, "mcp-authorization", undefined, "authority-resolution-failed");
    return denied;
  }
  const required = requireRunRuntime(deps, ctx.correlationId, runId);
  if (isRouteResult(required)) return required;
  if (runId === undefined || (await required.operations.getSnapshot(runId)) === undefined)
    return notFound(ctx.correlationId);
  return withBody(
    async () => ({
      status: 200,
      body: await act(required.operations, runId, await readBody(ctx.req)),
    }),
    ctx.correlationId,
  );
}

// Required-question surface. Question text is browser-rendered untrusted content: it never enters
// snapshots, diagnostics, evidence, or persistence. The answer/reject operations bind to the
// server-owned revision through the same serialized coordinator as every other mutation.
//
// The list read below is content-bearing and therefore enforces the app-session read authority
// (ADR-0141 D2, #2478) itself, before any runId or runtime resolution, because an unpaired caller
// gets a distinct 200 content-free projection that no other route shares. answer/reject are
// state-changing mutations like every other route in this file, so they enforce authority through
// the shared `mutation()` funnel, and their denial must still be the same existence-concealing
// not-found result an unknown run yields — never a distinct auth error, so no probe can tell "not
// paired" from "does not exist" (ADR-0141 D6). Loopback, Origin, CSRF, and runId knowledge remain
// routing facts and never grant these routes (ADR-0141 D1).
//
// Epic #3384 defect B follow-up / PR #3394 review: answer/reject used to resolve that concealment
// with their own hand-rolled "check authority, log the refusal, return not-found" block, pasted
// identically into both handlers, instead of going through the shared `mutation()` funnel that
// already logs `coding-runtime.operation.refused` once, centrally, for every other mutation — the
// exact gap defect B fixed everywhere else. A third route added later by copying that precheck
// shape without also copying the inline log call would have silently reproduced it. Both handlers
// now use the shared mutation route with `{ conceal: "not-found" }` (see `requireMutationAuthority`),
// so the concealing 404 and its refusal log are inherited from the funnel by construction, exactly
// like every other per-run mutation below.
export const handleCodingRuntimeQuestionAnswer = runMutationRoute(
  "answer",
  (runtime, runId, body, correlationId) => runtime.answerQuestion(runId, body, correlationId),
  { conceal: "not-found" },
);

export const handleCodingRuntimeQuestionReject = runMutationRoute(
  "reject",
  (runtime, runId, body, correlationId) => runtime.rejectQuestion(runId, body, correlationId),
  { conceal: "not-found" },
);

export async function handleCodingRuntimeQuestionList(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const read = await runChannelRead(
    ctx,
    deps,
    unpairedCodingWorkbenchRuntimeQuestionsChannelPayload,
  );
  if (isRouteResult(read)) return read;
  const { operations, runId } = read;
  return withBody(async () => {
    const body = await readBody(ctx.req);
    if (body === undefined) return failureResult("invalid-intent", ctx.correlationId);
    const result = await operations.listQuestions(runId, body, ctx.correlationId);
    if (!result.ok) return failureResult(result.failureCode, ctx.correlationId);
    const payload: CodingWorkbenchRuntimeQuestionsChannelPayload = {
      session: "active",
      questions: result.questions.questions,
    };
    return { status: 200, body: payload };
  }, ctx.correlationId);
}

/**
 * The authenticated research projection: the pending ask an operator reviews and the active grant
 * it creates. Both contain model-selected hosts, so neither may ride a general runtime snapshot
 * (#2644). An unpaired caller receives the one constant content-free payload before run resolution
 * — never a distinct auth error or an existence oracle (ADR-0141 D6).
 */
export const handleCodingRuntimeResearch = runChannelProjection(
  unpairedCodingWorkbenchRuntimeResearchChannelPayload,
  async ({ operations, runId }) => {
    const [pending, grant] = await Promise.all([
      operations.pendingResearchAsk(runId),
      operations.researchGrant(runId),
    ]);
    return { pending, grant };
  },
);

/**
 * The authenticated skills projection (#3417): every approved skill of the run the operator is
 * watching, with the readiness the catalog itself can tell. The record is the closed, body-free one
 * discovery reports the model. An unpaired caller receives the one constant content-free payload
 * BEFORE any run resolution, so this route is never an existence oracle (ADR-0141 D6); a run without
 * a composed runtime host simply carries no skills.
 */
export const handleCodingRuntimeSkills = runChannelProjection(
  unpairedCodingWorkbenchRuntimeSkillsChannelPayload,
  async ({ operations, runId }) => ({ skills: await operations.approvedSkills(runId) }),
);

/**
 * The memories a run used, as the person reads them now (MemoriaViva in the Workbench). Memory text
 * is the person's own content, so it rides only the authenticated app-session channel, never the
 * runtime snapshot or the SSE projection; an unpaired caller gets the constant payload first.
 */
export const handleCodingRuntimeMemories = runChannelProjection(
  unpairedCodingWorkbenchRunMemoriesChannelPayload,
  async ({ operations, runId }) => {
    const { memories, partial, unavailable } = await operations.memoriesUsed(runId);
    if (unavailable) return { memories: [], unavailable: true as const };
    return { memories, ...(partial ? { partial: true as const } : {}) };
  },
  // The disclosure polls while it is shown, also for a finished run: a passive read.
  { passive: true },
);

/**
 * The authenticated approval-review projection (#2802): which workspace files the pending edit
 * approval would write and how large the change is. A human cannot exercise control over a change
 * they are not shown (ADR-0129 D1) — and the paths are model-selected, so like the research ask
 * they may not ride the general runtime snapshot or the SSE projection (#2644). An unpaired caller
 * receives the one constant content-free payload BEFORE any run resolution, so this route is never
 * an existence oracle (ADR-0141 D6). A native edit carries its exact change here, and only here; a
 * governed one carries paths and counts. Model prose is not carried.
 */
export const handleCodingRuntimeApprovalReview = runChannelProjection(
  unpairedCodingWorkbenchRuntimeApprovalReviewChannelPayload,
  async ({ operations, runId }) => ({ pending: await operations.pendingApprovalReview(runId) }),
);

export async function handleCodingRuntimeDescriptionDraft(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined) {
    return notFound(ctx.correlationId);
  }
  const runId = ctx.params.runId;
  const proposalId = ctx.url.searchParams.get("proposalId");
  const snapshotDigest = ctx.url.searchParams.get("snapshotDigest");
  if (runId === undefined || proposalId === null || snapshotDigest === null) {
    return notFound(ctx.correlationId);
  }
  const required = requireRunRuntime(deps, ctx.correlationId, runId);
  if (isRouteResult(required)) return required;
  const review = await required.operations.reviewDescriptionDraft(
    runId,
    proposalId,
    snapshotDigest,
  );
  return review === undefined
    ? notFound(ctx.correlationId)
    : { status: 200, body: { outcome: "draft", draft: review } };
}

function frame(event: CodingWorkbenchRuntimeSseEvent): string {
  return `id: ${event.cursor}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;
}

function resetFrame(reason: string): string {
  return `event: reset\ndata: ${JSON.stringify({ reason, snapshotNeeded: true })}\n\n`;
}

function resolveEventCursor(
  lastEventId: string | string[] | undefined,
  queryCursor: string | null,
): string | undefined {
  if (Array.isArray(lastEventId)) return undefined;
  if (typeof lastEventId === "string" && lastEventId.length > 0) return lastEventId;
  return queryCursor === null || queryCursor.length === 0 ? undefined : queryCursor;
}

export async function handleCodingRuntimeEvents(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<HandlerOutcome> {
  const runId = ctx.params.runId ?? "";
  const required = requireRunRuntime(deps, ctx.correlationId, runId);
  if (isRouteResult(required)) return required;
  const snapshot = await readEventRun(ctx.res, required.operations, runId);
  if (ctx.res.destroyed || ctx.res.writableEnded) return STREAMING;
  if (snapshot === undefined) return notFound(ctx.correlationId);
  const cursor = resolveEventCursor(
    ctx.req.headers["last-event-id"],
    ctx.url.searchParams.get("cursor"),
  );
  await openCodingRuntimeSse(ctx.res, ctx.req, required.events, runId, cursor);
  return STREAMING;
}

async function readEventRun(
  res: ServerResponse,
  operations: CodingRunOperations,
  runId: string,
): Promise<CodingWorkbenchRuntimeSnapshot | undefined> {
  const admission = new AbortController();
  const abort = (): void => {
    admission.abort();
  };
  res.once("close", abort);
  try {
    return await operations.getSnapshot(runId, admission.signal);
  } catch (error) {
    if (admission.signal.aborted) return undefined;
    throw error;
  } finally {
    res.off("close", abort);
  }
}

export function openCodingRuntimeSse(
  res: ServerResponse,
  req: IncomingMessage,
  eventHub: CodingRunEvents,
  runId: string,
  lastEventId: string | undefined,
): void | Promise<void> {
  if (res.destroyed || !openSseResponse(res, { correlationId: runId })) return;
  const stopHeartbeat = startSseHeartbeat(res, undefined, "heartbeat");
  const cancellation = new AbortController();
  const { signal } = cancellation;
  let detach: (() => void) | undefined;
  const release = (): void => {
    if (signal.aborted) return;
    cancellation.abort();
    stopHeartbeat();
    res.off("close", release);
    req.off("aborted", release);
    detach?.();
  };
  const close = (): void => {
    if (signal.aborted) return;
    release();
    if (!res.writableEnded && !res.destroyed) res.end();
  };
  res.once("close", release);
  req.once("aborted", release);
  const complete = (admission: CodingRuntimeEventHubSubscribeResult): void => {
    if (admission.ok) {
      if (signal.aborted) admission.detach();
      else detach = admission.detach;
    } else if (!signal.aborted) {
      writeSseFrame(res, resetFrame(admission.reason), null, undefined, runId);
      close();
    }
  };
  try {
    const subscriber = runtimeSseSubscriber(res, runId, signal, close);
    const subscribed = eventHub.subscribe(runId, lastEventId, subscriber, signal);
    if (subscribed instanceof Promise)
      return subscribed.then(complete, (error: unknown) => {
        if (!signal.aborted) failRuntimeSse(res, close, error);
      });
    complete(subscribed);
  } catch (error) {
    markSseStreamServerErrored(res);
    close();
    throw error;
  }
}

function failRuntimeSse(res: ServerResponse, close: () => void, error: unknown): never {
  markSseStreamServerErrored(res);
  close();
  throw error;
}

function runtimeSseSubscriber(
  res: ServerResponse,
  runId: string,
  signal: AbortSignal,
  close: () => void,
): CodingRuntimeEventHubSubscriber {
  return {
    write: (event) =>
      event.runId === runId &&
      !signal.aborted &&
      writeSseFrame(res, frame(event), null, undefined, runId),
    close,
  };
}

function scheduleError(
  status: number,
  code: string,
  correlationId: string | undefined,
): RouteResult {
  return { status, body: errorBody(code, "Schedule request was rejected.", correlationId) };
}

const SCHEDULE_REFUSAL_STATUS: Readonly<Record<ScheduleControlReason, number>> = {
  "not-found": 404,
  "not-applicable": 409,
  "run-active": 409,
  "undo-window": 409,
  "no-retained-state": 404,
  "integrity-failed": 409,
  "schema-unknown": 409,
  unavailable: 503,
};

function scheduleRefusal(reason: ScheduleControlReason, correlationId?: string): RouteResult {
  return scheduleError(
    SCHEDULE_REFUSAL_STATUS[reason],
    `CODING_SCHEDULE_${reason.replaceAll("-", "_").toUpperCase()}`,
    correlationId,
  );
}

/**
 * A task's scheduled continuations (#4271, ADR-0137 D10): the retained schedules of the task's
 * native session, as the Workbench shows them. The scheduled prompt never leaves the server. A task
 * that is not the operator's reads as not found.
 */
export function handleCodingRuntimeSchedules(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return scheduleError(403, "CODING_SCHEDULE_AUTHORITY_RESOLUTION_FAILED", ctx.correlationId);
  const taskId = ctx.url.searchParams.get("taskId");
  if (ctx.url.searchParams.size !== 1 || !isCodingWorkbenchTaskIdForSchedules(taskId))
    return scheduleError(400, "CODING_SCHEDULE_INVALID_REQUEST", ctx.correlationId);
  const wakes = deps.codingScheduledWakes;
  if (wakes === undefined) {
    const empty: CodingWorkbenchSchedulesResponse = { taskId, schedules: [] };
    return { status: 200, body: empty };
  }
  const listed = wakes.list(taskId, ctx.correlationId ?? UNKNOWN_CORRELATION_ID);
  if (!listed.ok) return scheduleRefusal(listed.reason, ctx.correlationId);
  const body: CodingWorkbenchSchedulesResponse = { taskId, schedules: listed.schedules };
  return { status: 200, body };
}

/** A human's pause, resume or delete of one scheduled continuation of a task. */
export function handleCodingRuntimeScheduleControl(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  if (resolveAppSessionReadAuthority(deps, ctx.req) === undefined)
    return Promise.resolve(
      scheduleError(403, "CODING_SCHEDULE_AUTHORITY_RESOLUTION_FAILED", ctx.correlationId),
    );
  const { scheduleId, action } = ctx.params;
  const wakes = deps.codingScheduledWakes;
  if (!isCodingWorkbenchScheduleId(scheduleId) || !isCodingWorkbenchScheduleAction(action))
    return Promise.resolve(scheduleError(404, "CODING_SCHEDULE_NOT_FOUND", ctx.correlationId));
  if (wakes === undefined)
    return Promise.resolve(scheduleRefusal("unavailable", ctx.correlationId));
  return withBody(async () => {
    const request = parseCodingWorkbenchScheduleControlRequest(await readBody(ctx.req));
    if (request === undefined)
      return scheduleError(400, "CODING_SCHEDULE_INVALID_REQUEST", ctx.correlationId);
    const outcome = wakes.control(
      request.taskId,
      scheduleId,
      action,
      ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    );
    if (!outcome.ok) return scheduleRefusal(outcome.reason, ctx.correlationId);
    const body: CodingWorkbenchScheduleControlResponse = { status: outcome.status };
    return { status: 200, body };
  }, ctx.correlationId);
}

// Every Coding runtime browser route is human: the API table that spreads this group classifies it.
export const CODING_RUNTIME_ROUTE_GROUP: readonly HumanRouteTableEntry[] = [
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/schedules",
    handler: handleCodingRuntimeSchedules,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/schedules/:scheduleId/:action",
    handler: handleCodingRuntimeScheduleControl,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs",
    handler: handleCreateCodingRuntimeRun,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/readiness",
    handler: handleCodingRuntimeReadiness,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/status",
    handler: handleCodingRuntimeStatus,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/events",
    handler: handleCodingRuntimeEvents,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/research",
    handler: handleCodingRuntimeResearch,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/skills",
    handler: handleCodingRuntimeSkills,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/memories",
    handler: handleCodingRuntimeMemories,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/approval-review",
    handler: handleCodingRuntimeApprovalReview,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/description-draft",
    handler: handleCodingRuntimeDescriptionDraft,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/approvals",
    handler: handleCodingRuntimeApproval,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/stop",
    handler: handleCodingRuntimeStop,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/takeover",
    handler: handleCodingRuntimeTakeover,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/retry",
    handler: handleCodingRuntimeRetry,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/pause",
    handler: handleCodingRuntimePause,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/resume",
    handler: handleCodingRuntimeResume,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/follow-up",
    handler: handleCodingRuntimeFollowUp,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/revert",
    handler: handleCodingRuntimeRevert,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/revert",
    handler: handleCodingRuntimeRevertState,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/commands",
    handler: handleCodingRuntimeCommands,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/mcp",
    handler: handleCodingRuntimeMcpServers,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/mcp/authorization",
    handler: handleCodingRuntimeMcpAuthorization,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/mcp/authorization/status",
    handler: handleCodingRuntimeMcpAuthorizationStatus,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/mcp/authorization/cancel",
    handler: handleCodingRuntimeMcpAuthorizationCancel,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/inbox",
    handler: handleCodingRuntimeInboxAction,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId/inbox",
    handler: handleCodingRuntimeInbox,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/research/revoke",
    handler: handleCodingRuntimeResearchRevoke,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/questions",
    handler: handleCodingRuntimeQuestionList,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/questions/answer",
    handler: handleCodingRuntimeQuestionAnswer,
  },
  {
    method: "POST",
    pattern: "/api/coding-workbench/runtime/runs/:runId/questions/reject",
    handler: handleCodingRuntimeQuestionReject,
  },
  {
    method: "GET",
    pattern: "/api/coding-workbench/runtime/runs/:runId",
    handler: handleGetCodingRuntimeRun,
  },
];
