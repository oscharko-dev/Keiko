// Process-memory registry for authenticated app sessions (ADR-0141 D4, D5).
//
// The registry holds no durable bearer material, so a server restart invalidates every prior session
// by construction (restart expiry). It stores only a salted hash of each session secret, never the
// secret; verification is constant-time. Sessions additionally fail closed on rotation, explicit
// revocation, inactivity, and an absolute lifetime bound. The bearer (the cookie value) is
// `<sessionId>.<secret>`; only the browser holds it, and it never appears in any diagnostic here.

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { MAX_TIMER_DELAY_MS } from "../abort-race.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { isBrowserApprovalId } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";

const DEFAULT_IDLE_TTL_MS = 30 * 60 * 1_000;
const DEFAULT_ABSOLUTE_TTL_MS = 12 * 60 * 60 * 1_000;
const DEFAULT_MAX_SESSIONS = 32;
const SESSION_ID_PATTERN = /^sess_[a-f0-9]{24}$/u;

/** The non-secret descriptor a valid session exposes to callers. Carries no bearer material. */
export interface AppSession {
  readonly sessionId: string;
  readonly principalLabel: string;
  readonly issuedAtMs: number;
  readonly lastSeenAtMs: number;
  readonly rotationCount: number;
}

/** A proof generation stays usable only until its registry entry or hard deadline ends. */
export interface SessionAdmissionAuthority {
  readonly ownerId: string;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
}

export const SESSION_PROOF_REFUSAL_REASONS = [
  "approval",
  "inactivity",
  "invalid-clock",
  "lifetime",
  "proof-malformed",
  "proof-missing",
  "secret-mismatch",
  "session-unregistered",
] as const;
export type SessionProofRefusalReason = (typeof SESSION_PROOF_REFUSAL_REASONS)[number];
/**
 * Refusals a caller can cause at most once per registered session, because the refusal expires and
 * removes it. Only these are recorded per request: a missing, malformed, foreign or wrong proof is
 * caller-controlled and unbounded, so recording each would let any page that reaches the loopback
 * server flood the bounded Activity Log. Those stay in the existing per-minute denial aggregates.
 */
export const SESSION_EXPIRY_REFUSAL_REASONS: ReadonlySet<SessionProofRefusalReason> = new Set([
  "approval",
  "inactivity",
  "invalid-clock",
  "lifetime",
]);
export interface SessionProofObservation {
  readonly correlationId?: string;
  readonly purpose?: "verification" | "inspection" | "repair" | "operation" | "rotation";
  /** The operation only keeps the session; whether it is running work is decided elsewhere. */
  readonly holdOnly?: boolean;
  readonly presentedProofCount?: number;
  readonly distinctProofCount?: number;
  readonly onRefusal?: (reason: SessionProofRefusalReason) => void;
}

/** The result of issuing or rotating a session: the descriptor plus the cookie value to set. */
export interface SessionMint {
  readonly session: AppSession;
  readonly cookieToken: string;
  readonly capacityDecision?: {
    readonly expiredSessionCount: number;
    readonly evictedSessionClass: "none" | "inactive" | "active";
  };
}

export interface SessionRegistry {
  readonly mint: (principalLabel: string) => SessionMint;
  readonly mintForApproval: (
    principalLabel: string,
    approval: SessionApprovalBinding,
    /** Renewal only: an id this process issued and no longer holds is opened again. */
    resumeSessionId?: string,
  ) => SessionMint;
  readonly verify: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => AppSession | undefined;
  /** Non-touching validity check for persistent server streams; never refreshes idle expiry. */
  readonly inspect: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => AppSession | undefined;
  /** Owner-only non-touching lookup for management of an already issued session. */
  readonly inspectSession: (sessionId: string) => AppSession | undefined;
  /** Confirm existing authority and return its remaining absolute cookie lifetime. */
  readonly verifyForCookieRepair: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => number | undefined;
  /** Non-touching count for body-free operation lifecycle evidence. */
  readonly inspectOperationCount: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => number | undefined;
  /**
   * Protect a valid session from idle expiry while an explicit operation remains active. A held
   * pairing (`pairingHeldSinceMs`) protects it too.
   */
  readonly beginOperation: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => (() => void) | undefined;
  readonly observeAdmissionAuthority: (
    cookieToken: string | undefined,
    observation?: SessionProofObservation,
  ) => SessionAdmissionAuthority | undefined;
  /** Approval retries defer atomically while a browser operation still owns its current bearer. */
  readonly rotate: (
    sessionId: string,
    options?: { readonly onlyIfIdle: boolean; readonly correlationId?: string },
  ) => SessionMint | undefined;
  readonly revoke: (sessionId: string) => void;
  readonly revokeApproval: (approvalId: string) => number;
  /** Disable durable expiry observations for this graph before its stores close. */
  readonly detachApprovalStore: () => void;
  /** Share an expiry observed by the browser-approval owner with every associated live session. */
  readonly expireApprovalsAt: (observedAtMs: number) => number;
  /** Whether an explicit operation that is work is running right now. */
  readonly hasActiveOperation: () => boolean;
  /** Whether this exact proof ended because its time ran out; grants no authority. */
  readonly ranOut: (sessionId: string, rotationCount: number) => boolean;
  /** The id behind the genuine cookie of a session that has ended; grants no authority. */
  readonly provenSessionId: (cookieToken: string | undefined) => string | undefined;
  /** Valid sessions only: an expired entry that nothing has swept yet is not counted. */
  readonly sessionCount: () => number;
  /**
   * Non-touching, non-logging classification of a presented proof, for reconnect evidence. It
   * verifies nothing and exposes no session state beyond whether the proof's session is registered.
   */
  readonly proofStanding: (cookieToken: string | undefined) => SessionProofStanding;
}

/**
 * What a registry knows about a proof a browser presented, without verifying its secret.
 * `valid` names a session that would still verify; `ended` a session this process issued that is no
 * longer valid (expired and not yet swept, expired and swept, revoked or evicted); `unknown` a
 * session id this process never issued: an earlier process, or a foreign value.
 */
export interface SessionProofStanding {
  readonly presented: "absent" | "malformed" | "valid" | "ended" | "unknown";
}

/** Session ids kept only to tell an ended credential from one this process never issued. */
const MAX_REMEMBERED_SESSION_IDS = 4_096;

/** Browser identity approval caps session validity; it grants no task or autonomy authority. */
export interface SessionApprovalBinding {
  readonly approvalId: string;
  readonly expiresAtMs: number;
}

export interface SessionRegistryDeps {
  readonly activityLog?: ServerLogSink | undefined;
  /** Persist a positively observed grant expiry through the existing private approval owner. */
  readonly observeApprovalExpiry?: ((observedAtMs: number) => void) | undefined;
  readonly now?: () => number;
  readonly idleTtlMs?: number;
  readonly absoluteTtlMs?: number;
  /**
   * Since when no new browser can be paired (ADR-0141 D2). A session that was still valid then does
   * not lapse by inactivity while that lasts: its person could not get another one.
   */
  readonly pairingHeldSinceMs?: (() => number | undefined) | undefined;
  readonly maxSessions?: number;
  /** Test seams: deterministic id/secret generation. Production uses CSPRNG bytes. */
  readonly mintSessionId?: () => string;
  readonly mintSecret?: () => string;
}

interface StoredSession {
  readonly sessionId: string;
  readonly secretHash: Buffer;
  readonly principalLabel: string;
  readonly issuedAtMs: number;
  lastSeenAtMs: number;
  /** Shared across rotations; a session opened again by renewal starts its own. */
  operations: { count: number };
  readonly rotationCount: number;
  readonly approval?: SessionApprovalBinding;
  admission?: AbortController | undefined;
}

interface SessionIssue {
  readonly operations?: { count: number };
  readonly sessionId: string;
  readonly principalLabel: string;
  readonly rotationCount: number;
  readonly issuedAtMs: number;
  readonly lastSeenAtMs: number;
  readonly approval?: SessionApprovalBinding;
}

interface IssuedSession {
  readonly rotationCount: number;
  readonly secretHash: Buffer;
  /**
   * The latest rotation whose time ran out, as opposed to a sign-out, a withdrawn approval or an
   * eviction. An id opened again keeps it: a stream of the earlier proof may still have to settle.
   */
  readonly ranOutRotation?: number;
  readonly ranOutApprovalId?: string;
}

interface RegistryState {
  readonly activityLog?: ServerLogSink | undefined;
  observeApprovalExpiry?: ((observedAtMs: number) => void) | undefined;
  readonly sessions: Map<string, StoredSession>;
  /** The sessions this process issued (no secrets in clear), bounded, oldest forgotten first. */
  readonly issuedSessionIds: Map<string, IssuedSession>;
  /** Explicit operations that are work, counted until released even past their session's end. */
  workOperations: number;
  readonly now: () => number;
  readonly idleTtlMs: number;
  readonly absoluteTtlMs: number;
  readonly pairingHeldSinceMs: SessionRegistryDeps["pairingHeldSinceMs"];
  readonly maxSessions: number;
  /** Per-registry random salt (HMAC key) so stored digests are salted, never bare `sha256`. */
  readonly salt: string;
  readonly mintSessionId: () => string;
  readonly mintSecret: () => string;
}

const EXPIRY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.expired",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.sessionRegistry.recordObservedExpiry",
  fields: {
    expiredSessionCount: { type: "integer", dataClass: "count", required: true },
    sessionCount: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["approval", "lifetime", "inactivity", "invalid-clock"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.expired.observation"],
  releaseImpact: "patch",
});

const ROTATION_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.rotation.state",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.sessionRegistry.recordRotation",
  fields: {
    activeOperationCount: { type: "integer", dataClass: "count", required: true },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["active-operation"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-rotation"],
  proofIds: ["coding-app-session.rotation.state.observation"],
  releaseImpact: "patch",
});

function recordRotation(
  state: RegistryState,
  activeOperationCount: number,
  correlationId: string,
): void {
  state.activityLog?.write(
    activityLogEvent(
      ROTATION_OPERATION,
      { level: "info", correlationId },
      { activeOperationCount, reason: "active-operation" },
    ),
  );
}

const PROOF_REFUSED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.proof.refused",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.sessionRegistry.recordProofRefusal",
  fields: {
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: SESSION_PROOF_REFUSAL_REASONS,
    },
    purpose: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["verification", "inspection", "repair", "operation", "rotation"],
    },
    registered: { type: "boolean", dataClass: "closed-enum", required: true },
    sessionCount: { type: "integer", dataClass: "count", required: true },
    presentedProofCount: { type: "integer", dataClass: "count", required: false },
    distinctProofCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.proof.refused.reason"],
  releaseImpact: "patch",
});
function recordProofRefusal(
  state: RegistryState,
  reason: SessionProofRefusalReason,
  registered: boolean,
  observation: SessionProofObservation,
): void {
  observation.onRefusal?.(reason);
  if (!SESSION_EXPIRY_REFUSAL_REASONS.has(reason)) return;
  if (!registered && state.sessions.size === 0) return;
  state.activityLog?.write(
    activityLogEvent(
      PROOF_REFUSED_OPERATION,
      { level: "info", correlationId: observation.correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        reason,
        registered,
        sessionCount: countValidSessions(state),
        purpose: observation.purpose ?? "verification",
        ...(observation.presentedProofCount === undefined
          ? {}
          : { presentedProofCount: observation.presentedProofCount }),
        ...(observation.distinctProofCount === undefined
          ? {}
          : { distinctProofCount: observation.distinctProofCount }),
      },
    ),
  );
}
function observedExpiryReason(
  state: RegistryState,
  stored: StoredSession,
  nowMs: number,
): SessionProofRefusalReason {
  return stored.approval !== undefined &&
    Number.isSafeInteger(nowMs) &&
    nowMs >= stored.approval.expiresAtMs
    ? "approval"
    : expiryReason(state, stored, nowMs);
}

type ExpiryReason = "approval" | "lifetime" | "inactivity" | "invalid-clock";

function recordObservedExpiry(
  state: RegistryState,
  expiredSessionCount: number,
  reason: ExpiryReason,
): void {
  if (expiredSessionCount === 0 || state.activityLog === undefined) return;
  state.activityLog.write(
    activityLogEvent(
      EXPIRY_OPERATION,
      { level: "info", correlationId: UNKNOWN_CORRELATION_ID },
      { expiredSessionCount, sessionCount: countValidSessions(state), reason },
    ),
  );
}

/** Salted hash of a session secret: HMAC-SHA256 keyed by the per-registry salt (ADR-0141 D4). */
function saltedHash(salt: string, secret: string): Buffer {
  return createHmac("sha256", salt).update(secret, "utf8").digest();
}

function defaultSessionId(): string {
  return `sess_${randomBytes(12).toString("hex")}`;
}

function defaultSecret(): string {
  return randomBytes(32).toString("base64url");
}

function parseCookieToken(
  cookieToken: string,
): { readonly sessionId: string; readonly secret: string } | undefined {
  const separator = cookieToken.indexOf(".");
  if (separator <= 0) return undefined;
  const sessionId = cookieToken.slice(0, separator);
  const secret = cookieToken.slice(separator + 1);
  if (!SESSION_ID_PATTERN.test(sessionId) || secret.length === 0) return undefined;
  return { sessionId, secret };
}

function describe(stored: StoredSession): AppSession {
  return {
    sessionId: stored.sessionId,
    principalLabel: stored.principalLabel,
    issuedAtMs: stored.issuedAtMs,
    lastSeenAtMs: stored.lastSeenAtMs,
    rotationCount: stored.rotationCount,
  };
}

function isExpired(state: RegistryState, stored: StoredSession, nowMs: number): boolean {
  return (
    approvalExpired(stored, nowMs) ||
    nowMs - stored.issuedAtMs >= state.absoluteTtlMs ||
    idleLapsed(state, stored, nowMs)
  );
}

function idleLapsed(state: RegistryState, stored: StoredSession, nowMs: number): boolean {
  if (stored.operations.count > 0) return false;
  if (nowMs - stored.lastSeenAtMs < state.idleTtlMs) return false;
  const heldSince = state.pairingHeldSinceMs?.();
  return heldSince === undefined || stored.lastSeenAtMs + state.idleTtlMs <= heldSince;
}

/**
 * Sessions that would still verify now. The map also holds expired entries until something observes
 * them, so its size overstates how many browsers can act; every logged and reported count uses this.
 */
function countValidSessions(state: RegistryState): number {
  const nowMs = state.now();
  let valid = 0;
  for (const stored of state.sessions.values()) if (!isExpired(state, stored, nowMs)) valid += 1;
  return valid;
}

// The session this cookie was the latest proof of, live or ended; it authorizes nothing.
function provenSessionId(state: RegistryState, cookieToken?: string): string | undefined {
  const parsed = cookieToken === undefined ? undefined : parseCookieToken(cookieToken);
  if (parsed === undefined) return undefined;
  const issued = state.issuedSessionIds.get(parsed.sessionId);
  if (issued === undefined) return undefined;
  return timingSafeEqual(saltedHash(state.salt, parsed.secret), issued.secretHash)
    ? parsed.sessionId
    : undefined;
}

function approvalExpired(stored: StoredSession, nowMs: number): boolean {
  return (
    stored.approval !== undefined &&
    (!Number.isSafeInteger(nowMs) ||
      nowMs < 0 ||
      nowMs < stored.lastSeenAtMs ||
      nowMs >= stored.approval.expiresAtMs)
  );
}

function expireStoredSession(state: RegistryState, stored: StoredSession, nowMs: number): number {
  if (
    Number.isSafeInteger(nowMs) &&
    stored.approval !== undefined &&
    nowMs >= stored.approval.expiresAtMs
  )
    return expireApprovalSessions(state, nowMs);
  const expired = endSession(state, stored.sessionId) ? 1 : 0;
  const reason = expiryReason(state, stored, nowMs);
  // A backwards observation still ends authority. It is not a sign-out:
  // the existing reader can keep text, never admit another operation.
  if (expired > 0 && Number.isSafeInteger(nowMs) && nowMs >= 0)
    rememberRunOut(state, stored.sessionId, stored.approval);
  recordObservedExpiry(state, expired, reason);
  return expired;
}

function endSession(state: RegistryState, sessionId: string): boolean {
  const stored = state.sessions.get(sessionId);
  if (stored === undefined) return false;
  state.sessions.delete(sessionId);
  stored.admission?.abort();
  return true;
}

function expiryReason(state: RegistryState, stored: StoredSession, nowMs: number): ExpiryReason {
  if (approvalExpired(stored, nowMs)) return "invalid-clock";
  return nowMs - stored.issuedAtMs >= state.absoluteTtlMs ? "lifetime" : "inactivity";
}

function sweepExpiredSessions(state: RegistryState): number {
  let expiredSessionCount = 0;
  const nowMs = state.now();
  for (const stored of state.sessions.values()) {
    if (isExpired(state, stored, nowMs)) {
      expiredSessionCount += expireStoredSession(state, stored, nowMs);
    }
  }
  return expiredSessionCount;
}

function evictOldestIfFull(state: RegistryState): NonNullable<SessionMint["capacityDecision"]> {
  if (state.sessions.size < state.maxSessions)
    return { expiredSessionCount: 0, evictedSessionClass: "none" };
  const expiredSessionCount = sweepExpiredSessions(state);
  if (state.sessions.size < state.maxSessions)
    return { expiredSessionCount, evictedSessionClass: "none" };
  const candidates = [...state.sessions.values()];
  const inactive = candidates.filter((stored) => stored.operations.count === 0);
  let oldest: StoredSession | undefined;
  for (const stored of inactive.length > 0 ? inactive : candidates) {
    if (oldest === undefined || stored.lastSeenAtMs < oldest.lastSeenAtMs) oldest = stored;
  }
  if (oldest !== undefined) endSession(state, oldest.sessionId);
  return { expiredSessionCount, evictedSessionClass: inactive.length > 0 ? "inactive" : "active" };
}

function storeSession(state: RegistryState, issue: SessionIssue): SessionMint {
  const secret = state.mintSecret();
  const stored: StoredSession = {
    ...issue,
    secretHash: saltedHash(state.salt, secret),
    operations: issue.operations ?? { count: 0 },
    ...(issue.approval === undefined ? {} : { approval: { ...issue.approval } }),
  };
  const previous = state.sessions.get(issue.sessionId);
  state.sessions.set(issue.sessionId, stored);
  rememberIssuedSession(state, stored);
  previous?.admission?.abort();
  return { session: describe(stored), cookieToken: `${issue.sessionId}.${secret}` };
}

function mintSession(
  state: RegistryState,
  principalLabel: string,
  approval?: SessionApprovalBinding,
  resumeSessionId?: string,
): SessionMint {
  const issuedAtMs = state.now();
  assertApprovalBinding(approval, issuedAtMs);
  const capacityDecision = evictOldestIfFull(state);
  const resumed = resumableSessionId(state, resumeSessionId);
  const sessionId = resumed ?? state.mintSessionId();
  // A resumed id continues its rotations, so nothing bound to the earlier proof matches again.
  const previous = resumed === undefined ? undefined : state.issuedSessionIds.get(resumed);
  const rotationCount = previous === undefined ? 0 : previous.rotationCount + 1;
  return {
    ...storeSession(state, {
      sessionId,
      principalLabel,
      rotationCount,
      issuedAtMs,
      lastSeenAtMs: issuedAtMs,
      ...(approval === undefined ? {} : { approval }),
    }),
    capacityDecision,
  };
}

function resumableSessionId(state: RegistryState, sessionId?: string): string | undefined {
  if (sessionId === undefined || state.sessions.has(sessionId)) return undefined;
  return state.issuedSessionIds.has(sessionId) ? sessionId : undefined;
}

function assertApprovalBinding(approval: SessionApprovalBinding | undefined, nowMs: number): void {
  if (approval === undefined) return;
  if (
    !isBrowserApprovalId(approval.approvalId) ||
    !Number.isSafeInteger(nowMs) ||
    nowMs < 0 ||
    !Number.isSafeInteger(approval.expiresAtMs) ||
    approval.expiresAtMs <= nowMs
  ) {
    throw new TypeError("Invalid browser approval session binding");
  }
}

function verifySession(
  state: RegistryState,
  cookieToken: string | undefined,
  touch: boolean,
  observation: SessionProofObservation = {},
): AppSession | undefined {
  if (cookieToken === undefined) {
    recordProofRefusal(state, "proof-missing", false, observation);
    return undefined;
  }
  const parsed = parseCookieToken(cookieToken);
  if (parsed === undefined) {
    recordProofRefusal(state, "proof-malformed", false, observation);
    return undefined;
  }
  const stored = state.sessions.get(parsed.sessionId);
  if (stored === undefined) {
    recordProofRefusal(state, "session-unregistered", false, observation);
    return undefined;
  }
  const nowMs = state.now();
  if (isExpired(state, stored, nowMs)) {
    const reason = observedExpiryReason(state, stored, nowMs);
    expireStoredSession(state, stored, nowMs);
    recordProofRefusal(state, reason, true, observation);
    return undefined;
  }
  if (!timingSafeEqual(saltedHash(state.salt, parsed.secret), stored.secretHash)) {
    recordProofRefusal(state, "secret-mismatch", true, observation);
    return undefined;
  }
  if (touch) stored.lastSeenAtMs = nowMs;
  return describe(stored);
}

function verifyForCookieRepair(
  state: RegistryState,
  cookieToken: string | undefined,
  observation: SessionProofObservation = {},
): number | undefined {
  const verified = verifySession(state, cookieToken, true, {
    ...observation,
    purpose: observation.purpose ?? "repair",
  });
  if (verified === undefined) return undefined;
  const nowMs = state.now();
  const stored = state.sessions.get(verified.sessionId);
  if (stored === undefined) {
    recordProofRefusal(state, "session-unregistered", false, observation);
    return undefined;
  }
  if (isExpired(state, stored, nowMs)) {
    const reason = observedExpiryReason(state, stored, nowMs);
    expireStoredSession(state, stored, nowMs);
    recordProofRefusal(state, reason, true, observation);
    return undefined;
  }
  const remaining = state.absoluteTtlMs - (nowMs - verified.issuedAtMs);
  const approval = stored.approval;
  return Math.max(
    0,
    Math.min(remaining, approval === undefined ? remaining : approval.expiresAtMs - nowMs),
  );
}

function rememberIssuedSession(state: RegistryState, stored: StoredSession): void {
  const { sessionId, rotationCount, secretHash } = stored;
  const previous = state.issuedSessionIds.get(sessionId);
  state.issuedSessionIds.delete(sessionId);
  state.issuedSessionIds.set(sessionId, {
    rotationCount,
    secretHash,
    ...(previous?.ranOutRotation === undefined ? {} : { ranOutRotation: previous.ranOutRotation }),
    ...(previous?.ranOutApprovalId === undefined
      ? {}
      : { ranOutApprovalId: previous.ranOutApprovalId }),
  });
  if (state.issuedSessionIds.size <= MAX_REMEMBERED_SESSION_IDS) return;
  const oldest = state.issuedSessionIds.keys().next();
  if (oldest.done !== true) state.issuedSessionIds.delete(oldest.value);
}

function rememberRunOut(
  state: RegistryState,
  sessionId: string,
  approval: StoredSession["approval"],
): void {
  const issued = state.issuedSessionIds.get(sessionId);
  // A changed entry keeps its place, so remembering this never prolongs how long an id is known.
  if (issued !== undefined)
    state.issuedSessionIds.set(sessionId, {
      ...issued,
      ranOutRotation: issued.rotationCount,
      ...(approval === undefined ? {} : { ranOutApprovalId: approval.approvalId }),
    });
}

// A sign-out is a decision, also when the time had already run out: nothing is kept after it.
function revokeSession(state: RegistryState, sessionId: string): void {
  endSession(state, sessionId);
  clearRunOut(state, sessionId);
}

function clearRunOut(state: RegistryState, sessionId: string): void {
  const issued = state.issuedSessionIds.get(sessionId);
  if (issued?.ranOutRotation === undefined) return;
  const { rotationCount, secretHash } = issued;
  state.issuedSessionIds.set(sessionId, { rotationCount, secretHash });
}

function sessionRanOut(state: RegistryState, sessionId: string, rotationCount: number): boolean {
  return state.issuedSessionIds.get(sessionId)?.ranOutRotation === rotationCount;
}

// Non-touching and non-mutating: an expired entry that nothing has swept yet is `ended`, never `valid`,
// and the lookup removes nothing, so reconnect evidence cannot change what it describes.
function proofStanding(
  state: RegistryState,
  cookieToken: string | undefined,
): SessionProofStanding {
  if (cookieToken === undefined) return { presented: "absent" };
  const parsed = parseCookieToken(cookieToken);
  if (parsed === undefined) return { presented: "malformed" };
  const stored = state.sessions.get(parsed.sessionId);
  if (stored !== undefined)
    return { presented: isExpired(state, stored, state.now()) ? "ended" : "valid" };
  return { presented: state.issuedSessionIds.has(parsed.sessionId) ? "ended" : "unknown" };
}

function inspectOwnedSession(state: RegistryState, sessionId: string): AppSession | undefined {
  const stored = state.sessions.get(sessionId);
  if (stored === undefined) return undefined;
  const nowMs = state.now();
  if (isExpired(state, stored, nowMs)) {
    expireStoredSession(state, stored, nowMs);
    return undefined;
  }
  return describe(stored);
}

function sessionAdmissionDeadline(state: RegistryState, stored: StoredSession): number {
  const lifetime = stored.issuedAtMs + state.absoluteTtlMs;
  return Math.min(lifetime, stored.approval?.expiresAtMs ?? lifetime);
}

function admissionStillCurrent(state: RegistryState, stored: StoredSession): boolean {
  const current = inspectOwnedSession(state, stored.sessionId);
  return current !== undefined && state.sessions.get(stored.sessionId) === stored;
}

function observeAdmissionTermination(state: RegistryState, stored: StoredSession): AbortController {
  const controller = new AbortController();
  const deadline = sessionAdmissionDeadline(state, stored);
  // One deadline timer per observed generation. The launch still proves authority synchronously,
  // so a delayed timer cannot authorize native startup after expiry.
  let timer: ReturnType<typeof setTimeout>;
  const checkDeadline = (): void => {
    const remaining = deadline - state.now();
    if (!Number.isFinite(remaining) || remaining <= 0 || !admissionStillCurrent(state, stored)) {
      controller.abort();
      return;
    }
    const delay = Math.max(1, Math.min(MAX_TIMER_DELAY_MS, Math.ceil(remaining)));
    timer = setTimeout(checkDeadline, delay);
    timer.unref();
  };
  controller.signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
    },
    { once: true },
  );
  checkDeadline();
  return controller;
}

function observeAdmissionAuthority(
  state: RegistryState,
  cookieToken: string | undefined,
  observation: SessionProofObservation | undefined,
): SessionAdmissionAuthority | undefined {
  const verified = verifySession(state, cookieToken, false, observation);
  const stored = verified === undefined ? undefined : state.sessions.get(verified.sessionId);
  if (stored === undefined) return undefined;
  const controller = (stored.admission ??= observeAdmissionTermination(state, stored));
  return {
    ownerId: stored.sessionId,
    signal: controller.signal,
    isCurrent: () => !controller.signal.aborted && admissionStillCurrent(state, stored),
  };
}

function rotateSession(
  state: RegistryState,
  sessionId: string,
  onlyIfIdle: boolean,
  correlationId: string,
): SessionMint | undefined {
  const stored = state.sessions.get(sessionId);
  if (stored === undefined) return undefined;
  const nowMs = state.now();
  if (isExpired(state, stored, nowMs)) {
    expireStoredSession(state, stored, nowMs);
    return undefined;
  }
  if (onlyIfIdle && stored.operations.count > 0) {
    recordRotation(state, stored.operations.count, correlationId);
    return undefined;
  }
  const mint = storeSession(state, {
    operations: stored.operations,
    sessionId,
    principalLabel: stored.principalLabel,
    rotationCount: stored.rotationCount + 1,
    issuedAtMs: stored.issuedAtMs,
    lastSeenAtMs: nowMs,
    ...(stored.approval === undefined ? {} : { approval: stored.approval }),
  });
  return mint;
}

function beginSessionOperation(
  state: RegistryState,
  cookieToken: string | undefined,
  observation: SessionProofObservation = {},
): (() => void) | undefined {
  const session = verifySession(state, cookieToken, true, { ...observation, purpose: "operation" });
  if (session === undefined) return undefined;
  const stored = state.sessions.get(session.sessionId);
  if (stored === undefined) return undefined;
  return holdOperation(state, stored, observation.holdOnly !== true);
}

// The release belongs to the generation it was taken on (and its rotations), never to a session
// that renewal later opened again under the same id.
function holdOperation(state: RegistryState, stored: StoredSession, isWork: boolean): () => void {
  const { operations, sessionId } = stored;
  operations.count += 1;
  if (isWork) state.workOperations += 1;
  let released = false;
  return (): void => {
    if (released) return;
    released = true;
    operations.count -= 1;
    if (isWork) state.workOperations -= 1;
    const live = state.sessions.get(sessionId);
    if (live?.operations !== operations) return;
    const nowMs = state.now();
    if (approvalExpired(live, nowMs) || nowMs - live.issuedAtMs >= state.absoluteTtlMs) {
      expireStoredSession(state, live, nowMs);
      return;
    }
    live.lastSeenAtMs = nowMs;
  };
}

function createRegistryState(deps: SessionRegistryDeps): RegistryState {
  return {
    sessions: new Map<string, StoredSession>(),
    issuedSessionIds: new Map<string, IssuedSession>(),
    workOperations: 0,
    activityLog: deps.activityLog,
    observeApprovalExpiry: deps.observeApprovalExpiry,
    now: deps.now ?? Date.now,
    idleTtlMs: deps.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
    absoluteTtlMs: deps.absoluteTtlMs ?? DEFAULT_ABSOLUTE_TTL_MS,
    pairingHeldSinceMs: deps.pairingHeldSinceMs,
    maxSessions: deps.maxSessions ?? DEFAULT_MAX_SESSIONS,
    salt: randomBytes(32).toString("hex"),
    mintSessionId: deps.mintSessionId ?? defaultSessionId,
    mintSecret: deps.mintSecret ?? defaultSecret,
  };
}

function inspectOperationCount(
  state: RegistryState,
  cookieToken: Parameters<SessionRegistry["inspectOperationCount"]>[0],
  observation: Parameters<SessionRegistry["inspectOperationCount"]>[1],
): number | undefined {
  const session = verifySession(state, cookieToken, false, {
    ...observation,
    purpose: observation?.purpose ?? "inspection",
  });
  return session === undefined
    ? undefined
    : state.sessions.get(session.sessionId)?.operations.count;
}

export function createSessionRegistry(deps: SessionRegistryDeps = {}): SessionRegistry {
  const state = createRegistryState(deps);
  return {
    mint: (principalLabel: string): SessionMint => mintSession(state, principalLabel),
    mintForApproval: (principalLabel, approval, resumeSessionId): SessionMint =>
      mintSession(state, principalLabel, approval, resumeSessionId),
    verify: (cookieToken, observation): AppSession | undefined =>
      verifySession(state, cookieToken, true, observation),
    inspect: (cookieToken, observation): AppSession | undefined =>
      verifySession(state, cookieToken, false, {
        ...observation,
        purpose: observation?.purpose ?? "inspection",
      }),
    inspectSession: (sessionId: string): AppSession | undefined =>
      inspectOwnedSession(state, sessionId),
    inspectOperationCount: (cookieToken, observation): number | undefined =>
      inspectOperationCount(state, cookieToken, observation),
    verifyForCookieRepair: (cookieToken, observation): number | undefined =>
      verifyForCookieRepair(state, cookieToken, observation),
    beginOperation: (cookieToken, observation): (() => void) | undefined =>
      beginSessionOperation(state, cookieToken, observation),
    observeAdmissionAuthority: (cookieToken, observation) =>
      observeAdmissionAuthority(state, cookieToken, observation),
    rotate: (sessionId, options): SessionMint | undefined =>
      rotateSession(
        state,
        sessionId,
        options?.onlyIfIdle === true,
        options?.correlationId ?? UNKNOWN_CORRELATION_ID,
      ),
    revoke: (sessionId: string): void => {
      revokeSession(state, sessionId);
    },
    revokeApproval: (approvalId: string): number => revokeApprovalSessions(state, approvalId),
    detachApprovalStore: (): void => {
      state.observeApprovalExpiry = undefined;
    },
    expireApprovalsAt: (observedAtMs: number): number =>
      expireApprovalSessions(state, observedAtMs),
    hasActiveOperation: (): boolean => state.workOperations > 0,
    provenSessionId: (cookieToken): string | undefined => provenSessionId(state, cookieToken),
    ranOut: (sessionId, rotationCount): boolean => sessionRanOut(state, sessionId, rotationCount),
    sessionCount: (): number => countValidSessions(state),
    proofStanding: (cookieToken): SessionProofStanding => proofStanding(state, cookieToken),
  };
}

function expireApprovalSessions(state: RegistryState, observedAtMs: number): number {
  if (!Number.isSafeInteger(observedAtMs) || observedAtMs < 0)
    throw new TypeError("Invalid browser approval expiry observation");
  let expired = 0;
  for (const session of state.sessions.values()) {
    if (session.approval === undefined || observedAtMs < session.approval.expiresAtMs) continue;
    endSession(state, session.sessionId);
    rememberRunOut(state, session.sessionId, session.approval);
    expired += 1;
  }
  recordObservedExpiry(state, expired, "approval");
  if (expired > 0) state.observeApprovalExpiry?.(observedAtMs);
  return expired;
}

function revokeApprovalSessions(state: RegistryState, approvalId: string): number {
  // A grant can be withdrawn after the matching stream has already closed.
  for (const [id, issued] of state.issuedSessionIds) {
    if (issued.ranOutApprovalId === approvalId) clearRunOut(state, id);
  }
  let revoked = 0;
  for (const session of state.sessions.values()) {
    if (session.approval?.approvalId !== approvalId) continue;
    endSession(state, session.sessionId);
    revoked += 1;
  }
  return revoked;
}
