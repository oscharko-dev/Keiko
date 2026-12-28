import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_EMBEDDING, freshStore } from "../_support.js";
import { deleteDocumentRow } from "../discovery/persist.js";
import type { KnowledgeStore } from "../store.js";
import { seedCapsuleSourceAndDocument, type SeededFixture } from "./_support.js";
import { selectExtractionCheckpoint, upsertExtractionCheckpoint } from "./checkpoint-persist.js";
import {
  holdCheckpoint,
  putBackCheckpoint,
  readRunningIndexRecord,
} from "./running-index-record.js";

let opened: ReturnType<typeof freshStore>;
let db: KnowledgeStore["_internal"]["db"];
let seeded: SeededFixture;

beforeEach(() => {
  opened = freshStore();
  db = opened.store._internal.db;
  seeded = seedCapsuleSourceAndDocument(opened.store);
  upsertExtractionCheckpoint(db, {
    capsuleId: seeded.capsuleId,
    documentId: seeded.documentId,
    jobId: "job-1",
    phase: "complete",
    strategy: "progressive-pdf",
    pageCursor: 25,
    sectionCursor: 0,
    objectCursor: 0,
    extractedTextBytes: 120,
    chunkCursor: 4,
    embeddedChunkCursor: 4,
    retryCount: 2,
    coverage: "complete",
    fingerprint: {
      sourceContentHash: "test-hash",
      parserVersion: "1",
      policyFingerprint: "test-policy",
      chunkingStrategyVersion: "1",
      embeddingIdentity: DEFAULT_EMBEDDING,
    },
    terminalDiagnostics: [],
    learnedFurniture: [],
    createdAt: 1,
    updatedAt: 2,
  });
});

afterEach(() => {
  opened.cleanup();
});

function checkpoint(): ReturnType<typeof selectExtractionCheckpoint> {
  return selectExtractionCheckpoint(db, seeded.capsuleId, seeded.documentId);
}

describe("a checkpoint held beside a new version", () => {
  it.each([
    { inspections: null },
    { inspections: {} },
    { inspections: ["unreadable"] },
    { inspections: [{ sourceId: "src-unknown" }] },
  ])("keeps unreadable source observations closed: %j", ({ inspections }) => {
    db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").run(
      `interrupted_index:${seeded.capsuleId}`,
      JSON.stringify({ complete: true, inspections }),
    );
    expect(readRunningIndexRecord(db, seeded.capsuleId)).toMatchObject({
      complete: true,
      inspections: null,
    });
  });

  it("retires a source observation when the store no longer has its documents", () => {
    const inspections = [{ sourceId: seeded.sourceId, jobId: null }];
    db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").run(
      `interrupted_index:${seeded.capsuleId}`,
      JSON.stringify({ complete: true, inspections }),
    );
    expect(readRunningIndexRecord(db, seeded.capsuleId)?.inspections).toEqual(inspections);
    deleteDocumentRow(db, seeded.capsuleId, seeded.documentId);
    expect(readRunningIndexRecord(db, seeded.capsuleId)?.inspections).toBeUndefined();
  });

  it("refuses an interrupted progress record whose checkpoint is incomplete", () => {
    db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").run(
      `interrupted_index:${seeded.capsuleId}`,
      JSON.stringify({
        complete: true,
        held: { documentId: seeded.documentId, row: { phase: "embedding" } },
      }),
    );
    expect(readRunningIndexRecord(db, seeded.capsuleId)).toEqual({ complete: false });
  });

  it.each([
    ["embedding_identity_json", "unreadable"],
    ["phase", "unknown-phase"],
  ])("rejects an unreadable stored checkpoint field %s", (field, invalid) => {
    const held = holdCheckpoint(db, seeded.capsuleId, seeded.documentId);
    db.prepare("INSERT INTO schema_meta (key, value) VALUES (?, ?)").run(
      `interrupted_index:${seeded.capsuleId}`,
      JSON.stringify({ complete: true, held: { ...held, row: { ...held.row, [field]: invalid } } }),
    );
    expect(readRunningIndexRecord(db, seeded.capsuleId)).toEqual({ complete: false });
  });

  it("restores the document's kept checkpoint including its retry count", () => {
    const expected = checkpoint();
    const held = holdCheckpoint(db, seeded.capsuleId, seeded.documentId);
    db.exec("UPDATE extraction_checkpoints SET page_cursor = 3, retry_count = 1");
    putBackCheckpoint(db, seeded.capsuleId, held);
    expect(checkpoint()).toEqual(expected);
  });

  it.each([-1, 9007199254740992n])(
    "leaves an invalid live count of %s out of the restore",
    (count) => {
      const expected = checkpoint();
      const held = holdCheckpoint(db, seeded.capsuleId, seeded.documentId);
      db.prepare("UPDATE extraction_checkpoints SET retry_count = ?").run(count);

      putBackCheckpoint(db, seeded.capsuleId, { ...held, keepsLiveRetryCount: true });

      expect(checkpoint()).toEqual(expected);
    },
  );

  it("distinguishes an untouched published checkpoint from a cut-off staged attempt", () => {
    const held = holdCheckpoint(db, seeded.capsuleId, seeded.documentId);
    expect(holdCheckpoint(db, seeded.capsuleId, seeded.documentId, held).row).toBeNull();

    db.prepare("UPDATE extraction_checkpoints SET job_id = ?, phase = ?").run("job-2", "extracted");

    expect(holdCheckpoint(db, seeded.capsuleId, seeded.documentId, held).row).toMatchObject({
      job_id: "job-2",
      phase: "extracting",
      retry_count: 2,
    });
  });

  it("is not put back for a document that was removed since", () => {
    const held = holdCheckpoint(db, seeded.capsuleId, seeded.documentId);
    deleteDocumentRow(db, seeded.capsuleId, seeded.documentId);
    putBackCheckpoint(db, seeded.capsuleId, held);
    expect(checkpoint()).toBeUndefined();
  });
});
