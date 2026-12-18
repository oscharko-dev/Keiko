// Field regression: a single multilingual PDF repeated its heading path, the section insert hit
// the (document, section path) unique index, and the raw SQLite throw escaped the run. The job
// row stayed `running` until the next store open overwrote it with the generic
// INDEXING_INTERRUPTED text, so the person never saw the cause. These tests pin both halves:
// repeated section paths persist, and any unexpected throw closes the job with its real class.

import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type {
  KnowledgeCapsuleId,
  KnowledgeSourceId,
  ParsedUnit,
  SectionRecord,
} from "@oscharko-dev/keiko-contracts";
import { describe, expect, it } from "vitest";

import { createCapsule } from "../capsule-lifecycle.js";
import { addSourceToCapsule } from "../source-lifecycle.js";
import { freshStore, sampleCapsuleInput } from "../_support.js";
import { folderScope, memoryFs } from "../discovery/test-support.js";
import { disambiguateSectionPaths } from "../discovery/persist.js";
import {
  createParserRegistry,
  registerParser,
  type ParserAdapter,
  type ParserOptions,
  type ParserSelectionInput,
} from "../parsers/index.js";
import type { KnowledgeLogEvent } from "../knowledge-log.js";
import type { KnowledgeStore } from "../store.js";

import { INDEXING_INTERNAL_ERROR_CODE, runIndexingJob } from "./orchestrator.js";
import { selectJobById } from "./job-persist.js";
import { happyAdapter } from "./_support.js";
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
): Promise<readonly IndexingEvent[]> {
  const out: IndexingEvent[] = [];
  for await (const event of runIndexingJob({
    capsuleId: CAPSULE_ID,
    store,
    parserRegistry: registerParser(createParserRegistry(), repeatedHeadingParser()),
    workspaceFs: memoryFs(ROOT, [{ relativePath: "info.leaflet", content: TEXT }]),
    embeddingAdapter: happyAdapter(),
    idSource: () => jobId,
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
  it("indexes a document whose sections repeat one heading path", async () => {
    const { store, cleanup } = fixture();
    try {
      const events = await run(store, "job-repeated");
      expect(events.at(-1)?.kind).toBe("job-completed");
      expect(selectJobById(store._internal.db, "job-repeated")?.status).toBe("succeeded");
      expect(sectionCount(store)).toBe(2);
    } finally {
      cleanup();
    }
  });

  it("closes the job with its real class when an unexpected error escapes the run", async () => {
    const { store, cleanup } = fixture();
    const secret = "/Users/someone/private/info.leaflet";
    store._internal.db.exec(
      `CREATE TRIGGER fail_sections BEFORE INSERT ON sections BEGIN SELECT RAISE(ABORT, '${secret}'); END;`,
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

  it("never reuses a path a real heading already holds", () => {
    const out = disambiguateSectionPaths([section(["A"]), section(["A (2)"]), section(["A"])]);
    const keys = out.map((entry) => JSON.stringify(entry.sectionPath));
    expect(new Set(keys).size).toBe(3);
    expect(out[2]?.sectionPath).toStrictEqual(["A (3)"]);
  });
});
