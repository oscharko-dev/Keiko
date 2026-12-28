// One refused write while the new version of a large document is discarded or published. Its previous
// version stayed in the pod's rows all the time, so no failure there may take those rows away, and the
// log may not call a document restored that has lost its index (FU-1223-04.8).

import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";

import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { capsuleCanAnswer } from "../capsule-answerability.js";
import { createCapsule, getCapsule } from "../capsule-lifecycle.js";
import { documentIdFor } from "../discovery/index.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import {
  createDefaultParserRegistry,
  syntheticProgressiveExtractor,
  type ProgressiveExtractionWindow,
  type ProgressiveExtractor,
} from "../parsers/index.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { refusalDiagnostic } from "../parsers/ocr/ocr-pipeline-parser.js";
import type { KnowledgeStore } from "../store.js";

import { deterministicVector, happyAdapter, scriptedAdapter } from "./_support.js";
import { selectExtractionCheckpoint } from "./checkpoint-persist.js";
import { runIndexingJob } from "./orchestrator.js";
import { selectJobById, selectRunningJobByCapsule } from "./job-persist.js";
import { settleInterruptedPod } from "./settled-pod-state.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";

const ROOT = "/srv/faults";
const POD = "cap-faults" as KnowledgeCapsuleId;
const SOURCE = "src-faults" as KnowledgeSourceId;
const REL = "manual.txt";
const DOCUMENT = documentIdFor({ capsuleId: POD, sourceId: SOURCE, relativePath: REL });
const PAGES = { totalPages: 6, pageChars: 12, pagesPerWindow: 2 } as const;
const PASSAGE = /^[A-Za-z]{12}$/u;
const SMALL = "A short manual.";

const large = (letter: string): string =>
  Array.from({ length: PAGES.totalPages }, (_, page) =>
    `${letter}${String.fromCharCode(0x61 + page)}`.repeat(PAGES.pageChars / 2),
  ).join("\n\n");

let store: KnowledgeStore;
let cleanup: () => void;
let log: KnowledgeLogEvent[];
let armed: boolean;
let refusals: number;

beforeEach(() => {
  ({ store, cleanup } = freshStore());
  log = [];
  armed = false;
  refusals = 0;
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

const RECORD = "INSERT ON schema_meta WHEN NEW.key LIKE 'interrupted_index:%'";
const CHECKPOINT = "DELETE ON extraction_checkpoints WHEN 1";
const STATUS = "UPDATE ON documents WHEN NEW.content_hash = OLD.content_hash";

/** The store refuses this write `times` times once the fault is armed, and works again after that. */
function refuse(write: string, times = 1): void {
  store._internal.db.function("refused", (): number => {
    if (!armed || refusals >= times) return 0;
    refusals += 1;
    return 1;
  });
  store._internal.db.exec(
    `CREATE TRIGGER refuse BEFORE ${write} AND refused() = 1 ` +
      "BEGIN SELECT RAISE(ABORT, 'injected'); END",
  );
}

const arm = (): void => {
  armed = true;
};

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

/** Calls `onPassage` with the number of each passage; the gateway refuses it on `false`. */
function adapterWith(onPassage: (count: number) => boolean): IndexingOptions["embeddingAdapter"] {
  let count = 0;
  return scriptedAdapter({
    responder: ({ input }) => {
      if (PASSAGE.test(input) && !onPassage((count += 1))) {
        return { ok: false, kind: "transport" };
      }
      const vector = deterministicVector(input, DEFAULT_EMBEDDING.vectorDimensions);
      return { ok: true, value: { vector, modelId: DEFAULT_EMBEDDING.modelId } };
    },
  });
}

async function run(
  content: string,
  overrides: Partial<IndexingOptions> = {},
  observe?: (event: IndexingEvent) => void,
): Promise<readonly IndexingEvent[]> {
  log = [];
  const events: IndexingEvent[] = [];
  for await (const event of runIndexingJob({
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
  })) {
    events.push(event);
    observe?.(event);
  }
  return events;
}

const INDEX_TABLES = [
  "document_texts",
  "document_text_windows",
  "pages",
  "parsed_units",
  "chunks",
  "chunk_lexical_index",
  "vectors",
] as const;

/** Every row a question can reach, and the checkpoint that belongs to them. */
function index(): Readonly<Record<string, readonly unknown[]>> {
  const { db } = store._internal;
  return Object.fromEntries(
    [...INDEX_TABLES, "extraction_checkpoints"].map((table) => [
      table,
      db
        .prepare(`SELECT * FROM ${table} WHERE document_id = :d`)
        .all({ d: String(DOCUMENT) })
        .map((row) => JSON.stringify(row))
        .sort((left, right) => left.localeCompare(right)),
    ]),
  );
}

function answers(): boolean {
  const capsule = getCapsule(store, POD);
  return capsule !== undefined && capsuleCanAnswer(store, capsule);
}

const restoredLines = (): readonly KnowledgeLogEvent[] =>
  log.filter((event) => event.op === "indexing.document.restored");

function expectRestoredOnce(reason: string, vectorCount: number): void {
  const started = log.find((event) => event.op === "indexing.job.started");
  expect(started?.correlationId).toBeTypeOf("string");
  expect(restoredLines()).toHaveLength(1);
  expect(restoredLines()[0]).toMatchObject({
    correlationId: started?.correlationId,
    extra: { reason, restoredVectorCount: vectorCount, outcome: "restored" },
  });
}

function records(): number {
  return store._internal.db
    .prepare("SELECT key FROM schema_meta WHERE key LIKE 'interrupted_index:%'")
    .all().length;
}

const PREVIOUS = [
  ["a large document", large("A")],
  ["a document that grew large", SMALL],
] as const;

const DISCARD_WRITES = [
  ["the record of the running index", RECORD],
  ["the checkpoint of the previous version", CHECKPOINT],
  ["the status of the document", STATUS],
] as const;

describe.each(PREVIOUS)("the previous version of %s", (_name, first) => {
  describe.each(DISCARD_WRITES)("when the store refuses %s once", (_write, write) => {
    it("stays after a gateway failure", async () => {
      await run(first);
      const before = index();
      refuse(write);
      const events = await run(large("B"), {
        embeddingAdapter: adapterWith((count) => {
          if (count === 4) arm();
          return count < 4;
        }),
      });

      expect(refusals).toBe(1);
      expect(events.some((event) => event.kind === "document-failed")).toBe(true);
      expect(index()).toEqual(before);
      expect(answers()).toBe(true);
      expectRestoredOnce("failed", before.vectors?.length ?? 0);
      expect(records()).toBe(0);
    });

    it("stays after a stop", async () => {
      await run(first);
      const before = index();
      refuse(write);
      const controller = new AbortController();
      const events = await run(large("B"), {
        signal: controller.signal,
        embeddingAdapter: adapterWith((count) => {
          if (count === 3) {
            arm();
            controller.abort();
          }
          return true;
        }),
      });

      expect(refusals).toBe(1);
      expect(events.at(-1)?.kind).toBe("job-cancelled");
      expect(index()).toEqual(before);
      expect(answers()).toBe(true);
      expectRestoredOnce("cancelled", before.vectors?.length ?? 0);
      expect(records()).toBe(0);
    });
  });

  // Nothing comes back here for a second attempt before the run ends.
  it("stays when the refused write meets a stop while the pages are read", async () => {
    await run(first);
    const before = index();
    refuse(RECORD);
    const controller = new AbortController();
    await run(large("B"), {
      signal: controller.signal,
      progressiveExtractors: [
        extractorWith(() => {
          arm();
          controller.abort();
        }),
      ],
    });

    expect(refusals).toBe(1);
    expect(index()).toEqual(before);
    expect(answers()).toBe(true);
    expect(records()).toBe(0);
  });

  it("stays when the store never takes the write", async () => {
    await run(first);
    const { extraction_checkpoints: _progress, ...before } = index();
    refuse(RECORD, Number.POSITIVE_INFINITY);
    const events = await run(large("B"), {
      embeddingAdapter: adapterWith((count) => {
        if (count === 4) arm();
        return count < 4;
      }),
    });

    expect(events.at(-1)?.kind).toBe("job-failed");
    expect(index()).toMatchObject(before);
    expect(answers()).toBe(true);
    expect(restoredLines()).toEqual([]);

    armed = false;
    await run(large("B"));
    expect(index().vectors).toHaveLength(PAGES.totalPages);
    expect(JSON.stringify(index())).not.toContain("AaAaAa");
  });
});

it("keeps a stopped refresh recoverable when checkpoint restoration cannot commit", async () => {
  await run(large("A"));
  const { db } = store._internal;
  const checkpoint = db.prepare("SELECT * FROM extraction_checkpoints WHERE document_id = ?");
  const publishedCheckpoint = checkpoint.get(DOCUMENT);
  const before = index();
  endProcessDuringStagedEmbedding();
  refuse(CHECKPOINT, Number.POSITIVE_INFINITY);
  const controller = new AbortController();
  const attempt = run(large("B"), {
    signal: controller.signal,
    embeddingAdapter: adapterWith((count) => {
      if (count === 3) {
        arm();
        controller.abort();
      }
      return true;
    }),
  });
  const failure = await attempt.catch((error: unknown) => error);

  expect(refusals).toBeGreaterThan(0);
  expect(index().vectors).toEqual(before.vectors);
  expect(answers()).toBe(true);
  const unsettled = selectRunningJobByCapsule(db, POD);
  expect(unsettled?.status).toBe("running");
  expect(failure).toMatchObject({ code: "ERR_SQLITE_ERROR" });
  expect(log.find((event) => event.op === "indexing.job.finished")).toMatchObject({
    correlationId: unsettled?.id,
    extra: { jobStatus: "failed", failureKind: "ERR_SQLITE_ERROR" },
  });
  armed = false;
  expect(settleInterruptedPod(store, POD, unsettled?.id ?? "")).toBe("ready");
  expect(checkpoint.get(DOCUMENT)).toEqual({ ...publishedCheckpoint, retry_count: 1 });
  expect(selectExtractionCheckpoint(db, POD, DOCUMENT)?.retryCount).toBe(1);
});

it("keeps the previous index ready when the start cannot commit its recovery record", async () => {
  await run(large("A"));
  const before = index();
  refuse(RECORD, Number.POSITIVE_INFINITY);
  arm();

  await expect(run(large("B"), { idSource: () => "job-refused-at-start" })).rejects.toThrow();

  expect(refusals).toBeGreaterThan(0);
  expect(selectJobById(store._internal.db, "job-refused-at-start")).toBeUndefined();
  expect(getCapsule(store, POD)?.lifecycleState).toBe("ready");
  expect(index()).toEqual(before);
  expect(answers()).toBe(true);
  expect(log.find((event) => event.op === "indexing.job.finished")).toMatchObject({
    correlationId: "job-refused-at-start",
    extra: { jobStatus: "failed", failureKind: "ERR_SQLITE_ERROR" },
  });
});

describe("a completed new version", () => {
  /** The last passage arms the fault, so it meets the first such write of the publication or after. */
  const lastPassageArms = (): Partial<IndexingOptions> => ({
    embeddingAdapter: adapterWith((count) => {
      if (count === PAGES.totalPages) arm();
      return true;
    }),
  });

  it.each(PREVIOUS)("leaves %s whole when its record is refused", async (_name, first) => {
    await run(first);
    const before = index();
    refuse(RECORD);
    await run(large("B"), lastPassageArms());

    expect(refusals).toBe(1);
    expect(index()).toEqual(before);
    expect(answers()).toBe(true);
    expectRestoredOnce("failed", before.vectors?.length ?? 0);

    await run(large("B"));
    expect(index().vectors).toHaveLength(PAGES.totalPages);
    expect(selectExtractionCheckpoint(store._internal.db, POD, DOCUMENT)?.phase).toBe("complete");
  });

  // The withdrawn text is out of the pod with the publication. A failure behind it brings nothing back.
  it.each(PREVIOUS)("does not bring the withdrawn text of %s back", async (_name, first) => {
    await run(first);
    refuse(STATUS);
    const refused = Object.assign(new Error("password"), { name: "PasswordException" });
    await run(large("B"), {
      progressiveExtractors: [
        extractorWith(() => {
          arm();
          throw refused;
        }),
      ],
    });

    expect(refusals).toBe(1);
    expect(index()).toMatchObject({ chunks: [], vectors: [], chunk_lexical_index: [] });
    expect(JSON.stringify(index())).not.toMatch(/AaAaAa|short manual/u);
    expect(restoredLines()).toEqual([]);
  });
});

// A buffered replacement never takes away the rows answering from the kept index.
describe("a changed small document", () => {
  const INDEX_GAP = `${RECORD} AND NEW.value LIKE '%"complete":false%'`;
  const FIRST = "Aaaaaaaaaaaa";
  const SECOND = "Bbbbbbbbbbbb";

  it("keeps its previous version when a stop meets a refused status", async () => {
    await run(FIRST);
    const before = index();
    refuse(STATUS);
    const controller = new AbortController();
    await run(SECOND, {
      signal: controller.signal,
      embeddingAdapter: adapterWith(() => {
        arm();
        controller.abort();
        return true;
      }),
    });
    expect(refusals).toBe(1);
    expect(index()).toEqual(before);
    expect(answers()).toBe(true);
    expectRestoredOnce("cancelled", 1);
  });

  const TOO_MANY_PASSAGES: Partial<IndexingOptions> = {
    chunkingOptions: { maxTokens: 20, minTokens: 0, overlapTokens: 0, maxChunks: 1 },
    largeDocumentPolicy: DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
  };

  it.each([
    ["cannot be cut", "word ".repeat(200), TOO_MANY_PASSAGES],
    ["is embedded", SECOND, {}],
  ])("never records a gap when its replacement %s", async (_step, second, overrides) => {
    await run(FIRST);
    refuse(INDEX_GAP);
    await run(second, {
      ...overrides,
      logSink: {
        write: (event): void => {
          log.push(event);
          if (event.op === "indexing.document.extraction-started") arm();
        },
      },
    });
    expect(refusals).toBe(0);
    expect(index().vectors).toHaveLength(1);
    expect(answers()).toBe(true);
  });
});

const processEndsAtFirstPassage = `
const [root, config] = process.argv.slice(1);
const { dbPath, capsuleId, documentId, rootPath, relativePath, content, pages, policy, identity } = JSON.parse(config);
const { openKnowledgeStore } = await import(new URL("store.js", root).href);
const { runIndexingJob } = await import(new URL("indexing/orchestrator.js", root).href);
const { memoryFs } = await import(new URL("discovery/test-support.js", root).href);
const { createDefaultParserRegistry, syntheticProgressiveExtractor } = await import(new URL("parsers/index.js", root).href);
const store = openKnowledgeStore({ dbPath });
const vectorFor = ${deterministicVector.toString()};
const request = async ({ input }) => {
  if (/^[A-Za-z]{12}$/u.test(input)) {
    const { db } = store._internal;
    const scope = { capsule: capsuleId, document: documentId };
    const note = db.prepare("SELECT 1 FROM parser_diagnostics WHERE capsule_id = :capsule AND document_id = :document AND code = 'READ_STARTED'").get(scope);
    const progress = db.prepare("SELECT page_cursor, phase FROM extraction_checkpoints WHERE capsule_id = :capsule AND document_id = :document").get(scope);
    if (note === undefined || progress?.page_cursor !== pages.totalPages || progress.phase !== "embedding") {
      console.error(JSON.stringify({ recordedStart: note !== undefined, progress }));
      process.exit(88);
    }
    process.exit(87);
  }
  return { ok: true, value: { vector: vectorFor(input, identity.vectorDimensions), modelId: identity.modelId } };
};
const job = runIndexingJob({
  capsuleId, store,
  parserRegistry: createDefaultParserRegistry(),
  workspaceFs: memoryFs(rootPath, [{ relativePath, content }]),
  embeddingAdapter: { endpoint: "https://example.test/v1", apiKey: "fixture", request },
  embedRetry: { maxRetries: 0, baseDelayMs: 0 },
  largeDocumentPolicy: policy,
  progressiveExtractors: [{ ...syntheticProgressiveExtractor(pages), matches: () => true }],
  batchSize: 1, concurrency: 1,
});
for await (const event of job) {
  if (event.kind === "document-failed") console.log(event.error.code);
}
store.close();
`;

function endProcessDuringStagedEmbedding(): void {
  const { db } = store._internal;
  const root = new URL("../../dist/", import.meta.url).href;
  const config = {
    dbPath: String(db.prepare("PRAGMA database_list").get()?.file),
    capsuleId: POD,
    documentId: DOCUMENT,
    identity: DEFAULT_EMBEDDING,
    rootPath: ROOT,
    relativePath: REL,
    content: large("B"),
    pages: PAGES,
    policy: {
      ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
      largeFileThresholdBytes: SMALL.length + 1,
      extractionWindowPages: PAGES.pagesPerWindow,
    },
  };
  const child = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", processEndsAtFirstPassage, root, JSON.stringify(config)],
    { encoding: "utf8" },
  );
  expect(child.status, child.stderr || child.stdout).toBe(87);
  const job = selectRunningJobByCapsule(db, POD);
  expect(job).toBeDefined();
  expect(settleInterruptedPod(store, POD, job?.id ?? "")).toBe("ready");
}

it("counts a replacement abandoned after reading but before its first passage survives", async () => {
  await run(large("A"));
  const before = index();
  const { maxRetryCount } = DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY;
  for (let attempt = 0; attempt <= maxRetryCount; attempt += 1) endProcessDuringStagedEmbedding();
  const events = await run(large("B"));
  const failed = events.find((event) => event.kind === "document-failed");
  expect(failed?.error.message).toBe(
    "large-document retry count exceeded the configured resource policy",
  );
  expect(log.find(({ op }) => op === "indexing.document.resume-decided")?.extra).toMatchObject({
    decision: "exhausted",
    retryCount: maxRetryCount + 1,
    maxRetryCount,
  });
  expect(index().document_text_windows).toEqual(before.document_text_windows);
  expect(index().vectors).toEqual(before.vectors);
  expect(answers()).toBe(true);
});

it.each(["reading pages", "embedding passages"])(
  "keeps the previous version and crash count when a replacement is paused while %s",
  async (phase) => {
    await run(large("A"));
    const before = index();
    endProcessDuringStagedEmbedding();
    const controller = new AbortController();
    const stop = (): void => {
      controller.abort();
    };
    const embeddingAdapter = adapterWith(() => {
      stop();
      return true;
    });
    const lane =
      phase === "reading pages"
        ? { progressiveExtractors: [extractorWith(stop)] }
        : { embeddingAdapter };

    const events = await run(large("B"), { ...lane, signal: controller.signal });

    expect(events.at(-1)?.kind).toBe("job-cancelled");
    expect(index().document_text_windows).toEqual(before.document_text_windows);
    expect(index().vectors).toEqual(before.vectors);
    expect(selectExtractionCheckpoint(store._internal.db, POD, DOCUMENT)).toMatchObject({
      phase: "complete",
      pageCursor: PAGES.totalPages,
      retryCount: 1,
    });
  },
);

it.each([false, true])(
  "clears the count when a staged read fails by itself (recovery needs restart: %s)",
  async (needsRestart) => {
    await run(large("A"));
    const before = index();
    const { db } = store._internal;
    endProcessDuringStagedEmbedding();
    endProcessDuringStagedEmbedding();
    expect(selectExtractionCheckpoint(db, POD, DOCUMENT)?.retryCount).toBe(1);
    if (needsRestart) refuse(CHECKPOINT, Number.POSITIVE_INFINITY);
    const reader = extractorWith(() => {
      arm();
      throw new Error("fixture parser failed");
    });

    const attempt = run(large("B"), { progressiveExtractors: [reader] });
    if (needsRestart) {
      await expect(attempt).rejects.toMatchObject({ code: "ERR_SQLITE_ERROR" });
      const interrupted = selectRunningJobByCapsule(db, POD);
      expect(interrupted).toBeDefined();
      armed = false;
      expect(settleInterruptedPod(store, POD, interrupted?.id ?? "")).toBe("ready");
    } else {
      const events = await attempt;
      expect(events.some(({ kind }) => kind === "document-failed")).toBe(true);
    }

    expect(index().document_text_windows).toEqual(before.document_text_windows);
    expect(index().vectors).toEqual(before.vectors);
    expect(selectExtractionCheckpoint(db, POD, DOCUMENT)).toMatchObject({
      phase: "complete",
      pageCursor: PAGES.totalPages,
      retryCount: 0,
    });
  },
);

it("settles the read count before delivering the terminal embedding event", async () => {
  await run(large("A"));
  const controller = new AbortController();
  const receipt = (): unknown =>
    store._internal.db
      .prepare("SELECT message FROM parser_diagnostics WHERE code = 'READ_STARTED'")
      .get();
  let terminalObserved = false;
  await run(large("B"), { signal: controller.signal }, (event) => {
    if (event.kind !== "document-embedded") return;
    terminalObserved = true;
    expect(receipt()).toBeUndefined();
    controller.abort();
  });
  expect(terminalObserved).toBe(true);
  expect(receipt()).toBeUndefined();
  expect(index().vectors).toHaveLength(PAGES.totalPages);
});

it("settles a refused staged reading before delivering its failure event", async () => {
  await run(large("A"));
  const before = index();
  const controller = new AbortController();
  const parser = extractorWith();
  const refused: ProgressiveExtractor = {
    ...parser,
    async *extractWindows(...args): AsyncIterable<ProgressiveExtractionWindow> {
      for await (const window of parser.extractWindows(...args)) {
        yield {
          ...window,
          diagnostics: [
            ...window.diagnostics,
            refusalDiagnostic("engine-error", args[1].documentId),
          ],
        };
      }
    },
  };
  let terminalObserved = false;
  await run(
    large("B"),
    { signal: controller.signal, progressiveExtractors: [refused] },
    (event) => {
      if (event.kind !== "document-failed") return;
      terminalObserved = true;
      expect(
        store._internal.db
          .prepare("SELECT message FROM parser_diagnostics WHERE code = 'READ_STARTED'")
          .get(),
      ).toBeUndefined();
      controller.abort();
    },
  );
  expect(terminalObserved).toBe(true);
  expect(index().document_text_windows).toEqual(before.document_text_windows);
  expect(index().vectors).toEqual(before.vectors);
});
