// A full re-index moves a pod onto another search model. The pod used to take the new model's name
// before the first document was read, so a run that stopped halfway left a pod without an answer. It
// now changes its name together with a complete index, and never while a search-model change of all
// pods writes the same rows.

import type {
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  l2NormalizeVector,
  type OpenAIEmbeddingAdapter,
  type OpenAIEmbeddingBatchOutcome,
} from "@oscharko-dev/keiko-model-gateway";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_EMBEDDING,
  freshStore,
  sampleCapsuleInput,
  secondConnection,
} from "../_support.js";
import { capsuleCanAnswer } from "../capsule-answerability.js";
import { createCapsule, getCapsule } from "../capsule-lifecycle.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import {
  cutOverEmbeddingMigration,
  POD_INDEX_INCOMPLETE_CODE,
  readActiveCentralEmbeddingEpoch,
  reembedPodIntoShadow,
  SEARCH_MODEL_CHANGE_RUNNING_CODE,
  SEARCH_MODEL_CHANGED_CODE,
  startEmbeddingMigration,
} from "../embedding-migration.js";
import { writeMeta } from "../embedding-migration-record.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import { createDefaultParserRegistry } from "../parsers/index.js";
import { buildTextPdf } from "../parsers/parser-test-fixtures.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import type { KnowledgeStore } from "../store.js";

import { isPodBeingIndexed } from "./active-runs.js";
import { deterministicVector } from "./_support.js";
import { runIndexingJob } from "./orchestrator.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";

const ROOT = "/srv/replacement";
const POD = "cap-replacement" as KnowledgeCapsuleId;
const NEXT: EmbeddingModelIdentity = {
  provider: "openai-compatible:litellm.local",
  modelId: "qwen3-embedding-8b",
  vectorDimensions: 16,
  vectorMetric: "cosine",
  normalization: "l2",
  instructionVersion: "keiko-embedding-input-v1",
};
const FILES = [
  { relativePath: "a.txt", content: "Alpha refund policy." },
  { relativePath: "b.txt", content: "Beta termination period." },
];

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

type BatchFailure = Extract<OpenAIEmbeddingBatchOutcome, { readonly ok: false }>;

function adapterFor(
  identity: EmbeddingModelIdentity,
  seen: string[] = [],
  answer: () => Promise<BatchFailure | undefined> = () => Promise.resolve(undefined),
): OpenAIEmbeddingAdapter {
  const vector = (input: string): { readonly vector: Float32Array; readonly modelId: string } => ({
    vector: deterministicVector(input, identity.vectorDimensions),
    modelId: identity.modelId,
  });
  return {
    endpoint: "https://example.test/v1",
    apiKey: ["sk-", "test"].join(""),
    request: (request) => Promise.resolve({ ok: true, value: vector(request.input) }),
    requestBatch: async (request): Promise<OpenAIEmbeddingBatchOutcome> => {
      const documents = request.inputs.filter((input) => /Alpha|Beta/u.test(input));
      seen.push(...documents);
      const failure = documents.length === 0 ? undefined : await answer();
      return failure ?? { ok: true, value: request.inputs.map(vector) };
    },
  };
}

async function drain(
  store: KnowledgeStore,
  overrides: Partial<IndexingOptions>,
  onEvent: (event: IndexingEvent) => void = () => undefined,
): Promise<readonly IndexingEvent[]> {
  const events: IndexingEvent[] = [];
  for await (const event of runIndexingJob({
    capsuleId: POD,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(ROOT, FILES),
    embeddingAdapter: adapterFor(DEFAULT_EMBEDDING),
    embedRetry: { maxRetries: 0, baseDelayMs: 0, sleep: () => Promise.resolve() },
    ...overrides,
  })) {
    events.push(event);
    onEvent(event);
  }
  return events;
}

async function indexedPod(
  files: Parameters<typeof memoryFs>[1] = FILES,
  overrides: Partial<IndexingOptions> = {},
): Promise<KnowledgeStore> {
  const { store, cleanup } = freshStore();
  cleanups.push(cleanup);
  createCapsule(
    store,
    sampleCapsuleInput({ id: POD, modelUsePolicy: standardPodModelUsePolicy() }),
  );
  addSourceToCapsule(store, POD, {
    id: "src-replacement" as KnowledgeSourceId,
    displayName: "texts",
    tags: [],
    scope: folderScope(ROOT),
  });
  await drain(store, { workspaceFs: memoryFs(ROOT, files), ...overrides });
  return store;
}

function podIndex(store: KnowledgeStore): {
  readonly pod: string | undefined;
  readonly models: readonly string[];
  readonly vectors: number;
  readonly shadow: number;
} {
  const db = store._internal.db;
  const rows = db
    .prepare("SELECT embedding_model_id AS m FROM vectors WHERE capsule_id = :c")
    .all({ c: String(POD) }) as unknown as readonly { readonly m: string }[];
  const shadow = db.prepare("SELECT COUNT(*) AS n FROM vectors_shadow").get() as {
    readonly n: number;
  };
  return {
    pod: getCapsule(store, POD)?.embeddingModelIdentity.modelId,
    models: [...new Set(rows.map((row) => row.m))],
    vectors: rows.length,
    shadow: shadow.n,
  };
}

function forgetStoredText(store: KnowledgeStore): void {
  store._internal.db.exec("DELETE FROM document_texts; UPDATE chunks SET augmented_text = NULL");
}

function batchOf(
  adapter: OpenAIEmbeddingAdapter,
  request: Parameters<NonNullable<OpenAIEmbeddingAdapter["requestBatch"]>>[0],
): Promise<OpenAIEmbeddingBatchOutcome> {
  return adapter.requestBatch?.(request) ?? Promise.reject(new Error("no batch"));
}

/** An adapter whose model refuses every request with a text that `refuses` names. */
function refusing(
  adapter: OpenAIEmbeddingAdapter,
  refuses: (text: string) => boolean,
): OpenAIEmbeddingAdapter {
  return {
    ...adapter,
    requestBatch: (request) =>
      request.inputs.some(refuses)
        ? Promise.resolve({ ok: false, kind: "http-error", status: 400 } as never)
        : batchOf(adapter, request),
  };
}

const manyFiles = (
  count: number,
): readonly { readonly relativePath: string; readonly content: string }[] =>
  Array.from({ length: count }, (_, position) => ({
    relativePath: `n${String(position + 10)}.txt`,
    content: `Alpha policy ${String(position + 10)}.`,
  }));

function failedPaths(store: KnowledgeStore): readonly string[] {
  return store._internal.db
    .prepare("SELECT document_path AS path FROM documents WHERE status = 'failed' ORDER BY 1")
    .all()
    .map((row) => (row as { readonly path: string }).path);
}

/** A pod over two folders, and a run that moves it but reads only the second. */
async function podWithTwoSources(): Promise<{
  readonly store: KnowledgeStore;
  readonly repair: (overrides: Partial<IndexingOptions>) => Promise<readonly IndexingEvent[]>;
}> {
  const other = "/srv/other";
  const second = "src-other" as KnowledgeSourceId;
  const first = memoryFs(ROOT, FILES);
  const elsewhere = memoryFs(
    other,
    FILES.map((file) => ({ relativePath: `other-${file.relativePath}`, content: "Alpha other." })),
  );
  const workspaceFs = new Proxy(first, {
    get: (target, key: keyof typeof first): unknown => {
      const here = target[key];
      const there = elsewhere[key];
      if (typeof here !== "function" || typeof there !== "function") return here;
      return (path: string, ...rest: unknown[]): unknown =>
        Reflect.apply(path.startsWith(other) ? there : here, undefined, [path, ...rest]);
    },
  });
  const store = await indexedPod();
  addSourceToCapsule(store, POD, {
    id: second,
    displayName: "other texts",
    tags: [],
    scope: folderScope(other),
  });
  await drain(store, { workspaceFs });
  const repair = (overrides: Partial<IndexingOptions>): Promise<readonly IndexingEvent[]> =>
    drain(store, {
      workspaceFs,
      sourceIds: [second],
      batchSize: 1,
      concurrency: 1,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      ...overrides,
    });
  return { store, repair };
}

const SHADOW_OPTIONS = {
  adapter: adapterFor(NEXT),
  batchSize: 8,
  concurrency: 1,
  now: (): number => 1,
  idSource: (): string => crypto.randomUUID(),
};

const UNTOUCHED = {
  pod: DEFAULT_EMBEDDING.modelId,
  models: [DEFAULT_EMBEDDING.modelId],
  vectors: 2,
  shadow: 0,
};
const MOVED = { pod: NEXT.modelId, models: [NEXT.modelId], vectors: 2, shadow: 0 };

describe("runIndexingJob — moving a pod onto another search model", () => {
  it("owns the single-pod passage counts only during the shadow phase", async () => {
    const store = await indexedPod();
    const counts: number[] = [];
    await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      concurrency: 1,
      batchSize: 1,
      embeddingAdapter: adapterFor(NEXT, [], () => {
        expect(isPodBeingIndexed(POD, "replacement")).toBe(true);
        counts.push(podIndex(store).shadow);
        return Promise.resolve(undefined);
      }),
    });
    expect(counts).toEqual([0, 1]);
    expect(isPodBeingIndexed(POD, "replacement")).toBe(false);
  });

  it("completes a run whose replicas name different revisions of one model", async () => {
    const revised = (revision: () => string): OpenAIEmbeddingAdapter => {
      const plain = adapterFor(DEFAULT_EMBEDDING);
      return {
        ...plain,
        requestBatch: async (request): Promise<OpenAIEmbeddingBatchOutcome> => {
          const outcome = await batchOf(plain, request);
          if (!outcome.ok) return outcome;
          const modelRevision = revision();
          return { ok: true, value: outcome.value.map((item) => ({ ...item, modelRevision })) };
        },
      };
    };
    let answers = 0;
    const replicas = revised(() => `replica-${String((answers += 1) % 2)}`);
    const store = await indexedPod(FILES, {
      embeddingAdapter: replicas,
      batchSize: 1,
      concurrency: 1,
    });
    expect(podIndex(store)).toEqual(UNTOUCHED);
    expect(failedPaths(store)).toEqual([]);
    await drain(store, { force: true, embeddingAdapter: revised(() => "replica-later") });
    expect(podIndex(store)).toEqual(UNTOUCHED);
    expect(failedPaths(store)).toEqual([]);
  });

  it("embeds every stored text once and publishes the new model with the complete index", async () => {
    const store = await indexedPod();
    const seen: string[] = [];
    const log: KnowledgeLogEvent[] = [];
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT, seen),
      logSink: { write: (event): void => void log.push(event) },
    });

    expect(events.at(-1)).toMatchObject({
      kind: "job-completed",
      result: { processedDocuments: 2, skippedDocuments: 0, vectorsPersisted: 2 },
    });
    expect(podIndex(store)).toEqual(MOVED);
    expect([...seen].sort()).toEqual(FILES.map((file) => file.content));
    expect(log.find((event) => event.op === "indexing.pod.model-replaced")?.extra).toMatchObject({
      outcome: "reembedded",
      movedVectorCount: 2,
    });
  });

  it("reads every document again after the move when a rebuild asks for it", async () => {
    const store = await indexedPod();
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: false },
      embeddingAdapter: adapterFor(NEXT),
    });

    expect(events.filter((event) => event.kind === "document-extracted")).toHaveLength(2);
    expect(events.at(-1)).toMatchObject({ result: { processedDocuments: 2, vectorsPersisted: 2 } });
    expect(podIndex(store)).toEqual(MOVED);
  });

  it("keeps the old model and index when the new model stops answering", async () => {
    const store = await indexedPod();
    const refused = { ok: false, kind: "http-error", status: 503 } as never;
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT, [], () => Promise.resolve(refused)),
    });

    expect(events.at(-1)?.kind).toBe("job-failed");
    expect(podIndex(store)).toEqual(UNTOUCHED);
    expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
  });

  it("keeps the old model and index when the person cancels", async () => {
    const store = await indexedPod();
    const controller = new AbortController();
    const events = await drain(store, {
      force: true,
      signal: controller.signal,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT, [], () => {
        controller.abort();
        return Promise.resolve(undefined);
      }),
    });

    expect(events.at(-1)?.kind).toBe("job-cancelled");
    expect(podIndex(store)).toEqual(UNTOUCHED);
  });

  it.each([
    ["the same model", NEXT, 1],
    ["another space of that model", { ...NEXT, embeddingSpaceFingerprint: "space-b" }, 2],
    ["another input form of that model", { ...NEXT, instructionVersion: "input-v2" }, 2],
    ["another model", { ...NEXT, modelId: "another-embedding" }, 2],
  ])("sends after a pause only what %s has not embedded", async (_name, resumedWith, sentAgain) => {
    const store = await indexedPod();
    const controller = new AbortController();
    const move = (identity: EmbeddingModelIdentity): Partial<IndexingOptions> => ({
      force: true,
      replacementIdentity: { identity, modelEpoch: 0, reembedOnly: true },
    });
    const first: string[] = [];
    let calls = 0;
    await drain(store, {
      ...move(NEXT),
      signal: controller.signal,
      concurrency: 1,
      batchSize: 1,
      embeddingAdapter: adapterFor(NEXT, first, () => {
        calls += 1;
        if (calls === 2) controller.abort();
        return Promise.resolve(undefined);
      }),
    });
    // The old index still answers; the finished vector waits beside it.
    expect(podIndex(store)).toEqual({ ...UNTOUCHED, shadow: 1 });

    const second: string[] = [];
    const log: KnowledgeLogEvent[] = [];
    await drain(store, {
      logSink: { write: (event): void => void log.push(event) },
      ...move(resumedWith),
      embeddingAdapter: adapterFor(resumedWith, second),
    });

    expect(second).toHaveLength(sentAgain);
    expect(podIndex(store)).toEqual({
      ...MOVED,
      pod: resumedWith.modelId,
      models: [resumedWith.modelId],
    });
    expect(log.find((event) => event.op === "indexing.pod.model-replaced")?.extra).toMatchObject({
      reusedVectorCount: 2 - sentAgain,
      discardedVectorCount: sentAgain - 1,
    });
  });

  it("names what a move discarded even when that move is paused again", async () => {
    const store = await indexedPod();
    const pausedAfterOne = async (
      identity: EmbeddingModelIdentity,
    ): Promise<KnowledgeLogEvent[]> => {
      const controller = new AbortController();
      const log: KnowledgeLogEvent[] = [];
      let calls = 0;
      await drain(store, {
        force: true,
        replacementIdentity: { identity, modelEpoch: 0, reembedOnly: true },
        signal: controller.signal,
        concurrency: 1,
        batchSize: 1,
        embeddingAdapter: adapterFor(identity, [], () => {
          calls += 1;
          if (calls === 2) controller.abort();
          return Promise.resolve(undefined);
        }),
        logSink: { write: (event): void => void log.push(event) },
      });
      return log;
    };
    await pausedAfterOne(NEXT);

    const log = await pausedAfterOne({ ...NEXT, embeddingSpaceFingerprint: "space-b" });

    expect(log.find((event) => event.op === "indexing.pod.model-replaced")?.extra).toMatchObject({
      outcome: "not-published",
      discardedVectorCount: 1,
    });
  });

  it("rebuilds an unchanged PDF from its pages after dropping the index", async () => {
    const files = [{ relativePath: "policy.pdf", content: buildTextPdf(["Alpha refund policy"]) }];
    const store = await indexedPod(files);
    expect(podIndex(store).vectors).toBe(1);
    forgetStoredText(store);
    const seen: string[] = [];
    const events = await drain(store, {
      workspaceFs: memoryFs(ROOT, files),
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT, seen),
    });

    expect(events.at(-1)?.kind).toBe("job-completed");
    expect(seen.join(" ")).toContain("Alpha refund policy");
    expect(podIndex(store)).toEqual({ ...MOVED, vectors: 1 });
  });

  it("extracts again when the stored text cannot be read", async () => {
    const store = await indexedPod();
    forgetStoredText(store);
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT),
    });

    expect(events.at(-1)?.kind).toBe("job-completed");
    expect(podIndex(store)).toEqual(MOVED);
  });

  it.each([false, true])(
    "extracts again although the files are unchanged (force %s)",
    async (force) => {
      const store = await indexedPod();
      forgetStoredText(store);
      const events = await drain(store, {
        force,
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
        embeddingAdapter: adapterFor(NEXT),
      });

      expect(events.filter((event) => event.kind === "document-extracted")).toHaveLength(2);
      expect(podIndex(store)).toEqual(MOVED);
      const texts = store._internal.db.prepare("SELECT COUNT(*) AS n FROM document_texts").get();
      expect(texts).toEqual({ n: 2 });
    },
  );

  // Without its stored text a file has to go through its parser again: the bytes on disk are not the
  // text of a PDF, a workbook or a page of markup.
  it.each(["extracted", "extracted-image"])(
    "never embeds the bytes of an unchanged file for its text (status %s)",
    async (status) => {
      const files = [
        { relativePath: "a.html", content: "<html><body><p>Alpha.</p></body></html>" },
      ];
      const store = await indexedPod(files);
      // A picture is read by recognition and keeps a status of its own.
      store._internal.db.prepare("UPDATE documents SET status = :s").run({ s: status });
      forgetStoredText(store);
      const seen: string[] = [];
      await drain(store, {
        workspaceFs: memoryFs(ROOT, files),
        force: true,
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
        embeddingAdapter: adapterFor(NEXT, seen),
      });

      expect(seen).not.toEqual([]);
      expect(seen.join("\n")).not.toContain("<p>");
    },
  );

  // One stored text the new model refuses used to stop the move for good: every run failed at the same
  // place, and the pod stayed out of service.
  it.each([true, false])(
    "moves the pod although the new model refuses one text (reembedOnly %s)",
    async (reembedOnly) => {
      const store = await indexedPod();
      const adapter = adapterFor(NEXT);
      const events = await drain(store, {
        force: true,
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly },
        embeddingAdapter: {
          ...adapter,
          requestBatch: (request) =>
            request.inputs.some((input) => input.includes("Beta"))
              ? Promise.resolve({ ok: false, kind: "http-error", status: 400 } as never)
              : (adapter.requestBatch?.(request) ?? Promise.reject(new Error("no batch"))),
        },
      });

      expect(events.filter((event) => event.kind === "document-failed")).toMatchObject([
        { relativePath: "b.txt", error: { code: "EMBEDDING_ADAPTER_FAILED" } },
      ]);
      expect(podIndex(store)).toEqual({ ...MOVED, vectors: 1 });
      expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
    },
  );

  it("keeps the old model and index when the new model refuses everything", async () => {
    const store = await indexedPod();
    const refused = { ok: false, kind: "http-error", status: 401 } as never;
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: false },
      embeddingAdapter: adapterFor(NEXT, [], () => Promise.resolve(refused)),
    });

    expect(events.at(-1)?.kind).toBe("job-failed");
    expect(podIndex(store)).toEqual(UNTOUCHED);
  });

  // The key can expire, the model can be withdrawn and the endpoint can start to refuse everything
  // after it accepted the first text. None of that is about a document, so nothing may be left out.
  // Those end the run at once; a refusal counts as one after the sixth document in a row.
  it.each([
    ["an expired key", { kind: "wrong-header", status: 401 }, 1],
    ["a withdrawn permission", { kind: "wrong-header", status: 403 }, 1],
    ["a missing model", { kind: "unsupported-model", status: 404 }, 1],
    ["an unreadable answer", { kind: "invalid-response" }, 1],
    ["a refusal of everything", { kind: "http-error", status: 400 }, 6],
    ["a refusal of every size", { kind: "http-error", status: 413 }, 6],
    ["a refusal of every content", { kind: "http-error", status: 422 }, 6],
  ])(
    "keeps the old index when %s follows the first accepted text",
    async (_name, failure, most) => {
      const files = manyFiles(20);
      const refusedTexts = new Set<string>();
      const store = await indexedPod(files);
      const before = podIndex(store);
      const adapter = adapterFor(NEXT);
      let first: string | undefined;
      const events = await drain(store, {
        workspaceFs: memoryFs(ROOT, files),
        force: true,
        batchSize: 1,
        concurrency: 1,
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
        embeddingAdapter: {
          ...adapter,
          requestBatch: (request) => {
            const [text = ""] = request.inputs;
            first ??= text;
            if (text === first) return batchOf(adapter, request);
            refusedTexts.add(text);
            return Promise.resolve({ ok: false, ...failure } as never);
          },
        },
      });

      expect(refusedTexts.size).toBe(most);
      expect(events.at(-1)?.kind).toBe("job-failed");
      expect(podIndex(store)).toEqual(before);
      expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
    },
  );

  // Five documents in a row may be refused: they are left out, on record as failed, and the rest of the
  // pod answers. The sixth is no longer about single documents.
  it.each([
    [5, "moves"],
    [6, "stays"],
  ])("with %i refused documents in a row the pod %s", async (count, outcome) => {
    const files = manyFiles(20);
    const refusedFiles = files.slice(4, 4 + count);
    const store = await indexedPod(files);
    const before = podIndex(store);
    const adapter = adapterFor(NEXT);
    await drain(store, {
      workspaceFs: memoryFs(ROOT, files),
      force: true,
      batchSize: 1,
      concurrency: 1,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: refusing(adapter, (text) =>
        refusedFiles.some((file) => text.includes(file.content)),
      ),
    });

    expect(podIndex(store)).toEqual(
      outcome === "stays" ? before : { ...MOVED, vectors: files.length - count },
    );
    expect(failedPaths(store)).toEqual(
      outcome === "stays" ? [] : refusedFiles.map((file) => file.relativePath),
    );
  });

  it("counts refused documents in a row across the passages that were embedded between them", async () => {
    const files = manyFiles(20);
    const store = await indexedPod(files);
    const adapter = adapterFor(NEXT);
    await drain(store, {
      workspaceFs: memoryFs(ROOT, files),
      force: true,
      batchSize: 1,
      concurrency: 20,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: refusing(adapter, (text) => /policy \d*[02468]\./u.test(text)),
    });

    expect(podIndex(store)).toEqual({ ...MOVED, vectors: 10 });
  });

  // A repair reads only the sources with failed documents. What the new model refused elsewhere must
  // be on record all the same.
  it("records a refused document of a source the run does not read", async () => {
    const { store, repair } = await podWithTwoSources();
    const adapter = adapterFor(NEXT);
    await repair({
      embeddingAdapter: refusing(adapter, (text) => text.includes("Beta")),
    });

    expect(podIndex(store)).toEqual({ ...MOVED, vectors: 3 });
    expect(failedPaths(store)).toEqual(["b.txt"]);
  });

  it("reads every source once the stored text cannot be read", async () => {
    const { store, repair } = await podWithTwoSources();
    forgetStoredText(store);
    await repair({ embeddingAdapter: adapterFor(NEXT) });

    expect(podIndex(store)).toEqual({ ...MOVED, vectors: 4 });
    // Whoever continues this run after an interruption must read every source, too.
    const job = store._internal.db
      .prepare("SELECT source_ids_json AS ids FROM indexing_jobs ORDER BY rowid DESC LIMIT 1")
      .get() as { readonly ids: string };
    expect(JSON.parse(job.ids)).toHaveLength(2);
  });

  it("answers no question between the drop of the old index and the end of the run", async () => {
    const store = await indexedPod();
    forgetStoredText(store);
    const seen: { readonly answers: boolean; readonly vectors: number }[] = [];
    await drain(store, {
      force: true,
      batchSize: 1,
      concurrency: 1,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT, [], () => {
        const pod = getCapsule(store, POD);
        seen.push({
          answers: pod !== undefined && capsuleCanAnswer(store, pod),
          vectors: podIndex(store).vectors,
        });
        return Promise.resolve(undefined);
      }),
    });

    expect(seen.some((moment) => moment.vectors > 0)).toBe(true);
    expect(seen.map((moment) => moment.answers)).not.toContain(true);
    expect(podIndex(store)).toEqual(MOVED);
  });

  // The run checked the model before it began; the change comes while it embeds.
  it.each([
    ["starts", SEARCH_MODEL_CHANGE_RUNNING_CODE],
    ["is completed", SEARCH_MODEL_CHANGED_CODE],
  ])("keeps the old index when a change of all pods %s meanwhile", async (moment, code) => {
    const store = await indexedPod();
    let rowsOfTheChange = 0;
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT, [], async () => {
        startEmbeddingMigration(store, NEXT, [
          { capsuleId: POD, choice: moment === "starts" ? "reindex" : "leave" },
        ]);
        if (moment === "starts") {
          await reembedPodIntoShadow(store, POD, SHADOW_OPTIONS);
          rowsOfTheChange = podIndex(store).shadow;
        } else {
          expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });
        }
        return undefined;
      }),
    });

    expect(events.at(-1)).toMatchObject({ kind: "job-failed", error: { code } });
    // The change's own rows in the shared shadow table are not the run's to remove.
    expect(podIndex(store)).toEqual({ ...UNTOUCHED, shadow: rowsOfTheChange });
    expect(rowsOfTheChange).toBe(moment === "starts" ? 2 : 0);
  });

  // The model answered with vectors of another size than the ones it was chosen for. The pod's own
  // index is untouched, so the pod must not be shown as broken.
  it("stays ready when the new model's vectors do not fit", async () => {
    const store = await indexedPod();
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor({ ...NEXT, vectorDimensions: 8 }),
    });

    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: POD_INDEX_INCOMPLETE_CODE },
    });
    expect(podIndex(store)).toEqual(UNTOUCHED);
    expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
  });

  it("moves the pod while another connection writes to the store", async () => {
    const store = await indexedPod();
    const other = secondConnection(store);
    cleanups.unshift(() => {
      other.close();
    });
    let writes = 0;
    const events = await drain(store, {
      force: true,
      batchSize: 1,
      concurrency: 1,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT, [], () => {
        writeMeta(other._internal.db, "test:other-writer", { writes: (writes += 1) });
        return Promise.resolve(undefined);
      }),
    });

    expect(writes).toBeGreaterThan(1);
    expect(events.at(-1)?.kind).toBe("job-completed");
    expect(podIndex(store)).toEqual(MOVED);
  });

  it("keeps the old index when the new model refuses most of the documents", async () => {
    const files = Array.from({ length: 6 }, (_, position) => ({
      relativePath: `n${String(position)}.txt`,
      content: `${position % 3 === 0 ? "Alpha" : "Beta"} policy ${String(position)}.`,
    }));
    const store = await indexedPod(files);
    const before = podIndex(store);
    const adapter = adapterFor(NEXT);
    const events = await drain(store, {
      workspaceFs: memoryFs(ROOT, files),
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: {
        ...adapter,
        requestBatch: (request) =>
          request.inputs.some((input) => input.includes("Beta"))
            ? Promise.resolve({ ok: false, kind: "http-error", status: 400 } as never)
            : (adapter.requestBatch?.(request) ?? Promise.reject(new Error("no batch"))),
      },
    });

    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: "EMBEDDING_ADAPTER_FAILED" },
    });
    expect(podIndex(store)).toEqual(before);
  });

  // A run chooses its model before it checks it. When a change of the search model finishes in between,
  // the run must not take the pod back to the earlier model.
  it("never moves a pod back to a model that another change replaced", async () => {
    const store = await indexedPod();
    const chosenUnder = readActiveCentralEmbeddingEpoch(store);
    startEmbeddingMigration(store, NEXT, [{ capsuleId: POD, choice: "reindex" }]);
    await reembedPodIntoShadow(store, POD, SHADOW_OPTIONS);
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true });

    const events = await drain(store, {
      force: true,
      replacementIdentity: {
        identity: DEFAULT_EMBEDDING,
        modelEpoch: chosenUnder,
        reembedOnly: true,
      },
    });

    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: SEARCH_MODEL_CHANGED_CODE },
    });
    expect(podIndex(store)).toEqual(MOVED);
    expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
  });

  it("never moves a pod while the search model of all pods is being changed", async () => {
    const store = await indexedPod();
    startEmbeddingMigration(store, NEXT, [{ capsuleId: POD, choice: "leave" }]);
    const events = await drain(store, {
      force: true,
      replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: true },
      embeddingAdapter: adapterFor(NEXT),
    });

    expect(events.at(-1)).toMatchObject({
      kind: "job-failed",
      error: { code: SEARCH_MODEL_CHANGE_RUNNING_CODE },
    });
    expect(podIndex(store)).toEqual(UNTOUCHED);
  });
});

// The move embeds every stored text. The run then reads the documents, and used to send the same texts
// to the new model a second time (FU-1223-04.7).
describe("runIndexingJob — what a move has embedded is not embedded again", () => {
  const REBUILD = {
    force: true,
    replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly: false },
  } as const;
  /** Cuts a document into passages of a few words, so it has more than one. */
  const SHORT_PASSAGES = { maxTokens: 6, minTokens: 1, overlapTokens: 0 } as const;

  /** Every passage carries the new model's vector of exactly the text it is stored with. */
  function expectOwnVectors(store: KnowledgeStore, count: number): void {
    const { db, contentCipher } = store._internal;
    const rows = db
      .prepare(
        "SELECT c.augmented_text AS text, v.embedding FROM vectors AS v JOIN chunks AS c ON c.id = v.chunk_id",
      )
      .all() as unknown as readonly { readonly text: string; readonly embedding: Uint8Array }[];
    expect(rows).toHaveLength(count);
    for (const { text, embedding } of rows) {
      const size = NEXT.vectorDimensions;
      const bytes = contentCipher.openVector(embedding, size * Float32Array.BYTES_PER_ELEMENT);
      const own = deterministicVector(contentCipher.openText(text), size);
      expect(new Float32Array(new Uint8Array(bytes).buffer)).toEqual(l2NormalizeVector(own));
    }
  }

  /** The same model behind a gateway that takes one text per request. */
  function scalar(adapter: OpenAIEmbeddingAdapter, seen: string[] = []): OpenAIEmbeddingAdapter {
    return {
      endpoint: adapter.endpoint,
      apiKey: adapter.apiKey,
      request: (request): ReturnType<OpenAIEmbeddingAdapter["request"]> => {
        if (/Alpha|Beta/u.test(request.input)) seen.push(request.input);
        return adapter.request(request);
      },
    };
  }

  it.each(["array", "scalar"])("embeds every text once in a rebuild (%s)", async (transport) => {
    const store = await indexedPod();
    const seen: string[] = [];
    const log: KnowledgeLogEvent[] = [];
    const events = await drain(store, {
      ...REBUILD,
      embeddingAdapter:
        transport === "array" ? adapterFor(NEXT, seen) : scalar(adapterFor(NEXT), seen),
      logSink: { write: (event): void => void log.push(event) },
    });

    expect([...seen].sort()).toEqual(FILES.map((file) => file.content));
    expect(events.at(-1)).toMatchObject({
      kind: "job-completed",
      result: { processedDocuments: 2, vectorsPersisted: 2 },
    });
    expect(podIndex(store)).toEqual(MOVED);
    expectOwnVectors(store, 2);
    // A run that is cut off now can be continued: its row names a passage of the documents it did.
    const job = store._internal.db
      .prepare("SELECT resume_token AS token FROM indexing_jobs ORDER BY rowid DESC LIMIT 1")
      .get();
    expect(job?.token).toMatch(/#ch_/u);
    const started = log.find((event) => event.op === "indexing.job.started");
    const embedded = log.filter((event) => event.op === "indexing.document.embedded");
    expect(embedded).toHaveLength(2);
    for (const line of embedded) {
      expect(line.correlationId).toBe(started?.correlationId);
      expect(line.extra).toMatchObject({ vectorCount: 1, reusedVectorCount: 1 });
    }
  });

  it.each([true, false])(
    "embeds only the changed passages of a changed file (reembedOnly %s)",
    async (reembedOnly) => {
      const file = (clause: string): Parameters<typeof memoryFs>[1] => [
        { relativePath: "a.txt", content: `Alpha refund policy stays. Alpha ${clause} applies.` },
      ];
      const store = await indexedPod(file("old"), { chunkingOptions: SHORT_PASSAGES });
      const passages = podIndex(store).vectors;
      const seen: string[] = [];
      const log: KnowledgeLogEvent[] = [];
      await drain(store, {
        force: true,
        replacementIdentity: { identity: NEXT, modelEpoch: 0, reembedOnly },
        workspaceFs: memoryFs(ROOT, file("new")),
        chunkingOptions: SHORT_PASSAGES,
        embeddingAdapter: adapterFor(NEXT, seen),
        logSink: { write: (event): void => void log.push(event) },
      });

      expect(seen.filter((text) => text.includes("refund"))).toHaveLength(1);
      expect(seen.filter((text) => text.includes("new"))).toHaveLength(1);
      expect(podIndex(store)).toEqual({ ...MOVED, vectors: passages });
      expectOwnVectors(store, passages);
      expect(log.find((event) => event.op === "indexing.document.embedded")?.extra).toMatchObject({
        vectorCount: passages,
        reusedVectorCount: passages - 1,
      });
    },
  );

  it("embeds a passage again when the text it is searched by changed", async () => {
    const store = await indexedPod();
    const seen: string[] = [];
    await drain(store, {
      ...REBUILD,
      embeddingAdapter: adapterFor(NEXT, seen),
      contextualRetrieval: {
        enabled: true,
        modelId: "context",
        chatGateway: { chat: () => Promise.resolve({ content: "From the contract." } as never) },
      },
    });

    expect(seen.filter((text) => text.startsWith("From the contract."))).toHaveLength(2);
    expect(podIndex(store)).toEqual(MOVED);
    expectOwnVectors(store, 2);
  });

  it("embeds again when the model answers from another space than during the move", async () => {
    const store = await indexedPod();
    const seen: string[] = [];
    await drain(store, {
      force: true,
      replacementIdentity: {
        identity: { ...NEXT, embeddingSpaceFingerprint: "keiko-embedding-space-fingerprint-v1:0" },
        modelEpoch: 0,
        reembedOnly: false,
      },
      embeddingAdapter: adapterFor(NEXT, seen),
    });

    expect(seen).toHaveLength(4);
    const pin = getCapsule(store, POD)?.embeddingModelIdentity.embeddingSpaceFingerprint;
    expect(pin).not.toBe("keiko-embedding-space-fingerprint-v1:0");
    const spaces = store._internal.db
      .prepare("SELECT DISTINCT embedding_space_fingerprint AS space FROM vectors")
      .all();
    expect(spaces).toEqual([{ space: pin }]);
  });

  it("embeds everything anew in a rebuild that moves the pod nowhere", async () => {
    const store = await indexedPod();
    const seen: string[] = [];
    await drain(store, {
      force: true,
      replacementIdentity: { identity: DEFAULT_EMBEDDING, modelEpoch: 0, reembedOnly: false },
      embeddingAdapter: adapterFor(DEFAULT_EMBEDDING, seen),
    });

    expect([...seen].sort()).toEqual(FILES.map((file) => file.content));
  });

  // A reused vector is no answer of the model. Taken for one, it would hide that the model is gone, and
  // the run would ask in vain for every changed document.
  it.each(["array", "scalar"])(
    "stops after five unanswered requests although vectors are reused (%s)",
    async (transport) => {
      const files = (clause: string): Parameters<typeof memoryFs>[1] =>
        Array.from({ length: 9 }, (_, position) => ({
          relativePath: `n${String(position)}.txt`,
          content: `Alpha refund policy ${String(position)}. Alpha ${clause} applies.`,
        }));
      const store = await indexedPod(files("old"), { chunkingOptions: SHORT_PASSAGES });
      const passages = podIndex(store).vectors;
      const asked: string[] = [];
      const unanswered = { ok: false, kind: "transport" } as const;
      const gone = (inputs: readonly string[]): boolean => {
        const changed = inputs.filter((input) => input.includes("new"));
        asked.push(...changed);
        return changed.length > 0;
      };
      const adapter = adapterFor(NEXT);
      const events = await drain(store, {
        ...REBUILD,
        workspaceFs: memoryFs(ROOT, files("new")),
        chunkingOptions: SHORT_PASSAGES,
        batchSize: 1,
        concurrency: 1,
        embeddingAdapter: {
          ...scalar(adapter),
          request: (request): ReturnType<OpenAIEmbeddingAdapter["request"]> =>
            gone([request.input]) ? Promise.resolve(unanswered) : adapter.request(request),
          ...(transport === "scalar"
            ? {}
            : {
                requestBatch: (request): Promise<OpenAIEmbeddingBatchOutcome> =>
                  gone(request.inputs) ? Promise.resolve(unanswered) : batchOf(adapter, request),
              }),
        },
      });

      expect(events.at(-1)).toMatchObject({
        kind: "job-failed",
        error: { code: "EMBEDDING_GATEWAY_UNAVAILABLE" },
      });
      expect(asked).toHaveLength(5);
      // Every document answers from its previous version, on the new model.
      expect(podIndex(store)).toEqual({ ...MOVED, vectors: passages });
      expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
    },
  );
});

describe("runIndexingJob — one writer per pod", () => {
  it("makes the search-model change wait until the run has ended", async () => {
    const store = await indexedPod();
    startEmbeddingMigration(store, NEXT, [{ capsuleId: POD, choice: "reindex" }]);
    let id = 0;
    await reembedPodIntoShadow(store, POD, {
      adapter: adapterFor(NEXT),
      batchSize: 64,
      concurrency: 1,
      now: () => 1_700_000_000_000,
      idSource: () => `shadow-${String((id += 1))}`,
    });
    const during: unknown[] = [];
    await drain(store, {}, () => {
      during.push(cutOverEmbeddingMigration(store));
    });

    expect(during.length).toBeGreaterThan(0);
    expect(during).toEqual(during.map(() => ({ ok: false, reason: "pods-being-indexed" })));
    expect(isPodBeingIndexed(POD)).toBe(false);
    expect(cutOverEmbeddingMigration(store)).toMatchObject({ ok: true, movedPodCount: 1 });
  });

  it("releases the pod when the run cannot start or its reader leaves early", async () => {
    const store = await indexedPod();
    await expect(drain(store, { sourceIds: [] })).rejects.toThrow();
    expect(isPodBeingIndexed(POD)).toBe(false);
    const run = runIndexingJob({
      capsuleId: POD,
      store,
      parserRegistry: createDefaultParserRegistry(),
      workspaceFs: memoryFs(ROOT, FILES),
      embeddingAdapter: adapterFor(DEFAULT_EMBEDDING),
    })[Symbol.asyncIterator]();
    await run.next();
    expect(isPodBeingIndexed(POD)).toBe(true);
    await run.return?.();
    expect(isPodBeingIndexed(POD)).toBe(false);
  });
});
