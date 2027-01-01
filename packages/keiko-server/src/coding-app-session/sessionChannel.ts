import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
// The authenticated local app-session channel primitive (ADR-0141 D2, D3, D6).
//
// This is the runtime-neutral core the later waves build on: pairing issues a session through the
// pairing port; reads project a bounded content payload only for a valid session, and fail closed to
// the byte-identical content-free projection otherwise — never an error that reveals whether a session
// or protected content exists. The channel is pure logic and owns no transport; the routes handle
// HTTP, cookies, and streaming. A content source is injected (W1.6+ feeds transcript/plan/diffs); in
// this wave production leaves it absent, so even a paired session reads content-free until W1.5.

import type {
  CodingSafeActivityAnswerPage,
  CodingSafeActivityTextPart,
  CodingSafeActivitySentPicture,
  CodingSafeActivityToolDetail,
} from "@oscharko-dev/keiko-contracts";
import {
  contentFreeCodingAppSessionAnswerResponse,
  contentFreeCodingAppSessionChannelSnapshot,
  contentFreeCodingAppSessionSentPictureResponse,
  contentFreeCodingAppSessionToolDetailResponse,
  validateCodingAppSessionAnswerResponse,
  validateCodingAppSessionChannelContent,
  validateCodingAppSessionChannelSnapshot,
  validateCodingAppSessionSentPictureResponse,
  validateCodingAppSessionToolDetailResponse,
  type CodingAppSessionAnswerResponse,
  type CodingAppSessionChannelContent,
  type CodingAppSessionChannelSnapshot,
  type CodingAppSessionSentPictureResponse,
  type CodingAppSessionToolDetailResponse,
} from "./channelContract.js";
import {
  SESSION_PAIRING_DENIAL_REASONS,
  isWellFormedSessionPairingAttestation,
  type SessionPairingPort,
} from "./sessionPairingPort.js";
import type { PairingHold } from "./pairingHold.js";
import type {
  AppSession,
  SessionMint,
  SessionProofObservation,
  SessionProofRefusalReason,
  SessionProofStanding,
  SessionRegistry,
} from "./sessionRegistry.js";
import type { BrowserApprovalService, WindowRenewalCookie } from "./browserApproval.js";
import {
  contentFreeErrorClass,
  type ServerDiagnosticSink,
  type ServerDiagnosticSummary,
} from "../diagnostics-log.js";

export const CODING_APP_SESSION_MAX_LIVE_STREAMS = 32;

/** Source of the bounded content a paired session may read. Absent means the channel is content-free. */
export interface CodingAppSessionContentSource {
  readonly contentFor: (session: AppSession) => CodingAppSessionChannelContent | null;
  readonly subscribeContent?:
    | ((listener: (content: CodingAppSessionChannelContent | null) => void) => {
        readonly admitted: boolean;
        readonly detach: () => void;
      })
    | undefined;
  /** One page of a retained assistant answer the content names; absent serves no page. */
  readonly answerPageFor?:
    ((request: CodingAppSessionAnswerRequest) => CodingSafeActivityAnswerPage | null) | undefined;
  /** The texts of one call the content lists, held when its row shed them; absent serves none. */
  readonly toolDetailFor?:
    | ((request: CodingAppSessionToolDetailRequest) => CodingSafeActivityToolDetail | null)
    | undefined;
  /** One picture a listed message was sent with; absent serves none. */
  readonly sentPictureFor?:
    | ((request: CodingAppSessionSentPictureRequest) => CodingSafeActivitySentPicture | null)
    | undefined;
}

/** Which sent picture a paired session asks for; read from the request, so untrusted. */
export interface CodingAppSessionSentPictureRequest {
  readonly runId: string;
  readonly messageId: string;
  readonly index: number;
}

/** Which call's detail a paired session asks for; read from the request, so untrusted. */
export interface CodingAppSessionToolDetailRequest {
  readonly runId: string;
  readonly callId: string;
}

/** Which page of which answer a paired session asks for; read from the request, so untrusted. */
export interface CodingAppSessionAnswerRequest {
  readonly runId: string;
  readonly messageId: string;
  readonly part: CodingSafeActivityTextPart;
  readonly offset: number;
}

/**
 * How a session issuance relates to the credential the browser presented with it (#4370).
 * `no-credential` presented none (or an unreadable one); `live-credential` still held a valid
 * session; `ended-credential` held one this process issued that is no longer valid (expired,
 * revoked or evicted); `after-restart` held a session id this process never issued, which an
 * earlier process explains (a foreign value looks the same). Evidence only; it grants nothing.
 */
export type SessionReconnectKind =
  "no-credential" | "live-credential" | "ended-credential" | "after-restart";

export function classifyReconnect(standing: SessionProofStanding): SessionReconnectKind {
  switch (standing.presented) {
    case "valid":
      return "live-credential";
    case "ended":
      return "ended-credential";
    case "unknown":
      return "after-restart";
    default:
      return "no-credential";
  }
}

/**
 * Why a pairing was refused, for the server's own Activity Log only: the port's closed reasons, plus
 * `authority-unavailable` when this process has no pairing authority at all (#4801).
 */
export const CODING_APP_SESSION_PAIR_DENIAL_REASONS = [
  ...SESSION_PAIRING_DENIAL_REASONS,
  "authority-unavailable",
  "unconfined-run",
] as const;
export type CodingAppSessionPairDenialReason =
  (typeof CODING_APP_SESSION_PAIR_DENIAL_REASONS)[number];

export type CodingAppSessionPairResult =
  | {
      readonly paired: true;
      readonly cookieToken: string;
      readonly capacityDecision?: SessionMint["capacityDecision"];
      readonly reconnect: SessionReconnectKind;
      /** Set when the pairing window presented a renewal key. */
      readonly windowRenewal?: WindowRenewalCookie;
    }
  | { readonly paired: false; readonly reason: CodingAppSessionPairDenialReason };

export type CodingAppSessionRotateResult =
  | {
      readonly rotated: true;
      readonly cookieToken: string;
      readonly maxAgeSeconds: number;
      readonly activeOperationCount: number;
    }
  | { readonly rotated: false; readonly status?: "deferred" };

export type CodingAppSessionRepairFailureReason =
  SessionProofRefusalReason | "lifetime-insufficient" | "proof-unavailable";

export type CodingAppSessionEnsureResult =
  | { readonly status: "active"; readonly maxAgeSeconds: number }
  | { readonly status: "unavailable"; readonly reason?: CodingAppSessionRepairFailureReason };

/** The key the pairing window holds, and the origin it speaks from. */
export interface PairingWindow {
  readonly key: unknown;
  readonly origin: string;
}

export interface CodingAppSessionChannel {
  readonly browserApproval?: BrowserApprovalService | undefined;
  /** `presentedProof` is the credential the pairing browser sent, for reconnect evidence only. */
  readonly pair: (
    attestation: unknown,
    presentedProof?: string,
    window?: PairingWindow,
    heldRenewal?: string,
  ) => CodingAppSessionPairResult;
  /** True while work without a sandbox keeps the channel from pairing a new browser. */
  readonly pairingHeld?: (() => boolean) | undefined;
  readonly ensureLocalSession: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => CodingAppSessionEnsureResult;
  readonly snapshot: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => CodingAppSessionChannelSnapshot;
  /**
   * One page of a retained answer for a valid session; the same page-free response for every
   * invalid presentation and every answer there is none of (ADR-0141 D6).
   */
  readonly answerPage: (
    cookieToken: string | undefined,
    request: CodingAppSessionAnswerRequest,
    observation?: SessionProofObservation,
  ) => CodingAppSessionAnswerResponse;
  /**
   * The texts of one call for a valid session; the same detail-free response for every invalid
   * presentation and every call there is no detail of (ADR-0141 D6).
   */
  readonly toolDetail: (
    cookieToken: string | undefined,
    request: CodingAppSessionToolDetailRequest,
    observation?: SessionProofObservation,
  ) => CodingAppSessionToolDetailResponse;
  /**
   * One sent picture for a valid session; the same picture-free response for every invalid
   * presentation and every picture there is none of (ADR-0141 D6).
   */
  readonly sentPicture: (
    cookieToken: string | undefined,
    request: CodingAppSessionSentPictureRequest,
    observation?: SessionProofObservation,
  ) => CodingAppSessionSentPictureResponse;
  readonly rotate: (
    cookieToken: string | undefined,
    correlationId?: string,
  ) => CodingAppSessionRotateResult;
  /**
   * Revoke the session behind a presented cookie: true when one was revoked, false for an absent,
   * invalid, revoked or expired presentation, which leaves nothing to revoke.
   */
  readonly signOut: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
    heldRenewal?: string,
  ) => boolean;
  readonly sessionCount: () => number;
  /** Reconnect evidence for a presented proof; see `SessionProofStanding`. */
  readonly proofStanding?: (cookieToken: string | undefined) => SessionProofStanding;
  /**
   * Verify a presented cookie token into its live session, or `undefined` for every invalid,
   * revoked, or expired presentation. This is the read-authority primitive the W1.5 route guard
   * (and the later W1.6–W1.9 content surfaces) enforce content-bearing reads with (#2478).
   * Admission can check a proof without renewing inactivity before the handler knows its work.
   */
  readonly verifySession: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
    options?: { readonly refreshInactivity: boolean },
  ) => AppSession | undefined;
  /** Explicit request activity protects only idle expiry and returns idempotent cleanup. */
  readonly beginOperation: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => (() => void) | undefined;
  readonly observeAdmissionAuthority?: SessionRegistry["observeAdmissionAuthority"];
  readonly inspectOperationCount?: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => number | undefined;
  /**
   * Non-touching: whether an issued session id still names a live session, and, given its proof
   * generation, whether that proof was not rotated since; never refreshes it.
   */
  readonly isSessionLive?: (sessionId: string, rotationCount?: number) => boolean;
  /** Whether this exact proof ended because its time ran out, never by a sign-out or withdrawal. */
  readonly sessionRanOut?: (sessionId: string, rotationCount: number) => boolean;
  readonly subscribe: (
    cookieToken: string | undefined,
    listener: (snapshot: CodingAppSessionChannelSnapshot) => boolean,
    options?: {
      readonly deferAdmissionReleaseOnBackpressure?: boolean;
      readonly observation?: SessionProofObservation;
    },
  ) => {
    readonly snapshot: CodingAppSessionChannelSnapshot;
    readonly live: boolean;
    readonly stop: () => void;
    readonly detach: () => void;
    /**
     * The transport found its peer not draining within its bound (KEIKO-0225): record one
     * body-free `sse-backpressure` diagnostic and stop publishing, exactly as for a listener that
     * answered `false`. A no-op once the subscription is no longer live.
     */
    readonly reportBackpressure: () => void;
  };
}

export interface CodingAppSessionChannelDeps {
  readonly registry: SessionRegistry;
  readonly browserApproval?: BrowserApprovalService | undefined;
  /** Absent = fail-closed production posture: no session issuable, every read content-free. */
  readonly pairingPort?: SessionPairingPort | undefined;
  /** Refuses new pairings while a run or check without a sandbox goes on (ADR-0141 D2). */
  readonly pairingHold?: Pick<PairingHold, "held" | "refuses"> | undefined;
  /** Absent = channel serves content-free even to a paired session (this wave's production posture). */
  readonly contentSource?: CodingAppSessionContentSource | undefined;
  /**
   * When present, mid-stream listener failures (a `false` return or a throw from the SSE writer)
   * are recorded as one redacted operator record per subscriber. Previously the failure was
   * silently swallowed and the wire detached — the operator saw a dropped stream with nothing to
   * diagnose. KEIKO-0225.
   */
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  /**
   * The live-stream bound this channel counts against. Parallel Coding Workbenches (#4681) each
   * have a channel; they share one admission, so the bound holds for the process, not per slot.
   * Absent = the channel keeps its own.
   */
  readonly liveAdmission?: LiveSubscriptionAdmission | undefined;
}

function projectContent(
  session: AppSession,
  contentSource: CodingAppSessionContentSource | undefined,
): CodingAppSessionChannelSnapshot {
  if (contentSource === undefined) return contentFreeCodingAppSessionChannelSnapshot();
  const content = contentSource.contentFor(session);
  if (content === null || !validateCodingAppSessionChannelContent(content).ok) {
    return contentFreeCodingAppSessionChannelSnapshot();
  }
  const snapshot: CodingAppSessionChannelSnapshot = {
    schemaVersion: contentFreeCodingAppSessionChannelSnapshot().schemaVersion,
    content,
  };
  // Never emit a snapshot that would breach the aggregate budget; fail closed to content-free.
  return validateCodingAppSessionChannelSnapshot(snapshot).ok
    ? snapshot
    : contentFreeCodingAppSessionChannelSnapshot();
}

function snapshotForContent(
  content: CodingAppSessionChannelContent | null,
): CodingAppSessionChannelSnapshot {
  if (content === null || !validateCodingAppSessionChannelContent(content).ok) {
    return contentFreeCodingAppSessionChannelSnapshot();
  }
  const snapshot: CodingAppSessionChannelSnapshot = {
    schemaVersion: contentFreeCodingAppSessionChannelSnapshot().schemaVersion,
    content,
  };
  return validateCodingAppSessionChannelSnapshot(snapshot).ok
    ? snapshot
    : contentFreeCodingAppSessionChannelSnapshot();
}

function projectToolDetail(
  contentSource: CodingAppSessionContentSource | undefined,
  request: CodingAppSessionToolDetailRequest,
): CodingAppSessionToolDetailResponse {
  const detail = contentSource?.toolDetailFor?.(request) ?? null;
  const response: CodingAppSessionToolDetailResponse = {
    ...contentFreeCodingAppSessionToolDetailResponse(),
    detail,
  };
  // Never serve detail that breaks the published contract; fail closed to the detail-free response.
  return detail?.runId === request.runId &&
    detail.callId === request.callId &&
    validateCodingAppSessionToolDetailResponse(response).ok
    ? response
    : contentFreeCodingAppSessionToolDetailResponse();
}

function projectSentPicture(
  contentSource: CodingAppSessionContentSource | undefined,
  request: CodingAppSessionSentPictureRequest,
): CodingAppSessionSentPictureResponse {
  const picture = contentSource?.sentPictureFor?.(request) ?? null;
  const response: CodingAppSessionSentPictureResponse = {
    ...contentFreeCodingAppSessionSentPictureResponse(),
    picture,
  };
  // Never serve a picture that breaks the published contract or answers another question.
  return picture?.runId === request.runId &&
    picture.messageId === request.messageId &&
    picture.index === request.index &&
    validateCodingAppSessionSentPictureResponse(response).ok
    ? response
    : contentFreeCodingAppSessionSentPictureResponse();
}

function projectAnswerPage(
  contentSource: CodingAppSessionContentSource | undefined,
  request: CodingAppSessionAnswerRequest,
): CodingAppSessionAnswerResponse {
  const page = contentSource?.answerPageFor?.(request) ?? null;
  const response: CodingAppSessionAnswerResponse = {
    ...contentFreeCodingAppSessionAnswerResponse(),
    page,
  };
  // Never serve a page that breaks the published contract; fail closed to the page-free response.
  return page?.runId === request.runId &&
    page.messageId === request.messageId &&
    page.part === request.part &&
    page.offset === request.offset &&
    validateCodingAppSessionAnswerResponse(response).ok
    ? response
    : contentFreeCodingAppSessionAnswerResponse();
}

function subscribeToContent(
  registry: SessionRegistry,
  contentSource: CodingAppSessionContentSource | undefined,
  cookieToken: string | undefined,
  listener: (snapshot: CodingAppSessionChannelSnapshot) => boolean,
  admission: LiveSubscriptionAdmission,
  diagnostics: ServerDiagnosticSink | undefined,
  options: Parameters<CodingAppSessionChannel["subscribe"]>[2],
): ReturnType<CodingAppSessionChannel["subscribe"]> {
  const observation = options?.observation ?? {};
  const deferAdmissionReleaseOnBackpressure = options?.deferAdmissionReleaseOnBackpressure ?? false;
  const session = registry.verify(cookieToken, observation);
  const snapshot =
    session === undefined
      ? contentFreeCodingAppSessionChannelSnapshot()
      : projectContent(session, contentSource);
  if (session === undefined || contentSource?.subscribeContent === undefined) {
    return inactiveSubscription(snapshot);
  }
  return liveSubscription({
    registry,
    contentSource,
    cookieToken,
    snapshot,
    listener,
    admission,
    diagnostics,
    correlationId: observation.correlationId ?? UNKNOWN_CORRELATION_ID,
    observation,
    deferAdmissionReleaseOnBackpressure,
  });
}

function recordSseFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string,
  message: ServerDiagnosticSummary,
  errorClass: string,
): void {
  if (diagnostics === undefined) return;
  try {
    diagnostics.record({
      // #3099 R4 P2: correlate per session so an operator watching two concurrent stream
      // failures can distinguish them. The sessionId is a code-generated bounded token from the
      // registry, safe to surface (no user content).
      correlationId,
      timestamp: new Date().toISOString(),
      operation: "coding-app-session.channel.subscribe",
      source: "coding-app-session.session-channel.publish",
      errorClass,
      message,
    });
  } catch {
    // Diagnostic sink misbehaviour must not corrupt fan-out.
  }
}

/** The bound on live channel streams; one admission is shared by every channel of one process. */
export interface LiveSubscriptionAdmission {
  readonly acquire: () => boolean;
  readonly release: () => void;
}

function inactiveSubscription(
  snapshot: CodingAppSessionChannelSnapshot,
): ReturnType<CodingAppSessionChannel["subscribe"]> {
  return {
    snapshot,
    live: false,
    stop: (): void => undefined,
    detach: (): void => undefined,
    reportBackpressure: (): void => undefined,
  };
}

function rejectedSourceSubscription(
  source: ReturnType<NonNullable<CodingAppSessionContentSource["subscribeContent"]>> | undefined,
  detach: () => void,
  snapshot: CodingAppSessionChannelSnapshot,
): ReturnType<CodingAppSessionChannel["subscribe"]> {
  source?.detach();
  detach();
  return inactiveSubscription(snapshot);
}

interface LiveLifecycle {
  active: boolean;
  released: boolean;
  sourceDetach: () => void;
  expiryTimer?: ReturnType<typeof setInterval>;
}

function stopLiveSource(lifecycle: LiveLifecycle): void {
  if (lifecycle.active) {
    lifecycle.active = false;
    if (lifecycle.expiryTimer !== undefined) clearInterval(lifecycle.expiryTimer);
    lifecycle.sourceDetach();
  }
}

function makeDetach(lifecycle: LiveLifecycle, admission: LiveSubscriptionAdmission): () => void {
  return (): void => {
    stopLiveSource(lifecycle);
    if (lifecycle.released) return;
    lifecycle.released = true;
    admission.release();
  };
}

function makeBackpressureReport(
  lifecycle: LiveLifecycle,
  detach: () => void,
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string,
  deferAdmissionReleaseOnBackpressure: boolean,
): () => void {
  return (): void => {
    if (!lifecycle.active) return;
    // KEIKO-0225: previously a stream that dropped for backpressure detached with nothing to
    // diagnose. Report it once so operators can see a stream that dropped.
    recordSseFailure(diagnostics, correlationId, "sse-backpressure", "Error");
    if (deferAdmissionReleaseOnBackpressure) stopLiveSource(lifecycle);
    else detach();
  };
}

function makePublish(
  lifecycle: LiveLifecycle,
  validity: () => boolean,
  listener: (snapshot: CodingAppSessionChannelSnapshot) => boolean,
  detach: () => void,
  reportBackpressure: () => void,
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string,
): (content: CodingAppSessionChannelContent | null) => void {
  return (content: CodingAppSessionChannelContent | null): void => {
    if (!lifecycle.active) return;
    const valid = validity();
    try {
      const accepted = listener(
        valid ? snapshotForContent(content) : contentFreeCodingAppSessionChannelSnapshot(),
      );
      if (!valid) detach();
      else if (!accepted) reportBackpressure();
    } catch (error) {
      recordSseFailure(
        diagnostics,
        correlationId,
        "sse-listener-failed",
        contentFreeErrorClass(error),
      );
      detach();
    }
  };
}

interface LiveSubscriptionInput {
  readonly observation: SessionProofObservation;
  readonly registry: SessionRegistry;
  readonly contentSource: CodingAppSessionContentSource;
  readonly cookieToken: string | undefined;
  readonly snapshot: CodingAppSessionChannelSnapshot;
  readonly listener: (snapshot: CodingAppSessionChannelSnapshot) => boolean;
  readonly admission: LiveSubscriptionAdmission;
  readonly diagnostics: ServerDiagnosticSink | undefined;
  readonly correlationId: string;
  readonly deferAdmissionReleaseOnBackpressure: boolean;
}

// The publish path and its backpressure report share one lifecycle: a refused write and a stall
// reported by the stream writer end the subscription the same way.
function livePublisher(
  input: LiveSubscriptionInput,
  lifecycle: LiveLifecycle,
  detach: () => void,
  validity: () => boolean,
): {
  readonly publish: (content: CodingAppSessionChannelContent | null) => void;
  readonly reportBackpressure: () => void;
} {
  const { diagnostics, correlationId } = input;
  const reportBackpressure = makeBackpressureReport(
    lifecycle,
    detach,
    diagnostics,
    correlationId,
    input.deferAdmissionReleaseOnBackpressure,
  );
  const publish = makePublish(
    lifecycle,
    validity,
    input.listener,
    detach,
    reportBackpressure,
    diagnostics,
    correlationId,
  );
  return { publish, reportBackpressure };
}

// The admission is shared by every Workbench's channel: a source that throws while it subscribes
// gives its slot back before the failure goes on, or the process-wide bound would shrink for good.
function subscribeOrRelease(
  contentSource: CodingAppSessionContentSource,
  publish: (content: CodingAppSessionChannelContent | null) => void,
  detach: () => void,
): ReturnType<NonNullable<CodingAppSessionContentSource["subscribeContent"]>> | undefined {
  try {
    return contentSource.subscribeContent?.(publish);
  } catch (error) {
    detach();
    throw error;
  }
}

function liveSubscription(
  input: LiveSubscriptionInput,
): ReturnType<CodingAppSessionChannel["subscribe"]> {
  const { registry, contentSource, cookieToken, snapshot, admission } = input;
  if (!admission.acquire()) return inactiveSubscription(snapshot);
  const lifecycle: LiveLifecycle = {
    active: true,
    released: false,
    sourceDetach: (): void => undefined,
  };
  const detach = makeDetach(lifecycle, admission);
  const stop = (): void => {
    stopLiveSource(lifecycle);
  };
  const validity = (): boolean => registry.inspect(cookieToken, input.observation) !== undefined;
  const { publish, reportBackpressure } = livePublisher(input, lifecycle, detach, validity);
  const sourceSubscription = subscribeOrRelease(contentSource, publish, detach);
  if (!sourceSubscription?.admitted)
    return rejectedSourceSubscription(sourceSubscription, detach, snapshot);
  if (!lifecycle.active) {
    sourceSubscription.detach();
    return { snapshot, live: false, stop, detach, reportBackpressure };
  }
  lifecycle.sourceDetach = sourceSubscription.detach;
  lifecycle.expiryTimer = setInterval(() => {
    if (!validity()) publish(null);
  }, 1_000);
  lifecycle.expiryTimer.unref();
  return { snapshot, live: true, stop, detach, reportBackpressure };
}

export function createLiveSubscriptionAdmission(): LiveSubscriptionAdmission {
  let liveSubscriptions = 0;
  return {
    acquire: (): boolean => {
      if (liveSubscriptions >= CODING_APP_SESSION_MAX_LIVE_STREAMS) return false;
      liveSubscriptions += 1;
      return true;
    },
    release: (): void => {
      liveSubscriptions = Math.max(0, liveSubscriptions - 1);
    },
  };
}

// Sign-out ends the session and, with it, the window's right to renew.
function signOut(
  registry: SessionRegistry,
  approval: BrowserApprovalService | undefined,
  cookieToken: string | undefined,
  observation: SessionProofObservation | undefined,
): boolean {
  const session = registry.verify(cookieToken, observation);
  if (session === undefined) {
    // Signing out after the idle end still ends the window's right to renew, and counts as the
    // person's decision for a stream that has yet to settle.
    const ended = registry.provenSessionId(cookieToken);
    if (ended === undefined) return false;
    registry.revoke(ended);
    approval?.endWindow(ended);
    return false;
  }
  registry.revoke(session.sessionId);
  approval?.endWindow(session.sessionId);
  return true;
}

function beginOperation(
  registry: SessionRegistry,
  approval: BrowserApprovalService | undefined,
  cookieToken: string | undefined,
  observation: SessionProofObservation | undefined,
): (() => void) | undefined {
  const release = registry.beginOperation(cookieToken, observation);
  // A sent message or another explicit operation is the person's; a run lease is not.
  if (release !== undefined && observation?.holdOnly !== true)
    noteUse(registry, approval, cookieToken);
  return release;
}

// An action of the person in a window: its quiet time starts again.
function noteUse(
  registry: SessionRegistry,
  approval: BrowserApprovalService | undefined,
  cookieToken: string | undefined,
): void {
  const session = registry.inspect(cookieToken);
  if (session !== undefined) approval?.noteUse(session.sessionId);
}

function pairSession(
  registry: SessionRegistry,
  pairingPort: SessionPairingPort | undefined,
  attestation: unknown,
  presentedProof: string | undefined,
  adopt: (mint: SessionMint) => WindowRenewalCookie | undefined,
): CodingAppSessionPairResult {
  if (pairingPort === undefined) return { paired: false, reason: "authority-unavailable" };
  if (!isWellFormedSessionPairingAttestation(attestation))
    return { paired: false, reason: "malformed" };
  const decision = pairingPort.attest(attestation);
  if (decision.outcome !== "approved") return { paired: false, reason: decision.reason };
  // Classified before the mint: the mint itself counts as the process's first issuance.
  const reconnect = classifyReconnect(registry.proofStanding(presentedProof));
  const mint = registry.mint(decision.principalLabel);
  const windowRenewal = adopt(mint);
  return {
    ...(windowRenewal === undefined ? {} : { windowRenewal }),
    paired: true,
    cookieToken: mint.cookieToken,
    capacityDecision: mint.capacityDecision,
    reconnect,
  };
}

/** The refusal a held pairing gets, before the port consumes the proof. */
function heldPairing(
  hold: CodingAppSessionChannelDeps["pairingHold"],
  attestation: unknown,
): CodingAppSessionPairResult | undefined {
  if (hold === undefined || !isWellFormedSessionPairingAttestation(attestation)) return undefined;
  return hold.refuses(attestation.requestId)
    ? { paired: false, reason: "unconfined-run" }
    : undefined;
}

function pairing(
  deps: CodingAppSessionChannelDeps,
): Pick<CodingAppSessionChannel, "pair" | "pairingHeld"> {
  return {
    pair: (attestation: unknown, presentedProof?, window?, held?): CodingAppSessionPairResult =>
      heldPairing(deps.pairingHold, attestation) ??
      pairSession(deps.registry, deps.pairingPort, attestation, presentedProof, (mint) =>
        adoptPairedWindow(deps.browserApproval, mint, window, held),
      ),
    pairingHeld: (): boolean => deps.pairingHold?.held() === true,
  };
}

function ensureLocalSession(
  registry: SessionRegistry,
  cookieToken: string | undefined,
  observation: SessionProofObservation = {},
): CodingAppSessionEnsureResult {
  let reason: CodingAppSessionRepairFailureReason = "proof-unavailable";
  const remainingMs = registry.verifyForCookieRepair(cookieToken, {
    ...observation,
    onRefusal: (observed) => {
      reason = observed;
      observation.onRefusal?.(observed);
    },
  });
  if (remainingMs === undefined) return { status: "unavailable", reason };
  return remainingMs < 1_000
    ? { status: "unavailable", reason: "lifetime-insufficient" }
    : { status: "active", maxAgeSeconds: Math.floor(remainingMs / 1000) };
}

function rotateSession(
  registry: SessionRegistry,
  cookieToken: string | undefined,
  correlationId: string,
): CodingAppSessionRotateResult {
  if (
    ensureLocalSession(registry, cookieToken, { correlationId, purpose: "rotation" }).status ===
    "unavailable"
  )
    return { rotated: false };
  const session = registry.verify(cookieToken, { correlationId, purpose: "rotation" });
  if (session === undefined) return { rotated: false };
  const mint = registry.rotate(session.sessionId, { onlyIfIdle: true, correlationId });
  if (mint === undefined)
    return (registry.inspectOperationCount(cookieToken, { correlationId, purpose: "rotation" }) ??
      0) > 0
      ? { rotated: false, status: "deferred" }
      : { rotated: false };
  const remainingMs = registry.verifyForCookieRepair(mint.cookieToken, {
    correlationId,
    purpose: "rotation",
  });
  if (remainingMs === undefined || remainingMs < 1_000) {
    registry.revoke(mint.session.sessionId);
    return { rotated: false };
  }
  return {
    rotated: true,
    cookieToken: mint.cookieToken,
    maxAgeSeconds: Math.floor(remainingMs / 1000),
    activeOperationCount: 0,
  };
}

// The channel's reads, each for a verified session only: an unverified cookie gets that read's
// content-free reply.
function verifiedReads(
  registry: CodingAppSessionChannelDeps["registry"],
  contentSource: CodingAppSessionChannelDeps["contentSource"],
): Pick<CodingAppSessionChannel, "snapshot" | "answerPage" | "toolDetail" | "sentPicture"> {
  return {
    snapshot: (cookieToken, observation): CodingAppSessionChannelSnapshot => {
      const session = registry.verify(cookieToken, observation);
      if (session === undefined) return contentFreeCodingAppSessionChannelSnapshot();
      return projectContent(session, contentSource);
    },
    answerPage: (cookieToken, request, observation): CodingAppSessionAnswerResponse => {
      const session = registry.verify(cookieToken, observation);
      if (session === undefined) return contentFreeCodingAppSessionAnswerResponse();
      return projectAnswerPage(contentSource, request);
    },
    toolDetail: (cookieToken, request, observation): CodingAppSessionToolDetailResponse => {
      const session = registry.verify(cookieToken, observation);
      if (session === undefined) return contentFreeCodingAppSessionToolDetailResponse();
      return projectToolDetail(contentSource, request);
    },
    // The history loads its pictures by itself, so a read never renews the session (ADR-0141).
    sentPicture: (cookieToken, request, observation): CodingAppSessionSentPictureResponse => {
      const session = registry.inspect(cookieToken, observation);
      if (session === undefined) return contentFreeCodingAppSessionSentPictureResponse();
      return projectSentPicture(contentSource, request);
    },
  };
}

// The pairing browser receives another session, so what renewed its earlier one ends first.
function adoptPairedWindow(
  approval: BrowserApprovalService | undefined,
  mint: SessionMint,
  window: PairingWindow | undefined,
  heldRenewal: string | undefined,
): WindowRenewalCookie | undefined {
  if (heldRenewal !== undefined) approval?.retireHeldWindow(heldRenewal, "replaced");
  return window === undefined ? undefined : approval?.adoptWindow(mint, window.key, window.origin);
}

export function createCodingAppSessionChannel(
  deps: CodingAppSessionChannelDeps,
): CodingAppSessionChannel {
  const { registry, contentSource, diagnostics } = deps;
  const admission = deps.liveAdmission ?? createLiveSubscriptionAdmission();
  return {
    browserApproval: deps.browserApproval,
    ...pairing(deps),
    ensureLocalSession: (cookieToken, observation): CodingAppSessionEnsureResult =>
      ensureLocalSession(registry, cookieToken, observation),
    ...verifiedReads(registry, contentSource),
    rotate: (cookieToken, correlationId = UNKNOWN_CORRELATION_ID): CodingAppSessionRotateResult =>
      rotateSession(registry, cookieToken, correlationId),
    signOut: (cookieToken, observation, held): boolean => {
      if (held !== undefined) deps.browserApproval?.retireHeldWindow(held, "signed-out");
      return signOut(registry, deps.browserApproval, cookieToken, observation);
    },
    sessionCount: (): number => registry.sessionCount(),
    proofStanding: (cookieToken): SessionProofStanding => registry.proofStanding(cookieToken),
    verifySession: (cookieToken, observation, options): AppSession | undefined =>
      options?.refreshInactivity === false
        ? registry.inspect(cookieToken, observation)
        : registry.verify(cookieToken, observation),
    inspectOperationCount: (cookieToken, observation): number | undefined =>
      registry.inspectOperationCount(cookieToken, observation),
    isSessionLive: (sessionId: string, rotationCount?: number): boolean => {
      const session = registry.inspectSession(sessionId);
      return (
        session !== undefined &&
        (rotationCount === undefined || session.rotationCount === rotationCount)
      );
    },
    sessionRanOut: registry.ranOut,
    beginOperation: (cookieToken, observation): (() => void) | undefined =>
      beginOperation(registry, deps.browserApproval, cookieToken, observation),
    observeAdmissionAuthority: registry.observeAdmissionAuthority,
    subscribe: (cookieToken, listener, options) =>
      subscribeToContent(
        registry,
        contentSource,
        cookieToken,
        listener,
        admission,
        diagnostics,
        options,
      ),
  };
}
