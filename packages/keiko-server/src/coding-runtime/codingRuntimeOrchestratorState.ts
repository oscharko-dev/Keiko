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
}

/** Projects the forwardable auxiliary facts off an ingested runtime event. */
export function auxiliaryEventFacts(event: CodingWorkbenchRuntimeEvent): AuxiliaryEventFacts {
  return forwardedAuxiliaryEventFacts(event);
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

export class CodingRuntimeOrchestratorState {
  // One run per slot and at most one validated, content-free result per verifier. Browser
  // event retention and reconnects cannot be the source of a terminal check verdict.
  private checkRunId: string | undefined;
  private readonly checks = new Map<
    string,
    NonNullable<AuxiliaryEventFacts["verificationSummary"]>
  >();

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
      runId: snapshot.runId,
      requestedMode: snapshot.requestedMode,
      ...(effectiveMode === undefined ? {} : { effectiveMode }),
      runtimeSource: snapshot.runtimeSource,
      modelSource: snapshot.modelSource,
      ...this.deps.runIdentity?.(snapshot.runId),
      ...(snapshot.failureCode ? { failureCode: snapshot.failureCode } : {}),
      ...(snapshot.verificationGap ? { verificationGap: snapshot.verificationGap } : {}),
      ...(snapshot.verificationGapDetail
        ? { verificationGapDetail: snapshot.verificationGapDetail }
        : {}),
      ...(snapshot.stopCause ? { stopCause: snapshot.stopCause } : {}),
      ...admissionFacts(snapshot),
      ...contextUsageProjection(this.deps.contextUsage?.(snapshot.runId)),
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
  ): Partial<
    Pick<
      PublicSnapshot,
      "recoveryAcknowledged" | "pendingPermission" | "pauseReason" | "latestChecks"
    >
  > {
    if (snapshot.state === "succeeded") {
      const latestChecks = this.deps.settledChecks?.(snapshot.runId);
      return latestChecks === undefined ? {} : { latestChecks };
    }
    if (snapshot.state === "recovery-required") {
      return snapshot.recoveryAcknowledgedAt ? { recoveryAcknowledged: true as const } : {};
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

  public latestChecks(snapshot: CodingRuntimeSnapshot): Pick<PublicSnapshot, "latestChecks"> {
    if (snapshot.state !== "succeeded" || snapshot.runId !== this.checkRunId || !this.checks.size)
      return {};
    return { latestChecks: Object.freeze(Array.from(this.checks.values())) };
  }

  public idle(): PublicSnapshot {
    return codingRuntimeIdleSnapshot(this.deps.now());
  }

  public publish(
    snapshot: CodingRuntimeSnapshot,
    eventKind?: CodingWorkbenchRuntimeEvent["kind"],
    auxiliary?: AuxiliaryEventFacts,
  ): boolean {
    const published = this.deps.eventHub.publish(
      eventKind
        ? {
            schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
            kind: "runtime-event",
            runId: snapshot.runId,
            state: snapshot.state,
            revision: snapshot.revision,
            eventKind,
            ...forwardedAuxiliaryEventFacts(auxiliary),
          }
        : {
            schemaVersion: CODING_WORKBENCH_RUNTIME_CONTRACT_VERSION,
            kind: "status",
            runId: snapshot.runId,
            state: snapshot.state,
            revision: snapshot.revision,
            ...(snapshot.failureCode ? { failureCode: snapshot.failureCode } : {}),
            ...(snapshot.verificationGap ? { verificationGap: snapshot.verificationGap } : {}),
          },
    ).ok;
    if (eventKind === "verification-summarized") {
      const summary = published ? auxiliary?.verificationSummary : undefined;
      if (snapshot.runId !== this.checkRunId || !summary) this.checks.clear();
      this.checkRunId = snapshot.runId;
      if (summary) this.checks.set(summary.verifierId, Object.freeze({ ...summary }));
    }
    return published;
  }
}

function contextUsageProjection(
  contextUsage: CodingWorkbenchContextUsage | undefined,
): Partial<Pick<PublicSnapshot, "contextUsage">> {
  return contextUsage === undefined ? {} : { contextUsage };
}

function snapshotDetail(snapshot: CodingRuntimeSnapshot): Partial<PublicSnapshot> {
  // A later containment failure can reopen a settled row. Its retained prior process receipt
  // belongs to history; the public contract permits a result only while the row is terminal.
  const result =
    snapshot.terminalAt === undefined || snapshot.state === "recovery-required"
      ? undefined
      : snapshot.result;
  return {
    ...(result === undefined ? {} : { result }),
    ...(snapshot.processGuardUnavailable === true ? { processGuardUnavailable: true } : {}),
    ...(snapshot.windowsProcessTracking === true ? { windowsProcessTracking: true } : {}),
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
