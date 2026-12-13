// Coverage for the singleton active-workspace pointer store (Issue #446). Proves the single-row
// invariant, round-trip of the pointer fields, set-as-upsert, and idempotent clear.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { runMigrations } from "../store/schema.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "./store.js";
import {
  buildActiveWorkspacePointerStoreOverDatabase,
  type ActiveWorkspacePointerStore,
} from "./active-store.js";

let db: DatabaseSync;
let store: ActiveWorkspacePointerStore;

// node:sqlite enforces foreign_keys by default, so the pointer must reference a real instance row.
function seedInstance(workspaceId: string, taskId: string): void {
  const instance: WorkspaceInstance = {
    schemaVersion: "1",
    workspaceId,
    taskId,
    repositoryId: "repo_aaaaaaaaaaaaaaaa",
    repositoryRoot: "/repo",
    baseBranch: "main",
    taskBranch: `keiko/task/${taskId}`,
    managedWorktreePath: `/managed/${workspaceId}`,
    gitdirIdentity: "gitdir-hash",
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: "2026-06-26T00:00:00.000Z",
    updatedAt: "2026-06-26T00:00:00.000Z",
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: workspaceId,
  };
  buildWorkspaceInstanceStoreOverDatabase(db).upsert(instance);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  runMigrations(db);
  store = buildActiveWorkspacePointerStoreOverDatabase(db);
  seedInstance("ws-1", "task-1");
  seedInstance("ws-2", "task-2");
});

afterEach(() => {
  db.close();
});

describe("active-workspace pointer store", () => {
  it("starts empty (unbound mode)", () => {
    expect(store.get()).toBeUndefined();
  });

  it("sets and reads the pointer back", () => {
    const pointer = store.set({
      workspaceId: "ws-1",
      setBy: "op",
      atIso: "2026-06-26T00:00:00.000Z",
    });
    expect(pointer).toEqual({
      workspaceId: "ws-1",
      setBy: "op",
      setAt: "2026-06-26T00:00:00.000Z",
      updatedAt: "2026-06-26T00:00:00.000Z",
    });
    expect(store.get()).toEqual(pointer);
  });

  it("keeps a single row across re-sets (the latest workspace wins)", () => {
    store.set({ workspaceId: "ws-1", setBy: "op", atIso: "2026-06-26T00:00:00.000Z" });
    store.set({ workspaceId: "ws-2", setBy: "op", atIso: "2026-06-26T00:01:00.000Z" });
    const row = db.prepare("SELECT COUNT(*) AS n FROM task_workspace_active_pointer").get() as {
      n: number;
    };
    expect(row.n).toBe(1);
    expect(store.get()?.workspaceId).toBe("ws-2");
  });

  it("preserves set_at when re-setting the SAME workspace, only advancing updated_at", () => {
    store.set({ workspaceId: "ws-1", setBy: "op", atIso: "2026-06-26T00:00:00.000Z" });
    const again = store.set({
      workspaceId: "ws-1",
      setBy: "op",
      atIso: "2026-06-26T00:05:00.000Z",
    });
    expect(again.setAt).toBe("2026-06-26T00:00:00.000Z");
    expect(again.updatedAt).toBe("2026-06-26T00:05:00.000Z");
  });

  it("resets set_at when switching to a DIFFERENT workspace", () => {
    store.set({ workspaceId: "ws-1", setBy: "op", atIso: "2026-06-26T00:00:00.000Z" });
    const switched = store.set({
      workspaceId: "ws-2",
      setBy: "op",
      atIso: "2026-06-26T00:05:00.000Z",
    });
    expect(switched.workspaceId).toBe("ws-2");
    expect(switched.setAt).toBe("2026-06-26T00:05:00.000Z");
  });

  it("clears the pointer → unbound mode, and clear is idempotent", () => {
    store.set({ workspaceId: "ws-1", setBy: "op", atIso: "2026-06-26T00:00:00.000Z" });
    store.clear();
    expect(store.get()).toBeUndefined();
    expect(() => {
      store.clear();
    }).not.toThrow();
    expect(store.get()).toBeUndefined();
  });

  it("enforces the singleton id via the CHECK constraint", () => {
    // ws-1 satisfies the foreign key, so the throw is the singleton CHECK (id must be 'active').
    expect(() =>
      db
        .prepare(
          "INSERT INTO task_workspace_active_pointer (id, workspace_id, set_by, set_at, updated_at) VALUES ('other', 'ws-1', 'op', 'x', 'x')",
        )
        .run(),
    ).toThrow();
  });
});

describe("per-slot workspace pointers for parallel Coding Workbenches", () => {
  const at = "2026-12-12T00:00:00.000Z";

  it("keeps every slot's pointer independent of slot 0 and of each other", () => {
    const slot1 = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
    const slot4 = buildActiveWorkspacePointerStoreOverDatabase(db, 4);
    store.set({ workspaceId: "ws-1", setBy: "a", atIso: at });
    slot1.set({ workspaceId: "ws-2", setBy: "a", atIso: at });

    expect(store.get()?.workspaceId).toBe("ws-1");
    expect(slot1.get()?.workspaceId).toBe("ws-2");
    expect(slot4.get()).toBeUndefined();

    slot1.clear();
    expect(slot1.get()).toBeUndefined();
    expect(store.get()?.workspaceId).toBe("ws-1");
  });

  it("lets two slots point at the same workspace", () => {
    const slot1 = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
    store.set({ workspaceId: "ws-1", setBy: "a", atIso: at });
    slot1.set({ workspaceId: "ws-1", setBy: "a", atIso: at });
    expect(slot1.get()?.workspaceId).toBe(store.get()?.workspaceId);
  });

  it("keeps the first activation time when a slot re-selects the same workspace", () => {
    const slot2 = buildActiveWorkspacePointerStoreOverDatabase(db, 2);
    slot2.set({ workspaceId: "ws-1", setBy: "a", atIso: at });
    const again = slot2.set({ workspaceId: "ws-1", setBy: "a", atIso: "2026-12-12T01:00:00.000Z" });
    expect(again.setAt).toBe(at);
    expect(again.updatedAt).toBe("2026-12-12T01:00:00.000Z");
  });

  it("drops a slot pointer when its workspace instance is deleted", () => {
    const slot3 = buildActiveWorkspacePointerStoreOverDatabase(db, 3);
    slot3.set({ workspaceId: "ws-2", setBy: "a", atIso: at });
    db.prepare("DELETE FROM task_workspace_instances WHERE workspace_id = 'ws-2'").run();
    expect(slot3.get()).toBeUndefined();
  });

  it("refuses a slot outside the stored range", () => {
    for (const slot of [-1, 1.5, 16, Number.NaN]) {
      expect(() => buildActiveWorkspacePointerStoreOverDatabase(db, slot)).toThrow(RangeError);
    }
    expect(() =>
      db
        .prepare(
          "INSERT INTO task_workspace_slot_pointer (slot, workspace_id, set_by, set_at, updated_at) VALUES (16, 'ws-1', 'a', 'x', 'x')",
        )
        .run(),
    ).toThrow();
  });
});

describe("binding changes of a pointer", () => {
  const set = (target: ActiveWorkspacePointerStore, workspaceId: string): void => {
    target.set({ workspaceId, setBy: "op", atIso: "2026-06-26T00:00:00.000Z" });
  };

  function observed(target: ActiveWorkspacePointerStore): { readonly count: () => number } {
    let changes = 0;
    target.onBindingChange(() => {
      changes += 1;
    });
    return { count: () => changes };
  }

  it("reports a set to another workspace and a clear of a bound pointer, once each", () => {
    const changes = observed(store);
    set(store, "ws-1");
    expect(changes.count()).toBe(1);
    set(store, "ws-2");
    expect(changes.count()).toBe(2);
    store.clear();
    expect(changes.count()).toBe(3);
  });

  it("reports nothing for a re-set of the bound workspace or a clear of an unbound pointer", () => {
    const changes = observed(store);
    store.clear();
    set(store, "ws-1");
    set(store, "ws-1");
    expect(changes.count()).toBe(1);
  });

  it("reports a re-set of the bound workspace that rebinds it in place", () => {
    set(store, "ws-1");
    const changes = observed(store);
    store.set({
      workspaceId: "ws-1",
      setBy: "op",
      atIso: "2026-06-26T00:00:00.000Z",
      rebinds: true,
    });
    expect(changes.count()).toBe(1);
    store.set({
      workspaceId: "ws-1",
      setBy: "op",
      atIso: "2026-06-26T00:00:00.000Z",
      rebinds: false,
    });
    expect(changes.count()).toBe(1);
  });

  it("reports a pointer the database removed with its instance at the next read", () => {
    set(store, "ws-1");
    const changes = observed(store);
    buildWorkspaceInstanceStoreOverDatabase(db).delete("ws-1");
    expect(store.get()).toBeUndefined();
    expect(changes.count()).toBe(1);
    expect(store.get()).toBeUndefined();
    expect(changes.count()).toBe(1);
  });

  it("invalidates only matching SQLite peer selections and publishes each live binding once", () => {
    const sameWorkspacePeer = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
    const sameWorkspaceOtherPeer = buildActiveWorkspacePointerStoreOverDatabase(db, 3);
    const unrelated = buildActiveWorkspacePointerStoreOverDatabase(db, 2);
    set(store, "ws-1");
    set(sameWorkspacePeer, "ws-1");
    set(sameWorkspaceOtherPeer, "ws-1");
    set(unrelated, "ws-2");

    const changes = (target: ActiveWorkspacePointerStore): (() => number) => {
      let count = 0;
      target.onBindingChange(() => {
        count += 1;
      });
      return () => count;
    };
    const primaryChanges = changes(store);
    const ownerChanges = changes(sameWorkspacePeer);
    const matchingPeerChanges = changes(sameWorkspaceOtherPeer);
    const unrelatedChanges = changes(unrelated);

    sameWorkspacePeer.set({
      workspaceId: "ws-1",
      setBy: "op",
      atIso: "2026-12-13T00:01:00.000Z",
      rebinds: true,
    });
    expect(ownerChanges()).toBe(1);
    sameWorkspacePeer.clearPeerSelections?.("ws-1");

    expect(store.get()).toBeUndefined();
    expect(sameWorkspacePeer.get()?.workspaceId).toBe("ws-1");
    expect(sameWorkspaceOtherPeer.get()).toBeUndefined();
    expect(unrelated.get()?.workspaceId).toBe("ws-2");
    expect(primaryChanges()).toBe(1);
    expect(ownerChanges()).toBe(1);
    expect(matchingPeerChanges()).toBe(1);
    expect(unrelatedChanges()).toBe(0);
    expect(
      db.prepare("SELECT workspace_id FROM task_workspace_slot_pointer WHERE slot = 2").get(),
    ).toEqual({ workspace_id: "ws-2" });
  });

  it("reports the change of a Workbench slot's pointer to that slot's observers only", () => {
    const slot = buildActiveWorkspacePointerStoreOverDatabase(db, 1);
    const primary = observed(store);
    const other = observed(slot);
    set(slot, "ws-2");
    expect(other.count()).toBe(1);
    expect(primary.count()).toBe(0);
  });

  it("stops reporting once the observer unsubscribed", () => {
    let changes = 0;
    const unsubscribe = store.onBindingChange(() => {
      changes += 1;
    });
    unsubscribe();
    set(store, "ws-1");
    expect(changes).toBe(0);
  });

  it("keeps the committed binding and reports an observer failure without its details", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      store.onBindingChange(() => {
        throw new Error("local observer detail");
      });
      const next = observed(store);
      store.transaction(() => {
        set(store, "ws-1");
      });
      expect(store.get()?.workspaceId).toBe("ws-1");
      expect(next.count()).toBe(1);
      const failed = sink.events.find(
        (event) => event.op === "task-workspace.binding-observer.failed",
      );
      if (failed === undefined) throw new Error("Missing durable binding observer diagnostic");
      const line = formatActivityLogProofLine(failed);
      expectActivityLogProof("task-workspace.binding-observer.failed.line", line);
      expect(line).not.toContain("local observer detail");
    } finally {
      resetServerLogger();
    }
  });
});
