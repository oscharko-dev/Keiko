// createMemoryVault — the integration layer. Composes path resolution, DB lifecycle, validator
// gate, boundary redaction, prepared-SQL adapters, and the optional onMemoryEvent callback into
// a single MemoryVaultStore port. Every public method follows the same order:
//
//   1. validate (throws MemoryStorageValidationError before any SQL touches)
//   2. redact at the boundary (applies the factory redactString to free-text fields)
//   3. execute the prepared SQL (transactional when the method writes more than one row)
//   4. fire onMemoryEvent (AFTER commit, never on rollback)
//
// Steps 1-3 are pure-functional in TS-space until the SQL prepare() runs, so a thrown validator
// or redact exception leaves the database untouched. Step 4 sees only the post-commit truth.

import { DatabaseSync } from "node:sqlite";
import { randomBytes, randomUUID } from "node:crypto";
import type {
  MemoryEdge,
  MemoryEdgeId,
  MemoryId,
  MemoryRecord,
  MemoryScope,
  MemoryStatus,
} from "@oscharko-dev/keiko-contracts/memory";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  MEMORY_SCOPE_KINDS,
  MEMORY_SENSITIVITIES,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  isShortTechnicalMemoryName,
} from "@oscharko-dev/keiko-contracts/runtime/memory";
import { unwiredSecurityLogSink, type SecurityLogSink } from "@oscharko-dev/keiko-security";
import { chmodIfPresent, openMemoryDatabase } from "./db.js";
import { resolveMemoryDir, resolveMemoryDbPath } from "./paths.js";
import {
  createMemoryContentCipher,
  keyFromKeychain,
  resolveVaultKey,
  type MemoryContentCipher,
  type VaultKeySource,
} from "./cipher.js";
import {
  emitMemoryVaultLogEvent,
  startMemoryVaultLogTimer,
  type MemoryVaultLogSink,
} from "./vault-log.js";
import { scopeCoordinateOf, scopeKindOf } from "./scope-key.js";
import {
  deleteMemoryRow,
  getMemoryRow,
  getAcceptedMemoryRowsByIds,
  getMemoryRowsByIds,
  backfillMemoryBodyHashes,
  insertMemoryRow,
  listMemoryMetadataByBodyHashRows,
  listMemoriesAcrossScopeRows,
  listMemoryScopeRows,
  listMemoryMetadataByScopeRows,
  prepareStandingProfileReader,
  listMemoryMetadataAcrossScopeRows,
  listMemoriesByScopeRows,
  listNamedMemoriesByScopeRows,
  updateMemoryRow,
  type BodyHashBackfill,
  type MemoryRowSealing,
} from "./memories.js";
import {
  deleteEdgeRow,
  insertEdgeRow,
  listEdgeRowsForMemoryIds,
  listIncomingEdgeRows,
  listOutgoingEdgeRows,
} from "./edges.js";
import { bridgeSupersessionAcrossDeletes } from "./lineage-bridge.js";
import {
  deleteEmbeddingRow,
  getEmbeddingRow,
  getEmbeddingRows,
  upsertEmbeddingRow,
} from "./embeddings.js";
import {
  getAccessStatsRows,
  getConversationTouchRows,
  recordAccessRows,
  recordLearnedConfirmationRows,
  recordUseRows,
  recordOutcomeRows,
  type MemoryAccessStat,
  type MemoryConversationTouch,
} from "./access.js";
import {
  deleteTombstonesByScopeBeforeRows,
  hasSemanticallySimilarForgetTombstoneRow,
  insertTombstoneRow,
  listTombstonesPageRows,
  listTombstonesByScopeRows,
  selectForgetSuppressionBodyHashPresence,
  tombstoneLedgerCursorBelongsToScopes,
  updateTombstoneBodyHashByScopeRows,
} from "./tombstones.js";
import {
  gateDeleteOptions,
  gateEmbeddingInput,
  gateListOptions,
  gateMemoryEdge,
  gateMemoryRecord,
  gateMemoryScope,
} from "./validate.js";
import { redactMemoryEdge, redactMemoryRecord, redactTombstone } from "./redact-record.js";
import {
  MemoryStorageError,
  MemoryStoragePreconditionError,
  MemoryStorageValidationError,
} from "./errors.js";
import {
  memoryBodySuppressionHash,
  memoryBodySuppressionHashForVault,
} from "./body-fingerprint.js";
import { sanitizeMemoryTombstoneReason } from "./tombstone-reason.js";
import type {
  MemoryCenterPageOptions,
  MemoryCenterPage,
  MemoryBatchDelete,
  DeleteMemoryOptions,
  MemoryBatchUpdate,
  ForgetTombstoneRefusalOptions,
  BodyLookupOptions,
  ListMemoriesOptions,
  MemoryDeleteResult,
  MemoryEmbeddingInput,
  MemoryEmbeddingRow,
  MemoryEvent,
  MemoryMetadata,
  MemoryForgottenStatement,
  MemoryUpdatePreImage,
  MemoryGraphMutation,
  MemoryGraphPrecondition,
  MemoryGraphMutationResult,
  MemoryTombstone,
  MemoryTombstoneLedgerCursor,
  MemoryTombstonePage,
  MemoryUpdatePatch,
  MemoryVaultFactoryOptions,
  MemoryVaultStore,
} from "./types.js";

export const MEMORY_CENTER_PAGE_LIMIT = 200;

const MEMORY_VAULT_STORE_OPENED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "memory-vault.store.opened",
  category: "memory",
  owner: "keiko-memory-vault",
  emitter: "vault.emitVaultOpened",
  fields: {
    keySource: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: ["env", "keychain", "keyfile"],
    },
    bodyHashFilledCount: { type: "integer", dataClass: "count", required: false },
    bodyHashUnreadableCount: { type: "integer", dataClass: "count", required: false },
    bodyHashBackfillDeferred: { type: "boolean", dataClass: "closed-enum", required: false },
  },
  // A stored body the vault could not open, or a fill that had to stop, is a failure fact, not
  // routine open context.
  diagnosticWhen: [
    { field: "bodyHashUnreadableCount", positive: true },
    { field: "bodyHashBackfillDeferred", values: [true] },
  ],
  causal: "none",
  lifecycle: "end",
  analyzerProjection: "capability",
  failureClasses: ["memory-vault-open"],
  proofIds: [
    "memory-vault.store.opened.key-source",
    "memory-vault.store.opened.body-hash-backfill",
  ],
  releaseImpact: "patch",
});

interface ResolvedOptions {
  readonly now: () => number;
  readonly newTombstoneId: () => string;
  readonly redactString: (input: string) => string;
  readonly emit: (event: MemoryEvent) => void;
  readonly beforeDeleteCommit: (events: readonly MemoryEvent[]) => void;
  readonly hardenSidecars: () => void;
  readonly cipher: MemoryContentCipher;
  readonly bodySuppressionHash: (body: string) => string;
  readonly rowSealing: MemoryRowSealing;
}

const IDENTITY: (s: string) => string = (s) => s;
const DEFAULT_NOW: () => number = () => Date.now();
const DEFAULT_NEW_TOMBSTONE_ID: () => string = () => randomUUID();
const NOOP_EMIT: (e: MemoryEvent) => void = () => undefined;
const NOOP_BEFORE_DELETE_COMMIT: (events: readonly MemoryEvent[]) => void = () => undefined;

// Single named entry point for the default environment read so the literal `process.env`
// reference does not appear inline in business logic (audit AC19).
function defaultEnv(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

function resolveOptions(
  opts: MemoryVaultFactoryOptions | undefined,
  dbPath: string,
  rowSealing: MemoryRowSealing,
): ResolvedOptions {
  const cipher = rowSealing.cipher;
  const resolved: MemoryVaultFactoryOptions = opts ?? {};
  return {
    now: resolved.now ?? DEFAULT_NOW,
    newTombstoneId: resolved.newTombstoneId ?? DEFAULT_NEW_TOMBSTONE_ID,
    redactString: resolved.redactString ?? IDENTITY,
    emit: resolved.onMemoryEvent ?? NOOP_EMIT,
    beforeDeleteCommit: resolved.onDeleteEventsBeforeCommit ?? NOOP_BEFORE_DELETE_COMMIT,
    hardenSidecars: (): void => {
      hardenVaultSidecars(dbPath);
    },
    cipher,
    bodySuppressionHash: rowSealing.bodyHash,
    rowSealing,
  };
}

function rowSealingFor(cipher: MemoryContentCipher, bodySuppressionKey: Buffer): MemoryRowSealing {
  return {
    cipher,
    bodyHash: (body: string): string => memoryBodySuppressionHashForVault(body, bodySuppressionKey),
  };
}

function hardenVaultSidecars(dbPath: string): void {
  chmodIfPresent(dbPath, 0o600);
  chmodIfPresent(`${dbPath}-wal`, 0o600);
  chmodIfPresent(`${dbPath}-shm`, 0o600);
}

function withSidecarHardening<T>(opts: ResolvedOptions, write: () => T): T {
  try {
    return write();
  } finally {
    opts.hardenSidecars();
  }
}

// Atomic vault-wide REPLACE for `keiko memory reembed --force` — the ONLY caller. One
// transaction: enumerate → concurrent-write check → delete every existing embedding row →
// reinsert the staged set. Any failure inside the swap rolls the whole transaction back
// so the prior vector space is preserved. The embedding-row schema check rejects a new
// (provider, modelId, dimensions, metric) tuple while any pre-existing row from the OLD
// tuple survives, so the delete phase must complete before the first insert; performing
// both under one BEGIN IMMEDIATE/COMMIT guarantees that AND takes the RESERVED lock up
// front so no other writer can slip an embedding row in between the enumeration and the
// delete phase.
interface EmbeddingRowSnapshot {
  readonly memory_id: string;
  readonly created_at: number;
}

// PR-review follow-up (Codex threads 3769711634 + 3769903807 + 3770110875): concurrent
// INSERT, UPDATE, and DELETE detection for --force. The CLI staged vectors OUTSIDE this
// transaction (network embed calls are slow), so between snapshot and swap another writer
// may have inserted a new embedding row (id not in stagedIds), upserted a fresh vector
// for one of our staged rows (created_at differs from the snapshot), or deleted a row
// that WAS in the snapshot. All three would silently corrupt the swap:
//   - INSERT: our vault-wide delete drops the new row.
//   - UPDATE: our staged vector overwrites the newer vector with a stale one.
//   - DELETE: our staged vector recreates the row the deleter meant to remove.
// Refuse and let the operator retry.
function assertReembedSetUnchanged(
  existing: readonly EmbeddingRowSnapshot[],
  stagedIds: ReadonlySet<MemoryId>,
  expectedSnapshot: ReadonlyMap<MemoryId, number> | undefined,
): void {
  const extras = existing.filter((row) => !stagedIds.has(row.memory_id as MemoryId));
  if (extras.length > 0) {
    throw new MemoryStorageError(
      "precondition-failed",
      "Embedding vector space changed during --force staging; rerun.",
    );
  }
  if (expectedSnapshot === undefined) return;
  const currentIds = new Set<MemoryId>(existing.map((row) => row.memory_id as MemoryId));
  for (const [expectedId] of expectedSnapshot) {
    if (!currentIds.has(expectedId)) {
      throw new MemoryStorageError(
        "precondition-failed",
        "Embedding row deleted during --force staging; rerun.",
      );
    }
  }
  for (const row of existing) {
    const expected = expectedSnapshot.get(row.memory_id as MemoryId);
    if (expected === undefined || expected !== row.created_at) {
      throw new MemoryStorageError(
        "precondition-failed",
        "Embedding row changed during --force staging; rerun.",
      );
    }
  }
}

// PR-review follow-up (Codex thread 3770211415): a memory whose body was edited during the
// CLI's network-backed staging phase would otherwise get committed with a vector generated
// from the OLD body — the embedding-row snapshot never sees the mutation because a new
// memory has no prior embedding row and the BFF's best-effort refresh may fail silently.
// Read each expected memory's current updated_at inside the transaction and refuse the
// swap on any drift. Missing rows are also drift (concurrent delete). Absent expectation
// map skips the check for backward callers.
function assertMemoryVersionsUnchanged(
  db: DatabaseSync,
  expectedMemoryVersions: ReadonlyMap<MemoryId, number> | undefined,
): void {
  if (!expectedMemoryVersions?.size) return;
  const stmt = db.prepare("SELECT updated_at FROM memories WHERE id = ?");
  for (const [memoryId, expectedUpdatedAt] of expectedMemoryVersions) {
    const row = stmt.get(memoryId) as { readonly updated_at: number } | undefined;
    if (row?.updated_at !== expectedUpdatedAt) {
      throw new MemoryStorageError(
        "precondition-failed",
        "Memory revision changed during --force staging; rerun.",
      );
    }
  }
}

// PR-review follow-ups (Codex 3771128741 + 3771970107): the accepted-memory set must be
// checked for equality against the expectation in BOTH directions — a newly-accepted memory
// that is missing from the expectation, AND a previously-accepted memory that has since
// been archived (or otherwise left the accepted set). One-way inclusion is not enough:
// consider a memory M in the CLI's target snapshot that is archived after the target
// snapshot but before its row is read, so the CLI captures its post-archive updated_at as
// the expected memory-version. assertMemoryVersionsUnchanged would then observe the same
// updated_at and pass, and a one-way accepted check would also pass (M is absent from BOTH
// current rows and the expectation-covered slice of them). The swap would then attach a
// new embedding to a memory that is no longer accepted. Enforcing set equality closes that
// window: any status drift — addition or removal — aborts the force swap. Absent
// expectation set skips the check for backward callers.
function assertAcceptedSetUnchanged(
  db: DatabaseSync,
  expectedAcceptedIds: ReadonlySet<MemoryId> | undefined,
): void {
  if (expectedAcceptedIds === undefined) return;
  const rows = db.prepare("SELECT id FROM memories WHERE status = 'accepted'").all() as {
    readonly id: string;
  }[];
  const currentAcceptedIds = new Set<MemoryId>(rows.map((row) => row.id as MemoryId));
  for (const currentId of currentAcceptedIds) {
    if (!expectedAcceptedIds.has(currentId)) {
      throw new MemoryStorageError(
        "precondition-failed",
        "Accepted memory set changed during --force staging; rerun.",
      );
    }
  }
  for (const expectedId of expectedAcceptedIds) {
    if (!currentAcceptedIds.has(expectedId)) {
      throw new MemoryStorageError(
        "precondition-failed",
        "Accepted memory set changed during --force staging; rerun.",
      );
    }
  }
}

function snapshotEmbeddedMemoryIdsFromDb(db: DatabaseSync): ReadonlyMap<MemoryId, number> {
  const rows = db
    .prepare("SELECT memory_id, created_at FROM memory_embeddings")
    .all() as unknown as EmbeddingRowSnapshot[];
  const snapshot = new Map<MemoryId, number>();
  for (const row of rows) snapshot.set(row.memory_id as MemoryId, row.created_at);
  return snapshot;
}

function replaceAllEmbeddingRowsAtomically(
  db: DatabaseSync,
  opts: ResolvedOptions,
  pairs: readonly { readonly memoryId: MemoryId; readonly input: MemoryEmbeddingInput | null }[],
  expectedSnapshot: ReadonlyMap<MemoryId, number> | undefined,
  expectedMemoryVersions: ReadonlyMap<MemoryId, number> | undefined,
  expectedAcceptedIds: ReadonlySet<MemoryId> | undefined,
): void {
  // PR-review follow-up (Codex thread 3769903813): the bulk path used to skip
  // gateEmbeddingInput, so a provider returning a vector above MAX_EMBEDDING_DIMENSIONS
  // (or with a non-finite element, empty vector, unknown metric, etc.) could be persisted
  // via upsertEmbeddingRow. Validate every pair up front so the vault-wide swap enforces
  // the same input bounds the single-row upsert does.
  for (const pair of pairs) if (pair.input !== null) gateEmbeddingInput(pair.input);
  const stagedIds = new Set<MemoryId>(pairs.map((pair) => pair.memoryId));
  db.exec("BEGIN IMMEDIATE");
  let existing: readonly EmbeddingRowSnapshot[];
  try {
    existing = db
      .prepare("SELECT memory_id, created_at FROM memory_embeddings")
      .all() as unknown as EmbeddingRowSnapshot[];
    assertReembedSetUnchanged(existing, stagedIds, expectedSnapshot);
    assertMemoryVersionsUnchanged(db, expectedMemoryVersions);
    assertAcceptedSetUnchanged(db, expectedAcceptedIds);
    for (const row of existing) {
      deleteEmbeddingRow(db, row.memory_id as MemoryId);
    }
    for (const pair of pairs) {
      if (pair.input !== null) {
        upsertEmbeddingRow(db, pair.memoryId, pair.input, opts.now(), opts.cipher);
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  for (const row of existing) {
    opts.emit({ kind: "embedding:deleted", memoryId: row.memory_id as MemoryId });
  }
  for (const pair of pairs) {
    if (pair.input === null) continue;
    opts.emit({
      kind: "embedding:upserted",
      memoryId: pair.memoryId,
      provider: pair.input.provider,
      modelId: pair.input.modelId,
    });
  }
}

const SUPPRESSION_HMAC_KEY_NAME = "body-suppression-hmac-v1";
const SUPPRESSION_HMAC_KEY_BYTES = 32;

function decodeSuppressionKey(raw: string): Buffer | undefined {
  const decoded = Buffer.from(raw, "base64");
  return decoded.length === SUPPRESSION_HMAC_KEY_BYTES ? decoded : undefined;
}

function resolveBodySuppressionKey(db: DatabaseSync, cipher: MemoryContentCipher): Buffer {
  const existing = db
    .prepare("SELECT value FROM memory_vault_secrets WHERE name = ?")
    .get(SUPPRESSION_HMAC_KEY_NAME) as { value?: string } | undefined;
  if (typeof existing?.value === "string") {
    const opened = decodeSuppressionKey(cipher.openString(existing.value));
    if (opened !== undefined) return opened;
  }
  const key = randomBytes(SUPPRESSION_HMAC_KEY_BYTES);
  db.prepare("INSERT OR REPLACE INTO memory_vault_secrets (name, value) VALUES (?, ?)").run(
    SUPPRESSION_HMAC_KEY_NAME,
    cipher.sealString(key.toString("base64")),
  );
  return key;
}

function isSecretboxOpenFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { readonly code?: unknown }).code === "SECRETBOX_OPEN_FAILED"
  );
}

// The vault's sealed suppression key is the first value every open decrypts, so a key that does
// not match the stored vault (a keychain entry that changed or is withheld, a state directory
// moved to another device) fails here. That is a classified, recoverable state of the stored data,
// not a defect: the database is closed untouched — never re-keyed, overwritten or quarantined — so
// the original key opens it again, and the caller can run without memory instead of crashing.
function openBodySuppressionKey(db: DatabaseSync, cipher: MemoryContentCipher): Buffer {
  try {
    return resolveBodySuppressionKey(db, cipher);
  } catch (error) {
    if (!isSecretboxOpenFailure(error)) throw error;
    db.close();
    throw new MemoryStorageError(
      "vault-unreadable",
      "The memory vault cannot be opened with the available key.",
    );
  }
}

interface ResolvedCipherWithSource {
  readonly cipher: MemoryContentCipher;
  // `undefined` for a test-injected cipher/vaultKey, where no key-resolution tier ran at all —
  // never a made-up label for a tier that was never actually consulted.
  readonly keySource: VaultKeySource | undefined;
}

// Resolve the content cipher. Precedence: an explicitly injected cipher (tests), then an injected
// raw key (tests/CI), then the real tiered resolver (KEIKO_MEMORY_KEY > keychain > keyfile). The
// public factory never requires any of these — production callers get the tiered resolver.
//
// The resolved tier is RETAINED here rather than discarded (previously `resolveVaultKey(...).key`
// threw the `source` half away — the store-open event this file now emits is exactly the field an
// operator needs to tell "the vault opened using an env override" from "the vault fell all the way
// through to the weaker keyfile tier" without re-deriving it from a second key-resolution call).
//
// `securityLogSink` (Wave 4a, epic #3233 §8) is threaded into the keychain tier's own bounded
// reader (`keyFromKeychain`, `cipher.ts`) rather than into `resolveVaultKey` itself: neither an
// injected cipher nor an injected raw key ever touches the keychain, so building the sink-wired
// closure only on the path that actually resolves through it keeps a test-injected key from paying
// for, or depending on, a sink it will never call.
function resolveCipherWithSource(
  opts: MemoryVaultFactoryOptions | undefined,
  env: Readonly<Record<string, string | undefined>>,
  securityLogSink: SecurityLogSink | undefined,
): ResolvedCipherWithSource {
  if (opts?.cipher !== undefined) return { cipher: opts.cipher, keySource: undefined };
  if (opts?.vaultKey !== undefined) {
    return { cipher: createMemoryContentCipher(opts.vaultKey), keySource: undefined };
  }
  const memoryDir = resolveMemoryDir(opts?.memoryDir, env);
  const resolved = resolveVaultKey(env, memoryDir, () =>
    keyFromKeychain({ sink: securityLogSink ?? unwiredSecurityLogSink(), env }),
  );
  return { cipher: createMemoryContentCipher(resolved.key), keySource: resolved.source };
}

// Present only when this open met rows written before v17.
function backfillEvidence(backfill: BodyHashBackfill): Readonly<Record<string, number | boolean>> {
  if (backfill.filled + backfill.unreadable === 0 && !backfill.deferred) return {};
  return {
    bodyHashFilledCount: backfill.filled,
    bodyHashUnreadableCount: backfill.unreadable,
    ...(backfill.deferred ? { bodyHashBackfillDeferred: true } : {}),
  };
}

interface VaultOpenedEvidence {
  readonly keySource: VaultKeySource | undefined;
  readonly backfill: BodyHashBackfill;
}

function emitVaultOpened(
  sink: MemoryVaultLogSink | undefined,
  evidence: VaultOpenedEvidence,
  durationMs: number,
): void {
  const { keySource, backfill } = evidence;
  emitMemoryVaultLogEvent(
    sink,
    activityLogEvent(
      MEMORY_VAULT_STORE_OPENED_OPERATION,
      { durationMs },
      {
        ...(keySource === undefined ? {} : { keySource }),
        ...backfillEvidence(backfill),
      },
    ),
  );
}

// Validate-then-redact for inserts. The validator runs on the CALLER-SUPPLIED record so a
// validation failure carries the caller's exact failure list. Redaction runs SECOND so the SQL
// row is the redacted form — a secret-shaped string that slipped past the capture-layer gate
// in #207 is scrubbed before persistence.
function preparedForWrite(record: MemoryRecord, opts: ResolvedOptions): MemoryRecord {
  const validated = gateMemoryRecord(record);
  return redactMemoryRecord(validated, opts.redactString);
}

function preparedEdgeForWrite(edge: MemoryEdge, opts: ResolvedOptions): MemoryEdge {
  const validated = gateMemoryEdge(edge);
  return redactMemoryEdge(validated, opts.redactString);
}

function mergePatch(existing: MemoryRecord, patch: MemoryUpdatePatch, nowMs: number): MemoryRecord {
  // updatedAt is owned by the vault, not the patch, so the caller cannot regress it. createdAt
  // and the scope coordinate are immutable on update (scope changes require supersession +
  // re-insert by design — moving a record across scopes is an audit event, not a field write).
  //
  // PR-review follow-up (Codex thread 3771815009): assign a strictly-monotonic revision by
  // bumping updatedAt past the existing value when the clock cannot separate two writes
  // (same-millisecond retry, backwards clock adjustment). Without this bump, --force's
  // assertMemoryVersionsUnchanged precondition could accept a concurrent body/status
  // mutation whose updatedAt collides with the observed value, letting a vector generated
  // from the old body commit against the new record.
  const next: MemoryRecord = {
    ...existing,
    ...patch,
    id: existing.id,
    schemaVersion: existing.schemaVersion,
    scope: existing.scope,
    createdAt: existing.createdAt,
    updatedAt: Math.max(nowMs, existing.updatedAt + 1),
  };
  return next;
}

function existingMemoryOrThrow(
  db: DatabaseSync,
  id: MemoryId,
  cipher: MemoryContentCipher,
): MemoryRecord {
  const existing = getMemoryRow(db, id, cipher);
  if (existing === undefined) {
    throw new MemoryStorageError("not-found", "Memory not found.");
  }
  return existing;
}

function buildTombstone(
  record: MemoryRecord,
  options: DeleteMemoryOptions,
  opts: ResolvedOptions,
): MemoryTombstone {
  const reason = sanitizeMemoryTombstoneReason(options.reason);
  const base = {
    id: opts.newTombstoneId(),
    memoryId: record.id,
    scopeKind: scopeKindOf(record.scope),
    scopeCoordinate: scopeCoordinateOf(record.scope),
    type: record.type,
    forgottenAt: options.nowMs,
    forgetterSurface: options.forgetterSurface,
    bodyHash: opts.bodySuppressionHash(record.body),
    ...evidenceHashOf(record, opts),
    originalStatus: record.status,
  };
  return {
    ...base,
    ...(options.reviewerId === undefined ? {} : { reviewerId: options.reviewerId }),
    ...(reason === undefined ? {} : { reason }),
  };
}

// A learned fact's evidence fingerprint, so its forget also refuses the person's same words (v19).
function evidenceHashOf(
  record: MemoryRecord,
  opts: ResolvedOptions,
): { readonly evidenceHash?: string } {
  const evidence = record.provenance.evidenceSpan;
  return evidence === undefined || evidence.trim().length === 0
    ? {}
    : { evidenceHash: opts.bodySuppressionHash(evidence) };
}

function buildStatementTombstone(
  statement: MemoryForgottenStatement,
  memoryId: MemoryId,
  opts: ResolvedOptions,
): MemoryTombstone {
  gateMemoryScope(statement.scope);
  const reason = sanitizeMemoryTombstoneReason(statement.reason);
  return redactTombstone(
    {
      id: opts.newTombstoneId(),
      memoryId,
      scopeKind: scopeKindOf(statement.scope),
      scopeCoordinate: scopeCoordinateOf(statement.scope),
      type: "semantic-fact",
      forgottenAt: statement.nowMs,
      forgetterSurface: statement.forgetterSurface,
      bodyHash: opts.bodySuppressionHash(statement.body),
      ...(statement.reviewerId === undefined ? {} : { reviewerId: statement.reviewerId }),
      ...(reason === undefined ? {} : { reason }),
    },
    opts.redactString,
  );
}

// All or nothing, through the same commit hook as a deletion, so a tombstone the audit ledger cannot
// record is not written.
function recordForgottenStatementRows(
  db: DatabaseSync,
  statements: readonly MemoryForgottenStatement[],
  opts: ResolvedOptions,
): readonly MemoryTombstone[] {
  const memoryId = opts.newTombstoneId() as MemoryId;
  const prepared = statements.map((statement) => ({
    statement,
    tombstone: buildStatementTombstone(statement, memoryId, opts),
  }));
  const tombstones = prepared.map((entry) => entry.tombstone);
  const events = tombstones.map((tombstone): MemoryEvent => ({
    kind: "memory:tombstoned",
    tombstone,
  }));
  db.exec("BEGIN");
  try {
    for (const { statement, tombstone } of prepared) {
      insertTombstoneRow(db, tombstone, opts.cipher, statement.bodyEmbedding);
    }
    opts.beforeDeleteCommit(events);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  for (const event of events) opts.emit(event);
  return tombstones;
}

function assertTombstoneMatchesRecord(record: MemoryRecord, tombstone: MemoryTombstone): void {
  if (
    tombstone.memoryId !== record.id ||
    tombstone.scopeKind !== scopeKindOf(record.scope) ||
    tombstone.scopeCoordinate !== scopeCoordinateOf(record.scope)
  ) {
    throw new MemoryStorageError(
      "internal",
      "Tombstone scope invariant violated for deleted memory.",
    );
  }
}

type MemoryMutators = Pick<
  MemoryVaultStore,
  | "insertMemory"
  | "updateMemory"
  | "updateMemories"
  | "applyGraphMutation"
  | "deleteMemory"
  | "deleteMemories"
  | "getMemory"
  | "getAcceptedMemoriesByIds"
  | "listMemoryScopes"
  | "listMemoryCenterPage"
  | "listMemoriesAcrossScopes"
  | "listMemoriesByScope"
  | "listMemoriesByTechnicalName"
  | "listMemoryMetadataByScope"
  | "listMemoryMetadataByBody"
  | "listStandingProfileCandidates"
  | "listMemoryIdsByStatus"
  | "listAcceptedMemoryIdsMissingEmbedding"
  | "countMemoriesByStatus"
  | "countAcceptedMemoriesMissingEmbedding"
>;

// Internal-only: carries the forgotten memory's embedding (fetched BEFORE the row is deleted,
// since ON DELETE CASCADE removes memory_embeddings with it) alongside the public delete result, so
// applyPreparedDelete can seal it onto the tombstone. Never surfaced on MemoryDeleteResult itself —
// that public contract is unchanged (GEN-AI-MEMORY-003, RB-4).
interface PreparedDelete {
  readonly result: MemoryDeleteResult;
  readonly bodyEmbedding: MemoryEmbeddingRow | undefined;
}

function assertDeleteTarget(record: MemoryRecord, expected: MemoryBatchDelete["expected"]): void {
  if (expected === undefined) return;
  if (
    record.scope.kind !== expected.scope.kind ||
    scopeCoordinateOf(record.scope) !== scopeCoordinateOf(expected.scope)
  ) {
    throw new MemoryStoragePreconditionError("scope", record.id);
  }
  if (record.status !== expected.status)
    throw new MemoryStoragePreconditionError("status", record.id);
  if (record.updatedAt !== expected.updatedAt)
    throw new MemoryStoragePreconditionError("updatedAt", record.id);
}

function prepareDelete(
  db: DatabaseSync,
  id: MemoryId,
  options: DeleteMemoryOptions,
  opts: ResolvedOptions,
  expected?: MemoryBatchDelete["expected"],
): PreparedDelete {
  gateDeleteOptions(options);
  const existing = existingMemoryOrThrow(db, id, opts.cipher);
  assertDeleteTarget(existing, expected);
  const tombstone = options.tombstone
    ? redactTombstone(buildTombstone(existing, options, opts), opts.redactString)
    : undefined;
  if (tombstone !== undefined) {
    assertTombstoneMatchesRecord(existing, tombstone);
  }
  const bodyEmbedding = tombstone === undefined ? undefined : getEmbeddingRow(db, id, opts.cipher);
  return { result: { memoryId: id, scope: existing.scope, tombstone }, bodyEmbedding };
}

function applyPreparedDelete(
  db: DatabaseSync,
  prepared: PreparedDelete,
  opts: ResolvedOptions,
): void {
  const { result } = prepared;
  if (!deleteMemoryRow(db, result.memoryId)) {
    throw new MemoryStorageError("not-found", "Memory not found.");
  }
  if (result.tombstone !== undefined) {
    insertTombstoneRow(db, result.tombstone, opts.cipher, prepared.bodyEmbedding);
  }
}

function eventsForDeletedRecords(results: readonly MemoryDeleteResult[]): readonly MemoryEvent[] {
  const events: MemoryEvent[] = [];
  for (const result of results) {
    events.push({
      kind: "memory:deleted",
      memoryId: result.memoryId,
      scope: result.scope,
      tombstoned: result.tombstone !== undefined,
    });
    if (result.tombstone !== undefined) {
      events.push({ kind: "memory:tombstoned", tombstone: result.tombstone });
    }
  }
  return events;
}

function runDelete(
  db: DatabaseSync,
  id: MemoryId,
  options: DeleteMemoryOptions,
  opts: ResolvedOptions,
): MemoryDeleteResult {
  const ready = prepareDelete(db, id, options, opts);
  db.exec("BEGIN");
  try {
    bridgeSupersessionAcrossDeletes(db, new Set([id]), opts.now(), opts.cipher);
    applyPreparedDelete(db, ready, opts);
    opts.beforeDeleteCommit(eventsForDeletedRecords([ready.result]));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return ready.result;
}

// Dedupe the batch by memory id BEFORE preparing/applying any delete. A repeated id in one batch
// call otherwise causes the second occurrence's applyPreparedDelete to observe changes===0 (the
// row was already removed by the first pass within the same transaction) and throw not-found,
// which rolls back every other valid deletion. Semantics are last-wins: when the same id appears
// more than once, the LAST occurrence's options survive (matching how a Map collapses duplicate
// keys). Audit KEIKO-0442.
function runBatchDeleteMemories(
  db: DatabaseSync,
  deletes: readonly MemoryBatchDelete[],
  opts: ResolvedOptions,
  assertSelection?: () => void,
): readonly MemoryDeleteResult[] {
  const deduped = [...new Map(deletes.map((entry) => [entry.id, entry])).values()];
  db.exec("BEGIN IMMEDIATE");
  try {
    assertSelection?.();
    const ready = deduped.map((entry) =>
      prepareDelete(db, entry.id, entry.options, opts, entry.expected),
    );
    const deleting = new Set(deduped.map((entry) => entry.id));
    bridgeSupersessionAcrossDeletes(db, deleting, opts.now(), opts.cipher);
    for (const prepared of ready) {
      applyPreparedDelete(db, prepared, opts);
    }
    opts.beforeDeleteCommit(eventsForDeletedRecords(ready.map((prepared) => prepared.result)));
    db.exec("COMMIT");
    return ready.map((prepared) => prepared.result);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

interface UpdatedMemory {
  readonly record: MemoryRecord;
  readonly previous: MemoryUpdatePreImage;
}

function updateMemoryInPlace(
  db: DatabaseSync,
  update: MemoryBatchUpdate,
  opts: ResolvedOptions,
): UpdatedMemory {
  const existing = existingMemoryOrThrow(db, update.id, opts.cipher);
  if (update.expectedStatus !== undefined && existing.status !== update.expectedStatus) {
    throw new MemoryStoragePreconditionError("status", update.id);
  }
  if (update.expectedUpdatedAt !== undefined && existing.updatedAt !== update.expectedUpdatedAt) {
    throw new MemoryStoragePreconditionError("updatedAt", update.id);
  }
  if (existing.status === "proposed") {
    throw new MemoryStoragePreconditionError("status", update.id);
  }
  const merged = mergePatch(existing, update.patch, update.nowMs);
  const ready = preparedForWrite(merged, opts);
  updateMemoryRow(db, ready, opts.rowSealing);
  return {
    record: ready,
    previous: { id: existing.id, status: existing.status, pinned: existing.pinned },
  };
}

function runGraphMutation(
  db: DatabaseSync,
  mutation: MemoryGraphMutation,
  opts: ResolvedOptions,
): {
  readonly inserted: readonly MemoryRecord[];
  readonly memories: readonly UpdatedMemory[];
  readonly edges: readonly MemoryEdge[];
} {
  const inserted = (mutation.inserts ?? []).map((record) => preparedForWrite(record, opts));
  const edges = mutation.edges.map((edge) => preparedEdgeForWrite(edge, opts));
  const memories: UpdatedMemory[] = [];
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const precondition of mutation.preconditions ?? []) {
      assertGraphPrecondition(db, precondition, opts.cipher);
    }
    for (const record of inserted) {
      insertMemoryRow(db, record, opts.rowSealing);
    }
    for (const update of mutation.updates) {
      memories.push(updateMemoryInPlace(db, update, opts));
    }
    for (const edge of edges) {
      insertEdgeRow(db, edge, opts.cipher);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { inserted, memories, edges };
}

function assertGraphPrecondition(
  db: DatabaseSync,
  precondition: MemoryGraphPrecondition,
  cipher: MemoryContentCipher,
): void {
  // A row the caller saw and expects unchanged is gone: that is the precondition failing, the same
  // as a changed status, never a general storage failure of the whole write.
  const existing = getMemoryRow(db, precondition.id, cipher);
  if (existing?.status !== precondition.expectedStatus) {
    throw new MemoryStoragePreconditionError("status", precondition.id);
  }
  if (existing.updatedAt !== precondition.expectedUpdatedAt) {
    throw new MemoryStoragePreconditionError("updatedAt", precondition.id);
  }
}

// PR-review follow-up (Codex thread 3772030490): single-row updateMemory used to run
// read-then-write without a transaction, so two concurrent writers on the same row could
// both read the same existing.updatedAt and compute the same +1 revision. That collision
// let --force's assertMemoryVersionsUnchanged accept a stale vector against a body that had
// been overwritten between snapshot and swap. Wrap in BEGIN IMMEDIATE so the write lock is
// held BEFORE the read — matching runBatchUpdateMemories' envelope — and no other writer
// can interleave. The mergePatch +1 monotonic bump stays load-bearing for same-millisecond
// writes within one connection.
function runSingleUpdateMemory(
  db: DatabaseSync,
  update: MemoryBatchUpdate,
  opts: ResolvedOptions,
): UpdatedMemory {
  db.exec("BEGIN IMMEDIATE");
  try {
    const ready = updateMemoryInPlace(db, update, opts);
    db.exec("COMMIT");
    return ready;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function runBatchUpdateMemories(
  db: DatabaseSync,
  updates: readonly MemoryBatchUpdate[],
  opts: ResolvedOptions,
): readonly UpdatedMemory[] {
  const ready: UpdatedMemory[] = [];
  // PR-review follow-up (Codex thread 3772030490): BEGIN (deferred) only takes the write lock
  // on the first UPDATE, leaving room for another writer to interleave a read of the same
  // updated_at before we do. BEGIN IMMEDIATE reserves the write lock up front so every
  // read + monotonic-revision compute happens under exclusive write access.
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const update of updates) {
      ready.push(updateMemoryInPlace(db, update, opts));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return ready;
}

function emitUpdatedRecords(records: readonly UpdatedMemory[], opts: ResolvedOptions): void {
  for (const updated of records) {
    opts.emit({ kind: "memory:updated", record: updated.record, previous: updated.previous });
  }
}

function emitDeletedRecords(results: readonly MemoryDeleteResult[], opts: ResolvedOptions): void {
  for (const event of eventsForDeletedRecords(results)) {
    opts.emit(event);
  }
}

function deleteMemoryWithEvents(
  db: DatabaseSync,
  id: MemoryId,
  options: DeleteMemoryOptions,
  opts: ResolvedOptions,
): void {
  const result = runDelete(db, id, options, opts);
  emitDeletedRecords([result], opts);
}

type MemoryWriteOps = Pick<
  MemoryMutators,
  | "insertMemory"
  | "updateMemory"
  | "updateMemories"
  | "applyGraphMutation"
  | "deleteMemory"
  | "deleteMemories"
>;

type MemoryReadOps = Pick<
  MemoryMutators,
  | "getMemory"
  | "getAcceptedMemoriesByIds"
  | "listMemoryScopes"
  | "listMemoryCenterPage"
  | "listMemoriesAcrossScopes"
  | "listMemoriesByScope"
  | "listMemoriesByTechnicalName"
  | "listMemoryMetadataByScope"
  | "listMemoryMetadataByBody"
  | "listStandingProfileCandidates"
  | "listMemoryIdsByStatus"
  | "listAcceptedMemoryIdsMissingEmbedding"
  | "countMemoriesByStatus"
  | "countAcceptedMemoriesMissingEmbedding"
>;

function applyGraphMutationWithEvents(
  db: DatabaseSync,
  mutation: MemoryGraphMutation,
  opts: ResolvedOptions,
): MemoryGraphMutationResult {
  const ready = runGraphMutation(db, mutation, opts);
  for (const record of ready.inserted) {
    opts.emit({ kind: "memory:inserted", record });
  }
  emitUpdatedRecords(ready.memories, opts);
  for (const edge of ready.edges) {
    opts.emit({ kind: "edge:inserted", edge });
  }
  return {
    inserted: ready.inserted,
    memories: ready.memories.map((updated) => updated.record),
    edges: ready.edges,
  };
}

function buildMemoryWriteOps(db: DatabaseSync, opts: ResolvedOptions): MemoryWriteOps {
  return {
    insertMemory: (record: MemoryRecord): MemoryRecord => {
      return withSidecarHardening(opts, () => {
        const ready = preparedForWrite(record, opts);
        insertMemoryRow(db, ready, opts.rowSealing);
        opts.emit({ kind: "memory:inserted", record: ready });
        return ready;
      });
    },
    updateMemory: (id: MemoryId, patch: MemoryUpdatePatch, nowMs: number): MemoryRecord => {
      return withSidecarHardening(opts, () => {
        const ready = runSingleUpdateMemory(db, { id, patch, nowMs }, opts);
        opts.emit({ kind: "memory:updated", record: ready.record, previous: ready.previous });
        return ready.record;
      });
    },
    updateMemories: (updates: readonly MemoryBatchUpdate[]): readonly MemoryRecord[] => {
      return withSidecarHardening(opts, () => {
        const ready = runBatchUpdateMemories(db, updates, opts);
        emitUpdatedRecords(ready, opts);
        return ready.map((updated) => updated.record);
      });
    },
    applyGraphMutation: (mutation: MemoryGraphMutation): MemoryGraphMutationResult =>
      withSidecarHardening(opts, () => applyGraphMutationWithEvents(db, mutation, opts)),
    deleteMemory: (id: MemoryId, options: DeleteMemoryOptions): void => {
      withSidecarHardening(opts, () => {
        deleteMemoryWithEvents(db, id, options, opts);
      });
    },
    deleteMemories: (deletes, assertSelection): readonly MemoryDeleteResult[] => {
      return withSidecarHardening(opts, () => {
        const ready = runBatchDeleteMemories(db, deletes, opts, assertSelection);
        emitDeletedRecords(ready, opts);
        return ready;
      });
    },
  };
}

function isMemoryCenterFilter(value: unknown, allowed: readonly string[]): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every((item: unknown) => typeof item === "string" && allowed.includes(item)))
  );
}

function validateMemoryCenterPage(options: MemoryCenterPageOptions): void {
  const filters = [
    [options.scopeKinds, MEMORY_SCOPE_KINDS],
    [options.sensitivity, MEMORY_SENSITIVITIES],
    [options.status, MEMORY_STATUSES],
    [options.type, MEMORY_TYPES],
  ] as const;
  if (
    !filters.every(([values, allowed]) => isMemoryCenterFilter(values, allowed)) ||
    !Number.isSafeInteger(options.limit) ||
    options.limit < 1 ||
    options.limit > MEMORY_CENTER_PAGE_LIMIT ||
    !Number.isSafeInteger(options.offset) ||
    options.offset < 0
  ) {
    throw new MemoryStorageValidationError("Invalid Memory Center page.", [
      {
        path: ["page"],
        message: "Page size, offset or filters are outside their supported bounds.",
      },
    ]);
  }
}

function memoryCenterMetadata(
  db: DatabaseSync,
  options: MemoryCenterPageOptions,
  now: number,
): readonly MemoryMetadata[] {
  const scopes = (options.scopes ?? listMemoryScopeRows(db)).filter(
    (scope) => !options.scopeKinds?.length || options.scopeKinds.includes(scope.kind),
  );
  for (const scope of scopes) gateMemoryScope(scope);
  return [
    ...listMemoryMetadataAcrossScopeRows(
      db,
      scopes,
      {
        ...(options.type === undefined ? {} : { type: options.type }),
        ...(options.status === undefined ? {} : { status: options.status }),
        ...(options.sensitivity === undefined ? {} : { sensitivity: options.sensitivity }),
        includeExpired: true,
      },
      now,
    ),
  ]
    .filter((record) => options.includeRecord?.(record) ?? true)
    .sort((a, b) => {
      if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
      return a.id.localeCompare(b.id);
    });
}

function readMemoryCenterPage(
  db: DatabaseSync,
  opts: ResolvedOptions,
  options: MemoryCenterPageOptions,
): MemoryCenterPage {
  validateMemoryCenterPage(options);
  db.exec("BEGIN");
  try {
    const metadata = memoryCenterMetadata(db, options, opts.now());
    const page = metadata.slice(options.offset, options.offset + options.limit);
    const rows = getMemoryRowsByIds(
      db,
      page.map(({ id }) => id),
      opts.cipher,
    );
    const byId = new Map(rows.map((record) => [record.id, record]));
    const memories = page.map(({ id }) => {
      const record = byId.get(id);
      if (record === undefined)
        throw new MemoryStorageError("internal", "Memory page is inconsistent.");
      return record;
    });
    db.exec("COMMIT");
    return { memories, total: metadata.length };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

interface BodyLookup {
  readonly scope: MemoryScope;
  readonly body: string;
  readonly options?: BodyLookupOptions | undefined;
}

function listMemoryMetadataByBody(
  db: DatabaseSync,
  opts: ResolvedOptions,
  lookup: BodyLookup,
): readonly MemoryMetadata[] {
  gateMemoryScope(lookup.scope);
  const effective = gateListOptions(lookup.options ?? {});
  const nowMs = effective.nowMs ?? opts.now();
  return listMemoryMetadataByBodyHashRows(
    db,
    lookup.scope,
    lookup.body,
    opts.rowSealing,
    effective,
    nowMs,
  );
}

function listMemoriesByTechnicalName(
  db: DatabaseSync,
  opts: ResolvedOptions,
  lookup: {
    readonly scope: MemoryScope;
    readonly technicalName: string;
    readonly options: ListMemoriesOptions | undefined;
  },
): readonly MemoryRecord[] {
  const { scope, technicalName, options } = lookup;
  gateMemoryScope(scope);
  if (!isShortTechnicalMemoryName(technicalName))
    throw new MemoryStorageError("invalid-input", "Invalid technical memory name.");
  const effective = gateListOptions(options ?? {});
  return listNamedMemoriesByScopeRows(
    db,
    scope,
    { ...effective, technicalName },
    effective.nowMs ?? opts.now(),
    opts.cipher,
  );
}

function buildMemoryReadOps(db: DatabaseSync, opts: ResolvedOptions): MemoryReadOps {
  const readStandingProfile = prepareStandingProfileReader(db);
  return {
    listStandingProfileCandidates: (userId, options): ReturnType<typeof readStandingProfile> => {
      gateMemoryScope({ kind: "user", userId });
      return readStandingProfile(userId, options);
    },
    getMemory: (id, scopes): MemoryRecord | undefined => {
      for (const scope of scopes ?? []) gateMemoryScope(scope);
      return getMemoryRow(db, id, opts.cipher, scopes);
    },
    getAcceptedMemoriesByIds: (ids, scopes): readonly MemoryRecord[] => {
      for (const scope of scopes) gateMemoryScope(scope);
      return getAcceptedMemoryRowsByIds(db, ids, scopes, opts.cipher);
    },
    listMemoryScopes: (): readonly MemoryScope[] => listMemoryScopeRows(db),
    listMemoryCenterPage: (options): MemoryCenterPage => readMemoryCenterPage(db, opts, options),
    listMemoriesAcrossScopes: (scopes, options): readonly MemoryRecord[] => {
      for (const scope of scopes) gateMemoryScope(scope);
      const effective = gateListOptions(options ?? {});
      const nowMs = effective.nowMs ?? opts.now();
      return listMemoriesAcrossScopeRows(db, scopes, effective, nowMs, opts.cipher);
    },
    listMemoriesByScope: (scope, options): readonly MemoryRecord[] => {
      gateMemoryScope(scope);
      const effective = gateListOptions(options ?? {});
      const nowMs = effective.nowMs ?? opts.now();
      return listMemoriesByScopeRows(db, scope, effective, nowMs, opts.cipher);
    },
    listMemoriesByTechnicalName: (scope, technicalName, options): readonly MemoryRecord[] =>
      listMemoriesByTechnicalName(db, opts, { scope, technicalName, options }),
    listMemoryMetadataByScope: (scope, options): readonly MemoryMetadata[] => {
      gateMemoryScope(scope);
      const effective = gateListOptions(options ?? {});
      const nowMs = effective.nowMs ?? opts.now();
      return listMemoryMetadataByScopeRows(db, scope, effective, nowMs);
    },
    listMemoryMetadataByBody: (scope, body, options): readonly MemoryMetadata[] =>
      listMemoryMetadataByBody(db, opts, { scope, body, options }),
    listMemoryIdsByStatus: (status: MemoryStatus): readonly MemoryId[] =>
      listMemoryIdsByStatusFromDb(db, status),
    listAcceptedMemoryIdsMissingEmbedding: (limit: number): readonly MemoryId[] =>
      listAcceptedMemoryIdsMissingEmbeddingFromDb(db, limit),
    countMemoriesByStatus: (status: MemoryStatus): number =>
      countMemoriesByStatusFromDb(db, status),
    countAcceptedMemoriesMissingEmbedding: (): number =>
      countAcceptedMemoriesMissingEmbeddingFromDb(db),
  };
}

function countMemoriesByStatusFromDb(db: DatabaseSync, status: MemoryStatus): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status = ?").get(status) as {
    readonly n: number;
  };
  return row.n;
}

function countAcceptedMemoriesMissingEmbeddingFromDb(db: DatabaseSync): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM memories AS m
       WHERE m.status = 'accepted'
         AND NOT EXISTS (SELECT 1 FROM memory_embeddings e WHERE e.memory_id = m.id)`,
    )
    .get() as { readonly n: number };
  return row.n;
}

function listMemoryIdsByStatusFromDb(db: DatabaseSync, status: MemoryStatus): readonly MemoryId[] {
  const rows = db.prepare("SELECT id FROM memories WHERE status = ?").all(status) as {
    readonly id: string;
  }[];
  return rows.map((row) => row.id as MemoryId);
}

function listAcceptedMemoryIdsMissingEmbeddingFromDb(
  db: DatabaseSync,
  limit: number,
): readonly MemoryId[] {
  if (!Number.isSafeInteger(limit) || limit <= 0) return [];
  const rows = db
    .prepare(
      `SELECT m.id FROM memories AS m
       WHERE m.status = 'accepted'
         AND NOT EXISTS (SELECT 1 FROM memory_embeddings e WHERE e.memory_id = m.id)
       ORDER BY m.id
       LIMIT ?`,
    )
    .all(limit) as { readonly id: string }[];
  return rows.map((row) => row.id as MemoryId);
}

function buildMemoryMutators(db: DatabaseSync, opts: ResolvedOptions): MemoryMutators {
  return {
    ...buildMemoryWriteOps(db, opts),
    ...buildMemoryReadOps(db, opts),
  };
}

type EdgeAndEmbeddingOps = Pick<
  MemoryVaultStore,
  | "insertEdge"
  | "listOutgoingEdges"
  | "listIncomingEdges"
  | "listEdgesForMemories"
  | "deleteEdge"
  | "upsertEmbedding"
  | "deleteEmbedding"
  | "replaceEmbeddingForMemoryBody"
  | "replaceAllEmbeddings"
  | "listEmbeddedMemoryIds"
  | "snapshotEmbeddedMemoryIds"
  | "getEmbedding"
  | "getEmbeddings"
>;

type EdgeOps = Pick<
  MemoryVaultStore,
  "insertEdge" | "listOutgoingEdges" | "listIncomingEdges" | "listEdgesForMemories" | "deleteEdge"
>;

type EmbeddingOps = Pick<
  MemoryVaultStore,
  | "upsertEmbedding"
  | "deleteEmbedding"
  | "replaceEmbeddingForMemoryBody"
  | "replaceAllEmbeddings"
  | "listEmbeddedMemoryIds"
  | "snapshotEmbeddedMemoryIds"
  | "getEmbedding"
  | "getEmbeddings"
>;

type TombstoneAndAccessOps = Pick<
  MemoryVaultStore,
  | "listTombstonesByScope"
  | "listTombstonesPage"
  | "recordForgottenStatements"
  | "hasForgetTombstoneForBody"
  | "hasSemanticallySimilarForgetTombstone"
  | "purgeTombstonesByScopeBefore"
  | "recordAccess"
  | "recordUse"
  | "recordOutcome"
  | "getAccessStats"
  | "getConversationTouches"
>;

// The public route requests one look-ahead row beyond its maximum 200-item response page so it can
// issue a continuation cursor without an unbounded count/materialization read.
const MAX_TOMBSTONE_LEDGER_PAGE_ROWS = 201;

function gateTombstonePageLimit(limit: number): number {
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_TOMBSTONE_LEDGER_PAGE_ROWS) {
    throw new MemoryStorageValidationError("Invalid tombstone page limit.", []);
  }
  return limit;
}

function gateTombstoneLedgerCursor(
  db: DatabaseSync,
  scopes: readonly MemoryScope[],
  after: MemoryTombstoneLedgerCursor | undefined,
): void {
  if (after === undefined) return;
  const shapeIsValid =
    Number.isSafeInteger(after.forgottenAt) &&
    after.forgottenAt >= 0 &&
    after.id.length > 0 &&
    after.id.length <= 200;
  if (!shapeIsValid || !tombstoneLedgerCursorBelongsToScopes(db, scopes, after)) {
    throw new MemoryStorageValidationError("Invalid tombstone page cursor.", []);
  }
}

function validatedTombstonePage(
  db: DatabaseSync,
  opts: ResolvedOptions,
  scopes: readonly MemoryScope[],
  limit: number,
  after: MemoryTombstoneLedgerCursor | undefined,
): MemoryTombstonePage {
  for (const scope of scopes) gateMemoryScope(scope);
  const boundedLimit = gateTombstonePageLimit(limit);
  gateTombstoneLedgerCursor(db, scopes, after);
  return listTombstonesPageRows(db, scopes, opts.cipher, boundedLimit, after);
}

function buildEdgeOps(db: DatabaseSync, opts: ResolvedOptions): EdgeOps {
  return {
    insertEdge: (edge: MemoryEdge): MemoryEdge => {
      return withSidecarHardening(opts, () => {
        const ready = preparedEdgeForWrite(edge, opts);
        insertEdgeRow(db, ready, opts.cipher);
        opts.emit({ kind: "edge:inserted", edge: ready });
        return ready;
      });
    },
    listOutgoingEdges: (memoryId: MemoryId): readonly MemoryEdge[] =>
      listOutgoingEdgeRows(db, memoryId, opts.cipher),
    listIncomingEdges: (memoryId: MemoryId): readonly MemoryEdge[] =>
      listIncomingEdgeRows(db, memoryId, opts.cipher),
    listEdgesForMemories: (
      memoryIds: readonly MemoryId[],
    ): ReturnType<MemoryVaultStore["listEdgesForMemories"]> =>
      listEdgeRowsForMemoryIds(db, memoryIds, opts.cipher),
    deleteEdge: (edgeId: MemoryEdgeId): void => {
      withSidecarHardening(opts, () => {
        const removed = deleteEdgeRow(db, edgeId);
        if (!removed) {
          throw new MemoryStorageError("not-found", "Edge not found.");
        }
        opts.emit({ kind: "edge:deleted", edgeId });
      });
    },
  };
}

function buildEmbeddingOps(db: DatabaseSync, opts: ResolvedOptions): EmbeddingOps {
  return {
    upsertEmbedding: (memoryId: MemoryId, embedding: MemoryEmbeddingInput): void => {
      upsertSingleEmbedding(db, opts, memoryId, embedding);
    },
    deleteEmbedding: (memoryId: MemoryId): void => {
      deleteSingleEmbedding(db, opts, memoryId);
    },
    replaceEmbeddingForMemoryBody: (memoryId, expectedBody, embedding): boolean =>
      withSidecarHardening(opts, () =>
        replaceEmbeddingForMemoryBody(db, opts, memoryId, expectedBody, embedding),
      ),
    replaceAllEmbeddings: (
      pairs: readonly {
        readonly memoryId: MemoryId;
        readonly input: MemoryEmbeddingInput | null;
      }[],
      expectedSnapshot?: ReadonlyMap<MemoryId, number>,
      expectedMemoryVersions?: ReadonlyMap<MemoryId, number>,
      expectedAcceptedIds?: ReadonlySet<MemoryId>,
    ): void => {
      withSidecarHardening(opts, () => {
        replaceAllEmbeddingRowsAtomically(
          db,
          opts,
          pairs,
          expectedSnapshot,
          expectedMemoryVersions,
          expectedAcceptedIds,
        );
      });
    },
    listEmbeddedMemoryIds: (): readonly MemoryId[] => {
      const rows = db.prepare("SELECT memory_id FROM memory_embeddings").all() as {
        readonly memory_id: string;
      }[];
      return rows.map((row) => row.memory_id as MemoryId);
    },
    snapshotEmbeddedMemoryIds: (): ReadonlyMap<MemoryId, number> =>
      snapshotEmbeddedMemoryIdsFromDb(db),
    getEmbedding: (memoryId: MemoryId): MemoryEmbeddingRow | undefined =>
      getEmbeddingRow(db, memoryId, opts.cipher),
    getEmbeddings: (memoryIds: readonly MemoryId[]): ReadonlyMap<MemoryId, MemoryEmbeddingRow> =>
      getEmbeddingRows(db, memoryIds, opts.cipher),
  };
}

function upsertSingleEmbedding(
  db: DatabaseSync,
  opts: ResolvedOptions,
  memoryId: MemoryId,
  embedding: MemoryEmbeddingInput,
): void {
  withSidecarHardening(opts, () => {
    gateEmbeddingInput(embedding);
    if (getMemoryRow(db, memoryId, opts.cipher) === undefined) {
      throw new MemoryStorageError("not-found", "Memory not found.");
    }
    upsertEmbeddingRow(db, memoryId, embedding, opts.now(), opts.cipher);
    opts.emit({
      kind: "embedding:upserted",
      memoryId,
      provider: embedding.provider,
      modelId: embedding.modelId,
    });
  });
}

function replaceEmbeddingForMemoryBody(
  db: DatabaseSync,
  opts: ResolvedOptions,
  memoryId: MemoryId,
  expectedBody: string,
  embedding: MemoryEmbeddingInput | null,
): boolean {
  if (typeof expectedBody !== "string")
    throw new TypeError("Expected memory body must be a string.");
  let event: MemoryEvent | undefined;
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = getMemoryRow(db, memoryId, opts.cipher);
    if (current?.body !== expectedBody) {
      db.exec("COMMIT");
      return false;
    }
    if (embedding === null) {
      if (deleteEmbeddingRow(db, memoryId)) event = { kind: "embedding:deleted", memoryId };
    } else {
      gateEmbeddingInput(embedding);
      upsertEmbeddingRow(db, memoryId, embedding, opts.now(), opts.cipher);
      event = {
        kind: "embedding:upserted",
        memoryId,
        provider: embedding.provider,
        modelId: embedding.modelId,
      };
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  if (event !== undefined) opts.emit(event);
  return true;
}

function deleteSingleEmbedding(db: DatabaseSync, opts: ResolvedOptions, memoryId: MemoryId): void {
  withSidecarHardening(opts, () => {
    if (getMemoryRow(db, memoryId, opts.cipher) === undefined) {
      throw new MemoryStorageError("not-found", "Memory not found.");
    }
    if (deleteEmbeddingRow(db, memoryId)) {
      opts.emit({ kind: "embedding:deleted", memoryId });
    }
  });
}

function buildEdgeAndEmbeddingOps(db: DatabaseSync, opts: ResolvedOptions): EdgeAndEmbeddingOps {
  return {
    ...buildEdgeOps(db, opts),
    ...buildEmbeddingOps(db, opts),
  };
}

function hasForgetTombstoneForBodyRow(
  db: DatabaseSync,
  opts: ResolvedOptions,
  scope: MemoryScope,
  body: string,
  options: ForgetTombstoneRefusalOptions,
): boolean {
  gateMemoryScope(scope);
  const currentHash = opts.bodySuppressionHash(body);
  const legacyHash = memoryBodySuppressionHash(body);
  // GEN-PERF-PERSISTENCE-014 — presence-only check keyed on body_hash; never decrypts the sealed
  // reason column. Same suppression decision as scanning + decrypting every tombstone, but O(1)
  // rows and zero reason decrypts (strengthens confidentiality on this hot path).
  const presence = selectForgetSuppressionBodyHashPresence(
    db,
    scope,
    currentHash,
    legacyHash,
    options,
  );
  if (presence.current) return true;
  if (!presence.legacy) return false;
  withSidecarHardening(opts, () => {
    updateTombstoneBodyHashByScopeRows(db, scope, legacyHash, currentHash);
  });
  return true;
}

interface SimilarForgetTombstoneQuery {
  readonly scope: MemoryScope;
  readonly candidate: MemoryEmbeddingInput | Float32Array;
  readonly threshold: number;
  readonly options: ForgetTombstoneRefusalOptions;
}

function hasSimilarForgetTombstone(
  db: DatabaseSync,
  opts: ResolvedOptions,
  query: SimilarForgetTombstoneQuery,
): boolean {
  gateMemoryScope(query.scope);
  const { scope, candidate, threshold, options } = query;
  return hasSemanticallySimilarForgetTombstoneRow(
    db,
    scope,
    opts.cipher,
    candidate,
    threshold,
    options,
  );
}

function buildTombstoneAndAccessOps(
  db: DatabaseSync,
  opts: ResolvedOptions,
): TombstoneAndAccessOps {
  return {
    listTombstonesByScope: (scope: MemoryScope): readonly MemoryTombstone[] => {
      gateMemoryScope(scope);
      return listTombstonesByScopeRows(db, scope, opts.cipher);
    },
    listTombstonesPage: (scopes, limit, after): MemoryTombstonePage =>
      validatedTombstonePage(db, opts, scopes, limit, after),
    recordForgottenStatements: (statements): readonly MemoryTombstone[] =>
      withSidecarHardening(opts, () => recordForgottenStatementRows(db, statements, opts)),
    hasForgetTombstoneForBody: (scope: MemoryScope, body: string, options = {}): boolean =>
      hasForgetTombstoneForBodyRow(db, opts, scope, body, options),
    hasSemanticallySimilarForgetTombstone: (scope, candidate, threshold, options = {}): boolean =>
      hasSimilarForgetTombstone(db, opts, { scope, candidate, threshold, options }),
    purgeTombstonesByScopeBefore: (scope: MemoryScope, forgottenBeforeMs: number): number => {
      return withSidecarHardening(opts, () => {
        gateMemoryScope(scope);
        return deleteTombstonesByScopeBeforeRows(db, scope, forgottenBeforeMs);
      });
    },
    recordAccess: (ids: readonly MemoryId[], nowMs: number, conversationId?: string): void => {
      withSidecarHardening(opts, () => {
        recordAccessRows(db, ids, nowMs, conversationId);
      });
    },
    recordUse: (ids: readonly MemoryId[], nowMs: number, conversationId: string): void => {
      withSidecarHardening(opts, () => {
        recordUseRows(db, ids, nowMs, conversationId);
      });
    },
    recordOutcome: (ids: readonly MemoryId[], utility: number, nowMs: number): void => {
      withSidecarHardening(opts, () => {
        recordOutcomeRows(db, ids, utility, nowMs);
      });
    },
    getAccessStats: (ids?: readonly MemoryId[]): ReadonlyMap<MemoryId, MemoryAccessStat> =>
      getAccessStatsRows(db, ids),
    getConversationTouches: (
      conversationId: string,
    ): ReadonlyMap<MemoryId, MemoryConversationTouch> =>
      getConversationTouchRows(db, conversationId),
  };
}

function buildStore(db: DatabaseSync, opts: ResolvedOptions): MemoryVaultStore {
  return {
    ...buildMemoryMutators(db, opts),
    ...buildEdgeAndEmbeddingOps(db, opts),
    ...buildTombstoneAndAccessOps(db, opts),
    recordLearnedConfirmation: (id, conversationId, position, nowMs): boolean =>
      withSidecarHardening(opts, () =>
        recordLearnedConfirmationRows(db, id, conversationId, position, nowMs),
      ),
    // Idempotent: a composition closes the vault on every dispose, and a process may dispose twice.
    close: (): void => {
      if (db.isOpen) db.close();
    },
  };
}

// `logSink`/`securityLogSink` are intentionally not on `MemoryVaultFactoryOptions` itself: an
// intersection at the factory's own call boundary is enough for full external usability, since a
// re-export preserves the exact function type TypeScript infers here, and object-literal
// assignability at a call site is checked structurally rather than by the type's name being
// importable — the same property that lets a bare `ServerLogSink` object literal satisfy either
// seam with no adapter (see `log-port.ts`/`vault-log.ts`).
export type CreateMemoryVaultOptions = MemoryVaultFactoryOptions & {
  /**
   * Optional activity-log seam (ADR-0019; see `vault-log.ts`). When wired, vault-open records the
   * retained key-resolution tier on `memory-vault.store.opened`, and a corruption recovery emits
   * `memory-vault.store.quarantined`. Omitted or `undefined` keeps the vault exactly as silent as
   * before this change.
   */
  readonly logSink?: MemoryVaultLogSink;
  /**
   * Optional activity-log seam for the shared macOS Keychain tier (ADR-0019, Wave 4a epic #3233
   * §8; see `@oscharko-dev/keiko-security/log-port.ts` and `cipher.ts`'s `keyFromKeychain`). When
   * wired, a keychain spawn that falls through to the keyfile tier emits one
   * `security.keychain.fallback` event on this sink instead of failing silently. A `ServerLogSink`
   * (`processServerLogSink()`) is structurally assignable here with no adapter, mirroring `logSink`
   * above. Omitted or `undefined` keeps the keychain tier exactly as silent as before this change.
   */
  readonly securityLogSink?: SecurityLogSink;
};

export function createMemoryVault(options?: CreateMemoryVaultOptions): MemoryVaultStore {
  const env = options?.env ?? defaultEnv();
  const dbPath = resolveMemoryDbPath(options?.memoryDir, env, options?.logSink);
  const { cipher, keySource } = resolveCipherWithSource(options, env, options?.securityLogSink);
  const elapsedMs = startMemoryVaultLogTimer();
  const db = openMemoryDatabase(dbPath, cipher, options?.logSink);
  // Emitted only after BOTH remaining initialization steps succeed (Finding: store-open ordering)
  // — a body-suppression-key failure or a sidecar-hardening failure must fail `createMemoryVault`
  // without the activity log ever reporting the open as having succeeded. Emitting right after
  // `openMemoryDatabase` (as this line used to) reported a successful open even when either
  // operation below then threw and the vault never actually became usable.
  let rowSealing: MemoryRowSealing;
  let backfill: BodyHashBackfill;
  try {
    rowSealing = rowSealingFor(cipher, openBodySuppressionKey(db, cipher));
    backfill = backfillMemoryBodyHashes(db, rowSealing);
    hardenVaultSidecars(dbPath);
  } catch (error) {
    // #4068: the failed vault is never returned, so nothing else can close its handle. Left open,
    // the database and its WAL siblings stay locked, which on Windows blocks removing or
    // quarantining them. An unreadable vault is already closed; the error is rethrown unchanged.
    if (db.isOpen) db.close();
    throw error;
  }
  emitVaultOpened(options?.logSink, { keySource, backfill }, elapsedMs());
  return buildStore(db, resolveOptions(options, dbPath, rowSealing));
}
