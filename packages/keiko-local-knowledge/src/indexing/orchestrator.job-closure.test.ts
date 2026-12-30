// Field regression: a single multilingual PDF repeated its heading path, the section insert hit
// the (document, section path) unique index, and the raw SQLite throw escaped the run. The job
// row stayed `running` until the next store open overwrote it with the generic
// INDEXING_INTERRUPTED text, so the person never saw the cause. These tests pin both halves:
// repeated section paths persist, and any unexpected throw closes the job with its real class.

import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  DocumentId,
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  ParsedUnit,
  SectionRecord,
} from "@oscharko-dev/keiko-contracts";
import type { OpenAIEmbeddingAdapter } from "@oscharko-dev/keiko-model-gateway";
import { describe, expect, it } from "vitest";

import { createCapsule } from "../capsule-lifecycle.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { DEFAULT_EMBEDDING, freshStore, sampleCapsuleInput } from "../_support.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { documentIdFor } from "../discovery/index.js";
import { disambiguateSectionPaths, resolveDocumentStructure } from "../discovery/persist.js";
import {
  createDefaultParserRegistry,
  createParserRegistry,
  registerParser,
  type ParserAdapter,
  type ParserOptions,
  type ParserSelectionInput,
} from "../parsers/index.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import type { KnowledgeStore } from "../store.js";

import {
  DOCUMENT_INTERNAL_ERROR_CODE,
  INDEXING_INTERNAL_ERROR_CODE,
  runIndexingJob,
} from "./orchestrator.js";
import { selectJobById } from "./job-persist.js";
import { deterministicVector, happyAdapter } from "./_support.js";
import type { IndexingEvent } from "./types.js";

const ROOT = "/srv/job-closure";
const CAPSULE_ID = "cap-closure" as KnowledgeCapsuleId;
const HEADING = "Basic information";
const TEXT = "Deutsche Fassung des Abschnitts. English version of the section. ".repeat(6);

// A leaflet that sets the same title over each language version: two sections, one path.
function repeatedHeadingParser(): ParserAdapter {
  return Object.freeze({
    capability: Object.freeze({
      parserId: "repeated-heading",
      parserVersion: "1",
      matches: (input: ParserSelectionInput) => input.extension === "leaflet",
    }),
    parse: (input: ParserSelectionInput, options: ParserOptions) => {
      const half = Math.floor(TEXT.length / 2);
      const sections: SectionRecord[] = [
        {
          documentId: input.documentId,
          sectionPath: [HEADING],
          characterStart: 0,
          characterEnd: half,
        },
        {
          documentId: input.documentId,
          sectionPath: [HEADING],
          characterStart: half,
          characterEnd: TEXT.length,
        },
      ];
      const units: ParsedUnit[] = sections.map((section) => ({ kind: "section", ...section }));
      return {
        documentId: input.documentId,
        parser: { parserId: "repeated-heading", parserVersion: "1" },
        pages: [],
        sections,
        units,
        normalizedText: TEXT,
        diagnostics: [],
        extractedAt: options.now(),
      };
    },
  });
}

function fixture(): { readonly store: KnowledgeStore; readonly cleanup: () => void } {
  const fresh = freshStore();
  createCapsule(
    fresh.store,
    sampleCapsuleInput({ id: CAPSULE_ID, modelUsePolicy: standardPodModelUsePolicy() }),
  );
  addSourceToCapsule(fresh.store, CAPSULE_ID, {
    id: "src-closure" as KnowledgeSourceId,
    displayName: "leaflets",
    tags: [],
    scope: folderScope(ROOT),
  });
  return fresh;
}

async function run(
  store: KnowledgeStore,
  jobId: string,
  logEvents: KnowledgeLogEvent[] = [],
  force = false,
): Promise<readonly IndexingEvent[]> {
  const out: IndexingEvent[] = [];
  for await (const event of runIndexingJob({
    capsuleId: CAPSULE_ID,
    store,
    parserRegistry: registerParser(createParserRegistry(), repeatedHeadingParser()),
    workspaceFs: memoryFs(ROOT, [{ relativePath: "info.leaflet", content: TEXT }]),
    embeddingAdapter: happyAdapter(),
    idSource: () => jobId,
    force,
    logSink: {
      write: (event): void => {
        logEvents.push(event);
      },
    },
  })) {
    out.push(event);
  }
  return out;
}

function sectionCount(store: KnowledgeStore): number {
  const row = store._internal.db
    .prepare("SELECT COUNT(*) AS n FROM sections WHERE capsule_id = :c")
    .get({ c: CAPSULE_ID }) as { readonly n: number };
  return row.n;
}

describe("runIndexingJob — job closure", () => {
  it("keeps a legacy section path on unchanged input and renews it on a full rebuild", async () => {
    const { store, cleanup } = fixture();
    try {
      await run(store, "job-legacy");
      const { db, contentCipher } = store._internal;
      const last = db.prepare(
        "SELECT section_path_json AS path FROM parsed_units WHERE kind = 'section' " +
          "ORDER BY character_start DESC LIMIT 1",
      );
      const lastPath = (): string => contentCipher.openText(String(last.get()?.path));
      // Legacy readers kept the first heading on both passage records.
      db.exec(
        "UPDATE parsed_units SET section_path_json = (SELECT section_path_json FROM sections " +
          "ORDER BY character_start LIMIT 1) WHERE kind = 'section'",
      );
      expect(lastPath()).toBe(JSON.stringify([HEADING]));
      const unchanged = await run(store, "job-unchanged");
      expect(unchanged.some((event) => event.kind === "document-skipped")).toBe(true);
      expect(lastPath()).toBe(JSON.stringify([HEADING]));
      const rebuilt = await run(store, "job-rebuilt", [], true);
      expect(rebuilt.at(-1)?.kind).toBe("job-completed");
      expect(lastPath()).toBe(JSON.stringify([`${HEADING} (2)`]));
    } finally {
      cleanup();
    }
  });

  it("indexes a document whose sections repeat one heading path", async () => {
    const { store, cleanup } = fixture();
    try {
      const events = await run(store, "job-repeated");
      expect(events.at(-1)?.kind).toBe("job-completed");
      expect(selectJobById(store._internal.db, "job-repeated")?.status).toBe("succeeded");
      expect(sectionCount(store)).toBe(2);
      const { db, contentCipher } = store._internal;
      const passages = db
        .prepare(
          `SELECT s.section_path_json AS heading, u.section_path_json AS passage
           FROM sections s JOIN parsed_units u
           ON s.capsule_id = u.capsule_id AND s.document_id = u.document_id
           AND s.character_start = u.character_start AND s.character_end = u.character_end
           WHERE u.kind = 'section' ORDER BY s.character_start`,
        )
        .all();
      const names = passages.map(({ heading, passage }) => {
        const path = contentCipher.openText(String(passage));
        expect(path).toBe(contentCipher.openText(String(heading)));
        return path;
      });
      expect(names).toEqual([JSON.stringify([HEADING]), JSON.stringify([`${HEADING} (2)`])]);
    } finally {
      cleanup();
    }
  });

  it("closes the job with its real class when an unexpected error escapes the run", async () => {
    const { store, cleanup } = fixture();
    const secret = "/Users/someone/private/info.leaflet";
    store._internal.db.exec(
      "CREATE TRIGGER fail_progress BEFORE UPDATE OF total_documents ON indexing_jobs " +
        `WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, '${secret}'); END;`,
    );
    try {
      const logEvents: KnowledgeLogEvent[] = [];
      const events = await run(store, "job-internal", logEvents);
      const last = events.at(-1);
      expect(last?.kind).toBe("job-failed");
      const row = selectJobById(store._internal.db, "job-internal");
      expect(row?.status).toBe("failed");
      expect(row?.last_error_code).toBe(INDEXING_INTERNAL_ERROR_CODE);
      expect(row?.last_error_message).toContain("(ERR_SQLITE_ERROR)");
      expect(row?.last_error_message).not.toContain(secret);
      const finished = logEvents.find((event) => event.op === "indexing.job.finished");
      expect(finished?.correlationId).toBe("job-internal");
      expect(finished?.extra).toMatchObject({
        failureKind: INDEXING_INTERNAL_ERROR_CODE,
        jobStatus: "failed",
      });
      expect(JSON.stringify(logEvents)).not.toContain(secret);
    } finally {
      cleanup();
    }
  });
});

// One broken document used to end the whole run: the documents after it were never indexed, and the
// person had to find and remove the file before anything else in the pod could be read.
describe("runIndexingJob — one broken document", () => {
  const BROKEN = "b.txt";
  const SECRET = "/Users/someone/private/b.txt";
  const VECTORS =
    "SELECT COUNT(*) AS n FROM vectors v JOIN documents d ON d.id = v.document_id " +
    "WHERE d.document_path = :p";

  function breakDocument(
    store: KnowledgeStore,
    table: "chunks" | "parsed_units" | "vectors",
    onlyWhen = "",
  ): void {
    store._internal.db.exec(
      `CREATE TRIGGER fail_one BEFORE INSERT ON ${table} WHEN NEW.document_id = ` +
        `'${String(brokenId())}'${onlyWhen} BEGIN SELECT RAISE(ABORT, '${SECRET}'); END;`,
    );
  }

  function brokenId(): DocumentId {
    const sourceId = "src-closure" as KnowledgeSourceId;
    return documentIdFor({ capsuleId: CAPSULE_ID, sourceId, relativePath: BROKEN });
  }

  function batchAdapter(): OpenAIEmbeddingAdapter {
    const single = happyAdapter();
    return {
      ...single,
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

  async function indexThree(
    store: KnowledgeStore,
    adapter: OpenAIEmbeddingAdapter,
    version: string,
    log: KnowledgeLogEvent[] = [],
  ): Promise<readonly IndexingEvent[]> {
    const files = ["a.txt", BROKEN, "c.txt"].map((relativePath) => ({
      relativePath,
      content: `${relativePath} ${version} text about refunds.`,
    }));
    const out: IndexingEvent[] = [];
    for await (const event of runIndexingJob({
      capsuleId: CAPSULE_ID,
      store,
      parserRegistry: createDefaultParserRegistry(),
      workspaceFs: memoryFs(ROOT, files),
      embeddingAdapter: adapter,
      logSink: { write: (event): void => void log.push(event) },
    })) {
      out.push(event);
    }
    return out;
  }

  function vectorsOf(store: KnowledgeStore, path: string): number {
    return (store._internal.db.prepare(VECTORS).get({ p: path }) as { readonly n: number }).n;
  }

  function statusOf(store: KnowledgeStore, path: string): string | undefined {
    const row = store._internal.db
      .prepare("SELECT status FROM documents WHERE document_path = :p")
      .get({ p: path }) as { readonly status: string } | undefined;
    return row?.status;
  }

  it("rejects a mismatched vector update inside an indexing job", async () => {
    const { store, cleanup } = fixture();
    try {
      // Exercise the real identity guard inside the job's write transaction.
      store._internal.db.exec(`
        CREATE TRIGGER change_model AFTER INSERT ON vectors BEGIN
          UPDATE vectors SET embedding_model_id = 'replacement' WHERE rowid = NEW.rowid;
        END;
      `);
      const events = await indexThree(store, batchAdapter(), "v1");
      expect(events.at(-1)).toMatchObject({
        kind: "job-failed",
        error: { code: DOCUMENT_INTERNAL_ERROR_CODE },
        result: { processedDocuments: 0 },
      });
      expect(vectorsOf(store, "a.txt")).toBe(0);
    } finally {
      cleanup();
    }
  });

  it.each([
    ["extraction", "parsed_units", happyAdapter],
    ["chunking", "chunks", happyAdapter],
    ["a document's own embedding call", "vectors", happyAdapter],
    ["a shared embedding call", "vectors", batchAdapter],
  ] as const)("indexes every other document when %s throws", async (_lane, table, adapter) => {
    const { store, cleanup } = fixture();
    try {
      breakDocument(store, table);
      const log: KnowledgeLogEvent[] = [];
      const events = await indexThree(store, adapter(), "v1", log);
      const last = events.at(-1);
      expect(last).toMatchObject({
        kind: "job-completed",
        result: { totalDocuments: 3, processedDocuments: 2, failedDocuments: 1 },
      });
      expect([vectorsOf(store, "a.txt"), vectorsOf(store, "c.txt")]).toEqual([1, 1]);
      expect(vectorsOf(store, BROKEN)).toBe(0);
      expect(statusOf(store, BROKEN)).toBe("failed");
      expect(JSON.stringify([events, log])).not.toContain(SECRET);
    } finally {
      cleanup();
    }
  });

  it("keeps the previous version of a document whose update throws", async () => {
    const { store, cleanup } = fixture();
    try {
      await indexThree(store, happyAdapter(), "v1");
      // Only the longer new version cannot be stored; the previous one can be put back.
      breakDocument(store, "parsed_units", " AND NEW.character_end > 40");
      const log: KnowledgeLogEvent[] = [];
      const events = await indexThree(store, happyAdapter(), "v2, a longer second version", log);
      expect(events.at(-1)).toMatchObject({ kind: "job-completed" });
      expect(events.find((event) => event.kind === "document-failed")).toMatchObject({
        relativePath: BROKEN,
        error: { code: DOCUMENT_INTERNAL_ERROR_CODE },
      });
      expect(vectorsOf(store, BROKEN)).toBe(1);
      expect(statusOf(store, BROKEN)).toBe("failed");
      const failed = log.find((event) => event.op === "indexing.document.failed");
      expect(failed?.extra).toMatchObject({
        failureKind: DOCUMENT_INTERNAL_ERROR_CODE,
        causeKind: expect.stringMatching(/^SQLITE_\d+$/u) as string,
      });
    } finally {
      cleanup();
    }
  });

  // The failure is counted before the old version is put back; a store that throws there again
  // must not make two failures of one document.
  it.each([
    ["a shared embedding call", batchAdapter],
    ["its own embedding call", happyAdapter],
  ] as const)(
    "counts a document once when restoring it after %s throws",
    async (_lane, adapter) => {
      const { store, cleanup } = fixture();
      try {
        await indexThree(store, adapter(), "v1");
        let failedWrites = 0;
        store._internal.db.exec("PRAGMA trusted_schema = ON");
        store._internal.db.function("fail_second", (): number => (++failedWrites === 2 ? 1 : 0));
        store._internal.db.exec(
          "CREATE TRIGGER fail_restore BEFORE UPDATE OF status ON documents " +
            `WHEN NEW.status = 'failed' AND NEW.id = '${String(brokenId())}' AND fail_second() = 1 ` +
            `BEGIN SELECT RAISE(ABORT, '${SECRET}'); END;`,
        );
        const working = adapter();
        const refused = { ok: false, kind: "invalid-response" } as const;
        const refusing: OpenAIEmbeddingAdapter = {
          ...working,
          request: (request) =>
            request.input.includes(BROKEN) ? Promise.resolve(refused) : working.request(request),
          ...(working.requestBatch === undefined
            ? {}
            : {
                requestBatch: (request) =>
                  request.inputs.some((input) => input.includes(BROKEN))
                    ? Promise.resolve(refused)
                    : (working.requestBatch?.(request) ?? Promise.resolve(refused)),
              }),
        };

        const events = await indexThree(store, refusing, "v2");

        expect(failedWrites).toBeGreaterThanOrEqual(2);
        expect(events.at(-1)).toMatchObject({
          kind: "job-completed",
          result: { totalDocuments: 3, processedDocuments: 2, failedDocuments: 1 },
        });
      } finally {
        cleanup();
      }
    },
  );

  // With a shared embedding call a document's new version is published when the group is settled,
  // after its own processing: a throw there is still one document's (FU-1217-08.2).
  it("keeps the other documents of a shared flush when one new version cannot be published", async () => {
    const { store, cleanup } = fixture();
    try {
      await indexThree(store, batchAdapter(), "v1");
      // Armed by the shared call, so the new version is complete and only its publication fails.
      let armed = false;
      const armedAtFlush: OpenAIEmbeddingAdapter = {
        ...batchAdapter(),
        requestBatch: (request) => {
          // Not the preflight probe: the call that carries the new versions.
          armed ||= request.inputs.some((input) => input.includes("second version"));
          return batchAdapter().requestBatch?.(request) ?? Promise.reject(new Error("none"));
        },
      };
      // The store distrusts functions in its schema; this one is the test's own.
      store._internal.db.exec("PRAGMA trusted_schema = ON");
      store._internal.db.function("fail_publish", (): number => {
        const fail = armed;
        armed = false;
        return fail ? 1 : 0;
      });
      breakDocument(store, "vectors", " AND fail_publish() = 1");
      const log: KnowledgeLogEvent[] = [];

      const events = await indexThree(store, armedAtFlush, "v2, a second version", log);

      expect(events.at(-1)).toMatchObject({
        kind: "job-completed",
        result: { totalDocuments: 3, processedDocuments: 2, failedDocuments: 1 },
      });
      expect(events.find((event) => event.kind === "document-failed")).toMatchObject({
        relativePath: BROKEN,
        error: { code: DOCUMENT_INTERNAL_ERROR_CODE },
      });
      expect([
        vectorsOf(store, "a.txt"),
        vectorsOf(store, BROKEN),
        vectorsOf(store, "c.txt"),
      ]).toEqual([1, 1, 1]);
      expect(statusOf(store, BROKEN)).toBe("failed");
      expect(JSON.stringify([events, log])).not.toContain(SECRET);
    } finally {
      cleanup();
    }
  });
});

describe("disambiguateSectionPaths", () => {
  const documentId = "doc-1" as SectionRecord["documentId"];
  const section = (path: readonly string[]): SectionRecord => ({
    documentId,
    sectionPath: path,
    characterStart: 0,
    characterEnd: 1,
  });

  it("keeps unique paths untouched and numbers each repeat", () => {
    const out = disambiguateSectionPaths([
      section([]),
      section(["A"]),
      section(["A", "B"]),
      section(["A"]),
      section([]),
      section(["A"]),
    ]);
    expect(out.map((entry) => entry.sectionPath)).toStrictEqual([
      [],
      ["A"],
      ["A", "B"],
      ["A (2)"],
      ["(2)"],
      ["A (3)"],
    ]);
  });

  it("keeps unit positions across reordered spans, equal intervals and a real numbered title", () => {
    const first = section(["Notes"]);
    const second = { ...first, characterStart: 10, characterEnd: 20 };
    const other: ParsedUnit = {
      kind: "page",
      documentId,
      pageNumber: 1,
      characterStart: 0,
      characterEnd: 20,
    };
    const passage = (item: SectionRecord): ParsedUnit => ({ ...item, kind: "section" });
    const detached = passage(section(["Unrelated"]));
    const input = [passage(second), other, passage(first), detached, passage(second)];
    const { units } = resolveDocumentStructure(
      [first, second, section(["Notes (2)"]), { ...second }],
      input,
    );
    expect(units).toEqual([
      { ...passage(second), sectionPath: ["Notes (3)"] },
      other,
      passage(first),
      detached,
      { ...passage(second), sectionPath: ["Notes (4)"] },
    ]);
    expect(input[0]).toEqual(passage(second));
    expect(units[3]).toBe(detached);
  });

  it("never reuses a path a real heading already holds", () => {
    const out = disambiguateSectionPaths([section(["A"]), section(["A (2)"]), section(["A"])]);
    const keys = out.map((entry) => JSON.stringify(entry.sectionPath));
    expect(new Set(keys).size).toBe(3);
    expect(out[2]?.sectionPath).toStrictEqual(["A (3)"]);
  });
});
