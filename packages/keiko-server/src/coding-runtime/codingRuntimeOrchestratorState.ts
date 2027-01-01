import type {
  CodingWorkbenchRuntimeEvent,
  CodingWorkbenchMode,
  CodingWorkbenchContextUsage,
  CodingWorkbenchRuntimePendingPermission,
  CodingWorkbenchRuntimeSnapshot as PublicSnapshot,
} from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  lastAllowedCodingRunMode,
  validateCodingWorkbenchRuntimeSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import { openUnguardedCheckReason } from "./unguardedRunChoice.js";
import type { CodingRuntimeEventHub } from "./codingRuntimeEventHub.js";
import {
  retryHasNothingToInherit,
  type CodingRuntimeSnapshot,
} from "./codingRuntimeSnapshotStore.js";

/**
 * The content-free auxiliary facts an ingested runtime event forwards onto its SSE frame. These
 * contain only closed vocabularies and verifier step counts/duration, never content: the #2387
 * normalized outcome and the #2637 trust classification of an accepted research read. Without this the
 * fields exist on the SSE contract and are read by the timeline but are never populated, so an
 * exhausted budget renders like a plain success and a research read renders without its provenance.
 */
export interface AuxiliaryEventFacts {
  readonly auxiliaryOutcome?: CodingWorkbenchRuntimeEvent["auxiliaryOutcome"];
  readonly contentTrust?: CodingWorkbenchRuntimeEvent["contentTrust"];
  readonly verificationSummary?: CodingWorkbenchRuntimeEvent["verificationSummary"];
  readonly nativeRetry?: CodingWorkbenchRuntimeEvent["nativeRetry"];
  readonly activeSubagentCount?: CodingWorkbenchRuntimeEvent["activeSubagentCount"];
  readonly startingMcpServerCount?: CodingWorkbenchRuntimeEvent["startingMcpServerCount"];
  readonly refusedAgentModelCount?: CodingWorkbenchRuntimeEvent["refusedAgentModelCount"];
  readonly refusedProjectAgents?: CodingWorkbenchRuntimeEvent["refusedProjectAgents"];
  readonly replacedAgentModels?: CodingWorkbenchRuntimeEvent["replacedAgentModels"];
}

/** Keep the admission facts server-side. Only forwardedAuxiliaryEventFacts goes on the wire. */
export type RuntimeEventFacts = AuxiliaryEventFacts &
  Pick<CodingWorkbenchRuntimeEvent, "verificationEditRevision" | "verificationTargetDigest">;

export function auxiliaryEventFacts(event: CodingWorkbenchRuntimeEvent): RuntimeEventFacts {
  return {
    ...forwardedAuxiliaryEventFacts(event),
    verificationEditRevision: event.verificationEditRevision,
    verificationTargetDigest: event.verificationTargetDigest,
  };
}

type MutableAuxiliaryEventFacts = {
  -readonly [K in keyof AuxiliaryEventFacts]: AuxiliaryEventFacts[K];
};

// The forwarded facts, in the order a forwarded event lists them.
const FORWARDED_AUXILIARY_FACTS: readonly (keyof AuxiliaryEventFacts)[] = [
  "nativeRetry",
  "activeSubagentCount",
  "startingMcpServerCount",
  "refusedAgentModelCount",
  "refusedProjectAgents",
  "replacedAgentModels",
  "auxiliaryOutcome",
  "contentTrust",
  "verificationSummary",
];

function forwardedAuxiliaryEventFacts(event: AuxiliaryEventFacts = {}): AuxiliaryEventFacts {
  const facts: MutableAuxiliaryEventFacts = {};
  for (const key of FORWARDED_AUXILIARY_FACTS) copyDefinedFact(facts, event, key);
  return facts;
}

function copyDefinedFact(
  target: MutableAuxiliaryEventFacts,
  source: AuxiliaryEventFacts,
  key: keyof AuxiliaryEventFacts,
): void {
  if (source[key] !== undefined) Object.assign(target, { [key]: source[key] });
}

type CheckSummary = NonNullable<AuxiliaryEventFacts["verificationSummary"]>;

interface MeasuredCheck {
  readonly summary: CheckSummary;
  readonly editRevision: number | undefined;
}

// The snapshot has one row per verifier. Keep an actual measured result, preferring a failed
// step to an incomplete check and either to a pass when distinct targets disagree.
function checkPriority(summary: CheckSummary): number {
  if (summary.failedCount > (summary.notRunCount ?? summary.deniedCount ?? 0)) return 2;
  return summary.status === "passed" && summary.passedCount > 0 ? 0 : 1;
}

export class CodingRuntimeOrchestratorState {
  // One live run per slot, one measured attempt per target. Historical SSE cards stay independent.
  private checkRunId: string | undefined;
  private readonly checks = new Map<string, MeasuredCheck>();

  public constructor(
    private readonly deps: {
      readonly eventHub: CodingRuntimeEventHub;
      readonly now: () => Date;
      readonly pendingPermission: (
        runId: string,
      ) => CodingWorkbenchRuntimePendingPermission | undefined;
      readonly effectiveMode: (runId: string) => CodingWorkbenchMode | undefined;
      readonly runIdentity?:
        ((runId: string) => Pick<PublicSnapshot, "modelId" | "agent"> | undefined) | undefined;
      readonly contextUsage?:
        ((runId: string) => CodingWorkbenchContextUsage | undefined) | undefined;
      readonly settledChecks?: (runId: string) => PublicSnapshot["latestChecks"];
      readonly summaryIsCurrent?: (runId: string, revision: number | undefined) => boolean;
    },
  ) {}

  public publicSnapshot(snapshot: CodingRuntimeSnapshot | undefined): PublicSnapshot {
    if (!snapshot) return this.idle();
    const effectiveMode = this.deps.effectiveMode(snapshot.runId);
    const out: PublicSnapshot = {
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      state: snapshot.state,
      revision: snapshot.revision,
      updatedAt: snapshot.updatedAt,
      ...settlementTime(snapshot),
      runId: snapshot.runId,
      requestedMode: snapshot.requestedMode,
      ...(effectiveMode === undefined ? {} : { effectiveMode }),
      runtimeSource: snapshot.runtimeSource,
      modelSource: snapshot.modelSource,
      ...this.deps.runIdentity?.(snapshot.runId),
      ...endReasons(snapshot),
      ...admissionFacts(snapshot),
      ...contextUsageProjection(this.deps.contextUsage?.(snapshot.runId)),
      ...this.deps.eventHub.agentFactsOf(snapshot.runId),
      ...this.stateBoundDetail(snapshot),
      ...snapshotDetail(snapshot),
    };
    const validated = validateCodingWorkbenchRuntimeSnapshot(out);
    if (!validated.ok) {
      throw new Error(`invalid runtime snapshot projection: ${validated.errors.join(", ")}`);
    }
    return out;
  }

  /**
   * The fields the contract admits only alongside their own state. Kept together so each one
   * is written next to the state that licenses it — the snapshot validator rejects any of them on
   * another state, and reading them from one place makes that pairing visible.
   */
  private stateBoundDetail(
    snapshot: CodingRuntimeSnapshot,
  ): Partial<Pick<PublicSnapshot, "pendingPermission" | "pauseReason" | "latestChecks">> {
    if (snapshot.state === "succeeded" && !snapshot.rollbackIncomplete) {
      const latestChecks = this.deps.settledChecks?.(snapshot.runId);
      return latestChecks === undefined ? {} : { latestChecks };
    }
    if (snapshot.state === "awaiting-approval") {
      const pendingPermission = this.deps.pendingPermission(snapshot.runId);
      return pendingPermission === undefined ? {} : { pendingPermission };
    }
    if (snapshot.state === "paused") {
      return snapshot.pauseReason === undefined ? {} : { pauseReason: snapshot.pauseReason };
    }
    return {};
  }

  public takeLatestChecks(snapshot: CodingRuntimeSnapshot): Pick<PublicSnapshot, "latestChecks"> {
    if (snapshot.runId !== this.checkRunId) return {};
    const checks =
      snapshot.state === "succeeded" && !snapshot.rollbackIncomplete
        ? this.currentChecks(snapshot.runId)
        : [];
    this.checks.clear();
    this.checkRunId = undefined;
    return checks.length === 0 ? {} : { latestChecks: Object.freeze(checks) };
  }

  private currentChecks(runId: string): CheckSummary[] {
    const byVerifier = new Map<string, CheckSummary>();
    const stale = new Set<string>();
    for (const { summary, editRevision } of this.checks.values()) {
      const { verifierId } = summary;
      if (!this.deps.summaryIsCurrent?.(runId, editRevision)) {
        stale.add(verifierId);
        continue;
      }
      const previous = byVerifier.get(verifierId);
      if (!previous || checkPriority(summary) >= checkPriority(previous))
        byVerifier.set(verifierId, summary);
    }
    // A pass on one target cannot speak for another target still awaiting a recheck.
    return [...byVerifier.values()].filter(
      (summary) => !stale.has(summary.verifierId) || summary.status !== "passed",
    );
  }

  private rememberCheck(runId: string, facts: RuntimeEventFacts | undefined): void {
    const summary = facts?.verificationSummary;
    if (runId !== this.checkRunId || !summary) this.checks.clear();
    this.checkRunId = runId;
    if (!summary) return;
    const key = `${summary.verifierId}:${facts.verificationTargetDigest ?? ""}`;
    const editRevision = facts.verificationEditRevision;
    // A delayed completion must never displace a newer, current check of the same target.
    if (this.checks.has(key) && !this.deps.summaryIsCurrent?.(runId, editRevision)) return;
    this.checks.delete(key);
    this.checks.set(key, { summary: Object.freeze({ ...summary }), editRevision });
  }

  public idle(): PublicSnapshot {
    return codingRuntimeIdleSnapshot(this.deps.now());
  }

  static publishStatus(eventHub: CodingRuntimeEventHub, snapshot: CodingRuntimeSnapshot): boolean {
    return eventHub.publish({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      kind: "status",
      runId: snapshot.runId,
      state: snapshot.state,
      revision: snapshot.revision,
      ...(snapshot.failureCode ? { failureCode: snapshot.failureCode } : {}),
      ...(snapshot.verificationGap ? { verificationGap: snapshot.verificationGap } : {}),
    }).ok;
  }

  public publish(
    snapshot: CodingRuntimeSnapshot,
    eventKind?: CodingWorkbenchRuntimeEvent["kind"],
    auxiliary?: RuntimeEventFacts,
  ): boolean {
    if (!eventKind)
      return CodingRuntimeOrchestratorState.publishStatus(this.deps.eventHub, snapshot);
    const published = this.deps.eventHub.publish({
      schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
      kind: "runtime-event",
      runId: snapshot.runId,
      state: snapshot.state,
      revision: snapshot.revision,
      eventKind,
      ...forwardedAuxiliaryEventFacts(auxiliary),
    }).ok;
    if (eventKind === "verification-summarized") {
      this.rememberCheck(snapshot.runId, published ? auxiliary : undefined);
    }
    return published;
  }
}

function contextUsageProjection(
  contextUsage: CodingWorkbenchContextUsage | undefined,
): Partial<Pick<PublicSnapshot, "contextUsage">> {
  return contextUsage === undefined ? {} : { contextUsage };
}

// An undo or a cleanup after the run moves `updatedAt`; the settlement time stays its own fact.
function settlementTime(snapshot: CodingRuntimeSnapshot): Pick<PublicSnapshot, "settledAt"> {
  const { terminalAt, updatedAt, state } = snapshot;
  return terminalAt === undefined || terminalAt === updatedAt || state === "recovery-required"
    ? {}
    : { settledAt: terminalAt };
}

function terminalResult(snapshot: CodingRuntimeSnapshot): CodingRuntimeSnapshot["result"] {
  // A later containment failure can reopen a settled row. Its retained prior process receipt
  // belongs to history; the public contract permits a result only while the row is terminal.
  return snapshot.terminalAt === undefined || snapshot.state === "recovery-required"
    ? undefined
    : snapshot.result;
}

/** Why the run ended, as far as its row names it. */
function endReasons(snapshot: CodingRuntimeSnapshot): Partial<PublicSnapshot> {
  return {
    ...(snapshot.failureCode ? { failureCode: snapshot.failureCode } : {}),
    ...(snapshot.recoveryCause ? { recoveryCause: snapshot.recoveryCause } : {}),
    ...(snapshot.verificationGap ? { verificationGap: snapshot.verificationGap } : {}),
    ...(snapshot.verificationGapDetail
      ? { verificationGapDetail: snapshot.verificationGapDetail }
      : {}),
    ...(snapshot.stopCause ? { stopCause: snapshot.stopCause } : {}),
    ...(snapshot.noToolsUsed ? { noToolsUsed: true as const } : {}),
  };
}

/** What stays open about the end of the run's programs, and whether the person closed that note. */
function endNote(
  snapshot: CodingRuntimeSnapshot,
): Partial<Pick<PublicSnapshot, "processEnd" | "noteClosed">> {
  return {
    ...(snapshot.processEnd === "unconfirmed" ? { processEnd: snapshot.processEnd } : {}),
    ...(snapshot.noteClosed === true ? { noteClosed: true } : {}),
  };
}

function guardMarkers(snapshot: CodingRuntimeSnapshot): Partial<PublicSnapshot> {
  const unprotectedCheck = openUnguardedCheckReason(snapshot.runId);
  return {
    ...(unprotectedCheck === undefined ? {} : { unprotectedCheck }),
    ...(snapshot.processGuardUnavailable === true ? { processGuardUnavailable: true } : {}),
    ...(snapshot.windowsProcessTracking === true ? { windowsProcessTracking: true } : {}),
    ...(snapshot.processGuardUnanswered === true ? { processGuardUnanswered: true } : {}),
    ...(snapshot.windowsSandboxDeclined === true ? { windowsSandboxDeclined: true } : {}),
  };
}

function snapshotDetail(snapshot: CodingRuntimeSnapshot): Partial<PublicSnapshot> {
  const result = terminalResult(snapshot);
  return {
    ...(result === undefined ? {} : { result }),
    ...(snapshot.rollbackIncomplete === true ? { rollbackIncomplete: true } : {}),
    ...guardMarkers(snapshot),
    ...endNote(snapshot),
    ...(snapshot.issueBinding === undefined ? {} : { issueBinding: snapshot.issueBinding }),
    ...(snapshot.draftDelivery === undefined ? {} : { draftDelivery: snapshot.draftDelivery }),
    ...(snapshot.ciReadiness === undefined ? {} : { ciReadiness: snapshot.ciReadiness }),
    ...(snapshot.verifiedCommitResult === undefined
      ? {}
      : { verifiedCommitResult: snapshot.verifiedCommitResult }),
  };
}

/** The lifecycle shape a Workbench shows before any run is selected. */
export function codingRuntimeIdleSnapshot(now: Date): PublicSnapshot {
  return {
    schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
    state: "idle",
    revision: 0,
    updatedAt: now.toISOString(),
  };
}

/** What the run was admitted with that its Workbench reads back (#4698): workspace, selection, Retry. */
function admissionFacts(
  snapshot: CodingRuntimeSnapshot,
): Pick<PublicSnapshot, "workspaceId" | "startSelection" | "retryUnavailable" | "allowedMode"> {
  return {
    allowedMode: lastAllowedCodingRunMode(snapshot),
    ...(snapshot.workspaceId === undefined ? {} : { workspaceId: snapshot.workspaceId }),
    ...(snapshot.startSelection === undefined ? {} : { startSelection: snapshot.startSelection }),
    // The same fact `retry` refuses on, so the Workbench never offers a Retry that must fail. Only
    // a recovered run offers a Retry, so only it states why it offers none.
    ...(snapshot.state === "recovery-required" && retryHasNothingToInherit(snapshot)
      ? { retryUnavailable: "start-selection-unreadable" as const }
      : {}),
  };
}
