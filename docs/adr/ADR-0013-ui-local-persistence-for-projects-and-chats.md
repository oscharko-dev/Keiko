# ADR-0013: UI-Local SQLite Persistence for Projects and Chats

## Status

Accepted

Superseded (in part) by ADR-0019 — module boundary and file paths (`src/ui/store/**`, `src/cli/ui.ts`, single-package layout) relocated to `packages/keiko-server/src/store/**` and `packages/keiko-cli/src/ui.ts` under the monorepo restructuring. The storage engine, DB path precedence, and `PRAGMA user_version` migration pattern (D1, D4, D5, D9) remain the live precedent, actively cited by ADR-0022, ADR-0035, ADR-0090, and ADR-0091. D2's Node 22.0–22.11 flag-enablement / re-exec branch is vestigial under the current `package.json` `engines.node` `>=26.13.1 <27` range: the supported line loads `node:sqlite` without the experimental flag, so the trigger condition no longer occurs. The guard is retained in `packages/keiko-cli/src/ui.ts` as a harmless defensive fallback (its own comment already records why) and is not a live precedent.

Decided before implementation begins (issue #62 requires the ADR before implementation).
This ADR defines the storage engine, flag-enablement strategy, module boundary, schema,
migration discipline, route contract, path-validation policy, and security posture for the
UI-local project and chat persistence layer. Implementation lands under `src/ui/store/**`
(new module), `tests/ui/**` (new tests), `ui/lib/**` (frontend client stubs), and
`vitest.config.ts` (one flag addition); this ADR adds no code.

## Context

Issue #62 adds the first stateful persistence surface for the local Keiko UI: **projects**
(identified by workspace path) and **chats** (associated with a project, with messages and
workflow references). Issue #61 is the parent epic. Without persistence, every `keiko ui`
session is ephemeral — projects are not remembered, chat history is lost, and a returning
developer cannot see what workflows they ran against which workspaces. Persistence is the
foundational requirement for the UI to be useful beyond a single session.

Five forces shape the design.

**The zero-new-runtime-dependency invariant is load-bearing.** ADR-0011 D1 explicitly chose
`output: "export"` + a hand-written Node BFF **because** the zero-runtime-dependency invariant
(`dependencies: {}`) keeps all seven required CI checks lean and green: `npm audit
--audit-level=high`, `npm sbom --omit dev`, `dependency-review` (license + vulnerability gate),
and the package-surface review. A SQLite library shipped as a runtime dependency (e.g.
`better-sqlite3`) would expand the audited, shipped dependency tree — increasing the CVE surface,
adding a native-addon compile risk, and widening the SBOM — for a pilot with a regulated
supply-chain posture. The decision on storage engine must reconcile "real SQLite semantics" with
"zero new runtime dependencies."

**`node:sqlite` exists in Node 22.x and is the reconciliation point.** The project pins
`engines: ">=22"` and CI runs `node-version: "22.x"` (currently resolving to v22.22.3 on the
CI runner, matching the local v22.22.3). The built-in `node:sqlite` module (`DatabaseSync`,
`StatementSync`) is present in Node 22.x. On Node 22.22.x (the effective lower bound in
practice, given the CI pin), the module loads **without any runtime flag** and emits only an
`ExperimentalWarning`; the `--experimental-sqlite` flag was required on earlier 22.0–22.11
patch builds and remains useful for **suppressing that warning** in test output. On Node 23.4+
and Node 24, `node:sqlite` is fully stable. Using the built-in preserves `dependencies: {}`
entirely — it is not a dependency at all.

**The BFF already owns a structured `UiHandlerDeps` injection surface.** `src/ui/deps.ts`
(ADR-0011 D5) wires the `EvidenceStore`, `RunRegistry`, `Redactor`, `ModelPortFactory`, config,
and env into `UiHandlerDeps` and passes them through every handler. A `UiStore` (the
persistence port for this issue) slots into exactly the same pattern with an injectable DB path
option, mirroring how `evidenceDir` is resolved in `buildUiHandlerDeps`.

**The static-export constraint governs the route contract.** ADR-0011 D1 established that the
Next static export has no runtime `[id]` dynamic routes. ADR-0011 D5 records that the twelve
existing routes are the stable contract and evolution is **additive only, no breaking change
without a superseding ADR**. The new project and chat routes must be additive to that contract
and must address resources via **query parameters + HTTP method** (not path parameters for mutable
entities), matching the established constraint.

**A new persistent write surface raises a new trust boundary.** Until now the BFF's only write
path was `POST /api/runs/:runId/apply` (ADR-0011 D8), which delegates entirely to the existing
workflow guards. The new routes write user-supplied project paths and chat titles directly to a
database. Path inputs in particular are security-sensitive: a path traversal, a remote URL, or a
null-byte injection must be rejected before any row is inserted. The DB must never be placed
inside a target repository and must use restrictive file permissions.

## Decision

> **Reading these sections as a historical record.** D1–D9 are written at Node 22, `src/ui/**` /
> `ui/lib/**` layout. The storage-engine choice (`node:sqlite`, D1) and the DB-path precedence and
> migration-discipline decisions (D4/D5/D9) remain the live precedent; the D2 flag-enablement /
> re-exec branch is vestigial under `engines.node` `>=26.13.1 <27` per the
> Status header. Implementation paths have moved to `packages/keiko-server/src/store/**` and
> `packages/keiko-cli/src/ui.ts` per ADR-0019. The original section text is preserved so the
> reasoning at the time is legible; treat any `src/ui/**` / `ui/lib/**` path and the Node 22
> experimental-flag apparatus as documentation of what was decided then, not a current contract.

### D1 — Storage engine: `node:sqlite` (built-in), zero new runtime dependencies

We will use the **built-in `node:sqlite` module** (`DatabaseSync`, `StatementSync`) as the
SQLite storage engine for the UI-local persistence layer. This is the decisive choice: it
preserves `dependencies: {}` and keeps all seven required CI checks (ADR-0002) unaffected,
because `node:sqlite` is a Node built-in and is not a dependency at all — it never appears in
`package.json`, `package-lock.json`, `npm audit`, `npm sbom --omit dev`, or `dependency-review`.

The module is present in all Node 22.x builds. The `@types/node@25.9.1` package (already in
`devDependencies`) ships `sqlite.d.ts` with `DatabaseSync` and `StatementSync`, so `tsc`
compiles a `node:sqlite` store with **no flag at compile time** — the flag is a runtime concern
only. On Node 22.22.x and later, the module loads without a runtime flag (emitting only an
`ExperimentalWarning`); on earlier 22.0–22.11 builds the `--experimental-sqlite` flag was
required. Because the `engines` pin is `">=22"` (not `">=22.22"`), the flag-enablement strategy
(D2) must be defensive.

**Reuse-unchanged invariant (explicit).** No file under
`src/{gateway,harness,workspace,tools,verification,workflows,audit}` is modified. All new code
is confined to `src/ui/**` (store module, route handlers, deps wiring), `tests/ui/**`,
`ui/lib/**` (frontend), `vitest.config.ts`, and `docs/adr/`. The acceptance gate is an empty
`git diff origin/dev -- src/{gateway,harness,workspace,tools,verification,workflows,audit}`.

### D2 — Flag-enablement strategy (three sites)

`node:sqlite` is experimental in Node 22.x and emits `ExperimentalWarning` when imported. Three
sites need explicit handling; the strategies differ by site.

**Site 1 — `keiko ui` runtime (`src/cli/ui.ts`).** We will add a detect-and-**re-exec** guard
at the top of the `keiko ui` entry path. If `node:sqlite` is not importable (throws
`ERR_UNKNOWN_BUILTIN_MODULE` or any other error), the guard re-spawns the current process with
`--experimental-sqlite` prepended to `process.execArgv`, inheriting stdio and forwarding
`SIGINT`/`SIGTERM` to the child process; the parent then propagates the child's exit code and
terminates. This covers Node 22.0–22.11 builds where the flag is required at runtime. On
22.22.x and later (where the module already loads) the guard exits immediately without spawning.
The re-exec is a single, self-contained guard function — not spread across the application. It
also handles the case where `keiko ui` is invoked directly (e.g. from CI smoke `node
dist/cli/index.js ui`) because the child inherits the same argv.

To avoid orphaned grandchild processes, the guard: (a) sets the child's `detached: false`
(default), (b) uses `stdio: 'inherit'`, (c) registers exactly one `SIGINT` and one `SIGTERM`
listener that signal the child then call `process.exit` — ensuring no second re-exec loop (the
child already has the flag, so the guard exits immediately on the child's first instruction).

**Site 2 — vitest (`npm test`, part of the required `ci` check).** We will add
`test.poolOptions.forks.execArgv: ['--experimental-sqlite',
'--disable-warning=ExperimentalWarning']` to `vitest.config.ts`. The `--experimental-sqlite`
flag ensures tests that import the store run on any Node 22.x build; `--disable-warning` keeps
test output clean on Node 22.22.x (where the flag is not required but the warning fires anyway
on import). The root `vitest.config.ts` already has `test.environment: "node"` and
`test.include: ["tests/**/*.test.ts"]`; this is a one-field addition to an existing
`defineConfig` call.

**Site 3 — `tsc`/build.** No flag is needed. TypeScript resolves `node:sqlite` through
`@types/node` at compile time; the flag is a runtime concept, invisible to the type checker.
The existing `npm run build` (`tsc` only) continues to work with no changes to `tsconfig.json`
or `package.json` scripts.

### D3 — Module boundary: `src/ui/store/**`

We will build the persistence layer as a dedicated module at `src/ui/store/**`. It is a **leaf
within the UI layer**: it is imported by `src/ui/deps.ts` and by route handlers, but it imports
nothing from the BFF's run/SSE/event machinery. It imports Node built-ins (`node:sqlite`,
`node:fs`, `node:path`, `node:os`) and nothing outside `src/ui/` (no harness, no audit, no
gateway). The module exports a typed `UiStore` port and a `createNodeUiStore(dbPath)` adapter
whose concrete implementation uses `DatabaseSync`.

```
src/ui/store/
  types.ts       — UiStore port, Project/Chat/ChatMessage/WorkflowRef types, typed errors
  errors.ts      — UiStoreError subclasses with stable codes (no stack traces)
  paths.ts       — resolveUiDbPath(explicit, env): string (mirrors src/audit/store.ts precedence)
  schema.ts      — SCHEMA_VERSION constant, CREATE TABLE statements, migration runner
  db.ts          — openDatabase(path): DatabaseSync, applyMigrations, file-permission hardening
  projects.ts    — listProjects, createProject, updateProject, deleteProject (SQL only)
  chats.ts       — listChats, createChat, updateChat, deleteChat (SQL only)
  messages.ts    — listMessages, createMessage (SQL only)
  validate.ts    — validateProjectPath, fail-closed, all rules in one place
  index.ts       — barrel re-exporting the public UiStore + factory
```

**No ad-hoc SQL in route handlers.** All SQL lives inside `src/ui/store/` modules. Route
handlers call typed methods on `UiStore`; they never construct SQL strings. This is a hard rule:
parameterized statements protect against SQL injection; enforcing the boundary prevents handlers
from adding ad-hoc queries that bypass that guarantee.

### D4 — `UiStore` port and `UiHandlerDeps` wiring

We will define a `UiStore` port (mirroring the `EvidenceStore` port in `src/audit/store.ts`)
that the concrete `createNodeUiStore` adapter implements. The port is the seam for testing.

```typescript
// src/ui/store/types.ts

export interface Project {
  readonly path: string;            // normalized absolute path (UNIQUE key)
  readonly name: string;            // display name (basename by default)
  readonly favorite: boolean;
  readonly createdAt: number;       // epoch ms
  readonly lastOpenedAt: number;    // epoch ms
}

export interface Chat {
  readonly id: string;              // opaque UUID
  readonly projectPath: string;     // FK → projects.path
  readonly title: string;
  readonly selectedModel: string;   // registry id ONLY (no provider details)
  readonly branchLabel: string | undefined;
  readonly status: "open" | "closed" | undefined;
  readonly createdAt: number;       // epoch ms
  readonly updatedAt: number;       // epoch ms
}

export interface ChatMessage {
  readonly id: string;              // opaque UUID
  readonly chatId: string;          // FK → chats.id
  readonly role: "user" | "assistant" | "system";
  readonly content: string;
  readonly timestamp: number;       // epoch ms
  // Lightweight workflow reference columns (nullable). No evidence/SSE payload duplication.
  readonly runId: string | undefined;
  readonly workflowId: string | undefined;
  readonly workflowStatus: "pending" | "running" | "completed" | "failed" | undefined;
  readonly shortResult: string | undefined;  // ≤ 200 chars, redacted before persist
}

export interface UiStore {
  // Projects
  readonly listProjects: () => readonly Project[];
  readonly createProject: (path: string, name?: string) => Project;
  readonly updateProject: (path: string, patch: Partial<Pick<Project, "name" | "favorite" | "lastOpenedAt">>) => Project;
  readonly deleteProject: (path: string) => void;

  // Chats
  readonly listChats: (projectPath: string) => readonly Chat[];
  readonly createChat: (projectPath: string, title: string, selectedModel: string, opts?: { branchLabel?: string }) => Chat;
  readonly updateChat: (id: string, patch: Partial<Pick<Chat, "title" | "selectedModel" | "branchLabel" | "status">>) => Chat;
  readonly deleteChat: (id: string) => void;

  // Messages
  readonly listMessages: (chatId: string) => readonly ChatMessage[];
  readonly createMessage: (msg: Omit<ChatMessage, "id">) => ChatMessage;

  // Lifecycle
  readonly close: () => void;
}
```

`UiStore` is added to `UiHandlerDeps` in `src/ui/deps.ts` as `readonly store: UiStore` and
wired in `buildUiHandlerDeps` via `createNodeUiStore(resolveUiDbPath(...))`. Every test that
exercises store-dependent handlers injects an in-memory `UiStore` (the `createInMemoryUiStore`
factory built alongside the real adapter) and never touches the filesystem.

**DB path precedence (mirrors `resolveEvidenceDir`).** `resolveUiDbPath(explicit, env)` in
`src/ui/store/paths.ts`:

1. An `explicit` option (e.g. `--ui-db` / a test injection).
2. The `KEIKO_UI_DATA_DIR` environment variable, resolved to `keiko-ui.db` inside that directory.
3. Default: `homedir()/.keiko/keiko-ui.db` — the user-level app-data directory, **not** a
   workspace directory. The DB must never reside inside a target repository (contrast with
   evidence, which is workspace-relative for co-location reasons — projects/chats are user-global,
   not per-repo).

Explicit `--ui-db` values and `KEIKO_UI_DATA_DIR` must be absolute, must stay outside the
current workspace except for its `.keiko` runtime state root, and must not point at a symlinked
database file or symlinked data directory.
The default app-data path remains `~/.keiko/keiko-ui.db`. All precedence branches validate the
joined database filename and SQLite's `-wal`, `-shm`, and `-journal` siblings. The shared
`keiko-security/fs-hardening` preflight rejects symlinks, non-regular or multiply linked leaves,
and symlinked ancestors before directory creation, SQLite open, or permission tightening. UI, memory and local-knowledge database factories recheck before each open, including corruption recovery, and emit a
body-free `sqlite.state-path.refused` event when a configured sink is available. Production
composition passes that sink into path resolution as well as initial and recovery opens, so an
earlier path refusal cannot silently prevent the later logging stage from running. This prevents
pre-existing repository-planted redirects; Node's pathname-only SQLite API does not provide an
atomic guarantee against concurrent replacement by the same operating-system user. The fixed,
root-owned macOS `/var` and `/tmp` aliases to `/private` are accepted; application-created links
below them are still refused.

One data folder belongs to one running Keiko. Before the store opens, the server takes an operating
system lock on `keiko-ui.db.owner` and keeps it until it ends; a second Keiko on the same folder is
refused before it reads or changes anything, because opening settles the work of an ended process.
A database that had to be put aside is named to the person in the app until they close the notice.

### D5 — Schema, PRAGMA user_version, and migration runner

**Chat continuity, schema v55 (#4155).** `chat_continuity_checkpoints` is private operational
Chat state in the existing database. One bounded, whitelisted JSON record per chat is bound to
history revision and message boundary, with a generation for transactional compare-and-swap
and a payload digest for integrity checking. Foreign-key cascades remove derived state with its
chat/boundary; revision changes invalidate it. Late completion of an earlier pending turn advances
the revision when later turns are already eligible. Ordinary append completion retains the
existing append-only behavior. Audit retention does not own these rows. See ADR-0172 D1 for
failure behavior, compatibility reads, content projection and asynchronous enrichment.

**Chat history discovery, schema v56 (#4155).** Complementary SQLite FTS5 word and trigram
indexes are external-content indexes of the existing private `chat_messages` table. They support
short identifiers and internal German compound fragments without creating another canonical
message or memory store. Transactional insert/delete/content-update triggers maintain both;
the migration backfills existing messages and enables FTS index secure deletion. Completed-turn
admission is applied before the bounded candidate limit and rechecked by the canonical resolver.
Current content projection still applies before any excerpt reaches the model. See ADR-0172 D2.

**Erasing chats (#5012).** FTS5 secure deletion looks every term of a removed message up in every
index segment. For the trigram index that is 13 ms or more per ordinary message, so deleting a chat
of 1,000 messages held the server for about 12 seconds. Every path that deletes chats therefore goes
through `store/chatErasure.ts`, which splits the work:

- _At once, in one transaction:_ the messages move to a reserved chat in a reserved project
  (`erased:…`), and the chats are removed together with every row
  that belongs to them or to their messages. The project and chat lists, chat history, search,
  export, memory learning and lookups by chat or message id do not return the reserved chats. A removal that fails
  or is interrupted leaves the chats as they were.
- _In the background:_ the text of the moved rows is overwritten in place, up to 25 messages or
  256 KiB at a time, and each overwritten row moves to a second reserved chat (`cleared:…`). Then the
  indexes are rewritten without its terms in small merge steps, the rows are
  deleted, the write-ahead log is truncated and the reserved project goes. Between two steps the
  server answers. Quitting and updating do not wait for it.

The transaction also records the owed work in `store_pending_scrubs`, so the next open finishes what
a crash interrupted; no schema version is needed. FTS5 drops the notes of removed rows only when a
merge writes the index's deepest level, so the scrub ends with a second merge that is made to do so.
The connection runs with `PRAGMA secure_delete = ON`, so freed content is overwritten. Deleting rows
makes SQLite move neighbouring rows between pages, and the old copy of a moved row is not
overwritten. No row is therefore deleted while another one still waits with its text.

Known limits:

- SQLite does not guarantee that the unused part of a page it reorganised earlier is overwritten;
  only writing the whole file anew does.
- Removing a project takes one step for all of its chats, about 0.2 to 0.4 seconds for 20,000
  messages. One message is never split, so one with 2 MB of text takes about 0.3 seconds in the
  background.

Rejected: deleting message by message with pauses keeps the full
12 seconds of work, and rebuilding the indexes in one statement holds the server for as long as the
whole history takes.

We will use `PRAGMA user_version` as the schema version counter. An ordered migration runner
in `src/ui/store/schema.ts` applies migrations idempotently, checking the current
`user_version` and running only the migrations whose index is >= the current version, then
bumping `user_version` to the new count. Migrations run inside a transaction; a failure rolls
back and surfaces a typed `UiStoreMigrationError`.

**One table outside the runner (#4885).** `chat_answer_cuts` (which stored answers the model cut
at its length limit) is created with `IF NOT EXISTS` after the migrations, without a version
number, so an older build that knows no such table still opens the store. It holds a closed reason
and a fingerprint, cascades with its message and may gain no column; see ADR-0128.

**v1 schema (initial):**

```sql
PRAGMA journal_mode = WAL;   -- WAL mode: readers never block writers; safe for single-process

CREATE TABLE projects (
  path          TEXT NOT NULL PRIMARY KEY,   -- normalized absolute path, UNIQUE
  name          TEXT NOT NULL,
  favorite      INTEGER NOT NULL DEFAULT 0,  -- 0 / 1 (SQLite boolean)
  created_at    INTEGER NOT NULL,            -- epoch ms
  last_opened_at INTEGER NOT NULL
) STRICT;

CREATE TABLE chats (
  id             TEXT NOT NULL PRIMARY KEY,  -- UUID v4
  project_path   TEXT NOT NULL REFERENCES projects(path) ON DELETE CASCADE,
  title          TEXT NOT NULL,
  selected_model TEXT NOT NULL,              -- registry id only
  branch_label   TEXT,
  status         TEXT,                       -- 'open' | 'closed' | NULL
  created_at     INTEGER NOT NULL,           -- epoch ms
  updated_at     INTEGER NOT NULL            -- epoch ms
) STRICT;

CREATE TABLE chat_messages (
  id              TEXT NOT NULL PRIMARY KEY, -- UUID v4
  chat_id         TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role            TEXT NOT NULL,             -- 'user' | 'assistant' | 'system'
  content         TEXT NOT NULL,
  timestamp       INTEGER NOT NULL,          -- epoch ms
  -- Lightweight workflow reference (nullable)
  run_id          TEXT,
  workflow_id     TEXT,
  workflow_status TEXT,                      -- 'pending' | 'running' | 'completed' | 'failed' | NULL
  short_result    TEXT                       -- ≤ 200 chars, redacted before persist
) STRICT;

CREATE INDEX idx_chats_project_path   ON chats(project_path);
CREATE INDEX idx_messages_chat_id     ON chat_messages(chat_id);
```

`STRICT` tables enforce column type constraints at the SQLite layer, providing a defense-in-depth
against mismatched inserts without a separate validation library.

**Workflow references are lightweight columns, not a separate table.** Per-message `run_id`,
`workflow_id`, `workflow_status`, and `short_result` columns cover the issue requirement without
duplicating evidence manifests, SSE payloads, or audit data. A separate `workflow_refs` table
would be warranted only if workflow metadata were queried independently of messages (e.g.
listed without message context) or if the columns grew beyond five. Three usages of the current
inline pattern must be observed before extracting it. This is recorded as a documented extension
point.

**User document context (#4157).** A user message may retain its validated extracted attachment
text in the additive `document_context_json` column. The visible `content` remains the human draft.
Only user rows accept this metadata; it uses the existing content redactor before persistence,
per-document and aggregate byte bounds, and the chat's existing deletion/retention lifecycle. No
original file or new attachment store is created. Gateway history composes the untrusted document
block before token accounting and compaction. The existing private FTS indexes include this text,
and archive recall applies the current content policy and credential floor within its existing
budgets. Activity Log evidence contains candidate counts and prompt-token counts, never document
names, IDs or text. The forward-only migration rebuilds the existing indexes transactionally.

**WAL mode.** `PRAGMA journal_mode = WAL` is set once at DB open. WAL allows concurrent reads
during a write and is the correct mode for a local single-writer, potentially multi-reader
process (e.g. a future CLI command that reads the DB while `keiko ui` is running). WAL is
applied before the migration runner and after `PRAGMA foreign_keys = ON` and the permission
hardening.

**Availability is derived, not persisted.** A project's directory may be deleted or moved after
it is registered. The store does **not** add an `available` column and does **not** silently
delete projects with missing paths. `listProjects` returns all rows; the BFF handler calls
`fs.existsSync(path)` at read time and includes an `available: boolean` field in the JSON
response, derived from that check. Missing paths remain listed as `available: false`. A developer
can see and explicitly delete a stale project. This preserves the history and makes the system
fail-open (show the record) rather than silently destructive (delete the record).

#### Durable Chat tool mutation intents (schemas 47–48, epic #4081)

The existing UiStore owns `chat_tool_mutations`, initially for the five Jira write operations.
It stores canonical user-turn references, actor/Pod identity, binding and authentication generation
counters, authority/action digests and closed lifecycle/outcome metadata. `authentication_generation`
is an integer invalidation counter; credential material remains exclusively in the existing vault.
No request, response body, private endpoint or token is copied into this journal.

A standalone `BEGIN IMMEDIATE` transaction with SQLite FULL-or-stronger synchronization records
possible dispatch before the caller may send HTTP. Nested transactions are refused because a
released savepoint is not a durable commit. A synchronous final guard may redeem existing approval
state in the same transaction; a denied guard rolls its changes back. One action digest per canonical
turn prevents a new model call ID from repeating that action. Writes within a turn are serialized,
with at most 32 retained single-write intents. The items of one approved backlog draft (ADR-0128,
#4178) are not single writes: schema 58 adds a nullable `batch_digest` (the digest of the approved
draft action) to the intent, and a batch has no count bound: the approved draft authorizes exactly
its own items, so an approved draft of any size is never cut by the per-turn bound, and the batch
does not use the single writes' allowance up. Admission reads only the turn's barrier rows (unknown
or in-flight writes) and, for single writes, their count, so it stays cheap for thousands of items. Unknown effects and acknowledged-but-unconfirmed outcomes
block further writes in that turn — batch items included — and so do in-flight writes, including
already prepared actions. A new explicitly admitted user turn has its own scope.

Response acknowledgement is stored separately from body parsing and later confirmation. Known
local rejection before dispatch, success, success without confirmation, unknown effect and no
dispatch are distinct. A non-2xx response after possible dispatch remains unknown: a status code
alone cannot prove that no mutation occurred, including proxy-generated replies. The one exception
(amended 2026-11-01, #4176) is a Jira client error other than 408, 409 and 429 that carries Jira's
own parsable error document: the composing caller proves it when settling, the write is `rejected`
and does not block the turn so the model can correct and retry (ADR-0128). 429, every 5xx and any
4xx without that document stay unknown.
The transport's diagnostic reason (such as permission denied or rate limited) remains separate
from this effect classification. Schema 48 repairs the earlier journal's retained post-dispatch
rejections to unknown before work resumes. An observed 2xx cannot be downgraded to unknown/rejected;
normal terminal settlement is immutable.
The server mutation composer connects this journal to the final Atlassian HTTP admission and
response-observation callbacks. Only the creator of a new intent executes provider code; replaying
prepared, in-flight or completed records never takes over execution. An unsettled replay reports
`pending`, a non-terminal result state distinct from stored terminal outcomes. It does not assert an
active executor or permit takeover: the same state covers orphaned records after restart. If current
admission or journal access prevents qualifying prior state, the composer also reports `pending`;
it cannot infer that a possibly earlier attempt had no effect. Only a retained settlement is replayed
as a terminal outcome. Metadata GET responses do not
acknowledge a mutation. Final dispatch repeats the composing owner's synchronous admission inside
the durable transaction, and a provider invocation may dispatch at most one mutation request.
Confirmed results require the operation's validated receipt identities. Failed terminal persistence
retains the journal barrier and returns an uncertain result rather than inventing completion.
Removing a message preserves its mutation tombstone; deleting its owning Chat removes the journal.
Registered body-free state events follow committed state. A pre-effect log failure prevents the
caller from proceeding, preserving the durable tombstone; terminal log failure cannot overwrite
an observed result. The existing loss ledger records failures of the logging sink.

This persistence primitive grants no execution authority. Consumer composition must supply current
binding, mode, grants/approvals and budgets, use the returned dispatch admission exactly once and
record the actual HTTP observation. Jira HTTP wiring and ordinary Chat integration are separate
acceptance requirements. This is local duplicate-dispatch suppression, not a universal exactly-once
or lost-update guarantee for Jira operations without atomic remote preconditions.

#### Durable chat creation intents (schema 46, issues #4040/#4043)

The existing private UiStore retains `chat_creation_intents` in the same transactional database.
One framed digest identifies the project and opaque creation request; a second binds the initial
title, requested model choice and branch. An omitted model is distinct from every explicit model;
the model originally elected for that automatic request belongs to the accepted chat result.
A replay recovers that result before current model admission, even if the default changed or is
now unavailable. Genuinely new creation retains its original model admission guards.
Pending Chat windows retain the same bounded, opaque creation request through browser-local and
shared workspace serialization. Independently connected browsers therefore replay the same intent
instead of substituting a window fallback. Persistence applies the canonical request-id grammar
and the unchanged secret-shape heuristic. The browser generates a fresh secure id outside that
heuristic, using at most 32 draws; exhaustion reports a body-free diagnostic before a window is
created. An accepted chat binding removes the pending request. Legacy unbound windows retain
their existing stable window identity; this reference grants no session or source authority.
New pending windows also capture the originating automatic or explicit model selection through
the existing session selection owner. A restored host forwards that same choice; its local model
catalog or selected conversation cannot reinterpret the request. Automatic selection still omits
`modelId`, and explicit selection retains the exact original id. The private server replay and
fresh readiness/authority guards remain authoritative. Legacy absence preserves existing behavior;
incomplete or unsafe new snapshots retain a closed unavailable marker and a visible, logged refusal
instead of falling back to a local election. Unsafe explicit selections refuse before window
acceptance. A successful canonical binding clears the pending identity and model metadata together.
A `BEGIN IMMEDIATE` transaction inserts the conversation and
intent together, or returns the existing conversation without reverting subsequent edits.
Conflicting parameters and closed or deleted targets are refused. The nullable chat reference
uses `ON DELETE SET NULL`, retaining a tombstone after chat or project deletion. The table stores
only those two digests and the chat reference, with no new copy of user text or browser authority.
The forward migration preserves existing conversations and drafts. Older readers continue to
reject a newer schema; this migration alone does not establish updater rollback compatibility.

#### Private Markdown instruction library (issue #4023)

Schema v42 adds `markdown_skills` and `markdown_skill_revisions` to this same private UI
database. The library is installation-local, independent of projects, and uses the existing
database permissions, transactional migration runner and `BEGIN IMMEDIATE` write boundary.
It adds no database engine, vector index or filesystem import path.

A plain UTF-8 `.md` upload is sufficient. The server validates the original bytes, removes an
optional UTF-8 BOM and normalizes CRLF/CR to LF once. It otherwise preserves the complete text;
frontmatter is ordinary text and confers no authority. A server-generated identity, immutable
revision, SHA-256 digest and byte count identify the saved body. Imported instructions are private
content, never public catalog metadata or Activity Log fields, and are not redacted into a
different instruction file. This database remains permission-protected plaintext, not encrypted
storage. Skill files must not be used as a credential store.

The bounded library accepts 128 KiB per file, 128 current skills, 16 MiB of retained revision
bodies and 10,000 revisions in total. Limits come from the shared Markdown skill contract.
Importing identical current content returns its existing identity; a different body with the
same display name creates a separate skill. Explicit replacement checks the current revision
and creates a new immutable revision. Old revisions remain readable until the skill is deleted;
deletion removes every revision and makes existing references unavailable. Deletion also checks
the current revision. SQLite transactions prevent stale updates and partial writes. Reads verify
the stored body's digest and byte count before returning it.

The additive `/api/skills` list/import, `/api/skills/:id` read/replace/delete and
`/api/skills/:id/export` routes require the existing paired app session. Mutations revalidate the
session after reading their bounded JSON upload; existing transport/CSRF gates still apply.
List responses contain metadata only. Explicit export returns a standalone `skill.md` download
payload with the saved normalized text. No import or export invokes a model, fetches a remote
resource or executes the document. `skills.library.operation` records action, lifecycle phase
and HTTP status on the existing Activity Log, without names, filenames or bodies.

### Protected skill selection and accepted turns (schema 43, #4024)

The same private store holds `markdown_skill_selections` (one explicit selection and optimistic
revision per chat) and `markdown_skill_turn_bindings` (the immutable revision accepted with a user
message). Binding and user-message insertion share a transaction. Neither table stores instruction
bodies. Legacy and unselected turns stay unselected after a later selection; retries resolve their
original revision. Replacing a library entry never upgrades an existing selection automatically.

Chat/message foreign keys cascade normal ownership cleanup. Skill references deliberately do not
cascade on library deletion: the historical identity remains and subsequent resolution refuses the
unavailable revision, rather than silently executing without the selected method. Selection changes
use the existing authenticated app session and body-free library lifecycle operation.

Canonical instructions remain in the library, outside compactable conversation history. Ordinary
Chat assembly reserves the complete prepared instructions in the existing non-evictable user-task
lane before fitting history. They count in the canonical final prompt estimate and are never traded
for output reserve. The existing context meter identifies their protected contribution separately;
that contribution is never scaled down to disguise an input-budget overflow. Context evidence
records only identity, revision, digest and estimated contribution. Folder, multiple-folder,
Knowledge Pod and mixed-source synthesis include the same complete instructions before their
existing prompt fitters allocate excerpts. The body does not enter retrieval queries, citations,
history summaries or evidence packs. Grounded prompt observations retain the protected share so the
context meter subtracts it from the already counted instruction share before displaying it.

Buffered, streaming and regeneration calls resolve the original turn binding. The existing Gateway
attempt-admission callback revalidates availability on physical retries without widening an
existing caller grant. Prompt preparation refuses an impossible protected scaffold before making a
compaction model call; compaction targets reserve the skill's share while compacting only task text.
The Chat Composer exposes upload, preview, selection, replacement, export and deletion in its
existing footer, with a visible selected-revision chip. Saving or replacing a file never activates
it. Selection changes refresh the context meter. Each send carries the observed selection revision;
a concurrent change refuses the send before persistence or model dispatch and preserves the draft.
An unpaired Composer sends an explicit no-skill precondition. Independently of that client
precondition, every productive selected-skill turn requires a live paired app session on the server
before persistence. Missing, numeric and null preconditions cannot grant authority. Buffered,
streaming, regeneration and grounded physical model attempts revalidate the request-bound session
identity and rotation through the existing app-session channel, including transport retries. A
revoked session fails closed. Legacy ordinary Chat without a selected skill retains its existing
behavior and does not renew a session merely by parsing a rejected request.

OpenCode and separate coding-workflow integration belong to #4025 under epic #3897, independently of
Chat epic #4022. They must reuse this library and preserve the same invariants through their own
final prompt owners. Until then the connected Git-description workflow refuses an active skill
explicitly; ordinary Chat remains available.

### Private composer drafts (schema 44, #4026)

The same permission-protected UI database retains one private text draft and monotonic revision
per chat in `chat_drafts`. The chat foreign key cascades deletion. The existing paired app session
guards reads and writes through `/api/chats/:id/draft`; writes revalidate the session after reading
the bounded request. A `BEGIN IMMEDIATE` compare-and-set rejects stale revisions. Empty text remains
an explicit revisioned tombstone, so an earlier writer cannot resurrect a cleared draft. Drafts
accept at most 256,000 characters and 256,000 UTF-8 bytes, using the existing chat-content limits.

Draft text remains outside browser storage, chat-list metadata and Activity Log records. The
existing `chat.draft.operation` lifecycle exposes only action, phase and HTTP status. Drafts inherit
this database's permission-protected plaintext storage; they introduce neither an encryption claim
nor a credential store. Attachments remain transient and are not represented as restored files.
ADR-0114 defines per-chat hydration, conflict resolution, acknowledged window closure, and the
unload warning while a private write or attachment remains unsaved.

#### Connector Pod bindings

Migration 87 stores GitHub Pod bindings in `chats.github_pod_state_json`. The value carries only
an opaque Pod identifier, a binding generation and a local connection timestamp. A GitHub binding
update preserves the bytes of `jira_state_json`. The migration moves the nested binding written by
preview builds out of that value and leaves existing Jira-only rows untouched. The released Jira
state decoder continues to read the Jira value with its existing closed schema. Downgrades remain
subject to the store's `user_version` compatibility guard.

The shared Pod invalidation owner clears affected Chat bindings, revokes their prior authority,
and interrupts generations whose source identity changed. Each connector retains its own verified
scope and credential generation. Deleting a GitHub Pod increments the affected Chats' binding
generations and records their unbinds at the delete correlation. Jira credential invalidation
preserves the independent GitHub binding.

Both Pod families use `localConnectorPodOwnerDigest`, `revokeChatPodAccess` and
`finishPodChatInvalidations` in
[`connector-pod-lifecycle.ts`](../../packages/keiko-server/src/connector-pod-lifecycle.ts) for the
owner identity, Chat grant revocation and affected-run interruption. `invalidateJiraPod` and
`invalidateGitHubPod` in [`chats.ts`](../../packages/keiko-server/src/store/chats.ts) call the same
`invalidatePodBindings` transaction for their respective persisted binding. The adapters find the
owner in the records that carry the corresponding authority:

- Jira's `listOwnedJiraPods`, `findOwnedJiraPod` and `isReadyJiraPod` in
  [`jiraPodAccess.ts`](../../packages/keiko-server/src/atlassian/jiraPodAccess.ts) find the caller's
  Data Center credentials by owner digest and Pod ID. Readiness uses verification status and
  checks for a pending operation. `jiraChatUpdateOptions` in
  [`jiraChatBindingPatch.ts`](../../packages/keiko-server/src/atlassian/jiraChatBindingPatch.ts)
  records that credential's authentication generation and verification revision in the Chat binding.
  `pendingLivePodOperation` and `updateLivePod` in
  [`atlassian-credential-custody.ts`](../../packages/keiko-connectors/src/atlassian-credential-custody.ts)
  advance the generations and persist the pending intent before rotating the same credential.
- GitHub's `requestAuthority` in
  [`podRoutes.ts`](../../packages/keiko-server/src/github/podRoutes.ts) captures the app-session
  rotation and owner for repository discovery and editing, then rechecks both across awaits. A
  token can prove access to multiple repositories, and a Pod selects a particular set. `#find` and
  `#original` in [`podRuntime.ts`](../../packages/keiko-server/src/github/podRuntime.ts) check the
  owner and edit revision on that Pod record. `#selection` proves the selected repositories through
  the bound connection. `resolve` rechecks its connection and scope generations. The write lease
  in `#commit` and `remove` protects the record, and `remove` detaches the Chats before removing it
  so a Chat-store failure leaves a valid retry against the same revision.

`withBoundJiraPod` and `withBoundGitHubPod` in
[`productionCodingRuntimeResolver.ts`](../../packages/keiko-server/src/coding-runtime/productionCodingRuntimeResolver.ts)
select the verified binding for the shared `consumeStartConfirmation` claim. `runPrivateFinalizer`
closes both services when that run ends. Both relay adapters use `bindPodRelayLifetime` and
`createPodRelayDisposer` in
[`connector-pod-relay.ts`](../../packages/keiko-server/src/coding-runtime/connector-pod-relay.ts) to
bind the relay signal to the run and share a single teardown among concurrent closes.

The relay entries have different admission and retirement rules:

- `CodingJiraPodService.entry` in
  [`codingJiraPodMcp.ts`](../../packages/keiko-server/src/coding-runtime/codingJiraPodMcp.ts) keys
  each entry by the Pod's authentication and verification generations, run and selected scopes.
  The scopes change which tools can appear in the catalog, including tools with durable approval
  and recovery records. `closeRun` finds every entry for the run. `forget` keeps the entry in the
  capacity limit until its idempotent disposal settles. `disposeEntry` releases pending human
  input and finishes registered private Jira sessions as well as closing the MCP endpoint and host.
- `CodingGitHubPodService.#entry` in
  [`codingGitHubPodMcp.ts`](../../packages/keiko-server/src/coding-runtime/codingGitHubPodMcp.ts) uses
  one entry per run because the catalog has one read scope. `#current` checks the chosen Pod and
  connection generations, and the invocation checks read scope again at effect time. `connections`
  retains the observed relay so a closed generation stays revoked. `closeRun` aborts the relay and
  keeps the run in the capacity limit until its endpoint and host have closed. It emits the
  correlated unbind once per confirmed binding, including a run that ended before opening an endpoint.

### D6 — Path validation policy (fail-closed)

All path validation for project paths is centralized in `src/ui/store/validation.ts`. No path
reaches the database without passing every check. The policy is:

1. **Null-byte rejection.** Any path containing `\x00` → `invalid_path` (400).
2. **Absolute POSIX-style path required.** Paths not starting with `/` → `invalid_path` (400).
   Windows drive-letter, UNC, and device-root forms are rejected in V1 rather than normalized
   cross-platform.
3. **No remote URL forms.** Paths matching `/^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//` (scheme + `//`)
   → `invalid_path` (400). This rejects `http://`, `file://`, `ssh://`, etc.
4. **No Windows/UNC path forms.** Reject `C:\repo`, `\\server\share\repo`,
   `//server/share/repo`, and backslash traversal segments such as `\..\`.
5. **Normalize and re-check.** `path.normalize(input)` followed by `path.resolve(input)` to
   produce the canonical absolute path; re-verify the result is still absolute.
6. **No trailing traversal residue.** Reject any path containing `/../` or ending in `/..` after
   normalization — defense in depth against edge cases not caught by `path.resolve`.
7. **`stat` as existing directory (CREATE only).** At project create time, the normalized path
   must `fs.statSync` as a directory (`stat.isDirectory() === true`). A regular file → 
   `path_not_directory` (400). A missing path → `path_not_found` (400). After creation,
   availability is computed on read (D5 note on derived availability), not re-validated on every
   mutation.
8. **Length cap.** Paths longer than 4096 characters → `invalid_path` (400).

**Stable error codes (for the `{ error: { code, message } }` envelope):**

| Violation | HTTP status | `code` |
|---|---|---|
| Null byte, non-absolute, remote URL, over-length, traversal residue | 400 | `invalid_path` |
| `stat` returns a non-directory | 400 | `path_not_directory` |
| `stat` throws (path not found) | 400 | `path_not_found` |
| Path already registered (UNIQUE violation on insert) | 409 | `project_exists` |
| Malformed request body | 400 | `invalid_request` |

### D7 — Route contract (additive to ADR-0011 D5)

We will add **ten new routes** to `src/ui/routes.ts`, dispatched from the same `routeRequest`
function that handles the existing twelve routes. They are a new dispatch branch for
`/api/projects` and `/api/chats` alongside the existing `/api/runs`, `/api/evidence`, and
`/api/workspace` branches. All responses use the existing `{ error: { code, message } }` error
envelope and `SECURITY_HEADERS` from `src/ui/headers.ts`. JSON body reading reuses the
`readBody` / `MAX_BODY_BYTES` pattern established in `src/ui/run-handlers.ts`. Every route is
GET/POST/PATCH/DELETE via HTTP method; resources are addressed by **query parameters** (not path
parameters for mutable entities), preserving static-export compatibility per ADR-0011 D1.

**New routes (numbered 13–22, additive to the D5 contract):**

| # | Method | Path | Query params | Notes |
|---|---|---|---|---|
| 13 | `GET` | `/api/projects` | — | Returns `{ projects: (Project & { available: boolean })[] }`, availability derived from `fs.existsSync` at read time. |
| 14 | `POST` | `/api/projects` | — | Body: `{ path: string, name?: string }`. Validates path (D6). Returns `201 { project: Project & { available: boolean } }`. |
| 15 | `PATCH` | `/api/projects` | `?path=...` | Body: `{ name?: string, favorite?: boolean }`. Returns `{ project: Project & { available: boolean } }`. 404 if unknown. |
| 16 | `DELETE` | `/api/projects` | `?path=...` | Cascades to chats + messages via `ON DELETE CASCADE`. Returns `204`. 404 if unknown. |
| 17 | `GET` | `/api/chats` | `?projectPath=...` | Returns `{ chats: Chat[] }` for the given project. 400 if `projectPath` is missing, except with `history=1`: that answers pages of the chats of every folder (ADR-0114). |
| 18 | `POST` | `/api/chats` | — | Body: `{ projectPath: string, title: string, selectedModel: string, branchLabel?: string }`. `selectedModel` must be an existing capability registry id with `kind === "chat"`. Returns `201 { chat: Chat }`. 404 if project unknown. |
| 19 | `PATCH` | `/api/chats` | `?id=...` | Body: `{ title?: string, selectedModel?: string, branchLabel?: string, status?: string }`. If present, `selectedModel` must be an existing capability registry id with `kind === "chat"`. Returns `{ chat: Chat }`. 404 if unknown. |
| 20 | `DELETE` | `/api/chats` | `?id=...` | Cascades to messages. Returns `204`. 404 if unknown. |
| 21 | `GET` | `/api/chats/messages` | `?chatId=...` | Returns `{ messages: ChatMessage[] }`. 400 if `chatId` missing. |
| 22 | `POST` | `/api/chats/messages` | — | Body: `{ chatId, role, content, timestamp, runId?, workflowId?, workflowStatus?, shortResult? }`. Returns `201 { message: ChatMessage }`. `shortResult` truncated to 200 chars + redacted before persist. |

`PATCH /api/projects` does not accept client-supplied timestamps. The implementation bumps
`last_opened_at` to `Date.now()` server-side for every accepted patch, mirroring the "touch on
open" pattern expected by the issue without trusting the browser clock.

**Static-export compatibility.** All ten new routes use fixed path strings and query
parameters — no `:param` path segments on mutable resources. The route matcher in
`src/ui/routes.ts` can match them exactly, just as it matches the existing twelve routes.

### Chat History deletion refinement (owner decision, 2026-09-29; amended by owner decision, 2026-11-10, #4335)

Chat History keeps deletion in two steps, because one click on a shifting list destroyed a chat the
person still needed. **Delete** on an active chat, and **Delete selected** in the Active tab, move
the conversations to the Deleted tab (the existing reversible `status: "closed"` PATCH); the
Deleted tab restores them. A permanent purge is offered only in the Deleted tab, per row or as
**Delete selected**, and always opens an explicit confirmation dialog that names the chat (or the
count) and states that it cannot be undone. Cancel, Escape and a backdrop click purge nothing.

Native checkboxes support selecting individual conversations or all conversations in the current
filtered tab. A shared Delete selected action snapshots only those visible selections. Changing
the tab or search clears selection; hidden conversations cannot enter the operation. The purge
reuses the existing project-scoped DELETE request and its matching irreversible-confirmation
contract, with at most four requests in flight. Attachment custody cleanup, serialized chat turns,
and server access validation remain enforced. Each successful purge publishes the existing
chat-deleted mutation. Failed moves or purges remain visible and selected for explicit retry;
successful ones are not retried. Keyboard selection supports Escape to clear and restores focus
after rows disappear. The existing Activity Log records correlated start/settlement counts and
durations for purges, and a body-free client diagnostic for a failed move, with no titles, paths,
chat content or response bodies.

### D8 — Security posture

**Parameterized statements only.** Every SQL statement in `src/ui/store/**` uses a
`StatementSync` prepared statement with `?` or named (`@name`) placeholders. No string
interpolation into SQL text. This is enforced structurally: all SQL text is a constant defined at
module scope; no function receives a SQL fragment as a parameter. This is the primary SQL
injection defense.

**Restrictive file permissions.** `src/ui/store/db.ts` applies `fs.chmodSync(dbPath, 0o600)` and
`fs.chmodSync(dirPath, 0o700)` (owner read/write only) after creating the DB file. This mirrors
ADR-0010's posture for the evidence directory and is consistent with SQLite WAL mode (which
creates `-wal` and `-shm` sidecar files in the same directory; those sidecars inherit the
directory's permissions at creation time on most OS configurations, but `db.ts` also chmods them
when present). Permissions are applied after `openDatabase` and before any migration, so the file
is never world-readable.

**No secrets or provider details persisted.** `selectedModel` stores the registry id only (e.g.
`"Mistral-Small-3.1-24B-Instruct-2503"`) — never an API key, provider URL, deployment mapping,
or authentication credential. The BFF accepts only capability registry entries with
`kind === "chat"`; the store layer also rejects URL-, JSON-, and secret-shaped values before they
can be written. A registry id can retain one trailing `@region` qualifier (letters, digits and
hyphens), as regional OpenAI-compatible gateways require. This does not admit email domains,
repeated qualifiers or credential-bearing URLs, and the existing length bound still applies.
The `short_result` column (chat messages) is redacted and truncated before persistence.
Grounded answer metadata uses the existing `deepRedactStrings(value, redactor)` on string
leaves before JSON serialization. A free-text redactor must never consume serialized JSON:
escaped quotes in code or quoted assignments can otherwise corrupt its structure. Retrieval
activity validation still runs before and after that redaction. The BFF uses the same
content-policy redactor for live payloads (ADR-0011 D9). Under the explicit deployment setting
`KEIKO_CONTENT_REDACTION=off` (#4098), resolved once at startup, the BFF composes the store with a
separate content redactor that preserves authorized private chat messages and grounded-answer
metadata while removing the credential floor and configured infrastructure-secret literals. The
unconditional redactor still serves `short_result` and audit data. The store never reads the
environment: composed without a content redactor, it projects content with its unconditional
redactor (fail closed). Default content redaction remains unchanged; no database migration or
historical unmasking is performed. Text saved under the preserving policy is not rewritten when the
deployment lowers the threshold: history rehydration and compaction redact it again, while the
recent verbatim turns of that conversation are resent as stored. Owner decision 2026-11-04: the
preserving policy is the default, `KEIKO_CONTENT_REDACTION=on` is the lowered threshold, and the tool
transcript follows the content redactor as well. No reasoning traces, no evidence
payloads, no SSE event data are stored in the DB.

**DB location never inside a target repository.** The default path is
`homedir()/.keiko/keiko-ui.db`. The `KEIKO_UI_DATA_DIR` env var and the `--ui-db` option allow
relocation (for tests: an OS-temp `mkdtemp` path) only to absolute, non-workspace, non-symlink
locations. The BFF enforces the app-data boundary by construction: `resolveUiDbPath` is called
once at server start, not per-request, so the DB path is stable and does not interact with
project path validation. Adding `~/.keiko/` to `.gitignore` is unnecessary (it is outside any
repository) but `~/.keiko/` is documented in the runbook as the app-data directory.

**Reuse-unchanged invariant.** Zero edits to `src/{gateway,harness,workspace,tools,
verification,workflows,audit}`. The existing twelve routes (ADR-0011 D5) are not modified; they
are regression-non-regressing by construction because they are wired independently.

### D9 — Concurrency model and WAL mode

`node:sqlite`'s `DatabaseSync` is **synchronous and single-threaded** — operations block the
event loop. The BFF is a single-process, single-thread Node server; there is no worker-thread or
child-process concurrency for the store. This is an honest constraint of `node:sqlite`'s design
in Node 22.x, and it is acceptable for a local developer UI: store operations (project list, chat
upsert) are fast (microseconds) and infrequent relative to the SSE/run lifecycle.

WAL mode (`PRAGMA journal_mode = WAL`) is set at DB open. WAL allows a reader to proceed
concurrently with a single writer at the SQLite level; in practice, for this single-process
server, WAL's primary benefit is that a crash or signal mid-write leaves the DB in a clean state
(WAL frames are rolled back or replayed on the next open), not a torn journal. The WAL sidecar
files (`keiko-ui.db-wal`, `keiko-ui.db-shm`) are part of the normal operation and are documented
in the runbook.

`DatabaseSync`'s blocking behaviour means the store must not be called from within an SSE event
callback or any hot path that could starve the event loop for meaningful durations. Route handlers
call the store synchronously and return immediately; this is the only call site pattern permitted.
Long-running store operations (bulk insert, vacuum) are out of scope.

### D10 — Scope fence

**In scope.** The `src/ui/store/**` module; `UiStore` port and `createNodeUiStore` adapter;
`createInMemoryUiStore` for tests; `UiHandlerDeps` wiring; nine new routes (D7); path validation
(D6); schema v1 and migration runner; DB permission hardening; `vitest.config.ts` flag addition
(D2 site 2); re-exec guard in `src/cli/ui.ts` (D2 site 1); frontend client stubs in `ui/lib/`
for the nine new routes; unit and integration tests under `tests/ui/store/**`.

**Out of scope.** Multi-user / RBAC / shared-DB; remote/hosted persistence; cross-device sync;
full-text search over message content; DB encryption at rest; storing evidence manifests or SSE
event payloads; the async-iterable `EventSink` upgrade (ADR-0011 D7); any edit to the frozen
core layers.

**Workflow-ref table extraction.** The four workflow reference columns on `chat_messages` are
inline (D5). Extracting them to a separate `workflow_refs` table is a documented extension point,
not Wave-2 scope. The criterion is: if workflow metadata is queried independently of messages
(e.g. a dedicated "run history" view), a separate table becomes the correct shape — add that as a
migration (`user_version` 2) under a follow-up issue.

## Consequences

### Positive

- **Zero new runtime dependencies.** `node:sqlite` is a built-in; `dependencies: {}` is
  unchanged. All seven required CI checks stay lean and green with no new audit surface, no SBOM
  expansion, and no license-review risk (ADR-0001, ADR-0002).
- **No native-addon compile risk.** `better-sqlite3` requires `node-gyp`; `node:sqlite` does not.
  Regulated-pilot installs on locked-down machines or CI environments without a C++ toolchain
  work without modification.
- **Real SQLite semantics.** ACID transactions, foreign-key cascades, `STRICT` table typing, WAL
  mode, and prepared statements — not a hand-rolled file format.
- **Injected DB path and in-memory store.** Tests inject a `mkdtemp` path or a
  `createInMemoryUiStore`, never touching the real `~/.keiko/` directory. The `UiStore` port
  mirrors the `EvidenceStore` pattern the team already knows.
- **Additive route contract.** Nine new routes at new paths; no existing route is modified;
  static-export compatibility is preserved by query-parameter addressing.
- **Availability is derived, not persisted.** Projects are never silently deleted; a stale entry
  is surfaced as `available: false`, preserving history and avoiding accidental data loss.
- **Fail-closed path validation.** Seven rules in one `validate.ts` function; no path reaches the
  DB without passing all of them.

### Negative

- **`node:sqlite` is experimental in Node 22.x.** API stability is not guaranteed across 22.x
  patch releases (though in practice the `DatabaseSync` / `StatementSync` surface has been stable
  since its introduction). Upgrading from Node 22 to 24 removes the experimental status entirely;
  Node 24 is the long-term resolution.
- **Re-exec guard complexity.** The guard in `src/cli/ui.ts` adds a code path that spawns a
  child process on early Node 22.x builds. It is tested independently, but it is non-trivial and
  must be maintained until the `engines` pin advances past 22.11.
- **Blocking event loop on store operations.** `DatabaseSync` is synchronous. While operations
  are fast and infrequent, any future bulk-write requirement would require a worker-thread
  migration. This is documented as a known constraint.
- **WAL sidecar files.** WAL mode creates `keiko-ui.db-wal` and `keiko-ui.db-shm` alongside
  `keiko-ui.db`. These are normal and safe but may surprise developers who inspect `~/.keiko/`
  directly.
- **Single-process, local-only persistence.** The DB cannot be shared across machines or users.
  This is a stated scope boundary for the local developer UI, not a bug.

### Neutral

- `homedir()/.keiko/keiko-ui.db` is the default DB path; `~/.keiko/` is outside any repository and
  does not need a `.gitignore` entry (contrast with `.keiko/evidence/` which IS inside the repo).
- A test-injected `KEIKO_UI_DATA_DIR` env var mirrors the data-directory precedence pattern used
  by other local Keiko stores.
- `STRICT` tables catch type mismatches at the SQLite level; no separate schema-validation
  library is needed.
- Cascade deletes (`ON DELETE CASCADE`) mean `deleteProject` removes all chats and messages for
  that project in one SQL operation without BFF-layer loop logic.

## Alternatives Considered

### Alternative 1: `better-sqlite3` (npm runtime dependency)

The most widely used Node SQLite wrapper. Synchronous API, well-documented, widely deployed.

- **Pros**: stable, production-grade, widely used; full SQLite feature set; no experimental
  status; excellent TypeScript types.
- **Cons**: it is a **runtime dependency** with a native addon (`node-gyp`, C++ build). Adding it
  to `dependencies` expands `npm audit --audit-level=high`, `npm sbom --omit dev`, and
  `dependency-review` — directly threatening the `Build, scan, SBOM, smoke` required check and
  the regulated-pilot supply-chain posture. A native addon also introduces compile-time risk on
  locked-down environments. Version churn introduces recurring CVE review obligations.
- **Why rejected**: violates the load-bearing zero-new-runtime-dependency invariant (ADR-0001,
  ADR-0011 D1). The supply-chain gate expansion is the decisive rejection reason; `node:sqlite`
  provides an equivalent synchronous API from the built-in without any of these costs.

### Alternative 2: `sql.js` (WASM-based SQLite)

`sql.js` ships a WASM build of SQLite that runs entirely in Node without native compilation.

- **Pros**: no native addon; deterministic WASM binary; well-tested SQLite semantics; the entire
  SQLite library is bundled in the WASM file, so the API surface is stable.
- **Cons**: it is still a **runtime dependency** (the WASM binary ships in the package); `npm
  audit`, `npm sbom --omit dev`, and `dependency-review` still see it. Persistence requires
  explicit manual export of the in-memory database to disk on every write and load on every open —
  awkward, non-atomic, and a source of data-loss risk. WASM execution adds startup latency on
  every `keiko ui` invocation.
- **Why rejected**: still a runtime dependency; the manual persist-on-write model is fragile
  compared to real SQLite file I/O; `node:sqlite` provides the same semantics with zero
  dependency and atomic WAL-mode writes.

### Alternative 3: Hand-rolled JSON / NDJSON file store

Store projects and chats as JSON files in `~/.keiko/ui/`, mirroring the evidence manifest
pattern (`src/audit/store.ts`).

- **Pros**: zero new dependency; no SQLite; directly inspectable by developers; trivially
  portable; mirrors an established pattern in the codebase.
- **Cons**: no real relational integrity — cascading deletes, FK constraints, and atomic
  multi-row updates require manual bookkeeping; concurrent-read safety requires file locking;
  queries (list chats for project, filter by date) require loading and filtering all records in
  memory; chat message history could grow to thousands of entries per chat, making full-file loads
  slow and wasteful; schema evolution requires bespoke migration code more fragile than
  `PRAGMA user_version` + SQL migrations.
- **Why rejected**: the issue requires a "SQLite-backed store" (explicit in the issue title).
  Beyond compliance with the issue, the relational query and cascade requirements of
  projects-with-chats-with-messages justify a real relational store. The evidence manifest
  pattern is the right shape for immutable, append-only audit records — not for mutable,
  relational chat history.

### Alternative 4: IndexedDB in the browser (no BFF persistence)

Store projects and chats in browser `IndexedDB` (or `localStorage`) rather than the Node BFF.

- **Pros**: no server-side storage; no DB file; no migration runner; well-supported browser API.
- **Cons**: directly violates the trust boundary (ADR-0011 D2): the browser is the untrusted
  presentation tier and holds no filesystem authority. A project's `path` is a server-side
  absolute filesystem path — persisting it in the browser means the browser learns real
  filesystem paths, which is a capability the design explicitly forbids. Browser storage is also
  per-origin and opaque to the CLI; `keiko evidence list` and future CLI commands that reference
  projects would have no access to browser storage. Data would be lost on private-browsing
  sessions or browser data clears.
- **Why rejected**: the boundary (server = authority, browser = presentation) is the
  foundational design principle of ADR-0011 D2. Persisting server-side filesystem paths in the
  browser violates it structurally. The BFF must own all stateful persistence.

### Alternative 5: SQLite via a separate microservice or worker thread

Run a SQLite store in a dedicated worker thread (via `worker_threads`) or a separate `sqlite3`
process so that DB operations do not block the main event loop.

- **Pros**: non-blocking event loop even for slow queries; cleaner async BFF handler code.
- **Cons**: significantly more complex: a worker thread needs a message-passing protocol and
  serialization layer; a separate process needs IPC; both add failure modes (worker crash,
  process death) with no recovery path specified; neither is needed for the actual workload
  (project list, chat upsert — microsecond operations on a local SSD). The `node:sqlite`
  documentation explicitly models `DatabaseSync` for synchronous single-threaded use.
- **Why rejected**: YAGNI. The workload does not justify the complexity. `DatabaseSync` is the
  correct synchronous API for a single-process BFF with infrequent, fast store operations. If a
  future requirement demands non-blocking SQLite (e.g. full-text search over thousands of
  messages), a worker-thread migration is a well-contained follow-up bounded by the `UiStore`
  port (the handler layer does not change).

## Related

- ADR-0001: Project Foundation and Toolchain — zero-runtime-dependency constraint (load-bearing);
  `src/ui/store/` module location within `src/ui/**`; strict TypeScript/ESM/LOC limits apply.
- ADR-0002: CI and Supply-Chain Security Baseline — seven byte-exact required checks whose green
  status this ADR preserves; `node:sqlite` as a built-in is invisible to `npm audit`, `npm sbom`,
  and `dependency-review`; `vitest.config.ts` `execArgv` addition is the only CI-touching change
  (it does not rename any job or step).
- ADR-0010: Audit Ledger and Evidence Manifests — `EvidenceStore` port pattern mirrored by
  `UiStore`; `resolveEvidenceDir` pattern mirrored by `resolveUiDbPath`; `createAuditRedactor` /
  `deepRedactStrings` reused for `short_result` redaction before persist; DB path is
  `~/.keiko/keiko-ui.db` (user-level, not workspace-relative, contrast with evidence's
  `.keiko/evidence/`).
- ADR-0011: Wave-1 User Interface and Packaging — `UiHandlerDeps` injection pattern extended;
  `SECURITY_HEADERS` + error envelope reused; static-export constraint governs query-parameter
  route addressing (D1); `readBody`/`MAX_BODY_BYTES` pattern reused; zero-runtime-dependency
  invariant (D1) is the decisive selection factor for `node:sqlite`; reuse-unchanged invariant
  (D2) applies identically.
- Issue #62: Add UI-local SQLite persistence for projects and chats.
- Issue #61: Parent epic.
- Node.js `node:sqlite` documentation: https://nodejs.org/docs/latest-v22.x/api/sqlite.html
- Node.js v22 release notes (SQLite built-in introduction): Node 22.5.0.

## Date

2026-05-30

### Ordinary Chat tool transcripts (#4091 / #4081)

Migration 50 adds a nullable `tool_transcript_json` column to existing user-message rows. The
canonical human message owns a bounded ordered list of structured call/result pairs and an optional
public read-consent card. The server-only store method atomically starts or settles a call, rejects
conflicting duplicate identities/results, applies the existing redactor and increments the existing
history revision. Terminal canonical turns cannot be updated. Legacy null rows retain their shape;
corrupt non-null transcripts fail closed. Coding History isolation also applies to this method.
This storage does not authorize or replay execution; authority, approvals and the mutation journal
retain those decisions. The registered Activity Log records only identity digests, phase and counts.

**2027-01-01.** A turn may consume its own live source reads. A stored read cannot
prove which current connection still permits every returned passage, especially in a mixed
request or after a reconnection. Later model requests omit both the read arguments and its
result. They keep the person's question, the displayed reply and mutation receipts. A new read
uses the current scope. V121 advances the history revision once for Chats with tool transcripts,
so earlier derived summaries lose their eligibility. The original conversation and transcripts
stay available in the local store. `chat.continuity.capture` reports the number of omitted reads.

### Repository removal and moved folders (#4666, #4667)

`DELETE /api/projects` removes a repository together with its chats, its messages and its single-root
workspace manifest in one transaction. A repository that still holds Coding tasks is refused with
`409 PROJECT_HAS_CODING_TASKS` unless the person confirmed with `removeCodingHistory=true`, which
deletes the tasks with it. The Coding Workbench asks for that confirmation as a second question whose
button answers only after the person ticked a box that names the deletion: no pause, button order or
click count, which depend on timing, language or font, decides it. That confirmation needs the paired app session that reading Coding History
needs: without it the route answers `404 CODING_HISTORY_UNAVAILABLE` before it looks for tasks
(ADR-0141 D6). A confirmed removal is then decided and written inside the Coding runtime's serial
lane, so no run can start in between. A run of this repository that is executing or holds the
runtime slot unsettled refuses it with `409 ACTIVE_RUN_CONFLICT`, so a run's history never vanishes under it; a run whose repository is not
known counts as this repository's. A run of another repository never refuses it, and a settled run
of this repository that still holds the slot after its undo window does not either: the removal
reaps it. The removed repository's own undo window closes only after the removal committed, so a
removal that fails leaves it open. The lane reads the repository's Coding tasks again before it
writes, so a plain removal that a first run's task overtook is withdrawn with `409
PROJECT_HAS_CODING_TASKS` and deletes nothing. A repository that is one root of a multi-root
workspace is refused with `409 PROJECT_IN_MULTI_ROOT_WORKSPACE` before anything is read or ended: the
person removes the folder from that workspace first.

In the same lane step the removal withdraws the repository's GitHub issue reading, and detaches the
active task-workspace binding when it points into the repository, read from the stored pointer, so a
drifted Local binding is detached too. After the commit it removes the settled Keiko task worktrees
the governed cleanup can prove are Keiko's and unchanged, keeps the others, and prunes the retained
runtime sessions of the removed Coding tasks that no running process holds. Each of these steps
reports its own failure once and leaves `project.removal` `partial`; none fails the removal, which is
committed.

The sealed image attachments of the removed chats are enumerated before the rows go and deleted only
after the commit. A vault that cannot be listed, or a record that cannot be read for another reason,
leaves the repository in place for a retry. A record that cannot be decrypted names no chat, so it
is neither deleted nor allowed to block the removal: it stays on disk and is counted as
`attachmentsUnreadable`. A failed deletion after the commit is reported once as a body-free
diagnostic and never fails the removal. The route records `project.removal`.

A folder that moved on disk registers at its new location without a conflict once its old location
is proven not to be it any more: the old path is gone, is no directory, or names another object. The
stale registration that still holds the folder's object identity then keeps its project but loses
that identity (ADR-0147 D1). A holder whose directory still is that object stays a
`409 PROJECT_EXISTS` conflict. A holder whose old path cannot be read at all (an inaccessible parent)
proves neither, so the registration is refused with `409 PROJECT_LOCATION_UNREADABLE` and the identity
stays where it is: restore access to the old location or remove its registration, then register the
folder again. A registration the operating system can no longer name stays listed as unavailable and
removable.

An ambient launch from a registered project keeps the existing opening time. It resolves a
different spelling of the launch directory through the project registration's canonical workspace
identity. An older project without a workspace manifest retains its existing row and its stored
opening time when the resolved directory matches. A folder explicitly selected for launch counts
as opened.
