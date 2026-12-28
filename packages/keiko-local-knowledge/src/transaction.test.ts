// A full disk ends a SQLite transaction by itself. Every write of this package must then report the
// full disk, not the refusal of a second `ROLLBACK`.

import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import type {
  CapsuleSetId,
  ChunkId,
  EmbeddingModelIdentity,
  KnowledgeCapsuleId,
  KnowledgeSource,
  KnowledgeSourceId,
} from "@oscharko-dev/keiko-contracts";
import { KNOWLEDGE_CAPSULE_MIGRATIONS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-schema";
import { DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_EMBEDDING,
  freshStore,
  sampleCapsuleInput,
  sampleSourceInput,
} from "./_support.js";
import {
  createCapsule,
  deleteCapsule,
  getCapsule,
  updateCapsuleDetails,
  updateCapsuleEmbeddingModelIdentity,
  updateCapsuleState,
} from "./capsule-lifecycle.js";
import { createCapsuleSet, deleteCapsuleSet } from "./capsule-set-lifecycle.js";
import { chunkDocument } from "./chunking/chunker-runner.js";
import { lookupCitationPreviewSnapshot } from "./citation-preview-snapshot.js";
import { addSourcesToCapsule, composeCapsules } from "./composition.js";
import { replaceConnectorItemFingerprints } from "./connector-item-fingerprints.js";
import { extractDocument, type ExtractDocumentDeps } from "./discovery/extract.js";
import { documentIdFor, type ExtractionResult } from "./discovery/types.js";
import { failureCauseOf } from "./failure-cause.js";
import { folderScope, memoryFs } from "./discovery/test-support.js";
import { writePdfDocumentBlob } from "./document-blob-store.js";
import { startEmbeddingMigration } from "./embedding-migration.js";
import { KnowledgeNotFoundError, KnowledgeStoreError } from "./errors.js";
import {
  happyAdapter,
  seedCapsuleSourceAndDocument,
  seedDocumentWithChunks,
  type SeededFixture,
} from "./indexing/_support.js";
import { chunkDocumentBounded } from "./indexing/bounded-indexing.js";
import { embedChunkBatch } from "./indexing/embedding-batcher.js";
import {
  replaceLexicalRowsForDocument,
  upsertLexicalRows,
} from "./indexing/lexical-index-persist.js";
import { runIndexingJob } from "./indexing/orchestrator.js";
import { replaceRepositoryFileFingerprints } from "./indexing/repository-fingerprints.js";
import type { KnowledgeLogEvent } from "./knowledge-log.js";
import { replaceManualPageFingerprints } from "./manual-page-fingerprints.js";
import { createDefaultParserRegistry, syntheticProgressiveExtractor } from "./parsers/index.js";
import { buildTextPdf } from "./parsers/parser-test-fixtures.js";
import { applyRetentionToCapsule } from "./privacy/retention-applier.js";
import { rootErrorKind } from "./root-error-kind.js";
import {
  addSourceToCapsule,
  removeSourceFromCapsule,
  updateSourceScopeInCapsule,
} from "./source-lifecycle.js";
import { STORE_CONTENT_ENCRYPTION_TEST_CONSTANTS } from "./store-content-encryption.js";
import { openKnowledgeStore, type KnowledgeStore } from "./store.js";

const DISK_FULL = "SQLITE_13";
const ROOT = "/srv/docs";
const TEXT = "Alpha refund policy.";
const NOW = 1_700_000_000_000;
const MISSING_POD = "cap-missing" as KnowledgeCapsuleId;
const SET = "set-1" as CapsuleSetId;

// eslint-disable-next-line @typescript-eslint/unbound-method -- called with its own database below
const realExec = DatabaseSync.prototype.exec;

/**
 * Runs a write that needs more pages than the database may get, so SQLite itself raises the error. A
 * plain insert of one row: SQLite ends the whole transaction for it, and only the statement for others.
 */
function writeWithoutRoom(db: DatabaseSync): void {
  realExec.call(db, "CREATE TABLE no_room (filler BLOB)");
  const { page_count: pages } = db.prepare("PRAGMA page_count").get() as {
    readonly page_count: number;
  };
  db.prepare(`PRAGMA max_page_count = ${String(pages)}`).get();
  try {
    db.prepare("INSERT INTO no_room VALUES (zeroblob(4000000))").run();
  } finally {
    db.prepare("PRAGMA max_page_count = 1000000").get();
  }
}

/** The disk is full at every statement that starts with `at`, once `skip` of them have succeeded. */
function fillDisk(at: string, skip = 0): void {
  let seen = 0;
  vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
    if (sql.startsWith(at) && (seen += 1) > skip) writeWithoutRoom(this);
    realExec.call(this, sql);
  });
}

async function failureOf(work: () => unknown): Promise<unknown> {
  try {
    await work();
  } catch (error) {
    return error;
  } finally {
    vi.restoreAllMocks();
  }
  throw new Error("expected the full disk to end the write");
}

interface Pod extends SeededFixture {
  readonly store: KnowledgeStore;
  readonly source: KnowledgeSource;
  readonly chunkId: ChunkId;
}

let cleanup: () => void = () => undefined;
let pod: Pod;

function openPod(): Pod {
  const fresh = freshStore();
  cleanup = fresh.cleanup;
  const { store } = fresh;
  const seeded = seedCapsuleSourceAndDocument(store);
  const [chunkId] = seedDocumentWithChunks(store, seeded, TEXT);
  if (chunkId === undefined) throw new Error("fixture has no passage");
  createCapsuleSet(store, {
    id: SET,
    displayName: "Set",
    tags: [],
    capsuleIds: [seeded.capsuleId],
  });
  const source = addSourceToCapsule(store, seeded.capsuleId, {
    ...sampleSourceInput("src-files"),
    scope: folderScope(ROOT),
  });
  return { store, source, chunkId, ...seeded };
}

beforeEach(() => {
  pod = openPod();
});

afterEach(() => {
  vi.restoreAllMocks();
  cleanup();
});

function chunkParams({ capsuleId, sourceId, documentId }: Pod): SeededFixture {
  return { capsuleId, sourceId, documentId };
}

function lexicalRow({ capsuleId, sourceId, documentId, chunkId }: Pod): {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceId: KnowledgeSourceId;
  readonly documentId: SeededFixture["documentId"];
  readonly chunkId: ChunkId;
  readonly text: string;
  readonly updatedAt: number;
} {
  return { capsuleId, sourceId, documentId, chunkId, text: TEXT, updatedAt: NOW };
}

function extract(
  { store, capsuleId, source }: Pod,
  relativePath: string,
  deps: Partial<ExtractDocumentDeps> = {},
): Promise<ExtractionResult> {
  const content = "A".repeat(64);
  return extractDocument(
    {
      fs: memoryFs(ROOT, [{ relativePath, content }]),
      store,
      parserRegistry: createDefaultParserRegistry(),
      ...deps,
    },
    { capsuleId, source, file: { relativePath, sizeBytes: content.length } },
  );
}

const LARGE: Partial<ExtractDocumentDeps> = {
  largeDocumentPolicy: { ...DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY, largeFileThresholdBytes: 16 },
  progressiveExtractors: [
    syntheticProgressiveExtractor({ totalPages: 2, pageChars: 31, pagesPerWindow: 2 }),
  ],
};

const RENAMED: EmbeddingModelIdentity = { ...DEFAULT_EMBEDDING, modelId: "another-model" };

const WRITES: Readonly<Record<string, (pod: Pod) => unknown>> = {
  "create a pod": ({ store }) => createCapsule(store, sampleCapsuleInput({ id: MISSING_POD })),
  "change a pod's state": ({ store, capsuleId }) => updateCapsuleState(store, capsuleId, "ready"),
  "change a pod's model": ({ store, capsuleId }) =>
    updateCapsuleEmbeddingModelIdentity(store, capsuleId, RENAMED),
  "rename a pod": ({ store, capsuleId }) =>
    updateCapsuleDetails(store, capsuleId, { displayName: "New" }),
  "delete a pod": ({ store, capsuleId }) => deleteCapsule(store, capsuleId),
  "add a source": ({ store, capsuleId }) =>
    addSourceToCapsule(store, capsuleId, sampleSourceInput("src-2")),
  "move a source": ({ store, capsuleId, sourceId }) =>
    updateSourceScopeInCapsule(store, capsuleId, sourceId, folderScope("/srv/other")),
  "remove a source": ({ store, capsuleId, sourceId }) => {
    removeSourceFromCapsule(store, capsuleId, sourceId);
  },
  "add several sources": ({ store, capsuleId }) =>
    addSourcesToCapsule(store, capsuleId, [sampleSourceInput("src-2")]),
  "create a set": ({ store, capsuleId }) =>
    createCapsuleSet(store, {
      id: "set-2" as CapsuleSetId,
      displayName: "Set",
      tags: [],
      capsuleIds: [capsuleId],
    }),
  "compose a set": ({ store, capsuleId }) =>
    composeCapsules(store, { displayName: "Set", capsuleIds: [capsuleId] }),
  "delete a set": ({ store }) => {
    deleteCapsuleSet(store, SET);
  },
  "store connector fingerprints": ({ store, capsuleId, sourceId }) => {
    replaceConnectorItemFingerprints(store, capsuleId, sourceId, [], "run");
  },
  "store manual page fingerprints": ({ store, capsuleId, sourceId }) => {
    replaceManualPageFingerprints(store, capsuleId, sourceId, [], "run");
  },
  "store repository fingerprints": ({ store, capsuleId, sourceId }) => {
    replaceRepositoryFileFingerprints(store, capsuleId, sourceId, [], "run");
  },
  "store a PDF for its preview": (target) => {
    const bytes = buildTextPdf(["Preview fixture"]);
    const contentHash = createHash("sha256").update(bytes).digest("hex");
    target.store._internal.db
      .prepare("UPDATE documents SET content_hash = ?, media_type = 'application/pdf' WHERE id = ?")
      .run(contentHash, target.documentId);
    return writePdfDocumentBlob(target.store, {
      ...chunkParams(target),
      contentHash,
      byteLength: bytes.byteLength,
      mediaType: "application/pdf",
      bytes,
    });
  },
  "read a citation preview": ({ store, capsuleId, chunkId }) =>
    lookupCitationPreviewSnapshot(store, capsuleId, chunkId),
  "apply the retention": ({ store, capsuleId }) =>
    applyRetentionToCapsule(store, capsuleId, { retainVectorsDays: 1 }, NOW),
  "start a change of the embedding model": ({ store, capsuleId }) => {
    startEmbeddingMigration(store, RENAMED, [{ capsuleId, choice: "leave" }]);
  },
  "cut a document into passages": (target) =>
    chunkDocument(target.store, { ...chunkParams(target), sourceText: TEXT, force: true }),
  "cut a large document into passages": (target) =>
    chunkDocumentBounded(target.store, chunkParams(target), undefined, undefined),
  "store vectors": (target) =>
    embedChunkBatch([{ ...chunkParams(target), id: target.chunkId, text: TEXT }], {
      adapter: happyAdapter(),
      store: target.store,
      pinnedIdentity: DEFAULT_EMBEDDING,
      concurrency: 1,
      now: () => NOW,
      idSource: () => "storage",
    }),
  "store a read document": (target) => extract(target, "a.txt"),
  "store that a document cannot be read": (target) => extract(target, "a.unknown"),
  "start reading a large document": (target) => extract(target, "a.synthetic", LARGE),
};

describe("a full disk ends a write", () => {
  it.each(Object.entries(WRITES))("and is the reported cause: %s", async (_name, write) => {
    fillDisk("COMMIT");
    const failure = await failureOf(() => write(pod));

    expect(rootErrorKind(failure)).toBe(DISK_FULL);
    expect(pod.store._internal.db.isTransaction).toBe(false);
  });

  function fullDuringReadingWrite(fails: (phase: unknown, windows: unknown) => boolean): void {
    const documentId = documentIdFor({
      capsuleId: pod.capsuleId,
      sourceId: pod.source.id,
      relativePath: "a.synthetic",
    });
    const { db } = pod.store._internal;
    const reading = db.prepare(
      "SELECT phase, (SELECT count(*) FROM document_text_windows w " +
        "WHERE w.capsule_id = c.capsule_id AND w.document_id = c.document_id) AS windows " +
        "FROM extraction_checkpoints c WHERE capsule_id = :capsule AND document_id = :document",
    );
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (this === db && sql === "COMMIT") {
        const row = reading.get({ capsule: pod.capsuleId, document: documentId });
        if (row !== undefined && fails(row.phase, row.windows)) writeWithoutRoom(this);
      }
      realExec.call(this, sql);
    });
  }

  it("reports the original full-disk failure when the window and its failure receipt cannot be stored", async () => {
    fullDuringReadingWrite((phase, windows) => windows === 1 || phase === "failed");
    const { outcome } = await extract(pod, "a.synthetic", LARGE);

    expect(outcome).toMatchObject({ kind: "failed", error: { code: "PERSISTENCE_FAILED" } });
    expect(outcome.kind === "failed" && rootErrorKind(failureCauseOf(outcome.error))).toBe(
      DISK_FULL,
    );
    const { db } = pod.store._internal;
    expect(db.isTransaction).toBe(false);
    expect(db.prepare("SELECT count(*) AS windows FROM document_text_windows").get()).toEqual({
      windows: 0,
    });
  });

  it("surfaces the full disk when finalizing a large document", async () => {
    fullDuringReadingWrite((phase) => phase === "extracted");
    const failure = await failureOf(() => extract(pod, "a.synthetic", LARGE));

    expect(rootErrorKind(failure)).toBe(DISK_FULL);
    expect(pod.store._internal.db.isTransaction).toBe(false);
  });

  it.each([
    [
      "replaced",
      (): void => {
        const { store, capsuleId, documentId } = pod;
        replaceLexicalRowsForDocument(store._internal.db, capsuleId, documentId, [lexicalRow(pod)]);
      },
    ],
    [
      "added",
      (): void => {
        upsertLexicalRows(pod.store._internal.db, [lexicalRow(pod)]);
      },
    ],
  ])("inside a savepoint: search rows are %s", async (_name, write) => {
    fillDisk("RELEASE");
    expect(rootErrorKind(await failureOf(write))).toBe(DISK_FULL);
  });

  // The first write that holds rows of `table` meets the full disk; there is room again after it.
  it.each([
    ["extraction", "parsed_units", "indexing.document.failed", "causeKind"],
    ["embedding batcher", "vectors", "embedding.batch.persist-failed", "failureKind"],
  ])("and the activity log of the run names it: %s", async (_name, table, op, field) => {
    const { store, capsuleId, sourceId } = pod;
    updateCapsuleDetails(store, capsuleId, { modelUsePolicy: standardPodModelUsePolicy() });
    removeSourceFromCapsule(store, capsuleId, sourceId);
    let full = true;
    vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (full && sql === "COMMIT" && this.prepare(`SELECT 1 FROM ${table}`).get() !== undefined) {
        full = false;
        writeWithoutRoom(this);
      }
      realExec.call(this, sql);
    });
    const log: KnowledgeLogEvent[] = [];
    const events = runIndexingJob({
      capsuleId,
      parserRegistry: createDefaultParserRegistry(),
      workspaceFs: memoryFs(ROOT, [{ relativePath: "a.txt", content: TEXT }]),
      embeddingAdapter: happyAdapter(),
      store,
      logSink: {
        write: (event): void => {
          log.push(event);
        },
      },
    });
    const kinds: string[] = [];
    for await (const event of events) kinds.push(event.kind);

    expect(kinds).toContain("document-failed");
    const started = log.find((event) => event.op === "indexing.job.started");
    expect(started?.correlationId).toBeDefined();
    expect(log.find((event) => event.op === op)).toMatchObject({
      errorKind: expect.any(String) as string,
      correlationId: started?.correlationId,
      extra: { [field]: DISK_FULL },
    });
  });
});

describe("a full disk while a store is opened", () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "keiko-lk-full-"));
    dbPath = join(dir, "capsules.db");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function open(encrypted: boolean): KnowledgeStore {
    if (!encrypted) return openKnowledgeStore({ dbPath });
    const keyProvider = {
      providerId: "test",
      resolveKey: (): Uint8Array => new Uint8Array(32).fill(7),
    };
    return openKnowledgeStore({
      dbPath,
      protection: { mode: "encrypted-key-provider", keyProvider },
    });
  }

  function edit(change: (db: DatabaseSync) => void): void {
    const db = new DatabaseSync(dbPath);
    change(db);
    db.close();
  }

  function atSchemaVersion(version: number): void {
    edit((db) => {
      for (const migration of KNOWLEDGE_CAPSULE_MIGRATIONS) {
        if (migration.version > version) break;
        for (const statement of migration.up) db.exec(statement);
      }
      db.exec(`PRAGMA user_version = ${String(version)}`);
    });
  }

  const rebuild = KNOWLEDGE_CAPSULE_MIGRATIONS.find(
    (migration) => migration.requiresForeignKeysSuspended === true,
  );
  const OPENINGS: readonly (readonly [string, boolean, () => void])[] = [
    ["creates the tables", false, (): void => undefined],
    [
      "rebuilds a table other tables point to",
      false,
      (): void => {
        atSchemaVersion((rebuild?.version ?? 0) - 1);
      },
    ],
    [
      "encrypts what it holds",
      true,
      (): void => {
        open(false).close();
      },
    ],
    [
      "encrypts what an earlier version left readable",
      true,
      (): void => {
        open(true).close();
        edit((db) => {
          db.prepare("DELETE FROM schema_meta WHERE key = ?").run(
            STORE_CONTENT_ENCRYPTION_TEST_CONSTANTS.scopeKey,
          );
        });
      },
    ],
  ];

  it.each(OPENINGS)("is the reported cause when it %s", async (_name, encrypted, prepare) => {
    prepare();
    fillDisk("COMMIT");
    expect(rootErrorKind(await failureOf(() => open(encrypted)))).toBe(DISK_FULL);
    open(encrypted).close();
  });
});

describe("a write that fails while its transaction is still open", () => {
  it("ends it, so the next write can begin", () => {
    const { store, capsuleId, sourceId } = pod;
    const { db } = store._internal;
    const refused = (write: () => unknown): void => {
      expect(write).toThrow(KnowledgeNotFoundError);
      expect(db.isTransaction).toBe(false);
    };
    refused(() => updateCapsuleState(store, MISSING_POD, "ready"));
    refused(() => updateCapsuleEmbeddingModelIdentity(store, MISSING_POD, RENAMED));
    refused(() => deleteCapsule(store, MISSING_POD));
    refused(() => {
      removeSourceFromCapsule(store, MISSING_POD, sourceId);
    });
    refused(() => {
      deleteCapsuleSet(store, "set-missing" as CapsuleSetId);
    });
    expect(getCapsule(store, capsuleId)).toBeDefined();
  });

  it("undoes only the search rows when they are part of a larger write", () => {
    const { db } = pod.store._internal;
    upsertLexicalRows(db, [lexicalRow(pod)]);
    const rows = (): ReturnType<StatementSync["all"]> =>
      db.prepare("SELECT text FROM chunk_lexical_index").all();
    const before = rows();
    expect(before).toHaveLength(1);
    expect(before[0]?.text).toContain(lexicalRow(pod).text);
    db.exec("BEGIN");
    db.prepare("UPDATE capsules SET display_name = ? WHERE id = ?").run(
      "Outer write",
      pod.capsuleId,
    );
    const unknownPassage = { ...lexicalRow(pod), text: undefined as unknown as string };
    expect(() => {
      replaceLexicalRowsForDocument(db, pod.capsuleId, pod.documentId, [unknownPassage]);
    }).toThrow();
    expect(db.isTransaction).toBe(true);
    expect(rows()).toEqual(before);
    db.exec("COMMIT");
    expect(getCapsule(pod.store, pod.capsuleId)?.displayName).toBe("Outer write");
  });
});

describe("a refused new row", () => {
  interface Creation {
    readonly taken: string;
    readonly exists: string;
    readonly failed: string;
    readonly create: (id: string) => unknown;
  }
  const CREATIONS: readonly Creation[] = [
    {
      taken: "cap-1",
      exists: "capsule already exists",
      failed: "failed to create capsule",
      create: (id) =>
        createCapsule(pod.store, sampleCapsuleInput({ id: id as KnowledgeCapsuleId })),
    },
    {
      taken: String(SET),
      exists: "capsule set already exists",
      failed: "failed to create capsule set",
      create: (id) =>
        createCapsuleSet(pod.store, {
          id: id as CapsuleSetId,
          displayName: "Set",
          tags: [],
          capsuleIds: [pod.capsuleId],
        }),
    },
    {
      taken: "src-files",
      exists: "source already exists",
      failed: "failed to add source",
      create: (id) => addSourceToCapsule(pod.store, pod.capsuleId, sampleSourceInput(id)),
    },
  ];

  it.each(CREATIONS)("says $exists or $failed", async ({ taken, exists, failed, create }) => {
    const refusal = await failureOf(() => create(taken));
    expect(refusal).toBeInstanceOf(KnowledgeStoreError);
    expect(refusal).toMatchObject({ message: exists, cause: expect.any(Error) as Error });

    fillDisk("COMMIT");
    const failure = await failureOf(() => create("new"));
    expect(failure).toBeInstanceOf(KnowledgeStoreError);
    expect(failure).toMatchObject({ message: failed });
    expect(rootErrorKind(failure)).toBe(DISK_FULL);
  });
});

// The tests above cannot know a transaction that is added later.
it("leaves the end of a failed transaction to transaction.ts in every source file", () => {
  const offenders = readdirSync(import.meta.dirname, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .filter((file) => file !== "transaction.ts")
    .filter((file) =>
      /["'`]\s*ROLLBACK/iu.test(readFileSync(join(import.meta.dirname, file), "utf8")),
    );
  expect(offenders).toEqual([]);
});
