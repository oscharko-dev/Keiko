// Text that its owner took away must leave the pod with the next run: a deleted file, a file that now
// asks for a password, a file that now leads out of the source. Only a file that was damaged keeps
// its previous version, and nothing else that fails in the same run may change that.

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { afterEach, describe, expect, it } from "vitest";

import { freshStore, sampleCapsuleInput } from "../_support.js";
import { createCapsule } from "../capsule-lifecycle.js";
import { DEFAULT_DISCOVERY_OPTIONS } from "../discovery/index.js";
import { folderScope, memoryFs, type MemoryFsFile } from "../discovery/test-support.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import {
  createDefaultParserRegistry,
  createParserRegistry,
  registerParser,
  type ParserRegistry,
} from "../parsers/index.js";
import { diagnostic, emptyResult } from "../parsers/_internal.js";
import { buildTextPdf, DOCX_SIMPLE, oleEncryptedPackage } from "../parsers/parser-test-fixtures.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import type { KnowledgeStore } from "../store.js";

import { holdPodForIndexing } from "./active-runs.js";
import { happyAdapter } from "./_support.js";
import { runIndexingJob } from "./orchestrator.js";
import type { IndexingEvent, IndexingOptions } from "./types.js";

const ROOT = "/srv/withdrawn";
const POD = "cap-withdrawn" as KnowledgeCapsuleId;

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function openPod(): KnowledgeStore {
  const { store, cleanup } = freshStore();
  cleanups.push(cleanup);
  createCapsule(
    store,
    sampleCapsuleInput({ id: POD, modelUsePolicy: standardPodModelUsePolicy() }),
  );
  addSourceToCapsule(store, POD, {
    id: "src-withdrawn" as KnowledgeSourceId,
    displayName: "documents",
    tags: [],
    scope: folderScope(ROOT),
  });
  return store;
}

async function run(
  store: KnowledgeStore,
  files: readonly MemoryFsFile[],
  overrides: Partial<IndexingOptions> = {},
): Promise<readonly IndexingEvent[]> {
  const events: IndexingEvent[] = [];
  for await (const event of runIndexingJob({
    capsuleId: POD,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(ROOT, files),
    embeddingAdapter: happyAdapter(),
    ...overrides,
  })) {
    events.push(event);
  }
  return events;
}

const failureCodes = (events: readonly IndexingEvent[]): readonly string[] =>
  events.flatMap((event) => (event.kind === "document-failed" ? [event.error.code] : []));

/** The documents a question can still find text of. */
function searchable(store: KnowledgeStore): readonly string[] {
  return store._internal.db
    .prepare(
      "SELECT DISTINCT d.document_path AS path FROM documents d " +
        "JOIN chunks c ON c.capsule_id = d.capsule_id AND c.document_id = d.id ORDER BY 1",
    )
    .all()
    .map((row) => (row as { readonly path: string }).path);
}

function storedTextCount(store: KnowledgeStore): number {
  return [
    "document_texts",
    "document_text_windows",
    "document_blobs",
    "chunks",
    "vectors",
    "chunk_lexical_index",
  ]
    .map(
      (table) =>
        (
          store._internal.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as {
            readonly n: number;
          }
        ).n,
    )
    .reduce((sum, count) => sum + count, 0);
}

const note = (relativePath: string, content = `Text of ${relativePath}.`): MemoryFsFile => ({
  relativePath,
  content,
});

describe("a file that its owner protected with a password", () => {
  const pdf = buildTextPdf(["Salary of the board"]);
  const protectedPdf = buildTextPdf(["Salary of the board"], { encrypted: true });

  it.each([
    ["contract.pdf", pdf, protectedPdf, {}],
    ["certificate.pdf", pdf, buildTextPdf(["x"], { encrypted: "certificate" }), {}],
    ["unknown-method.pdf", pdf, buildTextPdf(["x"], { encrypted: "unknown-method" }), {}],
    ["contract.docx", DOCX_SIMPLE, oleEncryptedPackage(), {}],
    [
      "large.pdf",
      pdf,
      protectedPdf,
      {
        largeDocumentPolicy: {
          ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY,
          largeFileThresholdBytes: pdf.byteLength + 1,
        },
      },
    ],
  ])("leaves no text of %s behind", async (relativePath, open, closed, overrides) => {
    const store = openPod();
    await run(store, [{ relativePath, content: open }], overrides);
    expect(searchable(store)).toEqual([relativePath]);

    const log: KnowledgeLogEvent[] = [];
    const events = await run(store, [{ relativePath, content: closed }], {
      ...overrides,
      logSink: { write: (event): void => void log.push(event) },
    });

    expect(failureCodes(events)).toEqual(["DISCOVERY_FAILED:ENCRYPTED_DOCUMENT"]);
    expect(storedTextCount(store)).toBe(0);
    const failed = log.filter((event) => event.op === "indexing.document.extraction-failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.errorKind).toBeDefined();
  });
});

it("leaves neither text nor stored original of a protected file when the run ends right after it", async () => {
  const store = openPod();
  const pdf = buildTextPdf(["Salary of the board"]);
  await run(store, [{ relativePath: "a.pdf", content: pdf }, note("b.txt")]);
  const blobs = (): unknown =>
    store._internal.db.prepare("SELECT COUNT(*) AS n FROM document_blobs").get();
  const before = blobs() as { readonly n: number };

  const closed = buildTextPdf(["Salary of the board"], { encrypted: true });
  for await (const event of runIndexingJob({
    capsuleId: POD,
    store,
    parserRegistry: createDefaultParserRegistry(),
    workspaceFs: memoryFs(ROOT, [{ relativePath: "a.pdf", content: closed }, note("b.txt")]),
    embeddingAdapter: happyAdapter(),
  })) {
    if (event.kind === "document-failed") break;
  }

  expect(blobs()).toEqual({ n: before.n - 1 });
  expect(searchable(store)).toEqual(["b.txt"]);
});

describe("a file that was damaged", () => {
  it("keeps its stored original with its previous text", async () => {
    const store = openPod();
    const blobs = (): unknown =>
      store._internal.db
        .prepare(
          "SELECT d.status, d.blob_ref = b.content_hash AS referenced FROM documents d " +
            "LEFT JOIN document_blobs b ON b.capsule_id = d.capsule_id",
        )
        .all();
    const pdf = buildTextPdf(["Minutes of the first meeting"]);
    await run(store, [{ relativePath: "minutes.pdf", content: pdf }]);
    expect(blobs()).toEqual([{ status: "extracted", referenced: 1 }]);

    await run(store, [{ relativePath: "minutes.pdf", content: pdf.slice(0, 40) }]);

    expect(blobs()).toEqual([{ status: "failed", referenced: 1 }]);
    expect(searchable(store)).toEqual(["minutes.pdf"]);
  });
});

// Which failures of a file keep its previous text is a decision per cause, so each one is named here.
describe("the previous text of a file whose new content was refused", () => {
  const refusing = (code: Parameters<typeof diagnostic>[0]): ParserRegistry => {
    const capability = { parserId: "refusing", parserVersion: "2", matches: (): boolean => true };
    return registerParser(createParserRegistry(), {
      capability,
      parse: ({ documentId }, options) =>
        emptyResult(capability, documentId, options, [
          diagnostic(code, "refused", documentId, "error"),
        ]),
    });
  };

  it.each([
    ["MALFORMED_INPUT", true],
    ["PARSER_TIMEOUT", true],
    ["OVERSIZED_FILE", true],
    ["ENCRYPTED_DOCUMENT", false],
    ["OBJECT_LIMIT_REACHED", true, "PARSER_FAILED"],
  ] as const)("%s keeps it: %s", async (code, keeps, reported: string = code) => {
    const store = openPod();
    await run(store, [note("a.txt")]);
    const events = await run(store, [note("a.txt", "Changed.")], {
      parserRegistry: refusing(code),
    });

    expect(failureCodes(events)).toEqual([`DISCOVERY_FAILED:${reported}`]);
    expect(searchable(store)).toEqual(keeps ? ["a.txt"] : []);
  });
});

describe("a file that is gone", () => {
  const damaged = note("plan.json", '{"plan":"second edi');

  it("leaves the pod although a damaged file fails in every run", async () => {
    const store = openPod();
    await run(store, [note("plan.json", '{"plan":"first"}'), note("a.txt"), note("b.txt")]);
    expect(searchable(store)).toEqual(["a.txt", "b.txt", "plan.json"]);

    const events = await run(store, [damaged, note("a.txt")]);

    expect(failureCodes(events)).toEqual(["DISCOVERY_FAILED:MALFORMED_INPUT"]);
    expect(searchable(store)).toEqual(["a.txt", "plan.json"]);
  });

  it("leaves the pod although a link in the folder leads out of it, and so does the link's old text", async () => {
    const store = openPod();
    await run(store, [note("a.txt"), note("b.txt"), note("linked.txt")]);

    const events = await run(store, [
      note("a.txt"),
      { ...note("linked.txt"), realPathOverride: "/srv/elsewhere/linked.txt" },
    ]);

    expect(failureCodes(events)).toEqual(["DISCOVERY_FAILED:PATH_ESCAPE"]);
    expect(searchable(store)).toEqual(["a.txt"]);
  });

  it("leaves the pod although a refused link would fill the file cap", async () => {
    const store = openPod();
    await run(store, [note("a.txt"), note("b.txt")]);

    await run(
      store,
      [note("a.txt"), { ...note("linked.txt"), realPathOverride: "/srv/elsewhere/linked.txt" }],
      { discoveryOptions: { ...DEFAULT_DISCOVERY_OPTIONS, maxFiles: 2 } },
    );

    expect(searchable(store)).toEqual(["a.txt"]);
  });

  it("stays while part of the source cannot be read: the file may only be out of sight", async () => {
    const store = openPod();
    await run(store, [note("a.txt"), note("sub/b.txt")]);
    const fs = memoryFs(ROOT, [note("a.txt"), note("sub/b.txt")]);
    await run(store, [], {
      workspaceFs: {
        ...fs,
        readDir: (path, maxEntries) => {
          if (path.endsWith("/sub")) throw new Error("EACCES");
          return fs.readDir(path, maxEntries);
        },
      },
    });

    expect(searchable(store)).toEqual(["a.txt", "sub/b.txt"]);
  });
});

describe("a run that is stopped while it waits for its pod", () => {
  it("ends as cancelled and closes its record", async () => {
    const store = openPod();
    const release = holdPodForIndexing(POD);
    cleanups.push(release);
    const controller = new AbortController();
    const log: KnowledgeLogEvent[] = [];
    const waiting = run(store, [note("a.txt")], {
      signal: controller.signal,
      logSink: { write: (event): void => void log.push(event) },
    });
    controller.abort();

    expect(await waiting).toMatchObject([
      { kind: "job-cancelled", result: { status: "cancelled", totalDocuments: 0 } },
    ]);
    expect(log.map((event) => event.op)).toEqual([
      "indexing.job.received",
      "indexing.job.finished",
    ]);
    expect(log[1]).toMatchObject({ errorKind: "cancelled", correlationId: log[0]?.correlationId });
  });
});
