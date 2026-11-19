import type { DatabaseSync } from "node:sqlite";
import type { MemoryPersonSettingRecord } from "./types.js";

// #4214: the person's own memory switch, one row for the single local operator. Absent means the
// person never decided, which reads as on; an unreadable value reads as off; the operator's central switch and the Chat's opt-out
// narrow it from outside this store.
const MEMORY_PERSON_SETTING_ID = "person";

export function readMemoryPersonSetting(db: DatabaseSync): MemoryPersonSettingRecord | undefined {
  const row = db
    .prepare("SELECT enabled FROM memory_person_setting WHERE id = ?")
    .get(MEMORY_PERSON_SETTING_ID) as { readonly enabled?: unknown } | undefined;
  if (row === undefined) return undefined;
  if (row.enabled === 0 || row.enabled === 1) return { enabled: row.enabled === 1 };
  // A row that holds anything else is never read as "on": it counts as off and says so (#4214).
  return { enabled: false, invalid: true };
}

export function writeMemoryPersonSetting(db: DatabaseSync, enabled: boolean): void {
  db.prepare(
    `INSERT INTO memory_person_setting (id, enabled) VALUES (?, ?)
     ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`,
  ).run(MEMORY_PERSON_SETTING_ID, enabled ? 1 : 0);
}
