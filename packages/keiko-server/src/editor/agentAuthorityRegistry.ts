import {
  isProjectedWorkspaceId,
  type ProjectedWorkspaceId,
  type WorkspaceRootPath,
  type WorkspaceRootDigest,
} from "../coding-runtime/runtimeIdentifiers.js";
import { CodingRunActiveClock } from "../coding-runtime/codingRunActiveClock.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { workbenchEditSessionId } from "@oscharko-dev/keiko-contracts/editor-agent";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type {
  ChatToolAuthorityEnvelope,
  ChatToolAuthoritySubject,
  CodingWorkbenchAuthorityEnvelope,
  CodingWorkbenchConnectorScope,
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeAuthorityEnvelope,
  CodingWorkbenchRuntimeAuthorityFacts,
  CodingWorkbenchRuntimeDelegationUsage,
  CodingWorkbenchRuntimeFailureCode,
  EditorAgentAction,
  EditorAgentGovernedAuthorityReference,
} from "@oscharko-dev/keiko-contracts";
import {
  validateChatToolAuthorityEnvelope,
  validateChatToolAuthoritySubject,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { codingWorkbenchPolicyEffectFor } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  validateCodingWorkbenchRuntimeAuthorityEnvelope,
  validateCodingWorkbenchRuntimeAuthorityFacts,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { validateCodingWorkbenchAuthorityEnvelope } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-validation";

import { recordChatAuthorityResult } from "./chatAuthorityActivity.js";

/** Live (unrevoked, unexpired) authorities: the bound on turns and runs that can act at once. */
export const EDITOR_AGENT_AUTHORITY_MAX_RECORDS = 64;
/**
 * A settled Chat turn holds no live capacity and is kept until it expires, with its cumulative usage,
 * so a retry of the same accepted message resumes its budget instead of starting a fresh one. This
 * bound only guards memory against a runaway loop: past it the oldest settled turn is forgotten
 * first (#4931). A revoked authority can grant nothing and holds no record at all: only the fact of
 * its revocation is kept, until it expires, so it never takes a place from a new one.
 */
export const EDITOR_AGENT_AUTHORITY_MAX_INACTIVE_RECORDS = 4096;
const REVOCATION_PRUNE_INTERVAL_MS = 60_000;
export type EditorAgentAuthorityFailureReason =
  "invalid" | "expired" | "budget-exceeded" | "revoked";

export type EditorAgentAuthorityRegistration =
  | { readonly ok: true; readonly authorityRef: EditorAgentGovernedAuthorityReference }
  | { readonly ok: false; readonly reason: EditorAgentAuthorityFailureReason };

export type ChatToolAuthorityRegistrations =
  | { readonly ok: true; readonly authorityRefs: readonly EditorAgentGovernedAuthorityReference[] }
  | { readonly ok: false; readonly reason: EditorAgentAuthorityFailureReason };

export type EditorAgentAuthorityResolution =
  | { readonly ok: true; readonly envelope: CodingWorkbenchAuthorityEnvelope }
  | { readonly ok: false; readonly reason: EditorAgentAuthorityFailureReason };

export type ChatToolAuthorityResolution =
  | { readonly ok: true; readonly envelope: ChatToolAuthorityEnvelope }
  | { readonly ok: false; readonly reason: EditorAgentAuthorityFailureReason };

type ChatRecordResolution =
  | { readonly ok: true; readonly record: ChatAuthorityRecord }
  | { readonly ok: false; readonly reason: EditorAgentAuthorityFailureReason };

export interface EditorAgentRuntimeDelegationRequest {
  readonly liveFacts: CodingWorkbenchRuntimeAuthorityFacts;
  readonly delegationId: string;
  readonly idempotencyKey: string;
  readonly usage: CodingWorkbenchRuntimeDelegationUsage;
  readonly workspaceRoot: string;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly nowIso: string;
}

type AuthorityEnvelope = CodingWorkbenchAuthorityEnvelope | ChatToolAuthorityEnvelope;

interface RetainedAuthorityRecord<T extends AuthorityEnvelope = AuthorityEnvelope> {
  readonly envelope: T;
  readonly digest: string;
  readonly registeredAtMs: number;
  readonly usage: AuthorityUsage;
  /** A Chat turn whose serialized operation settled: it holds no live capacity, keeps its usage. */
  settled: boolean;
}

interface ChatAuthorityRecord extends RetainedAuthorityRecord<ChatToolAuthorityEnvelope> {
  readonly kind: "chat";
}

interface AuthorityRecord extends RetainedAuthorityRecord<CodingWorkbenchAuthorityEnvelope> {
  readonly kind: "coding";
  sessionId?: string | undefined;
  sessionReservations?: number;
  snapshotBound?: boolean;
  readonly runtimeEnvelope?: CodingWorkbenchRuntimeAuthorityEnvelope | undefined;
  readonly runtimeDelegations?: Map<string, RuntimeDelegationReservation> | undefined;
  readonly runtimeIdempotencyKeys?: Set<string> | undefined;
  /**
   * The issue-binding fingerprint the run was minted with (epic #3384 correction 8: the execution
   * binding never carries `issueBinding`, so this is the registry's own bookkeeping copy — never
   * projected to the envelope, a snapshot, or evidence — used only to detect a mid-run rebind to a
   * different issue in `runtimeDrift`).
   */
  readonly runtimeIssueBindingDigest?: string | undefined;
}

interface AuthorityUsage {
  toolCalls: number;
  patchBytes: number;
}

interface RuntimeDelegationReservation {
  readonly delegationId: string;
  readonly idempotencyKey: string;
  readonly usage: CodingWorkbenchRuntimeDelegationUsage;
}

type RuntimeRecordResolution =
  | { readonly ok: true; readonly record: AuthorityRecord }
  | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode };

export function editorAgentWorkspaceRootDigest(
  workspaceRoot: WorkspaceRootPath,
): WorkspaceRootDigest {
  return createHash("sha256").update(workspaceRoot, "utf8").digest("hex") as WorkspaceRootDigest;
}

export function editorAgentAuthorityEnvelopeDigest(
  envelope: CodingWorkbenchAuthorityEnvelope,
): string {
  return sha256Hex(canonicalise(envelope));
}

export function editorAgentAuthorizedConnectorScopes(
  envelope: CodingWorkbenchAuthorityEnvelope,
): readonly CodingWorkbenchConnectorScope[] | undefined {
  const actionClasses = new Set(envelope.actionClasses);
  if (
    codingWorkbenchPolicyEffectFor(envelope.effectiveMode, "internet", "low") !== "allowed" ||
    envelope.networkPolicy.mode === "deny-all" ||
    !actionClasses.has("connector-access") ||
    !actionClasses.has("network-egress")
  ) {
    return undefined;
  }
  const networkScopes = new Set(envelope.networkPolicy.connectorScopes);
  const authorized = envelope.connectorScopes.filter((scope) => networkScopes.has(scope));
  return authorized.length === 0 ? undefined : authorized;
}

/**
 * The registry's own refusal at the live bound. Callers still see the closed "invalid"; only the
 * Activity Log tells it apart, as readiness `capacity-reached` (#4931).
 */
const AT_CAPACITY: { readonly ok: false; readonly reason: "invalid" } = Object.freeze({
  ok: false,
  reason: "invalid",
});
const INVALID: { readonly ok: false; readonly reason: "invalid" } = Object.freeze({
  ok: false,
  reason: "invalid",
});

function withoutCapacityMarker<T>(result: T): T | typeof INVALID {
  return result === AT_CAPACITY ? INVALID : result;
}

function capacityEvidence(result: unknown): { readonly readiness?: "capacity-reached" } {
  return result === AT_CAPACITY ? { readiness: "capacity-reached" } : {};
}

function expired(nowIso: string, expiresAt: string): boolean {
  const now = Date.parse(nowIso);
  const expiry = Date.parse(expiresAt);
  return Number.isNaN(now) || Number.isNaN(expiry) || now >= expiry;
}

function safeEqual(left: string, right: string): boolean {
  const leftBytes = Buffer.from(left, "utf8");
  const rightBytes = Buffer.from(right, "utf8");
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes);
}

function runtimeResolutionFailureReason(
  reason: EditorAgentAuthorityFailureReason,
): CodingWorkbenchRuntimeFailureCode {
  if (reason === "expired") return "authority-expired";
  if (reason === "revoked") return "revoked";
  return "authority-resolution-failed";
}

function recordKey(reference: EditorAgentGovernedAuthorityReference): string {
  return `${reference.runId}\u0000${reference.envelopeDigest}`;
}

/**
 * What stays of a revoked authority: which of a run's envelopes, whom a Chat one served (for the
 * line a later revoke still writes) and for how long.
 */
interface Revocation {
  readonly digests: Map<string, ChatToolAuthorityEnvelope["subject"] | undefined>;
  /** The envelopes of this run that a Coding Workbench runtime held. */
  readonly runtimeDigests: Set<string>;
  expiresAt: string;
}

export class EditorAgentAuthorityRegistry {
  /** The one owner of every run's active time; the authority service drives it on pause. */
  public readonly activeClock = new CodingRunActiveClock();

  // A record's expiry, moved by the time its run has been paused.
  private expiryOf(record: RetainedAuthorityRecord, nowIso: string): string {
    const { runId, expiresAt } = record.envelope;
    return this.activeClock.expiresAt(runId, expiresAt, Date.parse(nowIso));
  }

  private runtimeBudgetExceeded(record: RetainedAuthorityRecord, nowIso: string): boolean {
    const nowMs = Date.parse(nowIso);
    if (Number.isNaN(nowMs)) return true;
    const activeMs =
      nowMs - record.registeredAtMs - this.activeClock.pausedMs(record.envelope.runId, nowMs);
    return activeMs > record.envelope.budget.maxRuntimeMs;
  }

  private readonly records = new Map<string, AuthorityRecord | ChatAuthorityRecord>();
  private readonly revocations = new Map<string, Revocation>();
  private revocationsPrunedAtMs = 0;

  private isRevoked({ runId, envelopeDigest }: EditorAgentGovernedAuthorityReference): boolean {
    return this.revocations.get(runId)?.digests.has(envelopeDigest) === true;
  }

  // Irreversible: nothing registers or resolves a reference named here again.
  private retire(key: string, record: AuthorityRecord | ChatAuthorityRecord): void {
    const { runId, expiresAt } = record.envelope;
    const revocation = this.revocations.get(runId) ?? {
      digests: new Map(),
      runtimeDigests: new Set(),
      expiresAt,
    };
    revocation.digests.set(
      record.digest,
      record.kind === "chat" ? record.envelope.subject : undefined,
    );
    if (record.kind !== "chat" && record.runtimeEnvelope !== undefined) {
      revocation.runtimeDigests.add(record.digest);
    }
    if (Date.parse(expiresAt) > Date.parse(revocation.expiresAt)) revocation.expiresAt = expiresAt;
    this.revocations.set(runId, revocation);
    this.records.delete(key);
  }

  public register(
    value: unknown,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ): EditorAgentAuthorityRegistration {
    const parsed = validateCodingWorkbenchAuthorityEnvelope(value);
    if (!parsed.ok || parsed.value.deploymentCeiling !== deploymentCeiling) {
      return { ok: false, reason: "invalid" };
    }
    return withoutCapacityMarker(
      this.retain({ kind: "coding", ...initialRecord(parsed.value, nowIso) }, nowIso),
    );
  }

  private retain(
    record: AuthorityRecord | ChatAuthorityRecord,
    nowIso: string,
  ): EditorAgentAuthorityRegistration {
    if (expired(nowIso, this.expiryOf(record, nowIso))) return { ok: false, reason: "expired" };
    const authorityRef = { runId: record.envelope.runId, envelopeDigest: record.digest };
    const key = recordKey(authorityRef);
    if (this.isRevoked(authorityRef)) return { ok: false, reason: "revoked" };
    const existing = this.records.get(key);
    if (existing !== undefined) {
      // Expired authorities hold no live slot: drop them before the retry counts the live bound.
      this.dropExpired(nowIso);
      return this.reactivate([existing]) ? { ok: true, authorityRef } : AT_CAPACITY;
    }
    this.evictInactive(nowIso);
    if (!this.admits(1)) return AT_CAPACITY;
    this.records.set(key, record);
    return { ok: true, authorityRef };
  }

  private codingRecord(key: string): AuthorityRecord | undefined {
    const record = this.records.get(key);
    return record?.kind === "coding" ? record : undefined;
  }

  public registerChat(
    value: unknown,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
    correlationId?: string,
  ): EditorAgentAuthorityRegistration {
    const parsed = validateChatToolAuthorityEnvelope(value);
    if (!parsed.ok || parsed.value.deploymentCeiling !== deploymentCeiling) {
      return recordChatAuthorityResult(
        "register",
        { ok: false, reason: "invalid" },
        {},
        correlationId,
      );
    }
    const record = { kind: "chat", ...initialRecord(chatSnapshot(parsed.value), nowIso) } as const;
    const retained = this.retainChat(record, nowIso);
    return recordChatAuthorityResult(
      "register",
      withoutCapacityMarker(retained),
      {
        subject: record.envelope.subject,
        authorityDigest: record.digest,
        ...capacityEvidence(retained),
      },
      correlationId,
    );
  }

  /** Admit the entire immutable source set before any source may spend the turn's one budget. */
  public registerChatSources(
    values: readonly unknown[],
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
    correlationId?: string,
  ): ChatToolAuthorityRegistrations {
    const records = chatSourceRecords(values, deploymentCeiling, nowIso);
    const retained =
      records === undefined
        ? ({ ok: false, reason: "invalid" } as const)
        : this.retainChatSources(records, nowIso);
    const result = withoutCapacityMarker(retained);
    for (const record of records ?? [undefined])
      recordChatAuthorityResult(
        "register",
        result,
        {
          ...(record === undefined
            ? {}
            : { subject: record.envelope.subject, authorityDigest: record.digest }),
          affectedCount: result.ok ? (records?.length ?? 0) : 0,
          ...capacityEvidence(retained),
        },
        correlationId,
      );
    return result;
  }

  private retainChatSources(
    records: readonly ChatAuthorityRecord[],
    nowIso: string,
  ): ChatToolAuthorityRegistrations {
    const first = records[0];
    if (first === undefined) return { ok: false, reason: "invalid" };
    if (records.some((record) => expired(nowIso, record.envelope.expiresAt)))
      return { ok: false, reason: "expired" };
    if (this.revocations.has(first.envelope.runId)) return { ok: false, reason: "revoked" };
    const existing = Array.from(this.records.values()).filter(
      (record) => record.envelope.runId === first.envelope.runId,
    );
    if (existing.length > 0) {
      if (
        existing.length !== records.length ||
        existing.some(
          (record) =>
            record.kind !== "chat" ||
            !records.some((candidate) => candidate.digest === record.digest),
        )
      )
        return { ok: false, reason: "invalid" };
      this.dropExpired(nowIso);
      if (!this.reactivate(existing)) return AT_CAPACITY;
    } else {
      this.evictInactive(nowIso);
      if (!this.admits(records.length)) return AT_CAPACITY;
      for (const record of records) {
        const reference = { runId: record.envelope.runId, envelopeDigest: record.digest };
        this.records.set(recordKey(reference), { ...record, usage: first.usage });
      }
    }
    return {
      ok: true,
      authorityRefs: records.map((record) => ({
        runId: record.envelope.runId,
        envelopeDigest: record.digest,
      })),
    };
  }

  private retainChat(
    record: ChatAuthorityRecord,
    nowIso: string,
  ): EditorAgentAuthorityRegistration {
    // A canonical turn cannot acquire a second budget by changing its envelope facts, and a revoked
    // turn takes no other envelope either.
    const revocation = this.revocations.get(record.envelope.runId);
    if (revocation !== undefined)
      return { ok: false, reason: revocation.digests.has(record.digest) ? "revoked" : "invalid" };
    const existing = Array.from(this.records.values()).filter(
      (candidate) => candidate.envelope.runId === record.envelope.runId,
    );
    if (
      existing.length > 1 ||
      existing.some((candidate) => candidate.kind !== "chat" || candidate.digest !== record.digest)
    )
      return { ok: false, reason: "invalid" };
    return this.retain(record, nowIso);
  }

  public resolveChat(
    reference: EditorAgentGovernedAuthorityReference,
    subject: ChatToolAuthoritySubject,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
    correlationId?: string,
  ): ChatToolAuthorityResolution {
    const resolved = this.resolveChatRecord(reference, subject, deploymentCeiling, nowIso);
    const result: ChatToolAuthorityResolution = resolved.ok
      ? { ok: true, envelope: resolved.record.envelope }
      : resolved;
    return recordChatAuthorityResult(
      "resolve",
      result,
      { subject, authorityDigest: reference.envelopeDigest },
      correlationId,
    );
  }

  public reserveForChat(
    reference: EditorAgentGovernedAuthorityReference,
    subject: ChatToolAuthoritySubject,
    deploymentCeiling: CodingWorkbenchMode,
    usage: CodingWorkbenchRuntimeDelegationUsage,
    nowIso: string,
    correlationId?: string,
  ): ChatToolAuthorityResolution {
    const result = this.reserveChatUsage(reference, subject, deploymentCeiling, usage, nowIso);
    return recordChatAuthorityResult(
      "reserve",
      result,
      {
        subject,
        authorityDigest: reference.envelopeDigest,
        toolCalls: usage.toolCalls,
      },
      correlationId,
    );
  }

  private reserveChatUsage(
    reference: EditorAgentGovernedAuthorityReference,
    subject: ChatToolAuthoritySubject,
    deploymentCeiling: CodingWorkbenchMode,
    usage: CodingWorkbenchRuntimeDelegationUsage,
    nowIso: string,
  ): ChatToolAuthorityResolution {
    if (usage.patchBytes !== 0 || !validUsageCount(usage.toolCalls)) {
      return { ok: false, reason: "invalid" };
    }
    const resolved = this.resolveChatRecord(reference, subject, deploymentCeiling, nowIso);
    if (!resolved.ok) return resolved;
    return reserveUsage(resolved.record, usage)
      ? { ok: true, envelope: resolved.record.envelope }
      : { ok: false, reason: "budget-exceeded" };
  }

  public revokeChatAuthorities(chatId: string, correlationId?: string): number {
    let count = 0;
    for (const [key, record] of this.records) {
      if (record.kind !== "chat" || record.envelope.subject.chatId !== chatId) continue;
      this.retire(key, record);
      count++;
    }
    recordChatAuthorityResult(
      "revoke",
      { ok: true },
      { chatId, affectedCount: count },
      correlationId,
    );
    return count;
  }

  /**
   * Releases every Chat authority of a Chat once its serialized turn has settled (success, failure
   * or cancellation): a settled turn can no longer act, so its authority must not hold capacity
   * until it expires (#4931). A later turn of the same message mints afresh against current facts.
   */
  public releaseChatAuthorities(chatId: string, correlationId?: string): number {
    let count = 0;
    for (const record of this.records.values()) {
      if (record.kind !== "chat" || record.envelope.subject.chatId !== chatId) continue;
      if (record.settled) continue;
      record.settled = true;
      count++;
    }
    if (count > 0)
      recordChatAuthorityResult(
        "release",
        { ok: true },
        { chatId, affectedCount: count },
        correlationId,
      );
    return count;
  }

  private resolveChatRecord(
    reference: EditorAgentGovernedAuthorityReference,
    subject: ChatToolAuthoritySubject,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ): ChatRecordResolution {
    const key = recordKey(reference);
    const record = this.records.get(key);
    // One revoked source of a turn ends the whole turn.
    if (this.revocations.has(reference.runId)) return { ok: false, reason: "revoked" };
    if (record?.kind !== "chat" || !validateChatToolAuthoritySubject(subject).ok)
      return { ok: false, reason: "invalid" };
    if (expired(nowIso, this.expiryOf(record, nowIso))) {
      this.records.delete(key);
      return { ok: false, reason: "expired" };
    }
    if (this.runtimeBudgetExceeded(record, nowIso)) return { ok: false, reason: "budget-exceeded" };
    const matches =
      record.envelope.deploymentCeiling === deploymentCeiling &&
      safeEqual(canonicalise(record.envelope.subject), canonicalise(subject)) &&
      safeEqual(record.digest, sha256Hex(canonicalise(record.envelope)));
    return matches ? { ok: true, record } : { ok: false, reason: "invalid" };
  }

  public registerRuntime(
    envelope: CodingWorkbenchRuntimeAuthorityEnvelope,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
    issueBindingDigest?: string,
  ): EditorAgentAuthorityRegistration {
    if (!validateCodingWorkbenchRuntimeAuthorityEnvelope(envelope).ok) {
      return { ok: false, reason: "invalid" };
    }
    const registration = this.register(envelope.authority, deploymentCeiling, nowIso);
    if (!registration.ok) return registration;
    const key = recordKey(registration.authorityRef);
    const record = this.codingRecord(key);
    if (record === undefined) return { ok: false, reason: "invalid" };
    if (record.runtimeEnvelope !== undefined) {
      return canonicalise(record.runtimeEnvelope) === canonicalise(envelope)
        ? registration
        : { ok: false, reason: "invalid" };
    }
    this.records.set(key, {
      ...record,
      runtimeEnvelope: envelope,
      runtimeDelegations: new Map(),
      runtimeIdempotencyKeys: new Set(),
      runtimeIssueBindingDigest: issueBindingDigest,
    });
    return registration;
  }

  private hasRuntimeOrigin(reference: EditorAgentGovernedAuthorityReference): boolean {
    const { runId, envelopeDigest } = reference;
    return (
      this.codingRecord(recordKey(reference))?.runtimeEnvelope !== undefined ||
      this.revocations.get(runId)?.runtimeDigests.has(envelopeDigest) === true
    );
  }

  /** Origin survives loss of a lease and a revocation. Neither a different editor window nor
   * an ordinary authority can turn a Workbench review into a local edit. */
  public requiresMutationLease(
    sessionId: string,
    reference: EditorAgentGovernedAuthorityReference | undefined,
  ): boolean {
    return (
      sessionId.startsWith(workbenchEditSessionId("")) ||
      (reference !== undefined && this.hasRuntimeOrigin(reference))
    );
  }

  /** Only a live runtime registration can identify the owner of a headless review bridge. */
  public resolveReviewOwner(
    sessionId: string,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ):
    | (EditorAgentGovernedAuthorityReference & { readonly workspaceId: ProjectedWorkspaceId })
    | undefined {
    for (const record of this.records.values()) {
      if (record.kind !== "coding" || record.runtimeEnvelope === undefined) continue;
      const { runId } = record.envelope;
      if (workbenchEditSessionId(runId) !== sessionId) continue;
      const reference = { runId, envelopeDigest: record.digest };
      const { workspaceId } = record.runtimeEnvelope.binding;
      if (
        isProjectedWorkspaceId(workspaceId) &&
        this.resolveRuntimeRecord(reference, workspaceRoot, deploymentCeiling, nowIso).ok
      )
        return { ...reference, workspaceId };
    }
    return undefined;
  }

  public resolveRuntime(
    reference: EditorAgentGovernedAuthorityReference,
    request: EditorAgentRuntimeDelegationRequest,
  ):
    | { readonly ok: true; readonly envelope: CodingWorkbenchRuntimeAuthorityEnvelope }
    | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode } {
    if (!validateCodingWorkbenchRuntimeAuthorityFacts(request.liveFacts).ok) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    const resolved = this.resolveRuntimeRecord(
      reference,
      request.workspaceRoot,
      request.deploymentCeiling,
      request.nowIso,
    );
    return resolved.ok
      ? admitRuntimeDelegation(
          resolved.record,
          request.liveFacts,
          request.delegationId,
          request.idempotencyKey,
          request.usage,
        )
      : resolved;
  }

  /** Revalidates live authority without reserving budget or replay identity a second time. */
  public revalidateRuntime(
    reference: EditorAgentGovernedAuthorityReference,
    liveFacts: CodingWorkbenchRuntimeAuthorityFacts,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ):
    | { readonly ok: true; readonly envelope: CodingWorkbenchRuntimeAuthorityEnvelope }
    | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode } {
    if (!validateCodingWorkbenchRuntimeAuthorityFacts(liveFacts).ok) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    const resolved = this.resolveRuntimeRecord(reference, workspaceRoot, deploymentCeiling, nowIso);
    if (!resolved.ok) return resolved;
    const envelope = resolved.record.runtimeEnvelope;
    if (envelope === undefined) return { ok: false, reason: "authority-resolution-failed" };
    const drift = runtimeDrift(
      runtimeFacts(envelope, resolved.record.runtimeIssueBindingDigest),
      liveFacts,
    );
    return drift === undefined ? { ok: true, envelope } : { ok: false, reason: drift };
  }

  /**
   * Whether a runtime delegation of `usage` would still fit the retained budget: the budget answer
   * `resolveRuntime` would give, without reserving budget or replay identity (#3417).
   */
  public runtimeDelegationFits(
    reference: EditorAgentGovernedAuthorityReference,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    usage: CodingWorkbenchRuntimeDelegationUsage,
    nowIso: string,
  ): boolean {
    const resolved = this.resolveRuntimeRecord(reference, workspaceRoot, deploymentCeiling, nowIso);
    return resolved.ok && usageFits(resolved.record, usage);
  }

  /**
   * Admits one model request of a retained runtime: the authority must still be live (not revoked,
   * expired or past its runtime budget). It books nothing — Keiko does not limit tokens (#4346),
   * so there is no cumulative prompt allowance to charge against.
   */
  public admitRuntimeModelCall(
    reference: EditorAgentGovernedAuthorityReference,
    nowIso: string,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode } {
    const resolved = this.resolveRetainedRuntime(reference, nowIso);
    return resolved.ok ? { ok: true } : resolved;
  }

  /** Revalidates retained authority at a pause/resume boundary without consuming budget. */
  public revalidateRetainedRuntime(
    reference: EditorAgentGovernedAuthorityReference,
    nowIso: string,
  ):
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode } {
    const resolved = this.resolveRetainedRuntime(reference, nowIso);
    return resolved.ok ? { ok: true } : resolved;
  }

  private resolveRetainedRuntime(
    reference: EditorAgentGovernedAuthorityReference,
    nowIso: string,
  ): RuntimeRecordResolution {
    if (this.isRevoked(reference)) return { ok: false, reason: "revoked" };
    const record = this.codingRecord(recordKey(reference));
    if (record?.runtimeEnvelope === undefined) {
      return { ok: false, reason: "authority-resolution-failed" };
    }
    if (expired(nowIso, this.expiryOf(record, nowIso))) {
      this.records.delete(recordKey(reference));
      return { ok: false, reason: "authority-expired" };
    }
    if (this.runtimeBudgetExceeded(record, nowIso)) {
      return { ok: false, reason: "authority-budget-exceeded" };
    }
    return { ok: true, record };
  }

  private resolveRuntimeRecord(
    reference: EditorAgentGovernedAuthorityReference,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ): RuntimeRecordResolution {
    const resolved = this.resolve(reference, workspaceRoot, deploymentCeiling, nowIso);
    if (!resolved.ok)
      return {
        ok: false,
        reason: runtimeResolutionFailureReason(resolved.reason),
      };
    const record = this.codingRecord(recordKey(reference));
    return record?.runtimeEnvelope !== undefined &&
      record.runtimeDelegations !== undefined &&
      record.runtimeIdempotencyKeys !== undefined
      ? { ok: true, record }
      : { ok: false, reason: "authority-resolution-failed" };
  }

  public resolve(
    reference: EditorAgentGovernedAuthorityReference,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ): EditorAgentAuthorityResolution {
    const key = recordKey(reference);
    if (this.isRevoked(reference)) return { ok: false, reason: "revoked" };
    const record = this.codingRecord(key);
    if (record === undefined) return { ok: false, reason: "invalid" };
    if (expired(nowIso, this.expiryOf(record, nowIso))) {
      this.records.delete(key);
      return { ok: false, reason: "expired" };
    }
    if (this.runtimeBudgetExceeded(record, nowIso)) {
      return { ok: false, reason: "budget-exceeded" };
    }
    return this.recordMatches(record, reference, workspaceRoot, deploymentCeiling)
      ? { ok: true, envelope: record.envelope }
      : { ok: false, reason: "invalid" };
  }

  public resolveForAction(
    reference: EditorAgentGovernedAuthorityReference,
    action: EditorAgentAction,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ): EditorAgentAuthorityResolution {
    const resolved = this.resolve(reference, workspaceRoot, deploymentCeiling, nowIso);
    if (!resolved.ok) return resolved;
    const record = this.codingRecord(recordKey(reference));
    if (record === undefined) return { ok: false, reason: "invalid" };
    // Policy inspection must never claim a session on behalf of a refused request.
    return record.sessionId === undefined || safeEqual(record.sessionId, action.sessionId)
      ? resolved
      : { ok: false, reason: "invalid" };
  }

  /** Atomically charges one agent-run effect after revalidating its retained authority. */
  public reserveForAgentRun(
    reference: EditorAgentGovernedAuthorityReference,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    usage: CodingWorkbenchRuntimeDelegationUsage,
    nowIso: string,
  ): EditorAgentAuthorityResolution {
    if (![usage.toolCalls, usage.patchBytes].every(validUsageCount)) {
      return { ok: false, reason: "invalid" };
    }
    const resolved = this.resolve(reference, workspaceRoot, deploymentCeiling, nowIso);
    if (!resolved.ok) return resolved;
    const record = this.codingRecord(recordKey(reference));
    if (record === undefined) {
      return { ok: false, reason: "invalid" };
    }
    return reserveUsage(record, usage) ? resolved : { ok: false, reason: "budget-exceeded" };
  }

  public reserveForAction(
    reference: EditorAgentGovernedAuthorityReference,
    action: EditorAgentAction,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    patchBytes: number,
    nowIso: string,
    purpose: "action" | "snapshot" = "action",
  ): EditorAgentAuthorityResolution {
    if (!validUsageCount(patchBytes)) {
      return { ok: false, reason: "invalid" };
    }
    const resolved = this.resolveForAction(
      reference,
      action,
      workspaceRoot,
      deploymentCeiling,
      nowIso,
    );
    if (!resolved.ok) return resolved;
    const record = this.codingRecord(recordKey(reference));
    if (record === undefined) return { ok: false, reason: "invalid" };
    if (purpose === "snapshot") {
      record.sessionId ??= action.sessionId;
      record.snapshotBound = true;
      return resolved;
    }
    if (!reserveUsage(record, { toolCalls: 1, patchBytes })) {
      return { ok: false, reason: "budget-exceeded" };
    }
    record.sessionId ??= action.sessionId;
    record.sessionReservations = (record.sessionReservations ?? 0) + 1;
    return resolved;
  }

  // Roll back the synchronous pre-dispatch reservation when a mandatory admission side effect
  // (currently the append-only audit write) fails. This is deliberately narrower than `revoke`:
  // the envelope and its prior usage remain valid, and underflow fails closed. Callers must invoke
  // this before yielding control so one failed admission cannot release another request's budget.
  public rollbackActionReservation(
    reference: EditorAgentGovernedAuthorityReference,
    patchBytes: number,
  ): boolean {
    if (!Number.isSafeInteger(patchBytes) || patchBytes < 0) return false;
    const record = this.codingRecord(recordKey(reference));
    if (
      !record?.sessionReservations ||
      record.usage.toolCalls < 1 ||
      record.usage.patchBytes < patchBytes
    ) {
      return false;
    }
    record.sessionReservations -= 1;
    if (record.sessionReservations === 0 && !record.snapshotBound) record.sessionId = undefined;
    record.usage.toolCalls -= 1;
    record.usage.patchBytes -= patchBytes;
    return true;
  }

  // Issue #2244 (ADR-0128 D4): budget reservation for one governed CONNECTOR action. Charges
  // exactly one toolCall (connector actions carry no patch) against the same envelope budget the
  // editor lane charges, after the same resolve-time revalidation. An envelope bound to a
  // Existing authority is revalidated and charged before a connector call.
  public reserveForConnector(
    reference: EditorAgentGovernedAuthorityReference,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
    nowIso: string,
  ): EditorAgentAuthorityResolution {
    const resolved = this.resolve(reference, workspaceRoot, deploymentCeiling, nowIso);
    if (!resolved.ok) return resolved;
    const record = this.codingRecord(recordKey(reference));
    if (record === undefined) {
      return { ok: false, reason: "invalid" };
    }
    const nextToolCalls = record.usage.toolCalls + 1;
    if (nextToolCalls > record.envelope.budget.maxToolCalls) {
      return { ok: false, reason: "budget-exceeded" };
    }
    record.usage.toolCalls = nextToolCalls;
    return resolved;
  }

  public revoke(reference: EditorAgentGovernedAuthorityReference, correlationId?: string): void {
    const key = recordKey(reference);
    const record = this.records.get(key);
    if (record !== undefined) this.retire(key, record);
    const subject = this.revocations.get(reference.runId)?.digests.get(reference.envelopeDigest);
    if (subject !== undefined)
      recordChatAuthorityResult(
        "revoke",
        { ok: true },
        {
          subject,
          authorityDigest: reference.envelopeDigest,
          affectedCount: record === undefined ? 0 : 1,
        },
        correlationId,
      );
  }

  public reset(correlationId?: string): void {
    const chatIds = new Set<string>();
    for (const record of this.records.values()) {
      if (record.kind === "chat") chatIds.add(record.envelope.subject.chatId);
    }
    for (const chatId of chatIds) this.revokeChatAuthorities(chatId, correlationId);
    this.records.clear();
    this.revocations.clear();
  }

  private recordMatches(
    record: AuthorityRecord,
    reference: EditorAgentGovernedAuthorityReference,
    workspaceRoot: string,
    deploymentCeiling: CodingWorkbenchMode,
  ): boolean {
    const parsed = validateCodingWorkbenchAuthorityEnvelope(record.envelope);
    return (
      parsed.ok &&
      record.envelope.deploymentCeiling === deploymentCeiling &&
      safeEqual(record.envelope.runId, reference.runId) &&
      safeEqual(record.digest, reference.envelopeDigest) &&
      safeEqual(record.digest, editorAgentAuthorityEnvelopeDigest(record.envelope)) &&
      safeEqual(record.envelope.workspace.rootDigest, editorAgentWorkspaceRootDigest(workspaceRoot))
    );
  }

  private liveCount(): number {
    let live = 0;
    for (const record of this.records.values()) if (!record.settled) live++;
    return live;
  }

  private evictInactive(nowIso: string): void {
    this.dropExpired(nowIso);
    let inactive = this.records.size - this.liveCount();
    // Map order is registration order: the oldest settled turn is forgotten first.
    // A turn's source set is forgotten whole, so its retry never meets a partial set.
    for (const record of this.records.values()) {
      if (inactive < EDITOR_AGENT_AUTHORITY_MAX_INACTIVE_RECORDS) break;
      if (!record.settled) continue;
      inactive -= this.forgetSettledRun(record.envelope.runId);
    }
  }

  private dropExpired(nowIso: string): void {
    for (const [key, record] of this.records) {
      if (expired(nowIso, this.expiryOf(record, nowIso))) this.records.delete(key);
    }
    this.pruneRevocations(nowIso);
  }

  // An expired authority is refused as expired wherever it is named again. Once a minute is enough:
  // no registration has to walk every revocation of the last hours.
  private pruneRevocations(nowIso: string): void {
    const nowMs = Date.parse(nowIso);
    const elapsedMs = nowMs - this.revocationsPrunedAtMs;
    // A clock set back prunes at once instead of waiting until it has caught up.
    if (elapsedMs >= 0 && elapsedMs < REVOCATION_PRUNE_INTERVAL_MS) return;
    this.revocationsPrunedAtMs = nowMs;
    for (const [runId, revocation] of this.revocations) {
      if (expired(nowIso, revocation.expiresAt)) this.revocations.delete(runId);
    }
  }

  private forgetSettledRun(runId: string): number {
    const run = Array.from(this.records).filter(([, record]) => record.envelope.runId === runId);
    if (run.some(([, record]) => !record.settled)) return 0;
    for (const [key] of run) this.records.delete(key);
    this.activeClock.forget(runId);
    return run.length;
  }

  /** A retry of a settled turn takes its live slot again, with the usage it already spent. */
  private reactivate(records: readonly RetainedAuthorityRecord[]): boolean {
    const settled = records.filter((record) => record.settled);
    if (settled.length === 0) return true;
    if (this.liveCount() + settled.length > EDITOR_AGENT_AUTHORITY_MAX_RECORDS) return false;
    for (const record of settled) record.settled = false;
    return true;
  }

  /** Whether `additional` new authorities fit the live bound. */
  private admits(additional: number): boolean {
    return this.liveCount() + additional <= EDITOR_AGENT_AUTHORITY_MAX_RECORDS;
  }
}

function initialRecord<T extends AuthorityEnvelope>(
  envelope: T,
  nowIso: string,
): RetainedAuthorityRecord<T> {
  return {
    envelope,
    digest: sha256Hex(canonicalise(envelope)),
    registeredAtMs: Date.parse(nowIso),
    usage: { toolCalls: 0, patchBytes: 0 },
    settled: false,
  };
}

function chatSnapshot(value: ChatToolAuthorityEnvelope): ChatToolAuthorityEnvelope {
  const snapshot = structuredClone(value);
  Object.freeze(snapshot.subject);
  Object.freeze(snapshot.budget);
  Object.freeze(snapshot.actionClasses);
  Object.freeze(snapshot.connectorScopes);
  return Object.freeze(snapshot);
}

function sharedChatFacts(envelope: ChatToolAuthorityEnvelope): string {
  return canonicalise({
    runId: envelope.runId,
    actorDigest: envelope.subject.actorDigest,
    chatId: envelope.subject.chatId,
    requestedMode: envelope.requestedMode,
    effectiveMode: envelope.effectiveMode,
    deploymentCeiling: envelope.deploymentCeiling,
    // Each validated subject owns its action classes: local Knowledge has no network egress.
    // Only task ownership, mode, lifetime and the shared budget must be identical across sources.
    expiresAt: envelope.expiresAt,
    budget: envelope.budget,
  });
}

function validChatSourceCombination(kinds: ReadonlySet<string>): boolean {
  return kinds.size < 3 || kinds.has("github-pod");
}

function chatSourceRecords(
  values: readonly unknown[],
  deploymentCeiling: CodingWorkbenchMode,
  nowIso: string,
): readonly ChatAuthorityRecord[] | undefined {
  if (values.length < 1 || values.length > 3) return undefined;
  const records: ChatAuthorityRecord[] = [];
  const kinds = new Set<string>();
  const facts = new Set<string>();
  for (const value of values) {
    const parsed = validateChatToolAuthorityEnvelope(value);
    if (!parsed.ok || parsed.value.deploymentCeiling !== deploymentCeiling) return undefined;
    const kind = parsed.value.subject.kind ?? "jira";
    facts.add(sharedChatFacts(parsed.value));
    if (kinds.has(kind) || facts.size > 1) return undefined;
    kinds.add(kind);
    records.push({ kind: "chat", ...initialRecord(chatSnapshot(parsed.value), nowIso) });
  }
  return validChatSourceCombination(kinds) ? records : undefined;
}

function nonEmptyIdentity(value: string): boolean {
  return value.length > 0 && value.length <= 256;
}

function admitRuntimeDelegation(
  record: AuthorityRecord,
  liveFacts: CodingWorkbenchRuntimeAuthorityFacts,
  delegationId: string,
  idempotencyKey: string,
  usage: CodingWorkbenchRuntimeDelegationUsage,
):
  | { readonly ok: true; readonly envelope: CodingWorkbenchRuntimeAuthorityEnvelope }
  | { readonly ok: false; readonly reason: CodingWorkbenchRuntimeFailureCode } {
  if (
    record.runtimeEnvelope === undefined ||
    record.runtimeDelegations === undefined ||
    record.runtimeIdempotencyKeys === undefined
  )
    return { ok: false, reason: "authority-resolution-failed" };
  if (!nonEmptyIdentity(delegationId) || !nonEmptyIdentity(idempotencyKey))
    return { ok: false, reason: "authority-resolution-failed" };
  if (
    record.runtimeDelegations.has(delegationId) ||
    record.runtimeIdempotencyKeys.has(idempotencyKey)
  )
    return { ok: false, reason: "authority-replayed" };
  const drift = runtimeDrift(
    runtimeFacts(record.runtimeEnvelope, record.runtimeIssueBindingDigest),
    liveFacts,
  );
  if (drift !== undefined) return { ok: false, reason: drift };
  if (!reserveUsage(record, usage)) return { ok: false, reason: "authority-budget-exceeded" };
  record.runtimeDelegations.set(delegationId, {
    delegationId,
    idempotencyKey,
    usage: { ...usage },
  });
  record.runtimeIdempotencyKeys.add(idempotencyKey);
  return { ok: true, envelope: record.runtimeEnvelope };
}

// Whether `usage` fits on top of what the record already booked: the one budget rule the
// reservation and the non-reserving fit check (#3417) both apply.
function usageFits(
  record: RetainedAuthorityRecord,
  usage: CodingWorkbenchRuntimeDelegationUsage,
): boolean {
  return (
    [usage.toolCalls, usage.patchBytes].every(validUsageCount) &&
    record.usage.toolCalls + usage.toolCalls <= record.envelope.budget.maxToolCalls &&
    record.usage.patchBytes + usage.patchBytes <= record.envelope.budget.maxPatchBytes
  );
}

function reserveUsage(
  record: RetainedAuthorityRecord,
  usage: CodingWorkbenchRuntimeDelegationUsage,
): boolean {
  if (!usageFits(record, usage)) return false;
  Object.assign(record.usage, {
    toolCalls: record.usage.toolCalls + usage.toolCalls,
    patchBytes: record.usage.patchBytes + usage.patchBytes,
  });
  return true;
}

function validUsageCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function runtimeFacts(
  envelope: CodingWorkbenchRuntimeAuthorityEnvelope,
  issueBindingDigest?: string,
): CodingWorkbenchRuntimeAuthorityFacts {
  return {
    binding: envelope.binding,
    actionClasses: envelope.authority.actionClasses,
    connectorScopes: envelope.authority.connectorScopes,
    runtimeSource: envelope.authority.runtimeSource,
    modelSource: envelope.authority.modelProfile.source,
    budgetDigest: sha256Hex(canonicalise(envelope.authority.budget)),
    commandPolicyDigest: digestCanonical(envelope.authority.commandPolicy),
    networkPolicyDigest: digestCanonical(envelope.authority.networkPolicy),
    gatesDigest: digestCanonical(envelope.authority.gates),
    branchConstraintsDigest: digestCanonical(envelope.authority.branch),
    modelProfileDigest: digestCanonical(envelope.authority.modelProfile),
    issueBindingDigest,
  };
}

function runtimeDrift(
  expected: CodingWorkbenchRuntimeAuthorityFacts,
  actual: CodingWorkbenchRuntimeAuthorityFacts,
): CodingWorkbenchRuntimeFailureCode | undefined {
  const bindingDrift = runtimeBindingDrift(expected, actual);
  if (bindingDrift !== undefined) return bindingDrift;
  if (
    canonicalise(expected.actionClasses) !== canonicalise(actual.actionClasses) ||
    canonicalise(expected.connectorScopes) !== canonicalise(actual.connectorScopes)
  )
    return "scope-drift";
  if (expected.budgetDigest !== actual.budgetDigest) return "budget-drift";
  if (policyFactsDrifted(expected, actual)) return "scope-drift";
  return expected.runtimeSource !== actual.runtimeSource ||
    expected.modelSource !== actual.modelSource
    ? "source-drift"
    : undefined;
}

function policyFactsDrifted(
  expected: CodingWorkbenchRuntimeAuthorityFacts,
  actual: CodingWorkbenchRuntimeAuthorityFacts,
): boolean {
  return (
    expected.commandPolicyDigest !== actual.commandPolicyDigest ||
    expected.networkPolicyDigest !== actual.networkPolicyDigest ||
    expected.gatesDigest !== actual.gatesDigest ||
    expected.branchConstraintsDigest !== actual.branchConstraintsDigest ||
    expected.modelProfileDigest !== actual.modelProfileDigest
  );
}

function digestCanonical(value: unknown): string {
  return sha256Hex(canonicalise(value));
}

function runtimeBindingDrift(
  expected: CodingWorkbenchRuntimeAuthorityFacts,
  actual: CodingWorkbenchRuntimeAuthorityFacts,
): CodingWorkbenchRuntimeFailureCode | undefined {
  if (expected.binding.taskId !== actual.binding.taskId || issueBindingDiffers(expected, actual))
    return "task-drift";
  if (
    expected.binding.workspaceId !== actual.binding.workspaceId ||
    expected.binding.workspaceRootDigest !== actual.binding.workspaceRootDigest
  )
    return "workspace-drift";
  if (
    expected.binding.projectId !== actual.binding.projectId ||
    expected.binding.projectDigest !== actual.binding.projectDigest
  )
    return "project-drift";
  return expected.binding.branchRef !== actual.binding.branchRef ||
    expected.binding.branchHeadDigest !== actual.binding.branchHeadDigest
    ? "branch-drift"
    : undefined;
}

function issueBindingDiffers(
  expected: CodingWorkbenchRuntimeAuthorityFacts,
  actual: CodingWorkbenchRuntimeAuthorityFacts,
): boolean {
  // The execution binding never carries `issueBinding` (epic #3384 correction 8), so drift is
  // detected off the content-free fingerprint the registry retained at mint time
  // (`AuthorityRecord.runtimeIssueBindingDigest`, threaded through `runtimeFacts`) against the
  // live fingerprint the caller reports now — never off the binding object itself.
  return (expected.issueBindingDigest ?? null) !== (actual.issueBindingDigest ?? null);
}

export const editorAgentAuthorityRegistry = new EditorAgentAuthorityRegistry();
