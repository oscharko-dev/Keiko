import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { CapsuleLifecycleState, DocumentStatus } from "@oscharko-dev/keiko-contracts";

import { DEFAULT_EMBEDDING, freshStore } from "../_support.js";
import { deleteDocumentRow, updateDocumentStatusRow } from "../discovery/persist.js";
import type { KnowledgeStore } from "../store.js";
import {
  happyAdapter,
  seedCapsuleSourceAndDocument,
  seedDocumentWithChunks,
  type SeededFixture,
} from "./_support.js";
import { embedChunkBatch } from "./embedding-batcher.js";
import { settledPodState, type SettledPodState } from "./settled-pod-state.js";

let store: KnowledgeStore;
let cleanup: () => void;
let seeded: SeededFixture;

beforeEach(() => {
  ({ store, cleanup } = freshStore());
  seeded = seedCapsuleSourceAndDocument(store);
});

afterEach(() => {
  cleanup();
});

function settled(before: CapsuleLifecycleState, readNothing: boolean): SettledPodState {
  return settledPodState(store._internal.db, seeded.capsuleId, { before, readNothing });
}

function markDocument(status: DocumentStatus): void {
  updateDocumentStatusRow(store._internal.db, seeded.capsuleId, seeded.documentId, status);
}

describe("settledPodState", () => {
  it.each<{
    readonly status: DocumentStatus;
    readonly before: CapsuleLifecycleState;
    readonly readNothing: boolean;
    readonly expected: SettledPodState;
  }>([
    // A document waits to be read: whatever the run did, and whatever the pod was called before.
    { status: "pending", before: "ready", readNothing: true, expected: "stale" },
    { status: "pending", before: "ready", readNothing: false, expected: "stale" },
    { status: "pending", before: "error", readNothing: true, expected: "stale" },
    // A document that could not be indexed is as unread as a waiting one, whatever the run read
    // besides it: the other documents of a pod without vectors hold no text.
    { status: "failed", before: "ready", readNothing: true, expected: "stale" },
    { status: "failed", before: "stale", readNothing: true, expected: "stale" },
    { status: "failed", before: "error", readNothing: true, expected: "error" },
    { status: "failed", before: "indexing", readNothing: false, expected: "stale" },
    { status: "failed", before: "ready", readNothing: false, expected: "stale" },
    { status: "failed", before: "error", readNothing: false, expected: "error" },
    // A run that read nothing repaired nothing.
    { status: "extracted", before: "error", readNothing: true, expected: "error" },
    { status: "extracted", before: "stale", readNothing: true, expected: "stale" },
    { status: "extracted", before: "indexing", readNothing: true, expected: "stale" },
    // The documents were read and hold no text: processing them again would change nothing.
    { status: "extracted", before: "ready", readNothing: true, expected: "ready" },
    { status: "extracted", before: "error", readNothing: false, expected: "ready" },
    { status: "extracted", before: "indexing", readNothing: false, expected: "ready" },
  ])(
    "names a pod without vectors $expected ($status document, $before before, read nothing: $readNothing)",
    ({ status, before, readNothing, expected }) => {
      markDocument(status);
      expect(settled(before, readNothing)).toBe(expected);
    },
  );

  it("names a pod without documents ready", () => {
    deleteDocumentRow(store._internal.db, seeded.capsuleId, seeded.documentId);
    expect(settled("error", true)).toBe("ready");
  });

  it("names a pod ready that still answers although a document waits", async () => {
    const [id] = seedDocumentWithChunks(store, seeded, "One passage that has its vector.");
    if (id === undefined) throw new Error("the document has no passage");
    const { errors } = await embedChunkBatch([{ ...seeded, id, text: "One passage." }], {
      adapter: happyAdapter(),
      store,
      pinnedIdentity: DEFAULT_EMBEDDING,
      concurrency: 1,
      now: () => 1,
      idSource: () => "vector-1",
    });
    expect(errors).toEqual([]);
    markDocument("pending");
    expect(settled("error", true)).toBe("ready");
  });
});
