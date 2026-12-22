// Issue #1392 — live editor-agent session registry, bounded action queue, and SSE event bus.
//
// The server COORDINATES; the browser bridge OWNS live editor mutation (ADR-0060). This module is the
// single owner of the in-memory, non-persistent control-plane state that the BFF routes operate over:
//
//   1. Session registry  — the latest snapshot each browser bridge has published (bounded).
//   2. Bridge liveness    — which sessions currently hold at least one live SSE connection. A queued
//                           action is only meaningful when a live bridge can execute it; otherwise the
//                           route answers a structured NO_ACTIVE_BRIDGE conflict (AC1).
//   3. Bounded action queue — in-flight actions awaiting a browser result, each armed with a timeout so
//                           a silent bridge cannot strand the queue (AC2). The queue is keyed PER
//                           SESSION so a result, timeout, or re-queue for one session can never touch
//                           another session's slots; the per-session depth is bounded (perf).
//   4. Event bus          — fan-out of session/action/result events, scoped per session so an action
//                           for one session never reaches another session's bridge (bounded fan-out).
//
// The registry NEVER mutates editor/React state and NEVER executes an action — it records, bounds,
// times out, and fans out (AC5). It produces only post-admission *lifecycle* failures (TIMED_OUT /
// QUEUE_FULL); preflight *conflicts* are the route's policy. No raw source content (snapshot text,
// edits, patch bodies) is logged here. The factory mirrors the `createRunRegistry` idiom: a small
// state record plus module-level operations, so each operation stays short and explicitly typed.

import { timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  EditorAgentAction,
  EditorAgentActionResult,
  EditorAgentEvent,
  EditorAgentFailureCode,
  EditorAgentSessionSnapshot,
} from "@oscharko-dev/keiko-contracts";
import {
  isEditorBufferSafetySnapshot,
  EDITOR_AGENT_SCHEMA_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { isMutatingEditorAgentAction } from "@oscharko-dev/keiko-contracts/runtime/editor-agent-governance";

// A queued action the bridge never acknowledges within ACTION_TIMEOUT_MS is failed and evicted so the
// bounded queue self-heals (AC2). MAX_QUEUED_PER_SESSION bounds the in-flight depth per session;
// MAX_SESSIONS bounds the snapshot registry so a long-lived server cannot grow it without limit.
export const EDITOR_AGENT_ACTION_TIMEOUT_MS = 15_000;
export const EDITOR_AGENT_REVIEW_TIMEOUT_MS = 30 * 60 * 1_000;
export const EDITOR_AGENT_MAX_QUEUED_PER_SESSION = 64;
export const EDITOR_AGENT_MAX_SESSIONS = 256;
// #4107 — the queue is also bounded by the serialized bytes it retains. One action may carry up to
// EDITOR_AGENT_ACTION_MAX_BODY_BYTES (about 25 MiB since #4102), so the count bound alone allowed
// about 1.6 GiB per session. 64 MiB per session holds two maximal actions (the real worst case:
// only one MUTATING action may be in flight per session, so further bodies are small read or
// navigation actions); 256 MiB for the process is four full sessions of that, a ceiling that
// stays far below the heap limit however many of the 256 sessions queue at once. A maximal
// action therefore always fits an empty queue, and the bounds never refuse a lone legitimate one.
export const EDITOR_AGENT_MAX_QUEUED_BYTES_PER_SESSION = 64 * 1_048_576;
export const EDITOR_AGENT_MAX_QUEUED_BYTES_TOTAL = 256 * 1_048_576;

export type EditorAgentSubscriber = (event: EditorAgentEvent) => void;

export interface EditorAgentRegistryOptions {
  // Milliseconds before an unacknowledged queued action is failed with TIMED_OUT.
  readonly actionTimeoutMs?: number | undefined;
  // Human diff review is intentionally much longer than immediate controller actions.
  readonly reviewTimeoutMs?: number | undefined;
  // Maximum in-flight (queued, not yet resolved) actions per session before QUEUE_FULL backpressure.
  readonly maxQueuedPerSession?: number | undefined;
  // Maximum serialized bytes of in-flight actions per session / across the process (QUEUE_FULL).
  readonly maxQueuedBytesPerSession?: number | undefined;
  readonly maxQueuedBytesTotal?: number | undefined;
  // Maximum registered session snapshots before the oldest idle session is evicted.
  readonly maxSessions?: number | undefined;
  // Injection seams so unit tests drive the action timeout deterministically. Production uses an
  // unref'd setTimeout so a pending action never keeps the process alive.
  readonly setTimer?: ((handler: () => void, ms: number) => unknown) | undefined;
  readonly clearTimer?: ((handle: unknown) => void) | undefined;
}

// Which capacity bound refused an action (all answer QUEUE_FULL): the in-flight count of the
// session, the serialized bytes of the session, or the serialized bytes of the whole process.
export type EditorAgentQueueRefusalReason = "queue-count" | "session-bytes" | "process-bytes";

// Body-free refusal facts for the Activity Log: counts and bytes only, never the action.
export interface EditorAgentQueueRefusal {
  readonly reason: EditorAgentQueueRefusalReason;
  readonly actionBytes: number;
  readonly sessionQueuedCount: number;
  readonly sessionQueuedBytes: number;
  readonly processQueuedBytes: number;
}

export type EditorAgentQueueOutcome =
  | { readonly kind: "queued"; readonly result: EditorAgentActionResult }
  | {
      readonly kind: "rejected";
      readonly result: EditorAgentActionResult;
      readonly queueRefusal?: EditorAgentQueueRefusal | undefined;
    };

interface QueueOptions {
  readonly runtimeOwned?: boolean | undefined;
  readonly onExpire?: (() => void) | undefined;
}

type PendingIdentity = Pick<EditorAgentAction, "actionId" | "sessionId" | "idempotencyKey">;

export interface EditorAgentRegistry {
  registerBufferSnapshot(snapshot: EditorAgentSessionSnapshot, capabilityDigest: string): boolean;
  refreshBufferSnapshot(snapshot: EditorAgentSessionSnapshot, capabilityDigest: string): boolean;
  releaseBufferSnapshot(sessionId: string, capabilityDigest: string): boolean;
  registerSnapshot(snapshot: EditorAgentSessionSnapshot, capabilityDigest?: string): boolean;
  refreshSnapshot(snapshot: EditorAgentSessionSnapshot, capabilityDigest: string): boolean;
  rotateSnapshotCapability(snapshot: EditorAgentSessionSnapshot, capabilityDigest: string): boolean;
  listSessions(): readonly EditorAgentSessionSnapshot[];
  snapshotFor(sessionId: string): EditorAgentSessionSnapshot | undefined;
  bufferSnapshotFor(sessionId: string): EditorAgentSessionSnapshot | undefined;
  selectSnapshot(sessionId?: string): EditorAgentSessionSnapshot | undefined;
  hasLiveBridge(sessionId: string): boolean;
  liveBridgeCount(sessionId: string): number;
  matchesBridgeDecisionCapabilityDigest(sessionId: string, capabilityDigest: string): boolean;
  hasValidBridgeLease(sessionId: string, capabilityDigest: string): boolean;
  connect(sessionId: string | undefined, send: EditorAgentSubscriber): () => void;
  connectAuthenticated(
    sessionId: string,
    capabilityDigest: string,
    send: EditorAgentSubscriber,
  ): (() => void) | undefined;
  // Admits `action` to the bounded per-session queue (arming its timeout) and fans out `emitAction` —
  // the route passes the possibly patch-derived envelope to broadcast, keyed for lifecycle by the
  // original action's (sessionId, actionId). The caller MUST have already cleared preflight policy.
  // A second admit for an actionId already in flight for that session is rejected (no silent
  // supersede), so the first action's deadline is preserved.
  queueAction(
    action: EditorAgentAction,
    emitAction: EditorAgentAction,
    options?: QueueOptions,
  ): EditorAgentQueueOutcome;
  // Atomically removes and returns the exact original action for one pending session/action pair.
  // Result requests use this one-use claim before any server-side commit can run.
  takePendingAction(
    sessionId: string,
    actionId: string,
    capabilityDigest: string,
  ): EditorAgentAction | undefined;
  // Removes only runtime-originated actions for the exact server-owned authority run. This is used
  // during runtime revocation so a later browser review result cannot claim a stale mutation.
  readonly cancelPendingByAuthorityRun: (runId: string, only?: PendingIdentity) => number;
  isRuntimeOwnedAction(action: EditorAgentAction): boolean;
  // Fans out a result event after the route has authenticated and claimed any pending action.
  // Reporting alone never clears a queue slot.
  reportResult(result: EditorAgentActionResult): void;
  pendingCount(sessionId: string): number;
  // Serialized bytes held by queued actions: one session, or the whole process without an id.
  queuedBytes(sessionId?: string): number;
  reset(): void;
}

interface PendingAction {
  readonly action: EditorAgentAction;
  readonly timer: unknown;
  readonly runtimeOwned: boolean;
  // Serialized size of `action`, charged against the byte bounds until the slot is released.
  readonly bytes: number;
}

type EditorAgentEventPayload =
  | { readonly type: "session"; readonly snapshot: EditorAgentSessionSnapshot }
  | { readonly type: "action"; readonly action: EditorAgentAction }
  | { readonly type: "result"; readonly result: EditorAgentActionResult };

interface RegistryState {
  readonly sessions: Map<string, EditorAgentSessionSnapshot>;
  readonly capabilityDigests: Map<string, string>;
  readonly bufferSessions: Set<string>;
  readonly bridges: Map<string, Set<EditorAgentSubscriber>>;
  readonly observers: Set<EditorAgentSubscriber>;
  // sessionId -> actionId -> pending entry. Session-scoped so no cross-session interference is possible
  // and the per-session depth is exactly the inner map's size (no separate counter to drift).
  readonly pending: Map<string, Map<string, PendingAction>>;
  runtimeOwnedActions: WeakSet<EditorAgentAction>;
  readonly actionTimeoutMs: number;
  readonly reviewTimeoutMs: number;
  readonly maxQueuedPerSession: number;
  readonly maxQueuedBytesPerSession: number;
  readonly maxQueuedBytesTotal: number;
  readonly maxSessions: number;
  readonly setTimer: (handler: () => void, ms: number) => unknown;
  readonly clearTimer: (handle: unknown) => void;
  eventSeq: number;
}

function defaultSetTimer(handler: () => void, ms: number): unknown {
  const handle = setTimeout(handler, ms);
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function lifecycleFailure(
  action: EditorAgentAction,
  code: EditorAgentFailureCode,
  message: string,
): EditorAgentActionResult {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    actionId: action.actionId,
    sessionId: action.sessionId,
    ...resultRootAttribution(action),
    status: "failed",
    message,
    failure: { code, message },
  };
}

function resultRootAttribution(
  action: EditorAgentAction,
): Partial<Pick<EditorAgentActionResult, "rootAttribution">> {
  const binding = action.rootBinding;
  return binding === undefined
    ? {}
    : {
        rootAttribution: {
          rootRef: binding.rootRef,
          rootIdentityDigest: binding.rootIdentityDigest,
        },
      };
}

function eventSessionId(event: EditorAgentEvent): string | undefined {
  switch (event.type) {
    case "session":
      return event.snapshot.sessionId;
    case "action":
      return event.action.sessionId;
    case "result":
      return event.result.sessionId;
    case "heartbeat":
      return undefined;
  }
}

function bodyFreeConflict(
  conflict: NonNullable<EditorAgentActionResult["conflict"]>,
): NonNullable<EditorAgentActionResult["conflict"]> {
  return {
    code: conflict.code,
    message: "Result detail is available only on the session-scoped bridge.",
    ...(conflict.file === undefined ? {} : { file: conflict.file }),
  };
}

function bodyFreeResult(result: EditorAgentActionResult): EditorAgentActionResult {
  return {
    schemaVersion: result.schemaVersion,
    actionId: result.actionId,
    sessionId: result.sessionId,
    ...(result.rootAttribution === undefined ? {} : { rootAttribution: result.rootAttribution }),
    status: result.status,
    ...(result.conflict === undefined ? {} : { conflict: bodyFreeConflict(result.conflict) }),
    ...(result.failure === undefined
      ? {}
      : {
          failure: {
            code: result.failure.code,
            message: "Result detail is available only on the session-scoped bridge.",
          },
        }),
    ...(result.files === undefined
      ? {}
      : {
          files: result.files.map((file) => ({
            file: file.file,
            status: file.status,
            ...(file.conflict === undefined ? {} : { conflict: bodyFreeConflict(file.conflict) }),
          })),
        }),
    // Server-resolved navigation/search data is returned only to the direct action caller; global
    // observers and bridge streams remain content-free by construction.
  };
}

function observerEvent(event: EditorAgentEvent): EditorAgentEvent | null {
  if (event.type === "result") return { ...event, result: bodyFreeResult(event.result) };
  return event.type === "heartbeat" ? event : null;
}

// Content-bearing session/action events reach only the matching bridge. Global observers retain a
// body-free result projection; a session-less heartbeat reaches every live bridge.
function deliver(state: RegistryState, event: EditorAgentEvent): void {
  const observable = observerEvent(event);
  if (observable !== null) {
    for (const send of state.observers) send(observable);
  }
  const sessionId = eventSessionId(event);
  if (sessionId === undefined) {
    for (const set of state.bridges.values()) {
      for (const send of set) send(event);
    }
    return;
  }
  const set = state.bridges.get(sessionId);
  if (set === undefined) return;
  for (const send of set) send(event);
}

function emit(state: RegistryState, payload: EditorAgentEventPayload): void {
  state.eventSeq += 1;
  deliver(state, {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    eventId: `editor-agent-${String(state.eventSeq)}`,
    ...payload,
  });
}

function clearPending(state: RegistryState, sessionId: string, actionId: string): boolean {
  const inner = state.pending.get(sessionId);
  const entry = inner?.get(actionId);
  if (inner === undefined || entry === undefined) return false;
  state.clearTimer(entry.timer);
  inner.delete(actionId);
  if (inner.size === 0) state.pending.delete(sessionId);
  return true;
}

function takePendingActionImpl(
  state: RegistryState,
  sessionId: string,
  actionId: string,
  capabilityDigest: string,
): EditorAgentAction | undefined {
  if (!hasValidBridgeLeaseImpl(state, sessionId, capabilityDigest)) return undefined;
  const action = state.pending.get(sessionId)?.get(actionId)?.action;
  if (action === undefined) return undefined;
  clearPending(state, sessionId, actionId);
  return action;
}

function cancelPendingByAuthorityRunImpl(
  state: RegistryState,
  runId: string,
  only?: PendingIdentity,
): number {
  let cancelled = 0;
  for (const [sessionId, inner] of state.pending) {
    for (const [actionId, entry] of inner) {
      if (!isRuntimeActionForRun(entry, runId, only)) continue;
      state.clearTimer(entry.timer);
      inner.delete(actionId);
      cancelled += 1;
      emit(state, { type: "result", result: cancelledRuntimeResult(entry.action) });
    }
    if (inner.size === 0) state.pending.delete(sessionId);
  }
  return cancelled;
}

function isRuntimeActionForRun(
  entry: PendingAction,
  runId: string,
  only?: PendingIdentity,
): boolean {
  const { action } = entry;
  if (!entry.runtimeOwned || action.authorityRef?.runId !== runId) return false;
  return (
    !only ||
    (only.actionId === action.actionId &&
      only.sessionId === action.sessionId &&
      only.idempotencyKey === action.idempotencyKey)
  );
}

function cancelledRuntimeResult(action: EditorAgentAction): EditorAgentActionResult {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    actionId: action.actionId,
    sessionId: action.sessionId,
    ...resultRootAttribution(action),
    status: "failed",
    message: "The runtime action was cancelled.",
  };
}

function onTimeout(state: RegistryState, action: EditorAgentAction, onExpire?: () => void): void {
  const inner = state.pending.get(action.sessionId);
  // A stale timer must never evict a newer action reusing the same key.
  if (inner?.get(action.actionId)?.action !== action) return;
  inner.delete(action.actionId);
  if (inner.size === 0) state.pending.delete(action.sessionId);
  onExpire?.();
  emit(state, {
    type: "result",
    result: lifecycleFailure(
      action,
      "TIMED_OUT",
      "The browser bridge did not report a result before the deadline.",
    ),
  });
}

function connectImpl(
  state: RegistryState,
  sessionId: string | undefined,
  send: EditorAgentSubscriber,
): () => void {
  if (sessionId === undefined) {
    state.observers.add(send);
    return () => {
      state.observers.delete(send);
    };
  }
  if (state.bufferSessions.has(sessionId)) return (): void => undefined;
  let set = state.bridges.get(sessionId);
  if (set === undefined) {
    set = new Set();
    state.bridges.set(sessionId, set);
  }
  set.add(send);
  return () => {
    const current = state.bridges.get(sessionId);
    if (current === undefined) return;
    current.delete(send);
    if (current.size === 0) state.bridges.delete(sessionId);
  };
}

function connectAuthenticatedImpl(
  state: RegistryState,
  sessionId: string,
  capabilityDigest: string,
  send: EditorAgentSubscriber,
): (() => void) | undefined {
  if (state.bufferSessions.has(sessionId)) return undefined;
  if (!digestMatches(state.capabilityDigests.get(sessionId), capabilityDigest)) return undefined;
  return connectImpl(state, sessionId, send);
}

function hasPendingMutation(inner: ReadonlyMap<string, PendingAction> | undefined): boolean {
  if (inner === undefined) return false;
  return [...inner.values()].some((entry) => isMutatingEditorAgentAction(entry.action.type));
}

function actionTimeoutMs(state: RegistryState, action: EditorAgentAction): number {
  return action.type === "applyPatch" || action.type === "applyChangeset"
    ? state.reviewTimeoutMs
    : state.actionTimeoutMs;
}

function queueActionImpl(
  state: RegistryState,
  action: EditorAgentAction,
  emitAction: EditorAgentAction,
  options?: QueueOptions,
): EditorAgentQueueOutcome {
  const inner = state.pending.get(action.sessionId);
  const rejection = queueRejection(action, inner);
  if (rejection !== undefined) return rejection;
  const bytes = serializedActionBytes(action);
  const refusal = capacityRefusal(state, action, bytes);
  if (refusal !== undefined) return queueFullOutcome(action, refusal);
  const slots = inner ?? new Map<string, PendingAction>();
  if (inner === undefined) state.pending.set(action.sessionId, slots);
  const timer = state.setTimer(
    () => {
      onTimeout(state, action, options?.onExpire);
    },
    actionTimeoutMs(state, action),
  );
  slots.set(action.actionId, {
    action,
    timer,
    runtimeOwned: options?.runtimeOwned === true,
    bytes,
  });
  if (options?.runtimeOwned === true) state.runtimeOwnedActions.add(action);
  emit(state, { type: "action", action: emitAction });
  return {
    kind: "queued",
    result: {
      schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
      actionId: action.actionId,
      sessionId: action.sessionId,
      ...resultRootAttribution(action),
      status: "queued",
    },
  };
}

function queueRejection(
  action: EditorAgentAction,
  inner: ReadonlyMap<string, PendingAction> | undefined,
): EditorAgentQueueOutcome | undefined {
  if (inner?.get(action.actionId) !== undefined)
    return {
      kind: "rejected",
      result: lifecycleFailure(
        action,
        "DUPLICATE_ACTION",
        "An action with this id is already in flight for this session.",
      ),
    };
  if (isMutatingEditorAgentAction(action.type) && hasPendingMutation(inner))
    return {
      kind: "rejected",
      result: lifecycleFailure(
        action,
        "MUTATION_IN_FLIGHT",
        "A mutating editor action is already awaiting a terminal result.",
      ),
    };
  return undefined;
}

// Slot bytes are summed from the live entries instead of kept in a counter, so a release path
// (take, timeout, runtime cancellation, reset) can never leave the accounting behind.
function sessionQueuedBytes(state: RegistryState, sessionId: string): number {
  let total = 0;
  for (const entry of state.pending.get(sessionId)?.values() ?? []) total += entry.bytes;
  return total;
}

function processQueuedBytes(state: RegistryState): number {
  let total = 0;
  for (const sessionId of state.pending.keys()) total += sessionQueuedBytes(state, sessionId);
  return total;
}

function queuedBytesFor(state: RegistryState, sessionId: string | undefined): number {
  return sessionId === undefined ? processQueuedBytes(state) : sessionQueuedBytes(state, sessionId);
}

function serializedActionBytes(action: EditorAgentAction): number {
  return Buffer.byteLength(JSON.stringify(action), "utf8");
}

function refusalFacts(
  state: RegistryState,
  action: EditorAgentAction,
  actionBytes: number,
  reason: EditorAgentQueueRefusalReason,
): EditorAgentQueueRefusal {
  return {
    reason,
    actionBytes,
    sessionQueuedCount: state.pending.get(action.sessionId)?.size ?? 0,
    sessionQueuedBytes: sessionQueuedBytes(state, action.sessionId),
    processQueuedBytes: processQueuedBytes(state),
  };
}

function capacityRefusal(
  state: RegistryState,
  action: EditorAgentAction,
  actionBytes: number,
): EditorAgentQueueRefusal | undefined {
  const facts = (reason: EditorAgentQueueRefusalReason): EditorAgentQueueRefusal =>
    refusalFacts(state, action, actionBytes, reason);
  if ((state.pending.get(action.sessionId)?.size ?? 0) >= state.maxQueuedPerSession) {
    return facts("queue-count");
  }
  if (sessionQueuedBytes(state, action.sessionId) + actionBytes > state.maxQueuedBytesPerSession) {
    return facts("session-bytes");
  }
  if (processQueuedBytes(state) + actionBytes > state.maxQueuedBytesTotal) {
    return facts("process-bytes");
  }
  return undefined;
}

const QUEUE_FULL_MESSAGES: Readonly<Record<EditorAgentQueueRefusalReason, string>> = {
  "queue-count":
    "The editor action queue for this session is full; retry once an action completes.",
  "session-bytes":
    "The editor action queue for this session holds too many bytes; retry once an action completes.",
  "process-bytes":
    "The editor action queues hold too many bytes across sessions; retry once an action completes.",
};

function queueFullOutcome(
  action: EditorAgentAction,
  queueRefusal: EditorAgentQueueRefusal,
): EditorAgentQueueOutcome {
  return {
    kind: "rejected",
    result: lifecycleFailure(action, "QUEUE_FULL", QUEUE_FULL_MESSAGES[queueRefusal.reason]),
    queueRefusal,
  };
}

function reportResultImpl(state: RegistryState, result: EditorAgentActionResult): void {
  emit(state, { type: "result", result });
}

function digestMatches(stored: string | undefined, candidate: string): boolean {
  if (
    stored === undefined ||
    !/^[a-f0-9]{64}$/u.test(stored) ||
    !/^[a-f0-9]{64}$/u.test(candidate)
  ) {
    return false;
  }
  return timingSafeEqual(Buffer.from(stored, "hex"), Buffer.from(candidate, "hex"));
}

function hasValidBridgeLeaseImpl(
  state: RegistryState,
  sessionId: string,
  capabilityDigest: string,
): boolean {
  return (
    !state.bufferSessions.has(sessionId) &&
    (state.bridges.get(sessionId)?.size ?? 0) > 0 &&
    digestMatches(state.capabilityDigests.get(sessionId), capabilityDigest)
  );
}

function registerSnapshotImpl(
  state: RegistryState,
  snapshot: EditorAgentSessionSnapshot,
  capabilityDigest: string | undefined,
): boolean {
  if (
    state.sessions.has(snapshot.sessionId) ||
    (capabilityDigest !== undefined && !/^[a-f0-9]{64}$/u.test(capabilityDigest))
  ) {
    return false;
  }
  state.sessions.set(snapshot.sessionId, snapshot);
  // Internal read-only consumers may seed snapshots without a bridge capability. Such sessions
  // cannot refresh, establish a valid decision lease, or claim pending actions.
  if (capabilityDigest !== undefined) {
    state.capabilityDigests.set(snapshot.sessionId, capabilityDigest);
  }
  if (state.sessions.size > state.maxSessions) {
    evictOldestIdleSession(state, snapshot.sessionId);
  }
  emit(state, { type: "session", snapshot });
  return true;
}

function refreshSnapshotImpl(
  state: RegistryState,
  snapshot: EditorAgentSessionSnapshot,
  capabilityDigest: string,
): boolean {
  if (state.bufferSessions.has(snapshot.sessionId)) return false;
  if (!digestMatches(state.capabilityDigests.get(snapshot.sessionId), capabilityDigest))
    return false;
  state.sessions.set(snapshot.sessionId, snapshot);
  emit(state, { type: "session", snapshot });
  return true;
}

function rotateSnapshotCapabilityImpl(
  state: RegistryState,
  snapshot: EditorAgentSessionSnapshot,
  capabilityDigest: string,
): boolean {
  if (state.bufferSessions.has(snapshot.sessionId)) return false;
  if (!state.sessions.has(snapshot.sessionId)) return false;
  if (!/^[a-f0-9]{64}$/u.test(capabilityDigest)) return false;
  if ((state.bridges.get(snapshot.sessionId)?.size ?? 0) > 0) return false;
  if ((state.pending.get(snapshot.sessionId)?.size ?? 0) > 0) return false;
  state.sessions.set(snapshot.sessionId, snapshot);
  state.capabilityDigests.set(snapshot.sessionId, capabilityDigest);
  emit(state, { type: "session", snapshot });
  return true;
}

// Bound the snapshot registry: when over the cap, evict the oldest session that is neither bridged nor
// has in-flight actions (so active work is never disrupted), preferring the just-registered session
// last. If every other session is busy the registry is left slightly over the soft cap.
function sessionMustBeRetained(state: RegistryState, sessionId: string): boolean {
  return (
    (state.bridges.get(sessionId)?.size ?? 0) > 0 ||
    (state.pending.get(sessionId)?.size ?? 0) > 0 ||
    (state.sessions.get(sessionId)?.dirtyFiles.length ?? 0) > 0
  );
}

function evictOldestIdleSession(state: RegistryState, keepSessionId: string): void {
  for (const sessionId of state.sessions.keys()) {
    if (sessionId === keepSessionId || sessionMustBeRetained(state, sessionId)) continue;
    state.bufferSessions.delete(sessionId);
    state.sessions.delete(sessionId);
    state.capabilityDigests.delete(sessionId);
    return;
  }
}

function registerBufferSnapshotImpl(
  state: RegistryState,
  snapshot: EditorAgentSessionSnapshot,
  capabilityDigest: string,
): boolean {
  if (!isEditorBufferSafetySnapshot(snapshot) || state.sessions.has(snapshot.sessionId))
    return false;
  if (!/^[a-f0-9]{64}$/u.test(capabilityDigest)) return false;
  if (state.sessions.size >= state.maxSessions) evictOldestIdleSession(state, snapshot.sessionId);
  if (state.sessions.size >= state.maxSessions) return false;
  state.sessions.set(snapshot.sessionId, snapshot);
  state.capabilityDigests.set(snapshot.sessionId, capabilityDigest);
  state.bufferSessions.add(snapshot.sessionId);
  return true;
}

function refreshBufferSnapshotImpl(
  state: RegistryState,
  snapshot: EditorAgentSessionSnapshot,
  capabilityDigest: string,
): boolean {
  if (!isEditorBufferSafetySnapshot(snapshot) || !state.bufferSessions.has(snapshot.sessionId))
    return false;
  if (!digestMatches(state.capabilityDigests.get(snapshot.sessionId), capabilityDigest))
    return false;
  const current = state.sessions.get(snapshot.sessionId);
  if (current?.workspaceRoot !== snapshot.workspaceRoot || current.windowId !== snapshot.windowId)
    return false;
  if (!isMonotonicBufferSnapshot(current, snapshot)) return false;
  state.sessions.set(snapshot.sessionId, snapshot);
  return true;
}

function isMonotonicBufferSnapshot(
  current: EditorAgentSessionSnapshot,
  snapshot: EditorAgentSessionSnapshot,
): boolean {
  if (snapshot.updatedAt > current.updatedAt) return true;
  return snapshot.updatedAt === current.updatedAt && isDeepStrictEqual(current, snapshot);
}

function releaseBufferSnapshotImpl(
  state: RegistryState,
  sessionId: string,
  capabilityDigest: string,
): boolean {
  if (!state.bufferSessions.has(sessionId)) return false;
  if (!digestMatches(state.capabilityDigests.get(sessionId), capabilityDigest)) return false;
  if (state.sessions.get(sessionId)?.dirtyFiles.length !== 0) return false;
  state.sessions.delete(sessionId);
  state.capabilityDigests.delete(sessionId);
  state.bufferSessions.delete(sessionId);
  return true;
}

function selectActionSnapshot(
  state: RegistryState,
  sessionId: string | undefined,
): EditorAgentSessionSnapshot | undefined {
  const selected =
    sessionId === undefined
      ? [...state.sessions.values()].find(
          (snapshot) => !state.bufferSessions.has(snapshot.sessionId),
        )
      : state.sessions.get(sessionId);
  return selected === undefined || state.bufferSessions.has(selected.sessionId)
    ? undefined
    : selected;
}

function resetImpl(state: RegistryState): void {
  for (const inner of state.pending.values()) {
    for (const entry of inner.values()) state.clearTimer(entry.timer);
  }
  state.sessions.clear();
  state.capabilityDigests.clear();
  state.bufferSessions.clear();
  state.bridges.clear();
  state.observers.clear();
  state.pending.clear();
  state.runtimeOwnedActions = new WeakSet<EditorAgentAction>();
  state.eventSeq = 0;
}

function createRegistryState(options: EditorAgentRegistryOptions): RegistryState {
  return {
    sessions: new Map(),
    capabilityDigests: new Map(),
    bufferSessions: new Set(),
    bridges: new Map(),
    observers: new Set(),
    pending: new Map(),
    runtimeOwnedActions: new WeakSet<EditorAgentAction>(),
    actionTimeoutMs: options.actionTimeoutMs ?? EDITOR_AGENT_ACTION_TIMEOUT_MS,
    reviewTimeoutMs: options.reviewTimeoutMs ?? EDITOR_AGENT_REVIEW_TIMEOUT_MS,
    maxQueuedPerSession: options.maxQueuedPerSession ?? EDITOR_AGENT_MAX_QUEUED_PER_SESSION,
    maxQueuedBytesPerSession:
      options.maxQueuedBytesPerSession ?? EDITOR_AGENT_MAX_QUEUED_BYTES_PER_SESSION,
    maxQueuedBytesTotal: options.maxQueuedBytesTotal ?? EDITOR_AGENT_MAX_QUEUED_BYTES_TOTAL,
    maxSessions: options.maxSessions ?? EDITOR_AGENT_MAX_SESSIONS,
    setTimer: options.setTimer ?? defaultSetTimer,
    clearTimer: options.clearTimer ?? defaultClearTimer,
    eventSeq: 0,
  };
}

export function createEditorAgentRegistry(
  options: EditorAgentRegistryOptions = {},
): EditorAgentRegistry {
  const state = createRegistryState(options);
  return {
    registerBufferSnapshot: (snapshot, digest): boolean =>
      registerBufferSnapshotImpl(state, snapshot, digest),
    refreshBufferSnapshot: (snapshot, digest): boolean =>
      refreshBufferSnapshotImpl(state, snapshot, digest),
    releaseBufferSnapshot: (sessionId, digest): boolean =>
      releaseBufferSnapshotImpl(state, sessionId, digest),
    registerSnapshot: (snapshot, capabilityDigest): boolean =>
      registerSnapshotImpl(state, snapshot, capabilityDigest),
    refreshSnapshot: (snapshot, capabilityDigest): boolean =>
      refreshSnapshotImpl(state, snapshot, capabilityDigest),
    rotateSnapshotCapability: (snapshot, capabilityDigest): boolean =>
      rotateSnapshotCapabilityImpl(state, snapshot, capabilityDigest),
    listSessions: (): readonly EditorAgentSessionSnapshot[] => [...state.sessions.values()],
    snapshotFor: (sessionId): EditorAgentSessionSnapshot | undefined =>
      selectActionSnapshot(state, sessionId),
    bufferSnapshotFor: (sessionId): EditorAgentSessionSnapshot | undefined =>
      state.bufferSessions.has(sessionId) ? state.sessions.get(sessionId) : undefined,
    selectSnapshot: (sessionId): EditorAgentSessionSnapshot | undefined =>
      selectActionSnapshot(state, sessionId),
    hasLiveBridge: (sessionId): boolean => (state.bridges.get(sessionId)?.size ?? 0) > 0,
    liveBridgeCount: (sessionId): number => state.bridges.get(sessionId)?.size ?? 0,
    matchesBridgeDecisionCapabilityDigest: (sessionId, capabilityDigest): boolean =>
      !state.bufferSessions.has(sessionId) &&
      digestMatches(state.capabilityDigests.get(sessionId), capabilityDigest),
    hasValidBridgeLease: (sessionId, capabilityDigest): boolean =>
      hasValidBridgeLeaseImpl(state, sessionId, capabilityDigest),
    connect: (sessionId, send): (() => void) => connectImpl(state, sessionId, send),
    connectAuthenticated: (sessionId, capabilityDigest, send): (() => void) | undefined =>
      connectAuthenticatedImpl(state, sessionId, capabilityDigest, send),
    queueAction: (action, emitAction, options): EditorAgentQueueOutcome =>
      queueActionImpl(state, action, emitAction, options),
    takePendingAction: (sessionId, actionId, capabilityDigest): EditorAgentAction | undefined =>
      takePendingActionImpl(state, sessionId, actionId, capabilityDigest),
    cancelPendingByAuthorityRun: cancelPendingByAuthorityRunImpl.bind(undefined, state),
    isRuntimeOwnedAction: (action): boolean => state.runtimeOwnedActions.has(action),
    reportResult: (result): void => {
      reportResultImpl(state, result);
    },
    pendingCount: (sessionId): number => state.pending.get(sessionId)?.size ?? 0,
    queuedBytes: (sessionId): number => queuedBytesFor(state, sessionId),
    reset: (): void => {
      resetImpl(state);
    },
  };
}

// Process-wide singleton used by the BFF routes. Unit tests construct isolated instances with injected
// timers; the route integration/security tests share this singleton and reset it between cases.
export const editorAgentRegistry: EditorAgentRegistry = createEditorAgentRegistry();
