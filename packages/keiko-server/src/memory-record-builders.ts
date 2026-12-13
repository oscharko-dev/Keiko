import type { CaptureOutcome } from "@oscharko-dev/keiko-memory-capture";
import type { ConversationMemoryActionWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  MemoryId,
  MemoryProposal,
  MemoryRecord,
  MemoryScope,
} from "@oscharko-dev/keiko-contracts/memory";
import { withOwnDetailSources } from "./memory-learned-facts.js";

export function buildMemoryRecordFromProposal(
  proposalId: MemoryId,
  outcome: { readonly kind: "candidate"; readonly proposal: MemoryProposal },
): MemoryRecord;
export function buildMemoryRecordFromProposal(
  proposalId: MemoryId,
  outcome: CaptureOutcome,
): MemoryRecord | null;
export function buildMemoryRecordFromProposal(
  proposalId: MemoryId,
  outcome: CaptureOutcome | { readonly kind: "candidate"; readonly proposal: MemoryProposal },
): MemoryRecord | null {
  if (outcome.kind !== "candidate") return null;
  const { proposal } = outcome;
  return withOwnDetailSources({
    id: proposalId,
    schemaVersion: proposal.schemaVersion,
    scope: proposal.scope,
    type: proposal.type,
    body: proposal.body,
    ...(proposal.payload === undefined ? {} : { payload: proposal.payload }),
    ...(proposal.retentionHint === undefined ? {} : { retentionHint: proposal.retentionHint }),
    tags: proposal.tags,
    provenance: proposal.provenance,
    validity: proposal.validity,
    status: proposal.initialStatus,
    pinned: false,
    createdAt: proposal.proposedAt,
    updatedAt: proposal.proposedAt,
  });
}

function scopeLabel(scope: MemoryScope): string {
  switch (scope.kind) {
    case "user":
      return "User memory";
    case "workspace":
      return "Workspace memory";
    case "project":
      return "Project memory";
    case "workflow":
      return "Workflow memory";
    case "global":
      return "Global memory";
  }
}

export function acceptedMemoryAction(
  memory: MemoryRecord,
  explicit = false,
): ConversationMemoryActionWire {
  return {
    kind: "candidate",
    proposalId: String(memory.id),
    body: memory.body,
    scopeLabel: scopeLabel(memory.scope),
    requiresApproval: false,
    status: "accepted",
    ...(explicit ? { explicitStatement: true } : {}),
  };
}
