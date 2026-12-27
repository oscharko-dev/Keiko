// Integration tests for the bounded large-document chunk/embed path (Epic #1160, Issue #1286).
// Drives the real runIndexingJob with the synthetic streaming extractor injected, so the document
// takes the progressive page-windowed extraction + bounded chunk/embed pipeline end to end.

import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  LargeDocumentResourcePolicy,
} from "@oscharko-dev/keiko-contracts";
import { StatementSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { capsuleCanAnswer } from "../capsule-answerability.js";
import { createCapsule, getCapsule } from "../capsule-lifecycle.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { createDefaultParserRegistry, syntheticProgressiveExtractor } from "../parsers/index.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { documentIdFor } from "../discovery/types.js";
import type { KnowledgeStore } from "../store.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";

import { runIndexingJob } from "./orchestrator.js";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import {
  SELECT_BOUNDED_CHUNKS_SQL,
  boundedMaxChunks,
  embedDocumentChunksBounded,
  type BoundedEmbedDeps,
} from "./bounded-indexing.js";
import { resolveChunkingOptions } from "../chunking/chunker.js";
import { countVectorsForDocument } from "./vector-persist.js";
import { countChunksForDocument } from "../chunking/chunker-persist.js";
import { selectExtractionCheckpoint } from "./checkpoint-persist.js";
import { deterministicVector, happyAdapter, scriptedAdapter } from "./_support.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";

const ROOT = "/srv/bounded";

function syntheticDoc(totalPages: number, pageChars: number): string {
  const pages: string[] = [];
  for (let p = 1; p <= totalPages; p += 1) {
    let s = "";
    for (let k = 0; k < pageChars; k += 1) s += String.fromCharCode(0x41 + ((p + k) % 26));
    pages.push(s);
  }
  return pages.join("\n\n");
}

async function drain(stream: AsyncIterable<IndexingEvent>): Promise<readonly IndexingEvent[]> {
  const out: IndexingEvent[] = [];
  for await (const evt of stream) out.push(evt);
  return out;
}

let store: KnowledgeStore;
let cleanup: () => void;
const capsuleId = "cap-bounded" as KnowledgeCapsuleId;
const REL = "big.synthetic";

beforeEach(() => {
  const fresh = freshStore();
  store = fresh.store;
  cleanup = fresh.cleanup;
  createCapsule(
    store,
    sampleCapsuleInput({ id: capsuleId, modelUsePolicy: standardPodModelUsePolicy() }),
  );
  addSourceToCapsule(store, capsuleId, {
    id: "src-bounded" as KnowledgeSourceId,
    displayName: "docs",
    tags: [],
    scope: folderScope(ROOT),
  });
});

afterEach(() => {
  cleanup();
});

function policy(): LargeDocumentResourcePolicy {
  return {
    ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
    largeFileThresholdBytes: 16,
    extractionWindowPages: 2,
  };
}

function options(content: string, overrides: Partial<IndexingOptions> = {}): IndexingOptions {
  return {
    capsuleId,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(ROOT, [{ relativePath: REL, content }]),
    embeddingAdapter: happyAdapter(),
    store,
    largeDocumentPolicy: policy(),
    progressiveExtractors: [
      syntheticProgressiveExtractor({ totalPages: 6, pageChars: 12, pagesPerWindow: 2 }),
    ],
    batchSize: 4,
    ...overrides,
  };
}

const documentId = documentIdFor({
  capsuleId,
  sourceId: "src-bounded" as KnowledgeSourceId,
  relativePath: REL,
});

function tableCount(table: "document_text_windows" | "extraction_checkpoints"): number {
  const row = store._internal.db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE capsule_id = :c AND document_id = :d`)
    .get({ c: capsuleId, d: String(documentId) }) as { readonly n: number };
  return row.n;
}

async function seedBoundedEmbedding(): Promise<{
  readonly vectorCount: number;
  readonly first: string;
}> {
  await drain(runIndexingJob(options(syntheticDoc(6, 12))));
  const db = store._internal.db;
  const vectorCount = countVectorsForDocument(db, capsuleId, documentId);
  expect(vectorCount).toBeGreaterThan(2);
  // Model the database left by an interrupted pass. Equal ordinals also exercise the keyset's tie break.
  db.prepare("UPDATE chunks SET order_index = 0 WHERE document_id = ?").run(String(documentId));
  const first = db
    .prepare("SELECT id FROM vectors WHERE document_id = ? ORDER BY chunk_id LIMIT 1")
    .get(String(documentId)) as { readonly id: string } | undefined;
  if (first === undefined) throw new Error("Expected a persisted seed vector");
  db.prepare("DELETE FROM vectors WHERE document_id = ? AND id != ?").run(
    String(documentId),
    first.id,
  );
  return { vectorCount, first: first.id };
}

function resumeBoundedEmbedding(
  onBatch: NonNullable<BoundedEmbedDeps["onBatch"]>,
): ReturnType<typeof embedDocumentChunksBounded> {
  return embedDocumentChunksBounded({
    store,
    capsuleId,
    documentId,
    batchSize: 1,
    concurrency: 1,
    adapter: happyAdapter(),
    identity: DEFAULT_EMBEDDING,
    now: () => 1,
    idSource: () => "test-vector-storage",
    onBatch,
  });
}

describe("bounded large-document indexing", () => {
  // A page-windowed document is rebuilt in place. The pod must not answer from half of it.
  it("answers no question while a changed large document is rebuilt", async () => {
    const answers = (): boolean => {
      const capsule = getCapsule(store, capsuleId);
      return capsule !== undefined && capsuleCanAnswer(store, capsule);
    };
    await drain(runIndexingJob(options(syntheticDoc(6, 12))));
    expect(answers()).toBe(true);

    const seen: boolean[] = [];
    const happy = happyAdapter();
    await drain(
      runIndexingJob(
        options(`${syntheticDoc(6, 12)} changed`, {
          batchSize: 1,
          embeddingAdapter: {
            ...happy,
            request: (request) => {
              if (countVectorsForDocument(store._internal.db, capsuleId, documentId) > 0) {
                seen.push(answers());
              }
              return happy.request(request);
            },
          },
        }),
      ),
    );

    expect(seen).toContain(false);
    expect(answers()).toBe(true);
  });

  it("seeks into the remaining chunks and counts the stored vectors only at the run boundaries", async () => {
    const { vectorCount } = await seedBoundedEmbedding();
    const db = store._internal.db;
    const prepare = vi.spyOn(db, "prepare");
    const reads = vi.spyOn(StatementSync.prototype, "get");
    const onBatch = vi.fn<NonNullable<BoundedEmbedDeps["onBatch"]>>();
    try {
      const result = await resumeBoundedEmbedding(onBatch);
      expect(result.errors).toEqual([]);
      expect(result.embeddedCursor).toBe(vectorCount);
      expect(onBatch).toHaveBeenCalledTimes(vectorCount - 1);
      expect(onBatch.mock.calls.map(([cursor]) => cursor)).toEqual(
        Array.from({ length: vectorCount - 1 }, (_, index) => index + 2),
      );
      const queries = prepare.mock.calls.map(([sql]) => sql);
      const batchQueries = queries.filter((sql) => sql.includes("v.id IS NULL"));
      const seeks = batchQueries.filter((sql) => sql.includes(":afterOrder"));
      expect(seeks).toHaveLength(vectorCount - 1);
      const countReads = reads.mock.contexts.filter(
        (statement) =>
          statement instanceof StatementSync &&
          statement.sourceSQL.includes("COUNT(*) AS n FROM vectors"),
      );
      expect(countReads).toHaveLength(2);
      const [seek] = seeks;
      if (seek === undefined) throw new Error("Expected a keyset batch query");
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${seek}`).all({
        c: String(capsuleId),
        d: String(documentId),
        afterOrder: 0,
        afterId: "",
        limit: 1,
      });
      expect(plan.map(({ detail }) => detail)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/idx_chunks_capsule_document_order.*order_index>\?/u),
        ]),
      );
    } finally {
      reads.mockRestore();
      prepare.mockRestore();
    }
  });

  it("repairs a vector lost behind the current position before completing", async () => {
    const { vectorCount, first } = await seedBoundedEmbedding();
    const deleteVector = store._internal.db.prepare("DELETE FROM vectors WHERE id = ?");
    const progress: number[] = [];
    const result = await resumeBoundedEmbedding((cursor): void => {
      if (progress.length === 0) deleteVector.run(first);
      progress.push(cursor);
    });

    expect(result.errors).toEqual([]);
    expect(result.embeddedCursor).toBe(vectorCount);
    expect(result.vectorCount).toBe(vectorCount);
    expect(progress.at(-1)).toBe(vectorCount);
  });

  it("reports a persistence failure when the document keeps losing vectors during repair", async () => {
    const { vectorCount, first } = await seedBoundedEmbedding();
    const deleteVector = store._internal.db.prepare("DELETE FROM vectors WHERE id = ?");
    const result = await resumeBoundedEmbedding((): void => {
      deleteVector.run(first);
    });

    expect(result.errors).toEqual([
      { code: "PERSISTENCE_FAILED", message: "document vectors changed during indexing" },
    ]);
    expect(result.embeddedCursor).toBe(vectorCount - 1);
  });

  it("logs an incomplete repair with a correlated failure and resumes when the store settles", async () => {
    const content = syntheticDoc(6, 12);
    const db = store._internal.db;
    const dropOneVector = db.prepare(
      "DELETE FROM vectors WHERE rowid IN (SELECT rowid FROM vectors WHERE capsule_id = :c AND document_id = :d ORDER BY chunk_id LIMIT 1)",
    );
    const happy = happyAdapter();
    const log: KnowledgeLogEvent[] = [];
    const failed = await drain(
      runIndexingJob(
        options(content, {
          batchSize: 1,
          concurrency: 1,
          largeDocumentPolicy: { ...policy(), maxEmbeddingBatchCount: 20 },
          embeddingAdapter: {
            ...happy,
            request: async (req) => {
              dropOneVector.run({ c: capsuleId, d: documentId });
              return happy.request(req);
            },
          },
          logSink: {
            write: (event): void => {
              log.push(event);
            },
          },
        }),
      ),
    );
    expect(failed.find((event) => event.kind === "document-failed")).toMatchObject({
      kind: "document-failed",
      error: { code: "PERSISTENCE_FAILED" },
    });
    const job = log.find((event) => event.op === "indexing.job.started");
    const line = log.find((event) => event.op === "indexing.document.failed");
    expect(job?.correlationId).toBeTypeOf("string");
    expect(line).toMatchObject({
      correlationId: job?.correlationId,
      errorKind: "internal",
      extra: { failureKind: "PERSISTENCE_FAILED", failureClass: "terminal" },
    });
    expect(JSON.stringify(line)).not.toContain(REL);

    const repair = await drain(runIndexingJob(options(content)));
    expect(repair.some((event) => event.kind === "document-embedded")).toBe(true);
    const checkpoint = selectExtractionCheckpoint(db, capsuleId, documentId);
    expect(checkpoint?.phase).toBe("complete");
    expect(checkpoint?.embeddedChunkCursor).toBe(checkpoint?.chunkCursor);
  });

  // A store error in the middle of a large document used to end the run and leave its progress. The
  // document now fails by itself, and the next run must not pay for its first passages again.
  it("keeps the passages a large document already has when an internal error interrupts it", async () => {
    const content = syntheticDoc(6, 12);
    const happy = happyAdapter();
    const asked: string[] = [];
    const counting: OpenAIEmbeddingAdapter = {
      ...happy,
      request: (request) => {
        asked.push(request.input);
        return happy.request(request);
      },
    };
    store._internal.db.exec(
      "CREATE TRIGGER fail_third BEFORE INSERT ON vectors " +
        "WHEN (SELECT COUNT(*) FROM vectors) >= 2 BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const single = { batchSize: 1, concurrency: 1, embeddingAdapter: counting };
    const events = await drain(runIndexingJob(options(content, single)));
    expect(events.find((event) => event.kind === "document-failed")).toBeDefined();
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBe(2);

    store._internal.db.exec(
      "DROP TRIGGER fail_third; UPDATE extraction_checkpoints SET retry_count = 2",
    );
    asked.length = 0;
    const resumed = await drain(runIndexingJob(options(content, single)));
    const chunks = countChunksForDocument(store._internal.db, capsuleId, documentId);
    expect(resumed.at(-1)?.kind).toBe("job-completed");
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBe(chunks);
    // Only the passages that had no vector yet are embedded, next to the probes of the model.
    expect(asked.filter((input) => /^[A-Z]+$/u.test(input))).toHaveLength(chunks - 2);
    // The bound is for a document that brings each run down at once; this one got on.
    expect(selectExtractionCheckpoint(store._internal.db, capsuleId, documentId)?.retryCount).toBe(
      0,
    );
  });

  // A full rebuild starts over each time, so its first passages are no sign that it gets on.
  it("ends a forced run that fails at the same place again and again", async () => {
    const content = syntheticDoc(6, 12);
    store._internal.db.exec(
      "CREATE TRIGGER fail_third BEFORE INSERT ON vectors " +
        "WHEN (SELECT COUNT(*) FROM vectors) >= 2 BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const forced = { batchSize: 1, concurrency: 1, force: true };
    const retries: (number | undefined)[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await drain(runIndexingJob(options(content, forced)));
      retries.push(
        selectExtractionCheckpoint(store._internal.db, capsuleId, documentId)?.retryCount,
      );
    }
    expect(retries).toEqual([0, 1, 2]);

    // Once a run completes the document, the next trouble starts counting anew.
    store._internal.db.exec("DROP TRIGGER fail_third");
    await drain(runIndexingJob(options(content, forced)));
    expect(selectExtractionCheckpoint(store._internal.db, capsuleId, documentId)).toMatchObject({
      phase: "complete",
      retryCount: 0,
    });
  });

  it.each([true, false])(
    "takes a stop while a context is written for a stop, not a failure (strict: %s)",
    async (strict) => {
      const controller = new AbortController();
      const events = await drain(
        runIndexingJob(
          options(syntheticDoc(6, 12), {
            signal: controller.signal,
            contextualRetrieval: {
              enabled: true,
              strict,
              modelId: "context-model",
              chatGateway: {
                chat: () => {
                  controller.abort();
                  return Promise.reject(new Error("aborted"));
                },
              },
            },
          }),
        ),
      );
      expect(events.at(-1)?.kind).toBe("job-cancelled");
      expect(events.filter((event) => event.kind === "document-failed")).toEqual([]);
      const degraded = store._internal.db
        .prepare("SELECT COUNT(*) AS n FROM chunks WHERE context_status = 'degraded'")
        .get();
      expect(degraded).toEqual({ n: 0 });
    },
  );

  it("extracts, chunks, embeds, and checkpoints a large document end-to-end", async () => {
    const content = syntheticDoc(6, 12);
    const events = await drain(runIndexingJob(options(content)));

    expect(events.some((e) => e.kind === "document-embedded")).toBe(true);
    expect(events.some((e) => e.kind === "job-failed")).toBe(false);
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBeGreaterThan(0);

    const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
    expect(checkpoint?.phase).toBe("complete");
    expect(checkpoint?.embeddedChunkCursor).toBeGreaterThan(0);
    // Bounded path stores text in windows, never a single document_texts row.
    const docTexts = store._internal.db
      .prepare(
        "SELECT COUNT(*) AS n FROM document_texts WHERE capsule_id = :c AND document_id = :d",
      )
      .get({ c: capsuleId, d: String(documentId) }) as { n: number };
    expect(docTexts.n).toBe(0);
  });

  // PR #4831 review: a large document after a shared flush that failed on the embedding identity is
  // settled as failed, never left extracted without vectors for a later run to take as indexed.
  it("fails a large document that follows a shared flush stopped by the embedding identity", async () => {
    const drifted = DEFAULT_EMBEDDING.vectorDimensions + 1;
    const vectorOf = (
      input: string,
    ): { readonly vector: Float32Array; readonly modelId: string } => ({
      vector: deterministicVector(
        input,
        input.includes("DRIFT") ? drifted : DEFAULT_EMBEDDING.vectorDimensions,
      ),
      modelId: DEFAULT_EMBEDDING.modelId,
    });
    const adapter: OpenAIEmbeddingAdapter = {
      ...happyAdapter(),
      request: (req) => Promise.resolve({ ok: true, value: vectorOf(req.input) }),
      requestBatch: (req) => Promise.resolve({ ok: true, value: req.inputs.map(vectorOf) }),
    };
    const files = [
      { relativePath: "a.txt", content: "DRIFT one." },
      { relativePath: REL, content: syntheticDoc(6, 12) },
    ];
    const events = await drain(
      runIndexingJob(
        options("", { embeddingAdapter: adapter, workspaceFs: memoryFs(ROOT, files) }),
      ),
    );

    const failed = events.filter((event) => event.kind === "document-failed");
    expect(failed.map((event) => event.relativePath)).toContain(REL);
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBe(0);
    const terminal = events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
      "INCOMPATIBLE_EMBEDDING_IDENTITY",
    );
  });

  it("self-heals on a re-run after a vector is removed (resume)", async () => {
    const content = syntheticDoc(6, 12);
    await drain(runIndexingJob(options(content)));
    const before = countVectorsForDocument(store._internal.db, capsuleId, documentId);
    expect(before).toBeGreaterThan(1);

    // Simulate an interrupted embed: drop one vector.
    store._internal.db
      .prepare(
        "DELETE FROM vectors WHERE rowid IN (SELECT rowid FROM vectors WHERE capsule_id = :c AND document_id = :d LIMIT 1)",
      )
      .run({ c: capsuleId, d: String(documentId) });
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBe(before - 1);

    const events = await drain(runIndexingJob(options(content)));
    expect(events.some((e) => e.kind === "job-failed")).toBe(false);
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBe(before);
  });

  it("restarts an incompatible checkpoint with a CHECKPOINT_INCOMPATIBLE diagnostic", async () => {
    const content = syntheticDoc(6, 12);
    await drain(runIndexingJob(options(content)));

    // Re-run with a different chunking strategy → the persisted checkpoint is incompatible.
    await drain(runIndexingJob(options(content, { chunkingOptions: { maxTokens: 40 } })));

    const diag = store._internal.db
      .prepare(
        "SELECT COUNT(*) AS n FROM parser_diagnostics WHERE capsule_id = :c AND document_id = :d AND code = 'CHECKPOINT_INCOMPATIBLE'",
      )
      .get({ c: capsuleId, d: String(documentId) }) as { n: number };
    expect(diag.n).toBeGreaterThan(0);
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBeGreaterThan(0);
  });

  it("keeps chunks and vectors when the pod moved to another model during extraction", async () => {
    const content = syntheticDoc(6, 12);
    await drain(runIndexingJob(options(content)));
    const db = store._internal.db;
    const chunkIds = (): readonly unknown[] =>
      db.prepare("SELECT id FROM chunks WHERE capsule_id = :c ORDER BY id").all({ c: capsuleId });
    const before = chunkIds();
    const vectors = countVectorsForDocument(db, capsuleId, documentId);
    expect(vectors).toBeGreaterThan(0);

    let moved = false;
    const run = runIndexingJob(options(content, { chunkingOptions: { maxTokens: 40 } }));
    for await (const event of run) {
      if (event.kind !== "document-discovered") continue;
      // What a cutover does to the pod while the run extracts the document.
      moved = true;
      db.prepare("UPDATE capsules SET embedding_model_id = 'moved-model' WHERE id = :c").run({
        c: capsuleId,
      });
    }

    expect(moved).toBe(true);
    expect(chunkIds()).toEqual(before);
    expect(countVectorsForDocument(db, capsuleId, documentId)).toBe(vectors);
  });

  it("uses the configured embedding identity for the bounded vectors", async () => {
    const content = syntheticDoc(4, 12);
    await drain(runIndexingJob(options(content)));
    const row = store._internal.db
      .prepare(
        "SELECT embedding_model_id AS m, vector_dimensions AS d FROM vectors WHERE capsule_id = :c AND document_id = :d LIMIT 1",
      )
      .get({ c: capsuleId, d: String(documentId) }) as { m: string; d: number } | undefined;
    expect(row?.m).toBe(DEFAULT_EMBEDDING.modelId);
    expect(row?.d).toBe(DEFAULT_EMBEDDING.vectorDimensions);
  });

  it("prunes large-document windows and checkpoints when the source file is removed", async () => {
    const content = syntheticDoc(4, 12);
    await drain(runIndexingJob(options(content)));
    expect(tableCount("document_text_windows")).toBeGreaterThan(0);
    expect(tableCount("extraction_checkpoints")).toBe(1);

    await drain(runIndexingJob({ ...options(content), workspaceFs: memoryFs(ROOT, []) }));

    expect(tableCount("document_text_windows")).toBe(0);
    expect(tableCount("extraction_checkpoints")).toBe(0);
  });

  it("fails with a controlled checkpoint when the chunk count policy is exceeded", async () => {
    const content = syntheticDoc(6, 12);
    const events = await drain(
      runIndexingJob(options(content, { largeDocumentPolicy: { ...policy(), maxChunkCount: 1 } })),
    );

    const failure = events.find((event) => event.kind === "document-failed");
    expect(failure).toMatchObject({
      kind: "document-failed",
      error: { code: "RESOURCE_POLICY_EXCEEDED" },
    });
    const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
    expect(checkpoint?.phase).toBe("failed");
    expect(checkpoint?.terminalDiagnostics[0]?.code).toBe("RESOURCE_POLICY_EXCEEDED");
  });

  // #4780: the bounded path read one request's worth of chunks per window, so a large document
  // kept one request in flight however many slots the run allowed.
  it("keeps a full request in flight for every slot once the gateway answered", async () => {
    const happy = happyAdapter();
    let open = 0;
    let mostOpen = 0;
    const adapter: OpenAIEmbeddingAdapter = {
      ...happy,
      request: async (req) => {
        open += 1;
        mostOpen = Math.max(mostOpen, open);
        await new Promise<void>((resolve) => setImmediate(resolve));
        open -= 1;
        return happy.request(req);
      },
    };
    const events = await drain(
      runIndexingJob(
        options(syntheticDoc(24, 12), {
          batchSize: 1,
          concurrency: 4,
          embeddingAdapter: adapter,
          progressiveExtractors: [
            syntheticProgressiveExtractor({ totalPages: 24, pageChars: 12, pagesPerWindow: 2 }),
          ],
        }),
      ),
    );

    expect(events.some((event) => event.kind === "job-failed")).toBe(false);
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBeGreaterThan(4);
    expect(mostOpen).toBe(4);
  });

  // CodeRabbit on #4898: a NaN batch size made every slice empty, so the batch loop never
  // advanced and the job never ended.
  it.each([
    { batchSize: Number.NaN, concurrency: undefined },
    { batchSize: undefined, concurrency: Number.NaN },
    { batchSize: Number.NEGATIVE_INFINITY, concurrency: Number.POSITIVE_INFINITY },
  ])(
    "finishes a job with batch size $batchSize and concurrency $concurrency on the defaults",
    async ({ batchSize, concurrency }) => {
      const events = await drain(
        runIndexingJob(
          options(syntheticDoc(6, 12), {
            ...(batchSize === undefined ? {} : { batchSize }),
            ...(concurrency === undefined ? {} : { concurrency }),
            progressiveExtractors: [
              syntheticProgressiveExtractor({ totalPages: 6, pageChars: 12, pagesPerWindow: 2 }),
            ],
          }),
        ),
      );

      expect(events.some((event) => event.kind === "job-failed")).toBe(false);
      expect(events.at(-1)?.kind).toBe("job-completed");
      expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBeGreaterThan(0);
    },
  );

  it("fails with a controlled checkpoint when the embedding batch policy is exceeded", async () => {
    const content = syntheticDoc(6, 12);
    const events = await drain(
      runIndexingJob(
        options(content, {
          batchSize: 1,
          largeDocumentPolicy: { ...policy(), maxEmbeddingBatchCount: 1 },
        }),
      ),
    );

    const failure = events.find((event) => event.kind === "document-failed");
    expect(failure).toMatchObject({
      kind: "document-failed",
      error: { code: "RESOURCE_POLICY_EXCEEDED" },
    });
    const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
    expect(checkpoint?.phase).toBe("failed");
    expect(checkpoint?.embeddedChunkCursor).toBe(1);
    expect(checkpoint?.terminalDiagnostics[0]?.code).toBe("RESOURCE_POLICY_EXCEEDED");
  });
});

describe("bounded large-document resume token", () => {
  // A restart during one long document must leave a job that can resume from its checkpoint. The
  // job row's resume token used to move only when a whole document finished, so a restart during
  // a single large document recovered the job as failed ("cannot be resumed safely").
  it("advances the job's resume token after every embedded batch, before the document ends", async () => {
    const seen: (string | null)[] = [];
    const adapter = scriptedAdapter({
      responder: (req) => {
        const row = store._internal.db
          .prepare("SELECT resume_token FROM indexing_jobs WHERE capsule_id = :c")
          .get({ c: capsuleId }) as { readonly resume_token: string | null } | undefined;
        seen.push(row?.resume_token ?? null);
        return {
          ok: true,
          value: {
            vector: deterministicVector(req.input, DEFAULT_EMBEDDING.vectorDimensions),
            modelId: DEFAULT_EMBEDDING.modelId,
          },
        };
      },
    });
    const content = syntheticDoc(6, 12);
    const events = await drain(runIndexingJob(options(content, { embeddingAdapter: adapter })));
    expect(events.some((e) => e.kind === "job-failed")).toBe(false);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen[0]).toBeNull();
    // The last embed call happens before the document ends; a token is already durable by then.
    expect(seen.at(-1)).not.toBeNull();
  });
});

describe("boundedMaxChunks", () => {
  it("takes the large-document policy bound, not the standard per-document default", () => {
    expect(boundedMaxChunks(undefined, DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY)).toBe(
      DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxChunkCount,
    );
    expect(DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxChunkCount).toBeGreaterThan(
      resolveChunkingOptions(undefined).maxChunks,
    );
  });

  it("keeps a chunk cap the caller set explicitly below the large-document policy", () => {
    expect(boundedMaxChunks({ maxChunks: 1 }, DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY)).toBe(1);
    expect(boundedMaxChunks({ maxChunks: 1 }, undefined)).toBe(1);
  });

  it("keeps the standard default when no large-document policy applies", () => {
    expect(boundedMaxChunks(undefined, undefined)).toBe(
      resolveChunkingOptions(undefined).maxChunks,
    );
  });
});

describe("bounded embed batch query", () => {
  // A 75,000-passage document cost about 22 s per batch when the missing-vector join read every
  // vector of the pod per passage, which starved the server for hours. Each passage must find its
  // vector through an index keyed by the chunk.
  it("looks each passage's vector up by an index on the chunk, not by a scan of the pod", () => {
    const plan = store._internal.db
      .prepare(`EXPLAIN QUERY PLAN ${SELECT_BOUNDED_CHUNKS_SQL}`)
      .all({ c: "capsule", d: "document", limit: 64 }) as unknown as readonly {
      readonly detail: string;
    }[];
    const vectorStep = plan.map((row) => row.detail).find((detail) => detail.includes(" v "));
    expect(vectorStep).toMatch(/chunk_id=\?/u);
  });
});
