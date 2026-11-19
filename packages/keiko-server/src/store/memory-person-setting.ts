import type { DatabaseSync } from "node:sqlite";
import type { MemoryPersonSettingRecord } from "./types.js";

// #4214: the person's own memory switch, one row for the single local operator. Absent means the
// person never decided, which reads as on; the operator's central switch and the Chat's opt-out
// narrow it from outside this store.
const MEMORY_PERSON_SETTING_ID = "person";

export function readMemoryPersonSetting(db: DatabaseSync): MemoryPersonSettingRecord | undefined {
  const row = db
    .prepare("SELECT enabled FROM memory_person_setting WHERE id = ?")
    .get(MEMORY_PERSON_SETTING_ID) as { readonly enabled?: unknown } | undefined;
  if (row === undefined) return undefined;
  return row.enabled === 0 || row.enabled === 1 ? { enabled: row.enabled === 1 } : undefined;
}

export function writeMemoryPersonSetting(db: DatabaseSync, enabled: boolean): void {
  db.prepare(
    `INSERT INTO memory_person_setting (id, enabled) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`,
  ).run(MEMORY_PERSON_SETTING_ID, enabled ? 1 : 0);
}
