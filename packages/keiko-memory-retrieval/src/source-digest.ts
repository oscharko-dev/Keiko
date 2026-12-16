// What a memory says when Keiko sends it to a model, and the one digest that names that version
// (#4698 review). Retrieval stamps the digest on what it rendered and every send boundary compares
// the record against it, so a change to anything the model reads (the body, or a decision's
// reason) is a different version, and nothing else is.

import type { MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";

/**
 * A recalled memory's text: its body and, for a decision, the reason the person gave for it, so a
 * later conversation can answer why (#4697). The reason lives in the decision's structured payload.
 */
export function memorySourceText(record: MemoryRecord): string {
  if (record.type !== "decision" || record.payload?.kind !== "key-value") return record.body;
  const reason = record.payload.entries.find((entry) => entry.key === "reason")?.value.trim();
  return reason === undefined || reason.length === 0
    ? record.body
    : `${record.body} (reason: ${reason})`;
}

/** The SHA-256 of `memorySourceText`: the version of a memory as a model may receive it. */
export function memorySourceSha256(record: MemoryRecord): string {
  return sha256Hex(memorySourceText(record));
}
