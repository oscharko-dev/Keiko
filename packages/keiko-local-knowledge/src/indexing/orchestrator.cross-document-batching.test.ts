// Cross-document embedding batches (#4780): many short documents share one embedding call, order
// and per-document outcomes stay as before, and a document that cannot be embedded fails alone.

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
  readonly failedInJobRow: number;
}

async function indexFiles(
  files: Readonly<Record<string, string>>,
  adapter: OpenAIEmbeddingAdapter,
  overrides: Partial<IndexingOptions> = {},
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
  try {
    const events: IndexingEvent[] = [];
    const stream = runIndexingJob({
      capsuleId,
      parserRegistry: createDefaultParserRegistry(),
      workspaceFs: memoryFs(
        ROOT,
        Object.entries(files).map(([relativePath, content]) => ({ relativePath, content })),
      ),
      embeddingAdapter: adapter,
      store,
      logSink,
      embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
      ...overrides,
    });
    for await (const event of stream) events.push(event);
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
  it("embeds many short documents in shared calls and keeps their order", async () => {
    const files = shortFiles(10);
    const recorded = recordingAdapter();
    const run = await indexFiles(files, recorded.adapter, { batchSize: 4 });

    // 10 one-chunk documents at a batch of 4: calls of 4, 4 and 2, never one per document.
    expect(recorded.calls).toEqual([4, 4, 2]);
    expect(run.vectorCount).toBe(10);
    expect(embeddedIds(run.events)).toEqual(Object.keys(files).sort().map(idOf));
    const flushed = startedLines(run.logs);
    expect(flushed).toHaveLength(10);
    expect(flushed[0]?.extra).toMatchObject({
      chunkCount: 1,
      flushDocumentCount: 4,
      flushChunkCount: 4,
      isolationRetry: false,
    });
    expect(JSON.stringify(run.logs)).not.toContain("Short abstract");
  });

  it("never puts more than the batch size into one call", async () => {
    const recorded = recordingAdapter();
    await indexFiles(shortFiles(7), recorded.adapter, { batchSize: 3 });
    expect(Math.max(...recorded.calls)).toBeLessThanOrEqual(3);
    expect(recorded.calls.reduce((sum, size) => sum + size, 0)).toBe(7);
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
    // One shared call failed; each of its four documents was then embedded alone.
    expect(recorded.calls).toEqual([4, 1, 1, 1, 1]);
    const retried = startedLines(run.logs).filter((line) => line.extra?.isolationRetry === true);
    expect(retried).toHaveLength(4);
  });

  it("fails every incomplete document of a transient outage without retrying them alone", async () => {
    const recorded = recordingAdapter(() => ({ ok: false, kind: "timeout" }));
    const run = await indexFiles(shortFiles(3), recorded.adapter, { batchSize: 8 });
    const failed = run.events.filter((event) => event.kind === "document-failed");
    expect(failed).toHaveLength(3);
    expect(recorded.calls).toEqual([3]);
    expect(startedLines(run.logs).some((line) => line.extra?.isolationRetry === true)).toBe(false);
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
    expect(recorded.calls).toEqual([]);
    expect(run.vectorCount).toBe(0);
    expect(run.events.some((event) => event.kind === "document-embedded")).toBe(false);
  });

  it("settles every document of a shared flush even when the outage breaker stops the run", async () => {
    const recorded = recordingAdapter(() => ({ ok: false, kind: "timeout" }));
    const run = await indexFiles(shortFiles(8), recorded.adapter, { batchSize: 8 });
    // One failed shared call: every document of it is settled and reported before the breaker
    // ends the run, and no further call is made.
    expect(run.events.filter((event) => event.kind === "document-failed")).toHaveLength(8);
    expect(run.failedInJobRow).toBe(8);
    const terminal = run.events.at(-1);
    expect(terminal?.kind === "job-failed" ? terminal.error.code : terminal?.kind).toBe(
      EMBEDDING_GATEWAY_UNAVAILABLE_CODE,
    );
    expect(recorded.calls).toEqual([8]);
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
