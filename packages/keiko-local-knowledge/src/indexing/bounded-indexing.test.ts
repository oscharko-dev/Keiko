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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StatementSync } from "node:sqlite";
import { setImmediate } from "node:timers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { capsuleCanAnswer } from "../capsule-answerability.js";
import { createCapsule, getCapsule } from "../capsule-lifecycle.js";
import { addSourceToCapsule, removeSourceFromCapsule } from "../source-lifecycle.js";
import {
  DEFAULT_EMBEDDING,
  freshStore,
  sampleCapsuleInput,
  secondConnection,
} from "../_support.js";
import {
  createDefaultParserRegistry,
  createProgressivePdfExtractor,
  syntheticProgressiveExtractor,
  type ProgressiveExtractionWindow,
  type ProgressiveExtractor,
} from "../parsers/index.js";
import { deleteDocumentRow, readDocumentTextRange } from "../discovery/persist.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { documentIdFor } from "../discovery/types.js";
import type { PdfDocumentLike, PdfTextContentChunk } from "../parsers/pdf-parser.js";
import { openKnowledgeStore, type KnowledgeStore } from "../store.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import { searchVectorsForScope } from "../retrieval/scoped-vector-search.js";
import { searchVectorIndex } from "../retrieval/vector-index.js";

import { EMBEDDING_GATEWAY_UNAVAILABLE_CODE, runIndexingJob } from "./orchestrator.js";
import type {
  OpenAIEmbeddingAdapter,
  OpenAIEmbeddingOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import {
  SELECT_BOUNDED_CHUNKS_SQL,
  boundedMaxChunks,
  embedDocumentChunksBounded,
  type BoundedEmbedDeps,
} from "./bounded-indexing.js";
import { resolveChunkingOptions } from "../chunking/chunker.js";
import type { RawTableRow } from "./document-version.js";
import { countVectorsForDocument } from "./vector-persist.js";
import { countChunksForDocument } from "../chunking/chunker-persist.js";
import { selectExtractionCheckpoint } from "./checkpoint-persist.js";
import { startLargeReading } from "./large-reading-retry.js";
import { listResumableDocuments } from "./checkpoint-resume.js";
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
  // Its new version is built beside the stored one: the pod answers all the time, never from half of it.
  it("answers from the previous version while a changed large document is rebuilt", async () => {
    const answers = (): boolean => {
      const capsule = getCapsule(store, capsuleId);
      return capsule !== undefined && capsuleCanAnswer(store, capsule);
    };
    await drain(runIndexingJob(options(syntheticDoc(6, 12))));
    expect(answers()).toBe(true);

    const { db, contentCipher } = store._internal;
    const readPublished = (): string | undefined =>
      readDocumentTextRange(db, contentCipher, capsuleId, documentId, 0, 1000)?.text;
    const previous = readPublished();
    expect(previous).toBeTruthy();
    const complete = countVectorsForDocument(db, capsuleId, documentId);
    const seen: boolean[] = [];
    const stored = new Set<number>();
    const visible = new Set<string | undefined>();
    const happy = happyAdapter();
    await drain(
      runIndexingJob(
        options(syntheticDoc(6, 20), {
          batchSize: 1,
          progressiveExtractors: [
            syntheticProgressiveExtractor({ totalPages: 6, pageChars: 20, pagesPerWindow: 2 }),
          ],
          embeddingAdapter: {
            ...happy,
            request: (request) => {
              seen.push(answers());
              stored.add(countVectorsForDocument(db, capsuleId, documentId));
              visible.add(readPublished());
              return happy.request(request);
            },
          },
        }),
      ),
    );

    expect(seen.length).toBeGreaterThan(1);
    expect(seen).not.toContain(false);
    expect([...stored]).toEqual([complete]);
    expect([...visible]).toEqual([previous]);
    expect(answers()).toBe(true);
    expect(readPublished()?.length).toBeGreaterThan(previous?.length ?? 0);
  });

  it("lets pending server work run between fully reused progressive windows", async () => {
    await drain(runIndexingJob(options(syntheticDoc(6, 12))));
    const { db } = store._internal;
    const rows = db.prepare("SELECT * FROM vectors WHERE document_id = ?").all(String(documentId));
    const vectors = new Map(rows.map((row) => [String(row.chunk_id), row as RawTableRow]));
    expect(vectors.size).toBeGreaterThan(2);
    db.prepare("DELETE FROM vectors WHERE document_id = ?").run(String(documentId));
    const request = vi.fn(happyAdapter().request);
    const observed: boolean[] = [];
    let serverTurnRan = false;
    const result = await embedDocumentChunksBounded({
      store,
      capsuleId,
      documentId,
      batchSize: 1,
      concurrency: 1,
      adapter: { ...happyAdapter(), request },
      identity: DEFAULT_EMBEDDING,
      now: () => 1,
      idSource: () => "unused-vector-id",
      storedVector: (chunk) => vectors.get(chunk.id),
      onBatch: () => {
        if (observed.length === 0)
          setImmediate(() => {
            serverTurnRan = true;
          });
        observed.push(serverTurnRan);
      },
    });
    expect(result).toMatchObject({ reusedVectorCount: vectors.size, vectorCount: 0, errors: [] });
    expect(request).not.toHaveBeenCalled();
    expect(observed).toHaveLength(vectors.size);
    expect(observed).toEqual([false, ...Array<boolean>(vectors.size - 1).fill(true)]);
  });

  it("correlates the bounded embedding transport with its document", async () => {
    const lines: KnowledgeLogEvent[] = [];
    await drain(
      runIndexingJob(
        options(syntheticDoc(6, 12), { logSink: { write: (line) => void lines.push(line) } }),
      ),
    );
    const transports = lines.filter((line) => line.op === "embedding.batch.transport-selected");
    const complete = lines.find((line) => line.op === "indexing.document.embedded");
    expect(complete).toBeDefined();
    expect(transports.length).toBeGreaterThan(0);
    for (const transport of transports) {
      expect(transport).toMatchObject({
        correlationId: complete?.correlationId,
        extra: {
          documentIdDigest: complete?.extra?.documentIdDigest,
        },
      });
      expect(typeof transport.extra?.chunkCount).toBe("number");
    }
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

  // A run killed in this process would hold the pod for good, so this one is stopped; the kill itself
  // is proven where the windows are stored (extract-progressive.test.ts).
  it("records the page warnings of an interrupted run on the line of the run that finishes", async () => {
    const inner = syntheticProgressiveExtractor({
      totalPages: 6,
      pageChars: 12,
      pagesPerWindow: 2,
    });
    const controller = new AbortController();
    const interrupted: ProgressiveExtractor = {
      ...inner,
      extractWindows: async function* (...args): AsyncIterable<ProgressiveExtractionWindow> {
        for await (const window of inner.extractWindows(...args)) {
          const about = { documentId, code: "PARTIAL_COVERAGE", message: "x", pageNumber: 1 };
          yield {
            ...window,
            diagnostics: [
              { ...about, severity: "warning" },
              { ...about, severity: "info" },
            ],
          };
          controller.abort();
        }
      },
    };
    const content = syntheticDoc(6, 12);
    await drain(
      runIndexingJob(
        options(content, { progressiveExtractors: [interrupted], signal: controller.signal }),
      ),
    );

    const log: KnowledgeLogEvent[] = [];
    await drain(
      runIndexingJob(
        options(content, { logSink: { write: (event): void => void log.push(event) } }),
      ),
    );

    const job = log.find((event) => event.op === "indexing.job.started");
    const line = log.find((event) => event.op === "indexing.document.extracted");
    expect(job?.correlationId).toBeTypeOf("string");
    expect(line).toMatchObject({
      correlationId: job?.correlationId,
      extra: { pageWarningCount: 1 },
    });
    const checkpoint = selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
    expect(checkpoint).toMatchObject({ phase: "complete", coverage: "partial" });
  });

  // The killed run writes no line at its end: the start of the next one shows how far it came.
  it("records the stored pages and retries of a large document when a run starts it again", async () => {
    const content = syntheticDoc(6, 12);
    const log: KnowledgeLogEvent[] = [];
    const logSink = { write: (event: KnowledgeLogEvent): void => void log.push(event) };
    const controller = new AbortController();
    const inner = syntheticProgressiveExtractor({
      totalPages: 6,
      pageChars: 12,
      pagesPerWindow: 2,
    });
    const interrupted: ProgressiveExtractor = {
      ...inner,
      extractWindows: async function* (...args): AsyncIterable<ProgressiveExtractionWindow> {
        for await (const window of inner.extractWindows(...args)) {
          yield window;
          controller.abort();
        }
      },
    };
    const { signal } = controller;
    await drain(
      runIndexingJob(options(content, { progressiveExtractors: [interrupted], signal, logSink })),
    );
    store._internal.db.exec(
      "UPDATE extraction_checkpoints SET phase = 'extracting', retry_count = 2",
    );
    await drain(runIndexingJob(options(content, { logSink })));

    const [first, second] = log.filter((e) => e.op === "indexing.document.extraction-started");
    const jobs = log.filter((event) => event.op === "indexing.job.started");
    expect(first?.extra).not.toHaveProperty("storedPageCount");
    expect(second).toMatchObject({
      correlationId: jobs[1]?.correlationId,
      extra: { storedPageCount: 2, retryCount: 2 },
    });
  });

  // The start line shows what was stored; this one shows what the run made of it. A killed run writes
  // nothing at its end, so the line is there before the reader is asked for a page.
  describe("the retry decision of an earlier run's checkpoint", () => {
    const { maxRetryCount } = DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY;
    const RESUME = "indexing.document.resume-decided";
    const PAGES = { totalPages: 6, pageChars: 12, pagesPerWindow: 2 };
    const CONTENT = syntheticDoc(PAGES.totalPages, PAGES.pageChars);

    /** A run stopped after its first window, whose checkpoint then reads as `change` says. */
    async function leaveCheckpoint(change: string): Promise<void> {
      const controller = new AbortController();
      const inner = syntheticProgressiveExtractor(PAGES);
      const stopping: ProgressiveExtractor = {
        ...inner,
        extractWindows: async function* (...args): AsyncIterable<ProgressiveExtractionWindow> {
          for await (const window of inner.extractWindows(...args)) {
            yield window;
            controller.abort();
          }
        },
      };
      const { signal } = controller;
      await drain(runIndexingJob(options(CONTENT, { progressiveExtractors: [stopping], signal })));
      store._internal.db.exec(`UPDATE extraction_checkpoints SET ${change}`);
    }

    /** The next run: its log, and what the store held at the line and when the reader was asked. */
    async function nextRun(
      content: string,
      overrides: Partial<IndexingOptions> = {},
    ): Promise<{
      readonly log: readonly KnowledgeLogEvent[];
      readonly atLine: readonly (number | undefined)[];
      readonly atRead: readonly { readonly lines: number; readonly retries: number | undefined }[];
    }> {
      const { db } = store._internal;
      const retries = (): number | undefined =>
        selectExtractionCheckpoint(db, capsuleId, documentId)?.retryCount;
      const atLine: (number | undefined)[] = [];
      const log: KnowledgeLogEvent[] = [];
      const atRead: { lines: number; retries: number | undefined }[] = [];
      const inner = syntheticProgressiveExtractor(PAGES);
      const observed: ProgressiveExtractor = {
        ...inner,
        extractWindows: (...args): AsyncIterable<ProgressiveExtractionWindow> => {
          atRead.push({ lines: atLine.length, retries: retries() });
          return inner.extractWindows(...args);
        },
      };
      const logSink = {
        write: (event: KnowledgeLogEvent): void => {
          log.push(event);
          if (event.op === RESUME) atLine.push(retries());
        },
      };
      await drain(
        runIndexingJob(
          options(content, { progressiveExtractors: [observed], logSink, ...overrides }),
        ),
      );
      return { log, atLine, atRead };
    }

    const FORCED = { force: true };
    const AFRESH = { decision: "started-over", resumed: false, retryCount: 0 } as const;
    const SPENT = { decision: "spent", reason: "interrupted", retryCount: 3 } as const;
    const PAUSED = { decision: "kept", reason: "cancelled", retryCount: 2 } as const;
    it.each([
      ["a pause", "phase = 'cancelled'", {}, { ...PAUSED, resumed: true }],
      ["a crash while pages were read", "phase = 'extracting'", {}, { ...SPENT, resumed: true }],
      ["an internal error while embedding", "phase = 'embedding'", {}, { ...SPENT, resumed: true }],
      [
        "a failed model",
        "phase = 'failed', chunk_cursor = 4",
        {},
        { decision: "kept", reason: "model-failed", resumed: true, retryCount: 2 },
      ],
      ["a pause, rebuilt", "phase = 'cancelled'", FORCED, { ...PAUSED, resumed: false }],
      ["a crash, rebuilt", "phase = 'extracting'", FORCED, { ...SPENT, resumed: false }],
      ["failed pages", "phase = 'failed'", {}, { ...AFRESH, reason: "not-resumable" }],
      [
        "a crash before the first page",
        "phase = 'extracting', page_cursor = 0",
        {},
        { ...SPENT, resumed: false },
      ],
      [
        "a crash and another parser",
        "phase = 'extracting', parser_version = 'other'",
        {},
        { ...AFRESH, reason: "incompatible" },
      ],
    ] as const)("is on record after %s", async (_name, change, overrides, expected) => {
      await leaveCheckpoint(`retry_count = 2, ${change}`);
      const { log, atLine, atRead } = await nextRun(CONTENT, overrides);

      const job = log.find(({ op }) => op === "indexing.job.started");
      const start = log.find(({ op }) => op === "indexing.document.extraction-started");
      const lines = log.filter(({ op }) => op === RESUME);
      expect(job?.correlationId).toBeTypeOf("string");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ level: "info", correlationId: job?.correlationId });
      expect(lines[0]?.extra).toMatchObject({
        capsuleIdDigest: start?.extra?.capsuleIdDigest,
        documentIdDigest: start?.extra?.documentIdDigest,
        maxRetryCount,
        ...expected,
      });
      expect(JSON.stringify(lines)).not.toContain(REL);
      // What the line says is what the store holds, and both are there if the process dies now.
      expect(atLine).toEqual([expected.retryCount]);
      expect(atRead).toEqual([{ lines: 1, retries: expected.retryCount }]);
    });

    /**
     * Goes on with what a process leaves that is killed once every page is stored: right after that
     * (`passage` 0) or before that passage is embedded. What is committed at this moment is copied,
     * because a run that is really killed would hold the pod of this process for good.
     */
    async function killOnceRead(passage: number): Promise<void> {
      const dir = mkdtempSync(join(tmpdir(), "keiko-lk-killed-"));
      const dbPath = join(dir, "capsules.db");
      const kill = (): void => {
        const outside = secondConnection(store);
        outside._internal.db.prepare("VACUUM INTO ?").run(dbPath);
        outside.close();
      };
      const happy = happyAdapter();
      let asked = 0;
      const embeddingAdapter: OpenAIEmbeddingAdapter = {
        ...happy,
        request: (request) => {
          // The questions that check the search model come first and are no passages.
          if (CONTENT.includes(request.input)) {
            asked += 1;
            if (asked === passage) kill();
          }
          return happy.request(request);
        },
      };
      const logSink = {
        write: ({ op }: KnowledgeLogEvent): void => {
          if (passage === 0 && op === "indexing.document.extracted") kill();
        },
      };
      await drain(
        runIndexingJob(
          options(CONTENT, { batchSize: 1, concurrency: 1, embeddingAdapter, logSink }),
        ),
      );
      const closeSurvivor = cleanup;
      const killed = openKnowledgeStore({ dbPath });
      store = killed;
      cleanup = (): void => {
        killed.close();
        rmSync(dir, { recursive: true, force: true });
        closeSurvivor();
      };
    }

    // Both ordinary runs use the progress committed by the lost process. A full rebuild starts
    // from the first page and keeps that process's charge.
    const UNREAD = {
      decision: "kept",
      reason: "interrupted",
      resumed: true,
      retryCount: 0,
    } as const;
    const UNPLACED = { ...AFRESH, reason: "not-resumable", retryCount: 1 } as const;
    const REREAD = { ...SPENT, resumed: false, retryCount: 1 } as const;
    it.each([
      ["before embedding", 0, "extracted", {}, UNREAD],
      ["while embedding", 3, "embedding", {}, UNREAD],
      ["before embedding, rebuilt", 0, "extracted", FORCED, UNPLACED],
      ["while embedding, rebuilt", 3, "embedding", FORCED, REREAD],
    ] as const)(
      "is on record after a process was killed %s",
      async (_name, passage, phase, overrides, expected) => {
        await killOnceRead(passage);
        const { db } = store._internal;
        const checkpoint = (): unknown => selectExtractionCheckpoint(db, capsuleId, documentId);
        expect(checkpoint()).toMatchObject({ phase, pageCursor: PAGES.totalPages, retryCount: 0 });
        expect(db.prepare("SELECT status FROM documents").get()?.status).toBe("extracted");
        expect(countVectorsForDocument(db, capsuleId, documentId)).toBe(Math.max(0, passage - 1));

        const { log, atLine, atRead } = await nextRun(CONTENT, overrides);
        const start = log.find(({ op }) => op === "indexing.document.extraction-started");
        const lines = log.filter(({ op }) => op === RESUME);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatchObject({ level: "info", correlationId: start?.correlationId });
        expect(lines[0]?.extra).toMatchObject({
          capsuleIdDigest: start?.extra?.capsuleIdDigest,
          documentIdDigest: start?.extra?.documentIdDigest,
          maxRetryCount,
          ...expected,
        });
        expect(atLine).toEqual([expected.retryCount]);
        expect(atRead).toHaveLength(overrides === FORCED ? 1 : 0);
        expect(log.map(({ op }) => op)).toContain("indexing.document.embedded");
        expect(checkpoint()).toMatchObject({ phase: "complete", retryCount: 0 });

        expect((await nextRun(CONTENT)).atLine).toEqual([]);
      },
    );

    function savedStart(): unknown {
      return store._internal.db
        .prepare(
          "SELECT message FROM parser_diagnostics WHERE code = 'READ_STARTED' AND document_id = ?",
        )
        .get(String(documentId))?.message;
    }

    it("charges a retry when a saved start still has a hole before later vectors", async () => {
      await killOnceRead(3);
      const { db } = store._internal;
      const missing = db
        .prepare("SELECT id FROM chunks WHERE document_id = ? ORDER BY order_index, id LIMIT 1")
        .get(String(documentId));
      expect(
        db.prepare("DELETE FROM vectors WHERE chunk_id = ?").run(String(missing?.id)).changes,
      ).toBe(1);
      expect(countVectorsForDocument(db, capsuleId, documentId)).toBe(1);
      // The first interrupted read also extracted pages. Start a passage-only attempt
      // at the hole and stop it before the first answer, leaving its own saved note.
      await killOnceRead(1);
      expect(savedStart()).toMatch(/ 1 none 0 0$/u);
      const { atLine } = await nextRun(CONTENT);
      expect(atLine).toEqual([1]);
    });

    it("does not grant credit from a saved attempt belonging to another extraction", async () => {
      await killOnceRead(3);
      const { db } = store._internal;
      expect(savedStart()).toMatch(/ 1 page [1-9]\d* 0$/u);
      const checkpoint = selectExtractionCheckpoint(db, capsuleId, documentId);
      if (checkpoint === undefined) throw new Error("expected an extraction checkpoint");
      db.exec("UPDATE extraction_checkpoints SET parser_version = 'different@1'");
      const attempt = startLargeReading(
        { store, capsuleId, documentId, fingerprint: checkpoint.fingerprint },
        { signal: undefined, maxRetryCount, resumesAt: { kind: "passage", cursor: 0 } },
      );
      expect(attempt).toMatchObject({ kind: "started", retryCount: 1 });
    });

    // Killed after the last passage, before the checkpoint was closed: the run has nothing to go on with.
    it("is absent when the killed process left nothing to do", async () => {
      await nextRun(CONTENT);
      store._internal.db.exec("UPDATE extraction_checkpoints SET phase = 'embedding'");
      const { log, atLine } = await nextRun(CONTENT);
      expect(atLine).toEqual([]);
      expect(log.map(({ op }) => op)).toContain("indexing.document.skipped");
    });

    // Its checkpoint rests at "extracted" because there is nothing to embed, not because a run died.
    it("is absent when a document without any text is read again", async () => {
      const blank = {
        progressiveExtractors: [syntheticProgressiveExtractor({ ...PAGES, pageChars: 0 })],
      };
      const first = await nextRun(CONTENT, blank);
      expect(selectExtractionCheckpoint(store._internal.db, capsuleId, documentId)).toMatchObject({
        phase: "extracted",
        pageCursor: PAGES.totalPages,
        extractedTextBytes: 0,
      });
      const unchanged = await nextRun(CONTENT, blank);
      const changed = await nextRun(`${CONTENT} changed`, blank);
      const forced = await nextRun(`${CONTENT} changed`, { ...blank, ...FORCED });
      const runs = [first, unchanged, changed, forced];
      expect(runs.map(({ atLine }) => atLine)).toEqual([[], [], [], []]);
    });

    it("is on record before a document fails because its retries are used up", async () => {
      await leaveCheckpoint(`retry_count = ${String(maxRetryCount)}, phase = 'extracting'`);
      const { log, atLine, atRead } = await nextRun(CONTENT);

      expect(atLine).toEqual([maxRetryCount + 1]);
      expect(atRead).toEqual([]);
      const decided = log.findIndex(({ op }) => op === RESUME);
      const failed = log.findIndex(({ op }) => op === "indexing.document.extraction-failed");
      expect(log[decided]?.extra).toMatchObject({
        decision: "exhausted",
        reason: "interrupted",
        resumed: false,
        retryCount: maxRetryCount + 1,
        maxRetryCount,
      });
      expect(failed).toBeGreaterThan(decided);
    });

    it("is absent when no earlier run left the document unfinished", async () => {
      const first = await nextRun(CONTENT);
      const changed = await nextRun(`${CONTENT} changed`);
      const forced = await nextRun(`${CONTENT} changed`, FORCED);
      const runs = [first, changed, forced];
      expect(runs.map(({ atRead }) => atRead.map(({ lines }) => lines))).toEqual([[0], [0], [0]]);
    });
  });

  it("fails a buffered extraction whose stored text row disappeared", async () => {
    const { db } = store._internal;
    db.exec(`
      CREATE TEMP TRIGGER lose_text AFTER INSERT ON extraction_checkpoints
      WHEN NEW.strategy = 'standard-buffer'
      BEGIN DELETE FROM document_texts WHERE document_id = NEW.document_id; END;
    `);
    const events = await drain(
      runIndexingJob(
        options("One stored passage.", {
          workspaceFs: memoryFs(ROOT, [
            { relativePath: "policy.csv", content: "name,days\nRefund,14\n" },
          ]),
          largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
        }),
      ),
    );
    expect(db.prepare("SELECT COUNT(*) AS n FROM document_texts").get()?.n).toBe(0);
    expect(events.find((event) => event.kind === "document-failed")).toMatchObject({
      error: { code: "CHUNKING_FAILED" },
    });
    expect(events.some((event) => event.kind === "document-embedded")).toBe(false);
  });

  it("refuses a table whose text disappears between chunking and embedding", async () => {
    const { db } = store._internal;
    let removed = false;
    const events = await drain(
      runIndexingJob(
        options("One stored passage.", {
          workspaceFs: memoryFs(ROOT, [
            { relativePath: "policy.csv", content: "name,days\nRefund,14\n" },
          ]),
          largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
          progress: (event) => {
            if (event.kind !== "document-chunked") return;
            removed = db.prepare("DELETE FROM document_texts").run().changes === 1;
          },
        }),
      ),
    );
    expect(removed).toBe(true);
    expect(events.some((event) => event.kind === "document-embedded")).toBe(false);
    expect(
      events.some((event) => event.kind === "document-failed" || event.kind === "job-failed"),
    ).toBe(true);
  });

  it("records no stored pages for a document that is read whole", async () => {
    const log: KnowledgeLogEvent[] = [];
    const logSink = { write: (event: KnowledgeLogEvent): void => void log.push(event) };
    const whole = { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY, logSink };
    await drain(runIndexingJob(options("A short note.", whole)));
    expect(selectExtractionCheckpoint(store._internal.db, capsuleId, documentId)?.strategy).toBe(
      "standard-buffer",
    );
    await drain(runIndexingJob(options("A short note.", whole)));

    const starts = log.filter((event) => event.op === "indexing.document.extraction-started");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.extra).not.toHaveProperty("storedPageCount");
    expect(starts[1]?.extra).not.toHaveProperty("retryCount");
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

  it("clears the retry count when a forced run ends with a handled write failure", async () => {
    const content = syntheticDoc(6, 12);
    store._internal.db.exec(
      "CREATE TRIGGER fail_third BEFORE INSERT ON vectors " +
        "WHEN (SELECT COUNT(*) FROM vectors) >= 2 BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const forced = { batchSize: 1, concurrency: 1, force: true };
    const retries: (number | undefined)[] = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const events = await drain(runIndexingJob(options(content, forced)));
      expect(events.some(({ kind }) => kind === "document-failed")).toBe(true);
      expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBe(2);
      retries.push(
        selectExtractionCheckpoint(store._internal.db, capsuleId, documentId)?.retryCount,
      );
    }
    expect(retries).toEqual([0, 0, 0]);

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

  it("does not commit a batch checkpoint if writing job progress fails", async () => {
    const { db } = store._internal;
    db.exec(`
      CREATE TEMP TRIGGER reject_progress BEFORE UPDATE OF resume_token ON indexing_jobs
      WHEN NEW.status = 'running' AND NEW.resume_token IS NOT NULL AND OLD.resume_token IS NULL
      BEGIN SELECT RAISE(ABORT, 'progress refused'); END;
    `);
    const events = await drain(runIndexingJob(options(syntheticDoc(6, 12), { batchSize: 1 })));
    expect(
      events.some((event) => event.kind === "document-failed" || event.kind === "job-failed"),
    ).toBe(true);
    expect(db.isTransaction).toBe(false);
    expect(selectExtractionCheckpoint(db, capsuleId, documentId)?.embeddedChunkCursor).toBe(0);
  });

  it("fails with a controlled checkpoint when the chunk count policy is exceeded", async () => {
    const content = syntheticDoc(6, 12);
    const logs: KnowledgeLogEvent[] = [];
    const logSink = {
      write: (event: KnowledgeLogEvent): void => {
        logs.push(event);
      },
    };
    const events = await drain(
      runIndexingJob(
        options(content, { logSink, largeDocumentPolicy: { ...policy(), maxChunkCount: 1 } }),
      ),
    );

    expect(logs.find((line) => line.op === "indexing.chunking.failed")?.extra).toMatchObject({
      policyRejection: true,
      policyReason: "chunk-count",
    });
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

  it("accounts for one planned batch when its first dispatch needs a retry", async () => {
    const happy = happyAdapter();
    let attempts = 0;
    const events = await drain(
      runIndexingJob(
        options(syntheticDoc(6, 12), {
          batchSize: 1,
          largeDocumentPolicy: { ...policy(), maxEmbeddingBatchCount: 1 },
          embedRetry: { maxRetries: 1, baseDelayMs: 1, sleep: () => Promise.resolve() },
          embeddingAdapter: {
            ...happy,
            request: async (request): Promise<OpenAIEmbeddingOutcome> => {
              if (!/^[A-Z]{12}$/u.test(request.input)) return happy.request(request);
              attempts += 1;
              if (attempts === 1) return { ok: false, kind: "rate-limited" };
              return happy.request(request);
            },
          },
        }),
      ),
    );
    expect(attempts).toBe(2);
    expect(countVectorsForDocument(store._internal.db, capsuleId, documentId)).toBe(1);
    expect(events.find((event) => event.kind === "document-failed")).toMatchObject({
      error: { code: "RESOURCE_POLICY_EXCEEDED" },
    });
  });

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

// FU-1219-06.1: any vector of a large document ended the outage streak, so a gateway that answered
// one request in a window of several and lost the rest was asked for every document of the pod.
describe("bounded large documents and the outage breaker", () => {
  const sevenLargeDocuments = memoryFs(
    ROOT,
    Array.from({ length: 7 }, (_, index) => ({
      relativePath: `big-${String(index)}.synthetic`,
      content: syntheticDoc(6, 12),
    })),
  );

  // `answers` decides by the position of a request within its document's first window of four.
  async function run(
    answers: (position: number) => boolean,
  ): Promise<{ readonly terminal: string | undefined; readonly streaks: readonly unknown[] }> {
    let asked = 0;
    const logs: KnowledgeLogEvent[] = [];
    const adapter = scriptedAdapter({
      responder: (req) => {
        const probe = req.input === "ping" || req.input.startsWith("Keiko embedding space probe");
        if (!probe) asked += 1;
        if (!probe && !answers((asked - 1) % 4)) return { ok: false, kind: "timeout" };
        const vector = deterministicVector(req.input, DEFAULT_EMBEDDING.vectorDimensions);
        return { ok: true, value: { vector, modelId: DEFAULT_EMBEDDING.modelId } };
      },
    });
    const events = await drain(
      runIndexingJob(
        options("", {
          workspaceFs: sevenLargeDocuments,
          embeddingAdapter: adapter,
          embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
          logSink: { write: (event) => logs.push(event) },
        }),
      ),
    );
    const terminal = events.at(-1);
    return {
      terminal: terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind,
      streaks: logs
        .filter((line) => line.op === "indexing.document.failed")
        .map((line) => line.extra?.consecutiveTransientEmbedFailures),
    };
  }

  it("counts a window that lost most of its passages as unanswered", async () => {
    const outcome = await run((position) => position === 0);
    expect(outcome.streaks).toEqual([1, 2, 3, 4, 5]);
    expect(outcome.terminal).toBe(EMBEDDING_GATEWAY_UNAVAILABLE_CODE);
  });

  it("does not give up on a gateway that answered most of every window", async () => {
    const outcome = await run((position) => position !== 3);
    expect(outcome.streaks).toEqual([0, 0, 0, 0, 0, 0, 0]);
    expect(outcome.terminal).toBe("EMBEDDING_ADAPTER_FAILED");
  });
});

// FU-1223-04.2: a large document on its first index has no previous version to return to, only its
// progress. An outage of a model says nothing about the passages it already has, so the next run goes
// on from them and extracts no page again.
describe("a large document whose first index a model interrupts", () => {
  const CONTENT = syntheticDoc(6, 12);
  const PASSAGE = /^[A-Z]{12}$/u;
  const SINGLE = {
    batchSize: 1,
    concurrency: 1,
    embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: (): Promise<void> => Promise.resolve() },
  } as const;
  type Refusal = Extract<OpenAIEmbeddingOutcome, { readonly ok: false }>;
  const OUTAGE: Refusal = { ok: false, kind: "transport" };

  /** Answers the first `answered` passages, then ends every later one with `failure`. */
  function interruptedAdapter(
    answered: number,
    failure: Refusal,
  ): { readonly adapter: OpenAIEmbeddingAdapter; readonly asked: string[] } {
    const asked: string[] = [];
    const happy = happyAdapter();
    const adapter: OpenAIEmbeddingAdapter = {
      ...happy,
      request: (request) => {
        if (!PASSAGE.test(request.input)) return happy.request(request);
        asked.push(request.input);
        return asked.length > answered ? Promise.resolve(failure) : happy.request(request);
      },
    };
    return { adapter, asked };
  }

  const stored = (): { readonly chunks: number; readonly vectors: number } => ({
    chunks: countChunksForDocument(store._internal.db, capsuleId, documentId),
    vectors: countVectorsForDocument(store._internal.db, capsuleId, documentId),
  });
  const checkpointNow = (): ReturnType<typeof selectExtractionCheckpoint> =>
    selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);

  /** Completes the document and returns the passages asked for and the page windows read. */
  async function complete(
    overrides: Partial<IndexingOptions> = {},
  ): Promise<{ readonly asked: number; readonly windows: number }> {
    const { adapter, asked } = interruptedAdapter(Number.POSITIVE_INFINITY, OUTAGE);
    const inner = syntheticProgressiveExtractor({
      totalPages: 6,
      pageChars: 12,
      pagesPerWindow: 2,
    });
    let windows = 0;
    const counting: ProgressiveExtractor = {
      ...inner,
      async *extractWindows(source, extraction): AsyncGenerator<ProgressiveExtractionWindow> {
        for await (const window of inner.extractWindows(source, extraction)) {
          windows += 1;
          yield window;
        }
      },
    };
    const events = await drain(
      runIndexingJob(
        options(CONTENT, {
          ...SINGLE,
          embeddingAdapter: adapter,
          progressiveExtractors: [counting],
          ...overrides,
        }),
      ),
    );
    expect(events.at(-1)?.kind).toBe("job-completed");
    expect(checkpointNow()).toMatchObject({ phase: "complete", terminalDiagnostics: [] });
    expect(stored().vectors).toBe(stored().chunks);
    return { asked: asked.length, windows };
  }

  it.each<readonly [string, Refusal]>([
    ["is not reached", OUTAGE],
    ["is overloaded", { ok: false, kind: "rate-limited" }],
    ["has an internal error", { ok: false, kind: "http-error", status: 503 }],
    ["refuses a passage", { ok: false, kind: "http-error", status: 400 }],
  ])("keeps the passages it has when the search model %s", async (_name, failure) => {
    const log: KnowledgeLogEvent[] = [];
    const events = await drain(
      runIndexingJob(
        options(CONTENT, {
          ...SINGLE,
          embeddingAdapter: interruptedAdapter(3, failure).adapter,
          logSink: { write: (event): void => void log.push(event) },
        }),
      ),
    );

    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(1);
    const { chunks, vectors } = stored();
    expect(vectors).toBe(3);
    expect(checkpointNow()).toMatchObject({
      phase: "failed",
      chunkCursor: chunks,
      embeddedChunkCursor: 3,
    });
    expect(listResumableDocuments(store, capsuleId)).toEqual([documentId]);
    const unfinished = getCapsule(store, capsuleId);
    expect(unfinished?.lifecycleState).toBe("error");
    expect(unfinished && capsuleCanAnswer(store, unfinished)).toBe(false);
    const job = log.find((event) => event.op === "indexing.job.started");
    expect(job?.correlationId).toBeTypeOf("string");
    expect(log.find((event) => event.op === "indexing.document.failed")).toMatchObject({
      correlationId: job?.correlationId,
      extra: { failureKind: "EMBEDDING_ADAPTER_FAILED", keptVectorCount: 3 },
    });

    expect(await complete()).toEqual({ asked: chunks - 3, windows: 0 });
    const ready = getCapsule(store, capsuleId);
    expect(ready && capsuleCanAnswer(store, ready)).toBe(true);
  });

  it("searches a complete document while a new document still has only resume vectors", async () => {
    const note = { relativePath: "guide.md", content: "Alpha knowledge guide." };
    await drain(runIndexingJob(options(CONTENT, { workspaceFs: memoryFs(ROOT, [note]) })));
    await drain(
      runIndexingJob(
        options(CONTENT, {
          ...SINGLE,
          workspaceFs: memoryFs(ROOT, [note, { relativePath: REL, content: CONTENT }]),
          embeddingAdapter: interruptedAdapter(3, OUTAGE).adapter,
        }),
      ),
    );
    expect(stored().vectors).toBe(3);
    const capsule = getCapsule(store, capsuleId);
    if (capsule === undefined) throw new Error("the pod was not stored");
    expect(capsuleCanAnswer(store, capsule)).toBe(true);

    const answer = await searchVectorsForScope(
      store,
      happyAdapter(),
      { capsuleIds: [capsuleId] },
      "Alpha knowledge guide",
      { topK: 10, centralEmbeddingModel: undefined },
    );

    expect(answer.references).not.toHaveLength(0);
    expect(answer.references.map((reference) => reference.citation.documentId)).not.toContain(
      documentId,
    );
    const exact = await searchVectorsForScope(
      store,
      happyAdapter(),
      { capsuleIds: [capsuleId] },
      `Where is "${CONTENT.slice(0, 12)}" used?`,
      { topK: 10, maxExactVectorScanRows: 1, centralEmbeddingModel: undefined },
    );
    expect(exact.references.map((reference) => reference.citation.documentId)).not.toContain(
      documentId,
    );
    expect(exact.diagnostics.denseCandidateCount).toBe(1);

    const builtIn = await searchVectorIndex(
      {
        store,
        capsule,
        queryVector: new Float32Array(DEFAULT_EMBEDDING.vectorDimensions).fill(1),
        candidateLimit: 10,
      },
      { mode: "usearch" },
    );
    expect(builtIn.diagnostics).toMatchObject({ provider: "usearch", status: "available" });
    expect(builtIn.candidates).toHaveLength(1);
  });

  it("becomes stale when removing the only source with a published index", async () => {
    const completedSource = "src-complete" as KnowledgeSourceId;
    addSourceToCapsule(store, capsuleId, {
      id: completedSource,
      displayName: "Complete source",
      tags: [],
      scope: folderScope(ROOT),
    });
    await drain(
      runIndexingJob(
        options(CONTENT, {
          sourceIds: [completedSource],
          workspaceFs: memoryFs(ROOT, [{ relativePath: "guide.md", content: "Published guide." }]),
        }),
      ),
    );
    await drain(
      runIndexingJob(
        options(CONTENT, {
          ...SINGLE,
          sourceIds: ["src-bounded" as KnowledgeSourceId],
          embeddingAdapter: interruptedAdapter(3, OUTAGE).adapter,
        }),
      ),
    );
    const ready = getCapsule(store, capsuleId);
    expect(ready?.lifecycleState).toBe("ready");
    expect(ready !== undefined && capsuleCanAnswer(store, ready)).toBe(true);
    expect(stored().vectors).toBe(3);

    removeSourceFromCapsule(store, capsuleId, completedSource);
    const remaining = getCapsule(store, capsuleId);
    expect(remaining?.lifecycleState).toBe("stale");
    expect(remaining !== undefined && capsuleCanAnswer(store, remaining)).toBe(false);
    expect(stored().vectors).toBe(3);
  });

  it.each([
    [
      "when the context model fails",
      policy().maxEmbeddingBatchCount,
      3,
      4,
      "CONTEXTUAL_RETRIEVAL_FAILED",
      1,
    ],
    ["when the embedding batch limit is reached", 1, 1, 1, "RESOURCE_POLICY_EXCEEDED", 1],
    ["when only two of four warm slots fit", 3, 3, 3, "RESOURCE_POLICY_EXCEEDED", 4],
  ] as const)(
    "keeps the passages it has %s",
    async (_case, maxEmbeddingBatchCount, vectors, calls, code, concurrency) => {
      let asked = 0;
      const failingContext: IndexingOptions["contextualRetrieval"] = {
        enabled: true,
        strict: true,
        modelId: "context-model",
        chatGateway: {
          chat: () => {
            asked += 1;
            return asked > vectors
              ? Promise.reject(new Error("gateway down"))
              : Promise.resolve({
                  modelId: "context-model",
                  content: "context",
                  finishReason: "stop",
                  toolCalls: [],
                  structuredOutput: null,
                  usage: {
                    requestId: "ctx",
                    promptTokens: 1,
                    completionTokens: 1,
                    latencyMs: 1,
                    costClass: "low",
                  },
                });
          },
        },
      };
      const events = await drain(
        runIndexingJob(
          options(CONTENT, {
            ...SINGLE,
            concurrency,
            contextualRetrieval: failingContext,
            largeDocumentPolicy: { ...policy(), maxEmbeddingBatchCount },
          }),
        ),
      );
      expect(events.find((event) => event.kind === "document-failed")).toMatchObject({
        error: { code },
      });
      expect(asked).toBe(calls);
      expect(stored().vectors).toBe(vectors);
      expect(listResumableDocuments(store, capsuleId)).toEqual([documentId]);
    },
  );

  // The bound on retries is for a document that brings each run down; an outage is not its fault.
  it("keeps them however many runs the outage lasts", async () => {
    const run = async (answered: number): Promise<void> => {
      const { adapter } = interruptedAdapter(answered, OUTAGE);
      await drain(runIndexingJob(options(CONTENT, { ...SINGLE, embeddingAdapter: adapter })));
    };
    await run(2);
    for (let attempt = 0; attempt <= policy().maxRetryCount + 1; attempt += 1) {
      await run(0);
      expect(stored().vectors).toBe(2);
    }
    expect(await complete()).toEqual({ asked: stored().chunks - 2, windows: 0 });
  });

  /** A run whose small documents trip the breaker right before the large document's turn. */
  async function stopBeforeLarge(
    overrides: Partial<IndexingOptions> = {},
  ): Promise<readonly IndexingEvent[]> {
    // Four failed calls of two documents each; the ninth document waits until the large one's turn.
    const small = Array.from({ length: 9 }, (_, index) => ({
      relativePath: `a-${String(index)}.txt`,
      content: `Text ${String(index)}.`,
    }));
    const probes = happyAdapter();
    return drain(
      runIndexingJob(
        options("", {
          ...SINGLE,
          batchSize: 2,
          largeDocumentPolicy: policy(),
          workspaceFs: memoryFs(ROOT, [...small, { relativePath: REL, content: CONTENT }]),
          embeddingAdapter: {
            ...probes,
            // The preflight is answered, so the outage starts with the first document.
            requestBatch: ({ inputs }) =>
              Promise.resolve(
                inputs.some((input) => input.startsWith("Text"))
                  ? OUTAGE
                  : {
                      ok: true,
                      value: inputs.map((input) => ({
                        vector: deterministicVector(input, DEFAULT_EMBEDDING.vectorDimensions),
                        modelId: DEFAULT_EMBEDDING.modelId,
                      })),
                    },
              ),
          },
          ...overrides,
        }),
      ),
    );
  }

  // The breaker can trip on the small documents before it: the large one is then not asked at all.
  it("keeps them when the outage of the documents before it stops the run", async () => {
    await drain(
      runIndexingJob(
        options(CONTENT, { ...SINGLE, embeddingAdapter: interruptedAdapter(3, OUTAGE).adapter }),
      ),
    );
    const events = await stopBeforeLarge();

    const terminal = events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
    expect(
      events.some((event) => event.kind === "document-failed" && event.relativePath === REL),
    ).toBe(true);
    expect(stored().vectors).toBe(3);
    expect(await complete()).toEqual({ asked: stored().chunks - 3, windows: 0 });
  });

  // Its pages were read in the very run the breaker stopped, so they are worth keeping as well.
  it("keeps the pages of a first index that the outage stops before its turn", async () => {
    const log: KnowledgeLogEvent[] = [];
    const events = await stopBeforeLarge({
      logSink: { write: (event): void => void log.push(event) },
    });

    const failed = events.filter((event) => event.kind === "document-failed");
    expect(failed.find((event) => event.relativePath === REL)?.error.code).toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
    const { chunks, vectors } = stored();
    expect(chunks).toBeGreaterThan(0);
    expect(vectors).toBe(0);
    expect(checkpointNow()).toMatchObject({
      phase: "failed",
      chunkCursor: chunks,
      embeddedChunkCursor: 0,
      retryCount: 0,
    });
    expect(listResumableDocuments(store, capsuleId)).toEqual([documentId]);
    const job = log.find((event) => event.op === "indexing.job.started");
    expect(job?.correlationId).toBeTypeOf("string");
    expect(log.filter((event) => event.op === "indexing.document.failed").at(-1)).toMatchObject({
      correlationId: job?.correlationId,
      extra: { failureKind: EMBEDDING_GATEWAY_UNAVAILABLE_CODE, keptVectorCount: 0 },
    });
    expect(log.filter((event) => event.op === "indexing.document.chunked").at(-1)).toMatchObject({
      correlationId: job?.correlationId,
      extra: { chunkCount: chunks },
    });

    expect(await complete()).toEqual({ asked: chunks, windows: 0 });
  });

  it("keeps the passages it cuts again under changed limits before the outage stops it", async () => {
    await drain(runIndexingJob(options(CONTENT, SINGLE)));
    // The store a run leaves that ended between the pages and their passages.
    const { db } = store._internal;
    db.prepare("DELETE FROM chunks WHERE document_id = ?").run(String(documentId));
    db.prepare("UPDATE extraction_checkpoints SET phase = 'extracted', chunk_cursor = 0").run();
    const changed = { largeDocumentPolicy: { ...policy(), maxChunkCount: 1_000 } };
    await stopBeforeLarge(changed);

    const { chunks } = stored();
    expect(checkpointNow()).toMatchObject({ phase: "failed", chunkCursor: chunks });
    expect(await complete(changed)).toEqual({ asked: chunks, windows: 0 });
  });

  it("fails a first index on its own limit when the stopped run cannot cut its pages", async () => {
    const events = await stopBeforeLarge({
      largeDocumentPolicy: { ...policy(), maxChunkCount: 1 },
    });

    const failed = events.filter((event) => event.kind === "document-failed");
    expect(failed.find((event) => event.relativePath === REL)?.error.code).toBe(
      "RESOURCE_POLICY_EXCEEDED",
    );
    expect(events.at(-1)?.kind).toBe("job-failed");
    expect(checkpointNow()).toMatchObject({ phase: "failed", chunkCursor: 0 });
    expect(listResumableDocuments(store, capsuleId)).toEqual([]);
  });

  // The new version is given up with the run, so cutting it would be work for nothing.
  it("returns a changed document to its previous version without cutting the new one", async () => {
    await drain(runIndexingJob(options(`${CONTENT} before`, SINGLE)));
    const before = stored();
    const log: KnowledgeLogEvent[] = [];
    await stopBeforeLarge({ logSink: { write: (event): void => void log.push(event) } });

    expect(before.vectors).toBeGreaterThan(0);
    expect(stored()).toEqual(before);
    const large = log.find((event) => event.op === "indexing.document.restored");
    expect(large?.extra?.documentIdDigest).toBeTypeOf("string");
    const ofLarge = log.filter(
      (event) => event.extra?.documentIdDigest === large?.extra?.documentIdDigest,
    );
    expect(ofLarge.map((event) => event.op)).toContain("indexing.document.failed");
    expect(ofLarge.map((event) => event.op)).not.toContain("indexing.document.chunked");
  });

  // A full rebuild gives up the unfinished index it replaces; one that the outage stops before the
  // document's turn still keeps the passages it cut, so the next run only has to embed them.
  it("keeps the passages of a forced run that the outage stops before the document's turn", async () => {
    const { adapter } = interruptedAdapter(3, OUTAGE);
    await drain(runIndexingJob(options(CONTENT, { ...SINGLE, embeddingAdapter: adapter })));
    await stopBeforeLarge({ force: true });

    const { chunks, vectors } = stored();
    expect(chunks).toBeGreaterThan(3);
    expect(vectors).toBe(0);
    expect(await complete()).toEqual({ asked: chunks, windows: 0 });
  });

  it("cuts nothing for a pod that moved to another model right before the document's turn", async () => {
    const move = store._internal.db.prepare(
      "UPDATE capsules SET embedding_model_id = 'embed-2' WHERE id = ?",
    );
    let failures = 0;
    const events = await stopBeforeLarge({
      logSink: {
        write: (event): void => {
          if (event.op === "indexing.document.failed") failures += 1;
          if (failures === 9) move.run(capsuleId);
        },
      },
    });

    expect(failures).toBe(9);
    expect(events.at(-1)?.kind).toBe("job-failed");
    expect(stored().chunks).toBe(0);
  });

  // Each run gets a fresh allowance of planned batches for the same document.
  it("gets on by the batch cap with every run and spends no retry", async () => {
    const capped = { largeDocumentPolicy: { ...policy(), maxEmbeddingBatchCount: 1 } };
    const runs = policy().maxRetryCount + 2;
    for (let run = 1; run <= runs; run += 1) {
      await drain(runIndexingJob(options(CONTENT, { ...SINGLE, ...capped })));
      expect(stored().vectors).toBe(run);
      expect(checkpointNow()).toMatchObject({ phase: "failed", retryCount: 0 });
      expect(listResumableDocuments(store, capsuleId)).toEqual([documentId]);
    }
  });

  it("ends the run when the pod moved to another model during the outage", async () => {
    const { adapter } = interruptedAdapter(3, OUTAGE);
    const move = store._internal.db.prepare(
      "UPDATE capsules SET embedding_model_id = 'embed-2' WHERE id = ?",
    );
    const events = await drain(
      runIndexingJob(
        options(CONTENT, {
          ...SINGLE,
          embeddingAdapter: {
            ...adapter,
            request: async (request) => {
              const outcome = await adapter.request(request);
              if (!outcome.ok) move.run(capsuleId);
              return outcome;
            },
          },
        }),
      ),
    );
    // What is stored now belongs to the change, so this run marks no document and removes nothing.
    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: "INCOMPATIBLE_EMBEDDING_IDENTITY" },
    });
    expect(events.some((event) => event.kind === "document-failed")).toBe(false);
    expect(stored().vectors).toBe(3);
  });

  it("names no kept vectors when the document returns to its previous version", async () => {
    await drain(runIndexingJob(options(CONTENT, SINGLE)));
    const log: KnowledgeLogEvent[] = [];
    await drain(
      runIndexingJob(
        options(CONTENT, {
          ...SINGLE,
          force: true,
          embeddingAdapter: interruptedAdapter(3, OUTAGE).adapter,
          logSink: { write: (event): void => void log.push(event) },
        }),
      ),
    );
    expect(stored().vectors).toBe(stored().chunks);
    expect(log.some((event) => event.op === "indexing.document.restored")).toBe(true);
    const failed = log.find((event) => event.op === "indexing.document.failed");
    expect(failed?.extra).toMatchObject({ failureClass: "transient" });
    expect(failed?.extra).not.toHaveProperty("keptVectorCount");
  });

  // Vectors of a model that no longer answers as the pod's own cannot be trusted.
  it("drops them when the search model turns out to be another one", async () => {
    const happy = happyAdapter();
    let asked = 0;
    await drain(
      runIndexingJob(
        options(CONTENT, {
          ...SINGLE,
          embeddingAdapter: {
            ...happy,
            request: (request) => {
              if (PASSAGE.test(request.input)) asked += 1;
              return asked > 3
                ? Promise.resolve({
                    ok: true,
                    value: {
                      vector: deterministicVector(
                        request.input,
                        DEFAULT_EMBEDDING.vectorDimensions + 1,
                      ),
                      modelId: DEFAULT_EMBEDDING.modelId,
                    },
                  })
                : happy.request(request);
            },
          },
        }),
      ),
    );
    expect(stored().vectors).toBe(0);
  });
});

// One window that takes too long ends the reading, and the pages read until then are embedded. A run
// stopped after that goes on with the pages that are left, so it needs what the windows had learned.
describe("a partly read large document stopped after its pages were read", () => {
  const CONTENT = syntheticDoc(7, 12);
  const HEADER = "Manual header";
  const PER_WINDOW = { ...policy(), extractionWindowPages: 3 };

  /** A header on pages 1 to 3 and 7: the pages around the resume point do not show it. */
  function returningHeaderDoc(): PdfDocumentLike {
    const item = (str: string, y: number): PdfTextContentChunk["items"][number] => ({
      str,
      transform: [10, 0, 0, 10, 50, y],
      width: str.length * 5,
      height: 10,
    });
    return {
      numPages: 7,
      getPage: (page) =>
        Promise.resolve({
          streamTextContent: () =>
            new ReadableStream<PdfTextContentChunk>({
              start(stream): void {
                const body = [700, 685, 670, 655].map((y) =>
                  item(`Page ${String(page)} line ${String(y)}`, y),
                );
                const header = page <= 3 || page === 7 ? [item(HEADER, 780)] : [];
                stream.enqueue({ items: [...header, ...body] });
                stream.close();
              },
            }),
        }),
    };
  }

  function pdfExtractor(): ProgressiveExtractor {
    return {
      ...createProgressivePdfExtractor({
        loadDocument: () => Promise.resolve(returningHeaderDoc()),
      }),
      matches: ({ extension }) => extension === "synthetic",
    };
  }

  /** The window with page 7 arrives after the wall-clock bound. */
  function lateLastWindow(): ProgressiveExtractor {
    const inner = pdfExtractor();
    return {
      ...inner,
      extractWindows: async function* (...args): AsyncIterable<ProgressiveExtractionWindow> {
        const clock = vi.spyOn(Date, "now");
        try {
          for await (const window of inner.extractWindows(...args)) {
            if (window.lastPageNumber === 7) {
              clock.mockReturnValue(Date.now() + PER_WINDOW.maxWallClockMs + 1);
            }
            yield window;
          }
        } finally {
          clock.mockRestore();
        }
      },
    };
  }

  function index(overrides: Partial<IndexingOptions> = {}): Promise<readonly IndexingEvent[]> {
    return drain(
      runIndexingJob(
        options(CONTENT, {
          batchSize: 1,
          concurrency: 1,
          largeDocumentPolicy: PER_WINDOW,
          progressiveExtractors: [pdfExtractor()],
          embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
          ...overrides,
        }),
      ),
    );
  }

  /** Reads six of the seven pages in time and embeds them. */
  function indexUntilLate(overrides: Partial<IndexingOptions>): Promise<readonly IndexingEvent[]> {
    return index({ progressiveExtractors: [lateLastWindow()], ...overrides });
  }

  /** Runs `then` in place of the answer for the second passage of the document. */
  function atSecondPassage(
    then: (answer: () => Promise<OpenAIEmbeddingOutcome>) => Promise<OpenAIEmbeddingOutcome>,
  ): OpenAIEmbeddingAdapter {
    const happy = happyAdapter();
    let asked = 0;
    return {
      ...happy,
      request: (request): Promise<OpenAIEmbeddingOutcome> => {
        if (request.input.includes("line 700")) asked += 1;
        return asked === 2 ? then(() => happy.request(request)) : happy.request(request);
      },
    };
  }

  const checkpointNow = (): ReturnType<typeof selectExtractionCheckpoint> =>
    selectExtractionCheckpoint(store._internal.db, capsuleId, documentId);
  const storedText = (): string | undefined => {
    const { db, contentCipher } = store._internal;
    return readDocumentTextRange(db, contentCipher, capsuleId, documentId, 0, 100_000)?.text;
  };

  // Each runs until it is stopped and says in which phase that leaves the document.
  const stops: readonly (readonly [string, string, () => Promise<unknown>])[] = [
    [
      "a stop while its passages are embedded",
      "cancelled",
      (): Promise<unknown> => {
        const controller = new AbortController();
        const embeddingAdapter = atSecondPassage((answer) => {
          controller.abort();
          return answer();
        });
        return indexUntilLate({ embeddingAdapter, signal: controller.signal });
      },
    ],
    [
      "a stop before its passages are cut",
      "cancelled",
      async (): Promise<void> => {
        const controller = new AbortController();
        const run = runIndexingJob(
          options(CONTENT, {
            largeDocumentPolicy: PER_WINDOW,
            progressiveExtractors: [lateLastWindow()],
            signal: controller.signal,
          }),
        );
        for await (const event of run) {
          if (event.kind === "document-extracted") controller.abort();
        }
      },
    ],
    [
      "an outage of the search model",
      "failed",
      (): Promise<unknown> =>
        indexUntilLate({
          embeddingAdapter: atSecondPassage(() =>
            Promise.resolve({ ok: false, kind: "transport" }),
          ),
        }),
    ],
    [
      "an internal error while its passages are embedded",
      "embedding",
      (): Promise<unknown> =>
        indexUntilLate({
          embeddingAdapter: atSecondPassage(() => Promise.reject(new Error("internal"))),
        }),
    ],
  ];

  it.each(stops)(
    "ends with the text of an uninterrupted run after %s",
    async (_name, phase, stop) => {
      await index();
      const whole = storedText();
      expect(whole).toContain("Page 7 line 700");
      expect(whole).not.toContain(HEADER);
      deleteDocumentRow(store._internal.db, capsuleId, documentId);
      expect(storedText()).toBeUndefined();

      await stop();
      expect(checkpointNow()).toMatchObject({ phase, pageCursor: 6, totalPages: 7 });
      expect(storedText()).not.toContain("Page 7");

      const log: KnowledgeLogEvent[] = [];
      await index({ logSink: { write: (event): void => void log.push(event) } });
      expect(checkpointNow()).toMatchObject({ phase: "complete", pageCursor: 7 });
      expect(storedText()).toBe(whole);
      const job = log.find((event) => event.op === "indexing.job.started");
      expect(job?.correlationId).toBeTypeOf("string");
      expect(
        log.find((event) => event.op === "indexing.document.extraction-started"),
      ).toMatchObject({
        correlationId: job?.correlationId,
        extra: { storedPageCount: 6, learnedFurnitureCount: 1 },
      });
    },
  );

  // Zero would say that nothing was learned; the missing count is the evidence.
  it("records no count of learned lines when they cannot be read", async () => {
    await index();
    store._internal.db.exec("UPDATE extraction_checkpoints SET learned_furniture_json = '[1]'");

    const log: KnowledgeLogEvent[] = [];
    await index({ logSink: { write: (event): void => void log.push(event) } });
    const started = log.find((event) => event.op === "indexing.document.extraction-started");
    expect(started?.extra).toMatchObject({ storedPageCount: 7 });
    expect(started?.extra).not.toHaveProperty("learnedFurnitureCount");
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
