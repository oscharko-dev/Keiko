// Issue #1395, ADR-0062 — bounded, content-free audit ledger for agent editor actions.
//
// A per-session, append-only, FIFO-evicted in-memory ledger surfaces "recent agent editor actions"
// to the BFF read route and the UI. It is intentionally ephemeral (not persisted to disk): the issue
// excludes long-term telemetry collection. The record shape is content-free by construction (the
// contract builder is handed only enums, counts, identifiers, and a workspace-relative path) and is
// run through the keiko-security redactor (defense in depth) before it is stored or served, so raw
// source text and secrets cannot reach the ledger.

import type {
  EditorAgentActionAuditRecord,
  EditorAgentActionPolicyDecision,
  EditorAgentActionStatus,
  EditorAgentActionType,
  EditorAgentConflictCode,
  EditorAgentFailureCode,
  EditorAgentRootAttribution,
  EditorAgentSessionSnapshot,
} from "@oscharko-dev/keiko-contracts";
import {
  buildEditorAgentActionAuditRecord,
  isMutatingEditorAgentAction,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent-governance";
import { deepRedactStrings, redact } from "@oscharko-dev/keiko-security";

// Bounded like the route-edge idempotency map: a long-lived server cannot grow this without limit.
const MAX_RECORDS_PER_SESSION = 100;
const MAX_SESSIONS = 256;

export interface EditorAgentAuditInput {
  readonly occurredAt: number;
  readonly sessionId: string;
  readonly actionId: string;
  readonly actionType: EditorAgentActionType;
  readonly rootAttribution?: EditorAgentRootAttribution | undefined;
  readonly decision: EditorAgentActionPolicyDecision;
  readonly outcome: EditorAgentActionStatus;
  readonly conflictCode?: EditorAgentConflictCode | undefined;
  readonly failureCode?: EditorAgentFailureCode | undefined;
  readonly targetPath?: string | null | undefined;
  readonly targetBasename?: string | undefined;
  readonly targetPathHash?: string | undefined;
  readonly editCount?: number | undefined;
  readonly patchByteLength?: number | undefined;
}

// Issue #2624 — the ONE projection from server-held session state to a record's root attribution,
// owned by the module that defines the record's input shape. Every agent route that writes to this
// ledger calls it, because attribution must answer "which root did the SERVER authorize", never
// "which root did the caller name": a caller supplies `rootBinding` as an assertion to be checked,
// so filing its own denial against it would let the denied party choose the attribution. A session
// with no authorized root therefore contributes no attribution rather than borrowing the caller's.
export function editorAgentAuditRootAttribution(snapshot: EditorAgentSessionSnapshot | undefined): {
  readonly rootAttribution?: EditorAgentRootAttribution | undefined;
} {
  const binding = snapshot?.rootBinding;
  return binding === undefined
    ? {}
    : {
        rootAttribution: {
          rootRef: binding.rootRef,
          rootIdentityDigest: binding.rootIdentityDigest,
        },
      };
}

interface AuditLedgerState {
  readonly bySession: Map<string, EditorAgentActionAuditRecord[]>;
  seq: number;
}

const state: AuditLedgerState = { bySession: new Map(), seq: 0 };

// Defense in depth: re-redact every string leaf of the already-content-free record so a secret-shaped
// substring that slipped into a workspace-relative path or summary is scrubbed before storage.
function redactRecord(record: EditorAgentActionAuditRecord): EditorAgentActionAuditRecord {
  return deepRedactStrings(record, redact, {
    keepFixedValues: true,
  }) as EditorAgentActionAuditRecord;
}

function appendRecord(sessionId: string, record: EditorAgentActionAuditRecord): void {
  const existing = state.bySession.get(sessionId) ?? [];
  const next = [...existing, record];
  if (next.length > MAX_RECORDS_PER_SESSION) {
    next.splice(0, next.length - MAX_RECORDS_PER_SESSION);
  }
  state.bySession.set(sessionId, next);
  while (state.bySession.size > MAX_SESSIONS) {
    const oldest = state.bySession.keys().next().value;
    if (oldest === undefined) break;
    state.bySession.delete(oldest);
  }
}

// Record one content-free audit entry for an agent editor action. Best-effort and throw-free: a
// ledger failure must never break the action path. AC1: every mutating action is audited. A denied
// action is audited even if it is not mutating, so a blocked attempt stays visible. Agent-triggered
// EXECUTION actions (Issue #2214: a governed verification run) are audited when admitted too — they are
// non-mutating but governance-relevant (they consume the sandboxed execution boundary and the
// Authority Envelope budget). Allowed navigation/layout actions remain unrecorded — the ledger is for
// governance-relevant activity. Returns the stored (redacted) record, or null when not audited/failed.
export function recordEditorAgentActionAudit(
  input: EditorAgentAuditInput,
): EditorAgentActionAuditRecord | null {
  const serverResolved =
    input.actionType === "navigateSymbol" ||
    input.actionType === "searchWorkspace" ||
    input.actionType === "queryGit";
  if (
    !isMutatingEditorAgentAction(input.actionType) &&
    input.decision.effectClass !== "execution" &&
    input.decision.disposition !== "denied" &&
    !serverResolved
  ) {
    return null;
  }
  try {
    state.seq += 1;
    const record = buildEditorAgentActionAuditRecord({
      auditId: `editor-agent-audit-${String(state.seq)}`,
      occurredAt: input.occurredAt,
      sessionId: input.sessionId,
      actionId: input.actionId,
      actionType: input.actionType,
      rootAttribution: input.rootAttribution,
      decision: input.decision,
      outcome: input.outcome,
      conflictCode: input.conflictCode,
      failureCode: input.failureCode,
      targetPath: input.targetPath,
      targetBasename: input.targetBasename,
      targetPathHash: input.targetPathHash,
      editCount: input.editCount,
      patchByteLength: input.patchByteLength,
    });
    const redacted = redactRecord(record);
    appendRecord(input.sessionId, redacted);
    return redacted;
  } catch {
    return null;
  }
}

// Recent records, newest last. With a sessionId, returns that session's bounded list; without one,
// returns a bounded flattened view across sessions (the global observer's recent-activity feed).
export function listEditorAgentActionAudit(
  sessionId?: string,
): readonly EditorAgentActionAuditRecord[] {
  if (sessionId !== undefined) return state.bySession.get(sessionId) ?? [];
  const all: EditorAgentActionAuditRecord[] = [];
  for (const records of state.bySession.values()) all.push(...records);
  return all.slice(-MAX_RECORDS_PER_SESSION);
}

export function _resetEditorAgentAuditForTests(): void {
  state.bySession.clear();
  state.seq = 0;
}
