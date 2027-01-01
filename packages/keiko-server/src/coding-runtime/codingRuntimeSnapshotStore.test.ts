import { bindVerificationFixture } from "../test-support/nativeVerificationRuntime.js";
import * as hostBoot from "./nativeCheckBoot.js";
import { privateWorkspaceId, type PrivateWorkspaceId } from "./runtimeIdentifiers.js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUiStoreOverDatabase, openNodeUiDatabase } from "../store/db.js";
import type {
  CodingWorkbenchIssueBinding,
  CodingWorkbenchOperatorDecision,
} from "@oscharko-dev/keiko-contracts";
import { CODING_WORKBENCH_RUNTIME_FAILURE_CODES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import {
  CODING_WORKBENCH_STOP_CAUSES,
  CODING_WORKBENCH_VERIFICATION_GAPS,
  lastAllowedCodingRunMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { CODING_WORKBENCH_OPERATOR_DECISIONS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { noteWindowsStartCheckUnanswered } from "./windowsProgramProbe.js";
import { restoreV13SchemaFixture } from "../store/legacySchemaTestFixture.js";
import { MIGRATIONS, runMigrations, SCHEMA_VERSION } from "../store/schema.js";
import {
  codingRunExecutes,
  createCodingRuntimeRunStore,
  createCodingRuntimeSnapshotStore,
  latestSettledRun,
  type CodingRuntimeSnapshot,
} from "./codingRuntimeSnapshotStore.js";

vi.mock("./nativeCheckBoot.js", () => ({ nativeCheckBootDigest: vi.fn(() => "a".repeat(64)) }));

const at = "2026-07-13T10:00:00.000Z";
const digest = "a".repeat(64);
function snapshot(runId = "run-1"): CodingRuntimeSnapshot {
  return {
    schemaVersion: "1",
    runId,
    state: "starting",
    revision: 0,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: at,
    updatedAt: at,
    taskDigest: digest,
    workspaceDigest: digest,
    operatorDigest: digest,
    authorityDigest: digest,
    bindingDigest: digest,
    provenanceDigest: digest,
    patchByteCount: 0,
    modelRequestCount: 0,
  };
}
it("keeps live native readers across server restart until each owner proves exit", () => {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  try {
    const first = createCodingRuntimeRunStore(db);
    const hold = first.nativeVerification;
    if (!hold) throw new Error("Missing durable checkout gate");
    bindVerificationFixture(hold, "run-1", "run-2");
    const releaseOne = hold.acquire("checkout", "run-1");
    const releaseTwo = hold.acquire("checkout", "run-2");
    assertReader(releaseOne);
    assertReader(releaseTwo);
    const reopened = createCodingRuntimeRunStore(db).forWorkbench(2);
    expect(reopened.nativeVerification?.busy("checkout")).toBe(true);
    expect(reopened.nativeVerification?.busy("other")).toBe(false);
    releaseOne();
    releaseOne();
    expect(reopened.nativeVerification?.busy("checkout")).toBe(true);
    reopened.nativeVerification?.reaped("unrelated");
    expect(reopened.nativeVerification?.busy("checkout")).toBe(true);
    reopened.nativeVerification?.reaped("run-2");
    expect(reopened.nativeVerification?.busy("checkout")).toBe(false);
    releaseTwo();
    expect(reopened.nativeVerification?.busy("checkout")).toBe(false);
  } finally {
    db.close();
  }
});

it("persists an unconfirmed native reader through an actual database close and reopen", () => {
  const parent = mkdtempSync(join(tmpdir(), "native-check-"));
  const file = join(parent, "gate.sqlite");
  try {
    {
      using db = new DatabaseSync(file);
      runMigrations(db);
      const ledger = createCodingRuntimeRunStore(db).nativeVerification;
      bindVerificationFixture(ledger, "lost-owner");
      ledger?.acquire("target", "lost-owner");
    }
    {
      using db = new DatabaseSync(file);
      const live = createCodingRuntimeRunStore(db).nativeVerification;
      expect(live?.busy("target")).toBe(true);
      expect(live?.busy("another")).toBe(false);
      live?.reaped("lost-owner");
    }
    using reopened = new DatabaseSync(file);
    expect(storeForCheckout(reopened, "target")).toBe(false);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

it("recovers a check from an earlier kernel without expiring a live checkout by age", () => {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  try {
    const hold = createCodingRuntimeRunStore(db).nativeVerification;
    if (!hold) throw new Error("Missing durable checkout gate");
    bindVerificationFixture(hold, "old-run", "current-run");
    hold.acquire("old", "old-run");
    hold.acquire("current", "current-run");
    db.exec("UPDATE coding_native_checks SET host_uptime = 0");
    expect(storeForCheckout(db, "current")).toBe(true);
    db.exec("UPDATE coding_native_checks SET boot_digest = lower(hex(zeroblob(32)))");
    vi.mocked(hostBoot.nativeCheckBootDigest).mockReturnValueOnce(null);
    expect(storeForCheckout(db, "old")).toBe(true);
    expect(storeForCheckout(db, "old")).toBe(false);
    hold.acquire("current", "current-run");
    db.exec("UPDATE coding_native_checks SET host_uptime = 9223372036854775807");
    expect(storeForCheckout(db, "current")).toBe(false);
  } finally {
    db.close();
  }
});

function assertReader(reader: (() => void) | "check-unconfirmed"): asserts reader is () => void {
  if (reader === "check-unconfirmed") throw new Error("Missing check reader");
}

function storeForCheckout(db: DatabaseSync, root: string): boolean | undefined {
  return createCodingRuntimeRunStore(db).nativeVerification?.busy(root);
}

function store(): ReturnType<typeof createCodingRuntimeSnapshotStore> {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  return createCodingRuntimeSnapshotStore(db);
}

const ISSUE_BINDING: CodingWorkbenchIssueBinding = {
  schemaVersion: "1",
  repositoryId: "repository-0123456789abcdef",
  remoteDigest: "1".repeat(64),
  issueNumber: 3385,
  issueIdDigest: "2".repeat(64),
  defaultBaseRef: "dev",
  contentRevisionDigest: "3".repeat(64),
  bindingDigest: "4".repeat(64),
};

// The seven v22 columns, in migration order. Content-free by construction: an id the task workspace
// already derives, four digests, a number and a branch name — never a title, body, URL or remote.
const ISSUE_COLUMNS = [
  "issue_repository_id",
  "issue_remote_digest",
  "issue_number",
  "issue_id_digest",
  "issue_default_base_ref",
  "issue_content_revision_digest",
  "issue_binding_digest",
] as const;

// A V29-shaped row, written directly. `createCodingRuntimeSnapshotStore` prepares its statements
// against the HEAD column set, so it cannot be constructed against an older schema at all — the
// assertion at the end of this test states exactly that. Only the NOT NULL columns are given; every
// later column this test cares about is set by the UPDATE that follows.
function seedV29Row(db: DatabaseSync): void {
  const s = snapshot();
  db.prepare(
    `INSERT INTO coding_runtime_snapshots (
       run_id, schema_version, state, revision, requested_mode, runtime_source, model_source,
       created_at, updated_at, task_digest, workspace_digest, operator_digest, authority_digest,
       binding_digest, provenance_digest, tool_call_count, patch_byte_count, model_request_count,
       issue_repository_id, issue_remote_digest, issue_number, issue_id_digest,
       issue_default_base_ref, issue_content_revision_digest, issue_binding_digest
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.runId,
    s.schemaVersion,
    s.state,
    s.revision,
    s.requestedMode,
    s.runtimeSource,
    s.modelSource,
    s.createdAt,
    s.updatedAt,
    s.taskDigest,
    s.workspaceDigest,
    s.operatorDigest,
    s.authorityDigest,
    s.bindingDigest,
    s.provenanceDigest,
    0, // tool_call_count: a retired column the store no longer reads or writes (default 0).
    s.patchByteCount,
    s.modelRequestCount,
    ISSUE_BINDING.repositoryId,
    ISSUE_BINDING.remoteDigest,
    ISSUE_BINDING.issueNumber,
    ISSUE_BINDING.issueIdDigest,
    ISSUE_BINDING.defaultBaseRef,
    ISSUE_BINDING.contentRevisionDigest,
    ISSUE_BINDING.bindingDigest,
  );
}

function columnNames(db: DatabaseSync): readonly string[] {
  return (
    db.prepare("PRAGMA table_info(coding_runtime_snapshots)").all() as { name: string }[]
  ).map((row) => row.name);
}

describe("CodingRuntimeSnapshotStore", () => {
  it("preserves v29 identity and receipt columns while adding the issue failure code", () => {
    const db = new DatabaseSync(":memory:");
    for (const migration of MIGRATIONS.filter((entry) => entry.version <= 29)) {
      db.exec(migration.sql);
      migration.apply?.(db);
    }
    db.exec("PRAGMA user_version = 29");
    seedV29Row(db);
    db.exec(`UPDATE coding_runtime_snapshots SET
      verified_commit_result = '{}', draft_delivery_record = '{}',
      draft_delivery_source_receipt = '{}', last_successful_verified_commit = '{}',
      ci_readiness_record = '{}', ci_observation_revision = 7`);
    // The columns THIS schema version has, read from the database rather than restated: what the
    // pin protects is that no later migration drops one or rewrites its value. Comparing whole rows
    // instead would also fail on a migration that only ADDS a column, which is not the regression
    // this test exists for and which V34 legitimately does.
    const v29Columns = columnNames(db);
    const before = db.prepare("SELECT * FROM coding_runtime_snapshots").get();
    runMigrations(db);
    const after = db.prepare("SELECT * FROM coding_runtime_snapshots").get();
    for (const column of v29Columns) {
      expect({ [column]: after?.[column] }).toEqual({ [column]: before?.[column] });
    }
    expect(columnNames(db)).toEqual(expect.arrayContaining([...v29Columns]));
    expect(() => {
      db.exec(`UPDATE coding_runtime_snapshots
      SET failure_code = 'issue-context-unavailable'`);
    }).not.toThrow();
    expect(() => {
      db.exec(`UPDATE coding_runtime_snapshots
      SET failure_code = 'unknown-failure'`);
    }).toThrow(/CHECK/u);
    expect(() => createCodingRuntimeSnapshotStore(db).create(snapshot("run-2"))).toThrow();
    db.close();
  });

  it("restores the latest run's incomplete rollback on disk without marking the next run", () => {
    const root = mkdtempSync(join(tmpdir(), "workbench-history-"));
    const path = join(root, "history.sqlite");
    const db = openNodeUiDatabase(path);
    let ui = buildUiStoreOverDatabase(db);
    try {
      const projectPath = join(root, "project");
      mkdirSync(projectPath);
      ui.createProject(projectPath);
      const history = ui.codingHistory;
      if (!history) throw new Error("Missing history store");
      const task = history.create({
        projectPath,
        title: "Review",
        modelId: "coding",
        workspaceId: "ws-1",
        taskId: "task-1",
        branch: "main",
        operatorDigest: digest,
      });
      history.bindRun(task.id, "run-1");
      const store = createCodingRuntimeRunStore(db);
      const owner = store.forWorkbench(2);
      owner.create(snapshot());
      expect(store.forWorkbench(1).recordRollbackIncomplete?.("run-1")).toBe(false);
      expect(owner.recordRollbackIncomplete?.("run-1")).toBe(true);
      owner.transition("run-1", {
        state: "failed",
        failureCode: "edits-blocked",
        updatedAt: at,
        terminalAt: at,
        revision: 1,
      });
      ui.close();
      ui = buildUiStoreOverDatabase(openNodeUiDatabase(path));
      const reopened = ui.codingHistory;
      if (!reopened) throw new Error("Missing reopened history store");
      expect(reopened.detail(task.id, digest)?.task).toMatchObject({
        latestRunId: "run-1",
        rollbackIncomplete: true,
      });
      reopened.bindRun(task.id, "run-2");
      expect(reopened.detail(task.id, digest)?.task).not.toHaveProperty("rollbackIncomplete");
    } finally {
      ui.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("round-trips only the bounded terminal process result", () => {
    const s = store();
    s.create(snapshot());
    const result = {
      status: "failed" as const,
      exitCode: 9,
      output: { byteCount: 12, lineCount: 1, sha256: "b".repeat(64), truncated: false },
      error: { byteCount: 99, lineCount: 3, sha256: "c".repeat(64), truncated: true },
    };
    s.transition("run-1", { state: "failed", revision: 1, updatedAt: at, result });

    expect(s.get("run-1")?.result).toEqual(result);
    expect(JSON.stringify(s.get("run-1"))).not.toContain("stdout body");
  });

  // #2906 round-3 review (KEIKO-0532): coding_runtime_snapshots.failure_code is a hand-maintained
  // CHECK constraint copy of CODING_WORKBENCH_RUNTIME_FAILURE_CODES. A contract literal the
  // constraint does not also list makes an otherwise-valid terminal transition fail with
  // SQLITE_CONSTRAINT instead of recording the failure. Round-trip every literal so the two lists
  // are pinned in sync, not just the ones a hand-picked example happens to cover.
  it("round-trips every CODING_WORKBENCH_RUNTIME_FAILURE_CODES literal as a terminal failure_code", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    for (const failureCode of CODING_WORKBENCH_RUNTIME_FAILURE_CODES) {
      const runId = `run-${failureCode}`;
      s.create(snapshot(runId));
      const failed = s.transition(runId, {
        state: "failed",
        revision: 1,
        updatedAt: at,
        failureCode,
      });
      expect(failed.failureCode).toBe(failureCode);
      expect(s.get(runId)?.failureCode).toBe(failureCode);
    }
  });

  it.each([0, 4])("frees slot %i when an interrupted run is closed (#4931, #4966)", (slot) => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const store = createCodingRuntimeRunStore(db);
    store.create(snapshot(), slot);
    expect(store.hasBlockingWorkspaceRun(digest)).toBe(true);
    expect(store.closeInterruptedRuns(at)).toEqual([{ runId: "run-1", origin: "interrupted" }]);
    const closed = store.get("run-1");
    expect(closed).toMatchObject({
      state: "recovery-required",
      failureCode: "recovery-required",
      revision: 1,
      terminalAt: at,
    });
    expect(store.listRecentActive()).toEqual([]);
    const restored = createCodingRuntimeRunStore(db);
    expect(restored.closeInterruptedRuns(at)).toEqual([]);
    expect(restored.hasBlockingWorkspaceRun(digest)).toBe(false);
    expect(restored.get("run-1")).toEqual(closed);
    restored.create(snapshot("run-2"), slot);
    restored.create(snapshot("run-3"), slot === 0 ? 4 : 0);
    expect(restored.listRecentActive()).toHaveLength(2);
  });

  // Version 1.7.2 kept such rows open until a person confirmed each; several could wait at once.
  it.each([null, at])("closes every run 1.7.2 left waiting (confirmed at %s)", (confirmedAt) => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const store = createCodingRuntimeRunStore(db);
    for (const [slot, runId] of [
      [0, "run-1"],
      [2, "run-2"],
      [15, "run-3"],
    ] as const)
      store.create(snapshot(runId), slot);
    db.prepare(
      "UPDATE coding_runtime_snapshots SET state='recovery-required', failure_code='recovery-required', recovery_acknowledged_at=?",
    ).run(confirmedAt);
    const restored = createCodingRuntimeRunStore(db);
    expect(restored.closeInterruptedRuns(at)).toEqual(
      ["run-1", "run-2", "run-3"].map((runId) => ({ runId, origin: "carried-over" })),
    );
    expect(restored.listRecentActive()).toEqual([]);
    expect(restored.get("run-1")).toMatchObject({ state: "recovery-required", terminalAt: at });
    restored.create(snapshot("run-4"));
  });

  it("admits a linked successor of an interrupted run without rewriting it", () => {
    const s = store();
    s.create(snapshot());
    s.closeInterruptedRuns("2026-07-13T10:01:00.000Z");
    const interrupted = s.get("run-1");

    const successor = {
      ...snapshot("run-2"),
      createdAt: "2026-07-13T10:03:00.000Z",
      updatedAt: "2026-07-13T10:03:00.000Z",
      predecessorRunId: "run-1",
    } satisfies CodingRuntimeSnapshot;
    expect(s.create(successor)).toEqual(successor);
    expect(s.get("run-1")).toEqual(interrupted);
    expect(s.listRecentActive()).toEqual([successor]);
  });

  it("admits a linked successor without rewriting an ordinary terminal predecessor", () => {
    const s = store();
    s.create(snapshot());
    const failed = s.transition("run-1", {
      state: "failed",
      revision: 1,
      updatedAt: "2026-07-13T10:01:00.000Z",
      terminalAt: "2026-07-13T10:01:00.000Z",
    });

    expect(
      s.create({
        ...snapshot("run-2"),
        createdAt: "2026-07-13T10:02:00.000Z",
        updatedAt: "2026-07-13T10:02:00.000Z",
        predecessorRunId: "run-1",
      }).predecessorRunId,
    ).toBe("run-1");
    expect(s.get("run-1")).toEqual(failed);
  });

  it("does not treat a terminal timestamp alone as a settled predecessor", () => {
    const s = store();
    const prior = { ...snapshot(), state: "running", terminalAt: at } as const;
    s.create(prior);

    expect(() => s.create({ ...snapshot("run-2"), predecessorRunId: prior.runId })).toThrow(
      "predecessor runtime snapshot was not settled",
    );
    expect(s.get(prior.runId)).toEqual(prior);
    expect(s.get("run-2")).toBeUndefined();
  });

  it("preserves the interrupted run's record when successor insertion fails", () => {
    const s = store();
    s.create(snapshot("run-2"));
    s.transition("run-2", { state: "succeeded", revision: 1, updatedAt: at, terminalAt: at });
    s.create(snapshot());
    s.closeInterruptedRuns("2026-07-13T10:01:00.000Z");
    const interrupted = s.get("run-1");

    expect(() =>
      s.create({
        ...snapshot("run-2"),
        createdAt: "2026-07-13T10:03:00.000Z",
        updatedAt: "2026-07-13T10:03:00.000Z",
        predecessorRunId: "run-1",
      }),
    ).toThrow();
    expect(s.get("run-1")).toEqual(interrupted);
    expect(s.listRecentActive()).toEqual([]);
  });

  it("rolls back the successor of an interrupted run when the durable history binding fails", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db, {
      bindRun: (_taskId: string, runId: string): void => {
        expect(
          db
            .prepare("SELECT workbench_slot FROM coding_runtime_snapshots WHERE run_id = ?")
            .get(runId),
        ).toEqual({ workbench_slot: 0 });
        throw new Error("test Coding History binding refusal");
      },
    });
    ledger.create(snapshot(), 15);
    ledger.closeInterruptedRuns("2026-07-13T10:01:00.000Z");
    const interrupted = ledger.get("run-1");
    const attach = ledger.forWorkbench(0).createWithHistory;
    if (attach === undefined) throw new Error("expected a shared-database history binding");

    expect(() => attach({ ...snapshot("run-2"), predecessorRunId: "run-1" }, "task-one")).toThrow(
      "test Coding History binding refusal",
    );
    expect(ledger.get("run-1")).toEqual(interrupted);
    expect(ledger.get("run-2")).toBeUndefined();
    expect(ledger.listRecentActive()).toEqual([]);
  });

  it("prunes oldest settled entries in one bounded transaction", () => {
    const s = store();
    for (let i = 0; i < 10_001; i += 1) {
      const run = snapshot(`run-${String(i)}`);
      s.create(run);
      s.transition(run.runId, { state: "succeeded", revision: 1, updatedAt: at, terminalAt: at });
    }
    const prunable = s.listPrunableSettled();
    expect(prunable).toEqual(["run-0"]);
    expect(s.get("run-0")).toBeDefined();
    s.deletePruned(prunable);
    expect(s.get("run-0")).toBeUndefined();
    expect(s.listAll(10_000)).toHaveLength(10_000);
    const started = performance.now();
    expect(s.listAll(25)).toHaveLength(25);
    // The indexed, bounded query must not degrade into loading the retained 10k-row ledger.
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("CodingRuntimeSnapshotStore fail-closed validation", () => {
  // R6 (#4698): the consent a run was admitted with survives the store and every transition.
  it("keeps a run's frozen start selection through transitions", () => {
    const s = store();
    const startSelection = {
      projectMemory: { enabled: false },
      jiraPodId: null,
      githubPodId: null,
      knowledgeScopes: [],
      connectorScopes: [],
      mcpServers: ["docs"],
    } as const;
    s.create({ ...snapshot(), startSelection });
    s.transition("run-1", { state: "running", revision: 2, updatedAt: at });

    expect(s.get("run-1")?.startSelection).toEqual(startSelection);
    expect(s.get("run-1")).not.toHaveProperty("startSelectionUnreadable");
  });

  // #4698 lab audit + review: the launch's granted mode and a Resume's narrowing survive the store,
  // later transitions keep it, a widening write fails closed, and a row recorded before the mode
  // was gets the narrowest mode.
  it("keeps the mode a run was last allowed, narrowing only", () => {
    const s = store();
    s.create({ ...snapshot(), allowedMode: "supervised-coding" });
    expect(lastAllowedCodingRunMode(s.get("run-1") ?? snapshot())).toBe("supervised-coding");
    s.transition("run-1", {
      state: "running",
      revision: 2,
      updatedAt: at,
      allowedMode: "governed-assist",
    });
    s.transition("run-1", { state: "paused", revision: 3, updatedAt: at });
    expect(s.get("run-1")?.allowedMode).toBe("governed-assist");
    expect(() =>
      s.transition("run-1", {
        state: "running",
        revision: 4,
        updatedAt: at,
        allowedMode: "autonomous-delivery",
      }),
    ).toThrow("coding run allowed mode can only narrow");
    expect(s.get("run-1")).toMatchObject({ allowedMode: "governed-assist", revision: 3 });
  });

  it("caps a run recorded before its allowed mode at the narrowest mode", () => {
    const s = store();
    s.create({ ...snapshot(), requestedMode: "autonomous-delivery" });
    expect(s.get("run-1")).not.toHaveProperty("allowedMode");
    expect(lastAllowedCodingRunMode(s.get("run-1") ?? snapshot())).toBe("governed-assist");
  });

  // #4698 review: the configured MCP servers a run admitted (by name and digest) and the Jira Pod
  // credential identity it bound are kept, and a record that no longer reads refuses the Retry
  // instead of checking nothing.
  it("keeps the admitted identities and marks an unreadable record", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    const identities = { mcpServers: { docs: "a".repeat(64) }, jiraPod: "b".repeat(64) };
    s.create({ ...snapshot(), admittedIdentities: identities });
    expect(s.get("run-1")?.admittedIdentities).toEqual(identities);
    db.prepare("UPDATE coding_runtime_snapshots SET admitted_identities = ? WHERE run_id = ?").run(
      '{"mcpServers":{}}',
      "run-1",
    );
    expect(s.get("run-1")?.admittedIdentities).toEqual({ mcpServers: {} });
    const digest = "a".repeat(64);
    for (const stored of [
      '{"docs":"' + digest + '"}',
      '{"mcpServers":{"docs":"short"}}',
      '{"mcpServers":["docs"]}',
      '{"mcpServers":{"bad name!":"' + digest + '"}}',
      '{"mcpServers":{},"jiraPod":"short"}',
      '{"mcpServers":{},"jiraPod":null}',
      '{"mcpServers":{},"extra":"' + digest + '"}',
    ]) {
      db.prepare(
        "UPDATE coding_runtime_snapshots SET admitted_identities = ? WHERE run_id = ?",
      ).run(stored, "run-1");
      expect(s.get("run-1")).toMatchObject({ startSelectionUnreadable: true });
      expect(s.get("run-1")).not.toHaveProperty("admittedIdentities");
    }
  });

  it("keeps a row with an unreadable selection readable, marked so its Retry is refused", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create({
      ...snapshot(),
      startSelection: {
        projectMemory: { enabled: true },
        jiraPodId: null,
        githubPodId: null,
        knowledgeScopes: [],
        connectorScopes: [],
        mcpServers: "all-enabled",
      },
    });
    db.prepare(
      "UPDATE coding_runtime_snapshots SET start_selection = ? WHERE run_id = 'run-1'",
    ).run(JSON.stringify({ projectMemory: { enabled: true }, taskIntent: "smuggled" }));

    expect(s.get("run-1")).toMatchObject({ runId: "run-1", startSelectionUnreadable: true });
    expect(s.get("run-1")).not.toHaveProperty("startSelection");
    expect(s.listAll().map((row) => row.runId)).toEqual(["run-1"]);
  });

  // #2386 regression: "paused" is a persistable lifecycle state. The store's own state allowlist
  // silently rejected it (throw → opaque 400 at the route), so a green contract-level state
  // machine still could not pause a real run.
  it("persists the paused state through a running round-trip", () => {
    const s = store();
    s.create(snapshot());
    s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
    expect(s.transition("run-1", { state: "paused", revision: 2, updatedAt: at }).state).toBe(
      "paused",
    );
    expect(s.get("run-1")?.state).toBe("paused");
    expect(s.transition("run-1", { state: "running", revision: 3, updatedAt: at }).state).toBe(
      "running",
    );
  });

  it("rejects a transition that does not increase the revision", () => {
    const s = store();
    s.create(snapshot());
    s.transition("run-1", { state: "ready", revision: 1, updatedAt: at });
    expect(() => s.transition("run-1", { state: "running", revision: 1, updatedAt: at })).toThrow(
      "runtime revision must increase",
    );
  });

  it("deletes a snapshot row by run id", () => {
    const s = store();
    s.create(snapshot());
    s.transition("run-1", { state: "succeeded", revision: 1, updatedAt: at, terminalAt: at });
    s.delete("run-1");
    expect(s.get("run-1")).toBeUndefined();
    expect(() => {
      s.delete("bad id!");
    }).toThrow();
  });

  it("rejects snapshots with unknown states, oversized counters, and bad limits", () => {
    const s = store();
    expect(() =>
      s.create({ ...snapshot(), state: "exploded" as CodingRuntimeSnapshot["state"] }),
    ).toThrow("invalid runtime snapshot state");
    expect(() => s.create({ ...snapshot(), patchByteCount: Number.MAX_SAFE_INTEGER + 2 })).toThrow(
      "invalid patchByteCount",
    );
    expect(() => s.listAll(0)).toThrow("invalid list limit");
    expect(() => s.listRecentActive(10_001)).toThrow("invalid list limit");
  });

  it("rolls back the whole prune transaction when any run id is malformed", () => {
    const s = store();
    s.create(snapshot());
    s.transition("run-1", { state: "succeeded", revision: 1, updatedAt: at, terminalAt: at });
    expect(() => {
      s.deletePruned(["run-1", "bad id!"]);
    }).toThrow();
    expect(s.get("run-1")).toBeDefined();
    s.deletePruned([]);
    expect(s.get("run-1")).toBeDefined();
  });
});

// #4491: why a run that settled `verification-not-evidenced` has no passing check after its last
// change is durable, so a reload or restart still names the concrete gap.
describe("verificationGap persistence (schema v83)", () => {
  function gapRow(db: DatabaseSync): string | null {
    return (
      db
        .prepare("SELECT verification_gap FROM coding_runtime_snapshots WHERE run_id = ?")
        .get("run-1") as { verification_gap: string | null }
    ).verification_gap;
  }

  it.each(CODING_WORKBENCH_VERIFICATION_GAPS)(
    "round-trips the gap %s through the settlement, including the persisted column",
    (verificationGap) => {
      const db = new DatabaseSync(":memory:");
      runMigrations(db);
      const s = createCodingRuntimeSnapshotStore(db);
      s.create(snapshot());
      s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
      const failed = s.transition("run-1", {
        state: "failed",
        revision: 2,
        updatedAt: at,
        failureCode: "verification-not-evidenced",
        verificationGap,
      });

      expect(failed.verificationGap).toBe(verificationGap);
      expect(s.get("run-1")?.verificationGap).toBe(verificationGap);
      expect(gapRow(db)).toBe(verificationGap);
      db.close();
    },
  );

  it("refuses a gap on any settlement that is not verification-not-evidenced", () => {
    const s = store();
    s.create(snapshot());
    s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
    expect(() =>
      s.transition("run-1", {
        state: "failed",
        revision: 2,
        updatedAt: at,
        failureCode: "runtime-failed",
        verificationGap: "no-check-run",
      }),
    ).toThrow("verificationGap is only valid with verification-not-evidenced");
  });

  it("writes the gap on every transition, so a later state never keeps it", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create(snapshot());
    s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
    s.transition("run-1", {
      state: "failed",
      revision: 2,
      updatedAt: at,
      failureCode: "verification-not-evidenced",
      verificationGap: "check-failed",
    });
    s.transition("run-1", {
      state: "failed",
      revision: 3,
      updatedAt: at,
      failureCode: "runtime-failed",
    });
    expect(s.get("run-1")?.verificationGap).toBeUndefined();
    expect(gapRow(db)).toBeNull();
    db.close();
  });
});

describe("pauseReason persistence (schema v34)", () => {
  // Owner review, PR #3452: `markNonterminalRecoveryRequired` writes `state` by raw SQL and used to
  // leave `pause_reason` behind, so a run paused for an operator decision when the process restarted
  // became a row `assertSnapshot` refuses on the very next read — which is `startupReconcileNow`'s
  // own `listRecentActive`, so the BFF would not have come up. The restart path must clear the
  // reason like every other state change, and every later read of the row must work.
  it("clears pauseReason when a restart marks a paused run recovery-required", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create(snapshot());
    s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
    s.transition("run-1", {
      state: "paused",
      revision: 2,
      updatedAt: at,
      pauseReason: "workspace-script-trust",
    });

    expect(s.closeInterruptedRuns("2026-07-13T10:00:01.000Z")).toHaveLength(1);

    expect(() => s.listRecentActive(1)).not.toThrow();
    expect(s.get("run-1")).toMatchObject({ state: "recovery-required" });
    expect(s.get("run-1")?.pauseReason).toBeUndefined();
    const row = db
      .prepare("SELECT pause_reason FROM coding_runtime_snapshots WHERE run_id = ?")
      .get("run-1") as { pause_reason: string | null };
    expect(row.pause_reason).toBeNull();
    db.close();
  });

  // A `running` -> `paused` transition is the only legal path into `paused` from this fixture's
  // initial `starting` state (mirrors "persists the paused state through a running round-trip"
  // above). `pauseReason` must round-trip through both the in-memory snapshot and the persisted
  // `pause_reason` column, not only the object the store happens to keep around.
  it("round-trips a pauseReason through a running -> paused transition, including the persisted column", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create(snapshot());
    s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
    const paused = s.transition("run-1", {
      state: "paused",
      revision: 2,
      updatedAt: at,
      pauseReason: "workspace-script-trust",
    });

    expect(paused.pauseReason).toBe("workspace-script-trust");
    expect(s.get("run-1")?.pauseReason).toBe("workspace-script-trust");
    const row = db
      .prepare("SELECT pause_reason FROM coding_runtime_snapshots WHERE run_id = ?")
      .get("run-1") as { pause_reason: string | null };
    expect(row.pause_reason).toBe("workspace-script-trust");
    db.close();
  });

  // The pin that matters most: `transition()` WRITES `pauseReason: transition.pauseReason` rather
  // than merging it in, so a later transition that omits the field must clear a previously set
  // reason instead of letting `...current` carry it forward into every later state forever.
  it("clears pauseReason when a paused run transitions away from paused", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create(snapshot());
    s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
    s.transition("run-1", {
      state: "paused",
      revision: 2,
      updatedAt: at,
      pauseReason: "workspace-script-trust",
    });

    const resumed = s.transition("run-1", { state: "running", revision: 3, updatedAt: at });

    expect(resumed.pauseReason).toBeUndefined();
    expect(s.get("run-1")?.pauseReason).toBeUndefined();
    const row = db
      .prepare("SELECT pause_reason FROM coding_runtime_snapshots WHERE run_id = ?")
      .get("run-1") as { pause_reason: string | null };
    expect(row.pause_reason).toBeNull();
    db.close();
  });

  it("rejects a pauseReason on a transition to a non-paused state", () => {
    const s = store();
    s.create(snapshot());

    expect(() =>
      s.transition("run-1", {
        state: "running",
        revision: 1,
        updatedAt: at,
        pauseReason: "workspace-script-trust",
      }),
    ).toThrow("pauseReason is only valid while paused");
  });

  // Same shape as "round-trips every CODING_WORKBENCH_RUNTIME_FAILURE_CODES literal as a terminal
  // failure_code" above: the vocabulary is derived from the contract constant, never restated, so a
  // future-widened vocabulary is covered by this test without an edit here.
  it("round-trips every CODING_WORKBENCH_OPERATOR_DECISIONS literal as a pauseReason while paused", () => {
    for (const pauseReason of CODING_WORKBENCH_OPERATOR_DECISIONS) {
      const s = store();
      s.create(snapshot());
      s.transition("run-1", { state: "running", revision: 1, updatedAt: at });
      const paused = s.transition("run-1", {
        state: "paused",
        revision: 2,
        updatedAt: at,
        pauseReason,
      });
      expect(paused.pauseReason).toBe(pauseReason);
      expect(s.get("run-1")?.pauseReason).toBe(pauseReason);
    }
  });

  it("rejects a pauseReason outside the closed CODING_WORKBENCH_OPERATOR_DECISIONS vocabulary", () => {
    const s = store();
    s.create(snapshot());
    s.transition("run-1", { state: "running", revision: 1, updatedAt: at });

    expect(() =>
      s.transition("run-1", {
        state: "paused",
        revision: 2,
        updatedAt: at,
        pauseReason: "not-a-real-operator-decision" as CodingWorkbenchOperatorDecision,
      }),
    ).toThrow("invalid pauseReason");
  });
});

describe("issue-bound snapshots (#3385, schema v22)", () => {
  it("round-trips the content-free issue binding and keeps it through transitions and recovery", () => {
    const s = store();
    s.create({ ...snapshot(), issueBinding: ISSUE_BINDING });

    expect(s.get("run-1")?.issueBinding).toEqual(ISSUE_BINDING);
    expect(s.listRecentActive(1)[0]?.issueBinding).toEqual(ISSUE_BINDING);
    expect(
      s.transition("run-1", { state: "running", revision: 1, updatedAt: at }).issueBinding,
    ).toEqual(ISSUE_BINDING);
    expect(s.closeInterruptedRuns("2026-07-13T10:01:00.000Z")).toMatchObject([{ runId: "run-1" }]);
    const recovered = s.get("run-1");
    expect(recovered?.state).toBe("recovery-required");
    expect(recovered?.issueBinding).toEqual(ISSUE_BINDING);
    expect(s.listAll(1)[0]?.issueBinding).toEqual(ISSUE_BINDING);
  });

  it("persists no issue columns for a generic run", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create(snapshot());

    expect(s.get("run-1")?.issueBinding).toBeUndefined();
    expect("issueBinding" in (s.get("run-1") ?? {})).toBe(false);
    const row = db
      .prepare(`SELECT ${ISSUE_COLUMNS.join(", ")} FROM coding_runtime_snapshots WHERE run_id = ?`)
      .get("run-1") as Record<string, unknown>;
    for (const column of ISSUE_COLUMNS) expect(row[column], column).toBeNull();
  });

  it("refuses a malformed issue binding field by field", () => {
    const rejected: readonly Partial<Record<keyof CodingWorkbenchIssueBinding, unknown>>[] = [
      { schemaVersion: "2" },
      { repositoryId: "" },
      { repositoryId: "../escape" },
      { repositoryId: "a".repeat(129) },
      { remoteDigest: "not-a-digest" },
      { remoteDigest: "A".repeat(64) },
      { issueNumber: 0 },
      { issueNumber: 2.5 },
      { issueNumber: 1_000_000_001 },
      { issueIdDigest: "2".repeat(63) },
      { defaultBaseRef: "" },
      { defaultBaseRef: "dev branch" },
      { defaultBaseRef: "feature/../x" },
      { defaultBaseRef: "-dev" },
      { contentRevisionDigest: 42 },
      { bindingDigest: "4".repeat(65) },
    ];
    for (const override of rejected) {
      const s = store();
      expect(
        () =>
          s.create({
            ...snapshot(),
            issueBinding: { ...ISSUE_BINDING, ...override } as CodingWorkbenchIssueBinding,
          }),
        JSON.stringify(override),
      ).toThrow(/issue/u);
      expect(s.get("run-1")).toBeUndefined();
    }
  });

  it("fails closed on a partially persisted issue binding row instead of projecting a generic run", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create({ ...snapshot(), issueBinding: ISSUE_BINDING });
    db.exec("UPDATE coding_runtime_snapshots SET issue_number = NULL WHERE run_id = 'run-1'");

    expect(() => s.get("run-1")).toThrow(/issue binding/u);
    expect(() => s.listRecentActive(1)).toThrow(/issue binding/u);
  });

  // D9-style migration pin: forward-only in production, and the reverse fixture must remove exactly
  // what v22 added so a v13 database migrates to the same shape a fresh one has.
  it("adds the seven issue columns forward-only and the legacy fixture removes them", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const fresh = columnNames(db);
    for (const column of ISSUE_COLUMNS) expect(fresh, column).toContain(column);

    restoreV13SchemaFixture(db);
    const legacy = columnNames(db);
    for (const column of ISSUE_COLUMNS) expect(legacy, column).not.toContain(column);

    runMigrations(db);
    expect(columnNames(db)).toEqual(fresh);
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(
      SCHEMA_VERSION,
    );
    const s = createCodingRuntimeSnapshotStore(db);
    s.create({ ...snapshot(), issueBinding: ISSUE_BINDING });
    expect(s.get("run-1")?.issueBinding).toEqual(ISSUE_BINDING);
  });

  it("retains context identity across store reconstruction without a delivery binding", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    createCodingRuntimeSnapshotStore(db).create({
      ...snapshot(),
      issueContextBinding: ISSUE_BINDING,
    });
    const restored = createCodingRuntimeSnapshotStore(db).get("run-1");
    expect(restored?.issueContextBinding).toEqual(ISSUE_BINDING);
    expect(restored?.issueBinding).toBeUndefined();
    expect(() =>
      createCodingRuntimeSnapshotStore(db).create({
        ...snapshot(),
        runId: "conflicting",
        issueBinding: ISSUE_BINDING,
        issueContextBinding: ISSUE_BINDING,
      }),
    ).toThrow("mutually exclusive");
    expect(() => {
      db.exec("UPDATE coding_runtime_snapshots SET issue_purpose = 'unknown'");
    }).toThrow(/CHECK/u);
    db.close();
  });

  it("holds the SQL bounds on every issue column, not only the store's own validation", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create({ ...snapshot(), issueBinding: ISSUE_BINDING });
    for (const [column, value] of [
      ["issue_repository_id", "''"],
      ["issue_remote_digest", "'abc'"],
      ["issue_number", "0"],
      ["issue_number", "1000000001"],
      ["issue_id_digest", `'${"x".repeat(65)}'`],
      ["issue_default_base_ref", "''"],
      ["issue_content_revision_digest", "'short'"],
      ["issue_binding_digest", "'short'"],
    ] as const) {
      expect(() => {
        db.exec(`UPDATE coding_runtime_snapshots SET ${column} = ${value} WHERE run_id = 'run-1'`);
      }, `${column}=${value}`).toThrow(/CHECK/u);
    }
  });
});

function commitReceipt(): import("@oscharko-dev/keiko-contracts").VerifiedCommitResult {
  return {
    schemaVersion: "1",
    proposalId: "commit-1",
    runId: "run-1",
    envelopeDigest: "b".repeat(64),
    runtimeAuthorityDigest: digest,
    workspaceDigest: digest,
    repositoryDigest: "c".repeat(64),
    baseSha: "1".repeat(40),
    parentSha: "2".repeat(40),
    stagedTreeDigest: "d".repeat(64),
    verificationEvidenceId: "verification-1",
    messageDigest: "e".repeat(64),
    status: "recovery-required",
    reason: "execution-uncertain",
    recordedAt: at,
  };
}

describe("verified commit persistence (#3386, schema v23)", () => {
  it("round-trips the closed receipt through recovery without saving a live approval", () => {
    const s = store();
    s.create(snapshot());
    const receipt = commitReceipt();
    expect(s.recordVerifiedCommit(receipt).verifiedCommitResult).toEqual(receipt);
    s.closeInterruptedRuns(at);
    expect(s.get("run-1")?.verifiedCommitResult).toEqual(receipt);
    expect(JSON.stringify(s.get("run-1"))).not.toContain("approvalToken");
  });
  // #3384 batch-1 B5-6: a verified-commit write mutates a column that IS part of the public
  // snapshot, so it must advance revision/updated_at like every other public write --
  // otherwise a poller or SSE catch-up sees a same-revision no-op and misses the write.
  it("advances revision and updated_at on a verified-commit write", () => {
    const s = store();
    s.create(snapshot());
    const before = s.get("run-1");
    if (before === undefined) throw new Error("expected snapshot");
    const recordedAt = "2026-07-13T10:05:00.000Z";
    const after = s.recordVerifiedCommit(commitReceipt(), recordedAt);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.updatedAt).toBe(recordedAt);
    expect(s.get("run-1")?.revision).toBe(before.revision + 1);
    expect(s.get("run-1")?.updatedAt).toBe(recordedAt);
  });
  // #3384 batch-1 B3-6: the write is now a compare-and-swap on the exact prior bytes this call
  // observed. Simulate a second writer racing in between this call's internal prior-row read and
  // its own UPDATE (propose/execute/reconcile can all reach this path with no upstream mutex) by
  // injecting a conflicting write at the moment the UPDATE statement is prepared -- the bound
  // parameters were already computed from the pre-race read, so the CAS predicate must now refuse
  // the write instead of silently overwriting it.
  it("rejects a concurrent verified-commit write racing between its read and its write", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create(snapshot());
    s.recordVerifiedCommit(commitReceipt());
    const originalPrepare: DatabaseSync["prepare"] = db.prepare.bind(db);
    const isVerifiedCommitUpdate = (sql: string): boolean =>
      sql.includes("SET verified_commit_result = ?") && sql.includes("revision = revision + 1");
    db.prepare = (sql: string): StatementSync => {
      if (isVerifiedCommitUpdate(sql))
        originalPrepare(
          "UPDATE coding_runtime_snapshots SET verified_commit_result = ? WHERE run_id = ?",
        ).run(JSON.stringify({ ...commitReceipt(), proposalId: "commit-raced" }), "run-1");
      return originalPrepare(sql);
    };
    try {
      expect(() => s.recordVerifiedCommit({ ...commitReceipt(), proposalId: "commit-2" })).toThrow(
        "concurrent verified commit update",
      );
    } finally {
      db.prepare = originalPrepare;
      db.close();
    }
  });
  it.each([
    "approvalToken",
    "approval",
    "command",
    "args",
    "env",
    "message",
    "output",
    "diff",
    "path",
    "secret",
  ])("rejects hostile %s on write, initial create, and persisted read", (field) => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    const hostile = { ...commitReceipt(), [field]: { body: "private fixture" } };
    expect(() => s.create({ ...snapshot(), verifiedCommitResult: hostile })).toThrow(
      "invalid verified commit",
    );
    s.create(snapshot());
    expect(() => s.recordVerifiedCommit(hostile)).toThrow("invalid verified commit");
    expect(s.get("run-1")?.verifiedCommitResult).toBeUndefined();
    db.prepare("UPDATE coding_runtime_snapshots SET verified_commit_result = ?").run(
      JSON.stringify(hostile),
    );
    expect(() => s.get("run-1")).toThrow("invalid persisted verified commit");
    db.close();
  });
  it("refuses nested-body substitution and mismatched accepted run bindings", () => {
    const s = store();
    s.create(snapshot());
    for (const change of [
      { messageDigest: { secret: "private fixture" } },
      { workspaceDigest: "0".repeat(64) },
      { runtimeAuthorityDigest: "0".repeat(64) },
      { issueBindingDigest: "0".repeat(64) },
      { runId: "run-2" },
    ]) {
      const value = {
        ...commitReceipt(),
        ...change,
      } as import("@oscharko-dev/keiko-contracts").VerifiedCommitResult;
      expect(() => s.recordVerifiedCommit(value)).toThrow();
    }
    expect(s.get("run-1")?.verifiedCommitResult).toBeUndefined();
  });
  it("enforces bounded valid JSON in SQLite as well as the typed persistence boundary", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    createCodingRuntimeSnapshotStore(db).create(snapshot());
    const update = db.prepare("UPDATE coding_runtime_snapshots SET verified_commit_result = ?");
    expect(() => update.run("not-json")).toThrow();
    expect(() => update.run(JSON.stringify({ body: "x".repeat(8192) }))).toThrow();
    db.close();
  });
});

// U-31: why Keiko's shutdown cancelled a run is durable, so the restarted Workbench can say so; a
// person's own Stop leaves none.
describe("stopCause persistence (schema v85)", () => {
  function causeRow(db: DatabaseSync): string | null {
    return (
      db
        .prepare("SELECT stop_cause FROM coding_runtime_snapshots WHERE run_id = ?")
        .get("run-1") as { stop_cause: string | null }
    ).stop_cause;
  }

  function cancelled(stopCause?: CodingRuntimeSnapshot["stopCause"]): {
    readonly db: DatabaseSync;
    readonly store: ReturnType<typeof createCodingRuntimeSnapshotStore>;
  } {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const store = createCodingRuntimeSnapshotStore(db);
    store.create(snapshot());
    store.transition("run-1", {
      state: "cancelled",
      revision: 1,
      updatedAt: at,
      terminalAt: at,
      ...(stopCause === undefined ? {} : { stopCause }),
    });
    return { db, store };
  }

  it.each(CODING_WORKBENCH_STOP_CAUSES)("round-trips %s through the cancellation", (cause) => {
    const { db, store } = cancelled(cause);
    expect(store.get("run-1")?.stopCause).toBe(cause);
    expect(causeRow(db)).toBe(cause);
    db.close();
  });

  it("stores no cause for a cancellation without one", () => {
    const { db, store } = cancelled();
    expect(store.get("run-1")?.stopCause).toBeUndefined();
    expect(causeRow(db)).toBeNull();
    db.close();
  });

  it("refuses a cause on a run that was not cancelled", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const store = createCodingRuntimeSnapshotStore(db);
    store.create(snapshot());
    expect(() => {
      store.transition("run-1", {
        state: "failed",
        revision: 1,
        updatedAt: at,
        terminalAt: at,
        stopCause: "server-shutdown-working",
      });
    }).toThrow("stopCause is only valid on a cancelled run");
    db.close();
  });
});

describe("the first cause of an open recovery (#4944)", () => {
  function recovered(
    recoveryCause?: CodingRuntimeSnapshot["recoveryCause"],
  ): ReturnType<typeof createCodingRuntimeSnapshotStore> {
    const db = new DatabaseSync(":memory:");
    onTestFinished(() => {
      db.close();
    });
    runMigrations(db);
    const store = createCodingRuntimeSnapshotStore(db);
    store.create(snapshot());
    store.transition("run-1", {
      state: "recovery-required",
      revision: 1,
      updatedAt: at,
      failureCode: "recovery-required",
      recoveryCause,
    });
    return store;
  }

  it("keeps the cause beside the open question", () => {
    expect(recovered("model-turn-failed").get("run-1")).toMatchObject({
      failureCode: "recovery-required",
      recoveryCause: "model-turn-failed",
    });
  });

  it("reads a recovery without a recorded cause as one", () => {
    const row = recovered().get("run-1");
    expect(row?.failureCode).toBe("recovery-required");
    expect(row).not.toHaveProperty("recoveryCause");
  });

  it("refuses a first cause on any other state", () => {
    const store = recovered("model-turn-failed");
    expect(() =>
      store.transition("run-1", {
        state: "failed",
        revision: 2,
        updatedAt: at,
        failureCode: "runtime-failed",
        recoveryCause: "model-turn-failed",
      }),
    ).toThrow("recoveryCause is only valid on a run that requires recovery");
  });
});

describe("interrupted Windows runtime records", () => {
  const pid = 78132;
  const createdAt = "134234567890123456";
  const bootTime = "134234567890123455";
  const root = { pid, createdAt, bootTime };

  it("binds the private root to its own run before the first process list", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    const owner = ledger.forWorkbench(2);
    owner.create(snapshot());
    const other = ledger.forWorkbench(3);
    other.create(snapshot("run-2"));
    expect(() => other.recordWindowsRoot?.("run-1", root)).toThrow();
    expect(ledger.get("run-1")?.windowsProcessTracking).toBeUndefined();
    owner.recordWindowsRoot?.("run-1", { pid });
    const reopened = createCodingRuntimeRunStore(db);
    expect(reopened.readWindowsRoot?.("run-1")).toEqual({ pid });
    expect(other.readWindowsRoot?.("run-1")).toBeUndefined();
    expect(reopened.readWindowsRoot?.("run-2")).toBeUndefined();
    expect(reopened.get("run-1")).toEqual({
      ...snapshot(),
      processGuardUnavailable: true,
      windowsProcessTracking: true,
    });
    expect(() => ledger.recordWindowsRoot?.("run-1", { pid })).toThrow();
    expect(() => ledger.recordWindowsRoot?.("run-1", { ...root, pid: pid + 1 })).toThrow();
    reopened.recordWindowsRoot?.("run-1", root);
    expect(owner.readWindowsRoot?.("run-1")).toEqual(root);
    expect(() => owner.recordWindowsRoot?.("run-1", root)).toThrow();
    expect(() => owner.recordWindowsRoot?.("run-1", { pid, createdAt: bootTime })).toThrow();
    expect(ledger.readWindowsRoot?.("run-1")).toEqual(root);
    expect(JSON.stringify(ledger.listAll())).not.toMatch(/78132|13423456789012345/u);
    ledger.delete("run-1");
    expect(ledger.readWindowsRoot?.("run-1")).toBeUndefined();
  });

  it("keeps with the root that the person chose the run without the sandbox", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const owner = createCodingRuntimeRunStore(db).forWorkbench(2);
    owner.create(snapshot());
    owner.recordWindowsRoot?.("run-1", { pid }, true);
    // The measured time follows without the choice and takes nothing back.
    owner.recordWindowsRoot?.("run-1", root);
    expect(createCodingRuntimeRunStore(db).get("run-1")).toMatchObject({
      processGuardUnavailable: true,
      windowsProcessTracking: true,
      windowsSandboxDeclined: true,
    });
  });

  it.each([{ pid, createdAt }, root])("accepts a measured first observation %j", (first) => {
    const s = store();
    s.create(snapshot());
    s.recordWindowsRoot?.("run-1", first);
    expect(s.readWindowsRoot?.("run-1")).toEqual(first);
    expect(s.get("run-1")?.revision).toBe(0);
    expect(() => s.recordProcessEnd?.("run-1", "unconfirmed")).toThrow();
    s.transition("run-1", { state: "cancelled", revision: 1, updatedAt: at, terminalAt: at });
    expect(() => s.recordWindowsRoot?.("run-1", root)).toThrow();
    s.recordProcessEnd?.("run-1", "unconfirmed");
    expect(s.get("run-1")).toMatchObject({ state: "cancelled", processEnd: "unconfirmed" });
  });

  it("rejects malformed identities without marking the run", () => {
    const s = store();
    s.create(snapshot());
    for (const invalid of [
      { pid: 0 },
      { pid: 1.5 },
      { pid: 0x100000000 },
      { pid, bootTime },
      { pid, createdAt: "000012" },
      { pid, createdAt: "9223372036854775808" },
      { pid, createdAt, bootTime: "no-time" },
      { pid, createdAt: bootTime, bootTime: createdAt },
    ]) {
      expect(() => s.recordWindowsRoot?.("run-1", invalid)).toThrow();
    }
    expect(() => s.recordWindowsRoot?.("missing", root)).toThrow();
    expect(s.get("run-1")?.windowsProcessTracking).toBeUndefined();
    expect(s.readWindowsRoot?.("run-1")).toBeUndefined();
  });

  it("keeps an unproven process end through a restart and drops it once with the proof", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    const owner = ledger.forWorkbench(2);
    owner.create(snapshot());
    owner.recordWindowsRoot?.("run-1", { pid });
    expect(() => owner.recordProcessEnd?.("run-1", "unconfirmed")).toThrow();
    expect(ledger.closeInterruptedRuns(at)).toEqual([{ runId: "run-1", origin: "interrupted" }]);
    expect(() => owner.recordWindowsRoot?.("run-1", root)).toThrow();
    expect(() => ledger.forWorkbench(1).recordProcessEnd?.("run-1", "unconfirmed")).toThrow();
    owner.recordProcessEnd?.("run-1", "unconfirmed");
    const reopened = createCodingRuntimeRunStore(db);
    expect(reopened.get("run-1")).toMatchObject({
      state: "recovery-required",
      revision: 2,
      updatedAt: at,
      terminalAt: at,
      processEnd: "unconfirmed",
    });
    expect(reopened.readWindowsRoot?.("run-1")).toEqual({ pid });
    // Every later start looks for the leftover process again until its end is proven.
    expect(reopened.closeInterruptedRuns(at)).toEqual([{ runId: "run-1", origin: "unchecked" }]);
    reopened.recordProcessEnd?.("run-1", "done");
    expect(() => reopened.recordProcessEnd?.("run-1", "unconfirmed")).toThrow();
    expect(owner.get("run-1")).toMatchObject({ revision: 3, processEnd: "done" });
    expect(reopened.closeInterruptedRuns(at)).toEqual([]);
  });

  it("carries a check over that an earlier version never finished", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    ledger.create(snapshot());
    ledger.recordWindowsRoot?.("run-1", root);
    db.exec(
      "UPDATE coding_runtime_snapshots SET state='recovery-required', failure_code='recovery-required'",
    );
    db.exec("UPDATE coding_windows_runtime_recovery SET cleanup='pending'");
    expect(ledger.closeInterruptedRuns(at)).toEqual([{ runId: "run-1", origin: "carried-over" }]);
    expect(ledger.get("run-1")).toMatchObject({ terminalAt: at, processEnd: "unconfirmed" });
  });

  it("notes an unproven end on a finished run that has no Windows record", () => {
    const s = store();
    s.create(snapshot());
    s.transition("run-1", { state: "succeeded", revision: 1, updatedAt: at, terminalAt: at });
    s.recordProcessEnd?.("run-1", "unconfirmed");
    expect(s.get("run-1")).toMatchObject({ state: "succeeded", processEnd: "unconfirmed" });
    expect(s.readWindowsRoot?.("run-1")).toBeUndefined();
    expect(s.closeInterruptedRuns(at)).toEqual([]);
    s.recordProcessEnd?.("run-1", "done");
    expect(s.get("run-1")?.processEnd).toBe("done");
  });
});

describe("the note of an ended run on its task", () => {
  function fixture(): {
    readonly ledger: ReturnType<typeof createCodingRuntimeRunStore>;
    readonly history: NonNullable<ReturnType<typeof buildUiStoreOverDatabase>["codingHistory"]>;
    readonly db: DatabaseSync;
    readonly task: (title: string) => string;
    readonly run: (taskId: string, runId: string) => void;
  } {
    const root = mkdtempSync(join(tmpdir(), "coding-run-notes-"));
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ui = buildUiStoreOverDatabase(db);
    onTestFinished(() => {
      ui.close();
      rmSync(root, { recursive: true, force: true });
    });
    ui.createProject(root);
    const history = ui.codingHistory;
    if (history === undefined) throw new Error("Missing history store");
    const ledger = createCodingRuntimeRunStore(db);
    return {
      ledger,
      history,
      db,
      task: (title) =>
        history.create({
          projectPath: root,
          title,
          modelId: "coding",
          workspaceId: "ws-1",
          taskId: "task-1",
          branch: "feature/review",
          operatorDigest: digest,
        }).id,
      run: (taskId, runId): void => {
        history.bindRun(taskId, runId);
        ledger.create(snapshot(runId));
      },
    };
  }
  const end = (
    ledger: ReturnType<typeof createCodingRuntimeRunStore>,
    runId: string,
    outcome: Partial<CodingRuntimeSnapshot>,
  ): void => {
    ledger.transition(runId, {
      state: "succeeded",
      revision: 1,
      updatedAt: at,
      terminalAt: at,
      ...outcome,
    });
  };

  it("names an interrupted run with its cause and drops the plain recovery code", () => {
    const { ledger, history, task, run } = fixture();
    const id = task("Review");
    run(id, "run-1");
    end(ledger, "run-1", { state: "recovery-required", failureCode: "recovery-required" });
    run(id, "run-2");
    end(ledger, "run-2", { state: "recovery-required", failureCode: "runtime-failed" });
    expect(history.get(id)?.runNotes).toEqual([
      { runId: "run-2", interrupted: true, cause: "runtime-failed" },
      { runId: "run-1", interrupted: true },
    ]);
  });

  it("notes only the unproven end of a finished run, and the late proof removes the note", () => {
    const { ledger, history, task, run } = fixture();
    const id = task("Review");
    run(id, "run-1");
    expect(history.get(id)?.runNotes).toBeUndefined();
    end(ledger, "run-1", {});
    expect(history.get(id)?.runNotes).toBeUndefined();
    ledger.recordProcessEnd?.("run-1", "unconfirmed");
    expect(history.get(id)?.runNotes).toEqual([{ runId: "run-1", processEnd: "unconfirmed" }]);
    ledger.recordProcessEnd?.("run-1", "done");
    expect(history.get(id)?.runNotes).toBeUndefined();
  });

  it("keeps a note until a person closes it and leaves the task's place in the list", () => {
    const { ledger, history, db, task, run } = fixture();
    const id = task("Review");
    const other = task("Other");
    for (const [taskId, runId] of [
      [id, "run-1"],
      [other, "run-2"],
    ] as const) {
      run(taskId, runId);
      end(ledger, runId, { state: "recovery-required", failureCode: "recovery-required" });
    }
    const updated = (): unknown => db.prepare("SELECT id, updated_at FROM chats ORDER BY id").all();
    const before = updated();
    // Another task's run is not this task's to close.
    history.update(id, { closedRunNote: "run-2" });
    expect(history.get(id)?.runNotes).toHaveLength(1);
    expect(history.get(other)?.runNotes).toHaveLength(1);
    expect(history.update(id, { closedRunNote: "run-1" }).runNotes).toBeUndefined();
    expect(history.get(other)?.runNotes).toHaveLength(1);
    expect(updated()).toEqual(before);
    expect(ledger.get("run-1")).toMatchObject({ state: "recovery-required", noteClosed: true });
  });

  it("shows the newest five and never a run that still works", () => {
    const { ledger, history, task, run } = fixture();
    const id = task("Review");
    for (let index = 1; index <= 7; index += 1) {
      run(id, `run-${String(index)}`);
      end(ledger, `run-${String(index)}`, {
        state: "recovery-required",
        failureCode: "recovery-required",
      });
    }
    run(id, "run-8");
    history.update(id, { closedRunNote: "run-8" });
    expect(ledger.get("run-8")?.noteClosed).toBeUndefined();
    expect(history.get(id)?.runNotes?.map((note) => note.runId)).toEqual([
      "run-7",
      "run-6",
      "run-5",
      "run-4",
      "run-3",
    ]);
  });
});

it("keeps the macOS process guard notice on its own run across transitions and store reopen", () => {
  using db = new DatabaseSync(":memory:");
  runMigrations(db);
  const ledger = createCodingRuntimeRunStore(db);
  ledger.forWorkbench(1).create(snapshot());
  ledger.forWorkbench(2).create({ ...snapshot(), runId: "run-other" });
  expect(ledger.get("run-1")?.processGuardUnavailable).toBeUndefined();
  ledger.forWorkbench(1).recordProcessGuardUnavailable?.("run-1");
  ledger.transition("run-1", { state: "running", revision: 1, updatedAt: at });
  const reopened = createCodingRuntimeRunStore(db);
  expect(reopened.get("run-1")?.processGuardUnavailable).toBe(true);
  expect(reopened.get("run-other")?.processGuardUnavailable).toBeUndefined();
});

// #4698 review: a run's fresh-session notice rides on its own row, so it outlives the process.
describe("freshSessionReason persistence (schema v102)", () => {
  it("keeps the reason across transitions and a new ledger view, and removes it with the run", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    ledger.forWorkbench(1).create(snapshot());
    expect(ledger.freshSessionReason("run-1")).toBeUndefined();

    ledger.forWorkbench(1).recordFreshSessionReason?.("run-1", "memory-changed");
    ledger.transition("run-1", { state: "running", revision: 1, updatedAt: at });

    expect(createCodingRuntimeRunStore(db).freshSessionReason("run-1")).toBe("memory-changed");
    ledger.delete("run-1");
    expect(ledger.freshSessionReason("run-1")).toBeUndefined();
  });

  it("records the exact fresh-history delivery once and keeps it across ledger views", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    const workbench = ledger.forWorkbench(1);
    workbench.create(snapshot());
    expect(ledger.recordFreshSessionHistory("run-1")).toBe(false);
    expect(() =>
      db.prepare("UPDATE coding_runtime_snapshots SET fresh_history_dispatched = 1").run(),
    ).toThrow(/CHECK constraint/u);

    ledger.recordFreshSessionReason("run-1", "runtime-changed");
    expect(workbench.recordFreshSessionHistory?.("run-1")).toBe(true);
    expect(ledger.recordFreshSessionHistory("run-1")).toBe(false);
    expect(ledger.recordFreshSessionHistory("run-other")).toBe(false);
    ledger.transition("run-1", { state: "running", revision: 1, updatedAt: at });
    const restarted = createCodingRuntimeRunStore(db);
    expect(restarted.freshSessionHistoryDispatched("run-1")).toBe(true);
    expect(restarted.freshSessionHistoryDispatched("run-other")).toBe(false);
  });

  it("durably records the fenced predecessor through the Workbench snapshot store", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    const workbench = ledger.forWorkbench(1);
    workbench.create(snapshot());
    workbench.recordFreshSessionReason?.("run-1", "wake-predecessor-fenced");
    expect(createCodingRuntimeRunStore(db).freshSessionReason("run-1")).toBe(
      "wake-predecessor-fenced",
    );
  });

  it("refuses a reason outside the closed set and a run that does not exist", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    ledger.create(snapshot());
    expect(() => {
      ledger.recordFreshSessionReason("run-1", "disabled" as never);
    }).toThrow("invalid freshSessionReason");
    expect(() => {
      ledger.recordFreshSessionReason("run-missing", "runtime-changed");
    }).toThrow("runtime snapshot was not found");
    expect(() =>
      db
        .prepare("UPDATE coding_runtime_snapshots SET fresh_session_reason = ? WHERE run_id = ?")
        .run("unknown", "run-1"),
    ).toThrow(/CHECK constraint/u);
    expect(ledger.freshSessionReason("run-1")).toBeUndefined();
  });
});

// U-38: what the check-failed gap adds is durable, and only beside that gap.
describe("verificationGapDetail persistence (schema v86)", () => {
  function failedWith(
    gap: CodingRuntimeSnapshot["verificationGap"],
    detail: CodingRuntimeSnapshot["verificationGapDetail"],
  ): {
    readonly db: DatabaseSync;
    readonly store: ReturnType<typeof createCodingRuntimeSnapshotStore>;
  } {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const store = createCodingRuntimeSnapshotStore(db);
    store.create(snapshot());
    store.transition("run-1", {
      state: "failed",
      revision: 1,
      updatedAt: at,
      terminalAt: at,
      failureCode: "verification-not-evidenced",
      ...(gap === undefined ? {} : { verificationGap: gap }),
      ...(detail === undefined ? {} : { verificationGapDetail: detail }),
    });
    return { db, store };
  }

  it("round-trips the detail beside the check-failed gap", () => {
    const { db, store } = failedWith("check-failed", "unchanged-after-continuation");
    expect(store.get("run-1")).toMatchObject({
      verificationGap: "check-failed",
      verificationGapDetail: "unchanged-after-continuation",
    });
    db.close();
  });

  it("refuses the detail beside any other gap", () => {
    expect(() => failedWith("no-check-run", "unchanged-after-continuation")).toThrow(
      "verificationGapDetail is only valid with the check-failed gap",
    );
  });
});

// Owner decision 2026-12-12: parallel Coding Workbenches. Each Workbench slot holds one live run.
describe("workbench slots", () => {
  function slotStores(): {
    readonly first: ReturnType<typeof createCodingRuntimeSnapshotStore>;
    readonly second: ReturnType<typeof createCodingRuntimeSnapshotStore>;
  } {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    return {
      first: createCodingRuntimeSnapshotStore(db),
      second: createCodingRuntimeSnapshotStore(db, 1),
    };
  }

  it("admits one live run per slot, not one per process", () => {
    const { first, second } = slotStores();
    first.create(snapshot("run-a"));
    second.create(snapshot("run-b"));
    expect(() => second.create(snapshot("run-c"))).toThrow(/UNIQUE/u);
    expect(() => first.create(snapshot("run-d"))).toThrow(/UNIQUE/u);
  });

  it("lists only the slot's own runs but reads any run by id", () => {
    const { first, second } = slotStores();
    first.create(snapshot("run-a"));
    second.create(snapshot("run-b"));
    expect(first.listRecentActive().map(({ runId }) => runId)).toEqual(["run-a"]);
    expect(second.listRecentActive().map(({ runId }) => runId)).toEqual(["run-b"]);
    expect(second.listAll().map(({ runId }) => runId)).toEqual(["run-b"]);
    expect(first.get("run-b")?.runId).toBe("run-b");
  });

  it("contains only the slot's own live runs at startup", () => {
    const { first, second } = slotStores();
    first.create(snapshot("run-a"));
    second.create(snapshot("run-b"));
    expect(second.closeInterruptedRuns(at)).toMatchObject([{ runId: "run-b" }]);
    expect(first.get("run-a")?.state).toBe("starting");
    expect(first.closeInterruptedRuns(at)).toMatchObject([{ runId: "run-a" }]);
  });

  it("refuses a slot outside the schema's range", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    for (const slot of [-1, 16, 1.5, Number.NaN]) {
      expect(() => createCodingRuntimeSnapshotStore(db, slot)).toThrow(RangeError);
    }
  });

  it("keeps rows written before V95 in slot 0", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    createCodingRuntimeSnapshotStore(db).create(snapshot("run-a"));
    const row = db
      .prepare("SELECT workbench_slot FROM coding_runtime_snapshots WHERE run_id = 'run-a'")
      .get() as { workbench_slot: number };
    expect(row.workbench_slot).toBe(0);
  });
});

describe("run ledger", () => {
  it("closes the runs of every occupied Workbench, even when its slot is no longer offered", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    const slots = [0, 1, 2, 4, 15];
    for (const slot of slots) {
      ledger.create(
        {
          ...snapshot(`run-${String(slot)}`),
          workspaceId: privateWorkspaceId(`ws-${String(slot)}`),
        },
        slot,
      );
    }

    expect(ledger.listRecentActive()).toHaveLength(slots.length);
    const recovered = ledger.closeInterruptedRuns(at).map(({ runId }) => runId);
    expect(recovered).toHaveLength(slots.length);
    for (const slot of slots) {
      const runId = `run-${String(slot)}`;
      expect(recovered).toContain(runId);
      expect(ledger.get(runId)).toMatchObject({
        state: "recovery-required",
        failureCode: "recovery-required",
        workspaceId: `ws-${String(slot)}`,
        revision: 1,
      });
      expect(ledger.workbenchSlotOf(runId)).toBe(slot);
    }
    expect(ledger.closeInterruptedRuns(at)).toEqual([]);
    expect(ledger.listRecentActive()).toEqual([]);
  });

  it("keeps the accepted workspace and affiliation across transitions and a new ledger view", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);
    ledger
      .forWorkbench(2)
      .create({ ...snapshot(), workspaceId: privateWorkspaceId("workspace-accepted") });
    ledger.transition("run-1", { state: "running", revision: 1, updatedAt: at });

    const reopened = createCodingRuntimeRunStore(db);
    expect(reopened.get("run-1")).toMatchObject({
      workspaceId: "workspace-accepted",
      state: "running",
    });
    expect(reopened.workbenchSlotOf("run-1")).toBe(2);
    expect(reopened.forWorkbench(0).listAll()).toEqual([]);
  });

  it("only accepts an opaque workspace id in the binding field", () => {
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const ledger = createCodingRuntimeRunStore(db);

    for (const workspaceId of ["", "/fixture/workspace", "a".repeat(129)]) {
      expect(() =>
        ledger.create({ ...snapshot(), workspaceId: workspaceId as PrivateWorkspaceId }),
      ).toThrow(/workspaceId/u);
    }
    expect(ledger.listAll()).toEqual([]);
  });
});

describe("codingRunExecutes", () => {
  it("counts only an unsettled run that was not interrupted", () => {
    const running = { ...snapshot(), state: "running" as const };
    expect(codingRunExecutes(running)).toBe(true);
    expect(codingRunExecutes(snapshot())).toBe(true);
    expect(codingRunExecutes(undefined)).toBe(false);
    expect(codingRunExecutes({ ...running, terminalAt: at })).toBe(false);
    const recovery = { ...snapshot(), state: "recovery-required" as const };
    expect(codingRunExecutes(recovery)).toBe(false);
  });
});

describe("a run that went on without its guard because no start check answered", () => {
  it("is marked in its record", () => {
    const s = store();
    s.create(snapshot("run-unanswered"));
    s.recordProcessGuardUnavailable?.("run-unanswered", true);
    expect(s.get("run-unanswered")?.processGuardUnanswered).toBeUndefined();
    noteWindowsStartCheckUnanswered("run-unanswered");
    expect(s.get("run-unanswered")).toMatchObject({ processGuardUnanswered: true });
  });
});

describe("a run whose launch met the question about its sandbox", () => {
  const later = "2026-07-13T10:01:00.000Z";
  const ended = { state: "cancelled", revision: 1, updatedAt: later } as const;

  it("keeps in the cancellation itself that it never worked, and no failure", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const s = createCodingRuntimeSnapshotStore(db);
    s.create(snapshot("run-asked"));
    s.transition("run-asked", { ...ended, neverWorked: true });
    const reopened = createCodingRuntimeSnapshotStore(db).get("run-asked");
    expect(reopened).toMatchObject({ state: "cancelled", terminalAt: later, neverWorked: true });
    expect(reopened?.failureCode).toBeUndefined();

    s.create(snapshot("run-stopped"));
    s.transition("run-stopped", ended);
    expect(s.get("run-stopped")?.neverWorked).toBeUndefined();
  });

  it("is no mark on a run that failed for the same refusal", () => {
    const s = store();
    const failureCode = "runtime-supervisor-refused" as const;
    s.create(snapshot("run-failed"));
    s.transition("run-failed", { ...ended, state: "failed", failureCode });
    expect(s.get("run-failed")).toMatchObject({ failureCode });
    expect(s.get("run-failed")?.neverWorked).toBeUndefined();
    s.create(snapshot("run-other"));
    for (const invalid of [{ state: "failed" }, { failureCode }] as const)
      expect(() => s.transition("run-other", { ...ended, ...invalid, neverWorked: true })).toThrow(
        "neverWorked",
      );
  });

  it("leaves the note about a half restored folder in Coding History", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const history = buildUiStoreOverDatabase(db).codingHistory;
    if (history === undefined) throw new Error("Coding History store missing");
    const s = createCodingRuntimeSnapshotStore(db);
    const task = history.create({
      projectPath: process.cwd(),
      title: "Half restored",
      modelId: "coding",
      workspaceId: "ws_half",
      taskId: "task_half",
      branch: "",
      operatorDigest: "a".repeat(64),
    });
    const note = (): unknown => {
      const { latestRunId, rollbackIncomplete } = history.get(task.id) ?? {};
      return [latestRunId, rollbackIncomplete];
    };
    s.create(snapshot("run-worked"));
    history.bindRun(task.id, "run-worked");
    s.transition("run-worked", { ...ended, state: "succeeded" });
    s.recordRollbackIncomplete?.("run-worked");
    expect(note()).toEqual(["run-worked", true]);
    s.create(snapshot("run-asked"));
    history.bindRun(task.id, "run-asked");
    s.transition("run-asked", { ...ended, neverWorked: true });
    expect(note()).toEqual(["run-asked", true]);

    // A run that was stopped after its start worked in the folder and settles the note.
    s.create(snapshot("run-stopped"));
    history.bindRun(task.id, "run-stopped");
    s.transition("run-stopped", ended);
    expect(note()).toEqual(["run-stopped", undefined]);
  });

  it("gives its window back to the interrupted run it followed, and to no other run", () => {
    const s = store();
    s.create(snapshot("run-before"));
    s.closeInterruptedRuns(at);
    s.create({ ...snapshot("run-asked"), predecessorRunId: "run-before" });
    s.transition("run-asked", { ...ended, neverWorked: true });
    expect(latestSettledRun(s)?.runId).toBe("run-before");

    s.create(snapshot("run-alone"));
    s.transition("run-alone", {
      ...ended,
      updatedAt: "2026-07-13T10:02:00.000Z",
      neverWorked: true,
    });
    expect(latestSettledRun(s)?.runId).toBe("run-alone");

    // The run it followed ended by itself: there is no interrupted run to give the window back to.
    s.create(snapshot("run-done"));
    const done = { ...ended, state: "succeeded", updatedAt: "2026-07-13T10:03:00.000Z" } as const;
    s.transition("run-done", done);
    s.create({ ...snapshot("run-after"), predecessorRunId: "run-done" });
    s.transition("run-after", {
      ...ended,
      updatedAt: "2026-07-13T10:04:00.000Z",
      neverWorked: true,
    });
    expect(latestSettledRun(s)?.runId).toBe("run-after");
  });
});
