// A Knowledge Pod that is processed changes its documents one by one. A managed knowledge result
// stands on the documents it returns, so only a change of those, or of what the person attached,
// may refuse it (FU-1223-04.3).

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  sealedLocalPodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import {
  addSourceToCapsule,
  createCapsule,
  createDefaultParserRegistry,
  openKnowledgeStore,
  QualityIntelligenceHandoff,
  resolveKnowledgeStorePath,
  runIndexingJob,
  updateCapsuleDetails,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";
import * as knowledge from "@oscharko-dev/keiko-local-knowledge";
import { scriptedAdapter } from "@oscharko-dev/keiko-local-knowledge/testing";
import type { NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { podFixture, type PodFixture } from "./_requirementSupport.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX,
  KNOWLEDGE_TOOL_RESULT_BYTES_MAX,
} from "./knowledge-tool-execution.js";
import {
  createKnowledgeRetrievalTurn,
  KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX,
  type KnowledgeRetrievalTurn,
} from "./knowledge-retrieval-turn.js";
import {
  createKnowledgeRequirementsProvider,
  type RequirementsToolContext,
} from "./requirementsTool.js";

const fixtures: PodFixture[] = [];
let sink: BufferedServerLogSink;
beforeEach(() => {
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
});
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  resetServerLogger();
});

async function call(
  f: PodFixture,
  name: "knowledge.documents" | "knowledge.review",
  args: CatalogJsonObject,
  override: Partial<RequirementsToolContext> = {},
): Promise<CatalogJsonObject> {
  const tool = createKnowledgeRequirementsProvider(f.deps)
    .tools()
    .find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error("Expected the shared Knowledge tool.");
  const result = await tool.execute(args, {
    chatId: f.chatId,
    userMessageId: "indexing-turn",
    invocationId: "indexing-invocation",
    correlationId: "indexing-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    meterModel: (model) => model,
    ...override,
  });
  return result.data;
}

function items(page: CatalogJsonObject): readonly CatalogJsonObject[] {
  return page.items as readonly CatalogJsonObject[];
}

async function documentArgs(f: PodFixture, name: string): Promise<CatalogJsonObject> {
  const page = await call(f, "knowledge.documents", { view: "inventory" });
  const found = items(page).find((item) => item.documentName === name);
  if (found === undefined) throw new Error(`Expected the document ${name}.`);
  return {
    documentScope: found.documentScope ?? "",
    revisionDigest: found.revisionDigest ?? "",
  };
}

function lastActivity(): Readonly<Record<string, unknown>> | undefined {
  const event = sink.events.filter(({ op }) => op === "knowledge.documents.operation").at(-1);
  expectActivityLogProof(
    "knowledge.documents.operation.line",
    formatActivityLogProofLine(event ?? {}),
  );
  return event?.extra;
}

/** The change happens at the given admission check of the call, before that check looks. */
function changeAtCheck(check: number, change: () => void): Partial<RequirementsToolContext> {
  let checks = 0;
  return {
    beforeEffect: (): boolean => {
      if ((checks += 1) === check) change();
      return true;
    },
  };
}

describe("a review while an indexing run writes its Pod", () => {
  const POD = "cap-live" as KnowledgeCapsuleId;

  function openStore(f: PodFixture): KnowledgeStore {
    return openKnowledgeStore({
      dbPath: resolveKnowledgeStorePath({ runtimeStateDir: f.runtimeDir }),
    });
  }

  function indexing(store: KnowledgeStore): ReturnType<typeof runIndexingJob> {
    return runIndexingJob({
      capsuleId: POD,
      parserRegistry: createDefaultParserRegistry(),
      workspaceFs: nodeWorkspaceFs,
      embeddingAdapter: scriptedAdapter(),
      store,
    });
  }

  async function indexedFolder(): Promise<PodFixture & { readonly folder: string }> {
    const f = await podFixture([], { redactor: (value) => value });
    fixtures.push(f);
    const folder = join(f.runtimeDir, "sources");
    mkdirSync(folder);
    for (const name of ["a.txt", "b.txt", "c.txt"])
      writeFileSync(join(folder, name), `Document ${name}, first edition.`);
    const store = openStore(f);
    try {
      createCapsule(store, {
        id: POD,
        displayName: "Live",
        tags: [],
        retrievalEffort: "default",
        outputMode: "answers",
        answerGroundingPolicy: "require-citations",
        modelUsePolicy: standardPodModelUsePolicy(),
        embeddingModelIdentity: {
          provider: "openai",
          modelId: "text-embedding-3-small",
          vectorDimensions: 1536,
          vectorMetric: "cosine",
        },
        lifecycleState: "draft",
        storageReference: "server/live",
      });
      addSourceToCapsule(store, POD, {
        id: "src-live" as KnowledgeSourceId,
        displayName: "Folder",
        tags: [],
        scope: { kind: "folder", rootPath: folder, recursive: true },
      });
      for await (const event of indexing(store)) expect(event.kind).not.toBe("job-failed");
    } finally {
      store.close();
    }
    f.deps.store.updateChat(f.chatId, {
      localKnowledgeScopes: [{ kind: "capsule", capsuleId: POD, connectedAtMs: 1 }],
    });
    return { ...f, folder };
  }

  /** Reviews a.txt; the real run replaces `edited` while the model is still answering. */
  async function reviewDuringRun(
    f: PodFixture & { readonly folder: string },
    edited: string,
    confirm: () => void,
    duringAnswer?: () => void,
  ): Promise<{ readonly result: CatalogJsonObject; readonly stillRunning: boolean }> {
    const args = await documentArgs(f, "a.txt");
    writeFileSync(join(f.folder, edited), `Document ${edited}, second edition, with more text.`);
    writeFileSync(join(f.folder, "c.txt"), "Document c.txt, second edition, with more text.");
    const store = openStore(f);
    const run = indexing(store)[Symbol.asyncIterator]();
    let stillRunning = false;
    const answered: NormalizedResponse = {
      modelId: "chat-model",
      content: JSON.stringify({ complete: true, findings: [] }),
      finishReason: "stop",
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: "review-request",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "low",
      },
    };
    Object.assign(f.deps, {
      modelPortFactory: () => ({
        call: async (): Promise<NormalizedResponse> => {
          const replaced = store._internal.db.prepare(
            "SELECT COUNT(*) AS n FROM documents WHERE safe_display_name = ? AND content_hash <> ?",
          );
          const before = store._internal.db
            .prepare("SELECT content_hash AS hash FROM documents WHERE safe_display_name = ?")
            .get(edited) as { readonly hash: string };
          let step = await run.next();
          while (
            step.done !== true &&
            (replaced.get(edited, before.hash) as { readonly n: number }).n === 0
          )
            step = await run.next();
          stillRunning = step.done !== true;
          duringAnswer?.();
          return answered;
        },
      }),
    });
    try {
      const result = await call(f, "knowledge.review", args, { confirmModelOperation: confirm });
      for (let step = await run.next(); step.done !== true; step = await run.next());
      return { result, stillRunning };
    } finally {
      store.close();
    }
  }

  it("keeps the review of a document when the run replaces another one", async () => {
    const f = await indexedFolder();
    const confirm = vi.fn();
    const { result, stillRunning } = await reviewDuringRun(f, "b.txt", confirm);
    expect(stillRunning).toBe(true);
    expect(result).toMatchObject({ outcome: "succeeded", view: "review" });
    expect(confirm).toHaveBeenCalledOnce();
    expect(lastActivity()).toMatchObject({ operation: "review", disposition: "served" });
  });

  it("rechecks Pod selection even while an unrelated file is being indexed", async () => {
    const f = await indexedFolder();
    const confirm = vi.fn();
    const { result, stillRunning } = await reviewDuringRun(f, "b.txt", confirm, () => {
      f.deps.store.updateChat(f.chatId, { localKnowledgeScopes: [] });
    });
    expect(stillRunning).toBe(true);
    expect(result).toMatchObject({ outcome: "failed", reason: "source-changed" });
    expect(confirm).not.toHaveBeenCalled();
    expect(lastActivity()).toMatchObject({ operation: "review", sourceRefusal: "source-changed" });
  });

  it("refuses the review of the document that the run replaces", async () => {
    const f = await indexedFolder();
    const confirm = vi.fn();
    const { result } = await reviewDuringRun(f, "a.txt", confirm);
    expect(result).toMatchObject({ outcome: "failed", reason: "source-changed" });
    expect(confirm).not.toHaveBeenCalled();
    expect(lastActivity()).toMatchObject({ operation: "review", sourceRefusal: "source-changed" });
  });
});

const WANTED = "doc-cap-wanted";
const VIEWS = ["search", "retrieve", "read"] as const;
/** The last admission check of each view: a search also checks before each of the two documents. */
const LAST_CHECK = { search: 4, retrieve: 2, read: 2 } as const;

async function twoPods(other = "Unrelated notes about the garden."): Promise<PodFixture> {
  const f = await podFixture(
    [
      { capsuleId: "cap-wanted", text: "The needle is kept in the archive." },
      { capsuleId: "cap-other", text: other },
      { capsuleId: "cap-unattached", text: "Not attached at first." },
    ],
    { redactor: (value) => value, bindPods: false },
  );
  fixtures.push(f);
  attach(f, [0, 1]);
  return f;
}

function attach(f: PodFixture, indexes: readonly number[]): void {
  f.deps.store.updateChat(f.chatId, {
    localKnowledgeScopes: indexes.flatMap((index) => {
      const capsuleId = f.capsuleIds[index];
      return capsuleId === undefined ? [] : [{ kind: "capsule", capsuleId, connectedAtMs: 1 }];
    }),
  });
}

function sql(f: PodFixture, statement: string, ...values: readonly string[]): void {
  f.withStore((store) => store._internal.db.prepare(statement).run(...values));
}

const COPY_WANTED =
  "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) SELECT ?, capsule_id, source_id, ?, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, 'pending', ? FROM documents WHERE id = 'doc-cap-wanted'";

/** What a run does to the attached Pods without touching the document the result returns. */
const PROCESSING: Readonly<Record<string, (f: PodFixture) => void>> = {
  "replaces another document": (f) => {
    sql(f, "UPDATE documents SET content_hash = ? WHERE id = 'doc-cap-other'", "8".repeat(64));
  },
  "adds a document to the same Pod": (f) => {
    sql(f, `${COPY_WANTED} ON CONFLICT DO NOTHING`, "added", "added.md", "added.md");
  },
  "removes another document": (f) => {
    sql(f, "DELETE FROM documents WHERE id = 'doc-cap-other'");
  },
  "takes another Pod out of service": (f) => {
    sql(f, "UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = 'cap-other'");
  },
  "rebuilds a further document of the same Pod in place": (f) => {
    sql(f, "UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = 'cap-wanted'");
  },
};

/** What must still refuse the result. */
const WITHDRAWN: Readonly<Record<string, (f: PodFixture) => void>> = {
  "a new version of the returned document": (f) => {
    sql(f, "UPDATE documents SET content_hash = ? WHERE id = ?", "9".repeat(64), WANTED);
  },
  "the removal of the returned document": (f) => {
    sql(f, "DELETE FROM documents WHERE id = ?", WANTED);
  },
  "the Pod of the returned document going out of service": (f) => {
    sql(f, "UPDATE capsules SET lifecycle_state = 'stale' WHERE id = 'cap-wanted'");
  },
  "a policy that denies its Pod, also while the Pod is processed": (f) => {
    f.withStore((store) =>
      updateCapsuleDetails(store, "cap-wanted" as KnowledgeCapsuleId, {
        modelUsePolicy: sealedLocalPodModelUsePolicy(),
      }),
    );
    sql(f, "UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = 'cap-wanted'");
  },
  "the person detaching its Pod": (f) => {
    attach(f, [1]);
  },
  "the person detaching another Pod": (f) => {
    attach(f, [0]);
  },
  "the person attaching a further Pod": (f) => {
    attach(f, [0, 1, 2]);
  },
};

async function callView(
  f: PodFixture,
  view: (typeof VIEWS)[number],
  override: Partial<RequirementsToolContext> = {},
): Promise<CatalogJsonObject> {
  const args = view === "read" ? await documentArgs(f, "cap-wanted.md") : { query: "needle" };
  return call(f, "knowledge.documents", { view, ...args }, override);
}

describe.each(VIEWS)("view %s while a Pod is processed", (view) => {
  it.each([false, true])(
    "withholds stale text under the same file hash (other listing changed: %s)",
    async (otherChanged) => {
      const f = await twoPods();
      const settled = await callView(f, view);
      expect(JSON.stringify(settled)).toContain("The needle is kept in the archive.");
      const change = vi.fn(() => {
        // A new parser reading of the same bytes can publish different text and keep the hash.
        sql(
          f,
          "UPDATE document_texts SET normalized_text = ? WHERE document_id = ?",
          "The needle can now be found in the reading room.",
          WANTED,
        );
        if (otherChanged) PROCESSING["replaces another document"]?.(f);
      });
      const page = await callView(f, view, changeAtCheck(LAST_CHECK[view], change));
      expect(change).toHaveBeenCalledOnce();
      if (view === "retrieve") {
        expect(page).toMatchObject({ outcome: "succeeded" });
        expect(items(page)[0]?.text).toBe("The needle can now be found in the");
        expect(JSON.stringify(page)).not.toContain("The needle is kept in the archive.");
        expect(lastActivity()).toMatchObject({ disposition: "served", newPassageCount: 1 });
        return;
      }
      expect(page).toMatchObject({ outcome: "failed", reason: "source-changed" });
      expect(page).not.toHaveProperty("items");
      expect(lastActivity()).toMatchObject({
        disposition: "refused",
        sourceRefusal: "source-changed",
      });
    },
  );

  it.each(Object.keys(PROCESSING))("keeps its result when the run %s", async (kind) => {
    const f = await twoPods();
    const change = vi.fn(() => PROCESSING[kind]?.(f));
    const page = await callView(f, view, changeAtCheck(LAST_CHECK[view], change));
    expect(change).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ outcome: "succeeded", view });
    expect(items(page).map((item) => item.documentName)).toEqual(["cap-wanted.md"]);
    expect(lastActivity()).toMatchObject({ operation: view, disposition: "served" });
  });

  it("keeps its result when another Pod comes into service", async () => {
    const f = await twoPods();
    PROCESSING["takes another Pod out of service"]?.(f);
    const change = vi.fn(() => {
      sql(f, "UPDATE capsules SET lifecycle_state = 'ready' WHERE id = 'cap-other'");
    });
    // One Pod answers at first, so a search has one document to check before.
    const check = view === "search" ? LAST_CHECK.search - 1 : LAST_CHECK[view];
    const page = await callView(f, view, changeAtCheck(check, change));
    expect(change).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ outcome: "succeeded", view });
  });

  it.each(Object.keys(WITHDRAWN))("refuses its result after %s", async (kind) => {
    const f = await twoPods();
    const change = vi.fn(() => WITHDRAWN[kind]?.(f));
    const page = await callView(f, view, changeAtCheck(LAST_CHECK[view], change));
    expect(change).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ outcome: "failed", reason: "source-changed" });
    expect(page).not.toHaveProperty("items");
    expect(lastActivity()).toMatchObject({
      operation: view,
      disposition: "refused",
      sourceRefusal: "source-changed",
    });
  });
});

describe("an inventory that ends on a changed document list", () => {
  it("is refused, because it stands on the whole list", async () => {
    const f = await twoPods();
    const change = vi.fn(() => PROCESSING["replaces another document"]?.(f));
    const args = { view: "inventory" };
    const page = await call(f, "knowledge.documents", args, changeAtCheck(2, change));
    expect(change).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ outcome: "failed", reason: "source-changed" });
    expect(lastActivity()).toMatchObject({ operation: "inventory", disposition: "refused" });
  });
});

describe("a literal search that ends on a changed document list", () => {
  it("claims to be complete only while the list it walked still stands", async () => {
    const f = await twoPods();
    const settled = await callView(f, "search");
    expect(settled.coverage).toMatchObject({ searchComplete: true });
    expect(lastActivity()).not.toHaveProperty("listingChanged");

    const page = await callView(
      f,
      "search",
      changeAtCheck(4, () => PROCESSING["replaces another document"]?.(f)),
    );
    expect(page.coverage).toMatchObject({ searchComplete: false });
    expect(page.nextStep).toMatch(/changed while this search ran.*without a cursor/u);
    expect(lastActivity()).toMatchObject({ disposition: "served", listingChanged: true });
  });

  it("keeps a full page of still-current matches when the document list changes", async () => {
    const query = "測".repeat(200);
    const padding = "衢".repeat(80) + String.fromCharCode(27).repeat(220);
    const text =
      "header. ".repeat(1_300) + (padding.slice(0, 120) + query + padding.slice(120)).repeat(11);
    const f = await podFixture(
      [{ capsuleId: "cap-wanted", text: "Terminal log.", name: "漢".repeat(75) + ".txt" }],
      { redactor: (value) => value },
    );
    fixtures.push(f);
    f.withStore(({ _internal: { contentCipher, db } }) => {
      db.prepare("UPDATE documents SET media_type = 'text/plain' WHERE id = ?").run(WANTED);
      db.prepare("UPDATE document_texts SET normalized_text = ? WHERE document_id = ?").run(
        contentCipher.sealText(text),
        WANTED,
      );
    });
    const args = { view: "search", query };
    const before = await call(f, "knowledge.documents", args);
    expect(items(before)).toHaveLength(11);
    expect(Buffer.byteLength(JSON.stringify(before))).toBeLessThan(
      KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX,
    );

    const change = vi.fn(() => PROCESSING["adds a document to the same Pod"]?.(f));
    const page = await call(f, "knowledge.documents", args, changeAtCheck(3, change));

    expect(change).toHaveBeenCalledOnce();
    expect(page).toMatchObject({ outcome: "succeeded", coverage: { searchComplete: false } });
    expect(items(page)).toEqual(items(before));
    expect(page).not.toHaveProperty("nextCursor");
    const bytes = Buffer.byteLength(JSON.stringify(page));
    expect(bytes).toBeGreaterThan(KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX);
    expect(bytes).toBeLessThan(KNOWLEDGE_TOOL_RESULT_BYTES_MAX);
    expect(lastActivity()).toMatchObject({ disposition: "served", listingChanged: true });
  });

  it("reports a document that left before its turn instead of refusing the search", async () => {
    const f = await twoPods();
    const page = await callView(
      f,
      "search",
      changeAtCheck(2, () => WITHDRAWN["the removal of the returned document"]?.(f)),
    );
    expect(page).toMatchObject({
      outcome: "succeeded",
      items: [],
      coverage: { documentReadable: false, searchComplete: false },
    });
  });

  it("offers no cursor that the next call would refuse", async () => {
    const f = await podFixture(
      [
        { capsuleId: "cap-wanted", text: "needle in the archive. ".repeat(30) },
        { capsuleId: "cap-other", text: "Unrelated notes." },
      ],
      { redactor: (value) => value },
    );
    fixtures.push(f);
    expect((await callView(f, "search")).nextCursor).toBeTypeOf("string");
    const page = await callView(
      f,
      "search",
      changeAtCheck(3, () => PROCESSING["replaces another document"]?.(f)),
    );
    expect(page).toMatchObject({ outcome: "succeeded", coverage: { atEnd: false } });
    expect(items(page)).toHaveLength(12);
    expect(page).not.toHaveProperty("nextCursor");
  });
});

describe("follow-up search of a document over the whole-read bound", () => {
  const passage = "The archive needle for this edition is MARIGOLD SEVENTEEN.";
  const offset = QualityIntelligenceHandoff.SCOPE_DOCUMENT_CHARS_MAX;
  const windowSize = 100_000;
  const tailWindow = Math.ceil(offset / windowSize);

  async function longDocument(text = passage, before = "", indexed = text): Promise<PodFixture> {
    const f = await podFixture([{ capsuleId: "cap-wanted", text: indexed }], {
      redactor: (value) => value,
    });
    fixtures.push(f);
    f.withStore(({ _internal: { contentCipher, db } }) => {
      db.prepare("DELETE FROM document_texts WHERE document_id = ?").run(WANTED);
      const insert = db.prepare(
        "INSERT INTO document_text_windows VALUES ('cap-wanted', ?, ?, ?, ?, ?)",
      );
      for (let start = 0; start < offset; start += windowSize) {
        const end = Math.min(start + windowSize, offset);
        insert.run(
          WANTED,
          Math.floor(start / windowSize),
          start,
          end,
          contentCipher.sealText(
            end === offset ? before.padStart(end - start) : " ".repeat(end - start),
          ),
        );
      }
      const split = 24;
      insert.run(
        WANTED,
        tailWindow,
        offset,
        offset + split,
        contentCipher.sealText(text.slice(0, split)),
      );
      insert.run(
        WANTED,
        tailWindow + 1,
        offset + split,
        offset + text.length,
        contentCipher.sealText(text.slice(split)),
      );
      db.prepare(
        "UPDATE chunks SET character_start = ?, character_end = ? WHERE document_id = ?",
      ).run(offset, offset + text.length, WANTED);
      db.prepare(
        "UPDATE parsed_units SET character_start = character_start + ?, character_end = character_end + ? WHERE document_id = ?",
      ).run(offset, offset, WANTED);
    });
    return f;
  }

  it("can cite the indexed passage across two windows without reading the whole document", async () => {
    const f = await longDocument();
    const whole = await call(f, "knowledge.documents", {
      view: "read",
      ...(await documentArgs(f, "cap-wanted.md")),
    });
    expect(whole.outcome).toBe("failed");
    const turn = createKnowledgeRetrievalTurn();
    turn.citationBase = 0;

    const page = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "archive needle" },
      { knowledgeRetrievalTurn: turn },
    );

    expect(items(page)).toMatchObject([{ text: passage, cite: "[1]" }]);
    expect(lastActivity()).toMatchObject({
      operation: "retrieve",
      disposition: "served",
      boundedPassageCount: 1,
    });
  });

  it("also cites a large document stored as one legacy text row", async () => {
    const f = await longDocument();
    f.withStore(({ _internal: { contentCipher, db } }) => {
      db.prepare("DELETE FROM document_text_windows WHERE document_id = ?").run(WANTED);
      db.prepare("INSERT INTO document_texts VALUES ('cap-wanted', ?, ?)").run(
        WANTED,
        contentCipher.sealText(" ".repeat(offset) + passage),
      );
    });
    const turn = createKnowledgeRetrievalTurn();
    turn.citationBase = 0;

    const page = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "archive needle" },
      { knowledgeRetrievalTurn: turn },
    );

    expect(items(page)).toMatchObject([{ cite: "[1]", text: passage }]);
    expect(lastActivity()).toMatchObject({ boundedPassageCount: 1 });
  });

  it("masks a deployment credential that starts outside the cited span", async () => {
    const prefix = "fixture-prefix-";
    const tail = "fixture-canary-tail";
    const f = await longDocument(tail + " " + passage, prefix);
    const withSecret = { ...f, deps: { ...f.deps, env: { FIGMA_ACCESS_TOKEN: prefix + tail } } };

    const page = await call(withSecret, "knowledge.documents", {
      view: "retrieve",
      query: "archive needle",
    });

    expect(items(page)).toMatchObject([{ text: passage }]);
    expect(JSON.stringify(page)).not.toContain(tail);
    expect(lastActivity()).toMatchObject({ boundedPassageCount: 1 });
  });

  it("clips a stored citation span that is wider than the delivery bound", async () => {
    const long = passage + " Repeated annotation.".repeat(1_200);
    const f = await longDocument(long, "", passage);
    const turn = createKnowledgeRetrievalTurn();
    turn.citationBase = 0;

    const page = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "archive needle" },
      { knowledgeRetrievalTurn: turn },
    );

    const excerpts = items(page);
    expect(excerpts).toMatchObject([{ cite: "[1]", shortened: true }]);
    expect(excerpts[0]?.text).toMatch(/^The archive needle.*…$/u);
    expect(lastActivity()).toMatchObject({ boundedPassageCount: 1 });
  });

  it("does not reserve a citation for a limit marker with no source text", async () => {
    const f = await longDocument();
    const limited = {
      ...f,
      deps: {
        ...f.deps,
        config: {
          providers: [],
          circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
          grounding: { maxExcerptChars: 1 },
        },
      },
    };
    const turn = createKnowledgeRetrievalTurn();
    turn.citationBase = 0;

    const page = await call(
      limited,
      "knowledge.documents",
      { view: "retrieve", query: "archive needle" },
      { knowledgeRetrievalTurn: turn },
    );

    expect(items(page)).toMatchObject([{ sourceUnavailable: true }]);
    expect(items(page)[0]).not.toHaveProperty("cite");
    expect(lastActivity()).not.toHaveProperty("boundedPassageCount");
  });

  it("withholds a passage when a required stored window is disconnected", async () => {
    const f = await longDocument();
    sql(
      f,
      "UPDATE document_text_windows SET character_start = character_start + 1 WHERE document_id = ? AND window_index = ?",
      WANTED,
      String(tailWindow + 1),
    );
    const turn = createKnowledgeRetrievalTurn();
    turn.citationBase = 0;

    const page = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "archive needle" },
      { knowledgeRetrievalTurn: turn },
    );

    expect(items(page)).toMatchObject([{ sourceUnavailable: true }]);
    expect(items(page)[0]).not.toHaveProperty("cite");
    expect(lastActivity()).not.toHaveProperty("boundedPassageCount");
  });

  it("reranks when that same bounded text changes during final admission", async () => {
    const f = await longDocument();
    const update = vi.fn(() => {
      f.withStore(({ _internal: { contentCipher, db } }) => {
        db.prepare(
          "UPDATE document_text_windows SET normalized_text = ? WHERE document_id = ? AND window_index = ?",
        ).run(
          contentCipher.sealText(passage.slice(24).replace("MARIGOLD", "BLUEBELL")),
          WANTED,
          tailWindow + 1,
        );
      });
    });
    const result = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "archive needle" },
      changeAtCheck(2, update),
    );

    expect(update).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ outcome: "succeeded" });
    expect(items(result)[0]?.text).toContain("BLUEBELL");
    expect(items(result)[0]?.text).not.toContain("MARIGOLD");
  });
});

describe("a passage replaced between ranking and projection", () => {
  it.each(["another Pod", "another file of the same Pod"])(
    "keeps the first ranking during indexing in %s",
    async (location) => {
      const f = await twoPods();
      const rank = afterRanking(() => {
        if (location === "another Pod") {
          sql(f, "UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = 'cap-other'");
          sql(
            f,
            "UPDATE document_texts SET normalized_text = ? WHERE document_id = 'doc-cap-other'",
            "Updated garden notes.",
          );
        } else {
          sql(f, "UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = 'cap-wanted'");
          sql(f, COPY_WANTED, "added", "added.md", "added.md");
        }
      });
      try {
        const result = await call(f, "knowledge.documents", { view: "retrieve", query: "needle" });
        expect(result).toMatchObject({ outcome: "succeeded", newPassageCount: 1 });
        expect(items(result)[0]?.text).toBe("The needle is kept in the archive.");
        expect(rank).toHaveBeenCalledOnce();
      } finally {
        rank.mockRestore();
      }
    },
  );

  function afterRanking(change: () => void): { mockRestore(): void } {
    const search = knowledge.searchVectorsForScope;
    return vi.spyOn(knowledge, "searchVectorsForScope").mockImplementation(async (...args) => {
      const result = await search(...args);
      change();
      return result;
    });
  }

  it("retries before reserving markers when the source changes while projecting the passage", async () => {
    const f = await twoPods();
    const turn = createKnowledgeRetrievalTurn();
    turn.citationBase = 0;
    const change = vi.fn(() => {
      sql(
        f,
        "UPDATE document_texts SET normalized_text = ? WHERE document_id = ?",
        "The ticket is kept in the archive.",
        WANTED,
      );
    });
    const redactor = (value: unknown): unknown => {
      if (value === "The needle is kept in the archive." && change.mock.calls.length === 0)
        change();
      return value;
    };
    const result = await call(
      { ...f, deps: { ...f.deps, redactor } },
      "knowledge.documents",
      { view: "retrieve", query: "needle" },
      { knowledgeRetrievalTurn: turn },
    );
    expect(change).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ outcome: "succeeded" });
    expect(items(result)[0]?.text).toBe("The ticket is kept in the archive.");
    expect(turn.citable).toHaveLength(1);
    expect(turn.searches).toBe(1);
  });

  it("searches the admitted replacement when the file hash advances during ranking", async () => {
    const f = await twoPods();
    let attempts = 0;
    const rank = afterRanking(() => {
      attempts += 1;
      if (attempts !== 1) return;
      sql(f, "UPDATE documents SET content_hash = ? WHERE id = ?", "7".repeat(64), WANTED);
      sql(
        f,
        "UPDATE document_texts SET normalized_text = ? WHERE document_id = ?",
        "The needle is kept in the kitchen.",
        WANTED,
      );
    });
    try {
      const result = await call(f, "knowledge.documents", { view: "retrieve", query: "needle" });
      expect(attempts).toBe(2);
      expect(items(result)[0]?.text).toBe("The needle is kept in the kitchen.");
    } finally {
      rank.mockRestore();
    }
  });

  it.each([1, 2])("retries once after a same-hash replacement (%i commits)", async (changes) => {
    const f = await twoPods();
    const turn = createKnowledgeRetrievalTurn();
    let attempts = 0;
    const rank = afterRanking(() => {
      attempts += 1;
      if (attempts <= changes)
        sql(
          f,
          "UPDATE document_texts SET normalized_text = ? WHERE document_id = ?",
          attempts === 1
            ? "The ticket is kept in the archive."
            : "The letter is kept in the archive.",
          WANTED,
        );
    });
    try {
      const result = await call(
        f,
        "knowledge.documents",
        { view: "retrieve", query: "needle" },
        { knowledgeRetrievalTurn: turn },
      );
      expect(attempts).toBe(2);
      if (changes === 1) {
        expect(items(result)[0]?.text).toBe("The ticket is kept in the archive.");
        expect(turn.searches).toBe(1);
      } else {
        expect(result).toMatchObject({ outcome: "failed", reason: "source-changed" });
        expect(result).not.toHaveProperty("items");
        expect(lastActivity()).toMatchObject({
          disposition: "refused",
          sourceRefusal: "source-changed",
        });
        expect(turn.searches).toBe(0);
        expect(turn.seen.size).toBe(0);
      }
    } finally {
      rank.mockRestore();
    }
  });
});

describe("a follow-up search that misses a document a run rebuilds in place", () => {
  /** What the run commits before it reads the first window of the new version: no passage is left. */
  function rebuildWanted(f: PodFixture): void {
    sql(f, "UPDATE capsules SET lifecycle_state = 'indexing' WHERE id = 'cap-wanted'");
    sql(f, "UPDATE documents SET status = 'pending' WHERE id = ?", WANTED);
    sql(f, "DELETE FROM parsed_units WHERE document_id = ?", WANTED);
    f.withStore((store) => {
      const left = store._internal.db
        .prepare("SELECT COUNT(*) AS n FROM chunks WHERE document_id = ?")
        .get(WANTED);
      expect(left).toEqual({ n: 0 });
    });
  }

  /** The question is redacted after the snapshot and right before the search reads the index. */
  async function retrieveDuringRebuild(
    f: PodFixture,
    turn: KnowledgeRetrievalTurn,
  ): Promise<CatalogJsonObject> {
    const rebuild = vi.fn(() => {
      rebuildWanted(f);
    });
    const redactor = (value: unknown): unknown => {
      if (value === "needle" && rebuild.mock.calls.length === 0) rebuild();
      return value;
    };
    const page = await call(
      { ...f, deps: { ...f.deps, redactor } },
      "knowledge.documents",
      { view: "retrieve", query: "needle" },
      { knowledgeRetrievalTurn: turn },
    );
    expect(rebuild).toHaveBeenCalledOnce();
    return page;
  }

  function expectIncomplete(page: CatalogJsonObject): void {
    expect(page).toMatchObject({ outcome: "succeeded", coverage: { searchComplete: false } });
    expect(page.nextStep).toMatch(/changed while this search ran.*not complete/u);
    expect(page.nextStep).not.toMatch(/No passage matched|say that the attached documents/u);
    // The result schema holds a next step of 600 characters.
    expect(page.nextStep).toMatch(/^.{1,600}$/u);
    expect(lastActivity()).toMatchObject({
      operation: "retrieve",
      disposition: "served",
      listingChanged: true,
      newPassageCount: page.newPassageCount,
      remainingSearchCount: page.remainingSearches,
    });
  }

  it.each(["chat", "run"] as const)(
    "does not claim that the documents hold nothing, nor count it as empty (%s)",
    async (owner) => {
      const f = await twoPods();
      const turn = createKnowledgeRetrievalTurn(owner);
      turn.emptyStreak = 1;
      const page = await retrieveDuringRebuild(f, turn);
      expect(items(page)).toEqual([]);
      expect(page).not.toHaveProperty("evidence");
      expectIncomplete(page);
      expect(page.nextStep).toMatch(/Search again/u);
      expect(turn).toMatchObject({ searches: 1, emptyStreak: 1, inFlight: 0 });
      // The number the model reads is what the next search finds.
      const spent = owner === "run" ? turn.emptyStreak : turn.searches;
      expect(page.remainingSearches).toBe(KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - spent);
    },
  );

  it.each([undefined, 3])(
    "says that passages may be missing when another document matched (cite base %s)",
    async (citationBase) => {
      const f = await twoPods("Another needle lies in the garden.");
      const turn = createKnowledgeRetrievalTurn();
      turn.citationBase = citationBase;
      const page = await retrieveDuringRebuild(f, turn);
      expect(items(page).map((item) => item.documentName)).toEqual(["cap-other.md"]);
      expect(page).toMatchObject({ evidence: "found", newPassageCount: 1 });
      expectIncomplete(page);
      expect(page.nextStep).toMatch(
        citationBase === undefined ? /Name the documents/u : /Cite each passage/u,
      );
      expect(turn).toMatchObject({ searches: 1, emptyStreak: 0 });
      expect(turn.seen.size).toBe(1);
    },
  );

  it("does not count a search that only met passages the model already has", async () => {
    const f = await twoPods("Another needle lies in the garden.");
    const turn = createKnowledgeRetrievalTurn();
    const args = { view: "retrieve", query: "needle" };
    await call(f, "knowledge.documents", args, { knowledgeRetrievalTurn: turn });
    const page = await retrieveDuringRebuild(f, turn);
    expect(page).toMatchObject({ evidence: "found", newPassageCount: 0 });
    expectIncomplete(page);
    expect(turn).toMatchObject({ searches: 2, emptyStreak: 0 });
  });

  it("keeps the retrieval budget and seen passages on a reused tool context without an explicit turn", async () => {
    const f = await twoPods();
    const tool = createKnowledgeRequirementsProvider(f.deps)
      .tools()
      .find((candidate) => candidate.name === "knowledge.documents");
    if (tool === undefined) throw new Error("Expected the shared Knowledge tool.");
    const context: RequirementsToolContext = {
      chatId: f.chatId,
      userMessageId: "indexing-turn",
      invocationId: "one-request",
      correlationId: "catalog",
      signal: new AbortController().signal,
      beforeEffect: () => true,
      meterModel: (model) => model,
    };
    const args = { view: "retrieve", query: "needle" };
    const first = await tool.execute(args, context);
    const second = await tool.execute(args, context);
    expect(first.data).toMatchObject({ evidence: "found" });
    expect(second.data).toMatchObject({
      newPassageCount: 0,
      remainingSearches: KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - 2,
    });
    const independent = await tool.execute(args, {
      ...context,
      signal: new AbortController().signal,
    });
    expect(independent.data).toEqual(first.data);
  });

  it("asks for no further search once the searches of the turn are spent", async () => {
    const f = await twoPods();
    const turn = createKnowledgeRetrievalTurn();
    turn.searches = KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - 1;
    const page = await retrieveDuringRebuild(f, turn);
    expect(page).not.toHaveProperty("evidence");
    expectIncomplete(page);
    expect(page.remainingSearches).toBe(0);
    expect(page.nextStep).not.toMatch(/Search again/u);
  });

  it("still says that nothing was found while the list stands", async () => {
    const f = await twoPods();
    const turn = createKnowledgeRetrievalTurn();
    const args = { view: "retrieve", query: "xylophone" };
    const page = await call(f, "knowledge.documents", args, { knowledgeRetrievalTurn: turn });
    expect(page).toMatchObject({ outcome: "succeeded", evidence: "none-found", items: [] });
    expect(page).not.toHaveProperty("coverage");
    expect(turn.emptyStreak).toBe(1);
  });
});
