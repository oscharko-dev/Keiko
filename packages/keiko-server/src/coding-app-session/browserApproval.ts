import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { createHash, createPublicKey, randomBytes, randomInt, verify } from "node:crypto";
import {
  BROWSER_APPROVAL_CHALLENGE_TTL_MS,
  BROWSER_APPROVAL_MAX_CHALLENGES,
  BROWSER_APPROVAL_MAX_RECORDS,
  BROWSER_APPROVAL_REMEMBER_TTL_MS,
  BROWSER_APPROVAL_REQUEST_TTL_MS,
  BROWSER_APPROVAL_VERSION,
  browserApprovalChallengeText,
  isBrowserApprovalOrigin,
  isBrowserApprovalPublicKey,
  validateBrowserApprovalChallenge,
  validateBrowserApprovalChallengeInput,
  validateBrowserApprovalDecisionInput,
  validateBrowserApprovalProofInput,
  validateBrowserApprovalRequestInput,
  type BrowserApprovalChallenge,
  type BrowserApprovalChallengeResult,
  type BrowserApprovalDescriptor,
  type BrowserApprovalDecisionInput,
  type BrowserApprovalManagementSnapshot,
  type BrowserApprovalPublicKey,
  type BrowserApprovalRequestDescriptor,
  type BrowserApprovalRequestResult,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import type { BrowserApprovalStore, StoredBrowserApproval } from "../store/browserApprovals.js";
import type { SessionMint, SessionProofObservation, SessionRegistry } from "./sessionRegistry.js";
import { APP_SESSION_COOKIE_MAX_AGE_SECONDS } from "./sessionCookie.js";
import {
  createWindowGrants,
  windowApprovalId,
  WINDOW_GRANT_QUIET_LIMIT_MS,
  windowRenewalCookieName,
  type WindowGrants,
} from "./windowGrants.js";

// Each renewed session keeps the registry's usual absolute bound.
const WINDOW_SESSION_LIFETIME_MS = APP_SESSION_COOKIE_MAX_AGE_SECONDS * 1_000;

interface ApprovedDecision {
  readonly approvalId: string;
  readonly approvedAtMs: number;
  readonly expiresAtMs: number;
  readonly remember: boolean;
}

interface PendingRequest {
  readonly descriptor: BrowserApprovalRequestDescriptor;
  readonly publicKey: BrowserApprovalPublicKey;
  readonly origin: string;
  decision?: ApprovedDecision;
  sessionId?: string;
}

interface ApprovalState {
  readonly registry: SessionRegistry;
  readonly store: BrowserApprovalStore;
  readonly installationId: string;
  readonly serverInstanceId: string;
  readonly requests: Map<string, PendingRequest>;
  readonly challenges: Map<string, BrowserApprovalChallenge>;
  readonly now: () => number;
  readonly windows: WindowGrants;
  disposed: boolean;
  lastObservedAtMs: number;
}

export type BrowserApprovalCompletion =
  | { readonly state: "unavailable" }
  | {
      readonly state: "active";
      readonly mint: SessionMint;
      readonly maxAgeSeconds: number;
      readonly approval?: BrowserApprovalDescriptor;
      /** The renewal cookie to keep in the browser, after a window renewal. */
      readonly windowRenewal?: WindowRenewalCookie;
    };

export interface WindowRenewalCookie {
  readonly name: string;
  readonly token: string;
}

/** The cookies the proving browser sent along. */
export interface PresentedCookies {
  readonly session?: string | undefined;
  readonly named: (name: string) => string | undefined;
}

const NO_COOKIES: PresentedCookies = { named: () => undefined };

/** Extends the existing app-session owner; no task, mode, or tool authority is granted. */
export interface BrowserApprovalService {
  /** Retire the graph's process-local authority before the stores it observes close. */
  readonly dispose: () => void;
  readonly request: (input: unknown, origin: string) => BrowserApprovalRequestResult;
  readonly snapshot: (
    cookie: string | undefined,
    observation?: SessionProofObservation,
  ) => BrowserApprovalManagementSnapshot | undefined;
  readonly approve: (
    cookie: string | undefined,
    input: unknown,
    observation?: SessionProofObservation,
  ) => boolean;
  readonly challenge: (input: unknown, origin: string) => BrowserApprovalChallengeResult;
  readonly prove: (
    input: unknown,
    origin: string,
    correlationId?: string,
    cookies?: PresentedCookies,
  ) => BrowserApprovalCompletion;
  readonly revoke: (
    cookie: string | undefined,
    approvalId: string,
    observation?: SessionProofObservation,
  ) => boolean;
  /** Binds the key a launcher-paired window presented to the session that pairing opened. */
  readonly adoptWindow: (
    mint: SessionMint,
    key: unknown,
    origin: string,
  ) => WindowRenewalCookie | undefined;
  readonly noteUse: (sessionId: string) => void;
  readonly endWindow: (sessionId: string) => void;
  /** The browser holding this renewal cookie signs out or receives another session. */
  readonly retireHeldWindow: (token: string, reason: "signed-out" | "replaced") => void;
}

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(16).toString("hex")}`;
}

function fingerprint(key: BrowserApprovalPublicKey): string {
  return createHash("sha256")
    .update(JSON.stringify(["P-256", key.x, key.y]))
    .digest("hex");
}

function publicKey(key: BrowserApprovalPublicKey): ReturnType<typeof createPublicKey> {
  return createPublicKey({ key: { kty: "EC", crv: "P-256", ...key }, format: "jwk" });
}

function usableKey(key: BrowserApprovalPublicKey): boolean {
  try {
    publicKey(key);
    return true;
  } catch (error) {
    // Only malformed public points are input refusals. Unexpected crypto failures remain diagnostic.
    if (error instanceof Error && "code" in error && error.code === "ERR_CRYPTO_INVALID_JWK")
      return false;
    throw error;
  }
}

function observedTime(state: ApprovalState): number | undefined {
  if (state.disposed) return undefined;
  const now = state.now();
  if (
    !Number.isSafeInteger(now) ||
    now < state.lastObservedAtMs ||
    now > Number.MAX_SAFE_INTEGER - BROWSER_APPROVAL_REMEMBER_TTL_MS
  )
    return undefined;
  state.registry.expireApprovalsAt(now);
  if (!state.store.observeTime(now)) return undefined;
  state.lastObservedAtMs = now;
  for (const [id, request] of state.requests) {
    if (retireRequest(state, request, now)) state.requests.delete(id);
  }
  for (const [id, challenge] of state.challenges) {
    if (now >= challenge.expiresAtMs) state.challenges.delete(id);
  }
  return now;
}

function retireRequest(state: ApprovalState, request: PendingRequest, now: number): boolean {
  const live =
    request.sessionId !== undefined &&
    state.registry.inspectSession(request.sessionId) !== undefined;
  if (request.sessionId !== undefined && !live) return true;
  if (now < request.descriptor.expiresAtMs) return false;
  return !(request.decision?.remember === false && now < request.decision.expiresAtMs && live);
}

function describeApproval(approval: StoredBrowserApproval): BrowserApprovalDescriptor {
  return {
    approvalId: approval.approvalId,
    remembered: true,
    approvedAtMs: approval.approvedAtMs,
    expiresAtMs: approval.expiresAtMs,
    lastUsedAtMs: approval.lastUsedAtMs,
    publicKeyFingerprint: fingerprint(approval.publicKey),
  };
}

function currentApproval(
  state: ApprovalState,
  approvalId: string,
  now: number,
): StoredBrowserApproval | undefined {
  return state.store
    .list()
    .find(
      (approval) =>
        approval.approvalId === approvalId &&
        approval.lastUsedAtMs <= now &&
        now < approval.expiresAtMs,
    );
}

function newChallenge(
  state: ApprovalState,
  purpose: "complete" | "renew",
  subjectId: string,
  origin: string,
  now: number,
): BrowserApprovalChallenge {
  return {
    schemaVersion: BROWSER_APPROVAL_VERSION,
    challengeId: randomId("bch"),
    purpose,
    subjectId,
    installationId: state.installationId,
    serverInstanceId: state.serverInstanceId,
    origin,
    nonce: randomBytes(32).toString("base64url"),
    issuedAtMs: now,
    expiresAtMs: now + BROWSER_APPROVAL_CHALLENGE_TTL_MS,
  };
}

function requestApproval(
  state: ApprovalState,
  input: unknown,
  origin: string,
): BrowserApprovalRequestResult {
  const parsed = validateBrowserApprovalRequestInput(input);
  const now = observedTime(state);
  if (!parsed.ok || now === undefined || state.requests.size >= BROWSER_APPROVAL_MAX_RECORDS)
    return { state: "unavailable" };
  const requestId = randomId("brq");
  if (!isBrowserApprovalOrigin(origin) || !usableKey(parsed.value.publicKey))
    return { state: "unavailable" };
  const descriptor: BrowserApprovalRequestDescriptor = {
    requestId,
    comparisonCode: String(randomInt(100_000_000)).padStart(8, "0"),
    requestedAtMs: now,
    expiresAtMs: now + BROWSER_APPROVAL_REQUEST_TTL_MS,
    rememberRequested: parsed.value.remember,
    publicKeyFingerprint: fingerprint(parsed.value.publicKey),
  };
  state.requests.set(requestId, {
    descriptor,
    publicKey: { ...parsed.value.publicKey },
    origin,
  });
  return { state: "pending", request: descriptor };
}

function requestForDecision(
  state: ApprovalState,
  input: BrowserApprovalDecisionInput,
): PendingRequest | undefined {
  const request = state.requests.get(input.requestId);
  if (
    request === undefined ||
    request.decision !== undefined ||
    request.descriptor.comparisonCode !== input.comparisonCode ||
    (input.remember && !request.descriptor.rememberRequested)
  )
    return undefined;
  return request;
}

function approveRequest(
  state: ApprovalState,
  cookie: string | undefined,
  input: unknown,
  observation?: SessionProofObservation,
): boolean {
  if (state.disposed || state.registry.verify(cookie, observation) === undefined) return false;
  const parsed = validateBrowserApprovalDecisionInput(input);
  const now = observedTime(state);
  if (!parsed.ok || now === undefined) return false;
  const request = requestForDecision(state, parsed.value);
  if (request === undefined) return false;
  const decision: ApprovedDecision = {
    // A session-only approval is its window's grant, named by the key that window holds.
    approvalId: parsed.value.remember ? randomId("bra") : windowApprovalId(request.publicKey),
    approvedAtMs: now,
    expiresAtMs:
      now +
      (parsed.value.remember
        ? BROWSER_APPROVAL_REMEMBER_TTL_MS
        : APP_SESSION_COOKIE_MAX_AGE_SECONDS * 1_000),
    remember: parsed.value.remember,
  };
  if (
    decision.remember &&
    !state.store.insert({
      ...decision,
      publicKey: request.publicKey,
      origin: request.origin,
      lastUsedAtMs: now,
    })
  )
    return false;
  request.decision = decision;
  return true;
}

function completionReadiness(
  state: ApprovalState,
  subjectId: string,
  origin: string,
  now: number,
): "ready" | "pending" | "unavailable" {
  const request = state.requests.get(subjectId);
  if (request?.origin !== origin || now >= request.descriptor.expiresAtMs) return "unavailable";
  return request.decision === undefined ? "pending" : "ready";
}

function renewalOrigin(state: ApprovalState, id: string, now: number): string | undefined {
  return state.windows.current(id)?.origin ?? currentApproval(state, id, now)?.origin;
}

function issueChallenge(
  state: ApprovalState,
  input: unknown,
  origin: string,
): BrowserApprovalChallengeResult {
  const parsed = validateBrowserApprovalChallengeInput(input);
  const now = observedTime(state);
  if (!parsed.ok || now === undefined) return { state: "unavailable" };
  if (parsed.value.purpose === "complete") {
    const readiness = completionReadiness(state, parsed.value.subjectId, origin, now);
    if (readiness !== "ready") return { state: readiness };
  } else if (renewalOrigin(state, parsed.value.subjectId, now) !== origin) {
    return { state: "unavailable" };
  }
  const challenge = newChallenge(state, parsed.value.purpose, parsed.value.subjectId, origin, now);
  if (!validateBrowserApprovalChallenge(challenge).ok) return { state: "unavailable" };
  retirePreviousChallenges(state, challenge);
  if (state.challenges.size >= BROWSER_APPROVAL_MAX_CHALLENGES) return { state: "unavailable" };
  state.challenges.set(challenge.challengeId, challenge);
  return { state: "challenge", challenge };
}

function retirePreviousChallenges(state: ApprovalState, challenge: BrowserApprovalChallenge): void {
  for (const [id, previous] of state.challenges) {
    if (previous.subjectId === challenge.subjectId && previous.purpose === challenge.purpose)
      state.challenges.delete(id);
  }
}

function verifyProof(
  key: BrowserApprovalPublicKey,
  challenge: BrowserApprovalChallenge,
  signature: string,
): boolean {
  return verify(
    "sha256",
    Buffer.from(browserApprovalChallengeText(challenge)),
    { key: publicKey(key), dsaEncoding: "ieee-p1363" },
    Buffer.from(signature, "base64url"),
  );
}

function grantWindow(
  state: ApprovalState,
  approvalId: string,
  publicKey: BrowserApprovalPublicKey,
  origin: string,
  mint: SessionMint,
): WindowRenewalCookie {
  const token = state.windows.add({
    approvalId,
    publicKey,
    origin,
    sessionId: mint.session.sessionId,
  });
  return { name: windowRenewalCookieName(origin), token };
}

function withRenewalCookie(
  result: BrowserApprovalCompletion,
  windowRenewal: WindowRenewalCookie | undefined,
): BrowserApprovalCompletion {
  return result.state === "active" && windowRenewal !== undefined
    ? { ...result, windowRenewal }
    : result;
}

function finishRequest(
  state: ApprovalState,
  request: PendingRequest,
  decision: ApprovedDecision,
  now: number,
  correlationId: string,
): BrowserApprovalCompletion {
  const approval = decision.remember ? currentApproval(state, decision.approvalId, now) : undefined;
  if (decision.remember && approval === undefined) return { state: "unavailable" };
  if (approval !== undefined && !state.store.touch(approval.approvalId, now))
    return { state: "unavailable" };
  const mint =
    request.sessionId === undefined
      ? state.registry.mintForApproval("Approved browser", decision)
      : state.registry.rotate(request.sessionId, { onlyIfIdle: true, correlationId });
  if (mint === undefined) return { state: "unavailable" };
  request.sessionId = mint.session.sessionId;
  const windowRenewal = decision.remember
    ? undefined
    : grantWindow(state, decision.approvalId, request.publicKey, request.origin, mint);
  const touched = approval === undefined ? undefined : { ...approval, lastUsedAtMs: now };
  return withRenewalCookie(completion(state, mint, touched, correlationId), windowRenewal);
}

function completeRequest(
  state: ApprovalState,
  challenge: BrowserApprovalChallenge,
  signature: string,
  now: number,
  correlationId: string,
): BrowserApprovalCompletion {
  const request = state.requests.get(challenge.subjectId);
  const decision = request?.decision;
  if (
    request === undefined ||
    decision === undefined ||
    now >= decision.expiresAtMs ||
    now >= request.descriptor.expiresAtMs
  )
    return { state: "unavailable" };
  if (!verifyProof(request.publicKey, challenge, signature)) return { state: "unavailable" };
  return finishRequest(state, request, decision, now, correlationId);
}

function completion(
  state: ApprovalState,
  mint: SessionMint,
  approval: StoredBrowserApproval | undefined,
  correlationId: string,
): BrowserApprovalCompletion {
  const remaining = state.registry.verifyForCookieRepair(mint.cookieToken, {
    correlationId,
    purpose: "repair",
  });
  if (remaining === undefined || remaining < 1_000) {
    state.registry.revoke(mint.session.sessionId);
    return { state: "unavailable" };
  }
  return {
    state: "active",
    mint,
    maxAgeSeconds: Math.floor(remaining / 1_000),
    ...(approval === undefined ? {} : { approval: describeApproval(approval) }),
  };
}

function renewApproval(
  state: ApprovalState,
  challenge: BrowserApprovalChallenge,
  signature: string,
  now: number,
  correlationId: string,
): BrowserApprovalCompletion {
  const approval = currentApproval(state, challenge.subjectId, now);
  if (
    approval?.origin !== challenge.origin ||
    !verifyProof(approval.publicKey, challenge, signature)
  )
    return { state: "unavailable" };
  if (!state.store.touch(approval.approvalId, now)) return { state: "unavailable" };
  return completion(
    state,
    state.registry.mintForApproval("Remembered browser", approval),
    {
      ...approval,
      lastUsedAtMs: now,
    },
    correlationId,
  );
}

function renewWindow(
  state: ApprovalState,
  challenge: BrowserApprovalChallenge,
  signature: string,
  now: number,
  correlationId: string,
  cookies: PresentedCookies,
): BrowserApprovalCompletion {
  const grant = state.windows.current(challenge.subjectId);
  const name = windowRenewalCookieName(challenge.origin);
  const token = cookies.named(name);
  if (
    grant?.origin !== challenge.origin ||
    token === undefined ||
    !state.windows.holdsRenewal(grant.approvalId, token) ||
    !verifyProof(grant.publicKey, challenge, signature)
  )
    return { state: "unavailable" };
  // A session still alive under this grant is rotated, never doubled.
  const live = state.registry.inspectSession(grant.sessionId) !== undefined;
  const mint = live
    ? state.registry.rotate(grant.sessionId, { onlyIfIdle: true, correlationId })
    : state.registry.mintForApproval(
        "Open window",
        { approvalId: grant.approvalId, expiresAtMs: now + WINDOW_SESSION_LIFETIME_MS },
        grant.sessionId,
      );
  if (mint === undefined) return { state: "unavailable" };
  grant.sessionId = mint.session.sessionId;
  return withRenewalCookie(completion(state, mint, undefined, correlationId), { name, token });
}

function renew(
  state: ApprovalState,
  challenge: BrowserApprovalChallenge,
  signature: string,
  now: number,
  correlationId: string,
  cookies: PresentedCookies,
): BrowserApprovalCompletion {
  return state.windows.current(challenge.subjectId) === undefined
    ? renewApproval(state, challenge, signature, now, correlationId)
    : renewWindow(state, challenge, signature, now, correlationId, cookies);
}

function adoptWindow(
  state: ApprovalState,
  mint: SessionMint,
  key: unknown,
  origin: string,
): WindowRenewalCookie | undefined {
  if (state.disposed) return undefined;
  if (!isBrowserApprovalPublicKey(key) || !isBrowserApprovalOrigin(origin) || !usableKey(key))
    return undefined;
  return grantWindow(state, windowApprovalId(key), { x: key.x, y: key.y }, origin, mint);
}

// A browser that receives a session no longer needs what renews the one it held before.
function retireReplaced(
  state: ApprovalState,
  result: BrowserApprovalCompletion,
  origin: string,
  cookies: PresentedCookies,
): BrowserApprovalCompletion {
  if (result.state !== "active") return result;
  const held = cookies.named(windowRenewalCookieName(origin));
  // A window renewal keeps the cookie it presented; any other new session gives it up.
  if (held !== undefined && held !== result.windowRenewal?.token)
    state.windows.retireHeld(held, "replaced");
  return result;
}

function proveApproval(
  state: ApprovalState,
  input: unknown,
  origin: string,
  correlationId: string,
  cookies: PresentedCookies,
): BrowserApprovalCompletion {
  const parsed = validateBrowserApprovalProofInput(input);
  const now = observedTime(state);
  if (!parsed.ok || now === undefined) return { state: "unavailable" };
  const challenge = state.challenges.get(parsed.value.challengeId);
  state.challenges.delete(parsed.value.challengeId);
  if (challenge?.origin !== origin || now < challenge.issuedAtMs) return { state: "unavailable" };
  return challenge.purpose === "complete"
    ? completeRequest(state, challenge, parsed.value.signature, now, correlationId)
    : renew(state, challenge, parsed.value.signature, now, correlationId, cookies);
}

function managementSnapshot(
  state: ApprovalState,
  cookie: string | undefined,
  observation?: SessionProofObservation,
): BrowserApprovalManagementSnapshot | undefined {
  if (
    state.disposed ||
    state.registry.inspect(cookie, observation) === undefined ||
    observedTime(state) === undefined
  )
    return undefined;
  return {
    requests: [...state.requests.values()]
      .filter((request) => request.decision === undefined)
      .map((request) => ({ ...request.descriptor })),
    approvals: [...state.store.list().map(describeApproval), ...sessionApprovalDescriptors(state)],
  };
}

function sessionApprovalDescriptors(state: ApprovalState): readonly BrowserApprovalDescriptor[] {
  const now = state.now();
  const windows = state.windows.list().map((grant) => ({
    approvalId: grant.approvalId,
    remembered: false,
    approvedAtMs: grant.grantedAtMs,
    expiresAtMs: now + WINDOW_GRANT_QUIET_LIMIT_MS - grant.quietMs,
    lastUsedAtMs: grant.lastUseAtMs,
    publicKeyFingerprint: fingerprint(grant.publicKey),
  }));
  return [...windows, ...openSessionDecisions(state)];
}

// Approved here and not yet completed by its browser: visible and revocable already.
function openSessionDecisions(state: ApprovalState): readonly BrowserApprovalDescriptor[] {
  return [...state.requests.values()].flatMap(({ decision, sessionId, descriptor }) =>
    decision?.remember !== false || sessionId !== undefined
      ? []
      : [
          {
            approvalId: decision.approvalId,
            remembered: false,
            approvedAtMs: decision.approvedAtMs,
            expiresAtMs: decision.expiresAtMs,
            lastUsedAtMs: decision.approvedAtMs,
            publicKeyFingerprint: descriptor.publicKeyFingerprint,
          },
        ],
  );
}

function revokeWindow(state: ApprovalState, id: string): boolean {
  const sessionId = state.windows.revoke(id);
  if (sessionId !== undefined) state.registry.revoke(sessionId);
  return sessionId !== undefined;
}

// The requests and open challenges of a revoked approval; returns how many requests went.
function forgetApprovalRequests(state: ApprovalState, id: string): number {
  const subjects = new Set([id]);
  for (const [requestId, request] of state.requests) {
    if (request.decision?.approvalId !== id) continue;
    state.requests.delete(requestId);
    subjects.add(requestId);
  }
  for (const [challengeId, challenge] of state.challenges) {
    if (subjects.has(challenge.subjectId)) state.challenges.delete(challengeId);
  }
  return subjects.size - 1;
}

function revokeApproval(
  state: ApprovalState,
  cookie: string | undefined,
  id: string,
  observation?: SessionProofObservation,
): boolean {
  if (
    state.disposed ||
    state.registry.verify(cookie, observation) === undefined ||
    observedTime(state) === undefined
  )
    return false;
  const removed = state.store.remove(id);
  const endedWindow = revokeWindow(state, id);
  const revokedSessions = state.registry.revokeApproval(id);
  const forgottenRequests = forgetApprovalRequests(state, id);
  return removed || endedWindow || revokedSessions > 0 || forgottenRequests > 0;
}

function createApprovalState(deps: {
  readonly registry: SessionRegistry;
  readonly store: BrowserApprovalStore;
  readonly now?: () => number;
  /** Whether anything in this process is working; open windows do not go quiet meanwhile. */
  readonly isWorking?: () => boolean;
  readonly activityLog?: ServerLogSink | undefined;
}): ApprovalState {
  const now = deps.now ?? Date.now;
  return {
    registry: deps.registry,
    store: deps.store,
    now,
    windows: createWindowGrants({
      now,
      isWorking: deps.isWorking ?? ((): boolean => false),
      maxGrants: BROWSER_APPROVAL_MAX_RECORDS,
      activityLog: deps.activityLog,
    }),
    disposed: false,
    lastObservedAtMs: 0,
    installationId: deps.store.installationId(),
    serverInstanceId: randomBytes(16).toString("hex"),
    requests: new Map(),
    challenges: new Map(),
  };
}

export function createBrowserApprovalService(deps: {
  readonly registry: SessionRegistry;
  readonly store: BrowserApprovalStore;
  readonly now?: () => number;
  /** Whether anything in this process is working; open windows do not go quiet meanwhile. */
  readonly isWorking?: () => boolean;
  readonly activityLog?: ServerLogSink | undefined;
}): BrowserApprovalService {
  const state = createApprovalState(deps);
  return {
    dispose: (): void => {
      state.disposed = true;
      state.registry.detachApprovalStore();
      state.windows.dispose();
      state.requests.clear();
      state.challenges.clear();
    },
    request: (input, origin): BrowserApprovalRequestResult => requestApproval(state, input, origin),
    snapshot: (cookie, observation): BrowserApprovalManagementSnapshot | undefined =>
      managementSnapshot(state, cookie, observation),
    approve: (cookie, input, observation): boolean =>
      approveRequest(state, cookie, input, observation),
    challenge: (input, origin): BrowserApprovalChallengeResult =>
      issueChallenge(state, input, origin),
    prove: (
      input,
      origin,
      correlationId = UNKNOWN_CORRELATION_ID,
      cookies = NO_COOKIES,
    ): BrowserApprovalCompletion => {
      const result = proveApproval(state, input, origin, correlationId, cookies);
      return retireReplaced(state, result, origin, cookies);
    },
    revoke: (cookie, id, observation): boolean => revokeApproval(state, cookie, id, observation),
    adoptWindow: (mint, key, origin): WindowRenewalCookie | undefined =>
      adoptWindow(state, mint, key, origin),
    noteUse: state.windows.noteUse,
    endWindow: state.windows.revokeSession,
    retireHeldWindow: state.windows.retireHeld,
  };
}
