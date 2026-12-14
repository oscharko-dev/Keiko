// The one rule for memory text that may still reach a model (#4698 review). Memory text is read
// from the vault once and sent later: at a deferred first prompt, at each recall answer, and at
// every provider attempt a slow gateway retries. Each of those send boundaries asks the same two
// questions here, for Coding and for Chat alike: does the memory still hold as it was read, and do
// the values it replaced still read as they did?

import type { MemoryId, MemoryScope } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryRenderedVersion } from "@oscharko-dev/keiko-contracts/memory-workflow-port";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { earlierValues } from "./memory-lineage.js";

/**
 * The memory reads as accepted (within the scopes, when given), is valid at `nowMs`, and its body
 * is the one named by the digest.
 */
export function memoryHoldsNow(
  vault: MemoryVaultStore,
  memoryId: MemoryId,
  bodySha256: string,
  scopes: readonly MemoryScope[] | undefined,
  nowMs: number,
): boolean {
  const record = vault.getMemory(memoryId, scopes);
  if (record?.status !== "accepted" || sha256Hex(record.body) !== bodySha256) return false;
  const { validFrom, validUntil } = record.validity;
  return validFrom <= nowMs && (validUntil === undefined || validUntil > nowMs);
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
): boolean {
  if (!memoryHoldsNow(vault, memoryId, version.bodySha256, scopes, nowMs)) return false;
  return version.earlier.every((value) => {
    const record = vault.getMemory(value.memoryId, scopes);
    return record?.status === "superseded" && sha256Hex(record.body) === value.bodySha256;
  });
}

/**
 * A digest of every value this memory replaced, as it reads now (id, status and body digest), from
 * the one supersession walk the vault's lineage owns (`earlierValues`). Undefined when that walk
 * cannot name the whole lineage, so such a memory is never admitted.
 */
export function lineageDigest(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[] | undefined,
  memoryId: MemoryId,
): string | undefined {
  const record = vault.getMemory(memoryId, scopes);
  if (record === undefined) return undefined;
  const lineage = earlierValues(vault, record);
  if (!lineage.complete) return undefined;
  const parts = lineage.records.map(
    (value) => `${value.id}\u0000${value.status}\u0000${sha256Hex(value.body)}`,
  );
  parts.sort(byCodeUnit);
  parts.push(`cross-scope\u0000${String(lineage.crossScopeSkipped)}`);
  return sha256Hex(parts.join("\n"));
}

/** What a send boundary compares a memory against: its body and lineage as first read. */
export interface ReadMemoryVersion {
  readonly bodySha256: string;
  readonly lineage: string | undefined;
}

/** The memory's version as it reads now, or undefined when it does not read at all. */
export function readMemoryVersion(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[] | undefined,
  memoryId: MemoryId,
): ReadMemoryVersion | undefined {
  const record = vault.getMemory(memoryId, scopes);
  if (record === undefined) return undefined;
  return { bodySha256: sha256Hex(record.body), lineage: lineageDigest(vault, scopes, memoryId) };
}

/** The memory still holds and its replaced values read as they did when `read` was taken. */
export function memoryStillAsRead(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[] | undefined,
  memoryId: MemoryId,
  read: ReadMemoryVersion,
  nowMs: number,
): boolean {
  if (!memoryHoldsNow(vault, memoryId, read.bodySha256, scopes, nowMs)) return false;
  return read.lineage !== undefined && lineageDigest(vault, scopes, memoryId) === read.lineage;
}

// Code-unit order: the digest must not depend on a locale.
function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
