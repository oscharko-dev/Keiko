import { NATIVE_SESSION_ANCESTRY_MAX_DEPTH } from "./opencodeNativeSessionTree.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { plantSymlinkOrSkip, WINDOWS_HOST } from "../../../../tests/support/symlink-fixture.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  createStateCodingSessionContinuity,
  retainedSessionRoot,
} from "./codingSessionContinuity.js";
import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import { OPENCODE_PERSISTENCE_SCHEMAS } from "./opencodePersistenceContract.js";
import {
  auditDatabase,
  createRetainedSessionStore,
  RETAINED_MEMORY_PROVENANCE_MAX,
  RETAINED_SESSION_LIMITS,
  type RetainedSessionLimits,
  retainedSessionKey,
  type RetainedSessionBinding,
  type RetainedSessionSource,
  type RetainedSessionStore,
} from "./opencodeSessionRetention.js";

const SESSION_ID = "ses_retained_1";
const WORKSPACE = "/work/space";
const VERSION = OPENCODE_PINNED_VERSION;
const NOW = 1_800_000_000_000;
const WORKSPACE_KEY = createHash("sha256").update("workspace").digest("hex");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-retained-session-"));
  roots.push(root);
  return root;
}

interface RuntimeDatabaseOptions {
  /** Rows to add to the tables a retained copy must not carry. */
  readonly rows?: Readonly<Record<string, number>>;
  readonly session?: Readonly<Record<string, unknown>>;
  readonly extraSessions?: number;
  /** Further sessions by id, each with its own row overrides (a subagent session names its parent). */
  readonly sessions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly messages?: number;
  /** Tables the runtime of this fixture does not have. */
  readonly without?: readonly string[];
  /** Schema changes applied after the runtime's own tables exist (a drift control). */
  readonly alter?: string;
  /** The admitted runtime whose tables the database has; the pinned one by default. */
  readonly schema?: string;
}

/**
 * A database with the pinned runtime's persistence contract: every table and column its
 * migrations create, untyped and unconstrained. The real runtime's own database is audited in
 * `opencodeNativeSessionResume.real.test.ts`.
 */
function runtimeDatabase(path: string, options: RuntimeDatabaseOptions = {}): void {
  const database = new DatabaseSync(path);
  try {
    createTables(database, options.without ?? [], options.schema ?? VERSION);
    if (options.alter !== undefined) database.exec(options.alter);
    insertSessions(database, options);
    insertMessages(database, options.messages ?? 3);
    insertRows(database, options.rows ?? {});
  } finally {
    database.close();
  }
}

function insertSessions(database: DatabaseSync, options: RuntimeDatabaseOptions): void {
  insertSession(database, SESSION_ID, options.session ?? {});
  for (let index = 0; index < (options.extraSessions ?? 0); index += 1) {
    insertSession(database, `ses_extra_${String(index)}`, {});
  }
  for (const [id, row] of Object.entries(options.sessions ?? {})) insertSession(database, id, row);
}

function createTables(database: DatabaseSync, without: readonly string[], version: string): void {
  const contract = OPENCODE_PERSISTENCE_SCHEMAS[version] ?? {};
  for (const [table, columns] of Object.entries(contract)) {
    if (without.includes(table)) continue;
    database.exec(`CREATE TABLE "${table}" (${columns.map((name) => `"${name}"`).join(", ")})`);
  }
}

function insertMessages(database: DatabaseSync, count: number): void {
  for (let index = 0; index < count; index += 1) {
    database
      .prepare("INSERT INTO session_message (id, session_id, data) VALUES (?, ?, ?)")
      .run(`msg_${String(index)}`, SESSION_ID, `SECRET-CONVERSATION-${String(index)}`);
  }
}

function insertRows(database: DatabaseSync, rows: Readonly<Record<string, number>>): void {
  for (const [table, count] of Object.entries(rows)) {
    for (let index = 0; index < count; index += 1) {
      database.prepare(`INSERT INTO "${table}" DEFAULT VALUES`).run();
    }
  }
}

function insertSession(
  database: DatabaseSync,
  id: string,
  overrides: Readonly<Record<string, unknown>>,
): void {
  const row = {
    id,
    directory: WORKSPACE,
    version: VERSION,
    parent_id: null,
    workspace_id: null,
    permission: null,
    revert: null,
    time_archived: null,
    time_suspended: null,
    doorbell: 0,
    ...overrides,
  };
  database
    .prepare(
      `INSERT INTO session_v2 (id, directory, version, parent_id, workspace_id, permission, revert,
         time_archived, time_suspended, doorbell) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.directory,
      row.version,
      row.parent_id as string | null,
      row.workspace_id as string | null,
      row.permission as string | null,
      row.revert as string | null,
      row.time_archived as number | null,
      row.time_suspended as number | null,
      row.doorbell,
    );
}

function binding(overrides: Partial<RetainedSessionBinding> = {}): RetainedSessionBinding {
  return {
    taskId: "task-1",
    workspaceKey: WORKSPACE_KEY,
    runtimeVersion: VERSION,
    maxInputTokens: 24_000,
    ...overrides,
  };
}

interface Fixture {
  readonly root: string;
  readonly storeRoot: string;
  readonly source: string;
  readonly store: RetainedSessionStore;
  clock: { value: number };
}

function fixture(
  database: RuntimeDatabaseOptions = {},
  limits?: Partial<RetainedSessionLimits>,
): Fixture {
  const root = tempRoot();
  const storeRoot = join(root, "retained");
  const source = join(root, "run", "state", "opencode.db");
  mkdirSync(join(root, "run", "state"), { recursive: true });
  runtimeDatabase(source, database);
  const clock = { value: NOW };
  return {
    root,
    storeRoot,
    source,
    clock,
    store: createRetainedSessionStore({ root: storeRoot, now: () => clock.value, limits }),
  };
}

function retain(
  f: Fixture,
  overrides: Partial<RetainedSessionBinding> = {},
): ReturnType<RetainedSessionStore["retain"]> {
  return f.store.retain({
    binding: binding(overrides),
    sessionId: SESSION_ID,
    directory: WORKSPACE,
    sourceDatabase: f.source,
  });
}

function checkout(
  f: Fixture,
  overrides: Partial<RetainedSessionBinding> = {},
  directory = WORKSPACE,
): { readonly destination: string; readonly result: ReturnType<RetainedSessionStore["checkout"]> } {
  const destination = join(f.root, `restored-${String(Math.random()).slice(2)}.db`);
  return {
    destination,
    result: f.store.checkout({
      binding: binding(overrides),
      directory,
      destinationDatabase: destination,
    }),
  };
}

function entryNames(f: Fixture): readonly string[] {
  return existsSync(f.storeRoot) ? readdirSync(f.storeRoot).sort() : [];
}

function entryDirectory(f: Fixture, taskId = "task-1"): string {
  return join(f.storeRoot, retainedSessionKey(taskId));
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

const USE = { memoryId: "mem-1", bodySha256: "a".repeat(64) };

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// A Windows host reports synthesized permission bits (0o666 for every writable file, whatever
// `chmod` was asked), so the owner-private modes are asserted where POSIX modes exist (#4068).
const itWithPosixModes = it.skipIf(WINDOWS_HOST);

describe("retaining a settled run's session state", () => {
  it("keeps a compacted, audited copy bound to the task and reports counts only", () => {
    const f = fixture();

    const result = retain(f);

    expect(result).toMatchObject({ ok: true, messageCount: 3, entryCount: 1, prunedCount: 0 });
    expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
    const manifest = JSON.parse(
      readFileSync(join(entryDirectory(f), "manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      schemaVersion: 1,
      taskId: "task-1",
      workspaceKey: WORKSPACE_KEY,
      runtimeVersion: VERSION,
      sessionId: SESSION_ID,
      maxInputTokens: 24_000,
      retainedAtMs: NOW,
    });
    expect(manifest.databaseSha256).toBe(sha256(join(entryDirectory(f), "opencode.db")));
    // Nothing of the conversation, the workspace path or an id outside the manifest is in it.
    expect(JSON.stringify(manifest)).not.toContain("SECRET-CONVERSATION");
    expect(JSON.stringify(manifest)).not.toContain(WORKSPACE);
  });

  itWithPosixModes("keeps the retained entry owner-private", () => {
    const f = fixture();

    expect(retain(f)).toMatchObject({ ok: true });
    expect(statSync(entryDirectory(f)).mode & 0o077).toBe(0);
    expect(statSync(join(entryDirectory(f), "opencode.db")).mode & 0o077).toBe(0);
  });

  it("only reads the source database and replaces an existing entry of the task as a whole", () => {
    const f = fixture();
    const before = sha256(f.source);
    expect(retain(f)).toMatchObject({ ok: true });
    const first = sha256(join(entryDirectory(f), "opencode.db"));

    f.clock.value += 1_000;
    runtimeDatabase(join(f.root, "second.db"), { messages: 5 });
    const second = f.store.retain({
      binding: binding(),
      sessionId: SESSION_ID,
      directory: WORKSPACE,
      sourceDatabase: join(f.root, "second.db"),
    });

    expect(sha256(f.source)).toBe(before);
    expect(second).toMatchObject({ ok: true, messageCount: 5, entryCount: 1 });
    expect(entryNames(f)).toHaveLength(1);
    expect(sha256(join(entryDirectory(f), "opencode.db"))).not.toBe(first);
  });

  it("retains what a write-ahead log of a live writer still holds", () => {
    const f = fixture();
    const writer = new DatabaseSync(f.source);
    try {
      writer.exec("PRAGMA journal_mode=WAL");
      writer.exec(
        `INSERT INTO session_message (id, session_id, data) VALUES ('msg_wal', '${SESSION_ID}', 'only in the log')`,
      );

      expect(retain(f)).toMatchObject({ ok: true, messageCount: 4 });
    } finally {
      writer.close();
    }
  });

  it("retains only committed WAL state while another connection holds a write transaction", () => {
    const f = fixture();
    const writer = new DatabaseSync(f.source);
    try {
      writer.exec("PRAGMA journal_mode=WAL");
      writer.exec("BEGIN IMMEDIATE");
      writer
        .prepare("INSERT INTO session_message (id, session_id, data) VALUES (?, ?, ?)")
        .run("msg_uncommitted", SESSION_ID, "UNCOMMITTED-CONTENT");

      expect(retain(f)).toMatchObject({ ok: true, messageCount: 3 });
      expect(checkout(f).result).toMatchObject({ ok: true, messageCount: 3 });
      writer.exec("COMMIT");
      expect(retain(f)).toMatchObject({ ok: true, messageCount: 4 });
      expect(checkout(f).result).toMatchObject({ ok: true, messageCount: 4 });
    } finally {
      writer.close();
    }
  });

  it("preserves the previous entry on an exclusive database lock and recovers after release", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    const previousDatabase = sha256(join(entryDirectory(f), "opencode.db"));
    const previousManifest = sha256(join(entryDirectory(f), "manifest.json"));
    const writer = new DatabaseSync(f.source);
    try {
      writer.exec("PRAGMA journal_mode=DELETE");
      writer.exec("BEGIN EXCLUSIVE");
      expect(() => retain(f)).toThrow(expect.objectContaining({ errcode: 5 }));
      expect(sha256(join(entryDirectory(f), "opencode.db"))).toBe(previousDatabase);
      expect(sha256(join(entryDirectory(f), "manifest.json"))).toBe(previousManifest);
      expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
      expect(checkout(f).result).toMatchObject({ ok: true, messageCount: 3 });
    } finally {
      writer.close();
    }
    expect(retain(f)).toMatchObject({ ok: true, messageCount: 3 });
  });

  it.each([
    ["a saved permission grant", { rows: { permission: 1 } }, "grant-present"],
    [
      "a session permission ruleset",
      { session: { permission: '[{"action":"*"}]' } },
      "grant-present",
    ],
    ["a credential", { rows: { credential: 1 } }, "credential-present"],
    ["an account", { rows: { account: 1 } }, "credential-present"],
    ["a control account", { rows: { control_account: 1 } }, "credential-present"],
    // #4271, #4546: an automation is retained only as the session's own prompt on a time, an
    // interval or a cron; one of no session is state Keiko never admits.
    ["an automation of no session", { rows: { automation: 1 } }, "schema-unknown", "schedule-rows"],
    // #4546: a linked machine's key is a credential-like row nothing in a native run writes.
    ["a linked machine", { rows: { machine: 1 } }, "schema-unknown", "machine-rows"],
    ["an inbox entry", { rows: { session_inbox: 1 } }, "pending-input"],
    ["a suspended session", { session: { time_suspended: 5 } }, "pending-input"],
    ["a session with a ringing doorbell", { session: { doorbell: 1 } }, "pending-input"],
    ["a session with no wake flag", { session: { doorbell: null } }, "pending-input"],
    ["a session with a text wake flag", { session: { doorbell: "0" } }, "pending-input"],
    ["a staged undo", { session: { revert: '{"messageID":"msg_1"}' } }, "revert-staged"],
    ["key-value state", { rows: { kv: 1 } }, "schema-unknown", "kv-rows"],
    ["a remote workspace", { rows: { workspace: 1 } }, "schema-unknown", "workspace-rows"],
    ["a background job", { rows: { job: 1 } }, "schema-unknown", "job-rows"],
    ["a stored blob", { rows: { blob: 1 } }, "schema-unknown", "blob-rows"],
    ["a blob reference", { rows: { blob_ref: 1 } }, "schema-unknown", "blob-rows"],
    ["a session asset", { rows: { session_asset: 1 } }, "schema-unknown", "blob-rows"],
    ["a second blob reference", { rows: { blob_ref_v2: 1 } }, "schema-unknown", "blob-rows"],
    ["a client sync row", { rows: { space: 1 } }, "schema-unknown", "space-rows"],
    ["another workspace directory", { session: { directory: "/elsewhere" } }, "session-mismatch"],
    ["another runtime version", { session: { version: "2.1.4" } }, "session-mismatch"],
    ["a child session", { session: { parent_id: "ses_parent" } }, "session-mismatch"],
    ["an archived session", { session: { time_archived: 4 } }, "session-mismatch"],
    ["a second session", { extraSessions: 1 }, "session-mismatch"],
    // #4546: a subagent session is retained only as the run's session's own descendant, under the
    // same checks as the run's session.
    [
      "a subagent session with a permission ruleset",
      { sessions: { ses_child: { parent_id: SESSION_ID, permission: '[{"action":"*"}]' } } },
      "grant-present",
    ],
    [
      "a suspended subagent session",
      { sessions: { ses_child: { parent_id: SESSION_ID, time_suspended: 5 } } },
      "pending-input",
    ],
    [
      "a subagent session with a staged undo",
      { sessions: { ses_child: { parent_id: SESSION_ID, revert: '{"messageID":"msg_1"}' } } },
      "revert-staged",
    ],
    [
      "a subagent session in another directory",
      { sessions: { ses_child: { parent_id: SESSION_ID, directory: "/elsewhere" } } },
      "session-mismatch",
    ],
    [
      "a session whose parent is not in the database",
      { sessions: { ses_orphan: { parent_id: "ses_gone" } } },
      "session-mismatch",
    ],
    [
      "two sessions that are each other's parent",
      { sessions: { ses_a: { parent_id: "ses_b" }, ses_b: { parent_id: "ses_a" } } },
      "session-mismatch",
    ],
    [
      "a subagent session deeper than the live session tree's bound",
      {
        sessions: Object.fromEntries(
          Array.from({ length: NATIVE_SESSION_ANCESTRY_MAX_DEPTH + 1 }, (_unused, index) => [
            `ses_depth_${String(index)}`,
            { parent_id: index === 0 ? SESSION_ID : `ses_depth_${String(index - 1)}` },
          ]),
        ),
      },
      "session-mismatch",
    ],
    [
      "a subagent session with an id the runtime does not mint",
      { sessions: { "child-1": { parent_id: SESSION_ID } } },
      "session-mismatch",
    ],
    ["an unknown schema", { without: ["permission"] }, "schema-unknown", "audit-unreadable"],
    // #3908 AC4: a schema beyond the producer's persistence contract is state no check examined.
    [
      "a table the runtime does not create, with a row",
      { alter: 'CREATE TABLE "extra_state" ("value"); INSERT INTO "extra_state" VALUES (1);' },
      "schema-unknown",
      "schema-drift",
    ],
    [
      "an empty table the runtime does not create",
      { alter: 'CREATE TABLE "extra_state" ("value");' },
      "schema-unknown",
      "schema-drift",
    ],
    [
      "a session column the runtime does not create",
      { alter: "ALTER TABLE session_v2 ADD COLUMN extra_grant;" },
      "schema-unknown",
      "schema-drift",
    ],
    [
      "a session column the runtime creates removed",
      { alter: "ALTER TABLE session_v2 DROP COLUMN resume_attempts;" },
      "schema-unknown",
      "schema-drift",
    ],
    [
      "a runtime table removed that no other check reads",
      { without: ["instruction_state"] },
      "schema-unknown",
      "schema-drift",
    ],
    [
      "a view",
      { alter: "CREATE VIEW extra_view AS SELECT id FROM session_v2;" },
      "schema-unknown",
      "schema-drift",
    ],
    [
      "a trigger",
      { alter: "CREATE TRIGGER extra_trigger AFTER INSERT ON kv BEGIN SELECT 1; END;" },
      "schema-unknown",
      "schema-drift",
    ],
  ] as const)("refuses a database that carries %s", (_name, database, reason, check?: string) => {
    const f = fixture(database);

    const result = retain(f);

    // A `schema-unknown` refusal names the audit check that failed (#3904), never content.
    expect(result).toEqual({ ok: false, reason, ...(check === undefined ? {} : { check }) });
    expect(entryNames(f)).toEqual([]);
  });

  // OpenCode 2.5.1 writes its sync epoch into every database at start and creates it again when
  // it finds none: process state the copy drops, while any other sync row still refuses it.
  it("drops the runtime's sync epoch from the copy and refuses every other sync row", () => {
    const epochRow =
      "INSERT INTO space (space, key, value, revision) VALUES ('', 'epoch', 'e-1', 0);";
    const f = fixture({ alter: epochRow });
    expect(retain(f)).toMatchObject({ ok: true, messageCount: 3 });
    const copy = new DatabaseSync(join(entryDirectory(f), "opencode.db"), { readOnly: true });
    try {
      expect(copy.prepare("SELECT COUNT(*) AS n FROM space").get()).toEqual({ n: 0 });
    } finally {
      copy.close();
    }
    for (const row of [
      "INSERT INTO space (space, key, value, revision) VALUES ('', 'floor:ui', '3', 0);",
      "INSERT INTO space (space, key, value, revision) VALUES ('ui', 'epoch', 'x', 1);",
    ]) {
      expect(retain(fixture({ alter: `${epochRow} ${row}` }))).toMatchObject({
        ok: false,
        reason: "schema-unknown",
        check: "space-rows",
      });
    }
  });

  // Lab finding on #4698: OpenCode 2.5.1 caches each MCP server's tool list in `kv` under
  // `mcp/tools/<digest>`, so every run that used an MCP server was refused. The pinned version
  // declares that cache re-derivable; any undeclared `kv` row still refuses the copy.
  it("drops the declared MCP tool cache from the copy and refuses every undeclared kv row", () => {
    const kv = (key: string): string =>
      `INSERT INTO kv (key, value, time_created, time_updated) VALUES ('${key}', '{}', 1, 1);`;
    const cache = `${kv(`mcp/tools/${"a".repeat(64)}`)} ${kv("automation:leader")} ${kv("project.icon.discovery_version")}`;
    const f = fixture({ alter: cache });
    expect(retain(f)).toMatchObject({ ok: true, messageCount: 3 });
    const copy = new DatabaseSync(join(entryDirectory(f), "opencode.db"), { readOnly: true });
    try {
      expect(copy.prepare("SELECT COUNT(*) AS n FROM kv").get()).toEqual({ n: 0 });
    } finally {
      copy.close();
    }
    for (const key of [
      "mcp/toolsX",
      "mcp_tools/a",
      "other/mcp/tools/a",
      "mcp/resources/a",
      "mcp/tools/b",
      `mcp/tools/${"0".repeat(65)}`,
      `mcp/tools/${"A".repeat(64)}`,
      `mcp/tools/${"g".repeat(64)}`,
    ]) {
      expect(retain(fixture({ alter: `${cache} ${kv(key)}` }))).toMatchObject({
        ok: false,
        reason: "schema-unknown",
        check: "kv-rows",
      });
    }
  });

  it("refuses an MCP cache lookalike with a trailing NUL in the key", () => {
    const f = fixture({
      alter: `INSERT INTO kv (key, value, time_created, time_updated)
        VALUES ('mcp/tools/${"1".repeat(64)}' || char(0), '{}', 1, 1);`,
    });
    expect(retain(f)).toMatchObject({ ok: false, reason: "schema-unknown", check: "kv-rows" });
  });

  // #4698 review: the dropped cache may carry connector instructions, tool descriptions and skills;
  // none of their bytes may survive on a free page of the published copy.
  it("leaves no byte of the dropped MCP tool cache in the published copy", () => {
    const marker = "connector-instruction-residue-4698";
    const value = JSON.stringify({ description: marker.repeat(200) });
    const f = fixture({
      alter: `INSERT INTO kv (key, value, time_created, time_updated) VALUES ('mcp/tools/${"c".repeat(64)}', '${value}', 1, 1);`,
    });
    expect(readFileSync(f.source).includes(marker)).toBe(true);
    expect(retain(f)).toMatchObject({ ok: true });
    expect(readFileSync(join(entryDirectory(f), "opencode.db")).includes(marker)).toBe(false);
  });

  // #4546: a turn that ran subagents leaves their sessions under the run's session. The task keeps
  // its native session all the same; only the run's own session's messages are counted.
  it("retains the run's session with the subagent sessions its turns spawned", () => {
    const f = fixture({
      sessions: {
        ses_child: { parent_id: SESSION_ID },
        ses_grandchild: { parent_id: "ses_child" },
        ...Object.fromEntries(
          Array.from({ length: NATIVE_SESSION_ANCESTRY_MAX_DEPTH - 2 }, (_unused, index) => [
            `ses_deep_${String(index)}`,
            { parent_id: index === 0 ? "ses_grandchild" : `ses_deep_${String(index - 1)}` },
          ]),
        ),
      },
    });

    expect(retain(f)).toMatchObject({
      ok: true,
      messageCount: 3,
      subagentSessionCount: NATIVE_SESSION_ANCESTRY_MAX_DEPTH,
    });
    expect(checkout(f).result).toMatchObject({ ok: true, sessionId: SESSION_ID, messageCount: 3 });
  });

  it("refuses a run whose own session is a subagent session of another root", () => {
    const f = fixture({ session: { parent_id: "ses_root" }, sessions: { ses_root: {} } });

    expect(retain(f)).toEqual({ ok: false, reason: "session-mismatch" });
  });

  it("refuses a runtime version without a producer-derived persistence contract", () => {
    const f = fixture({ session: { version: "9.9.9" } });

    expect(retain(f, { runtimeVersion: "9.9.9" })).toEqual({
      ok: false,
      reason: "schema-unknown",
      check: "schema-drift",
    });
    expect(entryNames(f)).toEqual([]);
  });

  // #4359: Keiko admits exactly one OpenCode. A database of an earlier producer has no persistence
  // contract any more, so it is refused whatever it holds; a session of such a run is not resumed.
  it.each(["2.1.4", "2.0.10"])("refuses a database of the retired producer %s", (version) => {
    const f = fixture({ session: { version } });

    expect(retain(f, { runtimeVersion: version })).toMatchObject({
      ok: false,
      reason: "schema-unknown",
    });
    expect(entryNames(f)).toEqual([]);
  });

  it("refuses an unrelated session id and a database that is not one", () => {
    const f = fixture();
    expect(
      f.store.retain({
        binding: binding(),
        sessionId: "ses_other",
        directory: WORKSPACE,
        sourceDatabase: f.source,
      }),
    ).toEqual({ ok: false, reason: "session-mismatch" });

    writeFileSync(f.source, "this is not a database");
    expect(retain(f)).toEqual({ ok: false, reason: "schema-unknown", check: "copy-unreadable" });
    expect(retain({ ...f, source: join(f.root, "missing.db") })).toEqual({
      ok: false,
      reason: "database-missing",
    });
    expect(entryNames(f)).toEqual([]);
  });

  it("refuses a session longer than the runtime's own history read admits", () => {
    const f = fixture({ messages: 5 }, { maxMessages: 4 });

    expect(retain(f)).toEqual({ ok: false, reason: "database-oversized" });
    expect(entryNames(f)).toEqual([]);
  });

  it("refuses an oversized database and leaves the task's previous entry as it was", () => {
    const f = fixture({}, { maxDatabaseBytes: 200_000 });
    expect(retain(f)).toMatchObject({ ok: true });
    const kept = sha256(join(entryDirectory(f), "opencode.db"));

    runtimeDatabase(join(f.root, "big.db"), { messages: 3 });
    const big = new DatabaseSync(join(f.root, "big.db"));
    big.exec(`UPDATE session_message SET data = '${"x".repeat(400_000)}'`);
    big.close();
    const result = f.store.retain({
      binding: binding(),
      sessionId: SESSION_ID,
      directory: WORKSPACE,
      sourceDatabase: join(f.root, "big.db"),
    });

    expect(result).toEqual({ ok: false, reason: "database-oversized" });
    expect(sha256(join(entryDirectory(f), "opencode.db"))).toBe(kept);
    expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
  });

  it.each([
    ["an unsafe task id", { taskId: "../escape" }],
    ["a workspace key that is not a digest", { workspaceKey: "workspace" }],
    ["a malformed version", { runtimeVersion: "2.1" }],
    ["a window of zero", { maxInputTokens: 0 }],
    ["an invalid model route digest", { continuationRouteDigest: "not-a-digest" }],
  ])("refuses a binding with %s before touching the disk", (_name, overrides) => {
    const f = fixture();

    expect(retain(f, overrides)).toEqual({ ok: false, reason: "session-mismatch" });
    expect(existsSync(f.storeRoot)).toBe(false);
  });

  it("refuses a store root that is a symbolic link", (context) => {
    const f = fixture();
    mkdirSync(join(f.root, "elsewhere"));
    plantSymlinkOrSkip(context, join(f.root, "elsewhere"), f.storeRoot, "dir");

    // A store that cannot be trusted is a failure for the caller to record, not a refusal.
    expect(() => retain(f)).toThrow("retained-root-invalid");
    expect(readdirSync(join(f.root, "elsewhere"))).toEqual([]);
  });

  it.runIf(process.platform === "win32")(
    "refuses a Windows directory junction as the store root",
    () => {
      const f = fixture();
      const target = join(f.root, "elsewhere");
      mkdirSync(target);
      symlinkSync(target, f.storeRoot, "junction");

      expect(() => retain(f)).toThrow("retained-root-invalid");
      expect(readdirSync(target)).toEqual([]);
    },
  );

  it.each(["checkout", "prune", "remove"] as const)(
    "refuses a redirected retention root during %s without touching its target",
    (operation) => {
      const f = fixture();
      expect(retain(f)).toMatchObject({ ok: true });
      const target = join(f.root, "redirected");
      renameSync(f.storeRoot, target);
      symlinkSync(target, f.storeRoot, process.platform === "win32" ? "junction" : "dir");
      const entry = join(target, retainedSessionKey("task-1"));
      const databaseBefore = sha256(join(entry, "opencode.db"));
      const manifestBefore = sha256(join(entry, "manifest.json"));

      expect(() => {
        if (operation === "checkout") return checkout(f);
        if (operation === "prune") return f.store.prune(() => false);
        f.store.remove("task-1");
      }).toThrow("retained-root-invalid");
      expect(sha256(join(entry, "opencode.db"))).toBe(databaseBefore);
      expect(sha256(join(entry, "manifest.json"))).toBe(manifestBefore);
      expect(readdirSync(target)).toEqual([retainedSessionKey("task-1")]);
    },
  );

  it("throws, rather than reporting a missing database, when the source cannot be examined", () => {
    const f = fixture();

    expect(() =>
      f.store.retain({
        binding: binding(),
        sessionId: SESSION_ID,
        directory: WORKSPACE,
        // Past every host's name limit: POSIX refuses a component over 255 bytes, while Windows
        // answers ENOENT up to its 32,767-character path limit and ENAMETOOLONG only beyond it.
        sourceDatabase: join(f.root, "x".repeat(40_000)),
      }),
    ).toThrow(/ENAMETOOLONG/u);
    expect(existsSync(f.storeRoot) ? entryNames(f) : []).toEqual([]);
  });
});

describe("checking a retained entry out for a resuming run", () => {
  it("records startup removal of a redirected entry without exposing or changing its target", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    const target = join(f.root, "outside-entry");
    renameSync(entryDirectory(f), target);
    const before = sha256(join(target, "opencode.db"));
    symlinkSync(target, entryDirectory(f), process.platform === "win32" ? "junction" : "dir");
    mkdirSync(join(f.root, "coding-runtime"));
    renameSync(f.storeRoot, retainedSessionRoot(f.root));
    const log = createBufferedServerLogSink();

    createStateCodingSessionContinuity({
      stateDir: f.root,
      retention: undefined,
      history: { get: () => ({}), forRun: () => undefined },
      activityLog: log,
    });

    expect(readdirSync(retainedSessionRoot(f.root))).toEqual([]);
    expect(sha256(join(target, "opencode.db"))).toBe(before);
    expect(log.events).toHaveLength(1);
    const [event] = log.events;
    expect(event).toMatchObject({
      op: "coding-runtime.session-continuity",
      correlationId: "session-retention-startup",
      extra: { action: "prune", outcome: "pruned", prunedCount: 1, entryCount: 0 },
    });
    expectActivityLogProof(
      "coding-runtime.session-continuity.emitted-line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(JSON.stringify(event)).not.toContain(f.root);
  });

  it.each(["checkout", "prune"] as const)(
    "refuses a redirected retained entry during %s without traversing its target",
    (operation) => {
      const f = fixture();
      expect(retain(f)).toMatchObject({ ok: true });
      const entry = entryDirectory(f);
      const target = join(f.root, "outside-entry");
      renameSync(entry, target);
      symlinkSync(target, entry, process.platform === "win32" ? "junction" : "dir");
      const databaseBefore = sha256(join(target, "opencode.db"));
      const manifestBefore = sha256(join(target, "manifest.json"));

      if (operation === "checkout") {
        const { result, destination } = checkout(f);
        expect(result).toEqual({ ok: false, reason: "integrity-failed", removed: true });
        expect(existsSync(destination)).toBe(false);
      } else {
        expect(f.store.prune()).toMatchObject({ invalid: 1, entryCount: 0 });
      }
      expect(existsSync(entry)).toBe(false);
      expect(sha256(join(target, "opencode.db"))).toBe(databaseBefore);
      expect(sha256(join(target, "manifest.json"))).toBe(manifestBefore);
    },
  );

  it.each([
    ["manifest.json", 0o600],
    ["opencode.db", 0o600],
    ["manifest.json", 0o400],
    ["opencode.db", 0o400],
  ] as const)(
    "refuses a retained %s with another hard link at mode %i without changing that file",
    (name, mode) => {
      const f = fixture();
      expect(retain(f)).toMatchObject({ ok: true });
      const outside = join(f.root, `outside-${name}`);
      linkSync(join(entryDirectory(f), name), outside);
      chmodSync(outside, mode);
      const before = sha256(outside);
      const modeBefore = statSync(outside).mode;

      const { result, destination } = checkout(f);
      expect(result).toEqual({ ok: false, reason: "integrity-failed", removed: true });
      expect(existsSync(destination)).toBe(false);
      expect(existsSync(entryDirectory(f))).toBe(false);
      expect(sha256(outside)).toBe(before);
      expect(statSync(outside).mode).toBe(modeBefore);
    },
  );

  it("places a verified copy and reports the session and its age, never its content", () => {
    const f = fixture();
    retain(f);
    f.clock.value += 5_000;

    const { destination, result } = checkout(f);

    expect(result).toEqual({
      ok: true,
      sessionId: SESSION_ID,
      databaseBytes: statSync(destination).size,
      messageCount: 3,
      ageMs: 5_000,
    });
    expect(sha256(destination)).toBe(sha256(join(entryDirectory(f), "opencode.db")));
    // The entry is untouched: another run of the task, or a fork, can take it again.
    expect(checkout(f).result).toMatchObject({ ok: true });
  });

  itWithPosixModes("places the checked-out copy owner-private", () => {
    const f = fixture();
    retain(f);

    const { destination, result } = checkout(f);

    expect(result).toMatchObject({ ok: true });
    expect(statSync(destination).mode & 0o077).toBe(0);
  });

  it("admits a window at least as large as the one the history was built under", () => {
    const f = fixture();
    retain(f);

    expect(checkout(f, { maxInputTokens: 24_000 }).result).toMatchObject({ ok: true });
    expect(checkout(f, { maxInputTokens: 48_000 }).result).toMatchObject({ ok: true });
  });

  it("answers no-retained-state when the task has no entry", () => {
    const f = fixture();

    expect(checkout(f).result).toEqual({ ok: false, reason: "no-retained-state", removed: false });
  });

  it("refuses another task's entry by key and by manifest", () => {
    const f = fixture();
    retain(f);

    expect(checkout(f, { taskId: "task-2" }).result).toMatchObject({
      ok: false,
      reason: "no-retained-state",
    });
    // A manifest naming another task under this task's key is not this task's entry.
    const manifestPath = join(entryDirectory(f), "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, taskId: "task-2" }));
    expect(checkout(f).result).toMatchObject({ ok: false, reason: "integrity-failed" });
  });

  it.each([
    [
      "another workspace",
      { workspaceKey: createHash("sha256").update("other").digest("hex") },
      "workspace-changed",
    ],
    ["another runtime version", { runtimeVersion: "2.1.5" }, "version-changed"],
  ] as const)("refuses %s and removes the entry for good", (_name, overrides, reason) => {
    const f = fixture();
    retain(f);

    const refused = checkout(f, overrides);

    expect(refused.result).toEqual({ ok: false, reason, removed: true });
    expect(existsSync(refused.destination)).toBe(false);
    expect(entryNames(f)).toEqual([]);
    expect(checkout(f).result).toMatchObject({ reason: "no-retained-state" });
  });

  it("refuses a smaller window but keeps the entry for a run that can take it", () => {
    const f = fixture();
    retain(f);

    const refused = checkout(f, { maxInputTokens: 8_000 });

    expect(refused.result).toEqual({ ok: false, reason: "window-shrunk", removed: false });
    expect(existsSync(refused.destination)).toBe(false);
    expect(checkout(f, { maxInputTokens: 24_000 }).result).toMatchObject({ ok: true });
  });

  it("restores required reasoning across runs only for the same model route", () => {
    const f = fixture();
    const continuationRouteDigest = "a".repeat(64);
    expect(retain(f, { continuationRouteDigest })).toMatchObject({ ok: true });
    // A new server/store instance models a later run; no ephemeral receipt is needed.
    const next = { ...f, store: createRetainedSessionStore({ root: f.storeRoot, now: () => NOW }) };
    expect(checkout(next, { continuationRouteDigest }).result).toMatchObject({ ok: true });
    const changed = checkout(next, { continuationRouteDigest: "b".repeat(64) });
    expect(changed.result).toEqual({ ok: false, reason: "model-route-changed", removed: false });
    expect(existsSync(changed.destination)).toBe(false);
    expect(checkout(next, { continuationRouteDigest }).result).toMatchObject({ ok: true });
  });

  it.each([undefined, "b".repeat(64)])(
    "refuses legacy or different route provenance (%s)",
    (stored) => {
      const f = fixture();
      retain(f, stored === undefined ? {} : { continuationRouteDigest: stored });
      expect(checkout(f, { continuationRouteDigest: "a".repeat(64) }).result).toEqual({
        ok: false,
        reason: "model-route-changed",
        removed: false,
      });
    },
  );

  it("refuses an expired entry without reading its database and removes it", () => {
    const f = fixture();
    retain(f);
    f.clock.value += RETAINED_SESSION_LIMITS.maxAgeMs + 1;

    expect(checkout(f).result).toEqual({ ok: false, reason: "expired", removed: true });
    expect(entryNames(f)).toEqual([]);
  });

  it("refuses a database that changed after it was retained and leaves no copy behind", () => {
    const f = fixture();
    retain(f);
    const database = join(entryDirectory(f), "opencode.db");
    const tampered = new DatabaseSync(database);
    tampered.exec(
      "INSERT INTO session_message (id, session_id, data) VALUES ('msg_forged', 'ses_retained_1', 'forged')",
    );
    tampered.close();

    const refused = checkout(f);

    expect(refused.result).toEqual({ ok: false, reason: "integrity-failed", removed: true });
    expect(existsSync(refused.destination)).toBe(false);
    expect(entryNames(f)).toEqual([]);
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["an extra field", JSON.stringify({ extra: true })],
  ])("refuses a manifest that is %s", (_name, text) => {
    const f = fixture();
    retain(f);
    writeFileSync(join(entryDirectory(f), "manifest.json"), text);

    expect(checkout(f).result).toMatchObject({ ok: false, reason: "integrity-failed" });
  });

  it("hands back the memory text a session holds, at the bound and with the longest ids", () => {
    const f = fixture();
    const memories = Array.from({ length: RETAINED_MEMORY_PROVENANCE_MAX }, (_, index) => ({
      memoryId: `${String(index).padStart(4, "0")}${"m".repeat(252)}`,
      bodySha256: sha256Text(String(index)),
    }));
    const provenance = { memories, complete: true };
    f.store.retain({
      binding: binding(),
      sessionId: SESSION_ID,
      directory: WORKSPACE,
      sourceDatabase: f.source,
      memoryProvenance: provenance,
    });

    expect(checkout(f).result).toMatchObject({ ok: true, memoryProvenance: provenance });
  });

  it("keeps a memory the session only possibly holds marked as possible", () => {
    const f = fixture();
    const provenance = {
      memories: [USE, { ...USE, memoryId: "m-2", possible: true as const }],
      complete: true,
    };
    f.store.retain({
      binding: binding(),
      sessionId: SESSION_ID,
      directory: WORKSPACE,
      sourceDatabase: f.source,
      memoryProvenance: provenance,
    });

    expect(checkout(f).result).toMatchObject({ ok: true, memoryProvenance: provenance });
  });

  it("keeps an earlier value the session holds marked by its role", () => {
    const f = fixture();
    const provenance = {
      memories: [
        USE,
        { ...USE, memoryId: "m-old", role: "earlier" as const },
        { ...USE, memoryId: "m-old-2", role: "earlier" as const, possible: true as const },
      ],
      complete: true,
    };
    f.store.retain({
      binding: binding(),
      sessionId: SESSION_ID,
      directory: WORKSPACE,
      sourceDatabase: f.source,
      memoryProvenance: provenance,
    });

    expect(checkout(f).result).toMatchObject({ ok: true, memoryProvenance: provenance });
  });

  it.each([
    ["a memory marked not possible", { memories: [{ ...USE, possible: false }], complete: true }],
    ["a memory with an unknown role", { memories: [{ ...USE, role: "head" }], complete: true }],
    [
      "a possible memory with an extra key",
      { memories: [{ ...USE, possible: true, body: "text" }], complete: true },
    ],
    ["an extra key", { memories: [], complete: true, extra: 1 }],
    ["a non-boolean completeness", { memories: [], complete: "yes" }],
    ["a memory with an extra key", { memories: [{ ...USE, body: "text" }], complete: true }],
    ["a memory without a digest", { memories: [{ memoryId: "m" }], complete: true }],
    ["a memory with a short digest", { memories: [{ ...USE, bodySha256: "ab" }], complete: true }],
    ["an empty memory id", { memories: [{ ...USE, memoryId: "" }], complete: true }],
    [
      "a memory id past its bound",
      { memories: [{ ...USE, memoryId: "m".repeat(257) }], complete: true },
    ],
    [
      "more memories than the bound",
      {
        memories: Array.from({ length: RETAINED_MEMORY_PROVENANCE_MAX + 1 }, () => USE),
        complete: true,
      },
    ],
  ])("refuses a manifest whose memory provenance has %s", (_name, memoryProvenance) => {
    const f = fixture();
    retain(f);
    const manifestPath = join(entryDirectory(f), "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, memoryProvenance }));

    expect(checkout(f).result).toMatchObject({ ok: false, reason: "integrity-failed" });
  });

  it("refuses a manifest with an extra field next to the valid ones", () => {
    const f = fixture();
    retain(f);
    const manifestPath = join(entryDirectory(f), "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, authority: "full" }));

    expect(checkout(f).result).toMatchObject({ ok: false, reason: "integrity-failed" });
  });

  it("refuses a manifest larger than the bound and a database that is not a file", () => {
    const f = fixture();
    retain(f);
    // Valid JSON padded past the bound: only the bound can refuse it.
    const manifestPath = join(entryDirectory(f), "manifest.json");
    writeFileSync(
      manifestPath,
      `${readFileSync(manifestPath, "utf8")}${" ".repeat(RETAINED_SESSION_LIMITS.maxManifestBytes)}`,
    );
    expect(checkout(f).result).toMatchObject({ reason: "integrity-failed" });

    retain(f);
    rmSync(join(entryDirectory(f), "opencode.db"));
    mkdirSync(join(entryDirectory(f), "opencode.db"));
    expect(checkout(f).result).toMatchObject({ reason: "integrity-failed" });
  });

  it.each([
    ["a saved grant", "permission", "grant-present"],
    ["a credential", "credential", "credential-present"],
    ["a queued input", "session_inbox", "pending-input"],
  ] as const)(
    "audits the copy it places: an entry whose database now carries %s is refused",
    (_name, table, reason) => {
      const f = fixture();
      retain(f);
      const database = join(entryDirectory(f), "opencode.db");
      const poisoned = new DatabaseSync(database);
      poisoned.exec(`INSERT INTO "${table}" DEFAULT VALUES`);
      poisoned.close();
      // A forged manifest that vouches for the poisoned bytes: the audit still refuses them.
      const manifestPath = join(entryDirectory(f), "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      writeFileSync(
        manifestPath,
        JSON.stringify({
          ...manifest,
          databaseBytes: statSync(database).size,
          databaseSha256: sha256(database),
        }),
      );

      const refused = checkout(f);

      expect(refused.result).toEqual({ ok: false, reason, removed: true });
      expect(existsSync(refused.destination)).toBe(false);
    },
  );

  it("never overwrites or deletes a file that is already at the destination", () => {
    const f = fixture();
    retain(f);
    const destination = join(f.root, "occupied.db");
    writeFileSync(destination, "someone else's file");

    expect(() =>
      f.store.checkout({
        binding: binding(),
        directory: WORKSPACE,
        destinationDatabase: destination,
      }),
    ).toThrow(/EEXIST/u);
    expect(readFileSync(destination, "utf8")).toBe("someone else's file");
    expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
  });

  it("audits against the workspace directory of the asking run", () => {
    const f = fixture();
    retain(f);

    const refused = checkout(f, {}, "/another/root");

    expect(refused.result).toEqual({ ok: false, reason: "session-mismatch", removed: true });
  });
});

// #3903 AC4, #3902 AC3: a fork into a workspace provisioned from the entry's own.
describe("checking a retained entry out into a workspace provisioned from its own", () => {
  const TARGET_KEY = createHash("sha256").update("target").digest("hex");
  const SOURCE: RetainedSessionSource = { workspaceKey: WORKSPACE_KEY, directory: WORKSPACE };

  function forkInto(
    f: Fixture,
    input: { readonly source?: RetainedSessionSource; readonly purpose?: "fork" },
  ): {
    readonly destination: string;
    readonly result: ReturnType<RetainedSessionStore["checkout"]>;
  } {
    const destination = join(f.root, `forked-${String(Math.random()).slice(2)}.db`);
    return {
      destination,
      result: f.store.checkout({
        binding: binding({ workspaceKey: TARGET_KEY }),
        directory: "/target/root",
        destinationDatabase: destination,
        ...input,
      }),
    };
  }

  it("admits a fork from exactly its source and audits the copy where it was retained", () => {
    const f = fixture();
    retain(f);

    const { destination, result } = forkInto(f, { purpose: "fork", source: SOURCE });

    expect(result).toEqual({
      ok: true,
      sessionId: SESSION_ID,
      databaseBytes: statSync(destination).size,
      messageCount: 3,
      ageMs: 0,
      sourceDirectory: WORKSPACE,
    });
    expect(sha256(destination)).toBe(sha256(join(entryDirectory(f), "opencode.db")));
    // The source task keeps its entry: its own workspace can still resume it.
    expect(checkout(f).result).toMatchObject({ ok: true });
    expect(checkout(f).result).not.toHaveProperty("sourceDirectory");
  });

  it("ignores a source a resume names and refuses another source without touching the entry", () => {
    const f = fixture();
    retain(f);

    expect(forkInto(f, { purpose: "fork" }).result).toEqual({
      ok: false,
      reason: "workspace-changed",
      removed: false,
    });
    const elsewhere = { ...SOURCE, workspaceKey: createHash("sha256").update("x").digest("hex") };
    const mismatched = f.store.checkout({
      binding: binding({ workspaceKey: TARGET_KEY }),
      directory: "/target/root",
      destinationDatabase: join(f.root, "mismatched.db"),
      purpose: "fork",
      source: elsewhere,
    });
    expect(mismatched).toEqual({ ok: false, reason: "workspace-changed", removed: false });
    expect(existsSync(join(f.root, "mismatched.db"))).toBe(false);
    expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
    // Only a fork may name a source: a resume that does is an ordinary workspace change.
    expect(forkInto(f, { source: SOURCE }).result).toEqual({
      ok: false,
      reason: "workspace-changed",
      removed: true,
    });
  });

  it("refuses a copy whose session is not where its source says it was retained", () => {
    const f = fixture();
    retain(f);

    const { result } = forkInto(f, {
      purpose: "fork",
      source: { ...SOURCE, directory: "/another/root" },
    });

    expect(result).toEqual({ ok: false, reason: "session-mismatch", removed: true });
  });
});

describe("pruning the retained entries", () => {
  it("removes the entry of a task that no longer exists with every retention, not only at startup", () => {
    const f = fixture();
    const live = new Set(["task-live", "task-gone"]);
    const store = createRetainedSessionStore({
      root: f.storeRoot,
      now: () => f.clock.value,
      isLiveTask: (taskId) => live.has(taskId),
    });
    const retainTask = (taskId: string): ReturnType<RetainedSessionStore["retain"]> =>
      store.retain({
        binding: binding({ taskId }),
        sessionId: SESSION_ID,
        directory: WORKSPACE,
        sourceDatabase: f.source,
      });
    retainTask("task-gone");
    retainTask("task-live");
    expect(entryNames(f)).toHaveLength(2);
    live.delete("task-gone");

    const result = retainTask("task-live");

    expect(result).toMatchObject({ ok: true, entryCount: 1, prunedCount: 1 });
    expect(entryNames(f)).toEqual([retainedSessionKey("task-live")]);
  });

  it("removes expired, orphaned and unreadable entries and interrupted staging", () => {
    const f = fixture();
    for (const taskId of ["task-live", "task-old", "task-orphan"]) retain(f, { taskId });
    writeFileSync(join(entryDirectory(f, "task-old"), "manifest.json"), "{}");
    const garbage = join(f.storeRoot, "f".repeat(64));
    mkdirSync(garbage);
    mkdirSync(join(f.storeRoot, `.staging-${"a".repeat(16)}`));
    mkdirSync(join(f.storeRoot, `.replaced-${"b".repeat(16)}`));
    mkdirSync(join(f.storeRoot, "not-ours"));

    const pruned = f.store.prune((taskId) => taskId !== "task-orphan");

    expect(pruned).toEqual({
      expired: 0,
      orphaned: 1,
      invalid: 2,
      quota: 0,
      blocked: 0,
      entryCount: 1,
    });
    expect(entryNames(f)).toEqual(["not-ours", retainedSessionKey("task-live")].sort());
  });

  it("removes an entry once it is older than the age bound", () => {
    const f = fixture();
    retain(f);
    f.clock.value += RETAINED_SESSION_LIMITS.maxAgeMs + 1;

    expect(f.store.prune()).toMatchObject({ expired: 1, entryCount: 0 });
  });

  it("keeps the newest entries within the count bound and removes the oldest first", () => {
    const f = fixture({}, { maxEntries: 2 });
    for (const taskId of ["task-a", "task-b", "task-c"]) {
      f.clock.value += 1_000;
      retain(f, { taskId });
    }

    expect(entryNames(f)).toEqual(
      [retainedSessionKey("task-b"), retainedSessionKey("task-c")].sort(),
    );
  });

  it("keeps the entries within the total byte bound", () => {
    const f = fixture({}, { maxTotalBytes: 1 });
    f.clock.value += 1_000;
    const result = retain(f);

    // A single entry larger than the whole bound cannot stay.
    expect(result).toMatchObject({ ok: true, entryCount: 0, prunedCount: 1 });
    expect(entryNames(f)).toEqual([]);
  });

  it("answers an absent root with nothing to prune", () => {
    const f = fixture();

    expect(f.store.prune()).toEqual({
      expired: 0,
      orphaned: 0,
      invalid: 0,
      quota: 0,
      blocked: 0,
      entryCount: 0,
    });
  });

  it("removes one task's entry on request and ignores a task without one", () => {
    const f = fixture();
    retain(f);

    f.store.remove("task-without-entry");
    expect(entryNames(f)).toHaveLength(1);
    f.store.remove("task-1");
    expect(entryNames(f)).toEqual([]);
  });
});

describe("auditing a database directly", () => {
  it("reports the message count of the one expected session", () => {
    const root = tempRoot();
    const path = join(root, "a.db");
    runtimeDatabase(path, { messages: 7 });

    expect(
      auditDatabase(path, { sessionId: SESSION_ID, directory: WORKSPACE, version: VERSION }),
    ).toEqual({ ok: true, messageCount: 7, subagentSessionCount: 0 });
  });

  it("treats an unreadable file as an unknown schema rather than a clean one", () => {
    const root = tempRoot();

    expect(
      auditDatabase(join(root, "missing.db"), {
        sessionId: SESSION_ID,
        directory: WORKSPACE,
        version: VERSION,
      }),
    ).toEqual({ ok: false, reason: "schema-unknown", check: "audit-unreadable" });
  });

  // The pinned runtime's API answers `C:\work`, and its `session_v2` row holds `C:/work`: comparing
  // the two literally refused every real retain on Windows, proven in the real-runtime suite (#4068).
  it.each([
    ["a drive path in the host's spelling", "C:/work/repo", String.raw`C:\work\repo`, true],
    ["a drive path already in the row's spelling", "C:/work/repo", "C:/work/repo", true],
    ["another drive path", "C:/work/repo", String.raw`C:\work\other`, false],
    ["the same path on another drive", "C:/work/repo", String.raw`D:\work\repo`, false],
    ["a row that kept the backslashes", String.raw`C:\work\repo`, String.raw`C:\work\repo`, false],
    ["a POSIX name holding a backslash", String.raw`/work/a\b`, String.raw`/work/a\b`, true],
    ["a POSIX backslash as a separator", "/work/a/b", String.raw`/work/a\b`, false],
  ])("compares %s with the runtime's spelling", (_label, stored, directory, accepted) => {
    const path = join(tempRoot(), "a.db");
    runtimeDatabase(path, { messages: 2, session: { directory: stored } });

    expect(auditDatabase(path, { sessionId: SESSION_ID, directory, version: VERSION })).toEqual(
      accepted
        ? { ok: true, messageCount: 2, subagentSessionCount: 0 }
        : { ok: false, reason: "session-mismatch" },
    );
  });
});

// Node's mode bits say nothing on Windows, so the retained state is judged by its real DACL. The
// fixture grants the built-in Users group inherited read access first: without that, a profile's
// usual owner-only inheritance would satisfy this proof without Keiko doing anything (#4068).
describe.runIf(WINDOWS_HOST)("retained session privacy on the Windows DACL", () => {
  const BROAD_READERS = ["BU", "WD", "AU"];
  // The system copy by absolute path, as the production owner resolves it: never one found on PATH.
  const ICACLS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");

  function grantInheritedRead(path: string): void {
    execFileSync(ICACLS, [path, "/grant", "*S-1-5-32-545:(OI)(CI)(RX)"], { stdio: "ignore" });
  }

  function sddl(path: string): string {
    return execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "(Get-Acl -LiteralPath $env:KEIKO_ACL_PATH).Sddl",
      ],
      { encoding: "utf8", env: { ...process.env, KEIKO_ACL_PATH: path } },
    ).trim();
  }

  function broadReaders(path: string): readonly string[] {
    const aces = [...sddl(path).matchAll(/(A;[^;]*;[^;]*;;;([A-Z]{2}|S-[d-]+))/gu)];
    return aces
      .map((ace) => ace[2] ?? "")
      .filter((sid) => BROAD_READERS.includes(sid) || sid === "S-1-5-32-545");
  }

  it("denies other accounts the retained entry below a broadly readable parent", () => {
    const f = fixture();
    grantInheritedRead(f.root);

    expect(retain(f)).toMatchObject({ ok: true });

    const entry = entryDirectory(f);
    for (const path of [entry, join(entry, "opencode.db"), join(entry, "manifest.json")]) {
      expect({ path: path.slice(entry.length), readers: broadReaders(path) }).toEqual({
        path: path.slice(entry.length),
        readers: [],
      });
    }
  });

  it("denies other accounts the checked-out copy below a broadly readable parent", () => {
    const f = fixture();
    grantInheritedRead(f.root);
    expect(retain(f)).toMatchObject({ ok: true });

    const { destination, result } = checkout(f);

    expect(result).toMatchObject({ ok: true });
    expect(broadReaders(destination)).toEqual([]);
  });
});

// The runtime's SQLite connection shares its file for reading and writing but not for deletion, so
// a held connection is what a lingering runtime, a backup or a scanner looks like on Windows, where
// neither the file nor a directory above it can then be moved or removed (#4068).
describe.runIf(WINDOWS_HOST)("retained session entries a process holds open on Windows", () => {
  function holding<Result>(f: Fixture, taskId: string, action: () => Result): Result {
    const held = new DatabaseSync(join(entryDirectory(f, taskId), "opencode.db"), {
      readOnly: true,
    });
    try {
      expect(held.prepare("SELECT count(*) AS tables FROM sqlite_schema").get()).toMatchObject({
        tables: expect.any(Number) as number,
      });
      return action();
    } finally {
      held.close();
    }
  }

  it("keeps the previous entry and leaves no staging behind when it cannot be replaced", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    const previous = sha256(join(entryDirectory(f), "opencode.db"));

    expect(() => holding(f, "task-1", () => retain(f))).toThrow(
      expect.objectContaining({ code: expect.stringMatching(/^(EPERM|EBUSY|EACCES)$/u) as string }),
    );

    expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
    expect(sha256(join(entryDirectory(f), "opencode.db"))).toBe(previous);
    expect(checkout(f).result).toMatchObject({ ok: true, messageCount: 3 });
    expect(retain(f)).toMatchObject({ ok: true, messageCount: 3 });
  });

  it("reports a published retain as retained when pruning another entry is blocked", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    f.clock.value += RETAINED_SESSION_LIMITS.maxAgeMs + 1;

    const result = holding(f, "task-1", () => retain(f, { taskId: "task-2" }));

    expect(result).toMatchObject({ ok: true, messageCount: 3 });
    expect(entryNames(f)).toContain(retainedSessionKey("task-2"));
    expect(checkout(f, { taskId: "task-2" }).result).toMatchObject({ ok: true });
  });

  it("still prunes every other entry and retries the held one on the next pass", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    expect(retain(f, { taskId: "task-2" })).toMatchObject({ ok: true });
    f.clock.value += RETAINED_SESSION_LIMITS.maxAgeMs + 1;

    holding(f, "task-1", () => f.store.prune());

    expect(existsSync(entryDirectory(f, "task-2"))).toBe(false);
    f.store.prune();
    expect(entryNames(f)).toEqual([]);
  });

  it("records a startup pruning that had to leave a held entry in place", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    mkdirSync(join(f.root, "coding-runtime"));
    renameSync(f.storeRoot, retainedSessionRoot(f.root));
    const held = new DatabaseSync(
      join(retainedSessionRoot(f.root), retainedSessionKey("task-1"), "opencode.db"),
      {
        readOnly: true,
      },
    );
    const log = createBufferedServerLogSink();

    try {
      // No Coding History holds the task, so the startup pruning wants the entry gone.
      createStateCodingSessionContinuity({
        stateDir: f.root,
        retention: undefined,
        history: { get: () => undefined, forRun: () => undefined },
        activityLog: log,
      });
    } finally {
      held.close();
    }

    expect(log.events).toHaveLength(1);
    const [event] = log.events;
    expect(event).toMatchObject({
      op: "coding-runtime.session-continuity",
      correlationId: "session-retention-startup",
      extra: { action: "prune", outcome: "pruned", prunedCount: 0, blockedCount: 1 },
    });
    expectActivityLogProof(
      "coding-runtime.session-continuity.emitted-line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(JSON.stringify(event)).not.toContain(f.root);
  });

  it("returns the refusal, not a filesystem error, when a refused entry cannot be removed yet", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    f.clock.value += RETAINED_SESSION_LIMITS.maxAgeMs + 1;

    const { result } = holding(f, "task-1", () => checkout(f));

    expect(result).toEqual({ ok: false, reason: "expired", removed: false });
  });
});

describe("a retained path that cannot be made private", () => {
  function refusingStore(f: Fixture, refuseFrom: number): RetainedSessionStore {
    let calls = 0;
    return createRetainedSessionStore({
      root: f.storeRoot,
      now: () => f.clock.value,
      protectPrivatePath: () => {
        calls += 1;
        if (calls >= refuseFrom) throw new Error("not-private");
      },
    });
  }

  it.each([
    ["the staging directory", 1],
    ["the database copy", 2],
    ["the manifest", 3],
  ])("refuses the retain at %s and keeps the previous entry", (_step, refuseFrom) => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    const previous = sha256(join(entryDirectory(f), "opencode.db"));

    expect(() =>
      refusingStore(f, refuseFrom).retain({
        binding: binding(),
        sessionId: SESSION_ID,
        directory: WORKSPACE,
        sourceDatabase: f.source,
      }),
    ).toThrow("not-private");

    expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
    expect(sha256(join(entryDirectory(f), "opencode.db"))).toBe(previous);
  });

  it("refuses the checkout and leaves no unprotected copy behind", () => {
    const f = fixture();
    expect(retain(f)).toMatchObject({ ok: true });
    const destination = join(f.root, "restored.db");

    expect(() =>
      refusingStore(f, 1).checkout({
        binding: binding(),
        directory: WORKSPACE,
        destinationDatabase: destination,
      }),
    ).toThrow("not-private");

    expect(existsSync(destination)).toBe(false);
    expect(entryNames(f)).toEqual([retainedSessionKey("task-1")]);
  });
});
