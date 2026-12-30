import type { DatabaseSync } from "node:sqlite";
import {
  readOpenRecords,
  readRequestRecord,
  readRunRecord,
  writeRequestRecord,
  type AskHumanCommit,
  type AskHumanRequestRecord,
  type AskHumanRunRecord,
  type AskHumanStore,
} from "@oscharko-dev/keiko-ask-human";
import { withAskHumanTransaction } from "./database.js";

function conflicts(db: DatabaseSync, change: AskHumanCommit): boolean {
  if (change.run !== undefined) {
    const { surface, runId } = change.run.next;
    const run = db
      .prepare("SELECT revision FROM runs WHERE surface = ? AND run_id = ?")
      .get(surface, runId);
    if (run?.revision !== change.run.expectedRevision) return true;
  }
  const revision = db.prepare("SELECT revision FROM requests WHERE id = ?");
  return change.requests.some(
    ({ expectedRevision, next }) => revision.get(next.requestId)?.revision !== expectedRevision,
  );
}

function writeRun(db: DatabaseSync, run: AskHumanRunRecord): void {
  db.prepare(
    `
    INSERT INTO runs (surface, run_id, revision, record) VALUES (?, ?, ?, ?)
    ON CONFLICT (surface, run_id) DO UPDATE SET revision = excluded.revision, record = excluded.record
  `,
  ).run(run.surface, run.runId, run.revision, JSON.stringify(run));
}

function writeRequests(db: DatabaseSync, writes: AskHumanCommit["requests"]): void {
  const statement = db.prepare(`
    INSERT INTO requests (id, surface, run_id, revision, settled, repeat_digest, record)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, settled = excluded.settled,
      repeat_digest = excluded.repeat_digest, record = excluded.record
  `);
  for (const { next } of writes) {
    statement.run(...writeRequestRecord(next));
  }
}

function storeCall<T>(work: () => T): Promise<T> {
  return Promise.resolve().then(work);
}

export function createSqliteAskHumanStore(db: DatabaseSync): AskHumanStore {
  return {
    readRun: ({ surface, runId }): Promise<AskHumanRunRecord | undefined> =>
      storeCall(() =>
        readRunRecord(
          db.prepare("SELECT * FROM runs WHERE surface = ? AND run_id = ?").get(surface, runId),
        ),
      ),
    readRequest: (id): Promise<AskHumanRequestRecord | undefined> =>
      storeCall(() => readRequestRecord(db.prepare("SELECT * FROM requests WHERE id = ?").get(id))),
    findSettled: ({ surface, runId }, repeatDigest): Promise<AskHumanRequestRecord | undefined> =>
      storeCall(() =>
        readRequestRecord(
          db
            .prepare(
              `
        SELECT * FROM requests WHERE surface = ? AND run_id = ? AND repeat_digest = ? AND settled = 1
        ORDER BY sequence DESC LIMIT 1
      `,
            )
            .get(surface, runId, repeatDigest),
        ),
      ),
    listOpen: (surface): Promise<readonly AskHumanRequestRecord[]> =>
      storeCall(() =>
        readOpenRecords(
          db
            .prepare("SELECT * FROM requests WHERE surface = ? AND settled = 0 ORDER BY sequence")
            .all(surface),
        ),
      ),
    commit: (change): Promise<"committed" | "conflict"> =>
      storeCall(() =>
        withAskHumanTransaction(db, () => {
          if (conflicts(db, change)) return "conflict";
          if (change.run !== undefined) writeRun(db, change.run.next);
          writeRequests(db, change.requests);
          return "committed";
        }),
      ),
  };
}
