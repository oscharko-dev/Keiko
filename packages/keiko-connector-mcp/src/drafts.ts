import type { DatabaseSync } from "node:sqlite";
import {
  createConnectorDraftStore,
  jiraDraftDigest,
  type ConnectorDraftRecords,
  type ConnectorDraftStore,
  type StagedJiraDraft,
} from "@oscharko-dev/keiko-connectors";

function decode(value: unknown): StagedJiraDraft | undefined {
  if (typeof value !== "string") return undefined;
  const restored = JSON.parse(value) as StagedJiraDraft;
  if (restored.digest !== jiraDraftDigest(restored.items, restored.sourceBindings))
    throw new TypeError("The standalone draft digest does not match");
  return restored;
}

function records(db: DatabaseSync): ConnectorDraftRecords {
  const get = db.prepare("SELECT draft FROM connector_drafts WHERE id=?");
  const put = db.prepare(`INSERT INTO connector_drafts (id,draft) VALUES (?,?)
    ON CONFLICT(id) DO UPDATE SET draft=excluded.draft`);
  const remove = db.prepare("DELETE FROM connector_drafts WHERE id=?");
  const count = db.prepare("SELECT COUNT(*) AS held FROM connector_drafts");
  const rows = db.prepare("SELECT id,draft FROM connector_drafts");
  const values = (): StagedJiraDraft[] => rows.all().flatMap(({ draft }) => decode(draft) ?? []);
  return {
    get size(): number {
      return Number(count.get()?.held ?? 0);
    },
    get: (id) => decode(get.get(id)?.draft),
    set: (id, value): void => {
      put.run(id, JSON.stringify(value));
    },
    has: (id) => get.get(id) !== undefined,
    delete: (id) => remove.run(id).changes !== 0,
    values,
    [Symbol.iterator]: () =>
      values()
        .map((entry) => [entry.id, entry] as const)
        [Symbol.iterator](),
  };
}

function atomic<Args extends unknown[], Result>(
  db: DatabaseSync,
  operation: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args): Result => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation(...args);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  };
}

export function persistedDrafts(db: DatabaseSync): ConnectorDraftStore {
  const drafts = createConnectorDraftStore({ records: records(db) });
  // Reads can sweep expired records or renew a draft. Serialize them with appends across clients.
  return {
    ...drafts,
    append: atomic(db, drafts.append),
    get: atomic(db, drafts.get),
    peek: atomic(db, drafts.peek),
    latest: atomic(db, drafts.latest),
    complete: atomic(db, drafts.complete),
  };
}
