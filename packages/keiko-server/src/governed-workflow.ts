import { createHash } from "node:crypto";
import type { SpokenActionAuditRecord } from "@oscharko-dev/keiko-contracts";
import type { EvidenceGovernedWorkflowHandoff } from "@oscharko-dev/keiko-contracts/evidence";
import type { ConnectedContextPack } from "@oscharko-dev/keiko-contracts/connected-context";
import {
  EXPECTED_CHECKS,
  type ExpectedCheck,
  type UserApprovalTokenInput,
  type WorkflowHandoffRequest,
} from "@oscharko-dev/keiko-contracts/workflow-handoff";

export interface GovernedWorkflowHandoffContext {
  readonly request: WorkflowHandoffRequest;
  readonly sourceGroundedRunId?: string | undefined;
  // Additive (Issue #503): the content-free audit record of the spoken action that governed this handoff,
  // present only when the handoff was voice-originated. Absent on the text path (additive-optional).
  readonly voiceAction?: SpokenActionAuditRecord | undefined;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sortChecks(checks: readonly ExpectedCheck[]): readonly ExpectedCheck[] {
  const order = new Map(EXPECTED_CHECKS.map((check, index) => [check, index]));
  return [...checks].sort(
    (a, b) => (order.get(a) ?? 999) - (order.get(b) ?? 999) || a.localeCompare(b),
  );
}

export function contextPackStableIdForPacks(packs: readonly ConnectedContextPack[]): string {
  if (packs.length === 1) {
    return packs[0]?.stableId ?? `p-${"0".repeat(64)}`;
  }
  const joined = packs
    .map((pack) => pack.stableId)
    .sort((left, right) => left.localeCompare(right))
    .join("|");
  return `p-${sha256Hex(joined)}`;
}

export function readOnlyPathsForPacks(
  packs: readonly ConnectedContextPack[],
  editablePaths: readonly string[],
): readonly string[] {
  const editable = new Set(editablePaths);
  const unique = new Set<string>();
  for (const pack of packs) {
    for (const file of pack.files) {
      if (!editable.has(file.scopePath)) {
        unique.add(file.scopePath);
      }
    }
  }
  return [...unique].sort((a, b) => a.localeCompare(b));
}

export function evidenceAtomIdsForPacks(packs: readonly ConnectedContextPack[]): readonly string[] {
  const unique = new Set<string>();
  for (const pack of packs) {
    for (const file of pack.files) {
      for (const excerpt of file.excerpts) {
        unique.add(excerpt.atom.stableId);
      }
    }
  }
  return [...unique].sort((a, b) => a.localeCompare(b));
}

export function approvalTokenInputFor(request: WorkflowHandoffRequest): UserApprovalTokenInput {
  return {
    contextPackStableId: request.contextPackStableId,
    workflowKind: request.workflowKind,
    editablePaths: [...request.patchScope.editablePaths].sort((left, right) =>
      left.localeCompare(right),
    ),
    readOnlyPaths: [...request.patchScope.readOnlyPaths].sort((left, right) =>
      left.localeCompare(right),
    ),
    evidenceAtomIds: [...request.patchScope.evidenceAtomIds].sort((left, right) =>
      left.localeCompare(right),
    ),
    limits: request.patchScope.limits,
    expectedChecks: sortChecks(request.patchScope.expectedChecks),
    unknowns: [...request.patchScope.unknowns].sort((left, right) => left.localeCompare(right)),
  };
}

export function createApprovalToken(input: UserApprovalTokenInput): string {
  return sha256Hex(JSON.stringify(input));
}

export function buildGovernedHandoffEvidence(
  handoff: GovernedWorkflowHandoffContext,
): EvidenceGovernedWorkflowHandoff {
  return {
    sourceGroundedRunId: handoff.sourceGroundedRunId ?? "unavailable",
    contextPackStableIdHash: sha256Hex(handoff.request.contextPackStableId),
    workflowKind: handoff.request.workflowKind,
    editablePathCount: handoff.request.patchScope.editablePaths.length,
    readOnlyPathCount: handoff.request.patchScope.readOnlyPaths.length,
    evidenceAtomCount: handoff.request.patchScope.evidenceAtomIds.length,
    expectedChecks: [...handoff.request.patchScope.expectedChecks],
    approvalTokenHash: sha256Hex(handoff.request.userApprovalToken),
    // Additive-optional: the text path passes no `voiceAction`, so the field stays absent and the emitted
    // evidence is byte-identical to the pre-#503 shape. A voice-originated handoff threads its content-free
    // audit record here.
    ...(handoff.voiceAction === undefined ? {} : { voiceAction: handoff.voiceAction }),
  };
}
