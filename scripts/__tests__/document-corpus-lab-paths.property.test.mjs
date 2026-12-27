// Document corpus lab (#4836): seeded property test for unique section paths, through the public
// exports of `@oscharko-dev/keiko-local-knowledge` only (the package itself is closed to this task).
//
// A generated parser, registered with `createParserRegistry` / `registerParser`, emits an arbitrary
// section list: repeated paths, empty paths, real headings that look like an ordinal suffix
// (`Intro (2)`), Cyrillic, mixed scripts and composed/decomposed forms of one title. Each list is
// indexed with `runIndexingJob` into a fresh store. The store keeps one row per stored section path
// and refuses a duplicate, so a job that succeeds with no failed document proves the paths it
// stored are unique. No public reader exposes the stored paths, so they are not compared pairwise.
//
// Red proof: against a build of the parent of 6f46e0c9d (before #4834) this property fails with a
// replayable seed; docs/qa/document-corpus-lab.md records it.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  addSourceToCapsule,
  createCapsule,
  createParserRegistry,
  findResumableJob,
  openKnowledgeStore,
  registerParser,
  runIndexingJob,
} from "@oscharko-dev/keiko-local-knowledge";
import { scriptedAdapter } from "@oscharko-dev/keiko-local-knowledge/testing";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";

import {
  arrayOf,
  assertFrequencyFloor,
  checkProperty,
  oneOf,
  propertySettings,
  shrinkArray,
} from "../../tests/support/property-testing.ts";
import {
  LAB_EMBEDDING_IDENTITY,
  labStoreOptions,
} from "../testing/document-corpus-lab/job-child.mjs";

const EXTENSION = "sections";
const PROPERTY_NAME = "document corpus lab: every indexed section list stores unique paths";
const RUNS = 60;

// Titles chosen to collide: exact repeats, ordinal look-alikes, case and space variants, Cyrillic,
// mixed scripts, and one title in composed and decomposed Unicode form.
const TITLES = Object.freeze([
  "Intro",
  "Intro (2)",
  "Intro (3)",
  "intro",
  " Intro",
  "Basic information",
  "Basic information (2)",
  "Введение",
  "Введение (2)",
  "Основные сведения",
  "Intro Введение 概要",
  "مقدمة",
  "R\u00e9sum\u00e9",
  "Re\u0301sume\u0301",
  "",
]);

const title = (random) => random.pick(TITLES);
const sectionPath = oneOf(arrayOf(title, 0, 0), arrayOf(title, 1, 1), arrayOf(title, 1, 3));
const sectionList = arrayOf(sectionPath, 1, 12);

function sectionText(index) {
  return `Section ${String(index + 1)} of the generated document. `.repeat(4);
}

/** A parser that turns the JSON section list in the file into sections over generated text. */
function generatedSectionParser() {
  return Object.freeze({
    capability: Object.freeze({
      parserId: "generated-sections",
      parserVersion: "1",
      matches: (input) => input.extension === EXTENSION,
    }),
    parse: (input, options) => {
      const paths = JSON.parse(new globalThis.TextDecoder().decode(input.bytes));
      let cursor = 0;
      const sections = paths.map((path, index) => {
        const start = cursor;
        cursor += sectionText(index).length;
        return {
          documentId: input.documentId,
          sectionPath: path,
          characterStart: start,
          characterEnd: cursor,
        };
      });
      return {
        documentId: input.documentId,
        parser: { parserId: "generated-sections", parserVersion: "1" },
        pages: [],
        sections,
        units: sections.map((section) => ({ kind: "section", ...section })),
        normalizedText: paths.map((_path, index) => sectionText(index)).join(""),
        diagnostics: [],
        extractedAt: options.now(),
      };
    },
  });
}

const roots = [];

function freshCase() {
  const root = mkdtempSync(join(tmpdir(), "document-corpus-lab-paths-"));
  roots.push(root);
  const docs = join(root, "docs");
  // Encrypted like the server's store: the unique section-path index must hold over sealed labels.
  const store = openKnowledgeStore(labStoreOptions(join(root, "store", "knowledge.sqlite")));
  createCapsule(store, {
    id: "paths",
    displayName: "Paths",
    tags: [],
    retrievalEffort: "default",
    outputMode: "answers",
    answerGroundingPolicy: "require-citations",
    modelUsePolicy: standardPodModelUsePolicy(),
    embeddingModelIdentity: LAB_EMBEDDING_IDENTITY,
    lifecycleState: "draft",
    storageReference: "paths/capsule",
  });
  addSourceToCapsule(store, "paths", {
    id: "paths-source",
    displayName: "generated",
    tags: [],
    scope: { kind: "folder", rootPath: docs, recursive: false },
  });
  mkdirSync(docs, { recursive: true });
  return { root, docs, store };
}

async function indexSections(paths) {
  const { docs, store } = freshCase();
  try {
    writeFileSync(join(docs, `generated.${EXTENSION}`), JSON.stringify(paths));
    const events = [];
    for await (const event of runIndexingJob({
      capsuleId: "paths",
      parserRegistry: registerParser(createParserRegistry(), generatedSectionParser()),
      workspaceFs: nodeWorkspaceFs,
      embeddingAdapter: scriptedAdapter({ identity: LAB_EMBEDDING_IDENTITY }),
      store,
    })) {
      events.push(event);
    }
    return { events, running: findResumableJob(store, "paths") };
  } finally {
    store.close();
  }
}

const sumOf = (events, kind, field) =>
  events.filter((event) => event.kind === kind).reduce((sum, event) => sum + event[field], 0);

// The chunks and vectors of a list as long as the generated one whose paths are all different, over
// the same text: what the generated list must store too when no section is dropped.
const controls = new Map();
async function storedWithDistinctPaths(length) {
  if (!controls.has(length)) {
    const { events } = await indexSections(
      Array.from({ length }, (_value, index) => [`Distinct ${String(index)}`]),
    );
    controls.set(length, {
      chunks: sumOf(events, "document-chunked", "chunkCount"),
      vectors: sumOf(events, "document-embedded", "vectorCount"),
    });
  }
  return controls.get(length);
}

describe("document corpus lab: section paths", () => {
  afterAll(() => {
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  });

  it("indexes every generated section list without a duplicate path or a running job", async () => {
    const settings = propertySettings({ name: PROPERTY_NAME, runs: RUNS });
    let repeated = 0;
    await checkProperty({
      name: PROPERTY_NAME,
      runs: settings.runs,
      generate: sectionList,
      shrink: (value) => shrinkArray(value),
      property: async (paths) => {
        if (new Set(paths.map((path) => JSON.stringify(path))).size < paths.length) repeated += 1;
        const { events, running } = await indexSections(paths);
        const failed = events.filter((event) => event.kind === "document-failed");
        const terminal = events.at(-1);
        expect(failed.map((event) => event.error.code)).toEqual([]);
        expect(terminal?.kind).toBe("job-completed");
        expect(terminal?.result.status).toBe("succeeded");
        expect(running).toBeUndefined();
        // A succeeding job proves uniqueness only if the sections were stored and embedded.
        const stored = {
          chunks: sumOf(events, "document-chunked", "chunkCount"),
          vectors: sumOf(events, "document-embedded", "vectorCount"),
        };
        expect(stored.chunks).toBeGreaterThan(0);
        expect(stored.vectors).toBeGreaterThan(0);
        // A section dropped for its repeated path would leave fewer than distinct paths do.
        expect(stored).toEqual(await storedWithDistinctPaths(paths.length));
      },
    });
    // The property is vacuous unless repeated paths were actually generated.
    // The floor holds at the validated run count, so replaying one seed with one run still works.
    assertFrequencyFloor({
      what: "a section list with a repeated path",
      count: repeated,
      runs: settings.runs,
      share: 0.25,
      validatedRuns: RUNS,
    });
  }, 300_000);
});
