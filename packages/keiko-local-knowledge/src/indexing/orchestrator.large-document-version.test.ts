// The new version of a document read in page windows is built beside the stored one. Whatever keeps it
// from being completed (damaged pages, a gateway that fails, a stop) must leave the previous version, also
// for a document that only grew large, and without holding a large version in memory (FU-1223-04.1).

import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { listLargeDocumentCheckpoints } from "./checkpoint-resume.js";
import { readRunningIndexRecord } from "./running-index-record.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { capsuleCanAnswer } from "../capsule-answerability.js";
import { createCapsule, getCapsule } from "../capsule-lifecycle.js";
import { PinnedGenerationChangedError } from "../discovery/extract-progressive.js";
import { documentIdFor } from "../discovery/index.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { searchVectorsForScope } from "../retrieval/_support.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import {
  createDefaultParserRegistry,
  syntheticProgressiveExtractor,
  type ProgressiveExtractionWindow,
  type ProgressiveExtractor,
} from "../parsers/index.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import * as knowledgeStores from "../store.js";
import type { KnowledgeStore } from "../store.js";

import { deterministicVector, happyAdapter, scriptedAdapter } from "./_support.js";
import { DOCUMENT_INTERNAL_ERROR_CODE, runIndexingJob } from "./orchestrator.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";

const ROOT = "/srv/large";
const POD = "cap-large" as KnowledgeCapsuleId;
const SOURCE = "src-large" as KnowledgeSourceId;
const REL = "manual.txt";
const DOCUMENT = documentIdFor({ capsuleId: POD, sourceId: SOURCE, relativePath: REL });
const PAGES = { totalPages: 6, pageChars: 12, pagesPerWindow: 2 } as const;
const PASSAGE = /^[A-Za-z]{12}$/u;

const large = (letter: string): string =>
  Array.from({ length: PAGES.totalPages }, (_, page) =>
    `${letter}${String.fromCharCode(0x61 + page)}`.repeat(PAGES.pageChars / 2),
  ).join("\n\n");
const SMALL = "A short manual.";
const OVERSIZED = {
  ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
  largeFileThresholdBytes: SMALL.length + 1,
  maxRawFileBytes: SMALL.length + 2,
};

let store: KnowledgeStore;
let cleanup: () => void;
let log: KnowledgeLogEvent[];

beforeEach(() => {
  ({ store, cleanup } = freshStore());
  log = [];
  createCapsule(
    store,
    sampleCapsuleInput({ id: POD, modelUsePolicy: standardPodModelUsePolicy() }),
  );
  addSourceToCapsule(store, POD, {
    id: SOURCE,
    displayName: "manuals",
    tags: [],
    scope: folderScope(ROOT),
  });
});

afterEach(() => {
  cleanup();
});

/** Reads the pages like the shipped extractor; `afterWindow` runs once the first window is stored. */
function extractorWith(afterWindow: () => void = () => undefined): ProgressiveExtractor {
  const inner = syntheticProgressiveExtractor(PAGES);
  return {
    ...inner,
    matches: () => true,
    async *extractWindows(source, options): AsyncGenerator<ProgressiveExtractionWindow> {
      for await (const window of inner.extractWindows(source, options)) {
        yield window;
        afterWindow();
      }
    },
  };
}

/** Calls `onPassage` with the number of the passage before it is embedded. */
function adapterWith(onPassage: (count: number) => void): OpenAIEmbeddingAdapter {
  const happy = happyAdapter();
  let count = 0;
  return {
    ...happy,
    request: (request): ReturnType<OpenAIEmbeddingAdapter["request"]> => {
      if (PASSAGE.test(request.input)) onPassage((count += 1));
      return happy.request(request);
    },
  };
}

/** A gateway that is reached for the first `answered` passages and refuses every later one. */
function failingAdapter(answered: number): OpenAIEmbeddingAdapter {
  let count = 0;
  return scriptedAdapter({
    responder: ({ input }) => {
      if (PASSAGE.test(input)) count += 1;
      if (count > answered) return { ok: false, kind: "transport" };
      const vector = deterministicVector(input, DEFAULT_EMBEDDING.vectorDimensions);
      return { ok: true, value: { vector, modelId: DEFAULT_EMBEDDING.modelId } };
    },
  });
}

function options(content: string, overrides: Partial<IndexingOptions> = {}): IndexingOptions {
  return {
    capsuleId: POD,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(ROOT, [{ relativePath: REL, content }]),
    embeddingAdapter: happyAdapter(),
    embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
    largeDocumentPolicy: {
      ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      largeFileThresholdBytes: SMALL.length + 1,
      extractionWindowPages: PAGES.pagesPerWindow,
    },
    progressiveExtractors: [extractorWith()],
    batchSize: 1,
    concurrency: 1,
    logSink: { write: (event): void => void log.push(event) },
    ...overrides,
  };
}

async function run(
  content: string,
  overrides: Partial<IndexingOptions> = {},
  onEvent: (event: IndexingEvent) => void = () => undefined,
): Promise<readonly IndexingEvent[]> {
  log = [];
  const events: IndexingEvent[] = [];
  for await (const event of runIndexingJob(options(content, overrides))) {
    events.push(event);
    onEvent(event);
  }
  return events;
}

const VERSION_TABLES = [
  "document_texts",
  "document_text_windows",
  "extraction_checkpoints",
  "pages",
  "sections",
  "parsed_units",
  "chunks",
  "chunk_lexical_index",
  "vectors",
] as const;

/** Every stored row the document answers from, its own row without the status. */
function version(): Readonly<Record<string, readonly unknown[]>> {
  const { db } = store._internal;
  const rows = (sql: string): readonly unknown[] => db.prepare(sql).all({ d: String(DOCUMENT) });
  return {
    ...Object.fromEntries(
      VERSION_TABLES.map((table) => [
        table,
        rows(`SELECT * FROM ${table} WHERE document_id = :d`)
          .map((row) => JSON.stringify(row))
          .sort((left, right) => left.localeCompare(right)),
      ]),
    ),
    documents: rows("SELECT content_hash, size_bytes, parser_id FROM documents WHERE id = :d"),
  };
}

function status(): unknown {
  return store._internal.db
    .prepare("SELECT status FROM documents WHERE id = ?")
    .get(String(DOCUMENT))?.status;
}

function answers(): boolean {
  const capsule = getCapsule(store, POD);
  return capsule !== undefined && capsuleCanAnswer(store, capsule);
}

function heldTables(): number {
  return store._internal.db.prepare("SELECT name FROM temp.sqlite_master").all().length;
}

function expectReleasedStaging(): void {
  expect(readRunningIndexRecord(store._internal.db, POD)?.held).toBeUndefined();
  expect(heldTables()).toBe(0);
}

it("seeks passages by parsed unit when replacing an indexed document", async () => {
  await run(large("A"));
  const { db } = store._internal;
  const plan = db
    .prepare(
      "EXPLAIN QUERY PLAN DELETE FROM parsed_units WHERE capsule_id = :c AND document_id = :d",
    )
    .all({ c: POD, d: DOCUMENT })
    .map((row) => row.detail);
  expect(plan).toEqual(
    expect.arrayContaining([
      expect.stringContaining("idx_chunks_capsule_parsed_unit (capsule_id=? AND parsed_unit_id=?)"),
    ]),
  );
});

function expectRestored(
  reason: string,
  vectorCount: number,
  outcome: "restored" | "kept-in-place" = "restored",
): void {
  const started = log.find((event) => event.op === "indexing.job.started");
  const restored = log.filter((event) => event.op === "indexing.document.restored");
  expect(started?.correlationId).toBeTypeOf("string");
  expect(restored).toHaveLength(1);
  expect(restored[0]).toMatchObject({
    correlationId: started?.correlationId,
    extra: { reason, restoredVectorCount: vectorCount, outcome },
  });
}

interface Interruption {
  readonly overrides: Partial<IndexingOptions>;
  readonly onEvent?: (event: IndexingEvent) => void;
}

const throwing = (error: Error) => (): never => {
  throw error;
};

function stopWhen(
  build: (stop: () => void) => Partial<IndexingOptions>,
  stopAt?: IndexingEvent["kind"],
): Interruption {
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
  };
  return {
    overrides: { ...build(stop), signal: controller.signal },
    onEvent: (event): void => {
      if (event.kind === stopAt) stop();
    },
  };
}

const FAILURES: readonly (readonly [string, () => Interruption])[] = [
  [
    "damaged pages",
    (): Interruption => ({
      overrides: { progressiveExtractors: [extractorWith(throwing(new Error("bad xref")))] },
    }),
  ],
  [
    "a gateway that never answers",
    (): Interruption => ({ overrides: { embeddingAdapter: failingAdapter(0) } }),
  ],
  [
    "a gateway that fails half way",
    (): Interruption => ({ overrides: { embeddingAdapter: failingAdapter(3) } }),
  ],
  [
    "more passages than the policy allows",
    (): Interruption => ({ overrides: { chunkingOptions: { maxChunks: 2 } } }),
  ],
];

const STOPS: readonly (readonly [string, () => Interruption])[] = [
  [
    "while its pages are read",
    (): Interruption =>
      stopWhen((stop): Partial<IndexingOptions> => ({
        progressiveExtractors: [extractorWith(stop)],
      })),
  ],
  [
    "before its passages are embedded",
    (): Interruption => stopWhen((): Partial<IndexingOptions> => ({}), "document-chunked"),
  ],
  [
    "while its passages are embedded",
    (): Interruption =>
      stopWhen((stop): Partial<IndexingOptions> => ({
        embeddingAdapter: adapterWith((count) => {
          if (count === 3) stop();
        }),
      })),
  ],
];

const PREVIOUS = [
  ["a large document", large("A")],
  ["a document that grew large", SMALL],
] as const;

describe.each(PREVIOUS)("the previous version of %s", (_name, first) => {
  it.each(FAILURES)("answers on after %s", async (failure, interruption) => {
    await run(first);
    const before = version();
    const { overrides, onEvent } = interruption();
    const events = await run(large("B"), overrides, onEvent);

    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(1);
    expect(version()).toEqual(before);
    expect(status()).toBe("failed");
    expect(answers()).toBe(true);
    expectRestored(
      "failed",
      before.vectors?.length ?? 0,
      failure === "damaged pages" ? "kept-in-place" : "restored",
    );
    expectReleasedStaging();

    // The next run retries the update and puts it in place.
    await run(large("B"));
    expect(status()).toBe("extracted");
    expect(version()).not.toEqual(before);
    expect(version().vectors).toHaveLength(PAGES.totalPages);
  });

  it.each(STOPS)("answers on after a stop %s", async (_stop, interruption) => {
    await run(first);
    const before = version();
    const { overrides, onEvent } = interruption();
    const events = await run(large("B"), overrides, onEvent);

    expect(events.at(-1)?.kind).toBe("job-cancelled");
    expect(version()).toEqual(before);
    expect(status()).toBe("extracted");
    expect(answers()).toBe(true);
    expectRestored("cancelled", before.vectors?.length ?? 0);
    expectReleasedStaging();
  });
});

it("stops at the embedding cap when the old index has no vector for the next new passage", async () => {
  let calls = 0;
  let failAt = Number.POSITIVE_INFINITY;
  const contextualRetrieval: IndexingOptions["contextualRetrieval"] = {
    enabled: true,
    strict: true,
    modelId: "context-model",
    chatGateway: {
      chat: () => {
        if (++calls > failAt) return Promise.reject(new Error("context was called past the cap"));
        return Promise.resolve({
          modelId: "context-model",
          content: "same context",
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
  await run(large("A"), { contextualRetrieval });
  const before = version();
  expect(before.vectors).toHaveLength(PAGES.totalPages);
  calls = 0;
  failAt = 1;

  const events = await run(large("B"), {
    contextualRetrieval,
    largeDocumentPolicy: {
      ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      largeFileThresholdBytes: SMALL.length + 1,
      extractionWindowPages: PAGES.pagesPerWindow,
      maxEmbeddingBatchCount: 1,
    },
  });

  expect(events.find(({ kind }) => kind === "document-failed")).toMatchObject({
    error: { code: "RESOURCE_POLICY_EXCEEDED" },
  });
  expect(calls).toBe(1);
  expect(version()).toEqual(before);
});

// The move onto another search model embeds the stored passages, and the run then reads the document
// again. Only a passage whose text changed is sent a second time (FU-1223-04.7).
describe("a large document of a pod that moves onto another search model", () => {
  const NEXT: EmbeddingModelIdentity = {
    provider: "openai-compatible:next",
    modelId: "next-embedding",
    vectorDimensions: 16,
    vectorMetric: "cosine",
    normalization: "l2",
  };
  const passages = (content: string): readonly string[] => content.split("\n\n");
  const changed = (): string => {
    const [first = "", second = "", ...rest] = passages(large("A"));
    return [first, second.toUpperCase().replaceAll("A", "Z"), ...rest].join("\n\n");
  };

  async function move(
    content: string,
    overrides: Partial<IndexingOptions> = {},
  ): Promise<{
    readonly asked: readonly string[];
    readonly events: readonly IndexingEvent[];
    /** The passages shown as embedded at the last request. */
    readonly embeddedAtLastRequest: number | undefined;
  }> {
    const asked: string[] = [];
    let embeddedAtLastRequest: number | undefined;
    const embeddingAdapter = scriptedAdapter({
      responder: ({ input }) => {
        if (PASSAGE.test(input)) {
          asked.push(input);
          embeddedAtLastRequest = listLargeDocumentCheckpoints(store, POD)[0]?.embeddedChunkCursor;
        }
        const vector = deterministicVector(input, NEXT.vectorDimensions);
        return { ok: true, value: { vector, modelId: NEXT.modelId } };
      },
    });
    const events = await run(content, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: false },
      embeddingAdapter,
      ...overrides,
    });
    return { asked, events, embeddedAtLastRequest };
  }

  function expectMoved(vectorCount: number, reusedVectorCount: number): void {
    const { db } = store._internal;
    expect(db.prepare("SELECT DISTINCT embedding_model_id AS model FROM vectors").all()).toEqual([
      { model: NEXT.modelId },
    ]);
    expect(version().vectors).toHaveLength(vectorCount);
    expect(version().chunk_lexical_index).toHaveLength(vectorCount);
    expect(status()).toBe("extracted");
    expect(log.find((event) => event.op === "indexing.document.embedded")?.extra).toMatchObject({
      vectorCount,
      reusedVectorCount,
    });
    expect(listLargeDocumentCheckpoints(store, POD)).toMatchObject([
      { phase: "complete", chunkCursor: vectorCount, embeddedChunkCursor: vectorCount },
    ]);
  }

  // FU-1229-02.6: the pod's index is dropped because the stored text cannot be read. The run that
  // repairs it must leave every passage the document had findable again.
  async function found(modelId: string): Promise<readonly string[]> {
    const adapter = scriptedAdapter({
      responder: ({ input }) => ({
        ok: true,
        value: { vector: deterministicVector(input, 16), modelId },
      }),
    });
    const texts = new Set<string>();
    for (const passage of passages(large("A"))) {
      const outcome = await searchVectorsForScope(store, adapter, { capsuleIds: [POD] }, passage, {
        topK: PAGES.totalPages,
      });
      for (const reference of outcome.references) texts.add(JSON.stringify(reference.citation));
    }
    return [...texts].sort((left, right) => left.localeCompare(right));
  }

  function loseStoredText(): void {
    store._internal.db.exec(
      "DELETE FROM document_texts; DELETE FROM document_text_windows; " +
        "UPDATE chunks SET augmented_text = NULL",
    );
  }

  const bothWays = [true, false] as const;

  it.each(bothWays)("finds every passage again on another model (reembedOnly %s)", async (only) => {
    await run(large("A"));
    const before = await found(DEFAULT_EMBEDDING.modelId);
    expect(before).toHaveLength(PAGES.totalPages);

    loseStoredText();
    const { events } = await move(large("A"), {
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: only },
    });

    expect(events.at(-1)?.kind).toBe("job-completed");
    expect(log.find((event) => event.op === "indexing.pod.model-replaced")?.extra).toMatchObject({
      outcome: "index-dropped",
    });
    expect(await found(NEXT.modelId)).toEqual(before);
    // The words alone would still be found: the vectors and the document have to be back too.
    expect(version().vectors).toHaveLength(PAGES.totalPages);
    expect(status()).toBe("extracted");
  });

  it.each(bothWays.flatMap((only) => [1, 3, 5].map((answered) => [answered, only] as const)))(
    "completes a partly indexed document on another model (%i embedded, reembedOnly %s)",
    async (answered, only) => {
      await run(large("A"), { embeddingAdapter: failingAdapter(answered) });
      expect(version().vectors).not.toHaveLength(PAGES.totalPages);

      loseStoredText();
      const { events } = await move(large("A"), {
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: only },
      });

      expect(events.at(-1)?.kind).toBe("job-completed");
      expect(log.find((event) => event.op === "indexing.pod.model-replaced")?.extra).toMatchObject({
        outcome: "index-dropped",
      });
      expect(version().vectors).toHaveLength(PAGES.totalPages);
      expect(await found(NEXT.modelId)).toHaveLength(PAGES.totalPages);
    },
  );

  // The move compares the instruction version, the checkpoint does not: without a reset the run
  // would resume after the last page although the stored text is gone.
  const inputForm = { ...DEFAULT_EMBEDDING, instructionVersion: "keiko-embedding-input-v2" };
  const newInputForm = {
    force: true,
    replacementIdentity: { identity: inputForm, modelEpoch: 0, reembedOnly: true },
  };

  function expectEveryPageBack(): void {
    expect(version().vectors).toHaveLength(PAGES.totalPages);
    expect(version().document_text_windows).toHaveLength(PAGES.totalPages / PAGES.pagesPerWindow);
  }

  it("reads a partly indexed document again when only the input form changes", async () => {
    await run(large("A"), { embeddingAdapter: failingAdapter(3) });
    loseStoredText();

    const events = await run(large("A"), newInputForm);

    expect(events.at(-1)?.kind).toBe("job-completed");
    expectEveryPageBack();
  });

  it("still reads it again when the run that dropped the index was stopped first", async () => {
    await run(large("A"), { embeddingAdapter: failingAdapter(3) });
    loseStoredText();
    const stop = new AbortController();
    await run(large("A"), {
      ...newInputForm,
      signal: stop.signal,
      progressiveExtractors: [
        {
          ...extractorWith(),
          extractWindows: (source, options): AsyncIterable<ProgressiveExtractionWindow> => {
            stop.abort();
            return extractorWith().extractWindows(source, options);
          },
        },
      ],
    });
    expect(log.find((event) => event.op === "indexing.pod.model-replaced")?.extra).toMatchObject({
      outcome: "index-dropped",
    });

    const events = await run(large("A"), newInputForm);

    expect(events.at(-1)?.kind).toBe("job-completed");
    expectEveryPageBack();
  });

  // A run stopped before anything was embedded leaves no vector, so no index is dropped: the move
  // only renames the pod, and the read pages must not count then either.
  it("reads it again when the pod had no vector yet", async () => {
    const stop = new AbortController();
    await run(large("A"), {
      signal: stop.signal,
      embeddingAdapter: adapterWith(() => {
        stop.abort();
      }),
    });
    expect(version().vectors).toHaveLength(0);
    loseStoredText();

    const events = await run(large("A"), newInputForm);

    expect(events.at(-1)?.kind).toBe("job-completed");
    expectEveryPageBack();
  });

  it("embeds every passage once in a full rebuild", async () => {
    await run(large("A"));
    const { asked, events } = await move(large("A"));

    expect(events.at(-1)?.kind).toBe("job-completed");
    expect([...asked].sort()).toEqual([...passages(large("A"))].sort());
    expectMoved(PAGES.totalPages, PAGES.totalPages);
    const embedded = events.find((event) => event.kind === "document-embedded");
    expect(embedded).toMatchObject({ vectorCount: PAGES.totalPages });
    expect(embedded).toHaveProperty("resumeToken", expect.stringMatching(/#ch_/u));
  });

  it.each([true, false])(
    "embeds the changed passage alone after the move (reembedOnly %s)",
    async (reembedOnly) => {
      await run(large("A"));
      const content = changed();
      const { asked, events, embeddedAtLastRequest } = await move(content, {
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly },
        // The policy bounds requests: one is enough for the one passage that changed.
        largeDocumentPolicy: {
          ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
          largeFileThresholdBytes: SMALL.length + 1,
          extractionWindowPages: PAGES.pagesPerWindow,
          maxEmbeddingBatchCount: 1,
        },
      });

      expect(events.at(-1)?.kind).toBe("job-completed");
      const expected = [...passages(large("A")), passages(content)[1] ?? ""];
      expect([...asked].sort()).toEqual([...expected].sort());
      expectMoved(PAGES.totalPages, PAGES.totalPages - 1);
      // The passage before the changed one took its vector over, and the progress shows it.
      expect(embeddedAtLastRequest).toBe(1);
    },
  );
});

describe("a large document with a previous version", () => {
  it.each([false, true])(
    "embeds only the changed passages on refresh and rereads all on a rebuild (force: %s)",
    async (force) => {
      await run(large("A"));
      expect(getCapsule(store, POD)?.embeddingModelIdentity.embeddingSpaceFingerprint).toBeTruthy();
      const changed = large("A").replace("AbAbAbAbAbAb", "ZbZbZbZbZbZb");
      let requested = 0;
      const events = await run(changed, {
        force,
        embeddingAdapter: adapterWith(() => {
          requested += 1;
        }),
      });

      expect(events.at(-1)?.kind).toBe("job-completed");
      expect(version().vectors).toHaveLength(PAGES.totalPages);
      expect(requested).toBe(force ? PAGES.totalPages : 1);
    },
  );

  it("keeps it when the consumer leaves in the middle of the run", async () => {
    await run(large("A"));
    const before = version();
    for await (const event of runIndexingJob(options(large("B")))) {
      if (event.kind !== "document-chunked") continue;
      expect(readRunningIndexRecord(store._internal.db, POD)?.held).toMatchObject({
        documentId: DOCUMENT,
      });
      break;
    }
    expect(version()).toEqual(before);
    expect(status()).toBe("extracted");
    expectReleasedStaging();
  });

  it("keeps it, unrefreshed, when the file is replaced while it is read", async () => {
    await run(large("A"));
    const before = version();
    const events = await run(large("B"), {
      progressiveExtractors: [extractorWith(throwing(new PinnedGenerationChangedError()))],
    });
    expect(events.find((event) => event.kind === "document-failed")).toBeUndefined();
    expect(version()).toEqual(before);
    expect(status()).toBe("extracted");
    expect(log.find((event) => event.op === "indexing.document.skipped")).toMatchObject({
      extra: { reason: "transient-read-failure", preservedChunkCount: PAGES.totalPages },
    });
  });

  it("keeps it when an internal error interrupts the new one", async () => {
    await run(large("A"));
    const before = version();
    store._internal.db.exec(
      "CREATE TRIGGER fail_third BEFORE UPDATE ON extraction_checkpoints " +
        "WHEN NEW.embedded_chunk_cursor = 2 BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const events = await run(large("B"));
    expect(events.find((event) => event.kind === "document-failed")).toMatchObject({
      error: { code: DOCUMENT_INTERNAL_ERROR_CODE },
    });
    expect(version()).toEqual(before);
    expect(status()).toBe("failed");
    expectRestored("failed", PAGES.totalPages);
  });

  it("keeps it when a full rebuild of the unchanged file fails", async () => {
    await run(large("A"));
    const before = version();
    await run(large("A"), { force: true, embeddingAdapter: failingAdapter(2) });
    expect(version()).toEqual(before);
    expect(status()).toBe("failed");
    expectRestored("failed", PAGES.totalPages);
  });

  it("keeps it when the file shrank below the threshold and its update fails", async () => {
    await run(large("A"));
    const before = version();
    await run(SMALL, {
      embeddingAdapter: scriptedAdapter({
        responder: ({ input }) =>
          input.includes("manual")
            ? { ok: false, kind: "transport" }
            : {
                ok: true,
                value: {
                  vector: deterministicVector(input, DEFAULT_EMBEDDING.vectorDimensions),
                  modelId: DEFAULT_EMBEDDING.modelId,
                },
              },
      }),
    });
    expect(version()).toEqual(before);
    expect(status()).toBe("failed");
  });

  it("loses it when the new file is protected", async () => {
    await run(large("A"));
    const refused = Object.assign(new Error("password"), { name: "PasswordException" });
    await run(large("B"), { progressiveExtractors: [extractorWith(throwing(refused))] });
    expect(version()).toMatchObject({ chunks: [], vectors: [], chunk_lexical_index: [] });
    expect(JSON.stringify(version())).not.toContain("AaAaAa");
    expect(heldTables()).toBe(0);
  });

  it("is replaced by a completed new one, and nothing stays held", async () => {
    await run(large("A"));
    await run(large("B"));
    expect(status()).toBe("extracted");
    expect(JSON.stringify(version().document_text_windows)).toContain("BaBaBa");
    expect(JSON.stringify(version())).not.toContain("AaAaAa");
    expect(log.some((event) => event.op === "indexing.document.restored")).toBe(false);
    expectReleasedStaging();
  });

  it("leaves the live document intact when the replacement store cannot open", async () => {
    await run(large("A"));
    const before = version();
    const staging = vi.spyOn(knowledgeStores, "openStagingStore").mockImplementation(() => {
      throw new Error("fixture staging store is unavailable");
    });
    try {
      const events = await run(large("B"), { largeDocumentPolicy: OVERSIZED });
      expect(events.at(-1)?.kind).toBe("job-failed");
      expect(staging).toHaveBeenCalled();
      expect(version()).toEqual(before);
      expect(status()).toBe("extracted");
      expect(answers()).toBe(true);
      expect(heldTables()).toBe(0);
    } finally {
      staging.mockRestore();
    }
  });

  it("comes back when the changed file is larger than any file may be", async () => {
    await run(large("A"));
    const before = version();
    await run(large("B"), { largeDocumentPolicy: OVERSIZED });
    expect(version()).toEqual(before);
    expect(status()).toBe("failed");
    expect(answers()).toBe(true);
    expect(heldTables()).toBe(0);
  });

  it.each([
    // The new version is complete and cannot take its place.
    ["published", "INSERT ON vectors WHEN NEW.document_id = OLD_ID"],
    // The store refuses the first line about the new version, before any page is read.
    ["started", "UPDATE ON extraction_checkpoints WHEN NEW.phase = 'extracting'"],
  ])("stays when the new one cannot be %s", async (_step, refused) => {
    await run(large("A"));
    const before = version();
    store._internal.db.exec(
      `CREATE TRIGGER refuse BEFORE ${refused.replace("OLD_ID", `'${String(DOCUMENT)}'`)} ` +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const events = await run(large("B"));
    store._internal.db.exec("DROP TRIGGER refuse");

    expect(events.find((event) => event.kind === "document-failed")).toMatchObject({
      error: { code: DOCUMENT_INTERNAL_ERROR_CODE },
    });
    expect(version()).toEqual(before);
    expect(status()).toBe("failed");
    expect(answers()).toBe(true);
    expect(heldTables()).toBe(0);
    await run(large("B"));
    expect(JSON.stringify(version())).not.toContain("AaAaAa");
  });

  // A refresh reads every document; only one that is about to be replaced may cost a copy.
  it("is not copied while the file is unchanged", async () => {
    await run(large("A"));
    const exec = vi.spyOn(store._internal.db, "exec");
    const prepare = vi.spyOn(store._internal.db, "prepare");
    try {
      await run(large("A"));
      const statements = [...exec.mock.calls, ...prepare.mock.calls].map(([sql]) => sql);
      expect(statements.filter((sql) => sql.includes("TEMP TABLE"))).toEqual([]);
    } finally {
      exec.mockRestore();
      prepare.mockRestore();
    }
  });
});

// "Rebuild completely" promises to process every source from the beginning. What reads a file can have
// changed although the file did not (another extraction setting, an OCR that was missing), so its
// stored pages are no answer to it (FU-1219-27.6).
describe("a full rebuild of an unchanged file", () => {
  /** Reads the file, but finds other text in it than the first run did. */
  function rereading(reads: number[]): ProgressiveExtractor {
    const inner = extractorWith();
    return {
      ...inner,
      async *extractWindows(source, extraction): AsyncGenerator<ProgressiveExtractionWindow> {
        reads.push(extraction.resumeFromPage ?? 0);
        for await (const window of inner.extractWindows(source, extraction)) {
          yield { ...window, text: window.text.replaceAll("A", "Z") };
        }
      },
    };
  }

  const windows = (): string => JSON.stringify(version().document_text_windows);
  const started = (): unknown =>
    log.find((event) => event.op === "indexing.job.started")?.extra?.rereadUnchanged;

  it("reads the pages of a completed large document again", async () => {
    await run(large("A"));
    const reads: number[] = [];
    const events = await run(large("A"), {
      force: true,
      progressiveExtractors: [rereading(reads)],
    });

    expect(reads).toEqual([0]);
    expect(windows()).toContain("ZaZaZa");
    expect(windows()).not.toContain("AaAaAa");
    expect(version().vectors).toHaveLength(PAGES.totalPages);
    expect(events.at(-1)).toMatchObject({
      kind: "job-completed",
      result: { processedDocuments: 1, skippedDocuments: 0, failedDocuments: 0 },
    });
    expect(started()).toBe(true);
    expect(heldTables()).toBe(0);
  });

  it("starts at the first page when an earlier run stopped half way", async () => {
    const { overrides } = stopWhen((stop) => ({ progressiveExtractors: [extractorWith(stop)] }));
    await run(large("A"), overrides);
    expect(windows()).toContain("AaAaAa");

    const reads: number[] = [];
    await run(large("A"), { force: true, progressiveExtractors: [rereading(reads)] });
    expect(reads).toEqual([0]);
    expect(windows()).not.toContain("AaAaAa");
    expect(version().vectors).toHaveLength(PAGES.totalPages);
  });

  it("keeps the previous version when its pages cannot be read this time", async () => {
    await run(large("A"));
    const before = version();
    await run(large("A"), {
      force: true,
      progressiveExtractors: [extractorWith(throwing(new Error("bad xref")))],
    });
    expect(version()).toEqual(before);
    expect(status()).toBe("failed");
    expectRestored("failed", PAGES.totalPages, "kept-in-place");
  });

  // Renewing the vectors needs the stored text only; reading a long document again is wasted there.
  it("is not what a re-embed does", async () => {
    await run(large("A"));
    const reads: number[] = [];
    const events = await run(large("A"), {
      force: true,
      replacementIdentity: { identity: DEFAULT_EMBEDDING, modelEpoch: 0, reembedOnly: true },
      progressiveExtractors: [rereading(reads)],
    });
    expect(reads).toEqual([]);
    expect(windows()).toContain("AaAaAa");
    expect(events.at(-1)).toMatchObject({
      result: { processedDocuments: 1, skippedDocuments: 0, vectorsPersisted: PAGES.totalPages },
    });
    expect(started()).toBe(false);
  });
});
