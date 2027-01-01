import {
  DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
  largeDocumentPolicyFingerprint,
  MAX_LEARNED_FURNITURE,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import type {
  ChunkId,
  CheckpointFingerprint,
  DocumentId,
  EmbeddingModelIdentity,
  ExtractionCheckpointRecord,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createCapsule } from "../capsule-lifecycle.js";
import { freshStore, sampleCapsuleInput } from "../_support.js";
import type { KnowledgeStore } from "../store.js";

import {
  deleteExtractionCheckpoint,
  listExtractionCheckpoints,
  selectExtractionCheckpoint,
  upsertExtractionCheckpoint,
} from "./checkpoint-persist.js";
import {
  checkpointToProgress,
  isResumableCheckpoint,
  listLargeDocumentCheckpoints,
  listResumableDocuments,
  podReadingCounters,
  resolveExtractionResume,
} from "./checkpoint-resume.js";

const IDENTITY: EmbeddingModelIdentity = {
  provider: "keiko",
  modelId: "embed-1",
  vectorDimensions: 1536,
  vectorMetric: "cosine",
};

function fingerprint(overrides: Partial<CheckpointFingerprint> = {}): CheckpointFingerprint {
  return {
    sourceContentHash: "abc123",
    parserVersion: "progressive-pdf@1",
    policyFingerprint: largeDocumentPolicyFingerprint(DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY),
    chunkingStrategyVersion: "chunker@2",
    embeddingIdentity: IDENTITY,
    ...overrides,
  };
}

function checkpoint(
  capsuleId: KnowledgeCapsuleId,
  documentId: DocumentId,
  overrides: Partial<ExtractionCheckpointRecord> = {},
): ExtractionCheckpointRecord {
  return {
    capsuleId,
    documentId,
    jobId: "job-1",
    strategy: "progressive-pdf",
    phase: "embedding",
    pageCursor: 12,
    sectionCursor: 0,
    objectCursor: 4096,
    extractedTextBytes: 65_536,
    chunkCursor: 40,
    embeddedChunkCursor: 24,
    retryCount: 1,
    coverage: "partial",
    fingerprint: fingerprint(),
    terminalDiagnostics: [],
    learnedFurniture: [],
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

interface Fixture {
  readonly store: KnowledgeStore;
  readonly cleanup: () => void;
  readonly capsuleId: KnowledgeCapsuleId;
}

function buildFixture(): Fixture {
  const { store, cleanup } = freshStore();
  const capsuleId = "cap-ckpt" as KnowledgeCapsuleId;
  createCapsule(store, sampleCapsuleInput({ id: capsuleId }));
  return { store, cleanup, capsuleId };
}

describe("extraction checkpoint persistence", () => {
  let fixture: Fixture;
  beforeEach(() => {
    fixture = buildFixture();
  });
  afterEach(() => {
    fixture.cleanup();
  });

  it("round-trips a checkpoint including the last embedded chunk id", () => {
    const doc = "doc-1" as DocumentId;
    const record = checkpoint(fixture.capsuleId, doc, {
      lastEmbeddedChunkId: "doc#u3#24" as ChunkId,
    });
    upsertExtractionCheckpoint(fixture.store._internal.db, record);
    const read = selectExtractionCheckpoint(fixture.store._internal.db, fixture.capsuleId, doc);
    expect(read).toEqual(record);
  });

  it("upserts in place, preserving created_at and updating phase/cursors", () => {
    const doc = "doc-1" as DocumentId;
    upsertExtractionCheckpoint(fixture.store._internal.db, checkpoint(fixture.capsuleId, doc));
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, doc, {
        phase: "complete",
        embeddedChunkCursor: 40,
        updatedAt: 300,
      }),
    );
    const read = selectExtractionCheckpoint(fixture.store._internal.db, fixture.capsuleId, doc);
    expect(read?.phase).toBe("complete");
    expect(read?.embeddedChunkCursor).toBe(40);
    expect(read?.createdAt).toBe(100);
    expect(read?.updatedAt).toBe(300);
    // Still exactly one row.
    expect(listExtractionCheckpoints(fixture.store._internal.db, fixture.capsuleId)).toHaveLength(
      1,
    );
  });

  it("persists a checkpoint with no lastEmbeddedChunkId", () => {
    const doc = "doc-2" as DocumentId;
    const record = checkpoint(fixture.capsuleId, doc, { phase: "extracted" });
    upsertExtractionCheckpoint(fixture.store._internal.db, record);
    const read = selectExtractionCheckpoint(fixture.store._internal.db, fixture.capsuleId, doc);
    expect(read?.lastEmbeddedChunkId).toBeUndefined();
  });

  it("deletes a checkpoint", () => {
    const doc = "doc-3" as DocumentId;
    upsertExtractionCheckpoint(fixture.store._internal.db, checkpoint(fixture.capsuleId, doc));
    deleteExtractionCheckpoint(fixture.store._internal.db, fixture.capsuleId, doc);
    expect(
      selectExtractionCheckpoint(fixture.store._internal.db, fixture.capsuleId, doc),
    ).toBeUndefined();
  });

  it("cascades on capsule deletion", () => {
    const doc = "doc-4" as DocumentId;
    upsertExtractionCheckpoint(fixture.store._internal.db, checkpoint(fixture.capsuleId, doc));
    fixture.store._internal.db
      .prepare("DELETE FROM capsules WHERE id = :id")
      .run({ id: String(fixture.capsuleId) });
    expect(listExtractionCheckpoints(fixture.store._internal.db, fixture.capsuleId)).toHaveLength(
      0,
    );
  });
});

describe("resolveExtractionResume", () => {
  let fixture: Fixture;
  beforeEach(() => {
    fixture = buildFixture();
  });
  afterEach(() => {
    fixture.cleanup();
  });

  it("returns no-checkpoint when none exists", () => {
    const decision = resolveExtractionResume(
      fixture.store,
      fixture.capsuleId,
      "doc-x" as DocumentId,
      fingerprint(),
    );
    expect(decision.kind).toBe("no-checkpoint");
  });

  it("resumes a compatible mid-flight checkpoint", () => {
    const doc = "doc-1" as DocumentId;
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, doc, { phase: "embedding" }),
    );
    const decision = resolveExtractionResume(fixture.store, fixture.capsuleId, doc, fingerprint());
    expect(decision.kind).toBe("resume");
  });

  it("skips a completed checkpoint", () => {
    const doc = "doc-1" as DocumentId;
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, doc, { phase: "complete" }),
    );
    const decision = resolveExtractionResume(fixture.store, fixture.capsuleId, doc, fingerprint());
    expect(decision.kind).toBe("complete");
  });

  it.each([
    ["source-hash", fingerprint({ sourceContentHash: "deadbeef" })],
    ["parser-version", fingerprint({ parserVersion: "progressive-pdf@2" })],
    ["resource-policy", fingerprint({ policyFingerprint: "ldp1:0" })],
    ["chunking-strategy", fingerprint({ chunkingStrategyVersion: "chunker@9" })],
    [
      "embedding-identity",
      fingerprint({ embeddingIdentity: { ...IDENTITY, vectorDimensions: 3072 } }),
    ],
  ] as const)("refuses an incompatible checkpoint (%s)", (reason, current) => {
    const doc = "doc-1" as DocumentId;
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, doc, { phase: "chunking" }),
    );
    const decision = resolveExtractionResume(fixture.store, fixture.capsuleId, doc, current);
    expect(decision.kind).toBe("incompatible");
    if (decision.kind === "incompatible") {
      expect(decision.reasons).toContain(reason);
    }
  });
});

describe("resume projections", () => {
  let fixture: Fixture;
  beforeEach(() => {
    fixture = buildFixture();
  });
  afterEach(() => {
    fixture.cleanup();
  });

  it("classifies resumable vs terminal checkpoints", () => {
    expect(
      isResumableCheckpoint(
        checkpoint(fixture.capsuleId, "d" as DocumentId, { phase: "embedding" }),
      ),
    ).toBe(true);
    expect(
      isResumableCheckpoint(
        checkpoint(fixture.capsuleId, "d" as DocumentId, { phase: "cancelled" }),
      ),
    ).toBe(true);
    expect(
      isResumableCheckpoint(
        checkpoint(fixture.capsuleId, "d" as DocumentId, { phase: "complete" }),
      ),
    ).toBe(false);
    // A document that failed on its pages has no passages to go on from.
    expect(
      isResumableCheckpoint(
        checkpoint(fixture.capsuleId, "d" as DocumentId, { phase: "failed", chunkCursor: 0 }),
      ),
    ).toBe(false);
    // One that a model's failure ended keeps its passages, with or without vectors so far.
    expect(
      isResumableCheckpoint(
        checkpoint(fixture.capsuleId, "d" as DocumentId, {
          phase: "failed",
          embeddedChunkCursor: 0,
        }),
      ),
    ).toBe(true);
  });

  it("lists only resumable documents and maps progress", () => {
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, "doc-a" as DocumentId, { phase: "embedding" }),
    );
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, "doc-b" as DocumentId, { phase: "complete" }),
    );
    const resumable = listResumableDocuments(fixture.store, fixture.capsuleId);
    expect(resumable).toEqual(["doc-a"]);

    const progress = checkpointToProgress(
      checkpoint(fixture.capsuleId, "doc-a" as DocumentId, { phase: "embedding", pageCursor: 7 }),
      "report.pdf",
    );
    expect(progress.processedPages).toBe(7);
    expect(progress.resumable).toBe(true);
    expect(progress.safeDisplayName).toBe("report.pdf");
  });

  // A small document read whole rests at "extracted" for good. It once showed as a large document
  // with a "resume" button and "place kept" in its pod row although nothing could be resumed.
  it("never lists a standard-path document as large or resumable, in any phase", () => {
    for (const phase of ["extracted", "embedding", "cancelled"] as const) {
      expect(
        isResumableCheckpoint(
          checkpoint(fixture.capsuleId, "d" as DocumentId, { phase, strategy: "standard-buffer" }),
        ),
      ).toBe(false);
    }
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, "small" as DocumentId, {
        phase: "extracted",
        strategy: "standard-buffer",
      }),
    );
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, "large" as DocumentId, { phase: "embedding" }),
    );
    upsertExtractionCheckpoint(
      fixture.store._internal.db,
      checkpoint(fixture.capsuleId, "huge" as DocumentId, {
        phase: "failed",
        strategy: "oversized",
        chunkCursor: 0,
        embeddedChunkCursor: 0,
      }),
    );
    expect(listResumableDocuments(fixture.store, fixture.capsuleId)).toEqual(["large"]);
    expect(
      listLargeDocumentCheckpoints(fixture.store, fixture.capsuleId)
        .map((entry) => entry.documentId)
        .sort(),
    ).toEqual(["huge", "large"]);
  });
});

describe("learned page furniture in a checkpoint", () => {
  const DOC_A = "doc-1" as DocumentId;
  const DIGEST_A = "AAAAAAAAAAAAAAAAAAAAAA";
  const DIGEST_B = "b_b-b_b-b_b-b_b-b_b-bb";
  let fx: Fixture;
  const write = (learnedFurniture?: readonly string[]): void => {
    const record = checkpoint(fx.capsuleId, DOC_A, { learnedFurniture });
    upsertExtractionCheckpoint(fx.store._internal.db, record);
  };
  const read = (): readonly string[] | undefined =>
    selectExtractionCheckpoint(fx.store._internal.db, fx.capsuleId, DOC_A)?.learnedFurniture;

  beforeEach(() => {
    fx = buildFixture();
  });
  afterEach(() => {
    fx.cleanup();
  });

  it("keeps the digests in the order they were learned", () => {
    write([DIGEST_B, DIGEST_A]);

    expect(read()).toEqual([DIGEST_B, DIGEST_A]);
  });

  it("starts a new row with nothing learned", () => {
    write();

    expect(read()).toEqual([]);
  });

  it("keeps them for a writer that says nothing about them", () => {
    write([DIGEST_B, DIGEST_A]);
    write();

    expect(read()).toEqual([DIGEST_B, DIGEST_A]);
  });

  it("forgets them for a writer that says nothing was learned", () => {
    write([DIGEST_A]);
    write([]);

    expect(read()).toEqual([]);
  });

  it.each([
    ["broken JSON", "["],
    ["an object", '{"not":"a list"}'],
    ["a value that is no string", "[1]"],
    ["repeated text instead of a digest", '["Manual header"]'],
    [
      "more than a run carries",
      JSON.stringify(Array.from({ length: MAX_LEARNED_FURNITURE + 1 }, () => DIGEST_A)),
    ],
  ])("refuses %s", (_name, json) => {
    write();
    fx.store._internal.db
      .prepare("UPDATE extraction_checkpoints SET learned_furniture_json = :j")
      .run({ j: json });

    expect(read()).toBeUndefined();
    write();
    expect(read()).toBeUndefined();
  });

  it("accepts the most a run carries", () => {
    const most = Array.from({ length: MAX_LEARNED_FURNITURE }, () => DIGEST_A);
    write(most);

    expect(read()).toEqual(most);
  });
});

describe("total page count in a checkpoint", () => {
  const DOC_A = "doc-1" as DocumentId;
  let fx: Fixture;
  const readRecord = (): ExtractionCheckpointRecord | undefined =>
    selectExtractionCheckpoint(fx.store._internal.db, fx.capsuleId, DOC_A);

  beforeEach(() => {
    fx = buildFixture();
  });
  afterEach(() => {
    fx.cleanup();
  });

  it("round-trips the real page count and projects it as progress", () => {
    upsertExtractionCheckpoint(
      fx.store._internal.db,
      checkpoint(fx.capsuleId, DOC_A, { pageCursor: 32, totalPages: 1240 }),
    );

    const record = readRecord();
    expect(record?.totalPages).toBe(1240);
    expect(record === undefined ? undefined : checkpointToProgress(record, "r.pdf")).toMatchObject({
      processedPages: 32,
      totalPages: 1240,
    });
  });

  it("reads a row written before the count was stored as a count not known yet", () => {
    upsertExtractionCheckpoint(fx.store._internal.db, checkpoint(fx.capsuleId, DOC_A));
    fx.store._internal.db.prepare("UPDATE extraction_checkpoints SET total_pages = NULL").run();

    const record = readRecord();
    expect(record).toBeDefined();
    expect(record !== undefined && "totalPages" in record).toBe(false);
    const progress = record === undefined ? undefined : checkpointToProgress(record, "r.pdf");
    expect(progress !== undefined && "totalPages" in progress).toBe(false);
  });

  it("never stores a fraction as a page count", () => {
    upsertExtractionCheckpoint(
      fx.store._internal.db,
      checkpoint(fx.capsuleId, DOC_A, { totalPages: 2.5 }),
    );
    expect(readRecord()?.totalPages).toBeUndefined();
  });

  it.each([
    ["zero", 0],
    ["a negative count", -3],
  ])("never stores or reads %s as a page count", (_name, value) => {
    upsertExtractionCheckpoint(
      fx.store._internal.db,
      checkpoint(fx.capsuleId, DOC_A, { totalPages: value }),
    );
    expect(readRecord()?.totalPages).toBeUndefined();
    fx.store._internal.db
      .prepare("UPDATE extraction_checkpoints SET total_pages = :v")
      .run({ v: value });
    expect(readRecord()?.totalPages).toBeUndefined();
  });
});

describe("reading counters of the Pod list", () => {
  let fixture: Fixture;
  beforeEach(() => {
    fixture = buildFixture();
  });
  afterEach(() => {
    fixture.cleanup();
  });

  it("counts resumable documents and keeps the newest live cursor of each Pod", () => {
    const db = fixture.store._internal.db;
    const rows: readonly [string, Partial<ExtractionCheckpointRecord>][] = [
      ["older", { phase: "extracting", updatedAt: 100, totalPages: 90 }],
      ["newest", { phase: "extracting", updatedAt: 400, totalPages: 50, pageCursor: 7 }],
      ["stored-failure", { phase: "failed", chunkCursor: 0, updatedAt: 300 }],
      ["finished", { phase: "complete", updatedAt: 500 }],
      ["whole", { strategy: "standard-buffer", updatedAt: 600 }],
    ];
    for (const [id, overrides] of rows) {
      upsertExtractionCheckpoint(db, checkpoint(fixture.capsuleId, id as DocumentId, overrides));
    }

    const counts = podReadingCounters(fixture.store).get(fixture.capsuleId);

    expect(counts?.resumableDocuments).toBe(
      listResumableDocuments(fixture.store, fixture.capsuleId).length,
    );
    expect(counts?.largeDocument).toMatchObject({
      documentId: "newest",
      processedPages: 7,
      totalPages: 50,
    });
  });
});
