// #4205 C1: every status and boundary in the retrieval API must agree with the shared contract.
import { describe, expect, it } from "vitest";

import {
  DEFAULT_STALE_CONFIDENCE_THRESHOLD,
  isMemorySuppressed,
} from "@oscharko-dev/keiko-memory-retrieval";
import {
  evaluateMemorySuppression,
  MEMORY_STATUSES,
  type MemoryId,
  type MemoryRecord,
  type MemoryStatus,
  type UserId,
} from "@oscharko-dev/keiko-contracts/memory";

const NOW = 1_700_000_000_000;

function record(
  status: MemoryStatus,
  validUntil: number | undefined,
  confidence: number,
): MemoryRecord {
  return {
    id: "mem-parity" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "user", userId: "user-parity" as UserId },
    type: "semantic-fact",
    body: "parity probe",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: NOW,
      confidence,
      sensitivity: "public",
    },
    validity: validUntil === undefined ? { validFrom: 0 } : { validFrom: 0, validUntil },
    status,
    pinned: false,
    tags: [],
    createdAt: 0,
    updatedAt: 0,
  };
}

// Boundary grids: thresholds and confidences straddle the 0.3 default and the <= comparison; the
// validity grid straddles nowMs (just-before / exactly / just-after).
const THRESHOLDS = [0, 0.3, 0.5, 1];
const CONFIDENCES = [0, 0.3, 0.3000001, 0.5, 0.9, 1];
const VALID_UNTILS: readonly (number | undefined)[] = [undefined, NOW - 1, NOW, NOW + 1];

describe("suppression parity (contracts <-> retrieval, #204 C3)", () => {
  it("returns identical {suppressed, reason} for every status x validity x confidence x threshold", () => {
    for (const status of MEMORY_STATUSES) {
      for (const validUntil of VALID_UNTILS) {
        for (const confidence of CONFIDENCES) {
          for (const threshold of THRESHOLDS) {
            const probe = record(status, validUntil, confidence);
            const retrieval = isMemorySuppressed(probe, NOW, threshold);
            const contract = evaluateMemorySuppression(probe, NOW, threshold);
            const label = `status=${status} validUntil=${String(validUntil)} confidence=${String(
              confidence,
            )} threshold=${String(threshold)}`;
            expect(contract, label).toEqual(retrieval);
          }
        }
      }
    }
  });

  it("keeps the retrieval default at the contract boundary for every status", () => {
    expect(DEFAULT_STALE_CONFIDENCE_THRESHOLD).toBe(0.3);
    for (const status of MEMORY_STATUSES) {
      const probe = record(status, undefined, 0.3);
      expect(isMemorySuppressed(probe, NOW, DEFAULT_STALE_CONFIDENCE_THRESHOLD)).toEqual(
        evaluateMemorySuppression(probe, NOW, 0.3),
      );
    }
  });
});
