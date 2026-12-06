import type { DatabaseSync } from "node:sqlite";
import { suppressPendingLearning } from "./chatMemoryLearning.js";
import { withImmediateTransaction } from "./transaction.js";
import type { MemoryPersonSettingRecord } from "./types.js";

export function readMemoryPersonSetting(db: DatabaseSync): MemoryPersonSettingRecord | undefined {
  const row = db.prepare("SELECT enabled FROM memory_person_setting WHERE id = 'person'").get();
  if (row === undefined) return undefined;
  if (row.enabled === 0 || row.enabled === 1) return { enabled: row.enabled === 1 };
  return { enabled: false, invalid: true };
}

export function writeMemoryPersonSetting(db: DatabaseSync, enabled: boolean): void {
  withImmediateTransaction(db, () => {
    db.prepare(
      `INSERT INTO memory_person_setting (id, enabled) VALUES ('person', ?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`,
    ).run(enabled ? 1 : 0);
    if (!enabled) suppressPendingLearning(db);
  });
}
