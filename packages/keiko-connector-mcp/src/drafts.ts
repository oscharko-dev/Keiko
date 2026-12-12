import type { DatabaseSync } from "node:sqlite";
import { connectorTransaction } from "@oscharko-dev/keiko-connector-runtime/journal";
import {
  createConnectorDraftStore,
  jiraDraftDigest,
  type ConnectorDraftMetadata,
  type ConnectorDraftRecords,
  type ConnectorDraftStore,
  type StagedJiraDraft,
} from "@oscharko-dev/keiko-connectors";

function decode(id: string, owner: string, value: unknown): StagedJiraDraft | undefined {
  if (typeof value !== "string") return undefined;
  const restored = JSON.parse(value) as StagedJiraDraft;
  if (restored.id !== id || restored.owner !== owner)
    throw new TypeError("The standalone draft identity does not match");
  if (restored.digest !== jiraDraftDigest(restored.items, restored.sourceBindings))
    throw new TypeError("The standalone draft digest does not match");
  return restored;
}

function records(db: DatabaseSync): ConnectorDraftRecords {
  const get = db.prepare("SELECT draft FROM connector_drafts WHERE id=? AND owner=?");
  const put = db.prepare(`INSERT INTO connector_drafts(id,owner,bytes,last_used_at,digest,draft)
    VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
    bytes=excluded.bytes,last_used_at=excluded.last_used_at,digest=excluded.digest,draft=excluded.draft`);
  const remove = db.prepare("DELETE FROM connector_drafts WHERE id=?");
  const count = db.prepare("SELECT COUNT(*) AS held FROM connector_drafts");
  const rows = db.prepare(`SELECT id,owner,bytes,last_used_at AS lastUsedAt,digest
    FROM connector_drafts ORDER BY rowid`);
  const completed = db.prepare(
    "SELECT completed_digest AS digest FROM connector_drafts WHERE id=?",
  );
  const settle = db.prepare(
    "UPDATE connector_drafts SET completed_digest=? WHERE id=? AND digest=?",
  );
  return {
    get size(): number {
      return Number(count.get()?.held ?? 0);
    },
    get: (id, owner) => decode(id, owner, get.get(id, owner)?.draft),
    set: (id, value): void => {
      put.run(id, value.owner, value.bytes, value.lastUsedAt, value.digest, JSON.stringify(value));
    },
    delete: (id) => remove.run(id).changes !== 0,
    metadata: () => rows.all() as unknown as readonly ConnectorDraftMetadata[],
    completedDigest: (id): string | undefined => {
      const digest = completed.get(id)?.digest;
      return typeof digest === "string" ? digest : undefined;
    },
    settle: (id, digest): void => {
      settle.run(digest, id, digest);
    },
  };
}

function atomic<Args extends unknown[], Result>(
  db: DatabaseSync,
  operation: (...args: Args) => Result,
): (...args: Args) => Result {
  return (...args): Result => connectorTransaction(db, () => operation(...args));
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
    open: atomic(db, drafts.open),
    discard: atomic(db, drafts.discard),
  };
}
