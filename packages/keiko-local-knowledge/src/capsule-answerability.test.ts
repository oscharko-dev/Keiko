import { afterEach, describe, expect, it } from "vitest";

import type { CapsuleSetId, KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";

import { freshStore } from "./_support.js";
import { capsuleAnswersWhileIndexing, capsuleCanAnswer } from "./capsule-answerability.js";
import { getCapsule, updateCapsuleState } from "./capsule-lifecycle.js";
import { createCapsuleSet } from "./capsule-set-lifecycle.js";
import { writeMeta } from "./embedding-migration-record.js";
import { holdPodForIndexing } from "./indexing/active-runs.js";
import { writeRunningIndexRecord } from "./indexing/running-index-record.js";
import { deleteVectorsForCapsule } from "./indexing/vector-persist.js";
import { buildKnowledgePodSetSummary, buildKnowledgePodSummary } from "./knowledge-pods.js";
import { seedCapsuleWithVectors } from "./retrieval/_support.js";
import { validateSourceRoutingForCapsule } from "./source-routing-validation.js";
import { listCapsuleSources } from "./source-lifecycle.js";
import type { KnowledgeStore } from "./store.js";

const cleanups: (() => void)[] = [];

function openStore(): KnowledgeStore {
  const { store, cleanup } = freshStore();
  cleanups.push(cleanup);
  return store;
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function runWrites(...hold: Parameters<typeof holdPodForIndexing>): void {
  cleanups.unshift(holdPodForIndexing(...hold));
}

function capsuleOf(
  store: KnowledgeStore,
  id: KnowledgeCapsuleId,
): NonNullable<ReturnType<typeof getCapsule>> {
  const capsule = getCapsule(store, id);
  if (capsule === undefined) throw new Error("Expected the seeded pod.");
  return capsule;
}

async function processingPod(store: KnowledgeStore, name: string): Promise<KnowledgeCapsuleId> {
  const { capsuleId } = await seedCapsuleWithVectors(store, {
    capsuleId: `cap-${name}`,
    sourceId: `src-${name}`,
    documentId: `doc-${name}`,
  });
  updateCapsuleState(store, capsuleId, "indexing");
  return capsuleId;
}

describe("capsuleCanAnswer", () => {
  it("allows automatic routing during processing only with an answering index", async () => {
    const store = openStore();
    const id = await processingPod(store, "routing");
    const capsule = { ...capsuleOf(store, id), alwaysQuery: true };
    const sources = listCapsuleSources(store, id);
    runWrites(id, () => true);
    expect(() => {
      validateSourceRoutingForCapsule(capsule, sources, store);
    }).not.toThrow();
    expect(() => {
      validateSourceRoutingForCapsule(capsule, sources);
    }).toThrow();
    expect(() => {
      validateSourceRoutingForCapsule(capsule, [], store);
    }).toThrow();
    deleteVectorsForCapsule(store._internal.db, id);
    expect(() => {
      validateSourceRoutingForCapsule(capsule, sources, store);
    }).toThrow();
  });

  it("lets a pod that is processed again answer from its last index", async () => {
    const store = openStore();
    const id = await processingPod(store, "again");
    runWrites(id, () => true);

    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(true);
    expect(capsuleAnswersWhileIndexing(store, capsuleOf(store, id))).toBe(true);
    expect(buildKnowledgePodSummary(store, capsuleOf(store, id))).toMatchObject({
      readiness: "indexing",
      answersWhileIndexing: true,
    });
  });

  it("refuses while the run says that the index in place is not complete", async () => {
    const store = openStore();
    const id = await processingPod(store, "first");
    let complete = false;
    runWrites(id, () => complete);
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
    expect(buildKnowledgePodSummary(store, capsuleOf(store, id))).not.toHaveProperty(
      "answersWhileIndexing",
    );

    complete = true;
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(true);
    runWrites(id);
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
  });

  // Every question is asked with the active model, so the search refuses this pod until its
  // replacement is in service. Calling it answering sent people to a chat that refused them.
  it("refuses a pod that another search model indexed", async () => {
    const store = openStore();
    const id = await processingPod(store, "left-behind");
    runWrites(id, () => true);
    writeMeta(store._internal.db, "central_embedding:active", {
      modelId: "another-search-model",
      provider: "openai-compatible:elsewhere",
      epoch: 1,
    });

    expect(capsuleAnswersWhileIndexing(store, capsuleOf(store, id))).toBe(false);
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
  });

  // A store from before the endpoint fingerprint records its model without one. The search takes the
  // two for the same model, and so must this.
  it("lets a pod answer whose store recorded the same model without its endpoint", async () => {
    const store = openStore();
    const id = await processingPod(store, "upgraded");
    const { modelId } = capsuleOf(store, id).embeddingModelIdentity;
    store._internal.db
      .prepare("UPDATE capsules SET embedding_model_provider = 'openai-compatible:here'")
      .run();
    writeMeta(store._internal.db, "central_embedding:active", {
      modelId,
      provider: "openai",
      epoch: 0,
    });
    runWrites(id, () => true);

    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(true);
  });

  // The recorded model has left the configuration, so questions are asked with another one, and a pod
  // that was moved onto it answers them.
  it("judges a pod by the model questions are asked with when the run names it", async () => {
    const store = openStore();
    const id = await processingPod(store, "moved");
    const { modelId, provider } = capsuleOf(store, id).embeddingModelIdentity;
    writeMeta(store._internal.db, "central_embedding:active", {
      modelId: "no-longer-configured",
      provider: "openai-compatible:elsewhere",
      epoch: 1,
    });
    runWrites(
      id,
      () => true,
      () => ({ modelId, provider }),
    );
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(true);

    // The model is read when the question comes: a change that completes during the run counts.
    const during = await processingPod(store, "during");
    let askedWith = modelId;
    runWrites(
      during,
      () => true,
      () => ({ modelId: askedWith, provider }),
    );
    expect(capsuleCanAnswer(store, capsuleOf(store, during))).toBe(true);
    askedWith = "asked-with";
    expect(capsuleCanAnswer(store, capsuleOf(store, during))).toBe(false);
  });

  it("asks the store about a pod an interrupted run left behind", async () => {
    const store = openStore();
    const id = await processingPod(store, "interrupted");
    const { db } = store._internal;

    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
    writeRunningIndexRecord(db, id, { complete: false });
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
    writeRunningIndexRecord(db, id, { complete: true });
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(true);
    // A run in this process knows better.
    runWrites(id, () => false);
    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
  });

  it("uses the live hold when validating results against an already-ready projection", async () => {
    const store = openStore();
    const id = await processingPod(store, "observation");
    const ready = { ...capsuleOf(store, id), lifecycleState: "ready" as const };
    const record = {
      complete: true,
      inspections: [{ sourceId: "src-observation", jobId: "job-active" }],
    };
    writeRunningIndexRecord(store._internal.db, id, record);
    expect(capsuleCanAnswer(store, ready)).toBe(false);
    runWrites(id, () => true);
    expect(capsuleCanAnswer(store, ready)).toBe(true);

    writeRunningIndexRecord(store._internal.db, id, {
      ...record,
      withdrawal: { documentId: "doc-observation", contentHash: "fixture", reason: "PATH_ESCAPE" },
    });
    expect(capsuleCanAnswer(store, ready)).toBe(false);
  });

  it("refuses once the last index is gone", async () => {
    const store = openStore();
    const id = await processingPod(store, "emptied");
    runWrites(id, () => true);
    deleteVectorsForCapsule(store._internal.db, id);

    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
  });

  it.each(["draft", "stale", "error", "deleting"] as const)("refuses a %s pod", async (state) => {
    const store = openStore();
    const id = await processingPod(store, state);
    runWrites(id, () => true);
    updateCapsuleState(store, id, state);

    expect(capsuleCanAnswer(store, capsuleOf(store, id))).toBe(false);
  });

  it("projects a set as answering only when every member can answer", async () => {
    const store = openStore();
    const again = await processingPod(store, "again");
    const first = await processingPod(store, "first");
    runWrites(again, () => true);
    const set = createCapsuleSet(store, {
      id: "set-1" as CapsuleSetId,
      displayName: "Set",
      tags: [],
      capsuleIds: [again, first],
    });

    expect(buildKnowledgePodSetSummary(store, set)).not.toHaveProperty("answersWhileIndexing");
    runWrites(first, () => true);
    expect(buildKnowledgePodSetSummary(store, set)).toMatchObject({ answersWhileIndexing: true });
  });
});
