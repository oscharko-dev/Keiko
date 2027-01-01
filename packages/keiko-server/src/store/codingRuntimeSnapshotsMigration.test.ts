// V81 (#4068): admits the supervisor-refusal failure causes. `coding_runtime_snapshots` has a
// foreign-key child (`chat_tool_mutations.coding_run_id ... ON DELETE CASCADE`), so the table
// rebuild must not cascade-delete the child's rows: the runner switches foreign keys off around the
// flagged migration and checks them before the commit.
import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import { rewindSchemaFixture } from "./legacySchemaTestFixture.js";
import { MIGRATIONS, runMigrations, SCHEMA_VERSION } from "./schema.js";

const databases: DatabaseSync[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});

const CAUSES = [
  "runtime-supervisor-grants-acl",
  "runtime-supervisor-grants-directory",
  "runtime-supervisor-grants-capability",
  "runtime-supervisor-gateway-connect",
  "runtime-supervisor-gateway-admit",
  "runtime-supervisor-refused",
] as const;

function v80Database(): DatabaseSync {
  return databaseAtVersion(80);
}

function openMigrationDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

function databaseAtVersion(version: number): DatabaseSync {
  const db = openMigrationDatabase();
  for (const migration of MIGRATIONS) {
    if (migration.version > version) break;
    db.exec(migration.sql);
    migration.apply?.(db);
  }
  db.exec(`PRAGMA user_version = ${String(version)}`);
  seedRunAndReceipt(db);
  return db;
}

function seedRunAndReceipt(db: DatabaseSync): void {
  db.exec(`INSERT INTO projects (path, name, created_at, last_opened_at) VALUES ('/fixture','Fixture',1,1);
    INSERT INTO chats (id, project_path, title, selected_model, created_at, updated_at)
      VALUES ('chat-1','/fixture','Fixture','model',1,1);
    INSERT INTO chat_messages (id, chat_id, role, content, timestamp)
      VALUES ('message-1','chat-1','user','Fixture',1);
    INSERT INTO coding_runtime_snapshots (run_id, schema_version, state, revision,
      requested_mode, runtime_source, model_source, created_at, updated_at, task_digest,
      workspace_digest, operator_digest, authority_digest, binding_digest, provenance_digest)
      VALUES ('run-1','1','starting',1,'governed-assist','keiko-sidecar','keiko-model-gateway',
        'created','updated','task','workspace','operator','authority','binding','provenance');`);
  db.prepare(
    `INSERT INTO chat_tool_mutations (invocation_id, chat_id, user_message_id, turn_ref, actor_id,
      authority_digest, action_digest, operation, source_kind, configuration_digest, server_name,
      tool_name, protocol_outcome, correlation_id, phase, outcome, created_at, updated_at,
      consumer_kind, coding_run_id, native_session_id, native_message_id, native_call_id,
      native_arguments_digest, native_mcp_action_digest, batch_digest)
      VALUES ('coding', 'chat-1', 'message-1', 'coding-turn', 'actor', ?, ?, 'mcp.write',
        'configured-mcp', ?, 'server', 'write', 'success', 'correlation', 'settled', 'succeeded',
        1, 3, 'coding', 'run-1', 'session', 'native-message', 'call', ?, ?, ?)`,
  ).run(...["a", "b", "c", "d", "e", "f"].map((value) => value.repeat(64)));
}

function settle(db: DatabaseSync, cause: string): void {
  db.prepare(
    "UPDATE coding_runtime_snapshots SET state = 'failed', failure_code = ? WHERE run_id = 'run-1'",
  ).run(cause);
}

describe("V81 supervisor-refusal causes", () => {
  it("denies the causes at v80 and admits only the closed set after v81", () => {
    const db = v80Database();
    expect(() => {
      settle(db, CAUSES[0]);
    }).toThrow(/CHECK constraint failed/u);
    runMigrations(db);
    for (const cause of CAUSES) settle(db, cause);
    expect(() => {
      settle(db, "runtime-supervisor-invented");
    }).toThrow(/CHECK constraint failed/u);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  });

  it("keeps the run, the child rows that reference it, the indexes and foreign keys on", () => {
    const db = v80Database();
    const before = db.prepare("SELECT * FROM coding_runtime_snapshots").all();
    runMigrations(db);
    // Columns from later migrations get their declared defaults. Every earlier value survives.
    expect(db.prepare("SELECT * FROM coding_runtime_snapshots").all()).toEqual(
      before.map((row) => ({
        ...row,
        verification_gap: null,
        stop_cause: null,
        verification_gap_detail: null,
        workbench_slot: 0,
        workspace_id: null,
        start_selection: null,
        allowed_mode: null,
        admitted_identities: null,
        fresh_session_reason: null,
        fresh_history_dispatched: 0,
        process_guard_unavailable: 0,
        windows_process_tracking: 0,
        windows_sandbox_declined: 0,
        rollback_incomplete: 0,
        no_tools_used: null,
      })),
    );
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_tool_mutations").get()).toEqual({ n: 1 });
    expect(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'coding_runtime_snapshots' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all(),
    ).toEqual([
      { name: "idx_coding_runtime_predecessor" },
      { name: "idx_coding_runtime_recent_active" },
      { name: "idx_coding_runtime_settled_oldest" },
      { name: "uniq_coding_runtime_active_slot" },
    ]);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // The child still references the live table: deleting the run cascades to it.
    db.exec("DELETE FROM coding_runtime_snapshots WHERE run_id = 'run-1'");
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_tool_mutations").get()).toEqual({ n: 0 });
  });

  // The rebuild derives its statement from an earlier migration's text. Whatever a later migration
  // added to the table must still be there: only the list of failure codes may differ.
  it("changes nothing of the table but the list of failure codes", () => {
    const db = v80Database();
    const shape = (): unknown => ({
      columns: db
        .prepare("PRAGMA table_info(coding_runtime_snapshots)")
        .all()
        .filter((column) => !LATER_COLUMNS.includes(column.name as string)),
      foreignKeys: db.prepare("PRAGMA foreign_key_list(coding_runtime_snapshots)").all(),
      definition: tableDefinition(db),
    });
    const before = shape();
    runMigrations(db);
    // The only permitted additions are the columns declared by later migrations.
    expect(shape()).toEqual(before);
    expect(
      db
        .prepare("PRAGMA table_info(coding_runtime_snapshots)")
        .all()
        .filter((column) => LATER_COLUMNS.includes(column.name as string)),
    ).toHaveLength(LATER_COLUMNS.length);
  });

  // A store may carry an orphan from before a constraint was enforced. It is not the rebuild's
  // doing, so it must not keep Keiko from starting.
  it("migrates a store that already carried a foreign-key violation elsewhere", () => {
    const db = v80Database();
    db.exec(`PRAGMA foreign_keys = OFF;
      INSERT INTO chat_messages (id, chat_id, role, content, timestamp)
        VALUES ('orphan-message','chat-that-never-existed','user','Fixture',2);
      PRAGMA foreign_keys = ON;`);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toHaveLength(1);
    runMigrations(db);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toHaveLength(1);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_tool_mutations").get()).toEqual({ n: 1 });
  });
});

describe("V82 output-limit cause", () => {
  it("denies the cause at v81 and admits it after v82, still refusing an invented one", () => {
    const db = databaseAtVersion(81);
    expect(() => {
      settle(db, "output-limit-reached");
    }).toThrow(/CHECK constraint failed/u);
    runMigrations(db);
    settle(db, "output-limit-reached");
    settle(db, "output-exhausted-repeated");
    expect(() => {
      settle(db, "output-limit-invented");
    }).toThrow(/CHECK constraint failed/u);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_tool_mutations").get()).toEqual({ n: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("V84 Windows session and path causes (#4495)", () => {
  const WINDOWS_CAUSES = ["runtime-supervisor-no-desktop", "runtime-supervisor-image-path"];

  it("denies the causes at v83 and admits them after v84, keeping the verification gap", () => {
    const db = databaseAtVersion(83);
    db.exec(
      "UPDATE coding_runtime_snapshots SET verification_gap = 'check-failed' WHERE run_id = 'run-1'",
    );
    for (const cause of WINDOWS_CAUSES) {
      expect(() => {
        settle(db, cause);
      }).toThrow(/CHECK constraint failed/u);
    }
    const before = db.prepare("SELECT * FROM coding_runtime_snapshots").all();
    runMigrations(db);
    // The row keeps its original values and gets the defaults for later columns.
    expect(db.prepare("SELECT * FROM coding_runtime_snapshots").all()).toEqual(
      before.map((row) => ({
        ...row,
        stop_cause: null,
        verification_gap_detail: null,
        workbench_slot: 0,
        workspace_id: null,
        start_selection: null,
        allowed_mode: null,
        admitted_identities: null,
        fresh_session_reason: null,
        fresh_history_dispatched: 0,
        process_guard_unavailable: 0,
        windows_process_tracking: 0,
        windows_sandbox_declined: 0,
        rollback_incomplete: 0,
        no_tools_used: null,
      })),
    );
    for (const cause of [...WINDOWS_CAUSES, ...CAUSES, "output-limit-reached"]) settle(db, cause);
    expect(() => {
      settle(db, "runtime-supervisor-invented");
    }).toThrow(/CHECK constraint failed/u);
    expect(() => {
      db.exec(
        "UPDATE coding_runtime_snapshots SET verification_gap = 'invented' WHERE run_id = 'run-1'",
      );
    }).toThrow(/CHECK constraint failed/u);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_tool_mutations").get()).toEqual({ n: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("keeps every column and index of the v83 table", () => {
    const db = databaseAtVersion(83);
    const columns = (): unknown =>
      db
        .prepare("PRAGMA table_info(coding_runtime_snapshots)")
        .all()
        .map((column) => column.name)
        .sort();
    const indexes = (): unknown =>
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'coding_runtime_snapshots' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all();
    const before = { columns: columns(), indexes: indexes() };
    runMigrations(db);
    // Later columns are the only additions to the v83 table.
    expect({ columns: columns(), indexes: indexes() }).toEqual({
      columns: [
        ...(before.columns as string[]),
        "stop_cause",
        "verification_gap_detail",
        "workbench_slot",
        "workspace_id",
        "start_selection",
        "allowed_mode",
        "admitted_identities",
        "fresh_session_reason",
        "fresh_history_dispatched",
        "process_guard_unavailable",
        "windows_process_tracking",
        "windows_sandbox_declined",
        "rollback_incomplete",
        "no_tools_used",
      ].sort(),
      indexes: before.indexes,
    });
  });
});

describe("V85 stop cause (U-31)", () => {
  it("adds the column as NULL on a run that predates it and admits only the closed words", () => {
    const db = databaseAtVersion(84);
    runMigrations(db);
    const cause = (): unknown =>
      db.prepare("SELECT stop_cause FROM coding_runtime_snapshots WHERE run_id = 'run-1'").get();
    expect(cause()).toEqual({ stop_cause: null });
    for (const word of ["server-shutdown-waiting", "server-shutdown-working"]) {
      db.exec(`UPDATE coding_runtime_snapshots SET stop_cause = '${word}' WHERE run_id = 'run-1'`);
      expect(cause()).toEqual({ stop_cause: word });
    }
    expect(() => {
      db.exec("UPDATE coding_runtime_snapshots SET stop_cause = 'invented' WHERE run_id = 'run-1'");
    }).toThrow(/CHECK constraint failed/u);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("V96 run workspace binding (#4682)", () => {
  it("keeps V95 rows and recovers only the workspace id attested by each run's own digest", () => {
    const db = databaseAtVersion(95);
    db.exec(`
      UPDATE coding_runtime_snapshots SET workbench_slot = 4 WHERE run_id = 'run-1';
      INSERT INTO coding_runtime_snapshots (
        run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
        created_at, updated_at, task_digest, workspace_digest, operator_digest, authority_digest,
        binding_digest, provenance_digest, workbench_slot
      )
      SELECT 'run-2', schema_version, state, revision, requested_mode, runtime_source, model_source,
        created_at, updated_at, task_digest, workspace_digest, operator_digest, authority_digest,
        binding_digest, provenance_digest, 15
      FROM coding_runtime_snapshots WHERE run_id = 'run-1';
      INSERT INTO task_workspace_instances (
        workspace_id, schema_version, task_id, repository_id, repository_root, base_branch,
        task_branch, managed_worktree_path, gitdir_identity, lifecycle_state, health, created_at,
        updated_at, drift_markers_json, recovery_hints_json, audit_correlation_id
      ) VALUES ('workspace-selected', '1', 'task-other', 'repo', '/fixture', 'dev', 'feature',
        '/fixture', 'gitdir', 'active', 'healthy', 'created', 'updated', '[]', '[]', 'correlation'),
        ('workspace-bound', '1', 'task-bound', 'repo', '/fixture', 'dev', 'feature',
        '/fixture', 'gitdir', 'active', 'healthy', 'created', 'updated', '[]', '[]', 'correlation');
      INSERT INTO task_workspace_slot_pointer (slot, workspace_id, set_by, set_at, updated_at)
      VALUES (4, 'workspace-selected', 'operator', 'created', 'updated');
    `);
    // The historical digest of workspace-bound, captured from the V95 SHA-256 projection.
    db.prepare("UPDATE coding_runtime_snapshots SET binding_digest = ? WHERE run_id = 'run-1'").run(
      "6ef2acdf04d4d1ba8d1193ce48ebe355436c9991e6b01b0d4611288bbc284815",
    );
    const snapshots = (): Record<string, SQLOutputValue>[] =>
      db.prepare("SELECT * FROM coding_runtime_snapshots ORDER BY run_id").all();
    const selections = (): unknown[] =>
      db.prepare("SELECT * FROM task_workspace_slot_pointer ORDER BY slot").all();
    const receipts = (): unknown[] =>
      db.prepare("SELECT * FROM chat_tool_mutations WHERE coding_run_id IS NOT NULL").all();
    const before = snapshots();
    const beforeSelections = selections();
    const beforeReceipts = receipts();

    runMigrations(db);

    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(snapshots()).toEqual([
      {
        ...before[0],
        workspace_id: "workspace-bound",
        start_selection: null,
        allowed_mode: null,
        admitted_identities: null,
        fresh_session_reason: null,
        fresh_history_dispatched: 0,
        process_guard_unavailable: 0,
        windows_process_tracking: 0,
        windows_sandbox_declined: 0,
        rollback_incomplete: 0,
        no_tools_used: null,
      },
      {
        ...before[1],
        workspace_id: null,
        start_selection: null,
        allowed_mode: null,
        admitted_identities: null,
        fresh_session_reason: null,
        fresh_history_dispatched: 0,
        process_guard_unavailable: 0,
        windows_process_tracking: 0,
        windows_sandbox_declined: 0,
        rollback_incomplete: 0,
        no_tools_used: null,
      },
    ]);
    expect(selections()).toEqual(beforeSelections);
    expect(receipts()).toEqual(beforeReceipts);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("V97 native resource run causes (#4682)", () => {
  const NATIVE_RESOURCE_CAUSES = [
    "native-memory-bound",
    "native-process-bound",
    "native-resource-monitor-unavailable",
  ] as const;

  it("admits the closed resource causes after upgrading a V96 store", () => {
    const db = databaseAtVersion(96);
    for (const cause of NATIVE_RESOURCE_CAUSES) {
      expect(() => {
        settle(db, cause);
      }).toThrow(/CHECK constraint failed/u);
    }

    runMigrations(db);

    const failure = db.prepare(
      "SELECT failure_code FROM coding_runtime_snapshots WHERE run_id = 'run-1'",
    );
    for (const cause of NATIVE_RESOURCE_CAUSES) {
      settle(db, cause);
      expect(failure.get()).toEqual({ failure_code: cause });
    }
    expect(() => {
      settle(db, "native-resource-invented");
    }).toThrow(/CHECK constraint failed/u);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
  });

  it("preserves workspace affinity, snapshot data, indexes, and dependent receipts", () => {
    const db = databaseAtVersion(96);
    db.exec(`
      UPDATE coding_runtime_snapshots
      SET workbench_slot = 4, workspace_id = 'workspace-bound', stop_cause = 'server-shutdown-working',
          verification_gap = 'check-failed', verification_gap_detail = 'unchanged-after-continuation'
      WHERE run_id = 'run-1';
    `);
    const runs = (): Record<string, SQLOutputValue>[] =>
      db.prepare("SELECT * FROM coding_runtime_snapshots").all();
    const indexes = (): Record<string, SQLOutputValue>[] =>
      db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE tbl_name = 'coding_runtime_snapshots' AND type = 'index' ORDER BY name",
        )
        .all()
        .map((row) => ({
          ...row,
          sql: typeof row.sql === "string" ? row.sql.replaceAll(/\s+/gu, " ") : null,
        }));
    const journal = (): Record<string, SQLOutputValue>[] =>
      db.prepare("SELECT * FROM chat_tool_mutations WHERE coding_run_id IS NOT NULL").all();
    const before = { runs: runs(), indexes: indexes(), journal: journal() };

    runMigrations(db);

    // The appended columns get their declared defaults and every existing value survives.
    expect({ runs: runs(), indexes: indexes(), journal: journal() }).toEqual({
      ...before,
      runs: before.runs.map((row) => ({
        ...row,
        start_selection: null,
        allowed_mode: null,
        admitted_identities: null,
        fresh_session_reason: null,
        fresh_history_dispatched: 0,
        process_guard_unavailable: 0,
        windows_process_tracking: 0,
        windows_sandbox_declined: 0,
        rollback_incomplete: 0,
        no_tools_used: null,
      })),
    });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("the persisted Wake fence reason", () => {
  it.each(["fresh", "v101"] as const)(
    "installs the final closed reason directly on a %s store",
    (source) => {
      const db = source === "fresh" ? openMigrationDatabase() : databaseAtVersion(101);
      const exec = vi.spyOn(db, "exec");
      try {
        runMigrations(db);
        const statements = exec.mock.calls.flat();
        expect(
          statements.filter((sql) => sql.includes("ADD COLUMN fresh_session_reason TEXT")),
        ).toHaveLength(1);
        expect(statements.join("\n")).not.toContain("fresh_session_reason_v102");
      } finally {
        exec.mockRestore();
      }

      if (source === "fresh") seedRunAndReceipt(db);
      const upgraded = databaseAtVersion(102);
      runMigrations(upgraded);
      for (const query of [
        "SELECT type, name, sql FROM sqlite_schema WHERE tbl_name = 'coding_runtime_snapshots' ORDER BY name",
        "SELECT * FROM coding_runtime_snapshots WHERE run_id = 'run-1'",
        "SELECT * FROM chat_tool_mutations WHERE coding_run_id = 'run-1'",
      ]) {
        expect(db.prepare(query).all()).toEqual(upgraded.prepare(query).all());
      }
      const reason = db.prepare(
        "UPDATE coding_runtime_snapshots SET fresh_session_reason = ? WHERE run_id = 'run-1'",
      );
      expect(reason.run("wake-predecessor-fenced").changes).toBe(1);
      expect(() => reason.run("unsupported-wake-reason")).toThrow(/CHECK constraint/u);
      expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
      expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    },
  );

  it("adds the closed reason to v102 without losing runs or dependent receipts", () => {
    const db = databaseAtVersion(102);
    const reason = db.prepare(
      "UPDATE coding_runtime_snapshots SET fresh_session_reason = ? WHERE run_id = 'run-1'",
    );
    reason.run("workspace-changed");
    expect(() => reason.run("wake-predecessor-fenced")).toThrow(/CHECK constraint/u);
    const query = "SELECT * FROM coding_runtime_snapshots WHERE run_id = 'run-1'";
    const indexes =
      "SELECT name, sql FROM sqlite_master WHERE tbl_name = 'coding_runtime_snapshots' AND type = 'index' ORDER BY name";
    const receipts = "SELECT * FROM chat_tool_mutations WHERE coding_run_id = 'run-1'";
    const [priorRun, priorIndexes, priorReceipts] = [query, indexes, receipts].map((sql) =>
      db.prepare(sql).all(),
    );

    runMigrations(db);

    expect(db.prepare(query).get()).toEqual({
      ...priorRun?.[0],
      fresh_history_dispatched: 0,
      process_guard_unavailable: 0,
      windows_process_tracking: 0,
      windows_sandbox_declined: 0,
      rollback_incomplete: 0,
      no_tools_used: null,
    });
    expect(db.prepare(indexes).all()).toEqual(priorIndexes);
    expect(db.prepare(receipts).all()).toEqual(priorReceipts);
    const amended = db.prepare(
      "UPDATE coding_runtime_snapshots SET fresh_session_reason = ? WHERE run_id = 'run-1'",
    );
    amended.run("wake-predecessor-fenced");
    expect(db.prepare(query).get()).toMatchObject({
      fresh_session_reason: "wake-predecessor-fenced",
    });
    expect(() => amended.run("unsupported-wake-reason")).toThrow(/CHECK constraint/u);
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

describe("V106 denied path lookup (#4774)", () => {
  it("denies the cause at v105 and admits it after v106, keeping every later column", () => {
    const db = databaseAtVersion(105);
    db.exec(`UPDATE coding_runtime_snapshots SET stop_cause = 'server-shutdown-working',
      workbench_slot = 2, workspace_id = 'workspace-1', start_selection = '{}',
      allowed_mode = 'supervised-coding', admitted_identities = '[]',
      fresh_session_reason = 'wake-predecessor-fenced', fresh_history_dispatched = 1
      WHERE run_id = 'run-1'`);
    const row = (): Record<string, SQLOutputValue> | undefined =>
      db.prepare("SELECT * FROM coding_runtime_snapshots WHERE run_id = 'run-1'").get();
    const shape = (): unknown => [
      tableDefinition(db),
      db
        .prepare("PRAGMA table_info(coding_runtime_snapshots)")
        .all()
        .filter(
          (column) =>
            column.name !== "process_guard_unavailable" &&
            column.name !== "windows_process_tracking" &&
            column.name !== "windows_sandbox_declined" &&
            column.name !== "rollback_incomplete" &&
            column.name !== "no_tools_used",
        ),
      db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'coding_runtime_snapshots' ORDER BY name",
        )
        .all(),
    ];
    const before = { row: row(), shape: shape() };
    expect(() => {
      settle(db, "runtime-path-lookup-denied");
    }).toThrow(/CHECK constraint failed/u);

    runMigrations(db);

    expect({ row: row(), shape: shape() }).toEqual({
      row: {
        ...before.row,
        process_guard_unavailable: 0,
        windows_process_tracking: 0,
        windows_sandbox_declined: 0,
        rollback_incomplete: 0,
        no_tools_used: null,
      },
      shape: before.shape,
    });
    settle(db, "runtime-path-lookup-denied");
    expect(() => {
      settle(db, "runtime-path-lookup-invented");
    }).toThrow(/CHECK constraint failed/u);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_tool_mutations").get()).toEqual({ n: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

it("preserves macOS receipts and requires a missing guard for Windows tracking at v109", () => {
  const db = databaseAtVersion(108);
  db.exec("UPDATE coding_runtime_snapshots SET process_guard_unavailable = 1");
  runMigrations(db);
  const marker = db.prepare("SELECT windows_process_tracking FROM coding_runtime_snapshots");
  expect(marker.get()).toEqual({ windows_process_tracking: 0 });
  db.exec("UPDATE coding_runtime_snapshots SET windows_process_tracking = 1");
  expect(marker.get()).toEqual({ windows_process_tracking: 1 });
  expect(() => {
    db.exec("UPDATE coding_runtime_snapshots SET process_guard_unavailable = 0");
  }).toThrow(/CHECK constraint/u);
  expect(() => {
    db.exec("UPDATE coding_runtime_snapshots SET windows_process_tracking = 2");
  }).toThrow(/CHECK constraint/u);
});

it("adds the marker of a chosen run at v116, which needs the missing guard, and stores no choice", () => {
  const db = databaseAtVersion(SCHEMA_VERSION);
  rewindSchemaFixture(db, 115);
  db.exec("UPDATE coding_runtime_snapshots SET process_guard_unavailable = 1");
  runMigrations(db);
  const marker = db.prepare("SELECT windows_sandbox_declined FROM coding_runtime_snapshots");
  expect(marker.get()).toEqual({ windows_sandbox_declined: 0 });
  expect(db.prepare("SELECT * FROM windows_run_choice").all()).toEqual([]);
  db.exec("UPDATE coding_runtime_snapshots SET windows_sandbox_declined = 1");
  for (const invalid of ["process_guard_unavailable = 0", "windows_sandbox_declined = 2"])
    expect(() => {
      db.exec(`UPDATE coding_runtime_snapshots SET ${invalid}`);
    }).toThrow(/CHECK constraint/u);
});

it.each([0, 1])(
  "ignores an old project setting %i and leaves its chat history intact",
  (standalone) => {
    const db = databaseAtVersion(116);
    db.exec("PRAGMA user_version=116");
    db.prepare(
      "INSERT INTO windows_run_choice VALUES ('repo-1', 'root', ?, ?, 1, '2026-12-01')",
    ).run("a".repeat(64), standalone);
    const old = db.prepare("SELECT * FROM coding_runtime_snapshots").all();
    runMigrations(db);
    expect(db.prepare("SELECT * FROM coding_runtime_snapshots").all()).toEqual(old);
    expect(db.prepare("SELECT standalone FROM windows_run_choice").get()).toEqual({ standalone });
  },
);

describe("V108 process protection status", () => {
  it("adds a closed flag to a V107 run while preserving its dependent receipt", () => {
    const db = databaseAtVersion(107);
    runMigrations(db);
    const row = db.prepare("SELECT process_guard_unavailable FROM coding_runtime_snapshots");
    const update = db.prepare("UPDATE coding_runtime_snapshots SET process_guard_unavailable = ?");
    expect(row.get()).toEqual({ process_guard_unavailable: 0 });
    update.run(1);
    expect(row.get()).toEqual({ process_guard_unavailable: 1 });
    expect(() => update.run(2)).toThrow(/CHECK constraint/u);
    expect(db.prepare("SELECT COUNT(*) AS n FROM chat_tool_mutations").get()).toEqual({ n: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

it("opens the V112 Workbench preview without losing pending cleanup or old snapshots", () => {
  const db = databaseAtVersion(111);
  db.exec(`ALTER TABLE coding_patch_cleanup RENAME COLUMN token TO cleanup_id;
    INSERT INTO coding_patch_cleanup (cleanup_id, scope, identity_digest, content_digest)
      VALUES (printf('%036d',1), printf('%064d',2), printf('%064d',3), printf('%064d',4));
    PRAGMA user_version=112;`);
  const query = "SELECT * FROM coding_patch_cleanup";
  const before = db.prepare(query).get();
  runMigrations(db);
  runMigrations(db);
  expect(db.prepare(query).get()).toEqual(before);
  expect(db.prepare("SELECT * FROM coding_patch_cleanup_intents").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM coding_windows_runtime_recovery").all()).toEqual([]);
  expect(db.prepare("SELECT rollback_incomplete FROM coding_runtime_snapshots").get()).toEqual({
    rollback_incomplete: 0,
  });
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

it("upgrades the later 112 preview with a private cleanup locator without replacing receipts", () => {
  const db = databaseAtVersion(112);
  db.exec("DROP TABLE IF EXISTS coding_patch_cleanup_intents");
  const receipt = ["1".repeat(36), "2".repeat(64), "3".repeat(64), "4".repeat(64)];
  db.prepare(
    "INSERT INTO coding_patch_cleanup(cleanup_id,scope,identity_digest,content_digest) VALUES(?,?,?,?)",
  ).run(...receipt);
  runMigrations(db);
  runMigrations(db);
  expect(db.prepare("SELECT * FROM coding_patch_cleanup_intents").all()).toEqual([]);
  expect(db.prepare("SELECT cleanup_id FROM coding_patch_cleanup").all()).toEqual([
    { cleanup_id: receipt[0] },
  ]);
});

it("adds private Windows recovery storage at V112 without inferring a legacy root", () => {
  const db = databaseAtVersion(111);
  expect(MIGRATIONS.find((entry) => entry.version === 112)?.sql).toContain(
    "CREATE TABLE coding_windows_runtime_recovery",
  );
  db.exec(`UPDATE coding_runtime_snapshots SET process_guard_unavailable = 1,
    windows_process_tracking = 1`);
  const query = "SELECT * FROM coding_runtime_snapshots";
  const before = db.prepare(query).get();
  runMigrations(db);
  runMigrations(db);
  expect(db.prepare(query).get()).toEqual({
    ...before,
    rollback_incomplete: 0,
    no_tools_used: null,
    windows_sandbox_declined: 0,
  });
  for (const invalid of [null, 2, -1]) {
    expect(() =>
      db.prepare("UPDATE coding_runtime_snapshots SET rollback_incomplete = ?").run(invalid),
    ).toThrow(/constraint/u);
  }
  const rows = db.prepare("SELECT * FROM coding_windows_runtime_recovery");
  expect(rows.all()).toEqual([]);
  const add = db.prepare(
    "INSERT INTO coding_windows_runtime_recovery (run_id, pid, created_at, boot_time, cleanup) VALUES ('run-1', ?, ?, ?, ?)",
  );
  expect(() => add.run(0, null, null, null)).toThrow(/CHECK constraint/u);
  expect(() => add.run(31, null, "34", null)).toThrow(/CHECK constraint/u);
  expect(() => add.run(31, "02", "1", null)).toThrow(/CHECK constraint/u);
  expect(() => add.run(31, "2", "3", null)).toThrow(/CHECK constraint/u);
  expect(() => add.run(31, "2", "1", "unknown")).toThrow(/CHECK constraint/u);
  add.run(31, "2", "1", null);
  db.exec("DELETE FROM coding_runtime_snapshots");
  expect(rows.all()).toEqual([]);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
});

describe("V110 session read failures", () => {
  it("preserves the V109 snapshot, process guard, indexes and receipt while widening only the failure codes", () => {
    const db = databaseAtVersion(109);
    settle(db, "runtime-path-lookup-denied");
    db.exec(`UPDATE coding_runtime_snapshots SET process_guard_unavailable = 1, windows_process_tracking = 1,
      workbench_slot = 15, workspace_id = 'workspace-1', start_selection = '{}',
      allowed_mode = 'supervised-coding', admitted_identities = '[]',
      fresh_session_reason = 'wake-predecessor-fenced', fresh_history_dispatched = 1,
      terminal_at = 'updated' WHERE run_id = 'run-1'`);
    type Rows = Record<string, SQLOutputValue>[];
    const preserved = (): { rows: Rows; columns: Rows; indexes: Rows; receipts: Rows } => ({
      rows: db.prepare("SELECT * FROM coding_runtime_snapshots ORDER BY run_id").all(),
      columns: db.prepare("PRAGMA table_info(coding_runtime_snapshots)").all(),
      indexes: db
        .prepare(
          "SELECT name, sql FROM sqlite_schema WHERE tbl_name = 'coding_runtime_snapshots' AND type = 'index' ORDER BY name",
        )
        .all(),
      receipts: db.prepare("SELECT * FROM chat_tool_mutations WHERE coding_run_id = 'run-1'").all(),
    });
    const before = preserved();
    const causes = [
      "session-read-unavailable",
      "session-read-timeout",
      "session-read-incomplete",
      "session-read-invalid",
      "session-read-oversized",
    ];
    for (const cause of causes) {
      expect(() => {
        settle(db, cause);
      }).toThrow(/CHECK constraint failed/u);
    }

    runMigrations(db);
    runMigrations(db);

    const after = preserved();
    expect(after).toEqual({
      ...before,
      rows: before.rows.map((row) => ({
        ...row,
        rollback_incomplete: 0,
        no_tools_used: null,
        windows_sandbox_declined: 0,
      })),
      columns: [
        ...before.columns,
        expect.objectContaining({ name: "rollback_incomplete", dflt_value: "0", notnull: 1 }),
        expect.objectContaining({ name: "no_tools_used", dflt_value: null, notnull: 0 }),
        expect.objectContaining({ name: "windows_sandbox_declined", dflt_value: "0", notnull: 1 }),
      ],
    });
    expect(db.prepare("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const failure = db.prepare(
      "SELECT failure_code FROM coding_runtime_snapshots WHERE run_id = 'run-1'",
    );
    for (const cause of causes) {
      settle(db, cause);
      expect(failure.get()).toEqual({ failure_code: cause });
    }
    expect(() => {
      settle(db, "session-read-failed");
    }).toThrow(/CHECK constraint failed/u);
  });
});

// Exclude the closed failure list and appended columns when comparing historical table rebuilds.
const LATER_COLUMNS = [
  "verification_gap",
  "stop_cause",
  "verification_gap_detail",
  "workbench_slot",
  "workspace_id",
  "start_selection",
  "allowed_mode",
  "admitted_identities",
  "fresh_session_reason",
  "fresh_history_dispatched",
  "process_guard_unavailable",
  "windows_process_tracking",
  "windows_sandbox_declined",
  "rollback_incomplete",
  "no_tools_used",
];

function tableDefinition(db: DatabaseSync): string {
  const row = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'coding_runtime_snapshots'",
    )
    .get() as { sql: string };
  return row.sql
    .replace(
      /, rollback_incomplete INTEGER NOT NULL DEFAULT 0 CHECK \(rollback_incomplete IN \(0, 1\)\)/u,
      "",
    )
    .replace(/failure_code IN \([^)]*\)/u, "failure_code IN (…)")
    .replace(/"?coding_runtime_snapshots(?:_v\d+)?"?/u, "coding_runtime_snapshots")
    .replaceAll(/\s+/gu, " ")
    .replace(/, no_tools_used INTEGER CHECK \(no_tools_used IS NULL OR no_tools_used = 1\)/u, "")
    .replace(
      /, verification_gap TEXT CHECK \(verification_gap IS NULL OR verification_gap IN \([^)]*\)\)/u,
      "",
    )
    .replace(/, stop_cause TEXT CHECK \(stop_cause IS NULL OR stop_cause IN \([^)]*\)\)/u, "")
    .replace(
      /, verification_gap_detail TEXT CHECK \(verification_gap_detail IS NULL OR verification_gap_detail IN \([^)]*\)\)/u,
      "",
    )
    .replace(
      /, workbench_slot INTEGER NOT NULL DEFAULT 0 CHECK \(workbench_slot BETWEEN 0 AND 15\)/u,
      "",
    )
    .replace(
      /, workspace_id TEXT CHECK \(workspace_id IS NULL OR length\(workspace_id\) BETWEEN 1 AND 128\)/u,
      "",
    )
    .replace(
      /, start_selection TEXT CHECK \(start_selection IS NULL OR \(json_valid\(start_selection\) AND length\(start_selection\) <= 65536\)\)/u,
      "",
    )
    .replace(/, allowed_mode TEXT CHECK \(allowed_mode IS NULL OR allowed_mode IN \([^)]*\)\)/u, "")
    .replace(
      /, admitted_identities TEXT CHECK \(admitted_identities IS NULL OR \(json_valid\(admitted_identities\) AND length\(admitted_identities\) <= 65536\)\)/u,
      "",
    )
    .replace(
      /, fresh_session_reason TEXT CHECK \(fresh_session_reason IS NULL OR fresh_session_reason IN \([^)]*\)\)/u,
      "",
    )
    .replace(
      /, fresh_history_dispatched INTEGER NOT NULL DEFAULT 0 CHECK \(fresh_history_dispatched = 0 OR \(fresh_history_dispatched = 1 AND fresh_session_reason IS NOT NULL\)\)/u,
      "",
    )
    .replace(
      /, windows_sandbox_declined INTEGER NOT NULL DEFAULT 0 CHECK \(windows_sandbox_declined = 0 OR \(windows_sandbox_declined = 1 AND process_guard_unavailable = 1\)\)/u,
      "",
    )
    .replace(
      /, windows_process_tracking INTEGER NOT NULL DEFAULT 0 CHECK \(windows_process_tracking = 0 OR \(windows_process_tracking = 1 AND process_guard_unavailable = 1\)\)/u,
      "",
    )
    .replace(
      /, process_guard_unavailable INTEGER NOT NULL DEFAULT 0 CHECK \(process_guard_unavailable IN \(0, 1\)\)/u,
      "",
    );
}

it("preserves queued Workbench cleanup IDs when upgrading V111", () => {
  const db = databaseAtVersion(111);
  const cleanupId = "12345678-9123-4123-a123-000000000001";
  const digest = "1".repeat(64);
  db.prepare(
    "INSERT INTO coding_patch_cleanup (token,scope,identity_digest,content_digest) VALUES (?,?,?,?)",
  ).run(cleanupId, digest, digest, digest);
  runMigrations(db);
  expect(db.prepare("SELECT cleanup_id FROM coding_patch_cleanup").all()).toEqual([
    { cleanup_id: cleanupId },
  ]);
});
