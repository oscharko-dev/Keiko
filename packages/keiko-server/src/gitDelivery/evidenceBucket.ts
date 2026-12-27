// One evidence document per UTC date bucket, bounded to its most recent records. Shared by the
// mutation and the sync evidence ledger, which differ in their record shape and how they read it back.

import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";

export interface EvidenceBucketShape<TRecord> {
  readonly schemaVersion: string;
  // Reads an existing document; throws on corruption so the artifact is never overwritten.
  readonly parse: (json: string | undefined) => readonly TRecord[];
  readonly cap: number;
}

export function appendEvidenceRecord<TRecord>(
  store: EvidenceStore,
  runId: string,
  record: TRecord,
  shape: EvidenceBucketShape<TRecord>,
): void {
  const append = (existingJson: string | undefined): string => {
    const records = [...shape.parse(existingJson), record];
    const over = shape.cap > 0 && records.length > shape.cap;
    return JSON.stringify({
      schemaVersion: shape.schemaVersion,
      records: over ? records.slice(records.length - shape.cap) : records,
    });
  };
  if (store.update !== undefined) {
    store.update(runId, append);
    return;
  }
  store.put(runId, append(store.get(runId)));
}
