// Cross-document embedding batches (#4780): many short documents share one embedding call, order
// and per-document outcomes stay as before, and a document that cannot be embedded fails alone.

import { runningDocumentName } from "./active-runs.js";
import { describe, expect, it } from "vitest";

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  OpenAIEmbeddingAdapter,
  OpenAIEmbeddingBatchOutcome,
  OpenAIEmbeddingOutcome,
} from "@oscharko-dev/keiko-model-gateway";

import { createCapsule } from "../capsule-lifecycle.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { documentIdFor } from "../discovery/types.js";
import type { KnowledgeLogEvent, KnowledgeLogSink } from "../knowledge-log.js";
import { createDefaultParserRegistry } from "../parsers/index.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { deterministicVector } from "./_support.js";
import { BATCH_TOKEN_CAP } from "./embedding-batcher.js";
import { selectJobById } from "./job-persist.js";
import { EMBEDDING_GATEWAY_UNAVAILABLE_CODE, runIndexingJob } from "./orchestrator.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";
import { countVectorsForCapsule, countVectorsForDocument } from "./vector-persist.js";

const ROOT = "/srv/cross-document";
const CAPSULE_ID = "cap-cross" as KnowledgeCapsuleId;
const SOURCE_ID = "src-cross" as KnowledgeSourceId;

function idOf(relativePath: string): string {
  return documentIdFor({ capsuleId: CAPSULE_ID, sourceId: SOURCE_ID, relativePath });
}
const POISON = "POISONED-INPUT";

interface Recorded {
  readonly adapter: OpenAIEmbeddingAdapter;
  /** Input counts of every embedding call, probes excluded. */
  readonly calls: number[];
}

function isProbe(input: string): boolean {
  return input === "ping" || input.startsWith("Keiko embedding space probe:");
}

function vectorFor(input: string): { readonly vector: Float32Array; readonly modelId: string } {
  return {
    vector: deterministicVector(input, DEFAULT_EMBEDDING.vectorDimensions),
    modelId: DEFAULT_EMBEDDING.modelId,
  };
}

// `failBatch` decides how a call that carries the given inputs fails; undefined answers it.
function recordingAdapter(
  failBatch: (inputs: readonly string[]) => OpenAIEmbeddingBatchOutcome | undefined = () =>
    undefined,
): Recorded {
  const calls: number[] = [];
  const adapter: OpenAIEmbeddingAdapter = {
    endpoint: "https://example.test/v1",
    apiKey: ["sk-", "test"].join(""),
    request: (req): Promise<OpenAIEmbeddingOutcome> => {
      if (!isProbe(req.input)) calls.push(1);
      const failed = isProbe(req.input) ? undefined : failBatch([req.input]);
      if (failed !== undefined && !failed.ok) return Promise.resolve(failed);
      return Promise.resolve({ ok: true, value: vectorFor(req.input) });
    },
    requestBatch: (req): Promise<OpenAIEmbeddingBatchOutcome> => {
      if (!req.inputs.every(isProbe)) calls.push(req.inputs.length);
      const failed = req.inputs.every(isProbe) ? undefined : failBatch(req.inputs);
      if (failed !== undefined) return Promise.resolve(failed);
      return Promise.resolve({ ok: true, value: req.inputs.map(vectorFor) });
    },
  };
  return { adapter, calls };
}

interface Run {
  readonly events: readonly IndexingEvent[];
  readonly logs: readonly KnowledgeLogEvent[];
  readonly vectorCount: number;
  readonly vectorsOf: (relativePath: string) => number;
  readonly statuses: readonly string[];
  readonly progressWrites: number;
  readonly failedInJobRow: number;
}

interface RunShape {
  readonly rejectProgress?: boolean;
  /** Files indexed by a complete earlier run of the same pod. */
  readonly previous?: Readonly<Record<string, string>>;
  /** Closes the iterator right after the first event this returns true for. */
  readonly closeAfter?: (event: IndexingEvent) => boolean;
}

async function collect(
  stream: ReturnType<typeof runIndexingJob>,
  closeAfter: (event: IndexingEvent) => boolean = () => false,
): Promise<readonly IndexingEvent[]> {
  const events: IndexingEvent[] = [];
  for await (const event of stream) {
    events.push(event);
    if (closeAfter(event)) break;
  }
  return events;
}

async function indexFiles(
  files: Readonly<Record<string, string>>,
  adapter: OpenAIEmbeddingAdapter,
  overrides: Partial<IndexingOptions> = {},
  shape: RunShape = {},
): Promise<Run> {
  const { store, cleanup } = freshStore();
  const capsuleId = CAPSULE_ID;
  createCapsule(
    store,
    sampleCapsuleInput({
      id: capsuleId,
      embeddingModelIdentity: DEFAULT_EMBEDDING,
      modelUsePolicy: standardPodModelUsePolicy(),
    }),
  );
  addSourceToCapsule(store, capsuleId, {
    id: SOURCE_ID,
    displayName: "cross",
    tags: [],
    scope: folderScope(ROOT, { recursive: true }),
  });
  const logs: KnowledgeLogEvent[] = [];
  const logSink: KnowledgeLogSink = { write: (event) => logs.push(event) };
  const jobFor = (contents: Readonly<Record<string, string>>): ReturnType<typeof runIndexingJob> =>
    runIndexingJob({
      capsuleId,
      parserRegistry: createDefaultParserRegistry(),
      workspaceFs: memoryFs(
        ROOT,
        Object.entries(contents).map(([relativePath, content]) => ({ relativePath, content })),
      ),
      embeddingAdapter: adapter,
      store,
      logSink,
      embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
      ...overrides,
    });
  try {
    if (shape.previous !== undefined) await collect(jobFor(shape.previous));
    store._internal.db.exec(`
      CREATE TEMP TABLE progress_writes (n INTEGER);
      CREATE TEMP TRIGGER count_progress AFTER UPDATE OF processed_documents ON indexing_jobs
      WHEN NEW.processed_documents > 0 AND NEW.status = 'running'
      BEGIN INSERT INTO progress_writes VALUES (NEW.processed_documents); END;
    `);
    if (shape.rejectProgress === true) {
      store._internal.db.exec(`
        CREATE TEMP TRIGGER reject_progress AFTER UPDATE OF processed_documents ON indexing_jobs
        WHEN NEW.processed_documents > 0 AND NEW.status = 'running'
        BEGIN SELECT RAISE(ABORT, 'progress refused'); END;
      `);
    }
    const events = await collect(jobFor(files), shape.closeAfter);
    const db = store._internal.db;
    const vectorsByPath = new Map(
      Object.keys(files).map((relativePath) => [
        relativePath,
        countVectorsForDocument(
          db,
          capsuleId,
          documentIdFor({ capsuleId, sourceId: SOURCE_ID, relativePath }),
        ),
      ]),
    );
    const jobId = events.find((event) => event.kind === "job-started")?.jobId;
    const jobRow = jobId === undefined ? undefined : selectJobById(db, jobId);
    return {
      statuses: db
        .prepare("SELECT status FROM documents ORDER BY id")
        .all()
        .map((row) => String(row.status)),
      progressWrites: Number(db.prepare("SELECT COUNT(*) AS n FROM progress_writes").get()?.n),
      failedInJobRow: jobRow?.failed_documents ?? -1,
      events,
      logs,
      vectorCount: countVectorsForCapsule(db, capsuleId),
      vectorsOf: (relativePath) => vectorsByPath.get(relativePath) ?? 0,
    };
  } finally {
    cleanup();
  }
}

function shortFiles(count: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i += 1) {
    files[`doc-${String(i).padStart(3, "0")}.txt`] = `Short abstract number ${String(i)}.`;
  }
  return files;
}

function embeddedIds(events: readonly IndexingEvent[]): readonly string[] {
  return events.flatMap((event) => (event.kind === "document-embedded" ? [event.documentId] : []));
}

function startedLines(logs: readonly KnowledgeLogEvent[]): readonly KnowledgeLogEvent[] {
  return logs.filter((event) => event.op === "indexing.document.embedding-started");
}

describe("runIndexingJob — cross-document embedding batches (#4780)", () => {
  it("reports a later skip before a waiting document finishes", async () => {
    const run = await indexFiles(
      { "a.txt": "New content.", "b.txt": "Unchanged." },
      recordingAdapter().adapter,
      { batchSize: 8 },
      { previous: { "b.txt": "Unchanged." } },
    );
    const settled = run.events.filter((event) =>
      ["document-skipped", "document-embedded"].includes(event.kind),
    );
    expect(settled).toMatchObject([
      { kind: "document-skipped", documentId: idOf("b.txt") },
      { kind: "document-embedded", documentId: idOf("a.txt") },
    ]);
  });

  it("writes the settled group once before reporting its first member", async () => {
    const run = await indexFiles(
      shortFiles(5),
      recordingAdapter().adapter,
      { batchSize: 4 },
      {
        closeAfter: (event) => event.kind === "document-embedded",
      },
    );
    expect(run.progressWrites).toBe(1);
    expect(run.vectorCount).toBe(4);
  });

  it("keeps a published group when its subsequent progress write fails", async () => {
    const run = await indexFiles(
      shortFiles(2),
      recordingAdapter().adapter,
      {},
      {
        rejectProgress: true,
      },
    );
    expect(run.events.at(-1)?.kind).toBe("job-failed");
    expect(run.vectorCount).toBe(2);
    expect(run.statuses).toEqual(["extracted", "extracted"]);
    expect(run.logs.some((line) => line.op === "indexing.document.restored")).toBe(false);
  });

  it("names the first file of a shared call until the call's files are finished", async () => {
    const named: (string | undefined)[] = [];
    const recorded = recordingAdapter(() => {
      named.push(runningDocumentName(CAPSULE_ID));
      return undefined;
    });
    await indexFiles(shortFiles(6), recorded.adapter, { batchSize: 4 });

    const first = Object.keys(shortFiles(6));
    expect(named.filter((name) => name !== undefined)).toEqual([first[0], first[4]]);
    expect(runningDocumentName(CAPSULE_ID)).toBeUndefined();
  });

  it("embeds many short documents in shared calls and keeps their order", async () => {
    const files = shortFiles(10);
    const recorded = recordingAdapter();
    const run = await indexFiles(files, recorded.adapter, { batchSize: 4 });

    // 10 one-chunk documents at a batch of 4: calls of 4, 4 and 2, never one per document.
    expect(recorded.calls).toEqual([4, 4, 2]);
    expect(run.vectorCount).toBe(10);
    expect(run.logs.some((line) => line.op === "indexing.embedding.abandoned")).toBe(false);
    expect(run.statuses).toEqual(Array.from({ length: 10 }, () => "extracted"));
    for (const path of Object.keys(files)) expect(run.vectorsOf(path)).toBe(1);
    expect(embeddedIds(run.events)).toEqual(Object.keys(files).sort().map(idOf));
    const flushed = startedLines(run.logs);
    expect(flushed).toHaveLength(10);
    const receipts = run.logs.filter((line) => line.op === "indexing.embedding.flush");
    expect(receipts).toHaveLength(2);
    expect(receipts.map((line) => line.extra?.flushId)).toEqual([1, 2]);
    expect(receipts[0]?.durationMs).toEqual(expect.any(Number));
    const batches = run.logs.filter((line) => line.op === "embedding.batch.completed");
    expect(batches.map((line) => line.extra?.flushId)).toEqual([1, 2]);
    expect(receipts[0]?.extra).toMatchObject({
      flushDocumentCount: 4,
      flushChunkCount: 4,
      retryCount: 0,
    });
    expect(flushed.map((line) => line.extra?.flushId)).toEqual([1, 1, 1, 1, 2, 2, 2, 2, 2, 2]);
    expect(flushed[0]?.extra).toMatchObject({
      chunkCount: 1,
      flushDocumentCount: 4,
      flushChunkCount: 4,
      isolationRetry: false,
    });
    expect(JSON.stringify(run.logs)).not.toContain("Short abstract");
  });

  it.each(["PDF", "png"])(
    "settles waiting documents before a slow %s extraction",
    async (suffix) => {
      const slow = `scan.${suffix}`;
      const recorded = recordingAdapter();
      const run = await indexFiles({ ...shortFiles(2), [slow]: "scan" }, recorded.adapter);
      const discovery = run.events.findIndex(
        (event) => event.kind === "document-discovered" && event.relativePath === slow,
      );
      expect(discovery).toBeGreaterThan(0);
      expect(embeddedIds(run.events.slice(0, discovery))).toEqual(
        Object.keys(shortFiles(2)).map(idOf),
      );
      expect(startedLines(run.logs)[0]?.extra).toMatchObject({ flushDocumentCount: 2 });
    },
  );

  it("never puts more than the batch size into one call", async () => {
    const recorded = recordingAdapter();
    await indexFiles(shortFiles(7), recorded.adapter, { batchSize: 3 });
    expect(Math.max(...recorded.calls)).toBeLessThanOrEqual(3);
    expect(recorded.calls.reduce((sum, size) => sum + size, 0)).toBe(7);
  });

  // #4780: a flush handed the batcher one request's worth of chunks, so with four in-flight
  // slots only one request was ever open. Hosted embedders answer full parallel requests several
  // times faster than one at a time. The first call goes alone; once the gateway answered, a
  // window fills every slot.
  it("keeps one full request in flight for every concurrency slot", async () => {
    const recorded = recordingAdapter();
    let open = 0;
    let mostOpen = 0;
    const adapter: OpenAIEmbeddingAdapter = {
      ...recorded.adapter,
      requestBatch: async (req): Promise<OpenAIEmbeddingBatchOutcome> => {
        open += 1;
        mostOpen = Math.max(mostOpen, open);
        // Answer on a later turn, so requests issued together overlap.
        await new Promise<void>((resolve) => setImmediate(resolve));
        open -= 1;
        return recorded.adapter.requestBatch?.(req) ?? { ok: false, kind: "transport" };
      },
    };
    const files = shortFiles(20);
    const run = await indexFiles(files, adapter, { batchSize: 4, concurrency: 4 });

    expect(run.vectorCount).toBe(20);
    expect(recorded.calls).toEqual([4, 4, 4, 4, 4]);
    expect(embeddedIds(run.events)).toEqual(Object.keys(files).sort().map(idOf));
    expect(mostOpen).toBe(4);
  });

  it("goes back to one request at a time once a full window is left unanswered", async () => {
    let answered = 0;
    const recorded = recordingAdapter(() => {
      answered += 1;
      // The first call is answered; every later one times out, as a gateway that dies mid-run.
      return answered === 1 ? undefined : { ok: false, kind: "timeout" };
    });
    const run = await indexFiles(shortFiles(40), recorded.adapter, {
      batchSize: 2,
      concurrency: 4,
    });

    // One answer, four failed requests in one window, then the fifth failure trips the breaker.
    expect(recorded.calls).toEqual([2, 2, 2, 2, 2, 2]);
    expect(run.failedInJobRow).toBe(10);
    const terminal = run.events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
  });

  it("embeds a long document in full requests across every concurrency slot", async () => {
    const recorded = recordingAdapter();
    let open = 0;
    let mostOpen = 0;
    const adapter: OpenAIEmbeddingAdapter = {
      ...recorded.adapter,
      requestBatch: async (req): Promise<OpenAIEmbeddingBatchOutcome> => {
        open += 1;
        mostOpen = Math.max(mostOpen, open);
        await new Promise<void>((resolve) => setImmediate(resolve));
        open -= 1;
        return recorded.adapter.requestBatch?.(req) ?? { ok: false, kind: "transport" };
      },
    };
    // Distinct paragraphs, so no two chunks share one embedding input.
    const long = Array.from(
      { length: 2400 },
      (_, i) => `Paragraph ${String(i)} with several words in it.`,
    ).join("\n\n");
    const run = await indexFiles({ "a-long.txt": long }, adapter, { batchSize: 4, concurrency: 4 });

    expect(run.vectorsOf("a-long.txt")).toBeGreaterThan(20);
    expect(Math.max(...recorded.calls)).toBeLessThanOrEqual(4);
    expect(mostOpen).toBe(4);
  });

  it("embeds a document larger than the batch on its own, as before", async () => {
    const recorded = recordingAdapter();
    const long = "Paragraph with several words in it.\n\n".repeat(400);
    const run = await indexFiles(
      { "a-long.txt": long, "b-short.txt": "One line." },
      recorded.adapter,
      {
        batchSize: 4,
      },
    );
    const longLine = startedLines(run.logs)[0];
    expect(longLine?.extra?.flushDocumentCount).toBeUndefined();
    expect(run.vectorsOf("a-long.txt")).toBeGreaterThan(4);
    expect(run.vectorsOf("b-short.txt")).toBe(1);
  });

  it("isolates a single refusal logarithmically and keeps both clean subtrees", async () => {
    const recorded = recordingAdapter((inputs) =>
      inputs.some((input) => input.includes(POISON))
        ? { ok: false, kind: "invalid-response" }
        : undefined,
    );
    const run = await indexFiles({ ...shortFiles(15), "z.txt": POISON }, recorded.adapter, {
      batchSize: 16,
    });
    expect(recorded.calls).toEqual([16, 8, 8, 4, 4, 2, 2, 1, 1]);
    expect(run.events.filter((event) => event.kind === "document-failed")).toHaveLength(1);
    expect(run.vectorCount).toBe(15);
    expect(run.vectorsOf("z.txt")).toBe(0);
  });

  it("fails only the document whose input is refused and stores the others", async () => {
    const files = { ...shortFiles(3), "doc-poison.txt": `${POISON} abstract.` };
    // A deterministic refusal of every call that carries the poisoned input.
    const recorded = recordingAdapter((inputs) =>
      inputs.some((input) => input.includes(POISON))
        ? { ok: false, kind: "invalid-response" }
        : undefined,
    );
    const run = await indexFiles(files, recorded.adapter, { batchSize: 8 });

    const failed = run.events.filter((event) => event.kind === "document-failed");
    expect(failed).toHaveLength(1);
    expect(run.vectorsOf("doc-poison.txt")).toBe(0);
    for (const path of Object.keys(shortFiles(3))) expect(run.vectorsOf(path)).toBe(1);
    // The clean half succeeds together. Only the rejected pair needs singleton calls.
    expect(recorded.calls).toEqual([4, 2, 2, 1, 1]);
    const retried = startedLines(run.logs).filter((line) => line.extra?.isolationRetry === true);
    const flush = run.logs.find((line) => line.op === "indexing.embedding.flush");
    expect(flush?.extra).toMatchObject({ flushId: 1, retryCount: 4 });
    expect(retried).toHaveLength(6);
  });

  it("stops both halves once one retry proves the embedding identity wrong", async () => {
    const calls: number[] = [];
    // Shared calls are refused deterministically. Each single-input call then answers in a
    // different vector space, which no further retry of this run can repair.
    const drifted = DEFAULT_EMBEDDING.vectorDimensions + 1;
    const adapter: OpenAIEmbeddingAdapter = {
      ...recordingAdapter().adapter,
      request: (req): Promise<OpenAIEmbeddingOutcome> => {
        if (isProbe(req.input)) return Promise.resolve({ ok: true, value: vectorFor(req.input) });
        calls.push(1);
        const vector = deterministicVector(req.input, drifted);
        return Promise.resolve({ ok: true, value: { vector, modelId: DEFAULT_EMBEDDING.modelId } });
      },
      requestBatch: (req): Promise<OpenAIEmbeddingBatchOutcome> => {
        if (req.inputs.every(isProbe)) {
          return Promise.resolve({ ok: true, value: req.inputs.map(vectorFor) });
        }
        calls.push(req.inputs.length);
        if (req.inputs.length > 1) return Promise.resolve({ ok: false, kind: "invalid-response" });
        const value = req.inputs.map((input) => ({
          vector: deterministicVector(input, drifted),
          modelId: DEFAULT_EMBEDDING.modelId,
        }));
        return Promise.resolve({ ok: true, value });
      },
    };
    const run = await indexFiles(shortFiles(4), adapter, { batchSize: 8 });
    expect(calls).toEqual([4, 2, 1]);
    expect(run.vectorCount).toBe(0);
    const retried = startedLines(run.logs).filter((line) => line.extra?.isolationRetry === true);
    expect(retried).toHaveLength(3);
  });

  it.each(["b-long.txt", "b-scan.pdf"])(
    "stops work on %s after embedding identity drift",
    async (next) => {
      const calls: string[] = [];
      const drifted = DEFAULT_EMBEDDING.vectorDimensions + 1;
      const answer = (
        input: string,
      ): { readonly vector: Float32Array; readonly modelId: string } =>
        input.includes("DRIFT")
          ? { vector: deterministicVector(input, drifted), modelId: DEFAULT_EMBEDDING.modelId }
          : vectorFor(input);
      const adapter: OpenAIEmbeddingAdapter = {
        ...recordingAdapter().adapter,
        request: (req): Promise<OpenAIEmbeddingOutcome> => {
          if (!isProbe(req.input)) calls.push(req.input.includes("DRIFT") ? "drift" : "other");
          return Promise.resolve({ ok: true, value: answer(req.input) });
        },
        requestBatch: (req): Promise<OpenAIEmbeddingBatchOutcome> => {
          if (!req.inputs.every(isProbe)) {
            calls.push(req.inputs.some((input) => input.includes("DRIFT")) ? "drift" : "other");
          }
          return Promise.resolve({ ok: true, value: req.inputs.map(answer) });
        },
      };
      const long = "Paragraph with several words in it.\n\n".repeat(400);
      // A one-chunk document and a document larger than one batch form two flush groups.
      const run = await indexFiles({ "a-short.txt": "DRIFT line.", [next]: long }, adapter, {
        batchSize: 4,
      });
      expect(calls).toEqual(["drift"]);
      expect(run.vectorsOf("a-short.txt")).toBe(0);
      expect(run.vectorsOf(next)).toBe(0);
      if (next.endsWith(".pdf")) {
        expect(run.events).not.toContainEqual(
          expect.objectContaining({ kind: "document-discovered", relativePath: next }),
        );
        expect(
          run.logs.filter((event) => event.op === "indexing.document.extraction-started"),
        ).toHaveLength(1);
      }
      const terminal = run.events.at(-1);
      expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
        "INCOMPATIBLE_EMBEDDING_IDENTITY",
      );
    },
  );

  it("gives a waiting document its stored vectors back when the consumer closes the run", async () => {
    const recorded = recordingAdapter();
    const run = await indexFiles(
      { "a.txt": "Changed text of the first document.", "b.txt": "Second document." },
      recorded.adapter,
      { batchSize: 8 },
      {
        previous: { "a.txt": "Original text of the first document." },
        // a.txt is chunked and waits for its shared flush when b.txt is discovered.
        closeAfter: (event) =>
          event.kind === "document-discovered" && event.relativePath === "b.txt",
      },
    );
    expect(run.events.some((event) => event.kind === "document-embedded")).toBe(false);
    expect(run.vectorsOf("a.txt")).toBe(1);
  });

  it("fails every incomplete document of a transient outage without retrying them alone", async () => {
    const recorded = recordingAdapter(() => ({ ok: false, kind: "timeout" }));
    const run = await indexFiles(shortFiles(3), recorded.adapter, { batchSize: 8 });
    const failed = run.events.filter((event) => event.kind === "document-failed");
    expect(failed).toHaveLength(3);
    expect(recorded.calls).toEqual([3]);
    expect(startedLines(run.logs).some((line) => line.extra?.isolationRetry === true)).toBe(false);
  });

  it("honours cancellation between a partly stored transient flush and settlement", async () => {
    const controller = new AbortController();
    const recorded = recordingAdapter((inputs) =>
      inputs.some((input) => input.includes("LOST")) ? { ok: false, kind: "timeout" } : undefined,
    );
    const run = await indexFiles(
      { ...shortFiles(4), "x.txt": "LOST.", "y.txt": "LOST too." },
      recorded.adapter,
      {
        batchSize: 2,
        concurrency: 2,
        signal: controller.signal,
        logSink: {
          write: (line) => {
            if (line.op === "embedding.batch.completed" && recorded.calls.length === 3)
              controller.abort();
          },
        },
      },
    );
    expect(controller.signal.aborted).toBe(true);
    expect(recorded.calls).toEqual([2, 2, 2]);
    expect(run.events.at(-1)?.kind).toBe("job-cancelled");
    expect(run.failedInJobRow).toBe(0);
    expect(run.vectorsOf("doc-002.txt")).toBe(1);
    expect(run.vectorsOf("x.txt")).toBe(0);
  });

  it("embeds nothing more once the run is cancelled with documents still waiting", async () => {
    const controller = new AbortController();
    const recorded = recordingAdapter();
    let chunked = 0;
    const run = await indexFiles(shortFiles(3), recorded.adapter, {
      batchSize: 8,
      signal: controller.signal,
      progress: (event) => {
        if (event.kind === "document-chunked") chunked += 1;
        if (chunked === 3) controller.abort();
      },
    });
    const abandoned = run.logs.filter((line) => line.op === "indexing.document.restored");
    expect(
      run.logs.find((line) => line.op === "indexing.embedding.abandoned")?.extra,
    ).toMatchObject({
      abandonedDocumentCount: 2,
      reason: "cancelled",
    });
    expect(abandoned).toHaveLength(3);
    for (const line of abandoned) {
      expect(line.extra).toMatchObject({
        reason: "cancelled",
        outcome: "no-snapshot",
        restoredVectorCount: 0,
      });
    }
    expect(run.statuses).toEqual(["pending", "pending", "pending"]);
    expect(recorded.calls).toEqual([]);
    expect(run.vectorCount).toBe(0);
    expect(run.events.some((event) => event.kind === "document-embedded")).toBe(false);
  });

  // Audit of #4831: the breaker counted each document of one failed shared call, so a single
  // outage-failed flush of five documents ended the run. It counts failed gateway calls.
  it("counts one failed shared call once and settles every document when the breaker stops the run", async () => {
    const recorded = recordingAdapter(() => ({ ok: false, kind: "timeout" }));
    const run = await indexFiles(shortFiles(48), recorded.adapter, { batchSize: 8 });
    // Five failed calls trip the breaker: every document of them is settled and reported before
    // it ends the run, and no sixth call is made.
    expect(recorded.calls).toEqual([8, 8, 8, 8, 8]);
    expect(run.events.filter((event) => event.kind === "document-failed")).toHaveLength(40);
    expect(run.failedInJobRow).toBe(40);
    const terminal = run.events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
  });

  // CodeRabbit on #4831: retries alone after a failed shared call were counted by the breaker only
  // once the whole group settled, so a gateway outage during them still got one call per document.
  it("withholds the final half once the breaker's limit of failed calls is reached", async () => {
    const recorded = recordingAdapter((inputs) => {
      if (inputs.some((input) => input.includes(POISON)))
        return { ok: false, kind: "invalid-response" };
      return { ok: false, kind: "timeout" };
    });
    const files: Record<string, string> = { "a-poison.txt": `${POISON} abstract.` };
    for (let index = 0; index < 63; index += 1)
      files[`b-${String(index)}.txt`] = `Text ${String(index)}.`;
    const run = await indexFiles(files, recorded.adapter, { batchSize: 64 });
    // The left branch isolates the poisoned document. The next five calls trip the breaker.
    expect(recorded.calls).toEqual([64, 32, 16, 8, 4, 2, 1, 1, 2, 4, 8, 16]);
    expect(run.events.filter((event) => event.kind === "document-failed")).toHaveLength(64);
    const terminal = run.events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
  });

  // CodeRabbit on #4831: a shared call the gateway answered with a deterministic rejection left the
  // inherited outage streak standing, so one timed-out retry alone tripped the breaker.
  it("resets the breaker when a retry alone answers midway through the group", async () => {
    const recorded = recordingAdapter((inputs) => {
      if (inputs.length > 1) return { ok: false, kind: "invalid-response" };
      return inputs[0]?.includes("ANSWER") ? undefined : { ok: false, kind: "timeout" };
    });
    const files = {
      ...shortFiles(4),
      "x-answer.txt": "ANSWER midway.",
      "y-slow.txt": "Another timeout.",
      "z-slow.txt": "Last timeout.",
    };
    const run = await indexFiles(files, recorded.adapter, { batchSize: 8 });
    expect(recorded.calls).toEqual([7, 3, 1, 1, 1, 4, 2, 1, 1, 2, 1, 1]);
    expect(run.vectorsOf("x-answer.txt")).toBe(1);
    expect(run.failedInJobRow).toBe(6);
  });

  it("stops the remaining isolation calls when a retry is cancelled", async () => {
    const controller = new AbortController();
    const recorded = recordingAdapter((inputs) => {
      if (inputs.length > 1) return { ok: false, kind: "invalid-response" };
      if (inputs[0]?.includes("STOP")) controller.abort();
      return undefined;
    });
    const run = await indexFiles(
      { "a.txt": "First.", "b.txt": "STOP here.", "c.txt": "Never sent alone." },
      recorded.adapter,
      { batchSize: 4, signal: controller.signal },
    );
    expect(recorded.calls).toEqual([3, 1, 1]);
    expect(run.vectorsOf("a.txt")).toBe(1);
    expect(run.vectorsOf("c.txt")).toBe(0);
    expect([...run.statuses].sort()).toEqual(["extracted", "pending", "pending"]);
    expect(run.events.at(-1)?.kind).toBe("job-cancelled");
  });

  it("resets the inherited outage streak when the gateway answers a shared call", async () => {
    const recorded = recordingAdapter((inputs) => {
      if (inputs.some((input) => input.includes(POISON)))
        return { ok: false, kind: "invalid-response" };
      if (inputs.some((input) => input.includes("Outage"))) return { ok: false, kind: "timeout" };
      return undefined;
    });
    const files: Record<string, string> = {
      "b-slow.txt": "Outage while alone.",
      "c-poison.txt": `${POISON} abstract.`,
    };
    // Four shared calls that time out raise the run's streak to four, one below the limit.
    for (let index = 0; index < 8; index += 1)
      files[`a-${String(index)}.txt`] = `Outage ${String(index)}.`;
    const run = await indexFiles(files, recorded.adapter, { batchSize: 2 });
    // The answered shared call, the slow document alone (timed out), the poisoned one alone.
    expect(recorded.calls.slice(-3)).toEqual([2, 1, 1]);
    const terminal = run.events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).not.toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
  });

  // CodeRabbit on #4831: a document the failed shared call still answered in full settled after the
  // retries alone of the documents before it and reset the breaker their timeouts had raised, so a
  // gateway that stopped answering after that shared call never tripped it.
  it("keeps retry failures that came after the shared call's answer", async () => {
    const recorded = recordingAdapter((inputs) => {
      if (inputs.some((input) => input.includes(POISON)))
        return { ok: false, kind: "invalid-response" };
      if (inputs.length === 1) return { ok: false, kind: "timeout" };
      return undefined;
    });
    // The estimator charges one token per Han character. With the document labels, the
    // last two or more documents need a second shared request, below the character cap.
    const size = 64;
    const padding = "文".repeat(Math.ceil(BATCH_TOKEN_CAP / (size - 2)));
    const body = (index: number): string => `Document ${String(index)}: ${padding}`;
    const files: Record<string, string> = { "a-00-poison.txt": `${POISON} ${body(0)}` };
    for (let index = 1; index < size; index += 1)
      files[`a-${String(index).padStart(2, "0")}.txt`] = body(index);
    const run = await indexFiles(files, recorded.adapter, { batchSize: size });
    const [first, second] = recorded.calls;
    expect(first).toBeGreaterThan(1);
    expect(second).toBeGreaterThan(1);
    expect((first ?? 0) + (second ?? 0)).toBe(size);
    expect(run.vectorsOf("a-63.txt")).toBe(1);
    const withheld = run.logs.filter((line) => line.extra?.retryWithheld === true);
    expect(withheld.length).toBeGreaterThan(0);
    expect(withheld.every((line) => line.op === "indexing.document.failed")).toBe(true);
    const terminal = run.events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
  });

  // FU-1219-06.1: a document that got only some of its vectors back ended the outage streak, so a
  // gateway that never completed a document again was asked for ever.
  describe("a shared call that completed no document", () => {
    // Three paragraphs, each its own passage; LOST marks an input whose request times out.
    const passages = (name: string, marks: readonly string[]): string =>
      marks
        .map((mark, index) => `${mark} ${name} passage ${String(index)}. ${"alpha ".repeat(300)}`)
        .join("\n\n");
    const failLost = (inputs: readonly string[]): OpenAIEmbeddingBatchOutcome | undefined =>
      inputs.some((input) => input.includes("LOST")) ? { ok: false, kind: "timeout" } : undefined;
    // Requests of two passages, two in flight: each pair below fills exactly one shared flush.
    const slots = { batchSize: 2, concurrency: 2 };

    function terminalCode(run: Run): string | undefined {
      const terminal = run.events.at(-1);
      return terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind;
    }

    function streaks(run: Run): readonly unknown[] {
      return run.logs
        .filter((line) => line.op === "indexing.document.failed")
        .map((line) => line.extra?.consecutiveTransientEmbedFailures);
    }

    it("retries only the missing passages of a partly answered shared flush", async () => {
      const retried: string[] = [];
      const recorded = recordingAdapter((inputs) => {
        if (inputs.length === 1) retried.push(...inputs);
        if (inputs.length > 1 && inputs.some((input) => input.includes("LOST"))) {
          return { ok: false, kind: "invalid-response" };
        }
        return undefined;
      });
      const run = await indexFiles(
        {
          "0-warm-up.txt": passages("warm-up", ["KEPT", "KEPT"]),
          "a.txt": passages("long", ["KEPT", "KEPT", "LOST"]),
          "b.txt": passages("short", ["LOST"]),
        },
        recorded.adapter,
        slots,
      );
      expect(recorded.calls).toEqual([2, 2, 2, 1, 1]);
      expect(retried.filter((input) => input.includes("LOST"))).toHaveLength(2);
      expect(run.vectorsOf("a.txt")).toBe(3);
      expect(run.vectorsOf("b.txt")).toBe(1);
      expect(run.failedInJobRow).toBe(0);
    });

    it.each([
      // [a1 a2] answered, [a3 b1] lost: the partly answered document settles first.
      { order: "before", long: ["KEPT", "KEPT", "LOST"], longName: "a", shortName: "b" },
      // [a1 b1] lost, [b2 b3] answered: it settles after the document that got nothing.
      { order: "after", long: ["LOST", "KEPT", "KEPT"], longName: "b", shortName: "a" },
    ])(
      "resets the streak in request order when the partly answered document settles $order the other",
      async ({ order, long, longName, shortName }) => {
        const files: Record<string, string> = {
          // Answered, so that every later flush fills both slots.
          "0-warm-up.txt": passages("warm-up", ["KEPT", "KEPT"]),
        };
        for (let pair = 1; pair <= 7; pair += 1) {
          files[`${String(pair)}-${longName}.txt`] = passages(`long ${String(pair)}`, long);
          files[`${String(pair)}-${shortName}.txt`] = passages(`short ${String(pair)}`, ["LOST"]);
        }
        const recorded = recordingAdapter(failLost);
        const run = await indexFiles(files, recorded.adapter, slots);

        expect(terminalCode(run)).toBe("EMBEDDING_ADAPTER_FAILED");
        expect(recorded.calls).toEqual(Array.from({ length: 15 }, () => 2));
        expect(streaks(run)).toEqual(
          Array.from({ length: 14 }, () => (order === "before" ? 1 : 0)),
        );
        // No document that lacks a vector is reported as embedded.
        expect(embeddedIds(run.events)).toEqual([idOf("0-warm-up.txt")]);
        expect(run.events.filter((event) => event.kind === "document-failed")).toHaveLength(14);
      },
    );

    it("goes on when most of every document was answered", async () => {
      const files: Record<string, string> = {
        "0-warm-up.txt": passages("warm-up", ["KEPT", "KEPT"]),
      };
      for (let index = 1; index <= 7; index += 1) {
        // Four passages fill one flush of four single-passage requests; one of them is lost.
        files[`${String(index)}.txt`] = passages(`doc ${String(index)}`, [
          "KEPT",
          "KEPT",
          "LOST",
          "KEPT",
        ]);
      }
      const recorded = recordingAdapter(failLost);
      const run = await indexFiles(files, recorded.adapter, { batchSize: 1, concurrency: 4 });

      expect(terminalCode(run)).toBe("EMBEDDING_ADAPTER_FAILED");
      expect(streaks(run)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    });

    // Four requests of two passages, one whole shared flush per pair: the long document has seven
    // passages, of which the first `kept` are answered, and the short one gets nothing.
    const eightPassages = { batchSize: 2, concurrency: 4 };
    const pairOf = (name: string, kept: number): Record<string, string> => ({
      [`${name}-long.txt`]: passages(
        `${name} long`,
        Array.from({ length: 7 }, (_, index) => (index < kept ? "KEPT" : "LOST")),
      ),
      [`${name}-short.txt`]: passages(`${name} short`, ["LOST"]),
    });

    it("counts the last failed request even when most of the window was answered", async () => {
      const files: Record<string, string> = {
        "0-warm-up.txt": passages("warm-up", ["KEPT", "KEPT"]),
      };
      for (let pair = 1; pair <= 7; pair += 1) Object.assign(files, pairOf(String(pair), 6));
      const recorded = recordingAdapter(failLost);
      const run = await indexFiles(files, recorded.adapter, eightPassages);

      expect(terminalCode(run)).toBe("EMBEDDING_ADAPTER_FAILED");
      expect(streaks(run)).toEqual(Array.from({ length: 14 }, () => 1));
      // The warm-up call, then four requests for each of the seven pairs: every one is attempted.
      expect(recorded.calls).toEqual(Array.from({ length: 29 }, () => 2));
      expect(embeddedIds(run.events)).toEqual([idOf("0-warm-up.txt")]);
    });

    it("counts consecutive failures across a window boundary until the next answer", async () => {
      const files: Record<string, string> = {
        "0-warm-up.txt": passages("warm-up", ["KEPT", "KEPT"]),
      };
      // Three losses after an answer, then one after three answers. Five consecutive losses span two windows.
      for (const [index, kept] of [2, 6, 0, 2].entries())
        Object.assign(files, pairOf(String(index + 1), kept));
      const recorded = recordingAdapter(failLost);
      const run = await indexFiles(files, recorded.adapter, eightPassages);

      expect(streaks(run)).toEqual([3, 3, 1, 1, 5, 5]);
      expect(terminalCode(run)).toBe(EMBEDDING_GATEWAY_UNAVAILABLE_CODE);
    });

    it("neither ends nor lengthens the streak by a mostly answered document", async () => {
      const files: Record<string, string> = {};
      // Four unanswered calls, one document of which one passage in three is lost, one more.
      for (let index = 0; index < 4; index += 1)
        files[`a-${String(index)}.txt`] = passages(`dead ${String(index)}`, ["LOST"]);
      files["b.txt"] = passages("partly", ["KEPT", "LOST", "KEPT"]);
      files["c.txt"] = passages("dead last", ["LOST"]);
      files["d.txt"] = passages("never asked", ["LOST"]);
      const recorded = recordingAdapter(failLost);
      // Without the array transport one window of three passages is three requests.
      const { requestBatch: _unused, ...scalar } = recorded.adapter;
      const run = await indexFiles(files, scalar, { batchSize: 3 });

      expect(streaks(run)).toEqual([1, 2, 3, 4, 4, 5]);
      expect(terminalCode(run)).toBe(EMBEDDING_GATEWAY_UNAVAILABLE_CODE);
    });

    it("ends the streak by a call answered in full, even when a later call of the document fails", async () => {
      const files: Record<string, string> = {};
      for (let index = 0; index < 7; index += 1)
        files[`${String(index)}.txt`] = passages(`doc ${String(index)}`, ["KEPT", "LOST"]);
      const recorded = recordingAdapter(failLost);
      const run = await indexFiles(files, recorded.adapter, { batchSize: 1, concurrency: 1 });

      expect(streaks(run)).toEqual([1, 1, 1, 1, 1, 1, 1]);
      expect(recorded.calls).toHaveLength(14);
      expect(terminalCode(run)).toBe("EMBEDDING_ADAPTER_FAILED");
    });

    // FU-1219-06.1: what the run reports when it stops has to hold for a gateway that still
    // answered some requests, and for a document whose several unanswered calls count once.
    it("says how many calls were left at least half unanswered when it stops the run", async () => {
      const files: Record<string, string> = {
        // Two unanswered calls of one document: a window of three passages, then the fourth.
        "a-0.txt": passages("dead long", ["LOST", "LOST", "LOST", "LOST"]),
      };
      for (let index = 1; index < 4; index += 1)
        files[`a-${String(index)}.txt`] = passages(`dead ${String(index)}`, ["LOST"]);
      files["b.txt"] = passages("partly", ["KEPT", "LOST", "KEPT"]);
      files["c.txt"] = passages("dead last", ["LOST"]);
      const recorded = recordingAdapter(failLost);
      const { requestBatch: _unused, ...scalar } = recorded.adapter;
      const run = await indexFiles(files, scalar, { batchSize: 3 });

      expect(recorded.calls).toHaveLength(11);
      expect(streaks(run)).toEqual([1, 2, 3, 4, 4, 5]);
      const terminal = run.events.at(-1);
      expect(terminal?.kind === "job-failed" ? terminal.error : terminal?.kind).toEqual({
        code: EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
        message:
          "At least 5 embedding calls in a row were left at least half unanswered, not counting " +
          "mostly answered calls in between, so indexing stopped. Documents indexed before them " +
          "are kept. Start indexing again when the model answers reliably.",
        transient: true,
      });
    });
  });

  // FU-1219-06.1: a fully answered request breaks the streak in either slot of the window.
  it.each([
    { position: "first", answeredName: "a", lostName: "b" },
    { position: "last", answeredName: "b", lostName: "a" },
  ])(
    "goes on while every half-lost shared call answers its $position document in full",
    async ({ answeredName, lostName }) => {
      const twoPassages = (mark: string, name: string): string =>
        [1, 2]
          .map((part) => `${mark} ${name} ${String(part)}. ${"alpha ".repeat(300)}`)
          .join("\n\n");
      // Answered, so that every later flush fills both slots: one request per document of a pair.
      const files: Record<string, string> = { "0-warm-up.txt": twoPassages("KEPT", "warm-up") };
      for (let pair = 1; pair <= 7; pair += 1) {
        const name = String(pair);
        files[`${name}-${answeredName}.txt`] = twoPassages("KEPT", `answered ${name}`);
        files[`${name}-${lostName}.txt`] = twoPassages("LOST", `lost ${name}`);
      }
      const recorded = recordingAdapter((inputs) =>
        inputs.some((input) => input.includes("LOST")) ? { ok: false, kind: "timeout" } : undefined,
      );
      const run = await indexFiles(files, recorded.adapter, { batchSize: 2, concurrency: 2 });

      const terminal = run.events.at(-1);
      expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).not.toBe(
        EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
      );
      // The warm-up call, then two requests for each of the seven pairs: every one is attempted.
      expect(recorded.calls).toEqual(Array.from({ length: 15 }, () => 2));
      expect(startedLines(run.logs).at(-1)?.extra).toMatchObject({
        flushDocumentCount: 2,
        flushChunkCount: 4,
      });
      expect(embeddedIds(run.events)).toHaveLength(8);
      // Only a timeout after the answer carries into the next window.
      expect(
        run.logs
          .filter((line) => line.op === "indexing.document.failed")
          .map((line) => line.extra?.consecutiveTransientEmbedFailures),
      ).toEqual(Array.from({ length: 7 }, () => (answeredName === "a" ? 1 : 0)));
    },
  );

  // Audit of #4831: a document cancelled while it was embedded alone after a failed shared call
  // lost its stored vectors and kept no pre-run state.
  it("gives a document cancelled during its retry alone its stored vectors back", async () => {
    const controller = new AbortController();
    const changed = "Changed text of the second document.";
    const recorded = recordingAdapter((inputs) => {
      if (inputs.some((input) => input.includes(POISON)))
        return { ok: false, kind: "invalid-response" };
      if (inputs.length === 1 && inputs[0]?.includes(changed) === true) {
        // The run is cancelled while this call is answered: its vectors are never stored.
        controller.abort();
      }
      return undefined;
    });
    const run = await indexFiles(
      // The first document is stored by its retry alone, so the group is not cancelled whole.
      { "0-good.txt": "First document.", "a-poison.txt": `${POISON} abstract.`, "b.txt": changed },
      recorded.adapter,
      { batchSize: 8, signal: controller.signal },
      { previous: { "b.txt": "Original text of the second document." } },
    );
    expect(controller.signal.aborted).toBe(true);
    expect(run.vectorsOf("0-good.txt")).toBe(1);
    expect(
      run.events.some(
        (event) => event.kind === "document-failed" && event.relativePath === "b.txt",
      ),
    ).toBe(false);
    expect(run.vectorsOf("b.txt")).toBe(1);
  });

  // FU-1218-24.8: a document that needs no embedding settles at once and leaves the group waiting.
  it("shares one call across unchanged, unsupported and unreadable documents between them", async () => {
    const recorded = recordingAdapter();
    const unchanged = "Text that stays as it is.";
    const run = await indexFiles(
      {
        "a.txt": "First waiting document.",
        "b.txt": unchanged,
        "c.exe": "MZ no document",
        "d.json": '{"broken":',
        "e.txt": "Second waiting document.",
      },
      recorded.adapter,
      { batchSize: 8 },
      { previous: { "b.txt": unchanged } },
    );
    // The first call belongs to the earlier run.
    expect(recorded.calls).toEqual([1, 2]);
    expect(embeddedIds(run.events)).toEqual([idOf("a.txt"), idOf("e.txt")]);
    expect(run.events.filter((event) => event.kind === "document-skipped")).toHaveLength(2);
    expect(run.failedInJobRow).toBe(1);
    for (const path of ["a.txt", "b.txt", "e.txt"]) expect(run.vectorsOf(path)).toBe(1);
  });

  it("embeds the waiting documents before a file read page by page starts", async () => {
    const recorded = recordingAdapter();
    const run = await indexFiles(
      { "a.txt": "Waiting document.", "b.pdf": "not a pdf", "c.txt": "Later document." },
      recorded.adapter,
      { batchSize: 8 },
    );
    expect(recorded.calls).toEqual([1, 1]);
    const embedded = run.events.findIndex((event) => event.kind === "document-embedded");
    const pdf = run.events.findIndex(
      (event) => event.kind === "document-discovered" && event.relativePath === "b.pdf",
    );
    expect(embedded).toBeGreaterThan(-1);
    expect(embedded).toBeLessThan(pdf);
    for (const path of ["a.txt", "c.txt"]) expect(run.vectorsOf(path)).toBe(1);
  });

  it("shares a call between documents with identical text and stores both", async () => {
    const recorded = recordingAdapter();
    const run = await indexFiles(
      { "a.txt": "Same text in both.", "b.txt": "Same text in both." },
      recorded.adapter,
      { batchSize: 8 },
    );
    expect(run.vectorsOf("a.txt")).toBe(1);
    expect(run.vectorsOf("b.txt")).toBe(1);
    expect(recorded.calls).toEqual([1]);
  });
});
