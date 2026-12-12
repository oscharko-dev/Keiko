import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { buildUiHandlerDeps, type BuildHandlerDepsOptions } from "../deps.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { createInMemoryUiStore, openNodeUiDatabase } from "../store/db.js";
import { runMigrations } from "../store/schema.js";
import { withImmediateTransaction } from "../store/transaction.js";
import {
  createCodingRuntimeDescriptionJobStore,
  type WorkbenchDescriptionScope,
} from "./codingRuntimeDescriptionJobStore.js";
import {
  createCodingRuntimeRunStore,
  type CodingRuntimeSnapshot,
} from "./codingRuntimeSnapshotStore.js";

const EARLIER = "2026-09-04T00:00:00.000Z";
const LATER = "2026-09-05T00:00:00.000Z";
const DIGEST = "a".repeat(64);
const PRUNED = "description-bootstrap-pruned-run";
const ABSENT = "description-previously-retired-run";
const ACTIVE = "description-retired-window-active-run";
const RETAINED = "description-retained-settled-run";
const DISPATCHED = "description-retained-succeeded-with-open-job";

function snapshot(runId: string, createdAt = LATER): CodingRuntimeSnapshot {
  return {
    schemaVersion: "1",
    runId,
    revision: 0,
    state: "succeeded",
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    taskDigest: DIGEST,
    workspaceDigest: DIGEST,
    operatorDigest: DIGEST,
    authorityDigest: DIGEST,
    bindingDigest: DIGEST,
    provenanceDigest: DIGEST,
    patchByteCount: 0,
    modelRequestCount: 0,
    createdAt,
    updatedAt: createdAt,
    terminalAt: createdAt,
  };
}

function description(runId: string): WorkbenchDescriptionScope {
  return { runId, remoteDigest: DIGEST, baseSha: "1".repeat(40), headSha: "2".repeat(40) };
}

function fixtureOptions(directory: string): BuildHandlerDepsOptions {
  return {
    configPath: undefined,
    evidenceDir: join(directory, "evidence"),
    uiDbPath: join(directory, "ui.db"),
    env: { PATH: process.env.PATH ?? "", KEIKO_PARALLEL_SESSION_LIMIT: "1" },
  };
}

function seedOwnedLedger(path: string): void {
  using db = openNodeUiDatabase(path);
  const runs = createCodingRuntimeRunStore(db);
  const jobs = createCodingRuntimeDescriptionJobStore(db);
  const { terminalAt: _terminalAt, ...active } = snapshot(ACTIVE);
  runs.create({ ...active, state: "starting" }, undefined, 4);
  runs.create(snapshot(RETAINED), undefined, 4);
  runs.create(snapshot(DISPATCHED), undefined, 4);
  runs.create(snapshot(PRUNED, EARLIER));
  runs.create(snapshot(ABSENT, EARLIER));
  for (const runId of [ACTIVE, PRUNED, ABSENT, DISPATCHED]) {
    expect(jobs.beginDispatch(description(runId), LATER)).toMatchObject({ kind: "dispatch" });
  }
  jobs.recordBudgetExhausted(description(RETAINED), LATER);
  runs.deletePruned([ABSENT]);
  withImmediateTransaction(db, () => {
    for (let index = 0; index < 9_997; index += 1) {
      runs.create(snapshot(`description-retention-filler-${String(index)}`));
    }
  });
}

function assertOwnedStartup(databasePath: string): void {
  using db = new DatabaseSync(databasePath, { readOnly: true });
  const snapshots = createCodingRuntimeRunStore(db);
  const jobs = createCodingRuntimeDescriptionJobStore(db);
  expect(snapshots.get(PRUNED)).toBeUndefined();
  expect(snapshots.get(ACTIVE)).toMatchObject({ state: "recovery-required" });
  expect(snapshots.get(RETAINED)).toMatchObject({ state: "succeeded" });
  expect(snapshots.get(DISPATCHED)).toMatchObject({ state: "succeeded" });
  expect(jobs.current(ACTIVE)).toMatchObject({ reason: "interrupted" });
  expect(jobs.current(RETAINED)).toMatchObject({ reason: "budget-exhausted" });
  expect(jobs.current(DISPATCHED)).toMatchObject({ reason: "interrupted" });
  const hasJob = db.prepare("SELECT 1 FROM coding_runtime_description_jobs WHERE run_id = ?");
  expect([hasJob.get(PRUNED), hasJob.get(ABSENT)]).toEqual([undefined, undefined]);
}

it("prunes description jobs for bootstrap and earlier snapshot deletions in the owned ledger", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-description-retention-")));
  const options = fixtureOptions(directory);
  const database = join(directory, "ui.db");
  const capture = createBufferedServerLogSink();
  try {
    seedOwnedLedger(database);
    setServerLogger(createServerLogger({ sink: capture, level: "debug" }));
    const deps = buildUiHandlerDeps(options);
    try {
      assertOwnedStartup(database);
      expect(
        capture.events.filter(
          (entry) =>
            entry.op === "coding-runtime.description" && entry.extra?.event === "orphan-pruned",
        ),
      ).toEqual(
        expect.arrayContaining(
          [ABSENT, PRUNED].map((runId) =>
            expect.objectContaining({
              correlationId: runId,
              extra: {
                runId,
                event: "orphan-pruned",
                generationVersion: 1,
                completeness: "complete",
                loss: "none",
              },
            }),
          ),
        ),
      );
    } finally {
      await deps.dispose?.();
    }
  } finally {
    resetServerLogger();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("reconciles an independently injected description store without pruning its jobs", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-description-external-")));
  using snapshotDb = new DatabaseSync(":memory:");
  using descriptionDb = new DatabaseSync(":memory:");
  runMigrations(snapshotDb);
  runMigrations(descriptionDb);
  const jobs = createCodingRuntimeDescriptionJobStore(descriptionDb);
  const own = buildUiHandlerDeps(fixtureOptions(directory));
  const store = createInMemoryUiStore();
  const snapshots = createCodingRuntimeRunStore(snapshotDb);
  expect(jobs.beginDispatch(description(ABSENT), LATER)).toMatchObject({ kind: "dispatch" });
  try {
    const deps = buildUiHandlerDeps({
      ...fixtureOptions(directory),
      store,
      codingRuntimeSnapshotStore: snapshots,
      codingRuntimeDescriptionJobStore: jobs,
      workspaceLifecycle: own.workspaceLifecycle,
    });
    try {
      expect(snapshots.get(ABSENT)).toBeUndefined();
      expect(jobs.current(ABSENT)).toMatchObject({ reason: "interrupted" });
    } finally {
      await deps.dispose?.();
    }
  } finally {
    store.close();
    await own.dispose?.();
    rmSync(directory, { recursive: true, force: true });
  }
});
