// Capsule store runtime. Opens a node:sqlite database, sets durability/correctness pragmas
// (WAL journal + NORMAL synchronous + foreign_keys), applies the #265 DDL via the migration
// runner, and quarantines partial-write / wrong-schema files to `.corrupt.<iso>`.
//
// Foundry-IQ invariants enforced here:
//   * PRAGMA foreign_keys=ON before any insert so capsule_id NOT NULL cascades and the
//     composite (capsule_id, source/document/chunk) FKs cannot be silently bypassed.
//   * Mirroring keiko-server's #62 pattern, a structurally corrupt file is renamed aside
//     (preserving sidecars) rather than reformatted in place — operators recover the file
//     by hand if it was actually data.
//
// Crash-safe write tradeoffs documented inline next to each PRAGMA call.

import { randomUUID } from "node:crypto";
import { existsSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { KnowledgeCapsuleMigration } from "@oscharko-dev/keiko-contracts";
import {
  KNOWLEDGE_CAPSULE_MIGRATIONS,
  KNOWLEDGE_CAPSULE_TABLES,
  KNOWLEDGE_CAPSULE_V1_TABLES,
  LOCAL_KNOWLEDGE_DB_SCHEMA_VERSION,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-schema";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
// Shared fs-hardening owner [GEN-MAINT-COUPLING-005]: the single 0o700/0o600 hardening pair.
import {
  assertSqliteStatePath,
  chmodIfPresent,
  ensureDirHardened,
  FILE_MODE,
} from "@oscharko-dev/keiko-security/fs-hardening";
import {
  duringDataCheck,
  duringDataUpgrade,
} from "@oscharko-dev/keiko-security/data-upgrade-notice";
import { atomicPublishRename } from "@oscharko-dev/keiko-security/fs-atomic-rename";
// Shared SQLite corruption classifier [GEN-DUP-SEMANTIC-019]: the pure classification vocabulary. The
// KnowledgeStoreError-unwrap hook (see unwrapKnowledgeStoreError) resolves the sealed cause underneath.
import {
  SqliteQuickCheckError,
  errorRecord as sharedErrorRecord,
  isSqliteCorruptionError as sharedIsSqliteCorruptionError,
} from "@oscharko-dev/keiko-security/sqlite-corruption";

import { KnowledgeStoreError } from "./errors.js";
import { rollBackFailedTransaction } from "./transaction.js";
import {
  emitKnowledgeLogEvent,
  knowledgeErrorKind,
  type KnowledgeLogSink,
} from "./knowledge-log.js";
import {
  createEncryptedContentCipher,
  PLAINTEXT_CONTENT_CIPHER,
  type StoreContentCipher,
} from "./store-content-cipher.js";
import { repairSearchModelRecords } from "./embedding-migration-repair.js";
import { applyStoreContentEncryption } from "./store-content-encryption.js";
import type { VectorIndexOptions } from "./retrieval/vector-index.js";

const KNOWLEDGE_STORE_QUARANTINED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "knowledge.store.quarantined",
  category: "diagnostic",
  owner: "keiko-local-knowledge",
  emitter: "store.logStoreQuarantine",
  fields: {
    reopenState: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["reopened", "failed"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["knowledge-store-corruption", "knowledge-store-reopen"],
  proofIds: ["knowledge.store.quarantined.recovery"],
  releaseImpact: "patch",
});

const KNOWLEDGE_STORE_ENCRYPTION_REJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "knowledge.store.encryption-rejected",
  category: "diagnostic",
  owner: "keiko-local-knowledge",
  emitter: "store.openKnowledgeStore",
  fields: {
    protectionMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["plaintext-local-file-permissions", "encrypted-key-provider"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["knowledge-store-encryption"],
  proofIds: ["knowledge.store.encryption-rejected.mode"],
  releaseImpact: "patch",
});

export interface OpenKnowledgeStoreOptions {
  readonly dbPath: string;
  readonly clock?: () => number;
  readonly protection?: KnowledgeStoreProtectionOptions;
  readonly vectorIndex?: VectorIndexOptions;
  // Optional content-free activity log. Store recovery is otherwise SILENT: a corrupt database
  // is renamed aside and a fresh empty one takes its place, and the only trace is a diagnostic
  // sidecar nobody thinks to look for until after the missing capsules are noticed. Absent →
  // nothing is written. The database path never reaches a field here.
  readonly logSink?: KnowledgeLogSink;
}

export interface KnowledgeStoreKeyProviderContext {
  readonly dbPath: string;
  readonly schemaVersion: number;
}

export interface KnowledgeStoreKeyProvider {
  readonly providerId: string;
  readonly resolveKey: (context: KnowledgeStoreKeyProviderContext) => Uint8Array;
}

export interface KnowledgeStoreProtectionOptions {
  readonly mode?: "plaintext-local-file-permissions" | "encrypted-key-provider";
  readonly keyProvider?: KnowledgeStoreKeyProvider;
}

// `_internal.db` is exposed so the lifecycle helpers in this package can issue prepared
// statements without re-exporting `node:sqlite` types from the barrel. The underscore
// prefix and the package-internal layout signal that consumers outside this package must
// NOT reach in — they should use the CRUD functions from index.ts.
export interface KnowledgeStore {
  readonly close: () => void;
  readonly _internal: {
    readonly db: DatabaseSync;
    readonly now: () => number;
    readonly logSink?: KnowledgeLogSink | undefined;
    // The store-boundary cipher for reconstructive content columns (ADR-0047). The identity cipher
    // in plaintext mode, an AES-256-GCM cipher when a key provider is supplied. The row layer
    // threads it through every content read/write; no other module touches crypto.
    readonly contentCipher: StoreContentCipher;
  };
}

interface VersionRow {
  readonly user_version: number;
}

interface NameRow {
  readonly name: string;
}

function defaultClock(): number {
  return Date.now();
}

// Concurrent writers (indexing write + grounded-ask audit INSERT) must wait for the writer
// lock instead of failing immediately with SQLITE_BUSY → HTTP 500. 5_000ms matches the
// keiko-server UI DB constant (packages/keiko-server/src/store/db.ts, issue #639) and is
// the conservative default for the local single-writer desktop pattern.
export const LK_STORE_BUSY_TIMEOUT_MS = 5_000;

function applyDurabilityPragmas(db: DatabaseSync): void {
  // WAL: crash-safe single-writer; readers do not block the writer. Right tradeoff for
  // the indexing+retrieval mix the local-knowledge layer will see.
  db.exec("PRAGMA journal_mode = WAL");
  // synchronous=NORMAL: fsyncs on commit boundaries but skips the fsync between WAL
  // appends. Standard durability/latency choice for embedded apps where the user controls
  // the host process. keiko-server's own store (store/db.ts) does not set this pragma and
  // relies on SQLite's compiled-in FULL default instead -- that is a separate, deliberately
  // more conservative choice for the primary UI store, not parity with this one.
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`PRAGMA busy_timeout = ${String(LK_STORE_BUSY_TIMEOUT_MS)}`);
}

// Resolves the store-boundary content cipher from the protection options. Plaintext (identity cipher)
// is the default: a store opened without a key provider behaves exactly as before. Encryption is
// requested by `encrypted-key-provider` mode or by supplying a keyProvider; the provider's 32-byte key
// (resolved for this dbPath + schema version) binds an AES-256-GCM cipher (ADR-0047 D1/D2).
function resolveContentCipher(
  opts: OpenKnowledgeStoreOptions,
  schemaVersion: number,
): StoreContentCipher {
  const protection = opts.protection;
  if (protection === undefined) return PLAINTEXT_CONTENT_CIPHER;
  const encryptionRequested =
    protection.mode === "encrypted-key-provider" || protection.keyProvider !== undefined;
  if (!encryptionRequested) return PLAINTEXT_CONTENT_CIPHER;
  const provider = protection.keyProvider;
  if (provider === undefined) {
    throw new KnowledgeStoreError(
      "encrypted-key-provider protection requires a keyProvider to resolve the store key",
    );
  }
  const key = provider.resolveKey({ dbPath: opts.dbPath, schemaVersion });
  return createEncryptedContentCipher(key);
}

function currentUserVersion(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as VersionRow | undefined;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

function setUserVersion(db: DatabaseSync, version: number): void {
  // user_version is not parameterisable. The value here is an integer constant from the
  // contracts package's migration manifest, never caller input.
  db.exec(`PRAGMA user_version = ${String(version)}`);
}

interface MigrationGroup {
  readonly foreignKeysSuspended: boolean;
  readonly migrations: readonly KnowledgeCapsuleMigration[];
}

// Consecutive pending migrations that share the same `requiresForeignKeysSuspended` flag (KEIKO-
// 0371) apply together in one transaction. With no opted-in migration pending, this produces
// exactly one "not suspended" group holding every pending migration — byte-identical to the single
// shared transaction every migration used before the flag existed.
function groupPendingMigrations(
  pending: readonly KnowledgeCapsuleMigration[],
): readonly MigrationGroup[] {
  const groups: MigrationGroup[] = [];
  for (const migration of pending) {
    const foreignKeysSuspended = migration.requiresForeignKeysSuspended === true;
    const current = groups.at(-1);
    if (current?.foreignKeysSuspended === foreignKeysSuspended) {
      groups[groups.length - 1] = {
        foreignKeysSuspended,
        migrations: [...current.migrations, migration],
      };
    } else {
      groups.push({ foreignKeysSuspended, migrations: [migration] });
    }
  }
  return groups;
}

function applyMigrationStatements(
  db: DatabaseSync,
  migrations: readonly KnowledgeCapsuleMigration[],
): void {
  for (const migration of migrations) {
    for (const statement of migration.up) {
      db.exec(statement);
    }
    setUserVersion(db, migration.version);
  }
}

// The path every migration used before KEIKO-0371: one shared transaction, foreign keys enforced
// throughout (applyDurabilityPragmas already turned them on before runMigrations ever runs). A
// migration that does not set `requiresForeignKeysSuspended` still runs exactly this way.
function applyStandardMigrationGroup(
  db: DatabaseSync,
  migrations: readonly KnowledgeCapsuleMigration[],
): void {
  db.exec("BEGIN");
  try {
    applyMigrationStatements(db, migrations);
    db.exec("COMMIT");
  } catch (error) {
    rollBackFailedTransaction(db);
    throw error;
  }
}

interface ForeignKeyViolationRow {
  readonly table: string;
}

// `PRAGMA foreign_key_check` never throws by itself — it returns one row per violation found
// anywhere in the database (empty when clean) — so a suspended-enforcement rebuild must query it
// explicitly and fail closed itself rather than trust silence.
function assertNoForeignKeyViolations(db: DatabaseSync): void {
  const violations = db
    .prepare("PRAGMA foreign_key_check")
    .all() as unknown as ForeignKeyViolationRow[];
  if (violations.length === 0) return;
  const tables = [...new Set(violations.map((row) => row.table))]
    .sort((a, b) => a.localeCompare(b))
    .join(", ");
  throw new KnowledgeStoreError(
    `Foreign key check found ${String(violations.length)} violation(s) in [${tables}] after a ` +
      "foreign-keys-suspended migration rebuild; rolling back rather than committing orphaned rows.",
  );
}

// The KEIKO-0371 path: a migration whose `up` DROPs a table that other tables reference with `ON
// DELETE CASCADE` must not run with foreign keys on, or the DROP cascades and silently deletes
// every dependent row (SQLite fires FK actions for DROP TABLE exactly like a real DELETE).
// `PRAGMA foreign_keys` is a documented no-op once a transaction is open, so it is toggled here,
// before BEGIN and after COMMIT/ROLLBACK — never inside the transaction. `PRAGMA foreign_key_check`
// runs before COMMIT so a row the rebuild would orphan aborts the migration instead of corrupting
// the store; the `finally` guarantees enforcement is back on for every later migration group and
// for the runtime, whether this group succeeded or failed.
function applySuspendedForeignKeyMigrationGroup(
  db: DatabaseSync,
  migrations: readonly KnowledgeCapsuleMigration[],
): void {
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN");
    try {
      applyMigrationStatements(db, migrations);
      assertNoForeignKeyViolations(db);
      db.exec("COMMIT");
    } catch (error) {
      rollBackFailedTransaction(db);
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function applyMigrationGroup(db: DatabaseSync, group: MigrationGroup): void {
  if (group.foreignKeysSuspended) {
    applySuspendedForeignKeyMigrationGroup(db, group.migrations);
  } else {
    applyStandardMigrationGroup(db, group.migrations);
  }
}

const KNOWLEDGE_STORE_MIGRATED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "knowledge.store.migrated",
  category: "diagnostic",
  owner: "keiko-local-knowledge",
  emitter: "store.runMigrations",
  fields: {
    fromVersion: { type: "integer", dataClass: "count", required: true },
    toVersion: { type: "integer", dataClass: "count", required: true },
    vectorIndexBuilt: { type: "boolean", dataClass: "closed-enum", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["knowledge-store-migration"],
  proofIds: ["knowledge.store.migrated.upgrade"],
  releaseImpact: "patch",
});

function runMigrations(db: DatabaseSync, logSink?: KnowledgeLogSink): void {
  const start = currentUserVersion(db);
  if (start > LOCAL_KNOWLEDGE_DB_SCHEMA_VERSION) {
    throw new KnowledgeStoreError(
      `Knowledge-capsule schema version ${String(start)} is newer than this binary supports (${String(
        LOCAL_KNOWLEDGE_DB_SCHEMA_VERSION,
      )})`,
    );
  }
  const pending = KNOWLEDGE_CAPSULE_MIGRATIONS.filter((m) => m.version > start);
  if (pending.length === 0) return;
  const started = performance.now();
  try {
    const upgrade = (): void => {
      for (const group of groupPendingMigrations(pending)) {
        applyMigrationGroup(db, group);
      }
    };
    if (start > 0) duringDataUpgrade(upgrade);
    else upgrade();
  } catch (error) {
    throw new KnowledgeStoreError(
      `Failed to apply knowledge-capsule migration (start=${String(start)})`,
      { cause: error },
    );
  }
  // Only an existing store has data to upgrade. Include the commit time of every pending group.
  if (start > 0) {
    emitKnowledgeLogEvent(
      logSink,
      activityLogEvent(
        KNOWLEDGE_STORE_MIGRATED_OPERATION,
        {
          level: "info",
          correlationId: randomUUID(),
          durationMs: Math.round(performance.now() - started),
        },
        {
          fromVersion: start,
          toVersion: LOCAL_KNOWLEDGE_DB_SCHEMA_VERSION,
          vectorIndexBuilt: start < 36,
        },
      ),
    );
  }
}

function listExistingTables(db: DatabaseSync): readonly string[] {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  return rows.map((row) => (row as unknown as NameRow).name);
}

function hasAnyUserContent(db: DatabaseSync): boolean {
  // Non-empty sqlite_master OR non-zero user_version → the file is "in use" by something.
  // Either means: don't silently overwrite; quarantine and start fresh.
  const tables = listExistingTables(db);
  const userTables = tables.filter((n) => !n.startsWith("sqlite_"));
  if (userTables.length > 0) return true;
  return currentUserVersion(db) !== 0;
}

function expectedV1TablesPresent(db: DatabaseSync): boolean {
  // Only checks the v1 table set (pre-migration). Used before runMigrations so that a v1
  // database with a valid pre-v2 schema is not quarantined as corrupt.
  const present = new Set(listExistingTables(db));
  for (const expected of KNOWLEDGE_CAPSULE_V1_TABLES) {
    if (!present.has(expected)) return false;
  }
  return true;
}

function expectedTablesPresent(db: DatabaseSync): boolean {
  const present = new Set(listExistingTables(db));
  for (const expected of KNOWLEDGE_CAPSULE_TABLES) {
    if (!present.has(expected)) return false;
  }
  return true;
}

type OpenAttempt =
  | { readonly status: "ok"; readonly db: DatabaseSync }
  | { readonly status: "corrupt"; readonly cause: unknown }
  | { readonly status: "error"; readonly cause: unknown };

// Unwrap hook for the shared classifier: peel every KnowledgeStoreError layer that carries a cause so
// the sealed SQLite error underneath is classified rather than the wrapper. Recursive to match the
// previous local sqliteErrorLike, which stripped nested wrappers to the innermost cause.
function unwrapKnowledgeStoreError(error: unknown): unknown {
  return error instanceof KnowledgeStoreError && error.cause !== undefined
    ? unwrapKnowledgeStoreError(error.cause)
    : error;
}

const isSqliteCorruptionError = (error: unknown): boolean =>
  sharedIsSqliteCorruptionError(error, unwrapKnowledgeStoreError);
const errorRecord = (error: unknown): Record<string, unknown> =>
  sharedErrorRecord(error, unwrapKnowledgeStoreError);

// The files this process already proved sound with `PRAGMA quick_check`, by device and inode. The
// server opens the store for every request, and quick_check reads the whole file: on a 1 GB store
// each request spent about a second in it and a run's polling kept the server busy for a minute, so
// a person's Pause waited that long. The check stays where it belongs, on the first open of each
// file in this process; a file put in its place (a restore, a quarantine) is a new file and is
// checked again, and corruption found later still surfaces as SQLITE_CORRUPT on the read it hits.
const quickCheckedFiles = new Set<string>();

function fileIdentity(dbPath: string): string | undefined {
  if (dbPath === ":memory:") return undefined;
  // A file that does not exist yet is checked every time; the open itself creates or reports it.
  const stats = statSync(dbPath, { bigint: true, throwIfNoEntry: false });
  if (stats === undefined) return undefined;
  // An inode number is reused once its file is gone; its birth time tells the new file apart.
  return `${stats.dev.toString()}:${stats.ino.toString()}:${stats.birthtimeNs.toString()}`;
}

function assertQuickCheckOnce(db: DatabaseSync, dbPath: string): void {
  const identity = fileIdentity(dbPath);
  if (identity !== undefined && quickCheckedFiles.has(identity)) return;
  assertQuickCheckOk(db);
  if (identity !== undefined) quickCheckedFiles.add(identity);
}

function assertQuickCheckOk(db: DatabaseSync): void {
  const rows = duringDataCheck(db, () => db.prepare("PRAGMA quick_check").all());
  const values = rows
    .map((row) => Object.values(row)[0])
    .filter((value): value is string => typeof value === "string");
  if (values.length === 1 && values[0] === "ok") return;
  throw new SqliteQuickCheckError(values.length > 0 ? values : ["no quick_check rows returned"]);
}

function quarantineFile(target: string, cause?: unknown): void {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const quarantinedPath = `${target}.corrupt.${ts}`;
  if (existsSync(target)) {
    atomicPublishRename(target, quarantinedPath, { rename: renameSync });
  }
  const sidecarQuarantinePaths: string[] = [];
  for (const sidecar of [`${target}-wal`, `${target}-shm`]) {
    if (existsSync(sidecar)) {
      const sidecarQuarantinePath = `${sidecar}.corrupt.${ts}`;
      atomicPublishRename(sidecar, sidecarQuarantinePath, { rename: renameSync });
      sidecarQuarantinePaths.push(sidecarQuarantinePath);
    }
  }
  writeFileSync(
    `${quarantinedPath}.diagnostic.json`,
    `${JSON.stringify(
      {
        incidentId: randomUUID(),
        store: "local-knowledge",
        timestamp: new Date().toISOString(),
        dbPath: target,
        quarantinedPath,
        sidecarQuarantinePaths,
        cause: errorRecord(cause ?? new Error("manual quarantine")),
      },
      null,
      2,
    )}\n`,
    { mode: FILE_MODE },
  );
}

function tryOpenAndMigrate(dbPath: string, logSink?: KnowledgeLogSink): OpenAttempt {
  if (dbPath !== ":memory:")
    assertSqliteStatePath(dbPath, { store: "local-knowledge", sink: logSink });
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(dbPath);
  } catch (cause) {
    return isSqliteCorruptionError(cause)
      ? { status: "corrupt", cause }
      : { status: "error", cause };
  }
  try {
    applyDurabilityPragmas(db);
    assertQuickCheckOnce(db, dbPath);
    if (hasAnyUserContent(db) && !expectedV1TablesPresent(db)) {
      // Pre-existing foreign schema or a partial install missing even the v1 tables is not
      // proven SQLite corruption. Refuse to overwrite it; an operator can inspect it in place.
      db.close();
      return {
        status: "error",
        cause: new KnowledgeStoreError(
          `Knowledge-capsule store at ${dbPath} has an unexpected schema; refusing to quarantine without confirmed SQLite corruption.`,
        ),
      };
    }
    runMigrations(db, logSink);
    if (!expectedTablesPresent(db)) {
      db.close();
      return {
        status: "error",
        cause: new KnowledgeStoreError(
          `Knowledge-capsule store at ${dbPath} is missing expected tables after migration; refusing to quarantine without confirmed SQLite corruption.`,
        ),
      };
    }
    return { status: "ok", db };
  } catch (cause) {
    try {
      db.close();
    } catch {
      // Ignore close failure; the original open/migration cause controls recovery classification.
    }
    return isSqliteCorruptionError(cause)
      ? { status: "corrupt", cause }
      : { status: "error", cause };
  }
}

function restrictStoreFilePermissions(dbPath: string): void {
  chmodIfPresent(dbPath, FILE_MODE);
  chmodIfPresent(`${dbPath}-wal`, FILE_MODE);
  chmodIfPresent(`${dbPath}-shm`, FILE_MODE);
}

// Both log sites below sit inside a catch block whose contract is that it introduces NO new
// failure: the quarantine path is mid-recovery, and the encryption path is about to rethrow the
// cause the caller must see. An injected sink is foreign code — the server's file sink can hit a
// full disk, and a test double can throw outright — so an unguarded `write` there would replace a
// diagnosable store failure with a logging failure. Evidence about a failure must never become
// the failure.
//
// The write is NOT swallowed, though: quarantine is the one data-losing decision this file makes,
// and a lost line about it that nobody can see is how four releases shipped against silence.
// `emitKnowledgeLogEvent` owns both halves — it never throws at this call site, AND it reports a
// failing sink once through the sink itself, or through the process warning channel when the sink
// is dead. Keeping that logic in `knowledge-log.ts` rather than here is deliberate: the same
// guarantee is owed by the indexing orchestrator and the embedding batcher, and one implementation
// cannot drift from itself.
// Recovering from confirmed SQLite corruption trades the old database for an empty one. That is
// the correct fail-forward, but it is a DATA-LOSING decision, so it is recorded at `error` even
// when the reopen succeeds — and separately when the reopen does not.
function logStoreQuarantine(
  opts: OpenKnowledgeStoreOptions,
  cause: unknown,
  reopened: boolean,
): void {
  const failureKind = knowledgeErrorKind(cause);
  emitKnowledgeLogEvent(
    opts.logSink,
    activityLogEvent(
      KNOWLEDGE_STORE_QUARANTINED_OPERATION,
      { level: "error", errorKind: "read-failed" },
      { reopenState: reopened ? "reopened" : "failed", failureKind },
    ),
  );
}

/**
 * An empty store of its own beside an open one, for rows that are not part of it yet. Its schema and
 * its content cipher are the same, so rows move between the two as they are stored and sealed columns
 * stay sealed. SQLite keeps it in a private temporary file, which is gone once the store is closed or
 * the process ends.
 */
export function openStagingStore(store: KnowledgeStore): KnowledgeStore {
  const db = new DatabaseSync("");
  try {
    db.exec("PRAGMA foreign_keys = ON");
    runMigrations(db);
  } catch (cause) {
    db.close();
    throw cause;
  }
  return {
    close: (): void => {
      db.close();
    },
    _internal: { ...store._internal, db },
  };
}

export function openKnowledgeStore(opts: OpenKnowledgeStoreOptions): KnowledgeStore {
  if (opts.dbPath !== ":memory:")
    assertSqliteStatePath(opts.dbPath, { store: "local-knowledge", sink: opts.logSink });
  ensureDirHardened(dirname(opts.dbPath));
  let attempt = tryOpenAndMigrate(opts.dbPath, opts.logSink);
  if (attempt.status === "corrupt") {
    const corruptionCause = attempt.cause;
    quarantineFile(opts.dbPath, corruptionCause);
    attempt = tryOpenAndMigrate(opts.dbPath, opts.logSink);
    logStoreQuarantine(opts, corruptionCause, attempt.status === "ok");
  }
  if (attempt.status !== "ok") {
    throw new KnowledgeStoreError(`Failed to open knowledge-capsule store at ${opts.dbPath}.`, {
      cause: attempt.cause,
    });
  }
  const db = attempt.db;
  // The cipher binds the key resolved for the migrated schema version. Reconcile the store's on-disk
  // encryption state before the handle is usable: this seals a legacy plaintext store forward, or
  // fails closed on a wrong key / missing provider for an already-encrypted store (ADR-0047 D4). A
  // failure here closes the handle so a half-open store never leaks.
  let contentCipher: StoreContentCipher;
  try {
    contentCipher = resolveContentCipher(opts, currentUserVersion(db));
    applyStoreContentEncryption(db, contentCipher, opts.logSink);
  } catch (cause) {
    db.close();
    // Fail-closed: a wrong key or a missing provider for an already-encrypted store. The throw
    // reaches the caller, but the reason is buried in a cause chain the server surfaces as an
    // opaque failure — the kind belongs in the log where an operator will actually find it.
    const failureKind = knowledgeErrorKind(cause);
    emitKnowledgeLogEvent(
      opts.logSink,
      activityLogEvent(
        KNOWLEDGE_STORE_ENCRYPTION_REJECTED_OPERATION,
        { level: "error", errorKind: "permission-denied" },
        {
          protectionMode: opts.protection?.mode ?? "plaintext-local-file-permissions",
          failureKind,
        },
      ),
    );
    throw cause;
  }
  restrictStoreFilePermissions(opts.dbPath);
  const now = opts.clock ?? defaultClock;
  repairSearchModelRecords(db, now, opts.logSink);
  const handle = db;
  return {
    close: (): void => {
      handle.close();
    },
    _internal: { db: handle, now, contentCipher, logSink: opts.logSink },
  };
}
