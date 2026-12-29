// A pod keeps answering while a changed large document is read again, and after a run that a killed
// process or a restart cut off: the new version is built beside the stored one, so the stored index
// is complete at every moment, and the store says so to whoever opens it next (FU-1223-04.8).

import { dirname, join } from "node:path";

import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import type {
  OpenAIEmbeddingAdapter,
  OpenAIEmbeddingBatchOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { capsuleCanAnswer } from "../capsule-answerability.js";
import {
  createCapsule,
  deleteCapsule,
  getCapsule,
  updateCapsuleState,
} from "../capsule-lifecycle.js";
import { readPdfDocumentBlob, readPdfDocumentBlobByContentHash } from "../document-blob-store.js";
import { documentIdFor } from "../discovery/index.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import {
  createDefaultParserRegistry,
  createProgressivePdfExtractor,
  syntheticProgressiveExtractor,
  type OcrPageResult,
  type ParserRegistry,
  type ProgressiveExtractionWindow,
  type ProgressiveExtractor,
} from "../parsers/index.js";
import { buildTextPdf } from "../parsers/parser-test-fixtures.js";
import { buildWorkbook, inlineCell, rowXml, sheetXml } from "../parsers/xlsx-workbook-fixtures.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { openKnowledgeStore, type KnowledgeStore } from "../store.js";

import { deterministicVector, happyAdapter } from "./_support.js";
import { selectExtractionCheckpoint } from "./checkpoint-persist.js";
import { selectRunningJobByCapsule } from "./job-persist.js";
import { readRunningIndexRecord } from "./running-index-record.js";
import { settleInterruptedPod } from "./settled-pod-state.js";
import { runIndexingJob } from "./orchestrator.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";

const ROOT = "/srv/meanwhile";
const POD = "cap-meanwhile" as KnowledgeCapsuleId;
const SOURCE = "src-meanwhile" as KnowledgeSourceId;
const LARGE = "manual.txt";
const NOTE = "note.md";
const PAGES = { totalPages: 6, pageChars: 12, pagesPerWindow: 2 } as const;
const PASSAGE = /^[A-Za-z]{12}$/u;

const large = (letter: string): string =>
  Array.from({ length: PAGES.totalPages }, (_, page) =>
    `${letter}${String.fromCharCode(0x61 + page)}`.repeat(PAGES.pageChars / 2),
  ).join("\n\n");
const SMALL = "A short manual.";

function workbook(label: string): Uint8Array {
  const rows = Array.from({ length: 60 }, (_, row) => {
    const number = row + 1;
    return rowXml(number, inlineCell(`A${String(number)}`, `${label} rule ${String(number)}`));
  });
  return buildWorkbook({ sheets: [{ name: "Rules", xml: sheetXml(rows.join("")) }] });
}

type Files = Readonly<Record<string, string | Uint8Array>>;

let store: KnowledgeStore;
let storeDirectory: string;
let log: KnowledgeLogEvent[];
let cleanups: (() => void)[];

beforeEach(() => {
  const fresh = freshStore();
  store = fresh.store;
  const main = store._internal.db.prepare("PRAGMA database_list").get();
  storeDirectory = dirname(String(main?.file));
  cleanups = [fresh.cleanup];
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
  for (const cleanup of cleanups.reverse()) cleanup();
});

/** Reads the pages like the shipped extractor and calls `onWindow` before and after each window. */
function extractorWith(onWindow: () => void = () => undefined): ProgressiveExtractor {
  const inner = syntheticProgressiveExtractor(PAGES);
  return {
    ...inner,
    matches: ({ extension }) => extension === ".txt" || extension === "txt",
    async *extractWindows(source, options): AsyncGenerator<ProgressiveExtractionWindow> {
      for await (const window of inner.extractWindows(source, options)) {
        onWindow();
        yield window;
        onWindow();
      }
    },
  };
}

/** Calls `onPassage` with the number of the passage before it is embedded. */
function adapterWith(
  onPassage: (count: number) => void,
  passage: RegExp = PASSAGE,
): OpenAIEmbeddingAdapter {
  const happy = happyAdapter();
  let count = 0;
  return {
    ...happy,
    request: (request): ReturnType<OpenAIEmbeddingAdapter["request"]> => {
      if (passage.test(request.input)) onPassage((count += 1));
      return happy.request(request);
    },
  };
}

async function run(
  files: Files,
  overrides: Partial<IndexingOptions> = {},
  onEvent: (event: IndexingEvent) => void = () => undefined,
): Promise<readonly IndexingEvent[]> {
  log = [];
  const events: IndexingEvent[] = [];
  for await (const event of runIndexingJob({
    capsuleId: POD,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(
      ROOT,
      Object.entries(files).map(([relativePath, content]) => ({ relativePath, content })),
    ),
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
  })) {
    events.push(event);
    onEvent(event);
  }
  return events;
}

function settleCutOffRun(): ReturnType<typeof settleInterruptedPod> {
  const job = selectRunningJobByCapsule(store._internal.db, POD);
  if (job === undefined) throw new Error("the cut-off run is missing");
  return settleInterruptedPod(store, POD, job.id);
}

const documentOf = (path: string): ReturnType<typeof documentIdFor> =>
  documentIdFor({ capsuleId: POD, sourceId: SOURCE, relativePath: path });

function answers(from: KnowledgeStore = store): boolean {
  const capsule = getCapsule(from, POD);
  return capsule !== undefined && capsuleCanAnswer(from, capsule);
}

const TABLES = [
  "document_texts",
  "document_text_windows",
  "pages",
  "parsed_units",
  "chunks",
  "chunk_lexical_index",
  "vectors",
] as const;

/** Every row a question can reach for one document. */
function index(
  path: string = LARGE,
  from: KnowledgeStore = store,
): Readonly<Record<string, unknown>> {
  const rows = (sql: string): readonly string[] =>
    from._internal.db
      .prepare(sql)
      .all({ d: String(documentOf(path)) })
      .map((row) => JSON.stringify(row))
      .sort((left, right) => left.localeCompare(right));
  return {
    ...Object.fromEntries(
      TABLES.map((table) => [table, rows(`SELECT * FROM ${table} WHERE document_id = :d`)]),
    ),
    documents: rows("SELECT content_hash, size_bytes, status FROM documents WHERE id = :d"),
  };
}

const checkpoint = (from: KnowledgeStore = store): ReturnType<typeof selectExtractionCheckpoint> =>
  selectExtractionCheckpoint(from._internal.db, POD, documentOf(LARGE));

let copies = 0;

/** The store as a process that is killed at this moment leaves it on the disk. */
function killedHere(): () => KnowledgeStore {
  const dbPath = join(storeDirectory, `killed-${String((copies += 1))}.db`);
  store._internal.db.prepare("VACUUM INTO ?").run(dbPath);
  return () => {
    const left = openKnowledgeStore({
      dbPath,
      logSink: { write: (event): void => void log.push(event) },
    });
    cleanups.push(() => {
      left.close();
    });
    return left;
  };
}

/** Kills the process while passage `at` of the new version is embedded, and restarts it. */
async function killedWhileEmbedding(files: Files, at = 3): Promise<KnowledgeStore> {
  let restart: (() => KnowledgeStore) | undefined;
  await run(files, {
    embeddingAdapter: adapterWith((count) => {
      if (count === at) restart = killedHere();
    }),
  });
  if (restart === undefined) throw new Error("the run never reached the passage");
  return restart();
}

const PREVIOUS = [
  ["a large document that changed", large("A"), large("B"), {}],
  ["a document that grew large", SMALL, large("B"), {}],
  ["an unchanged large document that is rebuilt", large("A"), large("A"), { force: true }],
  [
    "an unchanged large document that is cut again",
    large("A"),
    large("A"),
    { chunkingOptions: { maxTokens: 90 } },
  ],
] as const;

describe.each(PREVIOUS)("%s", (_name, first, second, overrides) => {
  it("answers from its previous version at every moment", async () => {
    await run({ [LARGE]: first });
    const before = index();
    const moments: { readonly answers: boolean; readonly index: unknown }[] = [];
    const look = (): void => void moments.push({ answers: answers(), index: index() });
    const events = await run(
      { [LARGE]: second },
      {
        ...overrides,
        progressiveExtractors: [extractorWith(look)],
        embeddingAdapter: adapterWith(look),
      },
    );

    expect(events.at(-1)).toMatchObject({
      kind: "job-completed",
      result: { processedDocuments: 1, failedDocuments: 0 },
    });
    expect(moments.length).toBeGreaterThanOrEqual(PAGES.totalPages);
    for (const moment of moments) expect(moment).toEqual({ answers: true, index: before });
    expect(answers()).toBe(true);
    expect(index().vectors).toHaveLength(PAGES.totalPages);
    if (first !== second) expect(JSON.stringify(index())).not.toBe(JSON.stringify(before));
    expect(checkpoint()).toMatchObject({
      phase: "complete",
      embeddedChunkCursor: PAGES.totalPages,
    });
    expect(log.find((event) => event.op === "indexing.document.embedded")).toMatchObject({
      correlationId: log.find((event) => event.op === "indexing.job.started")?.correlationId,
      extra: { replacedVectorCount: (before.vectors as readonly unknown[]).length },
    });
  });
});

describe("a pod whose large document is read again", () => {
  it("shows how far the new version is", async () => {
    await run({ [LARGE]: large("A") });
    const seen: unknown[] = [];
    await run(
      { [LARGE]: large("B") },
      {
        idSource: idsFrom("second"),
        embeddingAdapter: adapterWith(() => {
          const { jobId, phase, embeddedChunkCursor, totalPages } = checkpoint() ?? {};
          seen.push({ jobId, phase, embeddedChunkCursor, totalPages });
        }),
      },
    );
    expect(seen.at(-1)).toMatchObject({
      jobId: "second-1",
      phase: "embedding",
      embeddedChunkCursor: PAGES.totalPages - 1,
    });
  });

  it("does not answer on its first run", async () => {
    const seen: boolean[] = [];
    await run(
      { [LARGE]: large("A") },
      { embeddingAdapter: adapterWith(() => seen.push(answers())) },
    );
    expect(seen).toHaveLength(PAGES.totalPages);
    expect(seen).not.toContain(true);
  });
});

function idsFrom(name: string): () => string {
  let count = 0;
  return () => `${name}-${String((count += 1))}`;
}

it.each(["empty index", "earlier model"] as const)(
  "logs that a pod with an %s cannot answer during processing",
  async (reason) => {
    const empty = reason === "empty index";
    const files: Files = empty ? {} : { [NOTE]: "Notes on the earlier search model." };
    await run(files);
    expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
    const model = empty ? undefined : { modelId: "another-model", provider: "openai" };
    let answersAtStart: boolean | undefined;
    await run(files, { searchModel: () => model }, (event) => {
      if (event.kind === "job-started") answersAtStart = answers();
    });

    expect(answersAtStart).toBe(false);
    expect(log.find((event) => event.op === "indexing.job.started")?.extra).toMatchObject({
      answersMeanwhile: false,
    });
  },
);

describe("a pod whose run was cut off", () => {
  it("answers from its previous index until the run is continued, and during it", async () => {
    await run({ [LARGE]: large("A") });
    const before = index();
    store = await killedWhileEmbedding({ [LARGE]: large("B") });

    expect(getCapsule(store, POD)?.lifecycleState).toBe("indexing");
    expect(answers()).toBe(true);
    expect(index()).toEqual(before);

    const seen: boolean[] = [];
    const events = await run(
      { [LARGE]: large("B") },
      { embeddingAdapter: adapterWith(() => seen.push(answers())) },
    );
    expect(seen).toHaveLength(PAGES.totalPages);
    expect(seen).not.toContain(false);
    expect(log.find((event) => event.op === "indexing.job.started")).toMatchObject({
      extra: { answersMeanwhile: true },
    });
    expect(events.at(-1)?.kind).toBe("job-completed");
    expect(JSON.stringify(index())).not.toContain("AaAaAa");
  });

  it("keeps the complete previous workbook index if Keiko stops after chunking the new one", async () => {
    const path = "rules.xlsx";
    await run({ [path]: workbook("Previous") });
    const before = index(path);
    expect(before.vectors).toHaveLength(59);
    let restart: (() => KnowledgeStore) | undefined;
    await run({ [path]: workbook("Current") }, {}, (event) => {
      if (event.kind === "document-chunked") restart = killedHere();
    });
    if (restart === undefined) throw new Error("the workbook was never chunked");
    const cutOff = restart();
    expect(answers(cutOff)).toBe(true);
    expect(index(path, cutOff)).toEqual(before);
    expect(index(path)).not.toEqual(before);
  });

  it("limits each workbook context request to nearby rows", async () => {
    const contexts: string[] = [];
    await run(
      { "rules.xlsx": workbook("Workbook") },
      {
        contextualRetrieval: {
          enabled: true,
          modelId: "fixture-chat",
          documentContextMaxChars: 50,
          chatGateway: {
            chat: (request) => {
              const prompt = request.messages.find((message) => message.role === "user")?.content;
              const body =
                typeof prompt === "string"
                  ? /<document>\n([\s\S]*?)\n<\/document>/u.exec(prompt)?.[1]
                  : undefined;
              if (body !== undefined) contexts.push(body);
              return Promise.reject(new Error("fixture gateway is unavailable"));
            },
          },
        },
      },
    );
    expect(contexts).toHaveLength(59);
    expect(contexts.every((context) => context.length <= 50)).toBe(true);
    expect(contexts[0]).not.toContain("rule 60");
    expect(
      store._internal.db
        .prepare("SELECT code FROM parser_diagnostics WHERE code = ?")
        .get("CONTEXTUAL_RETRIEVAL_DEGRADED"),
    ).toEqual({ code: "CONTEXTUAL_RETRIEVAL_DEGRADED" });
  });

  it("publishes the parser version change with a replaced workbook", async () => {
    await run({ "rules.xlsx": workbook("Previous") });
    store._internal.db.exec("UPDATE documents SET parser_version = '1'");
    await run({ "rules.xlsx": workbook("Current") });
    expect(
      store._internal.db
        .prepare("SELECT code FROM parser_diagnostics WHERE code = ?")
        .get("PARSER_VERSION_CHANGED"),
    ).toEqual({ code: "PARSER_VERSION_CHANGED" });
  });

  function batchingAdapter(): OpenAIEmbeddingAdapter {
    const { vectorDimensions, modelId } = DEFAULT_EMBEDDING;
    return {
      ...happyAdapter(),
      requestBatch: ({ inputs }): Promise<OpenAIEmbeddingBatchOutcome> =>
        Promise.resolve({
          ok: true,
          value: inputs.map((input) => ({
            vector: deterministicVector(input, vectorDimensions),
            modelId,
          })),
        }),
    };
  }

  const heldTables = (suffix = ""): number =>
    store._internal.db
      .prepare("SELECT name FROM sqlite_temp_master WHERE name GLOB ?")
      .all(`held_version_*${suffix}`).length;

  it("holds both buffered versions in SQLite until publication and releases both", async () => {
    const path = "history.txt";
    const options = { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY };
    await run({ [path]: "Previous edition of the safety procedures. ".repeat(400) }, options);
    const count = store._internal.db.prepare("SELECT COUNT(*) AS n FROM vectors").get()?.n;
    if (typeof count !== "number" || count < 2)
      throw new Error("the fixture needs multiple vectors");
    // A partial index needs the in-place recovery path. Complete ones use the staging store.
    store._internal.db.exec("DELETE FROM vectors WHERE id = (SELECT id FROM vectors LIMIT 1)");
    const duringContext: number[] = [];
    const observed: number[] = [];
    await run(
      { [path]: "Current edition of the handling procedures. ".repeat(400) },
      {
        ...options,
        contextualRetrieval: {
          enabled: true,
          modelId: "fixture-chat",
          documentContextMaxChars: 50,
          chatGateway: {
            chat: () => {
              duringContext.push(heldTables("_document_texts"));
              return Promise.reject(new Error("fixture gateway is unavailable"));
            },
          },
        },
        embeddingAdapter: adapterWith(
          () => observed.push(heldTables("_document_texts")),
          /Current/u,
        ),
      },
    );
    // The failed context call writes a diagnostic. The amended copy must replace its predecessor.
    expect(duringContext).toContain(2);
    expect(observed).toContain(2);
    expect(log.find((event) => event.op === "indexing.document.embedded")).toMatchObject({
      correlationId: log.find((event) => event.op === "indexing.job.started")?.correlationId,
      extra: { replacedVectorCount: count - 1 },
    });
    expect(heldTables()).toBe(0);
  });

  it("releases the other snapshots when restoring one document fails on stop", async () => {
    const previous = "Earlier version of the safety procedures. ".repeat(400);
    const options = { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY };
    await run({ "a.txt": previous, "b.txt": previous + " B" }, options);
    const db = store._internal.db;
    db.exec("DELETE FROM vectors WHERE id IN (SELECT MIN(id) FROM vectors GROUP BY document_id)");
    let atStop = 0;
    const interrupted = run(
      { "a.txt": "New first.", "b.txt": "New second." },
      { ...options, batchSize: 64, embeddingAdapter: batchingAdapter() },
      (event) => {
        if (event.kind !== "document-discovered" || event.relativePath !== "b.txt") return;
        atStop = heldTables("_document_texts");
        db.exec(
          "CREATE TEMP TRIGGER refuse_restore BEFORE UPDATE ON documents " +
            "BEGIN SELECT RAISE(ABORT, 'refused'); END",
        );
        throw new Error("consumer stopped");
      },
    );
    await expect(interrupted).rejects.toThrow();
    expect(atStop).toBeGreaterThanOrEqual(2);
    expect(heldTables()).toBe(0);
  });

  const bufferedReplacements = [
    ["refresh", "updated edition", {}],
    ["full rebuild", "first edition", { force: true }],
    ["changed chunking", "first edition", { chunkingOptions: { maxTokens: 90 } }],
  ] as const;

  it.each(bufferedReplacements)(
    "survives a stop at chunk progress during the %s of a buffered document",
    async (_kind, contents, overrides) => {
      await run({ [NOTE]: "first edition" });
      const before = index(NOTE);
      let restart: (() => KnowledgeStore) | undefined;
      const events = await run({ [NOTE]: contents }, overrides, (event) => {
        if (event.kind === "document-chunked") restart = killedHere();
      });
      expect(events.at(-1)?.kind).toBe("job-completed");
      if (restart === undefined) throw new Error("the note never reached chunk progress");
      const cutOff = restart();
      const job = selectRunningJobByCapsule(cutOff._internal.db, POD);
      if (job === undefined) throw new Error("the cut-off run is missing");
      expect(index(NOTE, cutOff)).toEqual(before);
      expect(settleInterruptedPod(cutOff, POD, job.id)).toBe("ready");
      expect(answers(cutOff)).toBe(true);
    },
  );

  it("answers when a changed small document was being embedded", async () => {
    await run({ [NOTE]: "first edition" });
    const before = index(NOTE);
    let restart: (() => KnowledgeStore) | undefined;
    await run(
      { [NOTE]: "other edition" },
      { embeddingAdapter: adapterWith(() => (restart = killedHere()), /edition/u) },
    );
    if (restart === undefined) throw new Error("the run never embedded the note");
    store = restart();
    expect(answers()).toBe(true);
    expect(index(NOTE)).toEqual(before);
  });

  it("answers when a new document was being added", async () => {
    await run({ [NOTE]: "first edition" });
    store = await killedWhileEmbedding({ [NOTE]: "first edition", [LARGE]: large("B") });
    expect(answers()).toBe(true);
  });

  it("does not answer when it was its first run", async () => {
    store = await killedWhileEmbedding({ [NOTE]: "first edition", [LARGE]: large("A") });
    expect(getCapsule(store, POD)?.lifecycleState).toBe("indexing");
    expect(answers()).toBe(false);
    expect(settleCutOffRun()).toBe("error");
  });

  it("can finish a small document update after restarting its interrupted run", async () => {
    await run({ [NOTE]: "first edition" });
    const before = index(NOTE);
    let restart: (() => KnowledgeStore) | undefined;
    await run({ [NOTE]: "other edition" }, {}, (event) => {
      if (event.kind === "document-chunked") restart = killedHere();
    });
    if (restart === undefined) throw new Error("the note was never cut");
    store = restart();
    expect(settleCutOffRun()).toBe("ready");
    expect(index(NOTE)).toEqual(before);

    const events = await run({ [NOTE]: "other edition" });
    expect(events.at(-1)).toMatchObject({
      kind: "job-completed",
      result: { processedDocuments: 1 },
    });
    expect(index(NOTE)).not.toEqual(before);
    expect(answers()).toBe(true);
  });

  it("publishes a buffered PDF and its new preview together", async () => {
    const path = "rules.pdf";
    const before = buildTextPdf(["Previous operating procedures"]);
    const next = buildTextPdf(["Current operating procedures"]);
    const options = { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY };
    await run({ [path]: before }, options);
    const expectedBlob = (bytes: Uint8Array): { kind: string; blob: { bytes: Uint8Array } } => ({
      kind: "ok",
      blob: { bytes },
    });
    expect(readPdfDocumentBlob(store, POD, documentOf(path))).toMatchObject(expectedBlob(before));
    let restart: (() => KnowledgeStore) | undefined;
    const events = await run({ [path]: next }, options, (event) => {
      if (event.kind === "document-chunked") restart = killedHere();
    });
    if (restart === undefined) throw new Error("the replacement PDF was never chunked");
    expect(events.at(-1)).toMatchObject({
      kind: "job-completed",
      result: { processedDocuments: 1 },
    });
    expect(readPdfDocumentBlob(restart(), POD, documentOf(path))).toMatchObject(
      expectedBlob(before),
    );
    expect(readPdfDocumentBlob(store, POD, documentOf(path))).toMatchObject(expectedBlob(next));
  });

  it("keeps the prior index when a run ends as a file is refused for size", async () => {
    await run({ [LARGE]: large("A") });
    const before = index();
    let restart: (() => KnowledgeStore) | undefined;
    await run(
      { [LARGE]: large("B") },
      {
        largeDocumentPolicy: {
          ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
          largeFileThresholdBytes: SMALL.length + 1,
          maxRawFileBytes: SMALL.length + 2,
        },
        logSink: {
          write: (event): void => {
            if (event.op === "indexing.document.extraction-failed") restart = killedHere();
          },
        },
      },
    );
    if (restart === undefined) throw new Error("the replacement file was never refused");
    store = restart();
    expect(settleCutOffRun()).toBe("ready");
    expect(index()).toEqual(before);
    expect(answers()).toBe(true);
  });

  it("keeps an unchanged scan searchable if text recognition is interrupted", async () => {
    const path = "scan.png";
    const scan = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    const parserRegistry = (result: OcrPageResult): IndexingOptions["parserRegistry"] =>
      createDefaultParserRegistry({
        ocrAdapter: { kind: "ocr", ocrPage: () => Promise.resolve(result) },
      });
    await run(
      { [path]: scan },
      { parserRegistry: parserRegistry({ ok: true, text: "Invoice 17.", confidence: 1 }) },
    );
    const previous = index(path);
    expect(previous.vectors).toHaveLength(1);
    let restart: (() => KnowledgeStore) | undefined;
    await run(
      { [path]: scan },
      {
        force: true,
        parserRegistry: parserRegistry({ ok: false, reason: "engine-error" }),
        logSink: {
          write: (event): void => {
            if (event.op === "indexing.document.extraction-failed") restart = killedHere();
          },
        },
      },
    );
    if (restart === undefined) throw new Error("the recognition failure was never recorded");
    store = restart();
    expect(settleCutOffRun()).toBe("ready");
    expect(index(path)).toEqual(previous);
    expect(answers()).toBe(true);
  });

  it.each([true, false])(
    "rechecks a cut-off source while retaining undiscovered documents (all stored paths seen: %s)",
    async (allPathsSeen) => {
      const path = "scan.png";
      const scan = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
      const files = { [path]: scan, [NOTE]: "The separate manual remains in the index." };
      const recognize = (beforeReading: () => void = () => undefined): ParserRegistry =>
        createDefaultParserRegistry({
          ocrAdapter: {
            kind: "ocr",
            ocrPage: (): Promise<OcrPageResult> => {
              beforeReading();
              return Promise.resolve({ ok: true, text: "Invoice 17.", confidence: 1 });
            },
          },
        });
      await run(files, { parserRegistry: recognize() });
      expect(answers()).toBe(true);
      let restart: (() => KnowledgeStore) | undefined;
      await run(files, {
        force: true,
        parserRegistry: recognize(() => {
          restart = killedHere();
        }),
      });
      if (restart === undefined) throw new Error("the read did not reach OCR");
      store = restart();
      expect(readRunningIndexRecord(store._internal.db, POD)?.inspections).toEqual([
        expect.objectContaining({ sourceId: SOURCE }),
      ]);
      expect(settleCutOffRun()).toBe("error");
      expect(answers()).toBe(false);
      const note = index(NOTE);
      expect(note.vectors).toHaveLength(1);

      const events = await run(allPathsSeen ? files : { [path]: scan }, {
        retainUndiscoveredDocuments: true,
        parserRegistry: recognize(),
      });
      expect(events.at(-1)?.kind).toBe("job-completed");
      expect(index(NOTE)).toEqual(note);
      expect(answers()).toBe(allPathsSeen);
      expect(log.find((event) => event.op === "indexing.source.completed")).toMatchObject({
        extra: { inspectionResolved: allPathsSeen },
      });
      expect(readRunningIndexRecord(store._internal.db, POD)?.inspections === undefined).toBe(
        allPathsSeen,
      );
    },
  );

  it("keeps the previous PDF index when stopping inside OCR of its textless replacement", async () => {
    const path = "minutes.pdf";
    const before = buildTextPdf([""]);
    const replacement = buildTextPdf(["", ""]);
    const options = { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY };
    await run(
      { [path]: before },
      {
        ...options,
        parserRegistry: createDefaultParserRegistry({
          ocrAdapter: {
            kind: "ocr",
            ocrPage: (): Promise<OcrPageResult> =>
              Promise.resolve({ ok: true, text: "Previous readable minutes", confidence: 1 }),
          },
        }),
      },
    );
    const previous = index(path);
    expect(previous.vectors).toHaveLength(1);
    const controller = new AbortController();
    let read = false;
    const events = await run(
      { [path]: replacement },
      {
        ...options,
        signal: controller.signal,
        parserRegistry: createDefaultParserRegistry({
          ocrAdapter: {
            kind: "ocr",
            ocrPage: (): Promise<OcrPageResult> => {
              read = true;
              controller.abort();
              return Promise.resolve({ ok: false, reason: "engine-error" });
            },
          },
        }),
      },
    );
    expect(read).toBe(true);
    expect(events.at(-1)?.kind).toBe("job-cancelled");
    expect(index(path)).toEqual(previous);
    expect(readPdfDocumentBlob(store, POD, documentOf(path))).toMatchObject({
      kind: "ok",
      blob: { bytes: before },
    });
  });

  it("keeps a progressive PDF withdrawn if the process stops as the failure is recorded", async () => {
    const path = "policy.pdf";
    const open = buildTextPdf(["Internal policy"]);
    const closed = buildTextPdf(["Internal policy"], { encrypted: true });
    const note = { [NOTE]: "Status notes for the team." };
    await run(
      { ...note, [path]: open },
      { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY },
    );
    const id = documentOf(path);
    const stored = readPdfDocumentBlob(store, POD, id);
    if (stored.kind !== "ok") throw new Error("the original PDF was never stored");
    const otherBefore = index(NOTE);
    expect(answers()).toBe(true);

    let restart: (() => KnowledgeStore) | undefined;
    await run(
      { ...note, [path]: closed },
      {
        progressiveExtractors: [createProgressivePdfExtractor()],
        logSink: {
          write: (event): void => {
            if (event.op === "indexing.document.extraction-failed") restart = killedHere();
          },
        },
      },
    );
    if (restart === undefined) throw new Error("the protection failure was never recorded");
    store = restart();
    settleCutOffRun();
    expect(readPdfDocumentBlob(store, POD, id)).toEqual({ kind: "missing" });
    expect(readPdfDocumentBlobByContentHash(store, POD, stored.blob.contentHash)).toEqual({
      kind: "missing",
    });
    expect(selectExtractionCheckpoint(store._internal.db, POD, id)).toBeUndefined();
    expect(index(path)).toMatchObject({
      chunks: [],
      document_texts: [],
      vectors: [],
    });
    expect(index(NOTE)).toEqual(otherBefore);
    expect(answers()).toBe(true);
  });

  it("withholds the index when the store refuses a definitive document withdrawal", async () => {
    const path = "policy.pdf";
    const open = buildTextPdf(["Internal policy"]);
    const closed = buildTextPdf(["Internal policy"], { encrypted: true });
    const note = { [NOTE]: "Status notes for the team." };
    await run(
      { ...note, [path]: open },
      { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY },
    );
    expect(answers()).toBe(true);
    const original = readPdfDocumentBlob(store, POD, documentOf(path));
    if (original.kind !== "ok") throw new Error("the original PDF was never stored");
    store._internal.db.exec(
      "CREATE TRIGGER refuse_withdrawal BEFORE UPDATE OF status ON documents " +
        "WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );

    await run(
      { ...note, [path]: closed },
      { progressiveExtractors: [createProgressivePdfExtractor()] },
    );

    store = killedHere()();
    expect(getCapsule(store, POD)?.lifecycleState).toBe("error");
    expect(answers()).toBe(false);
    expect(log.some(({ op, errorKind }) => op === "indexing.job.finished" && errorKind)).toBe(true);
    const withheld = { kind: "unreadable", reason: "source-unverified" };
    expect(readPdfDocumentBlob(store, POD, documentOf(path))).toEqual(withheld);
    expect(readPdfDocumentBlobByContentHash(store, POD, original.blob.contentHash)).toEqual(
      withheld,
    );

    const retriedActivity: KnowledgeLogEvent[] = [];
    let answersAfterWithdrawal: boolean | undefined;
    const retried = await run(note, {
      readsNoSource: true,
      logSink: {
        write: (event): void => {
          retriedActivity.push(event);
          if (event.op === "indexing.document.withdrawn") answersAfterWithdrawal = answers();
        },
      },
    });
    expect(retried.some(({ kind }) => kind === "document-discovered")).toBe(false);
    expect(retriedActivity.find(({ op }) => op === "indexing.job.started")?.extra).toMatchObject({
      answersMeanwhile: false,
    });
    expect(answersAfterWithdrawal).toBe(true);
    expect(index(path).documents).toEqual([]);
    expect(readRunningIndexRecord(store._internal.db, POD)).toBeUndefined();
    expect(answers()).toBe(true);
  });

  it.each(["protected PDF", "path outside the source"] as const)(
    "requires revalidation when the store cannot record its decision for a %s",
    async (sourceDecision) => {
      const path = "policy.pdf";
      const original = buildTextPdf(["Internal policy"]);
      const revised = buildTextPdf(["Internal policy"], { encrypted: true });
      const note = { [NOTE]: "Status notes for the team." };
      await run(
        { ...note, [path]: original },
        {
          largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
        },
      );
      expect(answers()).toBe(true);
      const stored = readPdfDocumentBlob(store, POD, documentOf(path));
      if (stored.kind !== "ok") throw new Error("the original PDF was never stored");
      store._internal.db.exec(
        "CREATE TRIGGER refuse_decision BEFORE INSERT ON schema_meta " +
          "WHEN NEW.key LIKE 'interrupted_index:%' AND json_type(NEW.value, '$.withdrawal') = 'object' " +
          "BEGIN SELECT RAISE(ABORT, 'injected'); END; " +
          "CREATE TRIGGER refuse_outcome BEFORE UPDATE OF status ON documents " +
          "WHEN NEW.status = 'failed' BEGIN SELECT RAISE(ABORT, 'injected'); END",
      );

      const source =
        sourceDecision === "protected PDF"
          ? { progressiveExtractors: [createProgressivePdfExtractor()] }
          : {
              workspaceFs: memoryFs(ROOT, [
                { relativePath: NOTE, content: note[NOTE] },
                {
                  relativePath: path,
                  content: original,
                  realPathOverride: "/unrelated/policy.pdf",
                },
              ]),
            };
      await expect(run({ ...note, [path]: revised }, source)).rejects.toThrow();

      store = killedHere()();
      expect(answers()).toBe(false);
      const withheld = { kind: "unreadable", reason: "source-unverified" };
      expect(readPdfDocumentBlob(store, POD, documentOf(path))).toEqual(withheld);
      expect(readPdfDocumentBlobByContentHash(store, POD, stored.blob.contentHash)).toEqual(
        withheld,
      );
      expect(settleCutOffRun()).toBe("error");
      const stateSettled = log.find(({ op }) => op === "indexing.pod.state-settled");
      expect(stateSettled?.extra).toMatchObject({
        podState: "error",
        sourceInspectionPending: true,
      });

      store._internal.db.exec("DROP TRIGGER refuse_decision; DROP TRIGGER refuse_outcome;");
      await run(note, { readsNoSource: true });
      expect(answers()).toBe(false);
      await run({ ...note, [path]: revised }, source);
      expect(index(path).vectors).toEqual([]);
      expect(answers()).toBe(true);
    },
  );

  it("withdraws a document when SQLite only refuses the pending record", async () => {
    const path = "policy.pdf";
    const open = buildTextPdf(["Internal policy"]);
    const closed = buildTextPdf(["Internal policy"], { encrypted: true });
    const note = { [NOTE]: "Status notes for the team." };
    await run(
      { ...note, [path]: open },
      { largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY },
    );
    const original = readPdfDocumentBlob(store, POD, documentOf(path));
    if (original.kind !== "ok") throw new Error("the original PDF was never stored");
    store._internal.db.exec(
      "CREATE TRIGGER refuse_pending BEFORE INSERT ON schema_meta " +
        "WHEN NEW.key LIKE 'interrupted_index:%' AND json_type(NEW.value, '$.withdrawal') = 'object' " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    await run(
      { ...note, [path]: closed },
      { progressiveExtractors: [createProgressivePdfExtractor()] },
    );

    expect(readPdfDocumentBlobByContentHash(store, POD, original.blob.contentHash).kind).toBe(
      "missing",
    );
    expect(index(path).vectors).toEqual([]);
    expect(answers()).toBe(true);
    const withdrawal = log.find(({ op }) => op === "indexing.document.withdrawn");
    expect(withdrawal?.errorKind).toBeDefined();
    expect(withdrawal?.extra).toMatchObject({ reason: "ENCRYPTED_DOCUMENT" });
  });

  it("keeps the bounded checkpoint held when flushing a buffered replacement", async () => {
    const buffered = "first.md";
    await run({ [buffered]: "first edition", [LARGE]: large("A") });
    const previousBounded = index(LARGE);
    const previousCheckpoint = checkpoint();
    const embeddingAdapter = batchingAdapter();
    let restart: (() => KnowledgeStore) | undefined;
    await run(
      { [buffered]: "other edition", [LARGE]: large("B") },
      { batchSize: 12, embeddingAdapter },
      (event) => {
        if (event.kind !== "document-embedded" || event.documentId !== documentOf(buffered)) return;
        expect(readRunningIndexRecord(store._internal.db, POD)?.held?.documentId).toBe(
          documentOf(LARGE),
        );
        restart = killedHere();
      },
    );
    if (restart === undefined) throw new Error("the buffered note was never published");
    store = restart();
    expect(settleCutOffRun()).toBe("ready");
    expect(index(LARGE)).toEqual(previousBounded);
    expect(checkpoint()).toEqual(previousCheckpoint);
    expect(answers()).toBe(true);
  });

  it("is ready again when its run cannot be continued", async () => {
    await run({ [LARGE]: large("A") });
    store = await killedWhileEmbedding({ [LARGE]: large("B") }, 1);
    log = [];
    expect(settleCutOffRun()).toBe("ready");
    expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
    expect(answers()).toBe(true);
  });

  it("does not settle a terminal job again after the Pod moves to a different state", async () => {
    await run({ [LARGE]: large("A") });
    store = await killedWhileEmbedding({ [LARGE]: large("B") }, 1);
    const job = selectRunningJobByCapsule(store._internal.db, POD);
    if (job === undefined) throw new Error("the cut-off run is missing");
    expect(settleInterruptedPod(store, POD, job.id)).toBe("ready");
    updateCapsuleState(store, POD, "stale");
    expect(settleInterruptedPod(store, POD, job.id)).toBeUndefined();
    expect(getCapsule(store, POD)?.lifecycleState).toBe("stale");
  });

  // The place shown for the cut-off update belongs to a version that is gone with the process.
  it("keeps no trace of the cut-off version when the file is back to the stored one", async () => {
    await run({ [LARGE]: large("A") });
    const stored = checkpoint();
    store = await killedWhileEmbedding({ [LARGE]: large("B") });
    expect(checkpoint()?.phase).toBe("embedding");

    await run({ [LARGE]: large("A") });
    expect(checkpoint()).toEqual(stored);
    expect(records()).toBe(0);
  });

  // A document that brings the process down each time must not do so forever.
  it("spends one of the bounded retries each time the process dies", async () => {
    await run({ [LARGE]: large("A") });
    const before = index();
    const retries: (number | undefined)[] = [];
    const dieWhileReading = async (): Promise<readonly IndexingEvent[]> => {
      let restart: (() => KnowledgeStore) | undefined;
      let windows = 0;
      const events = await run(
        { [LARGE]: large("B") },
        {
          progressiveExtractors: [
            extractorWith(() => {
              if ((windows += 1) === 3) restart = killedHere();
            }),
          ],
        },
      );
      if (restart !== undefined) store = restart();
      retries.push(checkpoint()?.retryCount);
      return events;
    };
    for (let death = 0; death <= DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRetryCount; death += 1) {
      await dieWhileReading();
    }
    expect(retries).toEqual([0, 1, 2, 3]);
    const events = await dieWhileReading();
    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(1);
    expect(index()).toEqual({ ...before, documents: index().documents });
    expect(answers()).toBe(true);
  });

  // What the new version has embedded is lost with the process, so it is no progress: the retries
  // must still run out.
  it("spends the bounded retries when the process dies while the new version is embedded", async () => {
    await run({ [LARGE]: large("A") });
    const before = index();
    const retries: (number | undefined)[] = [];
    const dieWhileEmbedding = async (): Promise<readonly IndexingEvent[]> => {
      let restart: (() => KnowledgeStore) | undefined;
      const events = await run(
        { [LARGE]: large("B") },
        {
          embeddingAdapter: adapterWith((count) => {
            if (count === 3) restart = killedHere();
          }),
        },
      );
      if (restart !== undefined) store = restart();
      retries.push(checkpoint()?.retryCount);
      return events;
    };
    for (let death = 0; death <= DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRetryCount; death += 1) {
      await dieWhileEmbedding();
    }
    expect(retries).toEqual([0, 1, 2, 3]);
    const events = await dieWhileEmbedding();
    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(1);
    expect(index()).toEqual({ ...before, documents: index().documents });
    expect(answers()).toBe(true);
  });

  it("shows the stored version again once the cut-off run is given up, and still counts its retries", async () => {
    await run({ [LARGE]: large("A") });
    const stored = checkpoint();
    const previous = index();
    let failures = 0;
    for (
      let death = 0;
      death <= DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY.maxRetryCount + 1;
      death += 1
    ) {
      let restart: (() => KnowledgeStore) | undefined;
      const events = await run(
        { [LARGE]: large("B") },
        {
          embeddingAdapter: adapterWith((count) => {
            if (count === 3) restart = killedHere();
          }),
        },
      );
      failures = events.filter((event) => event.kind === "document-failed").length;
      if (restart === undefined) break;
      store = restart();
      expect(settleCutOffRun()).toBe("ready");
      // The published cursors return. The retry field reports the last reading's admission.
      expect(checkpoint()).toEqual({ ...stored, retryCount: death });
    }
    expect(failures).toBe(1);
    expect(index()).toMatchObject({
      document_text_windows: previous.document_text_windows,
      vectors: previous.vectors,
    });
    expect(answers()).toBe(true);
  });

  it.each(["pause before reading", "pause while embedding", "refresh another source"] as const)(
    "keeps the retries of a staged update through %s",
    async (interveningRun) => {
      await run({ [LARGE]: large("A") });
      const stored = checkpoint();
      const previous = index();
      store = await killedWhileEmbedding({ [LARGE]: large("B") });
      settleCutOffRun();
      if (interveningRun === "refresh another source") {
        const other = "src-other" as KnowledgeSourceId;
        addSourceToCapsule(store, POD, {
          id: other,
          displayName: "Other",
          tags: [],
          scope: folderScope(ROOT),
        });
        const events = await run({ [NOTE]: "Notes from another source." }, { sourceIds: [other] });
        expect(events.at(-1)?.kind).toBe("job-completed");
      } else {
        const controller = new AbortController();
        const events = await run(
          { [LARGE]: large("B") },
          {
            signal: controller.signal,
            ...(interveningRun === "pause while embedding"
              ? {
                  embeddingAdapter: adapterWith(() => {
                    controller.abort();
                  }),
                }
              : {}),
          },
          ({ kind }) => {
            if (interveningRun === "pause before reading" && kind === "job-started")
              controller.abort();
          },
        );
        expect(events.at(-1)?.kind).toBe("job-cancelled");
      }
      const projectedRetries = interveningRun === "pause while embedding" ? 1 : 0;
      expect(checkpoint()).toEqual({ ...stored, retryCount: projectedRetries });
      expect(index()).toMatchObject({
        document_text_windows: previous.document_text_windows,
        vectors: previous.vectors,
      });
      expect(answers()).toBe(true);

      store = await killedWhileEmbedding({ [LARGE]: large("B") });

      expect(checkpoint()?.retryCount).toBe(1);
    },
  );

  it("charges a retry when a staged update stops after cutting its unpublished passages", async () => {
    await run({ [LARGE]: large("A") });
    store = await killedWhileEmbedding({ [LARGE]: large("B") });
    let restart: (() => KnowledgeStore) | undefined;
    await run({ [LARGE]: large("B") }, {}, ({ kind }) => {
      if (kind === "document-chunked") restart = killedHere();
    });
    if (restart === undefined) throw new Error("the replacement was never chunked");
    store = restart();
    expect(checkpoint()).toMatchObject({ phase: "extracted", retryCount: 1 });

    store = await killedWhileEmbedding({ [LARGE]: large("B") });

    expect(checkpoint()?.retryCount).toBe(2);
  });

  it("logs what the cut-off version had got to, not the stored one, when it is read again", async () => {
    await run({ [LARGE]: large("A") });
    for (let death = 0; death < 2; death += 1) {
      store = await killedWhileEmbedding({ [LARGE]: large("B") });
    }
    await run({ [LARGE]: large("B") });
    expect(log.find((event) => event.op === "indexing.document.extraction-started")).toMatchObject({
      extra: { retryCount: 1 },
    });
  });

  it("leaves nothing behind when the pod is deleted", async () => {
    await run({ [LARGE]: large("A") });
    store = await killedWhileEmbedding({ [LARGE]: large("B") });
    expect(records()).toBe(1);
    deleteCapsule(store, POD);
    expect(records()).toBe(0);
  });
});

function records(): number {
  return store._internal.db
    .prepare("SELECT key FROM schema_meta WHERE key LIKE 'interrupted_index:%'")
    .all().length;
}
