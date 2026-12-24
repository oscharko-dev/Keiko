// A pod that is processed again keeps answering. At every moment a question can reach it, each of its
// documents must have a complete index, the previous version or the new one, and nothing that goes
// wrong in the run may take a document's previous version away.

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  NormalizedResponse,
  OpenAIEmbeddingAdapter,
  OpenAIEmbeddingBatchOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { capsuleCanAnswer } from "../capsule-answerability.js";
import { createCapsule, getCapsule } from "../capsule-lifecycle.js";
import { documentIdFor } from "../discovery/index.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import { createDefaultParserRegistry } from "../parsers/index.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import type { KnowledgeStore } from "../store.js";

import { holdPodForIndexing } from "./active-runs.js";
import { deterministicVector } from "./_support.js";
import {
  DOCUMENT_INTERNAL_ERROR_CODE,
  INDEXING_INTERNAL_ERROR_CODE,
  runIndexingJob,
} from "./orchestrator.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";

const ROOT = "/srv/answering";
const POD = "cap-answering" as KnowledgeCapsuleId;
const SOURCE = "src-answering" as KnowledgeSourceId;
const NAMES = ["a.txt", "b.txt", "c.txt"] as const;

type Files = readonly { readonly relativePath: string; readonly content: string }[];
const files = (edition: string, names: readonly string[] = NAMES): Files =>
  names.map((name) => ({ relativePath: name, content: `Document ${name}, ${edition} edition.` }));

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** Every document request calls `onRequest` first, on a later turn of the event loop. */
function adapterWith(onRequest: () => void = () => undefined): OpenAIEmbeddingAdapter {
  const vector = (input: string): { readonly vector: Float32Array; readonly modelId: string } => ({
    vector: deterministicVector(input, DEFAULT_EMBEDDING.vectorDimensions),
    modelId: DEFAULT_EMBEDDING.modelId,
  });
  return {
    endpoint: "https://example.test/v1",
    apiKey: ["sk-", "test"].join(""),
    request: (request) => Promise.resolve({ ok: true, value: vector(request.input) }),
    requestBatch: async (request): Promise<OpenAIEmbeddingBatchOutcome> => {
      await new Promise((resolve) => setImmediate(resolve));
      if (request.inputs.some((input) => input.includes("Document"))) onRequest();
      return { ok: true, value: request.inputs.map(vector) };
    },
  };
}

/** Contextual retrieval whose chat model answers with what `context` returns. */
function contextFrom(
  context: () => Promise<string>,
): NonNullable<IndexingOptions["contextualRetrieval"]> {
  const chat = async (): Promise<NormalizedResponse> =>
    ({ content: await context() }) as NormalizedResponse;
  return { enabled: true, modelId: "context-model", chatGateway: { chat } };
}

function openPod(): KnowledgeStore {
  const { store, cleanup } = freshStore();
  cleanups.push(cleanup);
  createCapsule(
    store,
    sampleCapsuleInput({ id: POD, modelUsePolicy: standardPodModelUsePolicy() }),
  );
  addSourceToCapsule(store, POD, {
    id: SOURCE,
    displayName: "texts",
    tags: [],
    scope: folderScope(ROOT),
  });
  return store;
}

/** The files, with a call each time the content of one is read. */
function fsWithReads(content: Files, onRead: () => void): IndexingOptions["workspaceFs"] {
  const fs = memoryFs(ROOT, content);
  const observed = <Args extends readonly unknown[], Result>(
    read: ((...args: Args) => Result) | undefined,
  ): ((...args: Args) => Result) => {
    if (read === undefined) throw new Error("expected the reader");
    return (...args): Result => {
      onRead();
      return read(...args);
    };
  };
  return {
    ...fs,
    readFileUtf8: observed(fs.readFileUtf8),
    readFileBytes: observed(fs.readFileBytes),
    readFileRange: observed(fs.readFileRange),
  };
}

async function run(
  store: KnowledgeStore,
  content: Files,
  overrides: Partial<IndexingOptions> = {},
): Promise<readonly IndexingEvent[]> {
  const events: IndexingEvent[] = [];
  for await (const event of runIndexingJob({
    capsuleId: POD,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(ROOT, content),
    embeddingAdapter: adapterWith(),
    embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
    ...overrides,
  })) {
    events.push(event);
  }
  return events;
}

function answers(store: KnowledgeStore): boolean {
  const capsule = getCapsule(store, POD);
  return capsule !== undefined && capsuleCanAnswer(store, capsule);
}

/** The edition each document answers with now, and whether every chunk of it has its vector. */
function index(store: KnowledgeStore): Readonly<Record<string, string>> {
  const db = store._internal.db;
  return Object.fromEntries(
    NAMES.map((name) => {
      const id = documentIdFor({ capsuleId: POD, sourceId: SOURCE, relativePath: name });
      const scope = { c: String(POD), d: String(id) };
      const count = (table: string): number =>
        (
          db
            .prepare(
              `SELECT COUNT(*) AS n FROM ${table} WHERE capsule_id = :c AND document_id = :d`,
            )
            .get(scope) as { readonly n: number }
        ).n;
      const text = db
        .prepare(
          "SELECT normalized_text AS t FROM document_texts WHERE capsule_id = :c AND document_id = :d",
        )
        .get(scope) as { readonly t: string } | undefined;
      const edition = /, (\w+) edition/u.exec(text?.t ?? "")?.[1] ?? "none";
      const complete =
        count("chunks") > 0 &&
        count("vectors") === count("chunks") &&
        count("chunk_lexical_index") === count("chunks");
      return [name, complete ? edition : `${edition}, incomplete`];
    }),
  );
}

const all = (edition: string): Readonly<Record<string, string>> =>
  Object.fromEntries(NAMES.map((name) => [name, edition]));

describe("a pod that is processed again", () => {
  it.each([
    ["a changed document set", files("second"), false],
    ["a full re-embed of unchanged files", files("first"), true],
  ])("has a complete index of every document throughout: %s", async (_name, content, force) => {
    const store = openPod();
    await run(store, files("first"));
    const seen: { readonly answers: boolean; readonly index: Readonly<Record<string, string>> }[] =
      [];
    const events = await run(store, content, {
      force,
      batchSize: 1,
      concurrency: 1,
      embeddingAdapter: adapterWith(() => {
        seen.push({ answers: answers(store), index: index(store) });
      }),
    });

    expect(events.at(-1)).toMatchObject({ kind: "job-completed" });
    expect(seen.length).toBeGreaterThanOrEqual(NAMES.length);
    for (const moment of seen) {
      expect(moment.answers).toBe(true);
      expect(Object.values(moment.index).join()).not.toMatch(/incomplete|none/u);
    }
    expect(seen[0]?.index).toEqual(all("first"));
    expect(index(store)).toEqual(all(force ? "first" : "second"));
  });

  // Context is one chat-model call per passage: for a long document that is minutes, not a moment.
  it("answers from the previous version while the context of the new one is written", async () => {
    const store = openPod();
    await run(store, files("first"));
    const seen: { readonly answers: boolean; readonly index: Readonly<Record<string, string>> }[] =
      [];
    const events = await run(store, files("second"), {
      contextualRetrieval: contextFrom(async () => {
        await new Promise((resolve) => setImmediate(resolve));
        seen.push({ answers: answers(store), index: index(store) });
        return "Contextword";
      }),
    });

    expect(events.at(-1)).toMatchObject({ kind: "job-completed" });
    expect(seen).toHaveLength(NAMES.length);
    expect(seen[0]).toEqual({ answers: true, index: all("first") });
    for (const moment of seen) {
      expect(moment.answers).toBe(true);
      expect(Object.values(moment.index).join()).not.toMatch(/incomplete|none/u);
    }
    expect(index(store)).toEqual(all("second"));
    const rows = (sql: string): unknown => store._internal.db.prepare(sql).get();
    expect(rows("SELECT COUNT(*) AS n FROM chunks WHERE context_status = 'generated'")).toEqual({
      n: NAMES.length,
    });
    expect(
      rows("SELECT COUNT(*) AS n FROM chunk_lexical_index WHERE text LIKE '%ontextword%'"),
    ).toEqual({ n: NAMES.length });
  });

  it.each(["failed", "stopped"])(
    "keeps every previous version when writing the context is %s",
    async (ending) => {
      const store = openPod();
      await run(store, files("first"));
      const controller = new AbortController();
      const events = await run(store, files("second"), {
        signal: controller.signal,
        contextualRetrieval: {
          ...contextFrom(() => {
            if (ending === "stopped") controller.abort();
            return Promise.reject(new Error("no answer"));
          }),
          strict: true,
        },
      });

      expect(events.at(-1)?.kind).toBe(ending === "stopped" ? "job-cancelled" : "job-failed");
      expect(index(store)).toEqual(all("first"));
      expect(answers(store)).toBe(true);
      // Stopping is no failure of the document that was being worked on.
      const failed = store._internal.db
        .prepare("SELECT COUNT(*) AS n FROM documents WHERE status = 'failed'")
        .get();
      expect(failed).toEqual({ n: ending === "stopped" ? 0 : NAMES.length });
    },
  );

  // Not strict: a passage without a context is stored as it is. A stop must not count as one, or the
  // next run takes the bare passages for finished and never asks for their context.
  it("asks for every context again after a stop in the middle of them", async () => {
    const store = openPod();
    const controller = new AbortController();
    const log: KnowledgeLogEvent[] = [];
    await run(store, files("first"), {
      signal: controller.signal,
      logSink: { write: (event): void => void log.push(event) },
      contextualRetrieval: contextFrom(() => {
        controller.abort();
        return Promise.reject(new Error("aborted"));
      }),
    });
    expect(log.find((event) => event.op === "indexing.chunking.failed")?.extra).toMatchObject({
      cancelled: true,
    });
    let asked = 0;
    await run(store, files("first"), {
      contextualRetrieval: contextFrom(() => {
        asked += 1;
        return Promise.resolve("Contextword");
      }),
    });
    expect(asked).toBe(NAMES.length);
  });

  // The new version could not be set aside. Going on would clear its rows and leave the document with
  // neither version; the run ends instead, with the new rows in place.
  // A full disk also ends the transaction itself (`ROLLBACK`), and that must not hide the cause.
  it.each(["ABORT", "ROLLBACK"])("ends the run when putting back ends in %s", async (raised) => {
    const store = openPod();
    await run(store, files("first"));
    store._internal.db.exec(
      "CREATE TRIGGER fail_restore BEFORE INSERT ON document_texts " +
        `WHEN NEW.normalized_text LIKE '%first edition%' BEGIN SELECT RAISE(${raised}, 'injected'); END`,
    );
    const events = await run(store, files("second"));

    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: INDEXING_INTERNAL_ERROR_CODE },
    });
    expect(events.filter((event) => event.kind === "document-failed")).toEqual([]);
    expect(index(store)["a.txt"]).toMatch(/^second/u);
    const chunks = store._internal.db
      .prepare("SELECT COUNT(*) AS n FROM chunks WHERE document_id = :d")
      .get({
        d: String(documentIdFor({ capsuleId: POD, sourceId: SOURCE, relativePath: "a.txt" })),
      });
    expect(chunks).toEqual({ n: 1 });
  });

  it("does not answer during its first processing", async () => {
    const store = openPod();
    const seen: boolean[] = [];
    await run(store, files("first"), {
      batchSize: 1,
      embeddingAdapter: adapterWith(() => seen.push(answers(store))),
    });

    expect(seen).not.toContain(true);
    expect(answers(store)).toBe(true);
  });

  it("keeps the previous version of a changed document when the run is stopped", async () => {
    const store = openPod();
    await run(store, files("first"));
    const controller = new AbortController();
    const events = await run(store, files("second"), {
      signal: controller.signal,
      embeddingAdapter: adapterWith(() => {
        controller.abort();
      }),
    });

    expect(events.at(-1)?.kind).toBe("job-cancelled");
    expect(index(store)).toEqual(all("first"));
  });

  // The stop used to be seen after the changed file had replaced its rows and before anything held
  // its previous version responsible: the document was gone from every later answer.
  it.each([1, 2, 3])("keeps every previous version when stopped at read %i", async (stopAt) => {
    const store = openPod();
    await run(store, files("first"));
    const controller = new AbortController();
    let read = 0;
    const events = await run(store, files("second"), {
      signal: controller.signal,
      workspaceFs: fsWithReads(files("second"), () => {
        read += 1;
        if (read === stopAt) controller.abort();
      }),
    });

    expect(read).toBeGreaterThanOrEqual(stopAt);
    expect(events.at(-1)?.kind).toBe("job-cancelled");
    expect(Object.values(index(store)).join()).not.toMatch(/incomplete|none/u);
  });

  // A file caught half-saved fails; its text of yesterday still answers.
  it("keeps the previous version of a file that can no longer be read as a document", async () => {
    const store = openPod();
    const saved = (content: string): Files => [{ relativePath: "plan.json", content }];
    const stored = (): unknown =>
      store._internal.db
        .prepare(
          "SELECT status, (SELECT COUNT(*) FROM vectors) AS vectors, " +
            "(SELECT COUNT(*) FROM chunks) AS chunks FROM documents",
        )
        .all();
    await run(store, saved('{"plan":"first edition"}'));
    expect(stored()).toEqual([{ status: "extracted", vectors: 1, chunks: 1 }]);

    const events = await run(store, saved('{"plan":"second edi'));

    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(1);
    expect(stored()).toEqual([{ status: "failed", vectors: 1, chunks: 1 }]);
    expect(answers(store)).toBe(true);
    await run(store, saved('{"plan":"second edition"}'));
    expect(stored()).toEqual([{ status: "extracted", vectors: 1, chunks: 1 }]);
  });

  // Writing the progress of finished documents failed inside the handling of the next one, which was
  // then taken for the broken document and lost its previous version.
  it("loses no document when the store fails while finished documents are settled", async () => {
    const store = openPod();
    await run(store, files("first"));
    store._internal.db.exec(
      "CREATE TRIGGER fail_progress BEFORE UPDATE OF processed_documents ON indexing_jobs " +
        "WHEN NEW.processed_documents = 2 AND NEW.status = 'running' AND NEW.finished_at IS NULL " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const events = await run(store, files("second"), { batchSize: 2, concurrency: 1 });

    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: INDEXING_INTERNAL_ERROR_CODE },
    });
    expect(Object.values(index(store)).join()).not.toMatch(/incomplete|none/u);
    expect(events.filter((event) => event.kind === "document-failed")).toEqual([]);
  });

  it("stops after the same internal error in document after document", async () => {
    const store = openPod();
    const names = Array.from({ length: 8 }, (_, position) => `n${String(position)}.txt`);
    store._internal.db.exec(
      "CREATE TRIGGER fail_chunks BEFORE INSERT ON chunk_lexical_index " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const log: KnowledgeLogEvent[] = [];
    const events = await run(store, files("first", names), {
      logSink: { write: (event): void => void log.push(event) },
    });

    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(5);
    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: INDEXING_INTERNAL_ERROR_CODE },
    });
    // The store's own result, not only that something was not saved.
    expect(log.find((event) => event.op === "indexing.document.failed")?.extra).toMatchObject({
      causeKind: expect.stringMatching(/^SQLITE_\d+$/u) as string,
    });
    expect(log.find((event) => event.op === "indexing.job.finished")?.extra).toMatchObject({
      failureKind: INDEXING_INTERNAL_ERROR_CODE,
    });
  });

  // Unchanged documents between them prove that the run as a whole still works.
  it("goes on when internal errors do not follow one another", async () => {
    const store = openPod();
    const names = Array.from({ length: 12 }, (_, position) => `n${String(position + 10)}.txt`);
    await run(store, files("first", names));
    store._internal.db.exec(
      "CREATE TRIGGER fail_changed BEFORE INSERT ON document_texts " +
        "WHEN NEW.normalized_text LIKE '%Changed.%' BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const changed = files("first", names).map((file, position) =>
      position % 2 === 0 ? { ...file, content: `${file.content} Changed.` } : file,
    );
    const events = await run(store, changed);

    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(6);
    expect(events.at(-1)?.kind).not.toBe("job-failed");
  });

  // A document that is skipped, damaged or of an unknown kind proves the store works, too.
  it.each([
    ["damaged files", "json", '{"broken'],
    ["files without readable text", "bin", "\u0000\u0001"],
  ])("goes on when %s stand between internal errors", async (_name, extension, content) => {
    const store = openPod();
    store._internal.db.exec(
      "CREATE TRIGGER fail_chunks BEFORE INSERT ON chunk_lexical_index " +
        "BEGIN SELECT RAISE(ABORT, 'injected'); END",
    );
    const mixed = Array.from({ length: 14 }, (_, position) => {
      const name = `n${String(position + 10)}`;
      return position % 2 === 0
        ? { relativePath: `${name}.txt`, content: `Document ${name}.` }
        : { relativePath: `${name}.${extension}`, content };
    });
    const events = await run(store, mixed);

    const internal = events.filter(
      (event) =>
        event.kind === "document-failed" && event.error.code === DOCUMENT_INTERNAL_ERROR_CODE,
    );
    expect(internal).toHaveLength(7);
  });

  // Six documents share one call that throws; asked alone, only the first is embedded. Its success
  // came before the five failures, so it does not end their streak.
  it("counts internal errors of a shared call in the order the documents settle", async () => {
    const store = openPod();
    const names = Array.from({ length: 9 }, (_, position) => `n${String(position)}.txt`);
    const happy = adapterWith();
    const events = await run(store, files("first", names), {
      batchSize: 6,
      concurrency: 1,
      embeddingAdapter: {
        ...happy,
        requestBatch: (request) => {
          if (request.inputs.some((input) => /n[1-9]\.txt/u.test(input))) throw new TypeError("x");
          return happy.requestBatch?.(request) ?? Promise.reject(new Error("no batch"));
        },
      },
    });

    expect(events.filter((event) => event.kind === "document-failed")).toHaveLength(5);
    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: INDEXING_INTERNAL_ERROR_CODE },
    });
  });

  it("records a run that waits for its pod before it waits", async () => {
    const store = openPod();
    const release = holdPodForIndexing(POD);
    const log: KnowledgeLogEvent[] = [];
    const waiting = run(store, files("first"), {
      logSink: { write: (event): void => void log.push(event) },
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(log.map((event) => event.op)).toEqual(["indexing.job.received"]);
    release();
    expect((await waiting).at(-1)?.kind).toBe("job-completed");
  });

  it("is written by one run at a time", async () => {
    const store = openPod();
    await run(store, files("first"));
    const order: string[] = [];
    const observed = (name: string): Partial<IndexingOptions> => ({
      progress: (event): void => {
        if (event.kind === "job-started" || event.kind === "job-completed") {
          order.push(`${name}:${event.kind}`);
        }
      },
    });
    await Promise.all([
      run(store, files("second"), observed("one")),
      run(store, files("third"), observed("two")),
    ]);

    expect(order).toEqual([
      "one:job-started",
      "one:job-completed",
      "two:job-started",
      "two:job-completed",
    ]);
    expect(index(store)).toEqual(all("third"));
  });
});
