// What a memory says when Keiko sends it to a model, and the one digest that names that version
// (#4698 review). Retrieval stamps the digest on what it rendered and every send boundary compares
// the record against it, so a change to anything the model reads (the body, or a decision's
// reason) is a different version, and nothing else is.

import type { MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";

/**
 * The substantive fields a recalled memory gives the model. A decision can also carry the reason
 * the person gave for it in its structured payload (#4697).
 */
export function memorySourceParts(record: MemoryRecord): readonly [body: string, reason?: string] {
  if (record.type !== "decision" || record.payload?.kind !== "key-value") return [record.body];
  const reason = record.payload.entries.find((entry) => entry.key === "reason")?.value.trim();
  return reason === undefined || reason.length === 0 ? [record.body] : [record.body, reason];
}

/** What a recalled memory says when rendered in the prompt. */
export function memorySourceText(record: MemoryRecord): string {
  const [body, reason] = memorySourceParts(record);
  return reason === undefined ? body : `${body} (reason: ${reason})`;
}

/** The SHA-256 of `memorySourceText`: the version of a memory as a model may receive it. */
export function memorySourceSha256(record: MemoryRecord): string {
  return sha256Hex(memorySourceText(record));
}
