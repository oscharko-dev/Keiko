// #4931: a Workbench that last worked in a worktree never moves into the person's own folder without
// their choice. The server keeps where each window worked, by repository, and the pointer store is the
// one place that admits a selection.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { defaultServerDiagnosticSink } from "../diagnostics-log.js";
import type { ServerLogEvent } from "../observability/index.js";
import { MIGRATIONS, SCHEMA_VERSION, runMigrations } from "../store/schema.js";
import {
  MAX_WORKSPACE_POINTER_SLOT,
  buildActiveWorkspacePointerStoreOverDatabase,
  type ActiveWorkspacePointerStore,
} from "./active-store.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "./store.js";

const AT = "2026-12-23T00:00:00.000Z";
const ROOT = "/repo";
const OTHER = "/other";
const LOCAL = `local:${"a".repeat(64)}`;
const OTHER_LOCAL = `local:${"b".repeat(64)}`;
const FOLDER = `folder:${"c".repeat(64)}`;
const WORKTREE = "ws_worktree";

let db: DatabaseSync;

function instance(
  workspaceId: string,
  repositoryRoot: string,
  executionLocation: "local" | "worktree",
): WorkspaceInstance {
  const local = executionLocation === "local";
  return {
    schemaVersion: "1",
    workspaceId,
    taskId: `task-${workspaceId.slice(0, 16)}`,
    repositoryId: `repo_${repositoryRoot.slice(1)}`,
    repositoryRoot,
    baseBranch: "main",
    taskBranch: local ? "main" : "keiko/task/x",
    ...(local ? { executionLocation } : {}),
    managedWorktreePath: local ? repositoryRoot : `/managed/${workspaceId}`,
    gitdirIdentity: "gitdir-hash",
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: AT,
    updatedAt: AT,
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: workspaceId,
  };
}

function seedInstances(): void {
  const instances = buildWorkspaceInstanceStoreOverDatabase(db);
  instances.upsert(instance(LOCAL, ROOT, "local"));
  instances.upsert(instance(OTHER_LOCAL, OTHER, "local"));
  instances.upsert(instance(WORKTREE, ROOT, "worktree"));
}

function select(
  store: ActiveWorkspacePointerStore,
  workspaceId: string,
  placeChosen?: boolean,
): void {
  store.set({
    workspaceId,
    setBy: "op",
    atIso: AT,
    ...(placeChosen === undefined ? {} : { placeChosen }),
  });
}

function places(): readonly string[] {
  return db
    .prepare(
      "SELECT slot, repository_root, place FROM task_workspace_slot_place ORDER BY slot, repository_root",
    )
    .all()
    .map((row) => `${String(row.slot)} ${String(row.repository_root)} ${String(row.place)}`);
}

describe("a Workbench's own folder", () => {
  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    runMigrations(db);
    seedInstances();
  });
  afterEach(() => {
    db.close();
  });

  type Before = "nothing" | "local" | "worktree" | "worktree gone" | "chosen after worktree";
  const BEFORE: Readonly<Record<Before, (store: ActiveWorkspacePointerStore) => void>> = {
    nothing: () => undefined,
    local: (store) => {
      select(store, LOCAL);
      store.clear();
    },
    worktree: (store) => {
      select(store, WORKTREE);
    },
    "worktree gone": (store) => {
      select(store, WORKTREE);
      buildWorkspaceInstanceStoreOverDatabase(db).delete(WORKTREE);
    },
    "chosen after worktree": (store) => {
      select(store, WORKTREE);
      select(store, LOCAL, true);
      store.clear();
    },
  };
  const REFUSED: readonly Before[] = ["worktree", "worktree gone"];
  const table = [0, 1, MAX_WORKSPACE_POINTER_SLOT].flatMap((slot) =>
    (Object.keys(BEFORE) as Before[]).flatMap((before) =>
      [undefined, false, true].map((placeChosen) => ({ slot, before, placeChosen })),
    ),
  );

  it.each(table)(
    "slot $slot after $before with choice $placeChosen",
    ({ slot, before, placeChosen }) => {
      const store = buildActiveWorkspacePointerStoreOverDatabase(db, slot);
      BEFORE[before](store);
      const pointer = store.get();
      const known = places();
      const attempt = (): void => {
        select(store, LOCAL, placeChosen);
      };
      if (REFUSED.includes(before) && placeChosen !== true) {
        expect(attempt).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
        expect(store.get()).toEqual(pointer);
        expect(places()).toEqual(known);
      } else {
        attempt();
        expect(store.get()?.workspaceId).toBe(LOCAL);
        expect(places()).toEqual([`${String(slot)} ${ROOT} local`]);
      }
    },
  );

  it("keeps the record of one window and one repository apart from every other", () => {
    const first = buildActiveWorkspacePointerStoreOverDatabase(db, 0);
    const second = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
    select(first, WORKTREE);
    select(first, OTHER_LOCAL);
    select(second, LOCAL);
    expect(places()).toEqual([`0 ${OTHER} local`, `0 ${ROOT} worktree`, `1 ${ROOT} local`]);
    expect(() => {
      select(first, LOCAL);
    }).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
  });

  it("tells no observer about a refused selection and rolls back what came with it", () => {
    const store = buildActiveWorkspacePointerStoreOverDatabase(db);
    select(store, WORKTREE);
    const heard = vi.fn();
    store.onBindingChange(heard);
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    expect(() => {
      store.transaction(() => {
        instances.upsert({ ...instance(LOCAL, ROOT, "local"), taskBranch: "feature" });
        select(store, LOCAL);
      });
    }).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
    expect(heard).not.toHaveBeenCalled();
    expect(instances.getById(LOCAL)?.taskBranch).toBe("main");
  });
});

// The last released version that kept no record is 1.7.2, at schema 107.
describe("the first start after an older Keiko", () => {
  const RELEASED = 107;

  beforeEach(() => {
    db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON");
    for (const migration of MIGRATIONS.filter(({ version }) => version <= RELEASED)) {
      db.exec(migration.sql);
      migration.apply?.(db);
    }
    db.exec(`PRAGMA user_version = ${String(RELEASED)}`);
    register(ROOT);
    register(OTHER);
  });
  afterEach(() => {
    db.close();
  });

  function register(path: string): void {
    db.prepare(
      "INSERT INTO projects (path, name, created_at, last_opened_at) VALUES (?, 'p', 1, 1)",
    ).run(path);
  }

  function pointTo(slot: number, workspaceId: string): void {
    if (slot === 0)
      db.prepare(
        "INSERT INTO task_workspace_active_pointer (workspace_id, set_by, set_at, updated_at) VALUES (?, 'op', ?, ?)",
      ).run(workspaceId, AT, AT);
    else
      db.prepare(
        "INSERT INTO task_workspace_slot_pointer (slot, workspace_id, set_by, set_at, updated_at) VALUES (?, ?, 'op', ?, ?)",
      ).run(slot, workspaceId, AT, AT);
  }

  function ranIn(runId: string, workspaceId: string | null): void {
    db.prepare(
      `INSERT INTO coding_runtime_snapshots (run_id, schema_version, state, revision,
        requested_mode, runtime_source, model_source, created_at, updated_at, terminal_at, task_digest,
        workspace_digest, operator_digest, authority_digest, binding_digest, provenance_digest, workspace_id)
        VALUES (?, '1', 'succeeded', 1, 'governed-assist', 'keiko-sidecar', 'keiko-model-gateway',
        'c', 'u', 't', 'task', 'w', 'o', 'a', 'b', 'p', ?)`,
    ).run(runId, workspaceId);
  }

  const everySlot = (root: string, place: string): readonly string[] =>
    Array.from(
      { length: MAX_WORKSPACE_POINTER_SLOT + 1 },
      (_, slot) => `${String(slot)} ${root} ${place}`,
    );

  it("asks nobody who only ever worked in their own folder", () => {
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    instances.upsert(instance(LOCAL, ROOT, "local"));
    pointTo(0, LOCAL);
    ranIn("run-local", LOCAL);
    ranIn("run-folder", FOLDER);
    const events: ServerLogEvent[] = [];
    runMigrations(db, { write: (event) => void events.push(event) });
    expect(events.map(({ op }) => op)).not.toContain("store.workspace-places.recorded");
    expect(places()).toEqual([]);
    const store = buildActiveWorkspacePointerStoreOverDatabase(db, 3);
    select(store, LOCAL);
    expect(store.get()?.workspaceId).toBe(LOCAL);
  });

  it("asks in every window once a worktree exists, except where a window works in the folder", () => {
    seedInstances();
    pointTo(0, WORKTREE);
    pointTo(2, LOCAL);
    runMigrations(db);
    expect(places().filter((row) => row.endsWith("local"))).toEqual([`2 ${ROOT} local`]);
    expect(places()).toHaveLength(16);
    const moved = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
    expect(() => {
      select(moved, LOCAL);
    }).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
    select(moved, OTHER_LOCAL);
    select(buildActiveWorkspacePointerStoreOverDatabase(db, 2), LOCAL);
  });

  it.each([
    ["kept its workspace id", WORKTREE],
    ["predates the workspace id", null],
  ])("asks everywhere when a run whose worktree is gone %s", (_name, workspaceId) => {
    ranIn("run-gone", workspaceId);
    runMigrations(db);
    expect(new Set(places())).toEqual(
      new Set([...everySlot(ROOT, "worktree"), ...everySlot(OTHER, "worktree")]),
    );
  });

  it("asks when a registered link becomes reachable after the upgrade", () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-returning-place-")));
    try {
      const root = join(base, "checkout");
      const link = join(base, "link");
      register(link);
      ranIn("missing", WORKTREE);
      runMigrations(db);
      mkdirSync(root);
      symlinkSync(root, link, "junction");
      const instances = buildWorkspaceInstanceStoreOverDatabase(db);
      instances.upsert(instance(LOCAL, root, "local"));
      const store = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
      expect(() => {
        store.assertOwnFolder?.(root, false);
      }).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
      expect(() => {
        select(store, LOCAL);
      }).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
      expect(store.get()).toBeUndefined();
      select(store, LOCAL, true);
      select(store, LOCAL);
      expect(store.get()?.workspaceId).toBe(LOCAL);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("asks for the real folder of a project that was registered through a link", () => {
    const failures = vi.spyOn(defaultServerDiagnosticSink, "record").mockReturnValue(undefined);
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-place-")));
    try {
      const real = join(base, "real");
      const link = join(base, "link");
      mkdirSync(real);
      symlinkSync(real, link, "junction");
      register(link);
      register(join(base, "gone"));
      ranIn("run-gone", WORKTREE);
      const instances = buildWorkspaceInstanceStoreOverDatabase(db);
      instances.upsert(instance(LOCAL, real, "local"));
      pointTo(2, LOCAL);
      const events: ServerLogEvent[] = [];
      runMigrations(db, { write: (event) => void events.push(event) });
      const [recorded] = events.filter(({ op }) => op === "store.workspace-places.recorded");
      if (recorded === undefined) throw new Error("expected the line about the recorded places");
      expect(
        expectActivityLogProof(
          "store.workspace-places.recorded.count",
          formatActivityLogProofLine(recorded),
        ),
      ).toMatchObject({
        repositoryCount: 4,
        worktreePlaceCount: 79,
        localPlaceCount: 1,
        unreachableCount: 3,
      });
      // Three folders are gone; the first one says why, without its path.
      expect(failures).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          operation: "store.workspace-places.recorded",
          source: "store.workspace-places.real-path",
          correlationId: recorded.correlationId,
        }),
      );
      expect(JSON.stringify(failures.mock.calls)).not.toContain(base);
      const next = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
      expect(() => {
        select(next, LOCAL);
      }).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
      // The window that works in this folder right now keeps it, whatever the spelling.
      expect(places().filter((row) => row.endsWith("local"))).toEqual([`2 ${real} local`]);
      select(buildActiveWorkspacePointerStoreOverDatabase(db, 2), LOCAL);
    } finally {
      failures.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("keeps Local only for the repository the window works in", () => {
    seedInstances();
    pointTo(2, OTHER_LOCAL);
    runMigrations(db);
    expect(places()).toEqual(everySlot(ROOT, "worktree"));
    expect(() => {
      select(buildActiveWorkspacePointerStoreOverDatabase(db, 2), LOCAL);
    }).toThrow(expect.objectContaining({ code: "PLACE_CHOICE_REQUIRED" }));
  });

  it("asks only in its own repository when the worktree of a run still exists", () => {
    seedInstances();
    ranIn("run-kept", WORKTREE);
    runMigrations(db);
    expect(places()).toEqual(everySlot(ROOT, "worktree"));
  });

  it("changes nothing when the upgrade is interrupted, and finishes at the next start", () => {
    seedInstances();
    pointTo(0, WORKTREE);
    const before = db.prepare("SELECT * FROM task_workspace_instances ORDER BY workspace_id").all();
    const exec = db.exec.bind(db);
    const interrupted = vi.spyOn(db, "exec").mockImplementation((sql) => {
      if (sql === `PRAGMA user_version = ${String(SCHEMA_VERSION)}`) throw new Error("power lost");
      exec(sql);
    });
    const events: ServerLogEvent[] = [];
    const activityLog = { write: (event: ServerLogEvent): void => void events.push(event) };
    const recorded = (): number =>
      events.filter(({ op }) => op === "store.workspace-places.recorded").length;
    expect(() => {
      runMigrations(db, activityLog);
    }).toThrow("power lost");
    // Nothing was recorded, so the log does not say so.
    expect(recorded()).toBe(0);
    interrupted.mockRestore();
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: RELEASED });
    expect(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'task_workspace_slot_place'").get(),
    ).toBeUndefined();
    runMigrations(db, activityLog);
    expect(recorded()).toBe(1);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: SCHEMA_VERSION });
    expect(places()).toEqual(everySlot(ROOT, "worktree"));
    expect(
      db.prepare("SELECT * FROM task_workspace_instances ORDER BY workspace_id").all(),
    ).toEqual(before);
  });
});
