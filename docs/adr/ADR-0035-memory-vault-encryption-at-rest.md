# ADR-0035: Memory vault encryption-at-rest

## Status

Accepted (Epic #204, 2026-06-07). Hardens the local Enterprise Memory Vault introduced in [ADR-0019](ADR-0019-modular-package-architecture.md) (`keiko-memory-vault`, `node:sqlite`, ADR-0013 storage shape).

## Context

The memory vault stores governed enterprise memory CONTENT — what the product remembers about a user, workspace, project, or workflow — in a local SQLite database, `keiko-memory.db`. Its directory follows the ladder in `keiko-memory-vault/src/paths.ts`: an explicit option, `KEIKO_MEMORY_DIR`, `KEIKO_STATE_DIR/memory/`, and only then `~/.keiko/memory/`. The files were already `chmod 0600` (dir `0700`), but the column values themselves were plaintext: a `strings` dump of the DB revealed memory bodies, tags, structured payloads, and capture rationales verbatim. For an enterprise pilot this is unacceptable — a stolen laptop, a stray backup, or a synced cloud folder leaks remembered content with no key required.

The product owner's hard requirement: **no plaintext memory content may sit on disk; memory files must be encrypted at rest.** Constraints carried over from the platform baseline:

- **Zero new runtime dependencies** (ADR-0011/0013). Only Node built-ins. No SQLCipher, no `better-sqlite3`, no `node:sqlite` replacement.
- **Transparent and automatic.** `createMemoryVault(...)` must resolve its cipher internally; no caller in `keiko-server` changes, and the public factory signature stays callable as before.
- The rest of the system (retrieval, capture, consolidation, governance, server, UI) must continue to see decrypted `MemoryRecord`s exactly as today. Lexical search runs in JS over `record.body` on decrypted records (`keiko-memory-retrieval/relevance.ts`), so decrypting on read keeps search working with no SQL/content-index changes.

## Decision

### Authenticated encryption primitive (`keiko-security/secretbox.ts`)

A new leaf primitive provides AES-256-GCM authenticated encryption with two envelope formats sharing one key and one domain-pinning AAD (`"keiko-memory-v1"`):

- **String envelope** `kv1.<base64url(nonce12)>.<base64url(ciphertext||tag16)>` via `sealString` / `openString`.
- **Binary envelope** `0x01 || nonce12 || ciphertext || tag16` via `sealBytes` / `openBytes`, for the embedding vector BLOB.
- A fresh random 12-byte nonce per call (GCM-safe size, well clear of the birthday bound for local single-DB write volume).
- `isSealed(value)` (prefix check `kv1.`) so reads can detect legacy plaintext.
- Decryption failures (tampered ciphertext, wrong key, malformed envelope) funnel through a typed `SecretboxError` — never silent corruption. "Wrong key" and "tampered" are intentionally indistinguishable (no oracle).
- A stored vault the resolved key cannot open is classified as `MemoryStorageError` code `vault-unreadable` at open time. This happens when the keychain entry changed or is withheld so a fresh keyfile key was resolved, or when the state directory moved to another device. The database is closed untouched: never re-keyed, overwritten or quarantined, so the original key opens it again (2026-11-06, #4271).
- Other non-corruption failures while opening or migrating the database, including a schema newer than the binary supports, are classified as `MemoryStorageError` code `vault-migration-failed`. The error contains a fixed explanation, without SQL, database content or the underlying error message. An unsuccessful migration rolls back through the existing transaction, and the open owner closes the handle. No version reset, replacement database or altered migration is permitted. Corruption retains its existing quarantine and recovery owner; a missing migration column is not corruption (2026-11-08, #4321). A refused state path (`SqliteStatePathError`, for example a symlinked or redirected database file) is not a storage failure: it propagates unchanged and fails composition closed, so an unsafe target can never be downgraded to withheld Memory.
- Either classified code withholds Memory for the process while the local server and Chat remain available. Memory routes answer 503 `MEMORY_UNAVAILABLE`; `/api/health` keeps server liveness `status: "ok"` and reports `memory.readiness: "withheld"` with the closed error code as its reason. Status and the workspace notice explain the unavailable capability and the need to resolve the cause and restart. They do not suggest a transient retry. One body-free `server.composition` diagnostic (`memory-vault.open`) records withholding; `memory-vault.store.open-failed` records the failed storage phase. An unrelated composition error, such as a foreign `TypeError`, still propagates.

### Content-vs-metadata split

Only the columns that carry remembered TEXT/vector content are sealed. Index, query, and UI-display columns stay cleartext so SQL indexes and scope rendering work without a key.

| Sealed (content)                                                                                              | Cleartext (index / metadata)                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memories.body`, `payload_json`, `tags_json`, `capture_rationale`, `stale_reason`, `evidence_span` (since schema v12, ADR-0146 D4c); `memory_edges.provenance_summary`; `memory_tombstones.reason`; `memory_embeddings.vector` (BLOB) | all ids, `schema_version`, `type`, `scope_kind`, `scope_coordinate`, `status`, `sensitivity`, `pinned`, `confidence`, all timestamps, `source_*`, `model_*`, `retention_*`, `vector_dimensions`, `vector_metric` |

A forget tombstone retains its optional semantic vector sealed as memory content. Vault schema v15
adds the SHA-256 digest of the structural vector-space identity beside new vectors. Before decrypting
a vector the Vault checks the provider, canonical model, dimensions and metric through that digest.
An older tombstone with a vector and no recorded identity retains its conservative similarity check.
Exact-text suppression continues to use the scoped body hash.

Vault schema v16 indexes existing source message IDs alongside their owning memory IDs for exact
replay lookup. The index contains no message text or memory body. Backfill reads the existing
provenance array; updates and physical erasure maintain the index in the same transaction. An
unreadable historical source array keeps the existing scoped read failure and never blocks an
unrelated vault scope from opening.

Vault schema v20 adds the optional closed fact kind to the unsealed metadata and counts failed
learning passes by source message id. The counter contains no message text and is removed after
the cursor advances. Legacy facts have no kind.

Vault schema v17 adds `memories.body_hash`: the same vault-keyed HMAC fingerprint of the normalized
body that a forget tombstone carries (the key is sealed in `memory_vault_secrets`, so the
fingerprint is no cross-vault dictionary key). It is cleartext and indexed by scope, so capture
finds an exact repeat or an earlier rejection by index rather than by reading a window of the
newest bodies. Every insert and update writes it. When the vault opens with its key it fills the
fingerprint of rows written before v17, one page of 500 rows per transaction through a partial index
of the rows still missing one. A body it cannot open keeps none, which only removes that row from the
exact lookup and is counted again at every open; a page that cannot be written (a lock another
process holds) is rolled back and the rest waits for a later open, so the vault still opens.
`memory-vault.store.opened` counts filled and unreadable rows and marks a deferred fill; an unreadable
body and a deferral are diagnostics (#4223).

Crypto is confined to two wrapper functions in `serialize.ts` (and the per-table seal/open in `edges.ts`, `embeddings.ts`, `tombstones.ts`); the pure row↔record builders operate on plaintext exactly as before. The cipher is threaded as an explicit parameter through the row layer (keeping those modules pure and unit-testable) and resolved once, internally, in `createMemoryVault`.

### Key resolution tiers (`keiko-memory-vault/cipher.ts`)

`resolveVaultKey(env, memoryDir)` resolves a 32-byte key with this precedence (highest first):

1. **`KEIKO_MEMORY_KEY`** — base64 of exactly 32 bytes; throws if the length is wrong. Explicit operator override; the deterministic tier for live/CI runs.
2. **macOS Keychain** (`process.platform === "darwin"`) — OS-gated generic password `keiko-memory-vault` via the `security` CLI (`find-generic-password`; generate + `add-generic-password` on first use). The OS protects the key. The keychain call is the only OS boundary of the cipher. It is delegated to the shared bounded owner in `keiko-security` (`macos-keychain`): any failure or non-answer (no binary, a locked or absent keychain, a keychain that raises a modal prompt instead of returning, non-darwin) falls through to the keyfile tier within a bounded time, so the lookup is bounded and the server can start. The fallback does not keep an existing vault readable: a vault that was encrypted with the keychain key cannot be opened with a keyfile key, so while the keychain key is withheld that vault is `vault-unreadable`, Memory is withheld and Chat stays available (see the decision on an unopenable vault above). A newly generated keyfile is therefore not a recovery key; the original key opens the vault again once it is available. The reader is injectable so CI and non-darwin hosts deterministically use the keyfile tier without touching a real keychain. A test process (`VITEST` set) never reaches this tier, whatever its configuration, and `KEIKO_OS_KEYCHAIN=off` withholds it from a process started outside vitest, such as an end-to-end server or a lab instance: the login keychain is machine-wide state shared with every real Keiko on that machine, and a home without a keychain makes macOS raise a modal on the person's desktop. A fake `executable` remains the seam for testing the tier.
3. **Keyfile** `<memoryDir>/vault.key`, mode `0600`, base64 of 32 random bytes, generated on first use (directory hardened to `0700` first). This is the documented **weaker** tier: the key sits next to the DB, so an attacker with the directory has both halves.

The factory accepts optional `cipher?` / `vaultKey?` injection **for tests only**; production callers pass neither and get the tiered resolver.

### Eager encryption migration at version 2

Version 2 introduced the encryption sweep. On `openMemoryDatabase`, if `user_version < 2`, a transactional sweep re-encrypts every existing plaintext content value across all four tables. It shares the transaction with the pending DDL migrations, and the final `user_version` is the current schema head, not necessarily 2. The sweep is **idempotent**: a value already sealed (kv1.* for strings, `0x01`-prefixed for the embedding BLOB) is skipped, so a fresh DB is a no-op and a re-run (or a run interrupted before COMMIT — `user_version` stays `< 2`) re-sweeps cleanly. After upgrading an EXISTING DB, the migration runs `PRAGMA wal_checkpoint(TRUNCATE)` so superseded plaintext pages are purged from the WAL immediately rather than lingering until the next close. Reads also tolerate legacy plaintext (`openString` returns a non-`kv1.` value unchanged), so a half-migrated DB still reads.

## Threat model

**Defeats:** casual disk inspection (`strings`/hex dump), stray or synced backups, and a stolen-at-rest DB file — none reveal memory content without the key. Tampering with a sealed value fails the GCM auth tag and throws loudly.

**Does not defeat (honest limitations):**

- A local attacker who has BOTH the keyfile-tier `vault.key` and the DB can decrypt — the keyfile tier is convenience, not a hardware boundary. The keychain tier raises this bar (OS-gated); `KEIKO_MEMORY_KEY` moves the secret out of the directory entirely.
- Content is decrypted in process memory while the vault is open (required — retrieval and the UI consume plaintext records). This protects data at rest, not a live memory dump of a running process.
- Metadata columns (scope, type, timestamps, sensitivity) are cleartext by design; they leak the SHAPE of memory (how many, which scopes, when) but not its content.

## Consequences

- **One-way format upgrade.** An encrypted database is unreadable by pre-encryption code, and a newer schema is refused by an older binary. Recovery uses a compatible binary and the original key. Refusing to open never authorizes deleting or recreating the saved database.
- **No new dependencies; no public API change.** `keiko-server` and every downstream package compile and run unchanged.
- **Negligible runtime cost.** One AES-GCM seal/open per content field per row op (microseconds); the migration is a one-time O(rows) sweep.
