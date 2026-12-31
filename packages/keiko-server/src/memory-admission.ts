// The one rule for memory text that may still reach a model (#4698 review). Memory text is read
// from the vault once and sent later: at a deferred first prompt, at each recall answer, and at
// every provider attempt a slow gateway retries. Each of those send boundaries asks the same two
// questions here, for Coding and for Chat alike, of exactly what retrieval rendered: does the memory
// still hold as the version it was rendered from, and does each earlier value the entry showed still
// read as that superseded record? Only rendered records are read, one each.

import { isCorrectedMemoryValue } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryId, MemoryRecord, MemoryScope } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryRenderedVersion } from "@oscharko-dev/keiko-contracts/memory-workflow-port";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import {
  DEFAULT_STALE_CONFIDENCE_THRESHOLD,
  isMemorySuppressed,
  memorySourceSha256,
} from "@oscharko-dev/keiko-memory-retrieval";

// A Chat result can be serialized directly. Keep each version with its exact rendered occurrence
// in the server, including when a turn copies or filters the array holding those entries.
const chatRenderedVersions = new WeakMap<object, MemoryRenderedVersion>();

export function bindChatMemoryRenderedVersion<T extends object>(
  entry: T,
  version: MemoryRenderedVersion | undefined,
): T {
  if (version !== undefined) chatRenderedVersions.set(entry, version);
  return entry;
}

export function chatMemoryRenderedVersion(entry: object): MemoryRenderedVersion | undefined {
  return chatRenderedVersions.get(entry);
}

/** A further condition the read record must meet where it is placed (a standing-profile line). */
export type MemoryPlacementRule = (record: MemoryRecord, nowMs: number) => boolean;

/**
 * The memory reads as accepted (within the scopes, when given), retrieval would not suppress it at
 * `nowMs` (validity, confidence, and an unconfirmed update that is not pinned: the same predicate
 * and threshold every recall uses, so a change while a request waits counts at the send boundary,
 * #4698 review), what a model reads of it (`memorySourceSha256`: its body, and a decision's reason)
 * is the version named by the digest, and the record still meets its placement's rule, when one is
 * given.
 */
export function memoryHoldsNow(
  vault: MemoryVaultStore,
  memoryId: MemoryId,
  bodySha256: string,
  scopes: readonly MemoryScope[] | undefined,
  nowMs: number,
  placement?: MemoryPlacementRule,
): boolean {
  const record = vault.getMemory(memoryId, scopes);
  if (record?.status !== "accepted" || memorySourceSha256(record) !== bodySha256) return false;
  if (isMemorySuppressed(record, nowMs, DEFAULT_STALE_CONFIDENCE_THRESHOLD).suppressed)
    return false;
  return placement === undefined || placement(record, nowMs);
}

/**
 * The memory still holds as it was rendered (#4698 review): the record holds now with the body it
 * was rendered from, and each earlier value the entry rendered still reads as that superseded
 * record. Only what was rendered is read, one record each, so the check is bounded by the entry
 * itself and never walks a lineage.
 */
export function renderedMemoryHolds(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[] | undefined,
  memoryId: MemoryId,
  version: MemoryRenderedVersion,
  nowMs: number,
  placement?: MemoryPlacementRule,
): boolean {
  if (!memoryHoldsNow(vault, memoryId, version.bodySha256, scopes, nowMs, placement)) return false;
  return version.earlier.every((value) => earlierValueHolds(vault, scopes, value));
}

/** An earlier value an entry rendered still reads as that superseded record, unchanged. */
export function earlierValueHolds(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[] | undefined,
  value: MemoryRenderedVersion["earlier"][number],
): boolean {
  const record = vault.getMemory(value.memoryId, scopes);
  return (
    record?.status === "superseded" &&
    !isCorrectedMemoryValue(record) &&
    memorySourceSha256(record) === value.bodySha256
  );
}

/** What retrieval rendered of one entry: the record's version and its rendered earlier values. */
export function renderedVersionOf(entry: {
  readonly bodySha256: string;
  readonly earlierValueVersions?: MemoryRenderedVersion["earlier"] | undefined;
}): MemoryRenderedVersion {
  return { bodySha256: entry.bodySha256, earlier: entry.earlierValueVersions ?? [] };
}
