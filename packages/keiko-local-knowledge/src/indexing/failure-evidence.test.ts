// A line that reports a throw of an indexing run names where it was thrown and what it wrapped
// (FU-1223-04.6). Without that a failed document or a closed job says `ERR_SQLITE_ERROR` or
// `MALFORMED_INPUT`, and nobody can tell which of a hundred writes or readers it was.

import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { activityLogLossCounters } from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { causeChain, keikoStackFrames } from "@oscharko-dev/keiko-activity-log";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { formatActivityLogProofLine } from "../../../../tests/support/activity-log-proof.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { createCapsule } from "../capsule-lifecycle.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import type { KnowledgeLogEvent, KnowledgeLogSink } from "../knowledge-log.js";
import { createDefaultParserRegistry, syntheticProgressiveExtractor } from "../parsers/index.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import type { KnowledgeStore } from "../store.js";

import { deterministicVector, happyAdapter } from "./_support.js";
import { INTERNAL_FAILURE_LIMIT, runIndexingJob } from "./orchestrator.js";
import { IndexingError, type IndexingOptions } from "./types.js";

const ROOT = "/srv/evidence";
const POD = "cap-evidence" as KnowledgeCapsuleId;
const PROTECTED = "/home/someone/.ssh";
const SECRET = "/Users/someone/private/customer.txt";
const KEIKO_FRAME = /^packages\/keiko-local-knowledge\/src\/[a-z/-]+(?:\.test)?\.ts:\d+:\d+$/u;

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
    id: "src-evidence" as KnowledgeSourceId,
    displayName: "documents",
    tags: [],
    scope: folderScope(ROOT),
  });
});

afterEach(() => {
  cleanup();
});

/** The sink as the server supplies it: the shared reducers behind the package's own port. */
function serverSink(): KnowledgeLogSink {
  return {
    errorEvidence: (error) => ({ frames: keikoStackFrames(error), causeChain: causeChain(error) }),
    write: (event): void => void log.push(event),
  };
}

function files(...names: readonly string[]): WorkspaceFs {
  return memoryFs(
    ROOT,
    names.map((name) => ({ relativePath: name, content: `${name}: text about refunds.` })),
  );
}

function run(options: Partial<IndexingOptions> = {}): ReturnType<typeof runIndexingJob> {
  return runIndexingJob({
    capsuleId: POD,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: files("a.txt"),
    embeddingAdapter: happyAdapter(),
    logSink: serverSink(),
    ...options,
  });
}

async function finish(options: Partial<IndexingOptions> = {}): Promise<void> {
  for await (const event of run(options)) expect(event).toBeDefined();
}

/** The line as it is stored: validated against its registration and redacted. */
function stored(op: string): Record<string, unknown> {
  const event = log.filter((entry) => entry.op === op).at(-1);
  expect(event, `expected a line ${op}`).toBeDefined();
  const line = formatActivityLogProofLine(event ?? {});
  expect(line).not.toContain(SECRET);
  return JSON.parse(line) as Record<string, unknown>;
}

function expectEvidence(op: string, causes?: readonly unknown[]): void {
  const line = stored(op);
  expect(line.frames).toEqual(expect.arrayContaining([expect.stringMatching(KEIKO_FRAME)]));
  expect(line.causeChain).toEqual(causes);
}

function refuseInsert(table: string): void {
  store._internal.db.exec(
    `CREATE TRIGGER refuse BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, '${SECRET}'); END;`,
  );
}

function batchAdapter(): OpenAIEmbeddingAdapter {
  return {
    ...happyAdapter(),
    requestBatch: (request) =>
      Promise.resolve({
        ok: true,
        value: request.inputs.map((input) => ({
          vector: deterministicVector(input, DEFAULT_EMBEDDING.vectorDimensions),
          modelId: DEFAULT_EMBEDDING.modelId,
        })),
      }),
  };
}

const thrown = (): never => {
  throw new TypeError(SECRET, { cause: new RangeError(SECRET) });
};

describe("a failed document", () => {
  it.each([
    ["extraction", "parsed_units", happyAdapter, undefined],
    ["its own embedding call", "vectors", happyAdapter, ["Error"]],
    ["a shared embedding call", "vectors", batchAdapter, ["Error"]],
  ] as const)("names the store's throw in %s", async (_lane, table, adapter, causes) => {
    refuseInsert(table);
    await finish({ embeddingAdapter: adapter() });
    expectEvidence("indexing.document.failed", causes);
    // Every document failed, so the run's closing line is about the same throw.
    expectEvidence("indexing.job.finished", causes);
    if (table === "vectors") expectEvidence("embedding.batch.persist-failed", causes);
  });

  it("names a throw while its text is cut into passages", async () => {
    refuseInsert("chunks");
    await finish();
    expectEvidence("indexing.chunking.failed", ["Error"]);
    expectEvidence("indexing.document.failed", ["Error"]);
    expectEvidence("indexing.job.finished", ["Error"]);
  });

  it("names a throw while a large document is cut into passages", async () => {
    refuseInsert("chunks");
    await finish(LARGE);
    expect(stored("indexing.chunking.failed").lane).toBe("bounded");
    expectEvidence("indexing.chunking.failed");
    expectEvidence("indexing.document.failed");
  });

  it("names the limit that a large document's passages went over", async () => {
    await finish({
      ...LARGE,
      largeDocumentPolicy: {
        ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
        largeFileThresholdBytes: 8,
        maxChunkCount: 1,
      },
    });
    expect(stored("indexing.document.failed").failureKind).toBe("RESOURCE_POLICY_EXCEEDED");
    expectEvidence("indexing.chunking.failed");
    expectEvidence("indexing.document.failed");
  });

  it("names a throw of the model that writes the context of its passages", async () => {
    await finish({
      contextualRetrieval: {
        enabled: true,
        modelId: "context-model",
        strict: true,
        chatGateway: { chat: () => Promise.reject(new TypeError(SECRET)) },
      },
    });
    expectEvidence("indexing.chunking.failed", ["TypeError"]);
    expect(stored("indexing.document.failed").failureKind).toBe("CONTEXTUAL_RETRIEVAL_FAILED");
    expectEvidence("indexing.document.failed", ["TypeError"]);
  });

  it("names a throw of the tokenizer that sizes the embedding calls", async () => {
    const embeds = (): boolean =>
      log.some((entry) => entry.op === "embedding.batch.transport-selected");
    await finish({
      embeddingAdapter: batchAdapter(),
      chunkingOptions: {
        tokenizer: {
          identity: "test",
          kind: "tokenizer",
          countTokens: (text) => (embeds() ? thrown() : text.length),
        },
      },
    });
    expectEvidence("embedding.batch.budgeting-failed", ["RangeError"]);
    expectEvidence("indexing.document.failed", ["RangeError"]);
  });
});

/** Whether the walk is over and the run reads the document itself. */
const reading = (): boolean =>
  log.some((entry) => entry.op === "indexing.document.extraction-started");

/** The working call until the run reads the document, which then throws. */
function failingWhileRead<A extends readonly unknown[], R>(
  working: (...args: A) => R,
): (...args: A) => R {
  return (...args) => (reading() ? thrown() : working(...args));
}

const LARGE: Partial<IndexingOptions> = {
  largeDocumentPolicy: { ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY, largeFileThresholdBytes: 8 },
  progressiveExtractors: [
    {
      ...syntheticProgressiveExtractor({ totalPages: 2, pageChars: 12, pagesPerWindow: 1 }),
      matches: () => true,
    },
  ],
};

const rejects = (): Promise<never> => Promise.resolve().then(thrown);

describe("a document that could not be read", () => {
  const unreadable: readonly (readonly [
    string,
    string,
    Partial<IndexingOptions>,
    () => Partial<WorkspaceFs>,
  ])[] = [
    ["resolved", "READ_FAILED", {}, (): Partial<WorkspaceFs> => ({ realPath: onFile("realPath") })],
    ["inspected", "STAT_FAILED", {}, (): Partial<WorkspaceFs> => ({ stat: onFile("stat") })],
    ["read", "READ_FAILED", {}, (): Partial<WorkspaceFs> => ({ readFileBytes: rejects })],
    [
      "opened in parts",
      "READ_FAILED",
      LARGE,
      (): Partial<WorkspaceFs> => ({ openFileReader: rejects }),
    ],
    [
      "read in parts",
      "READ_FAILED",
      LARGE,
      (): Partial<WorkspaceFs> => ({ readFileRange: rejects }),
    ],
  ];

  it.each(unreadable)(
    "names the throw when it cannot be %s",
    async (_step, code, options, broken) => {
      await finish({ ...options, workspaceFs: { ...files("a.txt"), ...broken() } });
      expect(stored("indexing.document.extraction-failed").failureKind).toBe(code);
      expectEvidence("indexing.document.extraction-failed", ["RangeError"]);
      expectEvidence("indexing.job.finished", ["RangeError"]);
    },
  );

  it("names the throw when it is gone right before it is read", async () => {
    const { stat } = files("a.txt");
    let seen = 0;
    await finish({
      workspaceFs: {
        ...files("a.txt"),
        // The first look at the file succeeds, the second one is right before its bytes are read.
        stat: (path) =>
          reading() && path.endsWith("a.txt") && (seen += 1) > 1 ? thrown() : stat(path),
      },
    });
    expect(stored("indexing.document.extraction-failed").failureKind).toBe("STAT_FAILED");
    expectEvidence("indexing.document.extraction-failed", ["RangeError"]);
  });

  it("names the refusal when its folder now leads to a protected one", async () => {
    const { realPath } = files("a.txt");
    await finish({
      workspaceFs: {
        ...files("a.txt"),
        realPath: (path) => (reading() && path === ROOT ? PROTECTED : realPath(path)),
      },
    });
    expect(stored("indexing.document.extraction-failed").failureKind).toBe("PATH_ESCAPE");
    expectEvidence("indexing.document.extraction-failed");
  });

  it("names the throw when its folder is no longer there", async () => {
    const { realPath } = files("a.txt");
    const root = failingWhileRead(realPath);
    await finish({
      workspaceFs: {
        ...files("a.txt"),
        realPath: (path) => (path === ROOT ? root(path) : realPath(path)),
      },
    });
    expectEvidence("indexing.document.extraction-failed", ["RangeError"]);
  });

  function onFile<M extends "realPath" | "stat">(method: M): WorkspaceFs[M] {
    const working = files("a.txt")[method] as (path: string) => never;
    const broken = failingWhileRead(working);
    return (path: string) => (path.endsWith("a.txt") ? broken(path) : working(path));
  }

  it("names the throw when its previous version stays because the file is locked", async () => {
    await finish();
    await finish({
      workspaceFs: { ...files("a.txt"), readFileBytes: rejects },
    });
    expect(stored("indexing.document.skipped").reason).toBe("transient-read-failure");
    expectEvidence("indexing.document.skipped", ["RangeError"]);
  });

  it("names a throw of a parser adapter", async () => {
    const registry = createDefaultParserRegistry();
    await finish({
      parserRegistry: { ...registry, resolve: thrown },
    });
    expect(stored("indexing.document.extraction-failed").failureKind).toBe("PARSER_FAILED");
    expectEvidence("indexing.document.extraction-failed", ["RangeError"]);
  });

  it("names a throw while the pages of a large document are read", async () => {
    const [extractor] = LARGE.progressiveExtractors ?? [];
    if (extractor === undefined) throw new Error("fixture has no reader");
    await finish({ ...LARGE, progressiveExtractors: [{ ...extractor, extractWindows: thrown }] });
    expectEvidence("indexing.document.extraction-failed", ["RangeError"]);
  });
});

// The Office and PDF readers turn their own throw into a verdict on the file, so a defect of Keiko
// reads like a damaged file. The throw may come from a library alone, so a marker stands for its frames.
describe("a reader that gives up on a file", () => {
  const MARK = "packages/keiko-local-knowledge/dist/parsers/marker.js:1:1";

  it.each(["a.docx", "a.pptx", "a.xlsx", "a.pdf"])("keeps its throw: %s", async (name) => {
    const caught: unknown[] = [];
    await finish({
      workspaceFs: memoryFs(ROOT, [{ relativePath: name, content: "PK\u0003\u0004 not a file" }]),
      logSink: {
        ...serverSink(),
        errorEvidence: (error) => {
          caught.push(error);
          return { frames: [MARK], causeChain: [] };
        },
      },
    });
    const line = stored("indexing.document.extraction-failed");
    expect(line).toMatchObject({ failureKind: "MALFORMED_INPUT", frames: [MARK] });
    expect(caught.every((error) => error instanceof Error)).toBe(true);
  });
});

describe("a folder that cannot be walked", () => {
  const onlyAt = <R>(end: string, working: (path: string) => R): ((path: string) => R) => {
    return (path) => (path.endsWith(end) ? thrown() : working(path));
  };
  const { realPath, stat } = files("a.txt");

  it.each([
    ["root", { realPath: thrown }, "READ_FAILED"],
    ["root's state", { stat: onlyAt(ROOT, stat) }, "READ_FAILED"],
    ["list of files", { readDir: thrown }, "READ_FAILED"],
    ["entry's place", { realPath: onlyAt("a.txt", realPath) }, "READ_FAILED"],
    ["entry's size", { stat: onlyAt("a.txt", stat) }, "STAT_FAILED"],
  ] as const)("names the throw of its %s", async (_step, broken, code) => {
    await finish({ workspaceFs: { ...files("a.txt"), ...broken } });
    expect(stored("indexing.discovery.scope-error").failureKind).toBe(code);
    expectEvidence("indexing.discovery.scope-error", ["RangeError"]);
    expectEvidence("indexing.job.finished", ["RangeError"]);
  });

  it("names the refusal of a root that leads to a protected folder", async () => {
    await finish({
      workspaceFs: {
        ...files("a.txt"),
        realPath: (path) => (path === ROOT ? PROTECTED : realPath(path)),
      },
    });
    expect(stored("indexing.discovery.scope-error").failureKind).toBe("PATH_ESCAPE");
    expectEvidence("indexing.discovery.scope-error");
  });

  it("names the throw when a single chosen file cannot be looked for", async () => {
    addSourceToCapsule(store, POD, {
      id: "src-chosen" as KnowledgeSourceId,
      displayName: "chosen",
      tags: [],
      scope: { kind: "files", rootPath: ROOT, files: ["a.txt"] },
    });
    await finish({
      sourceIds: ["src-chosen" as KnowledgeSourceId],
      workspaceFs: { ...files("a.txt"), exists: thrown },
    });
    expectEvidence("indexing.discovery.scope-error", ["RangeError"]);
  });
});

describe("a job that is closed", () => {
  it("keeps a typed failure code without storing its message when the iterator throws", async () => {
    const iterator = run()[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toMatchObject({ kind: "job-started" });
    const error = new IndexingError("PERSISTENCE_FAILED", SECRET);
    await expect(iterator.throw?.(error)).rejects.toBe(error);
    const row = store._internal.db
      .prepare("SELECT status, last_error_code, last_error_message FROM indexing_jobs")
      .get();
    expect(row).toMatchObject({ status: "failed", last_error_code: error.code });
    expect(row?.last_error_message).not.toContain(SECRET);
    expect(stored("indexing.job.finished").failureKind).toBe(error.code);
    expectEvidence("indexing.job.finished");
  });

  it("rejects a forged code even on a typed failure", async () => {
    const iterator = run()[Symbol.asyncIterator]();
    await iterator.next();
    const error = new IndexingError("PERSISTENCE_FAILED", SECRET);
    Object.defineProperty(error, "code", { value: "UNREGISTERED_FAILURE" });
    await expect(iterator.throw?.(error)).rejects.toBe(error);
    expect(stored("indexing.job.finished").failureKind).toBe("INDEXING_INTERNAL_ERROR");
  });

  it("names the throw that ended it", async () => {
    store._internal.db.exec(
      "CREATE TRIGGER refuse BEFORE UPDATE OF total_documents ON indexing_jobs " +
        `WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, '${SECRET}'); END;`,
    );
    await finish();
    expect(stored("indexing.job.finished").failureKind).toBe("INDEXING_INTERNAL_ERROR");
    expectEvidence("indexing.job.finished");
  });

  it("names the store's refusal when its row cannot be closed", async () => {
    store._internal.db.exec(
      "CREATE TRIGGER refuse BEFORE UPDATE OF status ON indexing_jobs " +
        `WHEN NEW.status <> 'running' BEGIN SELECT RAISE(ABORT, '${SECRET}'); END;`,
    );
    // The consumer leaves after the first event, so the run closes its row on the way out.
    await expect(
      (async (): Promise<void> => {
        for await (const event of run()) if (event.kind === "job-started") break;
      })(),
    ).rejects.toThrow(SECRET);
    expect(stored("indexing.job.finished").failureKind).toBe("ERR_SQLITE_ERROR");
    expectEvidence("indexing.job.finished");
  });

  it("names the throw that failed document after document", async () => {
    refuseInsert("vectors");
    const names = Array.from({ length: INTERNAL_FAILURE_LIMIT + 1 }, (_, n) => `${String(n)}.txt`);
    await finish({ workspaceFs: files(...names) });
    expect(stored("indexing.job.finished").failureKind).toBe("INDEXING_INTERNAL_ERROR");
    expectEvidence("indexing.job.finished", ["Error"]);
  });

  it("names the throw of the check that asks the search model first", async () => {
    await finish({ embeddingAdapter: { ...happyAdapter(), request: thrown } });
    expectEvidence("embedding.preflight.failed", ["RangeError"]);
    expect(stored("indexing.job.finished").failureKind).toBe("EMBEDDING_ADAPTER_FAILED");
    expectEvidence("indexing.job.finished", ["RangeError"]);
  });

  it("claims no throw where there was none", async () => {
    await finish();
    const refusing = { ok: false, kind: "invalid-response" } as const;
    await finish({
      workspaceFs: memoryFs(ROOT, [{ relativePath: "b.txt", content: "Another text." }]),
      embeddingAdapter: {
        ...happyAdapter(),
        request: (request) =>
          request.input.includes("Another")
            ? Promise.resolve(refusing)
            : happyAdapter().request(request),
      },
    });
    expect(log.some((entry) => entry.op === "indexing.document.failed")).toBe(true);
    for (const { extra } of log) {
      expect(extra).not.toHaveProperty("frames");
      expect(extra).not.toHaveProperty("causeChain");
    }
  });
});

describe("a log port that cannot reduce a throw", () => {
  it("still writes the line of a port without the reducers", async () => {
    refuseInsert("vectors");
    await finish({ logSink: { write: (event): void => void log.push(event) } });
    expect(stored("indexing.document.failed")).not.toHaveProperty("frames");
  });

  it("still writes the line when the reducers throw, and counts the loss", async () => {
    refuseInsert("vectors");
    const before = activityLogLossCounters();
    await finish({ logSink: { ...serverSink(), errorEvidence: thrown } });
    expect(stored("indexing.document.failed")).not.toHaveProperty("frames");
    expect(activityLogLossCounters()).not.toEqual(before);
  });
});
