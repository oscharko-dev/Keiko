import type { MemoryRecord } from "@oscharko-dev/keiko-contracts/memory";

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
