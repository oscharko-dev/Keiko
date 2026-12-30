// Renewal grants for open windows (ADR-0141 D5, amendment 2026-12-24). A grant binds the
// non-extractable key a window held at the moment it was authorized (launcher pairing, or a
// browser approval that is not remembered) to the right to open a new session after the idle end.
// The cookie keeps its own limits; only the holder of the key can renew. Grants live in process
// memory, so a restart ends them. They end after 12 quiet hours: counted from the last action of
// the person, and not at all while Keiko is working.
//
// The key sits in browser storage that a local process can read, so it is never enough alone: each
// grant also sets an HttpOnly renewal cookie that only that browser sends back.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { BrowserApprovalPublicKey } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";

export const WINDOW_GRANT_QUIET_LIMIT_MS = 12 * 60 * 60 * 1_000;
/** How often running work is observed; far below the quiet limit. */
export const WINDOW_GRANT_WORK_SAMPLE_MS = 60 * 1_000;
// A longer gap between two observations is no quiet time: the computer slept, the process stood still
// or the clock was set forward.
const WINDOW_GRANT_LONGEST_COUNTED_GAP_MS = 2 * WINDOW_GRANT_WORK_SAMPLE_MS;
/** How long a browser keeps the renewal cookie; the grant itself decides whether it still counts. */
export const WINDOW_RENEWAL_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** One per origin, like the key: cookies ignore ports, so the name carries it. */
export function windowRenewalCookieName(origin: string): string {
  return `keiko_window_${new URL(origin).port || "default"}`;
}

const renewalDigest = (token: string): Buffer => createHash("sha256").update(token).digest();

const GRANT_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.window-grant.state",
  category: "http",
  owner: "keiko-server",
  emitter: "coding-app-session.windowGrants.record",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "granted",
        "quiet-limit",
        "invalid-clock",
        "sleep-not-counted",
        "capacity",
        "revoked",
        "signed-out",
        "replaced",
      ],
    },
    grantCount: { type: "integer", dataClass: "count", required: true },
    quietMs: { type: "integer", dataClass: "duration", required: false },
    uncountedMs: { type: "integer", dataClass: "duration", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.window-grant.state.observation"],
  releaseImpact: "patch",
});

type GrantState =
  | "granted"
  | "quiet-limit"
  | "invalid-clock"
  | "sleep-not-counted"
  | "capacity"
  | "revoked"
  | "signed-out"
  | "replaced";

export interface WindowGrant {
  readonly approvalId: string;
  readonly publicKey: BrowserApprovalPublicKey;
  readonly origin: string;
  readonly grantedAtMs: number;
  lastUseAtMs: number;
  /** Time observed without work or use. A clock set back adds nothing and takes nothing away. */
  quietMs: number;
  sessionId: string;
  readonly renewalDigest: Buffer;
}

export interface WindowGrants {
  /** Drop the process-only grants and stop sampling before the runtime stores close. */
  readonly dispose: () => void;
  readonly add: (grant: {
    readonly approvalId: string;
    readonly publicKey: BrowserApprovalPublicKey;
    readonly origin: string;
    readonly sessionId: string;
  }) => string;
  /** Whether the presented renewal cookie is the one this grant set. */
  readonly holdsRenewal: (approvalId: string, token: string | undefined) => boolean;
  readonly current: (approvalId: string) => WindowGrant | undefined;
  readonly list: () => readonly WindowGrant[];
  /** The person acted through this session: the quiet time starts again. */
  readonly noteUse: (sessionId: string) => void;
  /** Ends one grant; returns the session it opened last. */
  readonly revoke: (approvalId: string) => string | undefined;
  /** Sign-out: every grant that opened this session ends with it. */
  readonly revokeSession: (sessionId: string) => void;
  /** Ends the grant whose renewal cookie a browser presents. */
  readonly retireHeld: (token: string, reason: "signed-out" | "replaced") => void;
}

export interface WindowGrantDeps {
  readonly now: () => number;
  /** Whether anything in this process is working right now. */
  readonly isWorking: () => boolean;
  readonly maxGrants: number;
  readonly activityLog?: ServerLogSink | undefined;
}

/** The same identifier on both sides, derived from the public key, so pairing answers nothing new. */
export function windowApprovalId(key: BrowserApprovalPublicKey): string {
  const digest = createHash("sha256").update(JSON.stringify(["window", key.x, key.y]));
  return `bra_${digest.digest("hex").slice(0, 32)}`;
}

interface GrantsState {
  readonly deps: WindowGrantDeps;
  readonly grants: Map<string, WindowGrant>;
  lastSweepAtMs: number;
  sampler?: ReturnType<typeof setInterval> | undefined;
}

function record(
  state: GrantsState,
  grantState: GrantState,
  durations: { readonly quietMs?: number; readonly uncountedMs?: number } = {},
): void {
  state.deps.activityLog?.write(
    activityLogEvent(
      GRANT_OPERATION,
      { level: "info", correlationId: UNKNOWN_CORRELATION_ID },
      {
        state: grantState,
        grantCount: state.grants.size,
        ...durations,
      },
    ),
  );
}

function stopSampler(state: GrantsState): void {
  if (state.sampler === undefined) return;
  clearInterval(state.sampler);
  state.sampler = undefined;
}

function end(state: GrantsState, id: string, grantState: GrantState, quietMs?: number): void {
  if (!state.grants.delete(id)) return;
  if (state.grants.size === 0) stopSampler(state);
  record(state, grantState, quietMs === undefined ? {} : { quietMs });
}

function sweep(state: GrantsState): void {
  const now = state.deps.now();
  // Only time the process saw pass counts: a clock set back adds nothing, and a sleeping computer
  // or a clock set forward adds no more than the longest gap between two observations.
  const gapMs = Math.max(0, now - state.lastSweepAtMs);
  const elapsedMs = Math.min(gapMs, WINDOW_GRANT_LONGEST_COUNTED_GAP_MS);
  if (gapMs > elapsedMs && state.grants.size > 0)
    record(state, "sleep-not-counted", { uncountedMs: gapMs - elapsedMs });
  state.lastSweepAtMs = now;
  if (state.grants.size === 0) return;
  const working = state.deps.isWorking();
  for (const [id, grant] of state.grants) {
    grant.quietMs = working ? 0 : grant.quietMs + elapsedMs;
    // A clock moved back past the grant is not a measurable quiet time: end the grant.
    if (now < grant.grantedAtMs) end(state, id, "invalid-clock");
    else if (grant.quietMs >= WINDOW_GRANT_QUIET_LIMIT_MS)
      end(state, id, "quiet-limit", grant.quietMs);
  }
}

function startSampler(state: GrantsState): void {
  if (state.sampler !== undefined) return;
  state.sampler = setInterval(() => {
    sweep(state);
  }, WINDOW_GRANT_WORK_SAMPLE_MS);
  state.sampler.unref();
}

function evictWhenFull(state: GrantsState, approvalId: string): void {
  const { grants } = state;
  if (grants.size < state.deps.maxGrants || grants.has(approvalId)) return;
  const [leastUsed] = [...grants.values()].sort((a, b) => a.lastUseAtMs - b.lastUseAtMs);
  if (leastUsed !== undefined) end(state, leastUsed.approvalId, "capacity");
}

function add(state: GrantsState, input: Parameters<WindowGrants["add"]>[0]): string {
  sweep(state);
  evictWhenFull(state, input.approvalId);
  const now = state.deps.now();
  // Completing the same authorization again keeps its age; only the session and the cookie change.
  const held = state.grants.get(input.approvalId);
  const token = randomBytes(32).toString("base64url");
  state.grants.set(input.approvalId, {
    ...input,
    grantedAtMs: held?.grantedAtMs ?? now,
    lastUseAtMs: held?.lastUseAtMs ?? now,
    quietMs: held?.quietMs ?? 0,
    renewalDigest: renewalDigest(token),
  });
  if (held === undefined) record(state, "granted");
  startSampler(state);
  return token;
}

function noteUse(state: GrantsState, sessionId: string): void {
  sweep(state);
  const now = state.deps.now();
  for (const grant of state.grants.values()) {
    if (grant.sessionId !== sessionId) continue;
    grant.lastUseAtMs = now;
    grant.quietMs = 0;
  }
}

function holdsRenewal(state: GrantsState, approvalId: string, token: string | undefined): boolean {
  const grant = state.grants.get(approvalId);
  return (
    grant !== undefined &&
    token !== undefined &&
    timingSafeEqual(grant.renewalDigest, renewalDigest(token))
  );
}

export function createWindowGrants(deps: WindowGrantDeps): WindowGrants {
  const state: GrantsState = { deps, grants: new Map(), lastSweepAtMs: deps.now() };
  return {
    dispose: (): void => {
      stopSampler(state);
      state.grants.clear();
    },
    add: (input): string => add(state, input),
    holdsRenewal: (approvalId, token): boolean => holdsRenewal(state, approvalId, token),
    current: (approvalId): WindowGrant | undefined => {
      sweep(state);
      return state.grants.get(approvalId);
    },
    list: (): readonly WindowGrant[] => {
      sweep(state);
      return [...state.grants.values()];
    },
    noteUse: (sessionId): void => {
      noteUse(state, sessionId);
    },
    revoke: (approvalId): string | undefined => {
      const sessionId = state.grants.get(approvalId)?.sessionId;
      end(state, approvalId, "revoked");
      return sessionId;
    },
    revokeSession: (sessionId): void => {
      for (const [id, grant] of state.grants)
        if (grant.sessionId === sessionId) end(state, id, "signed-out");
    },
    retireHeld: (token, reason): void => {
      for (const id of state.grants.keys())
        if (holdsRenewal(state, id, token)) end(state, id, reason);
    },
  };
}
