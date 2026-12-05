// Pin and unpin operations validate the resulting envelope and reject idempotent no-ops.

import type { MemoryPin, MemoryRecord, MemoryUnpin } from "@oscharko-dev/keiko-contracts/memory";
import { validateMemoryPin, validateMemoryUnpin } from "@oscharko-dev/keiko-contracts/memory";

import { GovernanceError } from "./errors.js";
import type { GovernanceContext } from "./types.js";

// ─── Pin ──────────────────────────────────────────────────────────────────────
export function buildPinOperation(
  memory: MemoryRecord,
  context: GovernanceContext,
  reason?: string,
): MemoryPin {
  if (memory.pinned) {
    throw new GovernanceError("idempotent-noop", `memory ${memory.id} is already pinned`, [
      `memoryId: ${memory.id}`,
    ]);
  }
  const env: MemoryPin = {
    schemaVersion: "1",
    memoryId: memory.id,
    reviewerId: context.reviewerId,
    pinnedAt: context.nowMs,
    ...(reason !== undefined ? { reason } : {}),
  };
  const v = validateMemoryPin(env);
  if (!v.ok) {
    throw new GovernanceError(
      "envelope-validation-failed",
      "pin envelope failed contracts validation",
      v.errors,
    );
  }
  return env;
}

// ─── Unpin ────────────────────────────────────────────────────────────────────
export function buildUnpinOperation(
  memory: MemoryRecord,
  context: GovernanceContext,
  reason?: string,
): MemoryUnpin {
  if (!memory.pinned) {
    throw new GovernanceError("idempotent-noop", `memory ${memory.id} is not pinned`, [
      `memoryId: ${memory.id}`,
    ]);
  }
  const env: MemoryUnpin = {
    schemaVersion: "1",
    memoryId: memory.id,
    reviewerId: context.reviewerId,
    unpinnedAt: context.nowMs,
    ...(reason !== undefined ? { reason } : {}),
  };
  const v = validateMemoryUnpin(env);
  if (!v.ok) {
    throw new GovernanceError(
      "envelope-validation-failed",
      "unpin envelope failed contracts validation",
      v.errors,
    );
  }
  return env;
}
