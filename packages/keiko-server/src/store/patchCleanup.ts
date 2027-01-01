import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import type { ApplyDeps } from "@oscharko-dev/keiko-tools";
import { afterCommit, withImmediateTransaction } from "./transaction.js";

type Store = NonNullable<ApplyDeps["cleanupStore"]>;
type Receipt = ReturnType<Store["pending"]>[number];

type Journal = NonNullable<Store["windows"]>;
type Intent = Parameters<Journal["run"]>[0][number];
type Row = Record<string, SQLOutputValue>;

function field(row: Row, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw new Error("invalid patch cleanup field");
  return value;
}

function integer(row: Row, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    throw new Error("invalid patch cleanup length");
  return value;
}

// All ten values are written and read in the same closed order. This checksum detects
// damage. Deletion authority also requires the recorded live identities and bytes.
function values(item: Intent): readonly (string | number)[] {
  return [
    item.token,
    item.scope,
    item.root,
    item.target,
    item.writePid,
    item.identityDigest,
    item.pairDigest,
    item.byteCount,
    item.otherByteCount,
  ];
}
function checksum(item: Intent): string {
  return sha256Hex(JSON.stringify(values(item)));
}

function readIntent(db: DatabaseSync, token: string): { item: Intent; valid: boolean } | undefined {
  const row = db
    .prepare("SELECT * FROM coding_patch_cleanup_intents WHERE cleanup_id=?")
    .get(token);
  if (!row) return undefined;
  const item: Intent = {
    token,
    scope: field(row, "scope"),
    root: field(row, "workspace_root"),
    target: field(row, "target"),
    writePid: integer(row, "write_pid"),
    identityDigest: field(row, "identity_digest"),
    pairDigest: field(row, "pair_digest"),
    byteCount: integer(row, "byte_count"),
    otherByteCount: integer(row, "other_byte_count"),
  };
  return { item, valid: row.checksum === checksum(item) };
}

function readReceipt(db: DatabaseSync, token: string): Receipt | undefined {
  const row = db
    .prepare(
      "SELECT scope,identity_digest,content_digest FROM coding_patch_cleanup WHERE cleanup_id=?",
    )
    .get(token);
  if (!row) return undefined;
  return {
    token,
    scope: field(row, "scope"),
    identityDigest: field(row, "identity_digest"),
    contentDigest: field(row, "content_digest"),
  };
}

function forget(db: DatabaseSync, token: string): void {
  db.prepare("DELETE FROM coding_patch_cleanup WHERE cleanup_id=?").run(token);
  db.prepare("DELETE FROM coding_patch_cleanup_intents WHERE cleanup_id=?").run(token);
}

function requireDurability(db: DatabaseSync): void {
  if (db.isTransaction) throw new Error("patch recovery requires its own transaction");
  const journal = db.prepare("PRAGMA main.journal_mode").get()?.journal_mode;
  if (journal === "off" || (journal === "memory" && db.location() !== null))
    throw new Error("patch recovery requires a durable journal");
  if (!synchronousJournal(db)) db.exec("PRAGMA main.synchronous=FULL");
  if (!synchronousJournal(db)) throw new Error("patch recovery requires a flushed journal");
}

function synchronousJournal(db: DatabaseSync): boolean {
  const level = db.prepare("PRAGMA main.synchronous").get()?.synchronous;
  return level === 2 || level === 3;
}

function reserve(db: DatabaseSync, records: readonly Intent[]): void {
  requireDurability(db);
  withImmediateTransaction(db, () => {
    const insert = db.prepare(`INSERT INTO coding_patch_cleanup_intents
 (cleanup_id,scope,workspace_root,target,write_pid,identity_digest,pair_digest,byte_count,other_byte_count,checksum)
 VALUES(?,?,?,?,?,?,?,?,?,?)`);
    for (const record of records) insert.run(...values(record), checksum(record));
  });
}

function requireReserved(db: DatabaseSync, records: readonly Intent[]): void {
  for (const record of records) {
    const row = readIntent(db, record.token);
    if (!row?.valid || checksum(row.item) !== checksum(record))
      throw new Error("patch staging reservation lost");
  }
}

// A refused publication can leave a new file in place beside its original, and the person is told
// that the original is kept. Its record must never prove a publication later.
function revokeProof(db: DatabaseSync, records: readonly Intent[]): void {
  const update = db.prepare(
    "UPDATE coding_patch_cleanup_intents SET pair_digest=?,checksum=? WHERE cleanup_id=?",
  );
  for (const record of records) {
    if (record.writePid !== 0) continue;
    const revoked = { ...record, pairDigest: sha256Hex("refused publication") };
    update.run(revoked.pairDigest, checksum(revoked), record.token);
  }
}

function claimRecords(
  db: DatabaseSync,
  scope: Parameters<Journal["claim"]>[0],
  visit: Parameters<Journal["claim"]>[1],
  workspaceRoot: Parameters<Journal["claim"]>[2],
): void {
  const rows = db
    .prepare(
      `SELECT cleanup_id FROM coding_patch_cleanup_intents
       WHERE (? IS NULL OR scope=?) AND (? IS NULL OR workspace_root=?) ORDER BY write_pid, rowid`,
    )
    .all(scope ?? null, scope ?? null, workspaceRoot ?? null, workspaceRoot ?? null);
  if (!rows.length) return;
  requireDurability(db);
  for (const row of rows)
    withImmediateTransaction(db, () => {
      const token = field(row, "cleanup_id");
      const found = readIntent(db, token);
      if (!found || (scope !== undefined && found.item.scope !== scope)) return;
      if (workspaceRoot !== undefined && found.item.root !== workspaceRoot) return;
      if (visit(found.item, found.valid, readReceipt(db, token))) forget(db, token);
    });
}

// A failed outer COMMIT also rolled back the revocation savepoint. Reclaim
// only surviving, unchanged reservations under a fresh durable write lock.
function retryRevocation(db: DatabaseSync, records: readonly Intent[]): void {
  requireDurability(db);
  withImmediateTransaction(db, () => {
    const surviving = records.filter((record) => {
      if (record.writePid !== 0) return false;
      const row = readIntent(db, record.token);
      return row?.valid === true && checksum(row.item) === checksum(record);
    });
    revokeProof(db, surviving);
  });
}

function reportRevocationFailure(
  report: ((error: unknown) => void) | undefined,
  failure: unknown,
  refusal: unknown,
): void {
  try {
    report?.(failure);
  } catch {
    // The publication refusal keeps precedence over a reporter that fails.
    throw refusal;
  }
}

function claimAfterCommit(db: DatabaseSync, effect: () => void): void {
  afterCommit(db, () => {
    // Publication is durable. Reacquire the same cleanup claim before unlinking.
    withImmediateTransaction(db, effect);
  });
}

function windowsJournal(db: DatabaseSync): Journal {
  return {
    run(records, publish, revocationFailed): void {
      // A competing startup can claim a just-flushed reservation. Recheck all of
      // them before any link and serialize until publication or rollback has settled.
      reserve(db, records);
      let refused: { readonly error: unknown } | undefined;
      let unrevoked: { readonly error: unknown } | undefined;
      try {
        withImmediateTransaction(db, () => {
          requireReserved(db, records);
          try {
            publish((effect): void => {
              claimAfterCommit(db, effect);
            });
          } catch (error) {
            // Kept outside the transaction: a commit that fails must not replace it.
            refused = { error };
            // In a savepoint of its own: what the refused publication recorded still commits.
            try {
              withImmediateTransaction(db, () => {
                revokeProof(db, records);
              });
            } catch (error_) {
              unrevoked = { error: error_ };
            }
            return { ok: false, error } as const;
          }
          return { ok: true } as const;
        });
      } catch (error) {
        if (refused === undefined) throw error;
        try {
          retryRevocation(db, records);
          unrevoked ??= { error };
        } catch (retryError) {
          unrevoked ??= { error: retryError };
        }
      }
      if (unrevoked !== undefined)
        reportRevocationFailure(revocationFailed, unrevoked.error, refused?.error);
      // Preserve the receipt of a refused edit, including the result of its rollback.
      if (refused !== undefined) throw refused.error;
    },
    legacy(scope, visit): void {
      const row = db.prepare("SELECT 1 FROM coding_patch_cleanup WHERE scope=?").get(scope);
      if (!row) return;
      requireDurability(db);
      withImmediateTransaction(db, visit);
    },
    claim(scope, visit, workspaceRoot): void {
      claimRecords(db, scope, visit, workspaceRoot);
    },
  };
}

// Private locators never enter digest-only receipt queries. Owned pairs are claimed
// above and a damaged intent can never fall through to the legacy removal path.
export function createPatchCleanupStore(db: DatabaseSync): Store {
  return {
    windows: windowsJournal(db),
    remember(batch): void {
      withImmediateTransaction(db, () => {
        const insert = db.prepare(
          "INSERT INTO coding_patch_cleanup (cleanup_id,scope,identity_digest,content_digest) VALUES (?,?,?,?)",
        );
        for (const item of batch)
          insert.run(item.token, item.scope, item.identityDigest, item.contentDigest);
      });
    },
    pending(scope): readonly Receipt[] {
      const page = db
        .prepare(
          `SELECT cleanup_id AS token, identity_digest, content_digest FROM coding_patch_cleanup c WHERE scope = ?
           AND NOT EXISTS (SELECT 1 FROM coding_patch_cleanup_intents i WHERE i.cleanup_id = c.cleanup_id)
           ORDER BY position LIMIT 65`,
        )
        .all(scope)
        .map(({ token, identity_digest: identityDigest, content_digest: contentDigest }) => {
          if (
            typeof token !== "string" ||
            typeof identityDigest !== "string" ||
            typeof contentDigest !== "string"
          )
            throw new Error("invalid patch cleanup record");
          return { token, scope, identityDigest, contentDigest };
        });
      if (page.length <= 64) return page;
      // Rotate a full page to the tail before the filesystem work. Even a crash with a
      // permanently locked first page cannot hide a later committed original indefinitely.
      page.pop();
      withImmediateTransaction(db, () => {
        const rotate = db.prepare(
          "UPDATE coding_patch_cleanup SET position = (SELECT MAX(position) + 1 FROM coding_patch_cleanup) WHERE cleanup_id = ?",
        );
        for (const item of page) rotate.run(item.token);
      });
      return page;
    },
    forget(tokens): void {
      withImmediateTransaction(db, () => {
        for (const token of tokens) forget(db, token);
      });
    },
  };
}
