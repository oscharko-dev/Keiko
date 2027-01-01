// FU-1218-35.4: an unreadable record of the active or the target search model is repaired when the
// store is opened when there is enough activation evidence to preserve the model choice.

import { afterEach, describe, expect, it } from "vitest";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";

import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "./_support.js";
import { createCapsule } from "./capsule-lifecycle.js";
import {
  adoptActiveCentralEmbedding,
  cutOverEmbeddingMigration,
  listEmbeddingMigrationPods,
  readActiveCentralEmbedding,
  readActiveCentralEmbeddingEpoch,
  readEmbeddingMigrationTarget,
  startEmbeddingMigration,
} from "./embedding-migration.js";
import { ACTIVE_KEY, TARGET_KEY } from "./embedding-migration-record.js";
import type { KnowledgeLogEvent } from "./knowledge-log.js";
import { openKnowledgeStore, type KnowledgeStore } from "./store.js";

const POD = "cap-a" as KnowledgeCapsuleId;
const POD_MODEL = { modelId: DEFAULT_EMBEDDING.modelId, provider: DEFAULT_EMBEDDING.provider };
const OTHER_MODEL = { modelId: "qwen3-embedding-8b", provider: "openai-compatible:litellm.local" };
const TARGET = { ...DEFAULT_EMBEDDING, ...OTHER_MODEL };
const NOW = 1_800_000_000_000;
const REPAIR_OP = "knowledge.store.search-model-record-repair";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function storeWithPod(): KnowledgeStore {
  const { store, cleanup } = freshStore();
  cleanups.push(cleanup);
  createCapsule(store, {
    ...sampleCapsuleInput({ id: POD }),
    embeddingModelIdentity: DEFAULT_EMBEDDING,
  });
  return store;
}

function setRecord(store: KnowledgeStore, key: string, value: string): void {
  store._internal.db
    .prepare("INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)")
    .run(key, value);
}

function reopen(store: KnowledgeStore): {
  readonly store: KnowledgeStore;
  readonly repairs: readonly KnowledgeLogEvent[];
} {
  const row = store._internal.db.prepare("PRAGMA database_list").get() as { readonly file: string };
  const events: KnowledgeLogEvent[] = [];
  const opened = openKnowledgeStore({
    dbPath: row.file,
    clock: () => NOW,
    logSink: {
      write: (event) => void events.push(event),
      errorEvidence: (error) => ({
        frames: keikoStackFrames(error),
        causeChain: causeChain(error),
      }),
    },
  });
  cleanups.push(opened.close);
  return { store: opened, repairs: events.filter((event) => event.op === REPAIR_OP) };
}

describe("repair of the search-model records at store open", () => {
  it("recovers the last activated model when every stored pod kept its earlier model", () => {
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    startEmbeddingMigration(damaged, TARGET, [{ capsuleId: POD, choice: "leave" }]);
    expect(cutOverEmbeddingMigration(damaged)).toMatchObject({
      ok: true,
      active: OTHER_MODEL,
      movedPodCount: 0,
      leftPodCount: 1,
    });
    const previousEpoch = readActiveCentralEmbeddingEpoch(damaged);
    setRecord(damaged, ACTIVE_KEY, "{not json");

    const { store, repairs } = reopen(damaged);

    expect(readActiveCentralEmbedding(store)).toEqual({
      ...OTHER_MODEL,
      vectorDimensions: TARGET.vectorDimensions,
      vectorMetric: TARGET.vectorMetric,
    });
    expect(readActiveCentralEmbeddingEpoch(store)).toBeGreaterThan(previousEpoch);
    expect(repairs[0]?.extra).toMatchObject({ outcome: "model-kept" });
  });

  it.each([
    "{not json",
    "null",
    "7",
    "[]",
    "{}",
    JSON.stringify({ modelId: OTHER_MODEL.modelId }),
    JSON.stringify({ modelId: " ", provider: OTHER_MODEL.provider }),
  ])("restores the saved model when the active record is %s", (value) => {
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    setRecord(damaged, ACTIVE_KEY, value);
    // The fault itself: every reader refuses the record while nothing has repaired it.
    expect(() => readActiveCentralEmbedding(damaged)).toThrow("Corrupt schema_meta");

    const { store, repairs } = reopen(damaged);

    expect(readActiveCentralEmbedding(store)).toEqual(POD_MODEL);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(1);
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toMatchObject({
      level: "warn",
      errorKind: "read-failed",
      extra: { record: "active", outcome: "model-kept", droppedShadowRowCount: 0 },
    });
    expect(reopen(store).repairs).toEqual([]);
  });

  it.each([-1, 1.5, "3", null])("keeps the model when only its epoch is %s", (epoch) => {
    const damaged = storeWithPod();
    setRecord(damaged, ACTIVE_KEY, JSON.stringify({ ...OTHER_MODEL, epoch }));

    const { store, repairs } = reopen(damaged);

    expect(readActiveCentralEmbedding(store)).toEqual(OTHER_MODEL);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(NOW);
    expect(repairs[0]?.extra).toMatchObject({ outcome: "model-kept" });
  });

  it("moves a readable epoch on, so work bound to the lost record is not taken for current", () => {
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    setRecord(damaged, ACTIVE_KEY, JSON.stringify({ provider: "openai", epoch: 4 }));

    expect(readActiveCentralEmbeddingEpoch(reopen(damaged).store)).toBe(5);
  });

  it("uses a readable new epoch when the damaged count has no safe successor", () => {
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    setRecord(damaged, ACTIVE_KEY, JSON.stringify({ epoch: Number.MAX_SAFE_INTEGER }));

    const { store, repairs } = reopen(damaged);

    expect(readActiveCentralEmbedding(store)).toEqual(POD_MODEL);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(NOW);
    expect(repairs[0]?.extra).toMatchObject({ outcome: "model-kept" });
  });

  it("repairs a record cut off at any point, and one with stray control characters", () => {
    const whole = JSON.stringify({ ...OTHER_MODEL, epoch: 12 });
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    const values = Array.from(whole, (_, length) => whole.slice(0, length));
    for (const value of [...values, `${whole}\u0000`, `${whole}}`, whole.replace("q", "\u0001")]) {
      setRecord(damaged, ACTIVE_KEY, value);
      const { store } = reopen(damaged);
      expect(typeof readActiveCentralEmbedding(store)?.modelId, value).toBe("string");
      store.close();
      cleanups.pop();
    }
  });

  it("restores a missing active record from the saved activation", () => {
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    damaged._internal.db.prepare("DELETE FROM schema_meta WHERE key = ?").run(ACTIVE_KEY);

    expect(readActiveCentralEmbedding(reopen(damaged).store)).toEqual(POD_MODEL);
  });

  it("saves the existing activation when a healthy older store is first opened", () => {
    const legacy = storeWithPod();
    setRecord(legacy, ACTIVE_KEY, JSON.stringify({ ...OTHER_MODEL, epoch: 12 }));
    const first = reopen(legacy);
    expect(first.repairs).toEqual([]);
    expect(readActiveCentralEmbeddingEpoch(first.store)).toBe(12);
    setRecord(first.store, ACTIVE_KEY, "{not json");

    const recovered = reopen(first.store).store;

    expect(readActiveCentralEmbedding(recovered)).toEqual(OTHER_MODEL);
    expect(readActiveCentralEmbeddingEpoch(recovered)).toBe(13);
  });

  it("refuses a legacy record with no verified active model", () => {
    const damaged = storeWithPod();
    setRecord(damaged, ACTIVE_KEY, "{not json");

    const { store, repairs } = reopen(damaged);

    expect(() => adoptActiveCentralEmbedding(store, OTHER_MODEL)).toThrow("Corrupt schema_meta");
    expect(repairs[0]?.extra).toMatchObject({ outcome: "failed" });
  });

  it("lets a store without pods follow the configured model again", () => {
    const { store: damaged, cleanup } = freshStore();
    cleanups.push(cleanup);
    setRecord(damaged, ACTIVE_KEY, "{not json");

    const { store, repairs } = reopen(damaged);

    expect(repairs[0]?.extra).toMatchObject({ outcome: "record-removed" });
    expect(adoptActiveCentralEmbedding(store, OTHER_MODEL)).toEqual(OTHER_MODEL);
  });

  it.each([
    "{not json",
    "null",
    "[]",
    JSON.stringify({ identity: TARGET }),
    JSON.stringify({ identity: OTHER_MODEL, startedAt: 1 }),
  ])("ends the open change and keeps the active model when the target record is %s", (value) => {
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    startEmbeddingMigration(damaged, TARGET, [{ capsuleId: POD, choice: "reindex" }]);
    setRecord(damaged, TARGET_KEY, value);
    expect(() => readEmbeddingMigrationTarget(damaged)).toThrow("Corrupt schema_meta");

    const { store, repairs } = reopen(damaged);

    expect(readEmbeddingMigrationTarget(store)).toBeUndefined();
    expect(listEmbeddingMigrationPods(store)).toEqual([]);
    expect(readActiveCentralEmbedding(store)).toEqual(POD_MODEL);
    expect(readActiveCentralEmbeddingEpoch(store)).toBe(0);
    expect(repairs.map((event) => event.extra)).toMatchObject([
      { record: "target", outcome: "change-discarded" },
    ]);
  });

  it("leaves readable records alone, one without an epoch or a run id included", () => {
    const old = storeWithPod();
    setRecord(old, ACTIVE_KEY, JSON.stringify(OTHER_MODEL));
    setRecord(old, TARGET_KEY, JSON.stringify({ identity: TARGET, startedAt: 7 }));

    const { store, repairs } = reopen(old);

    expect(repairs).toEqual([]);
    expect(readActiveCentralEmbedding(store)).toEqual(OTHER_MODEL);
    expect(readEmbeddingMigrationTarget(store)).toEqual({
      identity: TARGET,
      startedAt: 7,
      runId: "started-7",
    });
  });

  it("records a repair that fails, still opens the store, and repairs at a later open", () => {
    const damaged = storeWithPod();
    adoptActiveCentralEmbedding(damaged, POD_MODEL);
    setRecord(damaged, ACTIVE_KEY, "{not json: secret-model}");
    damaged._internal.db.exec(
      "CREATE TRIGGER refuse_write BEFORE INSERT ON schema_meta BEGIN SELECT RAISE(ABORT, 'secret-path'); END",
    );

    const failed = reopen(damaged);

    expect(() => readActiveCentralEmbedding(failed.store)).toThrow("Corrupt schema_meta");
    expect(failed.repairs[0]).toMatchObject({ level: "error", errorKind: "write-failed" });
    const line = expectActivityLogProof(
      "knowledge.store.search-model-record-repair.outcome",
      formatActivityLogProofLine(failed.repairs[0] ?? {}),
    );
    expect(line).toMatchObject({ record: "active", outcome: "failed" });
    expect(line.correlationId).toBeTruthy();
    expect(line.frames).toEqual(
      expect.arrayContaining([expect.stringContaining("/embedding-migration-repair.ts:")]),
    );
    expect(line.causeChain).toEqual(["Error"]);
    expect(line.failureKind).toMatch(/SQLITE/u);
    expect(JSON.stringify(line)).not.toContain("secret");

    damaged._internal.db.exec("DROP TRIGGER refuse_write");
    expect(readActiveCentralEmbedding(reopen(damaged).store)).toEqual(POD_MODEL);
  });
});
