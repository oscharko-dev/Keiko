"use client";

import type {
  CodingWorkbenchMcpAuthorizationStart,
  CodingWorkbenchMcpAuthorizationStatus,
  CodingWorkbenchRuntimeMcpChannelPayload,
  CodingWorkbenchMode,
  CodingWorkbenchIssueBindingFailure,
  CodingWorkbenchModelRefusalReason,
  CodingWorkbenchRetryWidenedField,
  CodingWorkbenchRuntimeApprovalDecisionRequest,
  CodingWorkbenchRuntimeApprovalReviewChannelPayload,
  CodingWorkbenchRuntimeFollowUpRequest,
  CodingWorkbenchRuntimeQuestionAnswerRequest,
  CodingWorkbenchRuntimeQuestionsChannelPayload,
  CodingWorkbenchRuntimeReadiness,
  CodingWorkbenchRuntimeResearchChannelPayload,
  CodingWorkbenchRuntimeResearchRevokeRequest,
  CodingWorkbenchRuntimeSkillsChannelPayload,
  CodingWorkbenchRuntimeResumeRequest,
  CodingWorkbenchRuntimeRetryRequest,
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
  CodingWorkbenchRuntimeStartRequest,
  CodingWorkbenchRuntimeStopRequest,
  CodingWorkbenchRuntimeTakeoverRequest,
  CodingWorkbenchValidationResult,
} from "@oscharko-dev/keiko-contracts";
import {
  unpairedCodingWorkbenchRuntimeApprovalReviewChannelPayload,
  validateCodingWorkbenchRuntimeApprovalReviewChannelPayload,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import {
  unpairedCodingWorkbenchRuntimeQuestionsChannelPayload,
  validateCodingWorkbenchRuntimeQuestionsChannelPayload,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-questions";
import {
  CODING_WORKBENCH_RETRY_WIDENED_FIELDS,
  CODING_WORKBENCH_REVERT_REFUSAL_REASONS,
  type CodingWorkbenchRevertRefusalReason,
  CODING_WORKBENCH_SLOT_HOLDS,
  CODING_WORKBENCH_UNPROTECTED_REASONS,
  type CodingWorkbenchUnprotectedReason,
  type CodingWorkbenchSlotHold,
  parseCodingWorkbenchRunMemoriesChannelPayload,
  unpairedCodingWorkbenchRunMemoriesChannelPayload,
  unpairedCodingWorkbenchRuntimeCommandsChannelPayload,
  unpairedCodingWorkbenchRuntimeInboxChannelPayload,
  unpairedCodingWorkbenchRuntimeRevertChannelPayload,
  validateCodingWorkbenchRuntimeCommandsChannelPayload,
  validateCodingWorkbenchRuntimeInboxChannelPayload,
  validateCodingWorkbenchRuntimeReadiness,
  validateCodingWorkbenchRuntimeRevertChannelPayload,
  validateCodingWorkbenchRuntimeSnapshot,
  validateCodingWorkbenchRuntimeSseEvent,
  type CodingWorkbenchRunMemoriesChannelPayload,
  type CodingWorkbenchRuntimeCommandsChannelPayload,
  type CodingWorkbenchRuntimeInboxChannelPayload,
  type CodingWorkbenchRuntimeInboxRequest,
  type CodingWorkbenchRuntimeRevertChannelPayload,
  type CodingWorkbenchRuntimeRevertRequest,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  unpairedCodingWorkbenchRuntimeSkillsChannelPayload,
  validateCodingWorkbenchRuntimeSkillsChannelPayload,
} from "@oscharko-dev/keiko-contracts/runtime/coding-skill-discovery";
import {
  unpairedCodingWorkbenchRuntimeResearchChannelPayload,
  validateCodingWorkbenchRuntimeResearchChannelPayload,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-research";
import {
  isWorkbenchDescriptionDraftReview,
  type WorkbenchDescriptionDraftReview,
} from "@oscharko-dev/keiko-contracts/runtime/workbench-description-status";
import {
  parseCodingWorkbenchMcpAuthorizationStart,
  parseCodingWorkbenchMcpAuthorizationStatus,
  parseCodingWorkbenchRuntimeMcpChannelPayload,
  unpairedCodingWorkbenchRuntimeMcpChannelPayload,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import type { ClientCodingRuntimeCall } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { ApiError } from "./api";
import { bffFetchJson, bffRequestErrorKind, newClientCorrelationId } from "./http";
import { withWorkbenchSlot } from "./workbench-slot";
import {
  repairLocalCodingAppSessionWithEvidence,
  reportCodingAppSessionUnpairedRead,
} from "./coding-app-session-client";
import { reportClientDiagnostic } from "./client-diagnostics";
import { reportCodingWorkbenchRequestTimeout } from "./coding-workbench-request-timeout";
import { runtimeIssueFailure, runtimeModelRefusal } from "./coding-workbench-issue-errors";
import { secureRandomId } from "./secure-random";

const RUNTIME_ROOT = "/api/coding-workbench/runtime";

// Reads and controls have measured client deadlines (#4109). Status and snapshot reads measured
// 6 ms at p95 and Stop measured 2,558 ms. Unmeasured run controls keep their existing 60 s bound.
// Start and recovery Retry may wait for gateway readiness. Their caller can cancel that wait
// while the server owns readiness and native startup deadlines (ADR-0137, ADR-0187).
const RUNTIME_STATUS_TIMEOUT_MS = 10_000;
const RUNTIME_STOP_TIMEOUT_MS = 15_000;
const RUNTIME_MUTATION_TIMEOUT_MS = 60_000;

// Exhaustive over the closed report vocabulary: a new call kind cannot ship without a decision on
// its deadline.
const RUNTIME_CALL_DEADLINE_MS: Readonly<Record<ClientCodingRuntimeCall, number | null>> = {
  status: RUNTIME_STATUS_TIMEOUT_MS,
  readiness: RUNTIME_STATUS_TIMEOUT_MS,
  snapshot: RUNTIME_STATUS_TIMEOUT_MS,
  start: null,
  stop: RUNTIME_STOP_TIMEOUT_MS,
  approval: RUNTIME_MUTATION_TIMEOUT_MS,
  takeover: RUNTIME_MUTATION_TIMEOUT_MS,
  retry: null,
  pause: RUNTIME_MUTATION_TIMEOUT_MS,
  resume: RUNTIME_MUTATION_TIMEOUT_MS,
  "follow-up": RUNTIME_MUTATION_TIMEOUT_MS,
  revert: RUNTIME_MUTATION_TIMEOUT_MS,
  inbox: RUNTIME_MUTATION_TIMEOUT_MS,
  "research-revoke": RUNTIME_MUTATION_TIMEOUT_MS,
  "question-answer": RUNTIME_MUTATION_TIMEOUT_MS,
  "question-reject": RUNTIME_MUTATION_TIMEOUT_MS,
};

/** The closed code of a request that hit its own deadline (see `codingWorkbenchRuntimeApiError`). */
export const RUNTIME_REQUEST_TIMEOUT_CODE = "CODING_RUNTIME_REQUEST_TIMEOUT";

function isDeadlineError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "TimeoutError";
}

/**
 * Why a mutation's client wait ended without an answer: Stop took its place. The request may still
 * be applied by the server; the run state reconciles through the Stop answer or a re-read. It is
 * not a failure of the mutation and never a timeout, so nothing reports it as either.
 */
export class CodingWorkbenchPreemptedError extends Error {
  constructor() {
    super("The request was preempted by Stop.");
    this.name = "CodingWorkbenchPreemptedError";
  }
}

export function isCodingWorkbenchPreempted(error: unknown): error is CodingWorkbenchPreemptedError {
  return error instanceof CodingWorkbenchPreemptedError;
}

/**
 * Sends one runtime request under its call kind's deadline and the caller's own signal. The request
 * carries a correlation id minted here, so an expired deadline (which fails the request before any
 * response could carry an id) is still reported under the id the BFF would have logged it by. Only
 * the call's own deadline is a timeout: a caller's abort, a preemption and a server refusal are not.
 */
async function sendRuntimeRequest<T>(
  call: ClientCodingRuntimeCall,
  callerSignal: AbortSignal | undefined,
  send: (signal: AbortSignal | null, correlationId: string) => Promise<T>,
  correlationId: string = newClientCorrelationId(),
): Promise<T> {
  const deadlineMs = RUNTIME_CALL_DEADLINE_MS[call];
  if (deadlineMs === null) return send(callerSignal ?? null, correlationId);
  const deadline = AbortSignal.timeout(deadlineMs);
  const signal = callerSignal === undefined ? deadline : AbortSignal.any([callerSignal, deadline]);
  try {
    return await send(signal, correlationId);
  } catch (error) {
    if (deadline.aborted && isDeadlineError(error)) {
      reportCodingWorkbenchRequestTimeout(call, deadlineMs, correlationId);
    }
    throw error;
  }
}

export interface CodingWorkbenchRuntimeApiError {
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  /**
   * The request correlation id for this failure when the transport carried one (RB-6). Surfaces on
   * mutation alerts as the copyable support id tying the visible failure to exactly one redacted
   * server-side diagnostic record — a rejected start must never be a dead button (F-09a).
   */
  readonly correlationId?: string;
  readonly issueBindingFailure?: CodingWorkbenchIssueBindingFailure;
  readonly modelRefusalReason?: CodingWorkbenchModelRefusalReason;
  readonly revertRefusalReason?: CodingWorkbenchRevertRefusalReason;
  readonly widenedSelectionField?: CodingWorkbenchRetryWidenedField;
  readonly slotHold?: CodingWorkbenchSlotHold;
  /** The start waits for the person's word on working without the Windows sandbox, and why. */
  readonly unprotectedReason?: CodingWorkbenchUnprotectedReason;
}

/** Only the closed undo-refusal vocabulary can cross the browser's boundary. */
function revertRefusalFacts(value: unknown): {
  readonly revertRefusalReason?: CodingWorkbenchRevertRefusalReason;
} {
  if (typeof value !== "object" || value === null || !("revertRefusalReason" in value)) return {};
  const revertRefusalReason = CODING_WORKBENCH_REVERT_REFUSAL_REASONS.find(
    (reason) => reason === value.revertRefusalReason,
  );
  return revertRefusalReason === undefined ? {} : { revertRefusalReason };
}

/** Only the closed Retry-field vocabulary (#4698) can cross the browser's boundary. */
function runtimeWidenedSelectionField(
  value: unknown,
): CodingWorkbenchRetryWidenedField | undefined {
  if (typeof value !== "object" || value === null || !("widenedSelectionField" in value))
    return undefined;
  const field = value.widenedSelectionField;
  return CODING_WORKBENCH_RETRY_WIDENED_FIELDS.find((known) => known === field);
}

const UNPROTECTED_CHOICE_REQUIRED_CODE = "CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED";

function runtimeUnprotectedReason(
  error: unknown,
  code: string,
): CodingWorkbenchUnprotectedReason | undefined {
  if (code !== UNPROTECTED_CHOICE_REQUIRED_CODE) return undefined;
  if (typeof error !== "object" || error === null || !("unprotectedReason" in error))
    return undefined;
  return CODING_WORKBENCH_UNPROTECTED_REASONS.find((reason) => reason === error.unprotectedReason);
}

/** The closed refusal facts a refused runtime request may name; each crosses only when known. */
function runtimeRefusalFacts(
  error: unknown,
  code: string,
): Pick<
  CodingWorkbenchRuntimeApiError,
  | "issueBindingFailure"
  | "modelRefusalReason"
  | "revertRefusalReason"
  | "widenedSelectionField"
  | "slotHold"
  | "unprotectedReason"
> {
  const issueBindingFailure = runtimeIssueFailure(error);
  const modelRefusalReason = runtimeModelRefusal(error);
  const widenedSelectionField = runtimeWidenedSelectionField(error);
  const slotHold =
    code === "CODING_RUNTIME_ACTIVE_RUN_CONFLICT" &&
    typeof error === "object" &&
    error !== null &&
    "slotHold" in error
      ? CODING_WORKBENCH_SLOT_HOLDS.find((hold) => hold === error.slotHold)
      : undefined;
  const unprotectedReason = runtimeUnprotectedReason(error, code);
  return {
    ...(slotHold === undefined ? {} : { slotHold }),
    ...(unprotectedReason === undefined ? {} : { unprotectedReason }),
    ...(issueBindingFailure === undefined ? {} : { issueBindingFailure }),
    ...(modelRefusalReason === undefined ? {} : { modelRefusalReason }),
    ...(widenedSelectionField === undefined ? {} : { widenedSelectionField }),
    ...revertRefusalFacts(error),
  };
}

export function codingWorkbenchRuntimeApiError(error: unknown): CodingWorkbenchRuntimeApiError {
  if (error instanceof ApiError) {
    return {
      code: error.code,
      message: error.message,
      retryable:
        error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500,
      ...(error.correlationId === undefined ? {} : { correlationId: error.correlationId }),
      ...runtimeRefusalFacts(error, error.code),
    };
  }
  if (isDeadlineError(error)) {
    return {
      code: RUNTIME_REQUEST_TIMEOUT_CODE,
      message: "The runtime request did not answer in time.",
      retryable: true,
    };
  }
  return {
    code: "CODING_RUNTIME_CLIENT_ERROR",
    message: error instanceof Error ? error.message : "The runtime request failed.",
    retryable: true,
  };
}

export function codingWorkbenchFailureStatus(
  error: CodingWorkbenchRuntimeApiError,
): "unavailable" | "error" {
  return error.code.includes("UNAVAILABLE") ? "unavailable" : "error";
}

export function newCodingWorkbenchRuntimeRequestId(): string {
  return secureRandomId("ui");
}

export function codingWorkbenchRuntimeActionError(message: string): Error {
  return new ApiError("CODING_RUNTIME_ACTION_UNAVAILABLE", message, 409);
}

// U-22: every run-scoped channel read answers a window without a session with the constant
// `{ session: "unpaired" }` projection and HTTP 200. The window's one pairing owner is told, so a
// restarted Keiko becomes one stated pairing state instead of a per-surface read failure.
function unpairedObserved<T>(payload: T): T {
  if (typeof payload === "object" && payload !== null && "session" in payload) {
    if (payload.session === "unpaired") reportCodingAppSessionUnpairedRead();
  }
  return payload;
}

function validated<T>(
  path: string,
  value: unknown,
  validator: (candidate: unknown) => CodingWorkbenchValidationResult<T>,
): T {
  const result = validator(value);
  if (result.ok) return unpairedObserved(result.value);
  throw new ApiError(
    "CONTRACT_VALIDATION_FAILED",
    `BFF response for ${path} failed contract validation.`,
    502,
  );
}

function parsedOrRefused<T>(path: string, value: T | undefined): T {
  if (value !== undefined) return unpairedObserved(value);
  throw new ApiError(
    "CONTRACT_VALIDATION_FAILED",
    `BFF response for ${path} failed contract validation.`,
    502,
  );
}

function snapshotValidator(path: string, value: unknown): CodingWorkbenchRuntimeSnapshot {
  return validated(path, value, validateCodingWorkbenchRuntimeSnapshot);
}

function readinessValidator(path: string, value: unknown): CodingWorkbenchRuntimeReadiness {
  return validated(path, value, validateCodingWorkbenchRuntimeReadiness);
}

function questionsValidator(
  path: string,
  value: unknown,
): CodingWorkbenchRuntimeQuestionsChannelPayload {
  return validated(path, value, validateCodingWorkbenchRuntimeQuestionsChannelPayload);
}

function researchChannelValidator(
  path: string,
  value: unknown,
): CodingWorkbenchRuntimeResearchChannelPayload {
  return validated(path, value, validateCodingWorkbenchRuntimeResearchChannelPayload);
}

function skillsChannelValidator(
  path: string,
  value: unknown,
): CodingWorkbenchRuntimeSkillsChannelPayload {
  return validated(path, value, validateCodingWorkbenchRuntimeSkillsChannelPayload);
}

function approvalReviewChannelValidator(
  path: string,
  value: unknown,
): CodingWorkbenchRuntimeApprovalReviewChannelPayload {
  return validated(path, value, validateCodingWorkbenchRuntimeApprovalReviewChannelPayload);
}

function revertChannelValidator(
  path: string,
  value: unknown,
): CodingWorkbenchRuntimeRevertChannelPayload {
  return validated(path, value, validateCodingWorkbenchRuntimeRevertChannelPayload);
}

function commandsChannelValidator(
  path: string,
  value: unknown,
): CodingWorkbenchRuntimeCommandsChannelPayload {
  return validated(path, value, validateCodingWorkbenchRuntimeCommandsChannelPayload);
}

function inboxChannelValidator(
  path: string,
  value: unknown,
): CodingWorkbenchRuntimeInboxChannelPayload {
  return validated(path, value, validateCodingWorkbenchRuntimeInboxChannelPayload);
}

export interface CodingWorkbenchDescriptionDraftResult {
  readonly outcome: "draft";
  readonly draft: WorkbenchDescriptionDraftReview;
}

function isDescriptionDraftResult(value: unknown): value is CodingWorkbenchDescriptionDraftResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return result.outcome === "draft" && isWorkbenchDescriptionDraftReview(result.draft);
}

function descriptionDraftValidator(
  proposalId: string,
  snapshotDigest: string,
  draftDigest: string,
): (path: string, value: unknown) => CodingWorkbenchDescriptionDraftResult {
  return (path, value): CodingWorkbenchDescriptionDraftResult => {
    if (
      isDescriptionDraftResult(value) &&
      value.draft.proposalId === proposalId &&
      value.draft.artifact.binding.snapshotDigest === snapshotDigest &&
      value.draft.artifact.artifactDigest === draftDigest
    ) {
      return value;
    }
    throw new ApiError(
      "CONTRACT_VALIDATION_FAILED",
      `BFF response for ${path} failed contract validation.`,
      502,
    );
  };
}

function runPath(runId: string, suffix = ""): string {
  return `${RUNTIME_ROOT}/runs/${encodeURIComponent(runId)}${suffix}`;
}

function enrichRuntimeIssueFailure(error: ApiError, envelope: unknown): void {
  Object.assign(error, runtimeRefusalFacts(envelope, error.code));
  if (
    typeof envelope === "object" &&
    envelope !== null &&
    "preBodySessionDenied" in envelope &&
    envelope.preBodySessionDenied === true
  ) {
    Object.assign(error, { preBodySessionDenied: true });
  }
}

interface PostSnapshotOptions {
  /** The Workbench the request belongs to; slot 0 sends none. */
  readonly workbenchSlot?: number | undefined;
  /** The caller repairs its own marked session refusal, so the shared client must not. */
  readonly ownsSessionRepair?: boolean;
}

function postSnapshot<T>(
  call: ClientCodingRuntimeCall,
  path: string,
  body: T,
  signal?: AbortSignal,
  repairedCorrelationId?: string,
  options: PostSnapshotOptions = {},
): Promise<CodingWorkbenchRuntimeSnapshot> {
  const { workbenchSlot, ownsSessionRepair = false } = options;
  // A replay after a repair, and a Start that repairs its own marked refusal, never let the shared
  // client start a second repair of the same refusal (#4673).
  const repairSession = repairedCorrelationId === undefined && !ownsSessionRepair;
  return sendRuntimeRequest(
    call,
    signal,
    (requestSignal, correlationId) =>
      bffFetchJson(
        path,
        withWorkbenchSlot(
          { method: "POST", cache: "no-store", body: JSON.stringify(body), signal: requestSignal },
          workbenchSlot,
        ),
        {
          validator: snapshotValidator,
          enrichError: enrichRuntimeIssueFailure,
          correlationId,
          ...(repairSession ? {} : { repairSession: false }),
        },
      ),
    repairedCorrelationId,
  );
}

// The BFF ingress (401 BROWSER_SESSION_REQUIRED) and the start route (403) both reject a stale app
// session before reading the request body and say so with an explicit marker. Only that marked
// refusal makes this one POST safe to repeat after the launcher-backed session has been repaired.
// Other mutation failures may have applied work and must never be replayed here.
function isPreBodyStartDenial(error: unknown): error is ApiError {
  if (!(error instanceof ApiError)) return false;
  const preBody = "preBodySessionDenied" in error && error.preBodySessionDenied === true;
  const ingress = error.status === 401 && error.code === "BROWSER_SESSION_REQUIRED";
  const startRoute =
    error.status === 403 && error.code === "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED";
  return preBody && (ingress || startRoute);
}

async function retryStartAfterSessionRepair(
  input: CodingWorkbenchRuntimeStartRequest,
  denied: ApiError,
  signal: AbortSignal | undefined,
  workbenchSlot: number | undefined,
): Promise<CodingWorkbenchRuntimeSnapshot> {
  const repair = await repairLocalCodingAppSessionWithEvidence(signal);
  signal?.throwIfAborted();
  const correlationId = denied.correlationId ?? newClientCorrelationId();
  const report = (outcome: "repair-failed" | "replayed" | "replay-failed"): void => {
    reportClientDiagnostic(`[keiko] coding start session repair: ${outcome}`, {
      correlationId,
      sessionRepairReport: {
        outcome,
        repairCorrelationId: repair.correlationId,
        ...(outcome === "repair-failed" && repair.errorKind !== undefined
          ? { errorKind: repair.errorKind }
          : {}),
      },
    });
  };
  if (!repair.repaired) {
    report("repair-failed");
    throw denied;
  }
  try {
    const snapshot = await postSnapshot(
      "start",
      `${RUNTIME_ROOT}/runs`,
      input,
      signal,
      correlationId,
      { workbenchSlot },
    );
    report("replayed");
    return snapshot;
  } catch (error) {
    reportClientDiagnostic("[keiko] coding start session repair: replay-failed", {
      correlationId,
      sessionRepairReport: {
        outcome: "replay-failed",
        repairCorrelationId: repair.correlationId,
        errorKind: bffRequestErrorKind(error),
      },
    });
    throw error;
  }
}

/** The revision-bound envelope shared by every serialized inline runtime operation. */
export interface CodingWorkbenchRuntimeOperationRequest {
  readonly requestId: string;
  readonly expectedRevision: number;
}

export interface CodingWorkbenchRuntimeQuestionRejectBody extends CodingWorkbenchRuntimeOperationRequest {
  readonly questionId: string;
}

/** The follow-up body is the shared wire contract, which also carries the optional primary agent. */
export type CodingWorkbenchRuntimeFollowUpBody = CodingWorkbenchRuntimeFollowUpRequest;

/** Pause binds to the run by id only; the server owns the transition guard. */
export interface CodingWorkbenchRuntimeLifecycleBody {
  readonly requestId: string;
}

// Bounded like the status read (U-45): the read used to carry no deadline and shared one in-flight
// request, so a first read that never settled stood in for every later one. A read with its own
// signal is never shared, which is what keeps one hung request from answering the rest.
// Readiness, status and start are the runtime calls that name no run, so they carry the Workbench
// slot in a header (owner decision 2026-12-12). Run routes address the durable run ID.
export function getCodingWorkbenchRuntimeReadiness(
  requestedMode: CodingWorkbenchMode,
  workbenchSlot?: number,
  opened = false,
): Promise<CodingWorkbenchRuntimeReadiness> {
  const query = new URLSearchParams({ requestedMode });
  if (opened) query.set("opened", "1");
  return sendRuntimeRequest("readiness", undefined, (signal, correlationId) =>
    bffFetchJson(
      `${RUNTIME_ROOT}/readiness?${query.toString()}`,
      withWorkbenchSlot({ cache: "no-store", signal }, workbenchSlot),
      { validator: readinessValidator, correlationId },
    ),
  );
}

export function getCodingWorkbenchRuntimeStatus(
  workbenchSlot?: number,
  admissionRequestId?: string,
): Promise<CodingWorkbenchRuntimeSnapshot> {
  const query =
    admissionRequestId === undefined
      ? ""
      : `?${new URLSearchParams({ admission: admissionRequestId }).toString()}`;
  return sendRuntimeRequest("status", undefined, (signal, correlationId) =>
    bffFetchJson(
      `${RUNTIME_ROOT}/status${query}`,
      withWorkbenchSlot({ cache: "no-store", signal }, workbenchSlot),
      { validator: snapshotValidator, correlationId },
    ),
  );
}

export function getCodingWorkbenchRuntimeSnapshot(
  runId: string,
): Promise<CodingWorkbenchRuntimeSnapshot> {
  return sendRuntimeRequest("snapshot", undefined, (signal, correlationId) =>
    bffFetchJson(
      runPath(runId),
      { cache: "no-store", signal },
      { validator: snapshotValidator, correlationId },
    ),
  );
}

// `signal` is the queue's preemption signal: Stop aborts the wait of a mutation it takes the place
// of (#4109). Bounded controls also observe their client deadline.
/** A run-scoped lifecycle POST: every one validates and returns the run's snapshot. */
function runSnapshotPost<Body>(
  call: ClientCodingRuntimeCall,
  suffix: string,
): (runId: string, input: Body, signal?: AbortSignal) => Promise<CodingWorkbenchRuntimeSnapshot> {
  return (runId, input, signal) => postSnapshot(call, runPath(runId, suffix), input, signal);
}

export async function startCodingWorkbenchRuntime(
  input: CodingWorkbenchRuntimeStartRequest,
  signal?: AbortSignal,
  workbenchSlot?: number,
): Promise<CodingWorkbenchRuntimeSnapshot> {
  try {
    // Start owns the repair of its marked pre-body refusal: one repair, then at most one replay.
    return await postSnapshot("start", `${RUNTIME_ROOT}/runs`, input, signal, undefined, {
      workbenchSlot,
      ownsSessionRepair: true,
    });
  } catch (error) {
    if (!isPreBodyStartDenial(error)) throw error;
    return retryStartAfterSessionRepair(input, error, signal, workbenchSlot);
  }
}

export const decideCodingWorkbenchRuntimeApproval =
  runSnapshotPost<CodingWorkbenchRuntimeApprovalDecisionRequest>("approval", "/approvals");

// The server refuses a stop whose `requestId` is not the run id (`isEndRequestConsistent`).
export const stopCodingWorkbenchRuntime = runSnapshotPost<CodingWorkbenchRuntimeStopRequest>(
  "stop",
  "/stop",
);

// Likewise for a takeover: `requestId` must equal `runId`.
export const takeOverCodingWorkbenchRuntime =
  runSnapshotPost<CodingWorkbenchRuntimeTakeoverRequest>("takeover", "/takeover");

export const retryCodingWorkbenchRuntime = runSnapshotPost<CodingWorkbenchRuntimeRetryRequest>(
  "retry",
  "/retry",
);

export const pauseCodingWorkbenchRuntime = runSnapshotPost<CodingWorkbenchRuntimeLifecycleBody>(
  "pause",
  "/pause",
);

export const resumeCodingWorkbenchRuntime = runSnapshotPost<CodingWorkbenchRuntimeResumeRequest>(
  "resume",
  "/resume",
);

export const submitCodingWorkbenchRuntimeFollowUp =
  runSnapshotPost<CodingWorkbenchRuntimeFollowUpBody>("follow-up", "/follow-up");

/**
 * Undo the run's newest turn or restore an undo (B3, S04). The server stops the turn in flight, if
 * any, and restores the workspace files that turn changed; the run stays live until it is stopped.
 */
export const revertCodingWorkbenchRuntime = runSnapshotPost<CodingWorkbenchRuntimeRevertRequest>(
  "revert",
  "/revert",
);

/**
 * Reads what an undo would do or has done over the authenticated app-session channel: counts only,
 * never a path. Absent `revert` means the run offers no undo; an unpaired window receives the
 * constant `{ session: "unpaired" }` projection instead of an error.
 */
export function getCodingWorkbenchRuntimeRevertState(
  runId: string,
  signal?: AbortSignal,
): Promise<CodingWorkbenchRuntimeRevertChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/revert"),
    { cache: "no-store", ...(signal ? { signal } : {}) },
    {
      validator: revertChannelValidator,
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRuntimeRevertChannelPayload()),
    },
  );
}

/**
 * Lists the slash commands a live run's runtime offers over the authenticated app-session channel
 * (ADR-0137 D10). The names and descriptions are runtime-authored display text, bounded by the
 * contract validator. Absent `commands` means the run offers none or could not list them; an
 * unpaired window receives the constant `{ session: "unpaired" }` projection instead of an error.
 */
export function fetchCodingWorkbenchRuntimeCommands(
  runId: string,
  init?: { readonly signal?: AbortSignal | undefined },
): Promise<CodingWorkbenchRuntimeCommandsChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/commands"),
    { cache: "no-store", ...(init?.signal ? { signal: init.signal } : {}) },
    {
      validator: commandsChannelValidator,
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRuntimeCommandsChannelPayload()),
    },
  );
}

/**
 * Lists a live native run's MCP servers over the authenticated app-session channel (#3903 AC3):
 * each admitted server's name, a closed status and whether it authorizes through OAuth. Absent
 * `servers` means the run offers none; an unpaired window receives `{ session: "unpaired" }`.
 */
export function fetchCodingWorkbenchRuntimeMcp(
  runId: string,
  init?: { readonly signal?: AbortSignal | undefined },
): Promise<CodingWorkbenchRuntimeMcpChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/mcp"),
    { cache: "no-store", ...(init?.signal ? { signal: init.signal } : {}) },
    {
      validator: (path, value) =>
        parsedOrRefused(path, parseCodingWorkbenchRuntimeMcpChannelPayload(value)),
      unpairedProjection: () => unpairedObserved(unpairedCodingWorkbenchRuntimeMcpChannelPayload()),
    },
  );
}

/**
 * The memories a run used, start context and mid-run recalls, over the authenticated app-session
 * channel (MemoriaViva in the Workbench). An unpaired window receives `{ session: "unpaired" }`.
 */
export function fetchCodingWorkbenchRunMemories(
  runId: string,
  init?: { readonly signal?: AbortSignal | undefined },
): Promise<CodingWorkbenchRunMemoriesChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/memories"),
    { cache: "no-store", ...(init?.signal ? { signal: init.signal } : {}) },
    {
      validator: (path, value) =>
        parsedOrRefused(path, parseCodingWorkbenchRunMemoriesChannelPayload(value)),
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRunMemoriesChannelPayload()),
    },
  );
}

/**
 * Starts the runtime's own OAuth authorization of one MCP server. The server answers with an
 * authorization URL only once it addresses the validated endpoint of the operator's expected issuer;
 * the human opens it in their browser and the runtime's loopback callback completes the attempt.
 */
export function startCodingWorkbenchMcpAuthorization(
  runId: string,
  server: string,
): Promise<CodingWorkbenchMcpAuthorizationStart> {
  return bffFetchJson(
    runPath(runId, "/mcp/authorization"),
    { method: "POST", cache: "no-store", body: JSON.stringify({ server }) },
    {
      validator: (path, value) =>
        parsedOrRefused(path, parseCodingWorkbenchMcpAuthorizationStart(value)),
    },
  );
}

/** Reads, or with `cancel` abandons, an authorization attempt started for `server`. */
export function readCodingWorkbenchMcpAuthorization(
  runId: string,
  request: { readonly server: string; readonly attemptId: string },
  cancel = false,
): Promise<CodingWorkbenchMcpAuthorizationStatus> {
  return bffFetchJson(
    runPath(runId, cancel ? "/mcp/authorization/cancel" : "/mcp/authorization/status"),
    { method: "POST", cache: "no-store", body: JSON.stringify(request) },
    {
      validator: (path, value) =>
        parsedOrRefused(path, parseCodingWorkbenchMcpAuthorizationStatus(value)),
    },
  );
}

/**
 * Withdraw a message waiting for the running turn, or change a queued one to Send now (S07, ADR-0137
 * D10). Bound to the observed revision like a follow-up; the server proves the message is one the
 * operator delivered into this turn and answers one the runtime already took as delivered.
 */
export const submitCodingWorkbenchRuntimeInboxAction =
  runSnapshotPost<CodingWorkbenchRuntimeInboxRequest>("inbox", "/inbox");

/**
 * Reads the messages still waiting for the running turn over the authenticated app-session channel:
 * the id, the delivery and the operator's own one-line preview, in the order the model receives
 * them. Absent `items` means the run offers none; an unpaired window receives the constant
 * `{ session: "unpaired" }` projection instead of an error.
 */
export function fetchCodingWorkbenchRuntimeInbox(
  runId: string,
  init?: { readonly signal?: AbortSignal | undefined },
): Promise<CodingWorkbenchRuntimeInboxChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/inbox"),
    { cache: "no-store", ...(init?.signal ? { signal: init.signal } : {}) },
    {
      validator: inboxChannelValidator,
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRuntimeInboxChannelPayload()),
    },
  );
}

/**
 * Revoke the live internet research grant. The server drops the grant for the parent run and every
 * child in one revision bump; general runtime snapshots never carry grant content (#2644).
 */
export const revokeCodingWorkbenchRuntimeResearchGrant =
  runSnapshotPost<CodingWorkbenchRuntimeResearchRevokeRequest>(
    "research-revoke",
    "/research/revoke",
  );

/**
 * Read pending and approved research state over the authenticated app-session channel. Both the
 * proposed and granted domains are model-selected content and therefore never ride the general
 * runtime snapshot (#2387, #2644).
 */
export function getCodingWorkbenchRuntimeResearch(
  runId: string,
  signal?: AbortSignal,
): Promise<CodingWorkbenchRuntimeResearchChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/research"),
    { cache: "no-store", ...(signal ? { signal } : {}) },
    {
      validator: researchChannelValidator,
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRuntimeResearchChannelPayload()),
    },
  );
}

/**
 * Read the approved skills of a run over the authenticated app-session channel (#3417): every
 * approved skill with the readiness the catalog can tell. The record is closed and body-free, and an
 * unpaired browser receives the constant re-pair projection instead.
 */
export function getCodingWorkbenchRuntimeSkills(
  runId: string,
  signal?: AbortSignal,
): Promise<CodingWorkbenchRuntimeSkillsChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/skills"),
    { cache: "no-store", ...(signal ? { signal } : {}) },
    {
      validator: skillsChannelValidator,
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRuntimeSkillsChannelPayload()),
    },
  );
}

/**
 * Read the reviewable facts of the pending edit approval over the authenticated app-session channel
 * (#2802): which workspace-relative files it would write and how large the change is. The paths are
 * model-selected content and therefore never ride the general runtime snapshot (#2644); no patch
 * bytes and no model prose cross this boundary. An unpaired window receives the constant
 * `{ session: "unpaired" }` projection instead of an error.
 */
export function getCodingWorkbenchRuntimeApprovalReview(
  runId: string,
  signal?: AbortSignal,
): Promise<CodingWorkbenchRuntimeApprovalReviewChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/approval-review"),
    { cache: "no-store", ...(signal ? { signal } : {}) },
    {
      validator: approvalReviewChannelValidator,
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRuntimeApprovalReviewChannelPayload()),
    },
  );
}

/** Reads the exact transient server-held draft for a generic run with no pull-request target. */
export function getCodingWorkbenchRuntimeDescriptionDraft(
  runId: string,
  proposalId: string,
  snapshotDigest: string,
  draftDigest: string,
  signal?: AbortSignal,
): Promise<CodingWorkbenchDescriptionDraftResult> {
  const query = new URLSearchParams({ proposalId, snapshotDigest });
  const path = `${runPath(runId, "/description-draft")}?${query.toString()}`;
  return bffFetchJson(
    path,
    { cache: "no-store", ...(signal ? { signal } : {}) },
    { validator: descriptionDraftValidator(proposalId, snapshotDigest, draftDigest) },
  );
}

/**
 * List the run's required questions over the authenticated app-session channel (#2478). The server
 * keeps the run revision unchanged because listing is a read. An unpaired window receives the
 * constant content-free
 * `{ session: "unpaired", questions: [] }` projection instead of an error.
 */
export function listCodingWorkbenchRuntimeQuestions(
  runId: string,
  input: CodingWorkbenchRuntimeOperationRequest,
  signal?: AbortSignal,
): Promise<CodingWorkbenchRuntimeQuestionsChannelPayload> {
  return bffFetchJson(
    runPath(runId, "/questions"),
    {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify(input),
      ...(signal ? { signal } : {}),
    },
    {
      validator: questionsValidator,
      unpairedProjection: () =>
        unpairedObserved(unpairedCodingWorkbenchRuntimeQuestionsChannelPayload()),
    },
  );
}

// The answer body imports the contract type directly (epic #3384 defect A) rather than
// re-declaring the requestId/expectedRevision/questionId/answers shape locally: the server route
// parses this exact wire body with parseCodingWorkbenchRuntimeQuestionAnswerRequest, so there is
// exactly one definition of what an answer looks like, not two that can drift apart.
export const answerCodingWorkbenchRuntimeQuestion =
  runSnapshotPost<CodingWorkbenchRuntimeQuestionAnswerRequest>(
    "question-answer",
    "/questions/answer",
  );

export const rejectCodingWorkbenchRuntimeQuestion =
  runSnapshotPost<CodingWorkbenchRuntimeQuestionRejectBody>("question-reject", "/questions/reject");

export function parseCodingWorkbenchRuntimeEvent(data: string): CodingWorkbenchRuntimeSseEvent {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new ApiError(
      "CODING_RUNTIME_STREAM_INVALID",
      "The runtime event stream returned an invalid event.",
      502,
    );
  }
  return validated("runtime event stream", value, validateCodingWorkbenchRuntimeSseEvent);
}
