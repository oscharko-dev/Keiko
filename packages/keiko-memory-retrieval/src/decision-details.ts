import type { MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";

const DECISION_DETAIL_KEYS: ReadonlySet<string> = new Set(["reason", "comparison"]);

/**
 * Keeps only the stored decision details the caller may recall with this record. A record learned
 * before its details were classified may carry a reason more sensitive than its own label, so a
 * caller that does not judge details recalls none of them.
 */
export function withRecallableDetails(
  record: MemoryRecord,
  recallable: ((record: MemoryRecord, detail: string) => boolean) | undefined,
): MemoryRecord {
  const { payload } = record;
  if (payload?.kind !== "key-value") return record;
  const entries = payload.entries.filter(
    ({ key, value }) => !DECISION_DETAIL_KEYS.has(key) || (recallable?.(record, value) ?? false),
  );
  return entries.length === payload.entries.length
    ? record
    : { ...record, payload: { ...payload, entries } };
}

export function decisionDetailOf(record: MemoryRecord, detail: "reason" | "comparison"): string {
  const { payload } = record;
  if (
    record.type !== "decision" ||
    record.provenance.sourceKind !== "system-default" ||
    payload?.kind !== "key-value"
  )
    return "";
  if (!payload.entries.some(({ key, value }) => key === "decision" && value === record.body))
    return "";
  const value = payload.entries.find(({ key }) => key === detail)?.value.trim();
  return value === undefined || value.length === 0 || record.body.includes(value) ? "" : value;
}
