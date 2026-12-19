// What a memory says when Keiko sends it to a model, and the one digest that names that version
// (#4698 review). Retrieval stamps the digest on what it rendered and every send boundary compares
// the record against it. The body, a delivered reason and the exact technical name used for
// admission are part of the version.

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

/** The version of the rendered memory, including any exact name used to admit it. */
export function memorySourceSha256(record: MemoryRecord): string {
  const text = memorySourceText(record);
  const technicalName = record.payload?.technicalName;
  if (technicalName === undefined) return sha256Hex(text);
  return sha256Hex(`\0technical-name\0${JSON.stringify([text, technicalName])}`);
}
