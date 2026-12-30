import { reportKnowledgeToolDelivery } from "./chat-source-delivery-knowledge.js";
import { openKnowledgeStoreForDeps } from "./local-knowledge-store-open.js";
import { bindSourceDeliveryReporter } from "./chat-source-delivery-store.js";
import {
  deriveRequirementInventory,
  REQUIREMENT_DOCUMENT_SCOPE_LENGTH,
  REQUIREMENT_DOCUMENT_SCOPE_MAX_LENGTH,
} from "@oscharko-dev/keiko-quality-intelligence";
import { activityLogOperationSchema } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  KNOWLEDGE_REVIEW_FAILURE_STAGES,
  KNOWLEDGE_REVIEW_VALIDATION_REASONS,
  KNOWLEDGE_STALE_SOURCE_REASONS,
} from "@oscharko-dev/keiko-contracts/runtime/knowledge-turn-coverage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  createDefaultChatCapability,
  createDefaultEmbeddingCapability,
  parseGatewayConfig,
  type GatewayCallRequest,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import {
  compileExternalCatalogSchema,
  describeCatalogSchemaMismatch,
} from "@oscharko-dev/keiko-tool-catalog";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import {
  createCapsuleSet,
  deleteCapsuleSet,
  updateCapsuleDetails,
} from "@oscharko-dev/keiko-local-knowledge";
import { scriptedAdapter } from "@oscharko-dev/keiko-local-knowledge/testing";
import {
  sealedLocalPodModelUsePolicy,
  standardPodModelUsePolicy,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { podFixture, specification, type PodFixture } from "./_requirementSupport.js";
import { DEFAULT_GROUNDING_LIMITS } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { UiHandlerDeps } from "./deps.js";
import {
  createKnowledgeRequirementsProvider,
  type RequirementsToolContext,
} from "./requirementsTool.js";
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
  decodeKnowledgeCursor,
  knowledgeDigest,
  KNOWLEDGE_SEARCH_DOCUMENT_STRIDE,
} from "./knowledge-document-source.js";
import { encodeCursor } from "./requirement-inventory.js";
import { GATEWAY_BUFFERED_BUDGET_FLOOR_MS } from "@oscharko-dev/keiko-model-gateway/internal/resilience";
import { REVIEW_WINDOW_CHARS, parseSemanticReview } from "./knowledge-semantic-review.js";
import {
  executeKnowledgeTool,
  KNOWLEDGE_RETRIEVE_PAYLOAD_BYTES_MAX,
  KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX,
} from "./knowledge-tool-execution.js";
import { buildRedactor } from "./deps.js";
import {
  createKnowledgeDocumentsTool,
  inventoryNextStep,
  KNOWLEDGE_RESULT_SCHEMA,
} from "./knowledgeDocumentsTool.js";
import {
  createKnowledgeRetrievalTurn,
  knowledgeCitationReadout,
  KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX,
  type KnowledgeRetrievalTurn,
} from "./knowledge-retrieval-turn.js";

vi.mock("@oscharko-dev/keiko-quality-intelligence", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@oscharko-dev/keiko-quality-intelligence")>();
  return { ...actual, deriveRequirementInventory: vi.fn(actual.deriveRequirementInventory) };
});

const fixtures: PodFixture[] = [];
let sink: BufferedServerLogSink;
beforeEach(() => {
  vi.mocked(deriveRequirementInventory).mockClear();
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));
});
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
  resetServerLogger();
});

async function fixture(text = specification(5).text): Promise<PodFixture> {
  const created = await podFixture([{ capsuleId: "cap-documents", text }], {
    redactor: (value) => value,
  });
  fixtures.push(created);
  return created;
}
function context(
  f: PodFixture,
  override: Partial<RequirementsToolContext> = {},
): RequirementsToolContext {
  return {
    chatId: f.chatId,
    userMessageId: "documents-turn",
    invocationId: "documents-invocation",
    correlationId: "documents-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    meterModel: (model) => model,
    ...override,
  };
}
async function call(
  f: PodFixture,
  name: string,
  args: CatalogJsonObject,
  override: Partial<RequirementsToolContext> = {},
): Promise<CatalogJsonObject> {
  const tool = createKnowledgeRequirementsProvider(f.deps)
    .tools()
    .find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error("Expected the shared Knowledge tool.");
  const result = await tool.execute(args, context(f, override));
  expect(describeCatalogSchemaMismatch(tool.descriptor.resultSchema, result.data)).toBeUndefined();
  return result.data;
}
function items(page: CatalogJsonObject): readonly CatalogJsonObject[] {
  return page.items as readonly CatalogJsonObject[];
}
function itemText(page: CatalogJsonObject): string {
  const text = items(page)[0]?.text;
  if (typeof text !== "string") throw new Error("Expected source text.");
  return text;
}
it.each(["chat", "coding-run"] as const)(
  "leads the %s document description with a valid retrieval call before listing other views",
  async (audience) => {
    const f = await fixture();
    const tool = createKnowledgeDocumentsTool(f.deps, audience);
    const { description, inputSchema } = tool.descriptor;
    expect(description).toMatch(
      /^Call knowledge\.documents with view=retrieve and query=<your question in your own words>\./u,
    );
    expect(description).toContain("Retrieve ignores documentScope, revisionDigest and cursor");
    expect(
      describeCatalogSchemaMismatch(inputSchema, { view: "retrieve", query: "release date" }),
    ).toBeUndefined();
  },
);

it("keeps unavailable passage guidance in the Coding description when steps are stripped", async () => {
  const f = await fixture();
  const tool = createKnowledgeDocumentsTool(f.deps, "coding-run");
  expect(tool.descriptor.description).toContain("Never cite an unavailable passage");
});

it("advertises the available requirement analysis tools in a Chat", async () => {
  const f = await fixture();
  const tools = createKnowledgeRequirementsProvider(f.deps).tools();
  const names = tools.map(({ name }) => name);
  expect(names).toContain("knowledge.requirements");
  expect(names).toContain("knowledge.review");
  const documents = tools.find(({ name }) => name === "knowledge.documents");
  expect(documents?.descriptor.description).toMatch(
    /this Chat.*knowledge\.requirements.*knowledge\.review/u,
  );
});

async function documentArgs(f: PodFixture): Promise<CatalogJsonObject> {
  const page = await call(f, "knowledge.documents", { view: "inventory" });
  const document = items(page)[0];
  if (document === undefined) throw new Error("Expected one document.");
  return {
    documentScope: document.documentScope ?? "",
    revisionDigest: document.revisionDigest ?? "",
  };
}
function withdrawReadSource(f: PodFixture, change: "revision" | "text" | "policy" | "scope"): void {
  if (change === "scope") {
    f.deps.store.updateChat(f.chatId, { localKnowledgeScopes: [] });
    return;
  }
  f.withStore((store) => {
    const db = store._internal.db;
    if (change === "text") {
      db.prepare("UPDATE document_texts SET normalized_text = ?").run(
        store._internal.contentCipher.sealText("A newer extracted source window."),
      );
    } else if (change === "revision") {
      db.prepare("UPDATE documents SET content_hash = ?").run("9".repeat(64));
    } else {
      const [capsuleId] = f.capsuleIds;
      if (capsuleId === undefined) throw new Error("Expected a selected Pod.");
      updateCapsuleDetails(store, capsuleId, { modelUsePolicy: sealedLocalPodModelUsePolicy() });
    }
  });
}

function response(payload: unknown): NormalizedResponse {
  return {
    modelId: "chat-model",
    content: JSON.stringify(payload),
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "review-request",
      promptTokens: 100,
      completionTokens: 100,
      latencyMs: 1,
      costClass: "low",
    },
  };
}
function reviewAnchorTexts(request: GatewayCallRequest): readonly string[] {
  const prompt = request.messages.find((message) => message.role === "user")?.content;
  if (typeof prompt !== "string") throw new Error("Expected the review prompt.");
  const parsed: unknown = JSON.parse(prompt);
  if (parsed === null || typeof parsed !== "object" || !("anchors" in parsed))
    throw new Error("Expected source anchors.");
  if (!Array.isArray(parsed.anchors)) throw new Error("Expected source anchors.");
  return parsed.anchors.map((anchor: unknown) => {
    if (anchor === null || typeof anchor !== "object" || !("text" in anchor))
      throw new Error("Expected source text.");
    if (typeof anchor.text !== "string") throw new Error("Expected source text.");
    return anchor.text;
  });
}

function addDocuments(f: PodFixture, count: number): void {
  f.withStore((store) => {
    const query = store._internal.db.prepare(
      "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) SELECT ?, capsule_id, source_id, ?, size_bytes, ?, content_hash, parser_id, parser_version, last_extracted_at, status, ? FROM documents WHERE id = 'doc-cap-documents'",
    );
    for (let index = 1; index < count; index++) {
      const id = `extra-${String(index).padStart(4, "0")}`;
      query.run(
        id,
        id,
        index % 2 === 0
          ? "application/pdf"
          : "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        `${id}.docx`,
      );
    }
  });
}

describe("managed unavailable document scope result schema", () => {
  const schema = compileExternalCatalogSchema(KNOWLEDGE_RESULT_SCHEMA);
  const scopeWidths = Array.from(
    { length: REQUIREMENT_DOCUMENT_SCOPE_MAX_LENGTH / REQUIREMENT_DOCUMENT_SCOPE_LENGTH },
    (_, index) => (index + 1) * REQUIREMENT_DOCUMENT_SCOPE_LENGTH,
  );

  it.each(scopeWidths)("accepts a canonical %i-character unavailable scope", (width) => {
    expect(
      describeCatalogSchemaMismatch(schema, {
        outcome: "succeeded",
        coverage: { unavailableDocumentScopes: ["a".repeat(width)] },
      }),
    ).toBeUndefined();
  });

  it.each([
    null,
    123,
    "",
    ...scopeWidths.flatMap((width) => ["a".repeat(width - 1), "a".repeat(width + 1)]),
    "A".repeat(REQUIREMENT_DOCUMENT_SCOPE_LENGTH),
    "g".repeat(REQUIREMENT_DOCUMENT_SCOPE_LENGTH),
    `${"a".repeat(REQUIREMENT_DOCUMENT_SCOPE_LENGTH)}\n`,
    ` ${"a".repeat(REQUIREMENT_DOCUMENT_SCOPE_LENGTH)}`,
  ])("refuses a noncanonical unavailable scope: %j", (scope) => {
    expect(
      describeCatalogSchemaMismatch(schema, {
        outcome: "succeeded",
        coverage: { unavailableDocumentScopes: [scope] },
      }),
    ).toBeDefined();
  });
});

describe("managed scoped document access", () => {
  it("resolves current Pod-set membership per read and refuses results settled after membership changes", async () => {
    const f = await podFixture(
      [
        { capsuleId: "cap-set-a", text: specification(1, { prefix: "AA" }).text, name: "A.md" },
        { capsuleId: "cap-set-b", text: specification(1, { prefix: "BB" }).text, name: "B.md" },
      ],
      { bindPods: false },
    );
    fixtures.push(f);
    const setId = "live-pod-set" as Parameters<typeof createCapsuleSet>[1]["id"];
    const member = (index: number): Parameters<typeof createCapsuleSet>[1]["capsuleIds"] => {
      const capsuleId = f.capsuleIds[index];
      if (capsuleId === undefined) throw new Error("Expected a seeded Pod.");
      return [capsuleId];
    };
    f.withStore((store) =>
      createCapsuleSet(store, { id: setId, displayName: "Set", tags: [], capsuleIds: member(0) }),
    );
    f.deps.store.updateChat(f.chatId, {
      localKnowledgeScopes: [{ kind: "capsule-set", capsuleSetId: setId, connectedAtMs: 1 }],
    });
    const original = await documentArgs(f);
    const generated = vi.fn(() => {
      f.withStore((store) => {
        deleteCapsuleSet(store, setId);
        createCapsuleSet(store, { id: setId, displayName: "Set", tags: [], capsuleIds: member(1) });
      });
      return Promise.resolve(response({ complete: true, findings: [] }));
    });
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    expect(await call(f, "knowledge.review", original)).toMatchObject({
      outcome: "failed",
      reason: "source-changed",
    });
    expect(generated).toHaveBeenCalledTimes(1);
    expect(await call(f, "knowledge.documents", { view: "read", ...original })).toMatchObject({
      outcome: "failed",
    });
    const updated = await call(f, "knowledge.documents", { view: "inventory" });
    expect(items(updated).map((item) => item.documentName)).toEqual(["B.md"]);
    expect(JSON.stringify(await call(f, "knowledge.requirements", {}))).toContain("BB-001");
    expect(JSON.stringify(await call(f, "knowledge.requirements", {}))).not.toContain("AA-001");
    const current = await documentArgs(f);
    f.withStore((store) =>
      updateCapsuleDetails(store, "cap-set-b" as Parameters<typeof updateCapsuleDetails>[1], {
        modelUsePolicy: sealedLocalPodModelUsePolicy(),
      }),
    );
    expect(await call(f, "knowledge.documents", { view: "read", ...current })).toMatchObject({
      outcome: "failed",
      reason: "stale",
    });
  });

  it("uses one collision-disambiguated inventory for document reads, reviews and requirements", async () => {
    const f = await fixture();
    const collisionIds = [
      "00000000-0000-4000-8000-00000001bbfc",
      "00000000-0000-4000-8000-00000001eacf",
    ];
    f.withStore((store) => {
      for (const id of collisionIds) {
        store._internal.db
          .prepare(
            "INSERT INTO documents (id, capsule_id, source_id, document_path, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, safe_display_name) SELECT ?, capsule_id, source_id, ?, size_bytes, media_type, content_hash, parser_id, parser_version, last_extracted_at, status, ? FROM documents WHERE id = 'doc-cap-documents'",
          )
          .run(id, id, `${id}.md`);
        store._internal.db
          .prepare(
            "INSERT INTO document_texts (capsule_id, document_id, normalized_text) SELECT capsule_id, ?, normalized_text FROM document_texts WHERE document_id = 'doc-cap-documents'",
          )
          .run(id);
      }
    });
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const inventory = await call(f, "knowledge.documents", { view: "inventory" });
    const colliding = items(inventory).filter(
      (item) => typeof item.documentScope === "string" && item.documentScope.startsWith("46980558"),
    );
    expect(colliding.map((item) => item.documentScope).sort()).toEqual([
      "4698055848705ae7",
      "46980558d62a4967",
    ]);
    expect(
      items(inventory).find((item) => item.documentName === "cap-documents.md")?.documentScope,
    ).toMatch(/^[0-9a-f]{8}$/u);
    for (const item of colliding) {
      const args = {
        documentScope: item.documentScope ?? "",
        revisionDigest: item.revisionDigest ?? "",
      };
      expect(await call(f, "knowledge.documents", { view: "read", ...args })).toMatchObject({
        outcome: "succeeded",
      });
      expect(await call(f, "knowledge.review", args)).toMatchObject({ outcome: "succeeded" });
      const requirements = await call(f, "knowledge.requirements", {
        documents: [item.documentScope ?? ""],
      });
      expect(items(requirements)).toHaveLength(5);
      expect(items(requirements).every((unit) => unit.documentScope === item.documentScope)).toBe(
        true,
      );
      expect(
        await call(f, "knowledge.documents", { view: "read", ...args, documentScope: "46980558" }),
      ).toMatchObject({ outcome: "failed" });
    }
    expect(generated).toHaveBeenCalledTimes(2);
    const unreadableId = collisionIds[0];
    if (unreadableId === undefined) throw new Error("Expected a colliding document.");
    const unreadableName = `${unreadableId}.md`;
    const unreadableScope = items(inventory).find(
      (item) => item.documentName === unreadableName,
    )?.documentScope;
    expect(unreadableScope).toHaveLength(2 * REQUIREMENT_DOCUMENT_SCOPE_LENGTH);
    f.withStore((store) =>
      store._internal.db
        .prepare("UPDATE documents SET status = 'unsupported' WHERE id = ?")
        .run(unreadableId),
    );
    const search = await call(f, "knowledge.documents", {
      view: "search",
      query: "Schadenmeldungen",
    });
    expect(search).toMatchObject({
      outcome: "succeeded",
      totals: { documentsNotExtracted: 1 },
      coverage: {
        documentsVisited: 3,
        atEnd: true,
        searchComplete: false,
        documentReadable: false,
        unavailableDocumentScopes: [unreadableScope],
      },
    });
    expect(items(search)).toHaveLength(2);
    expect(items(search).every((item) => item.documentScope !== unreadableScope)).toBe(true);
    expect(search.nextCursor).toBeUndefined();
  });

  it("pages the whole metadata inventory beyond the requirement-reader limit and keeps failed formats visible", async () => {
    const f = await fixture();
    addDocuments(f, 65);
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE documents SET status = 'unsupported' WHERE id = 'extra-0064'")
        .run();
    });
    const pages: CatalogJsonObject[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(f, "knowledge.documents", {
        view: "inventory",
        ...(cursor === undefined ? {} : { cursor }),
      });
      pages.push(page);
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
    } while (cursor !== undefined && pages.length < 10);
    expect(pages.flatMap(items)).toHaveLength(65);
    expect(pages[0]?.totals).toMatchObject({
      documentCount: 65,
      documentsNotExtracted: 1,
      documentsOmitted: 0,
    });
    expect(pages.slice(0, 2)).toMatchObject([
      { nextStep: expect.stringContaining("documents 1 to 20 of 65") as unknown },
      { nextStep: expect.stringContaining("documents 21 to 40 of 65") as unknown },
    ]);
    expect(pages.at(-1)).not.toHaveProperty("nextStep");
    expect(pages.at(-1)?.coverage).toMatchObject({ atEnd: true, inventoryComplete: false });
    expect(pages.flatMap(items).some((item) => item.extractionStatus === "unsupported")).toBe(true);
  });

  it("never lets a page pass for the whole list, the last reachable one included", () => {
    const first = inventoryNextStep({ offset: 0, next: 20, listable: 65 }, 65, false);
    expect(first).toContain("Never present it as the complete list");
    expect(first).toContain("continue with nextCursor to the last page");
    const last = { offset: 9_980, next: 10_000, listable: 10_000 };
    expect(inventoryNextStep(last, 10_050, false)).toContain("9981 to 10000 of 10050");
    expect(inventoryNextStep(last, 10_050, false)).toContain("Only the first 10000");
    expect(inventoryNextStep(last, 10_050, false)).not.toContain("nextCursor");
    expect(inventoryNextStep(last, 10_000, false)).toBeUndefined();
    expect(inventoryNextStep(last, 10_000, true)).toContain("could not be read");
    expect(inventoryNextStep({ offset: 0, next: 0, listable: 0 }, 0, false)).toBeUndefined();
  });

  it("reads successive immutable source ranges and refuses stale, foreign and revoked references", async () => {
    const source = "A requirement must remain anchored.\n".repeat(320);
    const f = await fixture(source);
    const args = await documentArgs(f);
    const first = await call(f, "knowledge.documents", { ...args, view: "read" });
    const second = await call(f, "knowledge.documents", {
      ...args,
      view: "read",
      cursor: first.nextCursor ?? "",
    });
    expect(first.outcome).toBe("succeeded");
    expect(items(first)[0]?.text).toBe(source.slice(0, 5000));
    expect(items(second)[0]).toMatchObject({
      characterStart: 5000,
      characterEnd: 10000,
      text: source.slice(5000, 10000),
    });
    expect(
      await call(f, "knowledge.documents", { ...args, view: "read", documentScope: "00000000" }),
    ).toMatchObject({ outcome: "failed" });
    f.withStore((store) => {
      updateCapsuleDetails(store, f.capsuleIds[0] as never, {
        modelUsePolicy: sealedLocalPodModelUsePolicy(),
      });
    });
    expect(await call(f, "knowledge.documents", { ...args, view: "read" })).toMatchObject({
      outcome: "failed",
      reason: "stale",
    });
  });

  it("pages literal search within a document and supports offsets beyond 250 documents without claiming skipped coverage", async () => {
    const f = await fixture("needle in the source.\n".repeat(30));
    const first = await call(f, "knowledge.documents", { view: "search", query: "needle" });
    const second = await call(f, "knowledge.documents", {
      view: "search",
      query: "needle",
      cursor: first.nextCursor ?? "",
    });
    expect(items(first)).toHaveLength(12);
    expect(items(second)).toHaveLength(12);
    expect(items(second)[0]?.characterStart).toBeGreaterThan(
      Number(items(first).at(-1)?.characterStart),
    );
    const altered = await call(f, "knowledge.documents", {
      view: "search",
      query: "needle",
      cursor: (typeof first.nextCursor === "string" ? first.nextCursor : "").replace(/^\d+/u, "0"),
    });
    expect(altered).toMatchObject({ outcome: "failed", reason: "cursor-stale" });
    addDocuments(f, 252);
    const restart = await call(f, "knowledge.documents", { view: "search", query: "absent" });
    const parsed = decodeKnowledgeCursor(
      typeof restart.nextCursor === "string" ? restart.nextCursor : "",
    );
    expect(parsed).toBeDefined();
    const skipped = await call(f, "knowledge.documents", {
      view: "search",
      query: "absent",
      cursor: encodeCursor({
        offset: 251 * KNOWLEDGE_SEARCH_DOCUMENT_STRIDE,
        fingerprint: parsed?.fingerprint ?? "",
      }),
    });
    expect(skipped).toMatchObject({
      outcome: "succeeded",
      coverage: { documentsVisited: 1, atEnd: true, searchComplete: false },
    });
  });

  it("searches only the credential-safe projection and reports its own coordinates", async () => {
    const secret = "configured-private-credential-value";
    const source = `Before ${secret} after-marker.`;
    const f = await fixture(source);
    const redact = vi.fn(buildRedactor({ FIGMA_ACCESS_TOKEN: secret }));
    Object.assign(f.deps, { redactor: redact });
    const projected = redact(source);
    if (typeof projected !== "string") throw new Error("Expected a string projection.");
    expect(projected).not.toContain(secret);
    for (const query of [secret, "configured-private", "credential-value"]) {
      redact.mockClear();
      const page = await call(f, "knowledge.documents", { view: "search", query });
      expect(page).toMatchObject({ outcome: "succeeded", items: [] });
      expect(redact.mock.calls.filter(([value]) => value === source)).toHaveLength(1);
      expect(JSON.stringify(page)).not.toContain("characterStart");
      expect(JSON.stringify(page)).not.toContain("characterEnd");
    }
    const page = await call(f, "knowledge.documents", { view: "search", query: "after-marker" });
    expect(items(page)).toHaveLength(1);
    expect(page.coverage).toMatchObject({ searchComplete: true, atEnd: true });
    expect(items(page)[0]).toMatchObject({
      positionSpace: "redacted-document-text",
      characterStart: projected.indexOf("after-marker"),
      characterEnd: projected.indexOf("after-marker") + "after-marker".length,
      text: projected,
    });
    expect(projected.indexOf("after-marker")).not.toBe(source.indexOf("after-marker"));
    expect(JSON.stringify(page)).not.toContain(secret);
    const read = await call(f, "knowledge.documents", { view: "read", ...(await documentArgs(f)) });
    expect(items(read)[0]).toMatchObject({ positionSpace: "original-document-text" });
  });

  it.each(["knowledge.documents", "knowledge.review"] as const)(
    "rejects unexpected fields in actual %s result payloads",
    async (name) => {
      const f = await fixture();
      Object.assign(f.deps, {
        modelPortFactory: () => ({
          call: (): Promise<NormalizedResponse> =>
            Promise.resolve(
              response({
                complete: true,
                findings: [
                  {
                    kind: "obligation",
                    anchors: [0],
                    proposal: "Preserve the obligation.",
                    question: "",
                  },
                ],
              }),
            ),
        }),
      });
      const args = await documentArgs(f);
      const page = await call(f, name, {
        ...args,
        ...(name === "knowledge.documents" ? { view: "read" } : {}),
      });
      const tool = createKnowledgeRequirementsProvider(f.deps)
        .tools()
        .find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error("Expected the Knowledge tool.");
      const first = items(page)[0];
      if (first === undefined) throw new Error("Expected a real result item.");
      const schema = tool.descriptor.resultSchema;
      expect(
        describeCatalogSchemaMismatch(schema, {
          ...page,
          items: [{ ...first, rawPath: "unexpected" }],
        }),
      ).toBeDefined();
      expect(
        describeCatalogSchemaMismatch(schema, { ...page, coverage: { rawText: "unexpected" } }),
      ).toBeDefined();
      expect(
        describeCatalogSchemaMismatch(schema, { ...page, totals: { rawText: "unexpected" } }),
      ).toBeDefined();
    },
  );

  it("does not certify unreadable source as a complete search", async () => {
    const f = await fixture("A source that cannot be read.");
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE documents SET status = 'unsupported' WHERE id = 'doc-cap-documents'")
        .run();
    });
    expect(await call(f, "knowledge.documents", { view: "search", query: "source" })).toMatchObject(
      {
        outcome: "succeeded",
        items: [],
        coverage: { documentReadable: false, searchComplete: false, atEnd: true },
      },
    );
  });

  it("fills one bounded literal-search page across several selected documents", async () => {
    const f = await podFixture(
      ["a", "b", "c"].map((suffix) => ({
        capsuleId: `scan-${suffix}`,
        text: "needle ".repeat(5),
      })),
      { redactor: (value) => value },
    );
    fixtures.push(f);
    const first = await call(f, "knowledge.documents", { view: "search", query: "needle" });
    expect(items(first)).toHaveLength(12);
    expect(first.coverage).toMatchObject({ documentsVisited: 3, atEnd: false });
    const last = await call(f, "knowledge.documents", {
      view: "search",
      query: "needle",
      cursor: first.nextCursor ?? "",
    });
    expect(items(last)).toHaveLength(3);
    expect(last.coverage).toMatchObject({ atEnd: true });
    expect(new Set([...items(first), ...items(last)].map((item) => item.documentScope)).size).toBe(
      3,
    );
    const absent = await call(f, "knowledge.documents", { view: "search", query: "absent" });
    expect(absent).toMatchObject({
      items: [],
      coverage: { documentsVisited: 3, searchComplete: true, atEnd: true },
    });
  });

  it("bounds each search scan and preserves continuation through unreadable metadata entries", async () => {
    const f = await fixture("No literal hit here.");
    addDocuments(f, 105);
    const first = await call(f, "knowledge.documents", { view: "search", query: "absent" });
    expect(first.coverage).toMatchObject({
      documentsVisited: 100,
      atEnd: false,
      searchComplete: false,
    });
    expect(first.nextCursor).toBeTypeOf("string");
    const last = await call(f, "knowledge.documents", {
      view: "search",
      query: "absent",
      cursor: first.nextCursor ?? "",
    });
    expect(last.coverage).toMatchObject({
      documentsVisited: 5,
      atEnd: true,
      searchComplete: false,
    });
    expect(last.nextCursor).toBeUndefined();
  });

  it("rechecks cancellation before reading the next selected search document", async () => {
    const firstSource = "First source has no literal match.";
    const secondSource = "Second source must not be read after cancellation.";
    const redact = vi.fn((value: unknown): unknown => value);
    const f = await podFixture(
      [
        { capsuleId: "cancel-a", text: firstSource },
        { capsuleId: "cancel-b", text: secondSource },
      ],
      { redactor: redact },
    );
    fixtures.push(f);
    const beforeEffect = vi
      .fn(() => false)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true);
    expect(
      await call(f, "knowledge.documents", { view: "search", query: "absent" }, { beforeEffect }),
    ).toMatchObject({ outcome: "failed", reason: "denied" });
    expect(redact.mock.calls.some(([value]) => value === firstSource)).toBe(true);
    expect(redact.mock.calls.some(([value]) => value === secondSource)).toBe(false);
  });

  it("lets other work run between the documents a search reads", async () => {
    const firstSource = "First source for the yield proof.";
    const secondSource = "Second source for the yield proof.";
    let otherWorkRan = false;
    let ranBeforeSecond: boolean | undefined;
    const redact = vi.fn((value: unknown): unknown => {
      if (value === firstSource && ranBeforeSecond === undefined) {
        setImmediate(() => {
          otherWorkRan = true;
        });
      }
      if (value === secondSource) ranBeforeSecond ??= otherWorkRan;
      return value;
    });
    const f = await podFixture(
      [
        { capsuleId: "yield-a", text: firstSource },
        { capsuleId: "yield-b", text: secondSource },
      ],
      { redactor: redact },
    );
    fixtures.push(f);
    expect(await call(f, "knowledge.documents", { view: "search", query: "absent" })).toMatchObject(
      { outcome: "succeeded" },
    );
    expect(ranBeforeSecond).toBe(true);
  });

  it("keeps escaped search snippets within bytes without skipping literal matches", async () => {
    const f = await fixture("Initial source.");
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ?")
        .run(store._internal.contentCipher.sealText("\u0001".repeat(8000)));
    });
    const starts: number[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await call(f, "knowledge.documents", {
        view: "search",
        query: "\u0001".repeat(200),
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.outcome).toBe("succeeded");
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
        KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX,
      );
      for (const item of items(page)) {
        if (typeof item.characterStart !== "number") throw new Error("Expected a match position.");
        starts.push(item.characterStart);
      }
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
      pages++;
    } while (cursor !== undefined && pages < 20);
    expect(cursor).toBeUndefined();
    expect(starts).toEqual(Array.from({ length: 40 }, (_, index) => index * 200));
  });

  it("keeps later documents reachable when redaction expands a real source beyond search coordinates", async () => {
    const source = "x".repeat(Math.floor(KNOWLEDGE_SEARCH_DOCUMENT_STRIDE / 4) + 1);
    const f = await podFixture(
      [
        { capsuleId: "projection-too-wide", text: "Initial source.", name: "Wide.md" },
        { capsuleId: "projection-later", text: "Later source needle.", name: "Later.md" },
      ],
      {
        redactor: (value) =>
          typeof value === "string" && value === source ? value.replaceAll("x", "safe") : value,
      },
    );
    fixtures.push(f);
    f.withStore((store) =>
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ? WHERE document_id = ?")
        .run(store._internal.contentCipher.sealText(source), "doc-projection-too-wide"),
    );
    const inventory = await call(f, "knowledge.documents", { view: "inventory" });
    const unavailableScope = items(inventory).find(
      (item) => item.documentName === "Wide.md",
    )?.documentScope;
    const result = await call(f, "knowledge.documents", { view: "search", query: "needle" });
    expect(result.outcome).toBe("succeeded");
    expect(items(result).map((item) => item.documentName)).toEqual(["Later.md"]);
    expect(result.coverage).toMatchObject({
      documentsVisited: 2,
      searchComplete: false,
      atEnd: true,
      documentReadable: false,
      unavailableDocumentScopes: [unavailableScope],
    });
    expect(result.nextCursor).toBeUndefined();
  });

  it("reports unreadable selected sources while scanning later documents", async () => {
    const f = await podFixture(
      [
        { capsuleId: "scan-readable", text: "Ordinary readable source." },
        { capsuleId: "scan-unavailable", text: "Initial source." },
      ],
      { redactor: (value) => value },
    );
    fixtures.push(f);
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ? WHERE document_id = ?")
        .run(
          store._internal.contentCipher.sealText("x".repeat(KNOWLEDGE_SEARCH_DOCUMENT_STRIDE)),
          "doc-scan-unavailable",
        );
    });
    const page = await call(f, "knowledge.documents", { view: "search", query: "absent" });
    expect(page).toMatchObject({
      outcome: "succeeded",
      items: [],
      totals: { documentsNotExtracted: 0 },
      coverage: {
        documentsVisited: 2,
        documentReadable: false,
        searchComplete: false,
        atEnd: true,
      },
    });
    const coverage = page.coverage;
    if (
      coverage === null ||
      typeof coverage !== "object" ||
      !("unavailableDocumentScopes" in coverage)
    )
      throw new Error("Expected search coverage.");
    expect(coverage.unavailableDocumentScopes).toHaveLength(1);
  });

  it("does not expose a credential cut across source-window boundaries", async () => {
    const secret = "Bearer sk-test-secret-value-should-never-leave";
    const source = `${"x".repeat(4994)} ${secret} end`;
    const f = await fixture(source);
    Object.assign(f.deps, {
      redactor: (value: unknown): unknown =>
        typeof value === "string" ? value.replaceAll(secret, "[REDACTED]") : value,
    });
    const page = await call(f, "knowledge.documents", { view: "read", ...(await documentArgs(f)) });
    expect(items(page)[0]).toMatchObject({ text: "", sourceUnavailable: true });
    expect(JSON.stringify(page)).not.toContain("Bearer");
  });

  it("shrinks escaped source windows to the actual serialized bound without losing text", async () => {
    const f = await fixture("Initial source.");
    const source = "\u0001".repeat(7000);
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ?")
        .run(store._internal.contentCipher.sealText(source));
    });
    const args = await documentArgs(f);
    const pieces: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await call(f, "knowledge.documents", {
        ...args,
        view: "read",
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.outcome).toBe("succeeded");
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
        KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX,
      );
      expect(page.contentTrust).toBe("untrusted-document-text");
      pieces.push(itemText(page));
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
    } while (cursor !== undefined && pieces.length < 10);
    expect(cursor).toBeUndefined();
    expect(pieces.join("")).toBe(source);
    expect(pieces.length).toBeGreaterThan(1);
  });

  it("keeps a document page current across an unrelated selected Pod revision change", async () => {
    const source = `${"a".repeat(5000)}The rest of the selected document.`;
    const f = await podFixture(
      [
        { capsuleId: "cap-active-read", text: source },
        { capsuleId: "cap-other-read", text: "Unrelated selected Pod." },
      ],
      { redactor: (value) => value },
    );
    fixtures.push(f);
    const args = await documentArgs(f);
    const beforeEffect = vi
      .fn(() => {
        f.withStore((store) =>
          store._internal.db
            .prepare("UPDATE documents SET content_hash = ? WHERE id = ?")
            .run("8".repeat(64), "doc-cap-other-read"),
        );
        return true;
      })
      .mockReturnValueOnce(true);
    const page = await call(f, "knowledge.documents", { ...args, view: "read" }, { beforeEffect });
    expect(page.outcome).toBe("succeeded");
    expect(itemText(page)).toBe(source.slice(0, 5000));
    expect(page.nextCursor).toBeTypeOf("string");
  });

  it.each(["revision", "text", "policy", "scope"] as const)(
    "withholds a prepared source window after its selected %s changes",
    async (change) => {
      const f = await fixture();
      const args = await documentArgs(f);
      const beforeEffect = vi
        .fn(() => {
          withdrawReadSource(f, change);
          return true;
        })
        .mockReturnValueOnce(true);
      const page = await call(
        f,
        "knowledge.documents",
        { ...args, view: "read" },
        { beforeEffect },
      );
      expect(page).toMatchObject({ outcome: "failed", reason: "source-changed" });
      expect(page).not.toHaveProperty("items");
      expect(page).not.toHaveProperty("nextCursor");
      const activity = sink.events
        .filter(({ op }) => op === "knowledge.documents.operation")
        .at(-1);
      expectActivityLogProof(
        "knowledge.documents.operation.line",
        formatActivityLogProofLine(activity ?? {}),
      );
      expect(activity?.extra).toMatchObject({
        operation: "read",
        disposition: "refused",
        sourceRefusal: "source-changed",
        returnedCount: 0,
      });
    },
  );

  it("keeps Unicode source characters intact across read windows", async () => {
    const source = `${"x".repeat(4999)}😀tail`;
    const f = await fixture(source);
    const args = await documentArgs(f);
    const first = await call(f, "knowledge.documents", { ...args, view: "read" });
    const last = await call(f, "knowledge.documents", {
      ...args,
      view: "read",
      cursor: first.nextCursor ?? "",
    });
    expect(items(first)[0]).toMatchObject({ characterEnd: 4999 });
    expect(items(last)[0]).toMatchObject({ characterStart: 4999, text: "😀tail" });
    expect(itemText(first) + itemText(last)).toBe(source);
  });

  it("refuses real references from a Pod selected only by another Chat", async () => {
    const f = await podFixture(
      [
        { capsuleId: "cap-a", text: specification(1, { prefix: "AA" }).text, name: "selected.md" },
        { capsuleId: "cap-b", text: specification(1, { prefix: "BB" }).text, name: "foreign.md" },
      ],
      { redactor: (value) => value },
    );
    fixtures.push(f);
    const [podA, podB] = f.capsuleIds;
    if (podA === undefined || podB === undefined) throw new Error("Expected both Pods.");
    const other = f.deps.store.createChat(f.runtimeDir, "Other selection", "chat-model");
    f.deps.store.updateChat(f.chatId, {
      localKnowledgeScopes: [{ kind: "capsule", capsuleId: podA, connectedAtMs: 1 }],
    });
    f.deps.store.updateChat(other.id, {
      localKnowledgeScopes: [{ kind: "capsule", capsuleId: podB, connectedAtMs: 1 }],
    });
    const foreignInventory = await call(
      f,
      "knowledge.documents",
      { view: "inventory" },
      { chatId: other.id },
    );
    const foreign = items(foreignInventory)[0];
    if (foreign === undefined) throw new Error("Expected the other Chat's real document.");
    const foreignScope = foreign.documentScope;
    const foreignRevision = foreign.revisionDigest;
    if (typeof foreignScope !== "string" || typeof foreignRevision !== "string")
      throw new Error("Expected the foreign document reference.");
    const foreignArgs = { documentScope: foreignScope, revisionDigest: foreignRevision };
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    expect((await call(f, "knowledge.review", foreignArgs, { chatId: other.id })).outcome).toBe(
      "succeeded",
    );
    expect(generated).toHaveBeenCalledOnce();
    expect(await call(f, "knowledge.documents", { ...foreignArgs, view: "read" })).toMatchObject({
      outcome: "failed",
    });
    expect(await call(f, "knowledge.review", foreignArgs)).toMatchObject({ outcome: "failed" });
    expect(generated).toHaveBeenCalledOnce();
    const inventory = await call(f, "knowledge.documents", { view: "inventory" });
    expect(items(inventory)).toHaveLength(1);
    expect(JSON.stringify(inventory)).not.toContain(foreignScope);
    expect(JSON.stringify(inventory)).not.toContain("foreign.md");
    const search = await call(f, "knowledge.documents", {
      ...foreignArgs,
      view: "search",
      query: "BB-001",
    });
    expect(items(search)).toEqual([]);
    const units = await call(f, "knowledge.requirements", { documents: [foreignScope] });
    expect(items(units)).toEqual([]);
    expect(JSON.stringify([search, units])).not.toContain("BB-001");
  });

  it("applies the production credential floor to names, search, anchors, proposals and logs", async () => {
    const secret = "configured-floor-private-credential";
    const f = await podFixture(
      [
        {
          capsuleId: "floor-pod",
          text: `A visible obligation contains ${secret}.`,
          name: `${secret}.md`,
        },
      ],
      { redactor: buildRedactor({ FIGMA_ACCESS_TOKEN: secret }) },
    );
    fixtures.push(f);
    const requests: GatewayCallRequest[] = [];
    Object.assign(f.deps, {
      modelPortFactory: () => ({
        call: (request: GatewayCallRequest): Promise<NormalizedResponse> => {
          requests.push(request);
          return Promise.resolve(
            response({
              complete: true,
              findings: [
                {
                  kind: "clarification",
                  anchors: [0],
                  proposal: `Verify ${secret}.`,
                  question: `Is ${secret} available?`,
                },
              ],
            }),
          );
        },
      }),
    });
    const inventory = await call(f, "knowledge.documents", { view: "inventory" });
    const args = await documentArgs(f);
    const read = await call(f, "knowledge.documents", { ...args, view: "read" });
    const search = await call(f, "knowledge.documents", { view: "search", query: "visible" });
    const review = await call(f, "knowledge.review", args);
    expect(items(search)).toHaveLength(1);
    expect(items(review)).toHaveLength(1);
    expect(requests).toHaveLength(1);
    const request = requests[0];
    if (request === undefined) throw new Error("Expected the model request.");
    expect(reviewAnchorTexts(request).join("")).toContain("visible");
    const events = sink.events.filter((event) => event.op === "knowledge.documents.operation");
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify([inventory, read, search, review, requests, events])).not.toContain(
      secret,
    );
  });

  it("explains stale-cursor recovery without continuing a refused cursor", async () => {
    const f = await fixture("Read this immutable text. ".repeat(300));
    const args = await documentArgs(f);
    const first = await call(f, "knowledge.documents", { ...args, view: "read" });
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ?")
        .run(store._internal.contentCipher.sealText("The source has changed."));
    });
    const stale = await call(f, "knowledge.documents", {
      ...args,
      view: "read",
      cursor: first.nextCursor ?? "",
    });
    expect(stale).toMatchObject({ outcome: "failed", reason: "cursor-stale" });
    expect(stale.nextStep).toContain("inventory");
    expect(stale.nextCursor).toBeUndefined();
    const refused = sink.events
      .filter((event) => event.op === "knowledge.documents.operation")
      .at(-1);
    if (refused === undefined) throw new TypeError("Expected the refused read's activity.");
    const line = formatActivityLogProofLine(refused);
    expect(expectActivityLogProof("knowledge.documents.operation.line", line)).toMatchObject({
      operation: "read",
      disposition: "refused",
      sourceRefusal: "cursor-stale",
    });
    if (typeof first.nextCursor !== "string") throw new TypeError("Expected a continuation.");
    expect(line).not.toContain(first.nextCursor);
    const denied = await call(f, "knowledge.review", args, { beforeEffect: () => false });
    expect(denied).toMatchObject({ outcome: "failed", reason: "denied" });
    expect(denied.nextCursor).toBeUndefined();
    const otherEvents = sink.events.filter(
      (event) => event.op === "knowledge.documents.operation" && event !== refused,
    );
    expect(otherEvents.every((event) => event.extra?.sourceRefusal === undefined)).toBe(true);
    expect(analyzeLogText(line).timelines).toHaveLength(1);
  });

  it("records a real registered body-free read, refusal and analyzer timeline", async () => {
    const registration = activityLogOperationSchema("knowledge.documents.operation");
    expect(registration?.fields.reviewFailureStage?.values).toEqual(
      KNOWLEDGE_REVIEW_FAILURE_STAGES,
    );
    expect(registration?.fields.reviewValidationReason?.values).toEqual(
      KNOWLEDGE_REVIEW_VALIDATION_REASONS,
    );
    expect(registration?.fields.sourceRefusal?.values).toEqual(KNOWLEDGE_STALE_SOURCE_REASONS);
    const f = await fixture("Private source wording.");
    await call(f, "knowledge.documents", { view: "inventory" });
    await call(f, "knowledge.documents", {
      view: "read",
      documentScope: "00000000",
      revisionDigest: "0".repeat(64),
    });
    const lines = sink.events
      .filter((event) => event.op === "knowledge.documents.operation")
      .map(formatActivityLogProofLine);
    expect(
      lines.map((line) => expectActivityLogProof("knowledge.documents.operation.line", line)),
    ).toMatchObject([
      { operation: "inventory", disposition: "served", documentCount: 1, returnedCount: 1 },
      { operation: "read", disposition: "refused" },
    ]);
    expect(analyzeLogText(lines.join("\n")).timelines).toHaveLength(1);
    expect(lines.join()).not.toContain("Private source wording");
  });
});

describe("bounded semantic review through the model gateway port", () => {
  it("coalesces simultaneous review windows and keeps joining cancellation local", async () => {
    const f = await fixture();
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const generated = vi.fn(async () => {
      await held;
      return response({ complete: true, findings: [] });
    });
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    const producer = call(f, "knowledge.review", args);
    await vi.waitFor(() => {
      expect(generated).toHaveBeenCalledTimes(1);
    });
    const waiterAbort = new AbortController();
    const cancelledWaiter = call(f, "knowledge.review", args, {
      signal: waiterAbort.signal,
      invocationId: "cancelled-joiner",
    });
    const joiningWaiter = call(f, "knowledge.review", args, { invocationId: "retained-joiner" });
    waiterAbort.abort();
    expect(await cancelledWaiter).toMatchObject({ outcome: "failed" });
    release?.();
    expect(await producer).toMatchObject({ outcome: "succeeded", coverage: { cached: false } });
    expect(await joiningWaiter).toMatchObject({ outcome: "succeeded", coverage: { cached: true } });
    expect(generated).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deriveRequirementInventory)).toHaveBeenCalledTimes(1);
  });

  it("reuses the source baseline across windows and invalidates it on text revision", async () => {
    const original = specification(80).text;
    const f = await fixture(original);
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    const first = await call(f, "knowledge.review", args);
    expect(typeof first.nextCursor).toBe("string");
    expect(
      (await call(f, "knowledge.review", { ...args, cursor: first.nextCursor ?? "" })).outcome,
    ).toBe("succeeded");
    expect(generated).toHaveBeenCalledTimes(2);
    expect(vi.mocked(deriveRequirementInventory)).toHaveBeenCalledTimes(1);
    f.withStore((store) =>
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ?")
        .run(
          store._internal.contentCipher.sealText(
            original + "\nDas System muss eine weitere Anforderung erfüllen.",
          ),
        ),
    );
    expect((await call(f, "knowledge.review", args)).outcome).toBe("succeeded");
    expect(generated).toHaveBeenCalledTimes(3);
    expect(vi.mocked(deriveRequirementInventory)).toHaveBeenCalledTimes(2);
  });

  it("removes failed in-flight reviews so a later admitted attempt can recover", async () => {
    const f = await fixture();
    const generated = vi
      .fn()
      .mockRejectedValueOnce(new Error("fixture provider failure"))
      .mockResolvedValue(response({ complete: true, findings: [] }));
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    expect(await call(f, "knowledge.review", args)).toMatchObject({ outcome: "failed" });
    expect(await call(f, "knowledge.review", args)).toMatchObject({
      outcome: "succeeded",
      coverage: { cached: false },
    });
    expect(generated).toHaveBeenCalledTimes(2);
  });

  it("keeps model-proposed criteria separate from original source and caches each document revision", async () => {
    const f = await fixture();
    const generated = vi.fn(() =>
      Promise.resolve(
        response({
          complete: true,
          findings: [
            {
              kind: "acceptance-criterion",
              anchors: [0],
              proposal: "Verify the stated condition with an observed result.",
              question: "",
            },
          ],
        }),
      ),
    );
    const meter = vi.fn((model: ReturnType<PodFixture["deps"]["modelPortFactory"]>) => model);
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    const first = await call(f, "knowledge.review", args, {
      meterModel: (model) => {
        meter(model);
        return model;
      },
    });
    const second = await call(f, "knowledge.review", args);
    expect(first.outcome).toBe("succeeded");
    expect(items(first)[0]).toMatchObject({
      origin: "model-proposal",
      status: "proposed",
      kind: "acceptance-criterion",
      sources: [{ characterStart: 0 }],
    });
    expect(first.coverage).toMatchObject({
      documentReviewComplete: true,
      originalModified: false,
      semanticExhaustivenessProven: false,
      cached: false,
    });
    expect(second.coverage).toMatchObject({ cached: true });
    expect(generated).toHaveBeenCalledOnce();
    expect(meter).toHaveBeenCalledOnce();
    expect(JSON.stringify(first)).not.toContain("deterministicBaseline");
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ?")
        .run(store._internal.contentCipher.sealText("The source revision requires an audit."));
    });
    expect((await call(f, "knowledge.review", args)).outcome).toBe("succeeded");
    expect(generated).toHaveBeenCalledTimes(2);
  });

  it("pages review windows without importing completion from the shared finding cache", async () => {
    const f = await fixture("Initial source.");
    const source = "Ordinary source text. "
      .repeat(Math.ceil((129 * REVIEW_WINDOW_CHARS) / 22))
      .slice(0, 129 * REVIEW_WINDOW_CHARS);
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ?")
        .run(store._internal.contentCipher.sealText(source));
    });
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    let cursor: string | undefined;
    let page: CatalogJsonObject;
    let pages = 0;
    do {
      page = await call(f, "knowledge.review", {
        ...args,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.outcome).toBe("succeeded");
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
      pages++;
      if (pages === 128) await call(f, "knowledge.review", args);
    } while (cursor !== undefined && pages < 140);
    expect(pages).toBe(129);
    expect(page.coverage).toMatchObject({
      reviewedWindows: 1,
      totalWindows: 129,
      documentReviewComplete: false,
    });
    expect((await call(f, "knowledge.review", args)).coverage).toMatchObject({ cached: true });
    expect(generated).toHaveBeenCalledTimes(129);
  }, 30_000);

  it("fits valid escaped review findings by shortening quotes and preserves all proposals", async () => {
    const source = `${"\u0001".repeat(100)}${"a".repeat(650)}${"\u0001".repeat(100)}${"b".repeat(650)}`;
    const f = await fixture(source);
    const proposal = `p${"\u0001".repeat(299)}`;
    const question = `q${"\u0001".repeat(159)}`;
    const payload = {
      complete: true,
      findings: Array.from({ length: 8 }, () => ({
        kind: "obligation",
        anchors: [0, 1],
        proposal,
        question,
      })),
    };
    const requests: GatewayCallRequest[] = [];
    const generated = vi.fn((request: GatewayCallRequest): Promise<NormalizedResponse> => {
      requests.push(request);
      return Promise.resolve({ ...response(null), content: "", structuredOutput: payload });
    });
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    const page = await call(f, "knowledge.review", args);
    expect(page.outcome).toBe("succeeded");
    expect(items(page)).toHaveLength(8);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      KNOWLEDGE_TOOL_PAYLOAD_BYTES_MAX,
    );
    expect(items(page)[0]).toMatchObject({ proposal, question });
    const sources = items(page)[0]?.sources;
    if (!Array.isArray(sources)) throw new Error("Expected source references.");
    const first: unknown = sources[0];
    if (
      first === null ||
      typeof first !== "object" ||
      !("quote" in first) ||
      typeof first.quote !== "string"
    )
      throw new Error("Expected a source quote.");
    expect(first.quote.length).toBeLessThan(100);
    expect(first).toMatchObject({ quoteTruncated: true });
    const request = requests[0];
    if (request === undefined) throw new Error("Expected the complete source request.");
    expect(reviewAnchorTexts(request).join("")).toBe(source);
    expect((await call(f, "knowledge.review", args)).coverage).toMatchObject({ cached: true });
    expect(generated).toHaveBeenCalledOnce();
  });

  it("does not import another turn's review windows when returning a cached last window", async () => {
    const f = await fixture("A source window. ".repeat(500));
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    const first = await call(f, "knowledge.review", args, { userMessageId: "older-turn" });
    const lastArgs = { ...args, cursor: first.nextCursor ?? "" };
    const olderLast = await call(f, "knowledge.review", lastArgs, {
      userMessageId: "older-turn",
    });
    expect(olderLast.outcome).toBe("succeeded");
    const currentLast = await call(f, "knowledge.review", lastArgs, {
      userMessageId: "current-turn",
    });
    expect(currentLast.coverage).toMatchObject({
      cached: true,
      reviewedWindows: 1,
      totalWindows: 2,
      windowReviewComplete: true,
      documentReviewComplete: false,
    });
    expect(generated).toHaveBeenCalledTimes(2);
  });

  it("keeps Unicode review anchors and returned cursors on character boundaries", async () => {
    const source = `${"x".repeat(5999)}😀${"y".repeat(5999)}`;
    const f = await fixture(source);
    const requests: GatewayCallRequest[] = [];
    const generated = vi.fn((request: GatewayCallRequest) => {
      requests.push(request);
      return Promise.resolve(response({ complete: true, findings: [] }));
    });
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await call(f, "knowledge.review", {
        ...args,
        ...(cursor === undefined ? {} : { cursor }),
      });
      expect(page.outcome).toBe("succeeded");
      expect(page.coverage).toMatchObject({ totalWindows: 3 });
      cursor = typeof page.nextCursor === "string" ? page.nextCursor : undefined;
      pages++;
    } while (cursor !== undefined && pages < 5);
    expect(pages).toBe(3);
    const anchors = requests.flatMap(reviewAnchorTexts);
    expect(anchors.join("")).toBe(source);
    expect(anchors.some((anchor) => /[\ud800-\udbff]$/u.test(anchor))).toBe(false);
    expect(anchors.some((anchor) => /^[\udc00-\udfff]/u.test(anchor))).toBe(false);
  });

  it("rechecks the current authority before spending a model call", async () => {
    const f = await fixture();
    const args = await documentArgs(f);
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    const factory = vi.fn(() => ({ call: generated }));
    Object.assign(f.deps, { modelPortFactory: factory });
    const beforeEffect = vi.fn(() => false).mockReturnValueOnce(true);
    const page = await call(f, "knowledge.review", args, { beforeEffect });
    expect(page).toMatchObject({ outcome: "failed", reason: "denied" });
    expect(factory).not.toHaveBeenCalled();
    expect(generated).not.toHaveBeenCalled();
  });

  it("continues after an invalid middle window without certifying it as reviewed", async () => {
    const f = await fixture("Initial source.");
    f.withStore((store) => {
      store._internal.db
        .prepare("UPDATE document_texts SET normalized_text = ?")
        .run(store._internal.contentCipher.sealText("x".repeat(3 * REVIEW_WINDOW_CHARS)));
    });
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    generated.mockResolvedValueOnce(response({ complete: true, findings: [] }));
    generated.mockResolvedValueOnce(
      response({
        complete: true,
        findings: [
          { kind: "obligation", anchors: [999], proposal: "Invalid source.", question: "" },
        ],
      }),
    );
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    const first = await call(f, "knowledge.review", args);
    const middle = await call(f, "knowledge.review", { ...args, cursor: first.nextCursor ?? "" });
    expect(middle).toMatchObject({
      outcome: "failed",
      reason: "model-output-invalid",
      coverage: {
        windowSkipped: true,
        failedWindows: 1,
        windowReviewComplete: false,
        documentReviewComplete: false,
      },
    });
    expect(middle.nextCursor).toBeTypeOf("string");
    const last = await call(f, "knowledge.review", { ...args, cursor: middle.nextCursor ?? "" });
    expect(last).toMatchObject({
      outcome: "succeeded",
      coverage: { characterStart: 2 * REVIEW_WINDOW_CHARS, documentReviewComplete: false },
    });
    expect(last.nextCursor).toBeUndefined();
    expect(generated).toHaveBeenCalledTimes(3);
  });

  it.each(["model-port-unavailable", "budget-port-unavailable"] as const)(
    "distinguishes %s from invalid model output while retaining an available source",
    async (stage) => {
      const f = await fixture();
      const args = await documentArgs(f);
      const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
      Object.assign(f.deps, {
        modelPortFactory: () =>
          stage === "model-port-unavailable" ? undefined : { call: generated },
      });
      const reviewContext = { ...context(f) };
      if (stage === "budget-port-unavailable") delete reviewContext.meterModel;
      const tool = createKnowledgeRequirementsProvider(f.deps)
        .tools()
        .find((candidate) => candidate.name === "knowledge.review");
      if (tool === undefined) throw new TypeError("Missing synthetic review tool");
      const result = (await tool.execute(args, reviewContext)).data;
      expect(result).toMatchObject({
        outcome: "failed",
        reason: stage,
        failureStage: stage,
        sourceAvailable: true,
      });
      expect(result).not.toHaveProperty("validationReason");
      expect(result).not.toHaveProperty("items");
      expect(generated).not.toHaveBeenCalled();
      const event = sink.events.find(
        (event) =>
          event.op === "knowledge.documents.operation" && event.extra?.reviewFailureStage === stage,
      );
      expect(event?.extra).toMatchObject({
        operation: "review",
        disposition: "refused",
        returnedCount: 0,
        cached: false,
      });
      expect(event?.extra?.reviewFinishReason).toBeUndefined();
      expect(Number(event?.extra?.sourceChars)).toBeGreaterThan(0);
      expectActivityLogProof(
        "knowledge.documents.operation.line",
        formatActivityLogProofLine(event ?? {}),
      );
    },
  );

  it("rejects invented anchors, unavailable budget ports and cancelled calls without caching them", async () => {
    const f = await fixture();
    const generated = vi.fn(() =>
      Promise.resolve(
        response({
          complete: true,
          findings: [{ kind: "obligation", anchors: [999], proposal: "Invented", question: "" }],
        }),
      ),
    );
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const args = await documentArgs(f);
    expect(await call(f, "knowledge.review", args)).toMatchObject({
      outcome: "failed",
      reason: "model-output-invalid",
      failureStage: "model-output-invalid",
      validationReason: "anchor-range",
      sourceAvailable: true,
    });
    expect(await call(f, "knowledge.review", args)).toMatchObject({ outcome: "failed" });
    expect(generated).toHaveBeenCalledTimes(2);
    const refused = sink.events.filter(
      (event) =>
        event.op === "knowledge.documents.operation" &&
        event.extra?.reviewValidationReason === "anchor-range",
    );
    expect(refused).toHaveLength(2);
    expect(refused[0]?.extra).toMatchObject({
      operation: "review",
      disposition: "refused",
      returnedCount: 0,
      cached: false,
      reviewFailureStage: "model-output-invalid",
      reviewFinishReason: "stop",
      reviewFindingCount: 1,
      reviewFindingIndex: 0,
      reviewAnchorIndex: 0,
    });
    expectActivityLogProof(
      "knowledge.documents.operation.line",
      formatActivityLogProofLine(refused[0] ?? {}),
    );
    expect(JSON.stringify(refused)).not.toMatch(/Invented|doc-cap-documents/);
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await call(f, "knowledge.review", args, { signal: cancelled.signal })).toMatchObject({
      outcome: "failed",
      reason: "denied",
    });
    expect(generated).toHaveBeenCalledTimes(2);
    expect(
      decodeKnowledgeCursor(`99999999999999999999.${knowledgeDigest("source")}`),
    ).toBeUndefined();
  });
});

it.each(["complete", "partial", "invalid", "stale", "invalid-stale", "cancelled"])(
  "confirms only a parsed semantic result admitted against the final scope (%s)",
  async (kind) => {
    const f = await fixture();
    const args = await documentArgs(f);
    const controller = new AbortController();
    const confirm = vi.fn();
    const value = response({ complete: kind !== "partial", findings: [] });
    const generated = vi.fn(() => {
      if (kind === "stale" || kind === "invalid-stale")
        f.withStore((store) =>
          store._internal.db
            .prepare("UPDATE document_texts SET normalized_text = ?")
            .run(store._internal.contentCipher.sealText("A changed current source.")),
        );
      if (kind === "cancelled") controller.abort();
      return Promise.resolve(
        kind === "invalid" || kind === "invalid-stale"
          ? { ...value, finishReason: "length" as const }
          : value,
      );
    });
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const result = await call(f, "knowledge.review", args, {
      signal: controller.signal,
      confirmModelOperation: confirm,
    });
    if (kind === "complete" || kind === "partial") {
      expect(result.outcome).toBe("succeeded");
      expect(confirm).toHaveBeenCalledExactlyOnceWith(value);
      if (kind === "partial") {
        expect(items(result)).toHaveLength(0);
        expect(result.nextStep).toBe(
          "This window review is incomplete. Read its source and resolve the remaining questions.",
        );
        const partial = {
          windowReviewComplete: false,
          documentReviewComplete: false,
          cached: false,
        };
        expect(result.coverage).toMatchObject({ ...partial, originalModified: false });
        const repeated = await call(f, "knowledge.review", args);
        expect(repeated.coverage).toMatchObject(partial);
        expect(generated).toHaveBeenCalledTimes(2);
      }
    } else {
      expect(result.outcome).toBe("failed");
      expect(confirm).not.toHaveBeenCalled();
      if (kind === "invalid-stale") {
        expect(result.reason).toBe("source-changed");
        expect(result).not.toHaveProperty("sourceAvailable");
        expect(result).not.toHaveProperty("failureStage");
      }
    }
  },
);

it("records an unexpected Knowledge read failure without retaining its body", async () => {
  const f = await fixture();
  const diagnostic = vi.fn();
  const read = vi.fn(() => {
    throw new TypeError("Private Knowledge read canary");
  });
  const result = await executeKnowledgeTool(
    { ...f.deps, diagnostics: { record: diagnostic } },
    context(f),
    "inventory",
    read,
  );
  expect(result).toEqual({
    data: { outcome: "failed", reason: "unavailable" },
    isError: true,
  });
  expect(read).toHaveBeenCalledOnce();
  expect(diagnostic).toHaveBeenCalledOnce();
  expect(diagnostic).toHaveBeenCalledWith(
    expect.objectContaining({
      correlationId: "documents-correlation",
      operation: "knowledge.documents",
      source: "knowledge-tool-execution",
      errorClass: "TypeError",
      message: "server-operation-failed",
    }),
  );
  expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Private");
});

it("propagates malformed semantic JSON to the existing managed-tool diagnostic boundary", async () => {
  const f = await fixture();
  const args = await documentArgs(f);
  const record = vi.fn();
  const confirm = vi.fn();
  const malformed = { ...response(null), content: "PRIVATE_TEST_BODY_not_json" };
  const generated = vi.fn(() => Promise.resolve(malformed));
  Object.assign(f.deps, { diagnostics: { record }, modelPortFactory: () => ({ call: generated }) });
  const result = await call(f, "knowledge.review", args, { confirmModelOperation: confirm });
  expect(result).toMatchObject({
    outcome: "failed",
    reason: "model-output-invalid",
    failureStage: "model-output-invalid",
    validationReason: "json-syntax",
    sourceAvailable: true,
  });
  const refusal = sink.events.find(
    (event) =>
      event.op === "knowledge.documents.operation" &&
      event.extra?.reviewValidationReason === "json-syntax",
  );
  expect(refusal?.extra).toMatchObject({
    returnedCount: 0,
    reviewFinishReason: "stop",
    reviewOutputChars: malformed.content.length,
  });
  expectActivityLogProof(
    "knowledge.documents.operation.line",
    formatActivityLogProofLine(refusal ?? {}),
  );
  expect(JSON.stringify(sink.events)).not.toContain(malformed.content);
  expect(record).toHaveBeenCalledOnce();
  expect(JSON.stringify(record.mock.calls)).not.toContain(malformed.content);
  expect(confirm).not.toHaveBeenCalled();
  expect(generated).toHaveBeenCalledOnce();
});

it("keeps malformed review syntax observable while rejecting truncated or unsupported review shapes", () => {
  expect(() => parseSemanticReview({ ...response(null), content: "not-json" }, 1)).toThrow(
    SyntaxError,
  );
  expect(
    parseSemanticReview({ ...response(null), content: "not-json", finishReason: "length" }, 1),
  ).toBeUndefined();
  expect(
    parseSemanticReview(response({ complete: true, findings: [], extra: true }), 1),
  ).toBeUndefined();
});

it.each(["json", "JSON", ""])(
  "accepts one complete %s JSON fence without changing the reviewed schema",
  (tag) => {
    const value = {
      complete: true,
      findings: [
        {
          kind: "obligation",
          anchors: [0],
          proposal: "Verify this source obligation.",
          question: "",
        },
      ],
    };
    const answer = {
      ...response(null),
      content: ` \n\`\`\`${tag}\n${JSON.stringify(value)}\n\`\`\` \n`,
    };
    expect(parseSemanticReview(answer, 1)).toEqual(value);
  },
);

it.each([
  'An explanation before the result.\n```json\n{"complete":true,"findings":[]}\n```',
  '```json\n{"complete":true,"findings":[]}\n```\nAn explanation after the result.',
  '```json\n{"complete":true,"findings":[]}\n```\n```json\n{"complete":true,"findings":[]}\n```',
])(
  "refuses prose or multiple JSON blocks instead of selecting a convenient fragment (%s)",
  (content) => {
    expect(() => parseSemanticReview({ ...response(null), content }, 1)).toThrow(SyntaxError);
  },
);

it("keeps the observed truncated JSON-fence response unavailable", () => {
  expect(
    parseSemanticReview({ ...response(null), content: "```json\n", finishReason: "length" }, 1),
  ).toBeUndefined();
});

it("uses the gateway's normal tool bound and permits an admitted model call beyond the old inner deadline", async () => {
  const f = await fixture();
  const args = await documentArgs(f);
  const tool = createKnowledgeRequirementsProvider(f.deps)
    .tools()
    .find((candidate) => candidate.name === "knowledge.review");
  expect(tool?.descriptor.bounds.maxDurationMs).toBe(GATEWAY_BUFFERED_BUDGET_FLOOR_MS);
  vi.useFakeTimers();
  try {
    const generated = vi.fn(
      () =>
        new Promise<NormalizedResponse>((resolve) => {
          setTimeout(() => {
            resolve(response({ complete: true, findings: [] }));
          }, GATEWAY_BUFFERED_BUDGET_FLOOR_MS + 1);
        }),
    );
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    const work = call(f, "knowledge.review", args);
    await vi.advanceTimersByTimeAsync(GATEWAY_BUFFERED_BUDGET_FLOOR_MS + 1);
    expect(await work).toMatchObject({ outcome: "succeeded" });
    expect(generated).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("retains an earlier caller cancellation while the review model has not settled", async () => {
  const f = await fixture();
  const args = await documentArgs(f);
  const controller = new AbortController();
  const confirm = vi.fn();
  let resolveModel: (value: NormalizedResponse) => void = () => undefined;
  const pending = new Promise<NormalizedResponse>((resolve) => {
    resolveModel = resolve;
  });
  const generated = vi.fn(() => pending);
  Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
  const work = call(f, "knowledge.review", args, {
    signal: controller.signal,
    confirmModelOperation: confirm,
  });
  await vi.waitFor(() => {
    expect(generated).toHaveBeenCalledOnce();
  });
  controller.abort();
  expect(await work).toMatchObject({ outcome: "failed" });
  expect(confirm).not.toHaveBeenCalled();
  resolveModel(response({ complete: true, findings: [] }));
});

describe("actual semantic review request source-bound schema", () => {
  it.each([true, false])(
    "binds the actual one-anchor instruction and optional wire format (%s)",
    async (supportsResponseFormat) => {
      const f = await fixture("A short original source window with exactly one anchor.");
      const modelId = f.deps.store.findChatById(f.chatId)?.selectedModel;
      if (modelId === undefined) throw new TypeError("Missing review model fixture");
      const requests: GatewayCallRequest[] = [];
      Object.assign(f.deps, {
        config: parseGatewayConfig({
          providers: [
            {
              modelId,
              baseUrl: "https://semantic-schema.example.invalid/v1",
              apiKey: "synthetic-schema-key",
            },
          ],
          capabilities: [
            {
              ...createDefaultChatCapability(modelId),
              supportsResponseFormat,
              maxOutputTokens: 4096,
              contextWindow: 32768,
            },
          ],
        }),
        modelPortFactory: () => ({
          call: (request: GatewayCallRequest): Promise<NormalizedResponse> => {
            requests.push(request);
            return Promise.resolve(response({ complete: true, findings: [] }));
          },
        }),
      });
      const args = await documentArgs(f);
      expect(await call(f, "knowledge.review", args)).toMatchObject({ outcome: "succeeded" });
      expect(requests).toHaveLength(1);
      const request = requests[0];
      if (request === undefined) throw new TypeError("Review request was not captured");
      const system = request.messages[0]?.content;
      if (typeof system !== "string") throw new TypeError("Missing review instruction");
      const schemaStart = system.indexOf(
        "Return only JSON matching this schema, in the source's language: ",
      );
      const schemaEnd = system.indexOf(" Set complete false", schemaStart);
      const prefix = "Return only JSON matching this schema, in the source's language: ";
      expect(schemaStart).toBeGreaterThanOrEqual(0);
      expect(schemaEnd).toBeGreaterThan(schemaStart);
      const schema = JSON.parse(
        system.slice(schemaStart + prefix.length, schemaEnd),
      ) as CatalogJsonObject;
      if (supportsResponseFormat)
        expect(request.responseFormat).toMatchObject({ type: "json_schema", schema });
      else expect(request.responseFormat).toBeUndefined();
      const compiled = compileExternalCatalogSchema(schema);
      const finding = {
        kind: "obligation",
        anchors: [0],
        proposal: "A source-grounded proposal.",
        question: "",
      };
      expect(
        describeCatalogSchemaMismatch(compiled, { complete: true, findings: [finding] }),
      ).toBeUndefined();
      // Both shapes were accepted by the former static outbound schema and rejected by the parser.
      expect(
        describeCatalogSchemaMismatch(compiled, {
          complete: true,
          findings: [{ ...finding, kind: "conflict" }],
        }),
      ).toBeDefined();
      expect(
        describeCatalogSchemaMismatch(compiled, {
          complete: true,
          findings: [{ ...finding, anchors: [1] }],
        }),
      ).toBeDefined();
    },
  );
});

describe("in-turn follow-up search over the attached Pods (#4799)", () => {
  function retrieve(
    f: PodFixture,
    query: string,
    turn: KnowledgeRetrievalTurn,
  ): Promise<CatalogJsonObject> {
    return call(
      f,
      "knowledge.documents",
      { view: "retrieve", query },
      {
        knowledgeRetrievalTurn: turn,
      },
    );
  }

  it("lets one turn search again with its own wording and marks what it has already seen", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn();

    const first = await retrieve(f, "Schadenmeldungen telefonisch erfasst", turn);
    const second = await retrieve(f, "Bearbeitung innerhalb von Minuten abgeschlossen", turn);

    expect(first).toMatchObject({ outcome: "succeeded", view: "retrieve", evidence: "found" });
    expect(items(first).length).toBeGreaterThan(0);
    expect(items(first).every((item) => item.isNew === true)).toBe(true);
    expect(first.newPassageCount).toBe(items(first).length);
    expect(items(first)[0]?.passageId).toMatch(/^p[0-9a-f]{8}$/u);
    expect(typeof items(first)[0]?.documentScope).toBe("string");
    expect(second).toMatchObject({ outcome: "succeeded", evidence: "found" });
    expect(second.remainingSearches).toBe(KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - 2);
    const lines = sink.events
      .filter((event) => event.op === "knowledge.documents.operation")
      .map(formatActivityLogProofLine);
    expect(
      lines.map((line) => expectActivityLogProof("knowledge.documents.operation.line", line)),
    ).toMatchObject([
      { operation: "retrieve", disposition: "served", newPassageCount: items(first).length },
      { operation: "retrieve", disposition: "served" },
    ]);
    expect(lines.join()).not.toContain("Schadenmeldungen");
  });

  it("records the count of passages actually shortened in the registered result line", async () => {
    const ending = "Freigabecode folgt…";
    const docs = [
      {
        capsuleId: "cap-shortened",
        text: `Betriebsanweisung. ${"Freigabecode wird notiert. ".repeat(60)}`,
        maxChunkTokens: 512,
      },
      { capsuleId: "cap-ellipsis", text: `Betriebsanweisung. ${ending}`, maxChunkTokens: 512 },
    ];
    const f = await podFixture(docs, { redactor: (value) => value });
    fixtures.push(f);
    const turn = createKnowledgeRetrievalTurn();
    turn.modelWindowTokens = 1_200;
    const found = await retrieve(f, "Freigabecode Betriebsanweisung", turn);
    expect(items(found)).toHaveLength(2);
    expect(
      describeCatalogSchemaMismatch(compileExternalCatalogSchema(KNOWLEDGE_RESULT_SCHEMA), found),
    ).toBeUndefined();
    expect(items(found).filter((item) => item.shortened === true)).toHaveLength(1);
    const naturallyPunctuated = items(found).find(
      (item) => typeof item.text === "string" && item.text.includes(ending),
    );
    expect(naturallyPunctuated).toBeDefined();
    expect(naturallyPunctuated?.shortened).toBeUndefined();
    const event = sink.events.find((line) => line.op === "knowledge.documents.operation");
    const record = expectActivityLogProof(
      "knowledge.documents.operation.line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(record).toMatchObject({
      correlationId: "documents-correlation",
      operation: "retrieve",
      returnedCount: 2,
      shortenedPassageCount: 1,
    });
  });

  it("names the revision a following read needs beside each passage's document", async () => {
    const f = await fixture();
    const found = await retrieve(
      f,
      "Schadenmeldungen telefonisch erfasst",
      createKnowledgeRetrievalTurn(),
    );
    const passage = items(found)[0];

    expect(typeof passage?.revisionDigest).toBe("string");
    expect(found.nextStep).toMatch(/documentScope and revisionDigest/u);
    const read = await call(f, "knowledge.documents", {
      view: "read",
      documentScope: passage?.documentScope ?? null,
      revisionDigest: passage?.revisionDigest ?? null,
    });
    expect(read).toMatchObject({ outcome: "succeeded", view: "read" });
  });

  // PR #4831 review: a follow-up passage is citable only under a number the answer resolves.
  it("numbers each passage for citation after the prompt's references and keeps its number", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn();
    const readout = knowledgeCitationReadout(turn);
    readout.open(3);
    readout.open(9);
    const query = "Schadenmeldungen telefonisch erfasst";

    const first = await retrieve(f, query, turn);
    const repeat = await retrieve(f, query, turn);

    const cites = items(first).map((item) => item.cite);
    expect(cites).toEqual(items(first).map((_, position) => `[${String(4 + position)}]`));
    expect(items(repeat).map((item) => item.cite)).toEqual(cites);
    expect(readout.passages().map((passage) => passage?.excerpt)).toEqual(
      items(first).map((item) => item.text),
    );
    expect(first.nextStep).toMatch(/cite each with its cite marker/u);
  });

  it("gives no citation number while no grounded answer owns the turn", async () => {
    const f = await fixture();
    const found = await retrieve(
      f,
      "Schadenmeldungen telefonisch erfasst",
      createKnowledgeRetrievalTurn(),
    );
    expect(items(found).length).toBeGreaterThan(0);
    expect(items(found).some((item) => "cite" in item)).toBe(false);
    expect(found.nextStep).toMatch(/name their documents/u);
  });

  it("stops repeated searches after two misses and allows a different Chat query", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn();
    const query = "Schadenmeldungen telefonisch erfasst";

    await retrieve(f, query, turn);
    const repeat = await retrieve(f, query, turn);
    await retrieve(f, query, turn);
    const refused = await retrieve(f, query, turn);
    const variant = await retrieve(f, " SCHADENMELDUNGEN   telefonisch erfasst ", turn);
    const reformulated = await retrieve(f, "Thema verfügbar", turn);

    expect(repeat.newPassageCount).toBe(0);
    expect(repeat.nextStep).toMatch(/No passage you had not seen/u);
    expect(refused).toMatchObject({ outcome: "failed", reason: "no-new-evidence" });
    expect(variant).toMatchObject({ outcome: "failed", reason: "no-new-evidence" });
    expect(reformulated).toMatchObject({ outcome: "succeeded", view: "retrieve" });
    expect(turn.searches).toBe(4);
  });

  it("counts a search and its passages only once the result reached the model", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn();
    let checks = 0;

    const denied = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "Schadenmeldungen telefonisch erfasst" },
      { knowledgeRetrievalTurn: turn, beforeEffect: () => (checks += 1) < 2 },
    );
    const retried = await retrieve(f, "Schadenmeldungen telefonisch erfasst", turn);

    expect(denied).toMatchObject({ outcome: "failed", reason: "denied" });
    expect(retried.newPassageCount).toBe(items(retried).length);
    expect(items(retried).length).toBeGreaterThan(0);
    expect(turn.searches).toBe(1);
  });

  it("refuses Pods indexed with another embedding model than the central one", async () => {
    const f = await fixture();
    const tool = createKnowledgeRequirementsProvider({
      ...f.deps,
      config: parseGatewayConfig({
        providers: [
          {
            modelId: "central-embedding",
            baseUrl: "https://embeddings.example.invalid/v1",
            apiKey: "synthetic-embedding-key",
          },
        ],
        capabilities: [createDefaultEmbeddingCapability("central-embedding")],
      }),
      configPresent: true,
    })
      .tools()
      .find((candidate) => candidate.name === "knowledge.documents");
    if (tool === undefined) throw new Error("Expected the shared Knowledge tool.");

    const result = await tool.execute(
      { view: "retrieve", query: "Schadenmeldungen telefonisch erfasst" },
      context(f, { knowledgeRetrievalTurn: createKnowledgeRetrievalTurn() }),
    );

    expect(result.data).toMatchObject({ outcome: "failed", reason: "pods-need-reindex" });
  });

  it("refuses a search once the turn's searches are spent", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn();
    turn.searches = KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX;

    const refused = await retrieve(f, "Schadenmeldungen", turn);

    expect(refused).toMatchObject({ outcome: "failed", reason: "retrieval-budget-spent" });
    expect(refused.nextStep).toMatch(/used up/u);
  });

  // Audit of #4831: side-by-side searches of one round each passed the budget check before any
  // of them counted.
  it("holds the budget for searches that run side by side", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn();
    turn.searches = KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - 1;

    const results = await Promise.all([
      retrieve(f, "Schadenmeldungen telefonisch erfasst", turn),
      retrieve(f, "Bearbeitung innerhalb von Minuten abgeschlossen", turn),
    ]);

    expect(results.filter((result) => result.outcome === "succeeded")).toHaveLength(1);
    expect(results.filter((result) => result.reason === "retrieval-budget-spent")).toHaveLength(1);
    expect(turn.inFlight).toBe(0);
  });

  // A long task gets its whole budget back for a new passage, less the places others still hold.
  it("keeps a second search's place out of the budget a long task reports", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn("run");

    const results = await Promise.all([
      retrieve(f, "Schadenmeldungen telefonisch erfasst", turn),
      retrieve(f, "Bearbeitung innerhalb von Minuten abgeschlossen", turn),
    ]);

    const reported = results.map((result) => Number(result.remainingSearches));
    expect(Math.min(...reported)).toBe(KNOWLEDGE_RETRIEVE_TURN_SEARCHES_MAX - 1);
  });

  // Once the search has settled but is not counted yet, its place must still be taken: a search
  // that starts in between would otherwise go over the budget.
  it("holds a search's place until the search is counted", async () => {
    const f = await fixture();
    const turn = createKnowledgeRetrievalTurn();
    const heldWhenCounted: number[] = [];
    Object.defineProperty(turn, "searches", {
      get: () => heldWhenCounted.length,
      set: () => heldWhenCounted.push(turn.inFlight),
    });

    await retrieve(f, "Schadenmeldungen telefonisch erfasst", turn);

    expect(heldWhenCounted).toEqual([1]);
    expect(turn.inFlight).toBe(0);
  });

  it("says so in a closed signal when the documents hold nothing for the question", async () => {
    const f = await fixture();

    const none = await retrieve(
      f,
      "Xylophon Quarzuhr Zebrastreifen",
      createKnowledgeRetrievalTurn(),
    );

    expect(none).toMatchObject({ outcome: "succeeded", evidence: "none-found", items: [] });
  });

  it("refuses a search without a question and a Chat without attached Pods", async () => {
    const f = await fixture();
    const unbound = await podFixture([{ capsuleId: "cap-unbound", text: "Geheime Notiz." }], {
      bindPods: false,
    });
    fixtures.push(unbound);

    expect(await retrieve(f, "   ", createKnowledgeRetrievalTurn())).toMatchObject({
      outcome: "failed",
      reason: "query-required",
    });
    expect(await retrieve(unbound, "Geheime Notiz", createKnowledgeRetrievalTurn())).toMatchObject({
      outcome: "failed",
    });
  });
});

// FU-1217-03.3: a search that only matched keywords must not read like one that also searched by
// meaning. What the model is told and what the Activity Log records come from the same search.
describe("a follow-up search says whether it searched by meaning", () => {
  const HIT = "Schadenmeldungen telefonisch erfasst";
  const MISS = "Xylophon Quarzuhr Zebrastreifen";
  const DENIES_CONTENT = /say that the attached documents do not contain it/u;
  // The model the fixture's Pods are indexed with.
  const EMBEDDING_MODEL = "text-embedding-3-small";

  function gateway(embedding: boolean): Pick<UiHandlerDeps, "config" | "configPresent"> {
    const chat = {
      modelId: "chat-model",
      baseUrl: "https://models.example.invalid/v1",
      apiKey: "synthetic-chat-key",
    };
    const embeddings = {
      modelId: EMBEDDING_MODEL,
      baseUrl: "https://embeddings.example.invalid/v1",
      apiKey: "synthetic-embedding-key",
    };
    const config = parseGatewayConfig({
      providers: embedding ? [chat, embeddings] : [chat],
      ...(embedding ? { capabilities: [createDefaultEmbeddingCapability(EMBEDDING_MODEL)] } : {}),
    });
    return { config, configPresent: true };
  }

  /** The configured embedding model proves itself; its answer to a question is up or down. */
  async function embedded(answers: "up" | "down", pods = fixture()): Promise<PodFixture> {
    const f = await pods;
    const up = scriptedAdapter();
    const request: UiHandlerDeps["localKnowledgeEmbeddingRequest"] = (asked) =>
      answers === "down" && (asked.input === HIT || asked.input === MISS)
        ? Promise.resolve({ ok: false, kind: "transport" })
        : up.request(asked);
    return {
      ...f,
      deps: { ...f.deps, ...gateway(true), localKnowledgeEmbeddingRequest: request },
    };
  }

  async function keywordOnly(setup: "no gateway" | "chat model only"): Promise<PodFixture> {
    const f = await fixture();
    return setup === "no gateway" ? f : { ...f, deps: { ...f.deps, ...gateway(false) } };
  }

  function retrieve(f: PodFixture, query: string): Promise<CatalogJsonObject> {
    const turn = createKnowledgeRetrievalTurn();
    // A grounded answer owns the turn: its next step is the longest the result schema must hold.
    knowledgeCitationReadout(turn).open(3);
    return call(
      f,
      "knowledge.documents",
      { view: "retrieve", query },
      { knowledgeRetrievalTurn: turn },
    );
  }

  function loggedModes(): readonly unknown[] {
    return sink.events
      .filter((event) => event.op === "knowledge.documents.operation")
      .map(formatActivityLogProofLine)
      .map((line) => expectActivityLogProof("knowledge.documents.operation.line", line))
      .map((proof) => (proof as { readonly retrievalMode?: unknown }).retrievalMode);
  }

  it.each(["no gateway", "chat model only"] as const)(
    "names a keyword-only search without an embedding model (%s)",
    async (setup) => {
      const f = await keywordOnly(setup);

      const found = await retrieve(f, HIT);
      const none = await retrieve(f, MISS);

      expect(found).toMatchObject({ evidence: "found", retrievalMode: "keyword-only" });
      expect(found.nextStep).toMatch(/keywords only/u);
      expect(none).toMatchObject({
        outcome: "succeeded",
        evidence: "none-found",
        retrievalMode: "keyword-only",
      });
      expect(none.nextStep).toMatch(/keywords only/u);
      expect(none.nextStep).not.toMatch(DENIES_CONTENT);
      expect(loggedModes()).toEqual(["keyword-only", "keyword-only"]);
    },
  );

  it("names a keyword-only search when the configured embedding model did not answer", async () => {
    const f = await embedded("down");

    const found = await retrieve(f, HIT);

    expect(found).toMatchObject({ evidence: "found", retrievalMode: "keyword-only" });
    expect(found.nextStep).toMatch(/keywords only/u);
    // Nothing found while a configured model failed stays a failed search, not an empty one.
    expect(await retrieve(f, MISS)).toMatchObject({
      outcome: "failed",
      reason: "retrieval-unavailable",
    });
  });

  it("names a search by meaning and words, without a limit on what it shows", async () => {
    const f = await embedded("up");

    const found = await retrieve(f, HIT);

    expect(found).toMatchObject({ evidence: "found", retrievalMode: "hybrid" });
    expect(found.nextStep).not.toMatch(/keywords only/u);
    expect(loggedModes()).toEqual(["hybrid"]);
  });

  // Pods on the same embedding model share one lane, so the lane alone hides the one without vectors.
  async function podsOfOneModel(withoutVectors?: string): Promise<PodFixture> {
    const { text } = specification(5);
    const pods = [
      { capsuleId: "cap-first", text },
      { capsuleId: "cap-second", text },
    ];
    const created = await podFixture(pods, { redactor: (value) => value });
    fixtures.push(created);
    if (withoutVectors !== undefined)
      created.withStore((store) => {
        const { changes } = store._internal.db
          .prepare("DELETE FROM vectors WHERE capsule_id = ?")
          .run(withoutVectors);
        expect(changes).toBeGreaterThan(0);
      });
    return created;
  }

  it.each(["cap-first", "cap-second"])(
    "names the limit when one of two Pods on the same model has no vectors (%s)",
    async (withoutVectors) => {
      const f = await embedded("up", podsOfOneModel(withoutVectors));

      const found = await retrieve(f, HIT);

      expect(found).toMatchObject({ evidence: "found", retrievalMode: "partly-keyword-only" });
      expect(found.nextStep).toMatch(/Some of the Knowledge Pods were searched by keywords only/u);
      expect(loggedModes()).toEqual(["partly-keyword-only"]);
    },
  );

  it("stays hybrid when both Pods on the same model have vectors", async () => {
    const found = await retrieve(await embedded("up", podsOfOneModel()), HIT);

    expect(found).toMatchObject({ evidence: "found", retrievalMode: "hybrid" });
    expect(found.nextStep).not.toMatch(/keywords only/u);
  });
});

describe("a follow-up search reads the Pods as the first answer does (#4885)", () => {
  // The judge's favourite stands late in the Pod, where fusion alone would not put it first.
  const favourite = "LH-038 Thema 38";

  const asked: string[][] = [];
  beforeEach(() => {
    asked.length = 0;
  });

  async function ranked(
    text = specification(40).text,
    grounding: Record<string, number> = {},
    maxChunkTokens?: number,
  ): Promise<PodFixture> {
    const f = await podFixture(
      [
        {
          capsuleId: "cap-documents",
          text,
          ...(maxChunkTokens === undefined ? {} : { maxChunkTokens }),
        },
      ],
      { redactor: (value) => value },
    );
    fixtures.push(f);
    const config = parseGatewayConfig({
      providers: [
        {
          modelId: "chat-model",
          baseUrl: "https://models.example.invalid/v1",
          apiKey: "synthetic-chat-key",
        },
      ],
      reranker: {
        modelId: "judge",
        baseUrl: "https://rerank.example.invalid/v1",
        apiKey: "synthetic-rerank-key",
      },
      grounding,
    });
    const deps: UiHandlerDeps = {
      ...f.deps,
      config,
      configPresent: true,
      rerankRequest: (request) => {
        request.assertEvidenceCurrent?.();
        asked.push([...request.documents]);
        const results = request.documents
          .map((document, index) => ({
            index,
            relevanceScore: document.includes(favourite) ? 1 : 0.5 - index / 1000,
          }))
          .sort((left, right) => right.relevanceScore - left.relevanceScore)
          .slice(0, request.topN);
        return Promise.resolve({ ok: true, value: { modelId: request.modelId, results } });
      },
    };
    return { ...f, deps };
  }

  async function search(
    f: PodFixture,
    turn: KnowledgeRetrievalTurn,
    modelWindowTokens: number | undefined,
  ): Promise<readonly CatalogJsonObject[]> {
    turn.modelWindowTokens = modelWindowTokens;
    const result = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "Bearbeitung innerhalb von Minuten abgeschlossen" },
      { knowledgeRetrievalTurn: turn },
    );
    return items(result);
  }

  it("keeps as many passages as the window holds, in the fused order", async () => {
    const f = await ranked();

    const found = await search(f, createKnowledgeRetrievalTurn(), 128_000);

    expect(found.length).toBeGreaterThan(8);
    expect(asked).toHaveLength(0);
  });

  it("keeps to eight passages for a small window, and to the answer's count otherwise", async () => {
    const f = await ranked();

    const small = await search(f, createKnowledgeRetrievalTurn(), 4_000);
    const unknown = await search(f, createKnowledgeRetrievalTurn(), undefined);

    expect(small).toHaveLength(8);
    expect(unknown).toHaveLength(DEFAULT_GROUNDING_LIMITS.maxPromptReferences);
  });

  it("answers the same words again with the next best passages", async () => {
    const f = await ranked();
    const turn = createKnowledgeRetrievalTurn();

    const first = await search(f, turn, 4_000);
    const second = await search(f, turn, 4_000);

    const seen = new Set(first.map((item) => item.passageId));
    expect(second.length).toBeGreaterThan(0);
    expect(second.every((item) => !seen.has(item.passageId))).toBe(true);
    expect(second.every((item) => item.isNew === true)).toBe(true);
  });

  it("fits eight multibyte passages and their citations in the small-window payload", async () => {
    const paragraphs = Array.from(
      { length: 16 },
      (_, index) => `### ${String(index)}\n\nMinuten ${"漢字".repeat(900)}`,
    );
    const f = await ranked(paragraphs.join("\n\n"), { maxPromptReferences: 20 }, 2_000);
    const turn = createKnowledgeRetrievalTurn();
    turn.modelWindowTokens = 4_000;
    turn.citationBase = 0;
    const page = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "Minuten" },
      { knowledgeRetrievalTurn: turn },
    );

    const passages = items(page);
    expect(passages).toHaveLength(8);
    for (const [index, passage] of passages.entries()) {
      expect(passage.cite).toBe(`[${String(index + 1)}]`);
      if (typeof passage.text !== "string") throw new Error("Missing retrieved passage.");
      expect(Buffer.byteLength(passage.text, "utf8")).toBeGreaterThan(3_000);
    }
    expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(
      KNOWLEDGE_RETRIEVE_PAYLOAD_BYTES_MAX,
    );
  });

  it("goes on below a page that its size cut short", async () => {
    // Passages in three-byte characters: one result holds fewer than the person's limit allows.
    const paragraphs = Array.from(
      { length: 60 },
      (_, index) => `### ${String(index)}\n\n${"漢 ".repeat(300)} Minuten`,
    );
    const f = await ranked(paragraphs.join("\n\n"), { maxPromptReferences: 20 }, 1_000);
    const turn = createKnowledgeRetrievalTurn();

    const first = await search(f, turn, 128_000);
    const second = await search(f, turn, 128_000);

    expect(first.length).toBeLessThan(20);
    const seen = new Set(first.map((item) => item.passageId));
    expect(second.length).toBeGreaterThan(0);
    expect(second.every((item) => !seen.has(item.passageId))).toBe(true);
  });

  it("sends nothing to the reranker when a Pod refuses an external one", async () => {
    const f = await ranked();
    f.withStore((store) => {
      const [capsuleId] = f.capsuleIds;
      if (capsuleId === undefined) throw new Error("Expected a selected Pod.");
      const policy = standardPodModelUsePolicy();
      updateCapsuleDetails(store, capsuleId, {
        modelUsePolicy: {
          ...policy,
          operations: { ...policy.operations, externalReranking: "deny" },
        },
      });
      // A policy edit marks the Pod for a new index; this test reads the one it has.
      store._internal.db.prepare("UPDATE capsules SET lifecycle_state = 'ready'").run();
    });

    const found = await search(f, createKnowledgeRetrievalTurn(), 128_000);

    expect(found.length).toBeGreaterThan(0);
    expect(asked).toEqual([]);
  });

  it("sends nothing to the reranker once the call is no longer admitted", async () => {
    const f = await ranked();
    let checks = 0;

    const result = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "Bearbeitung innerhalb von Minuten abgeschlossen" },
      {
        knowledgeRetrievalTurn: createKnowledgeRetrievalTurn(),
        // Admitted when the call starts, withdrawn while the search runs.
        beforeEffect: () => (checks += 1) < 2,
      },
    );

    expect(result).toMatchObject({ outcome: "failed", reason: "denied" });
    expect(asked).toEqual([]);
  });

  it("sends nothing to the reranker once the person detaches the Pod", async () => {
    const f = await ranked();
    let checks = 0;

    const result = await call(
      f,
      "knowledge.documents",
      { view: "retrieve", query: "Bearbeitung innerhalb von Minuten abgeschlossen" },
      {
        knowledgeRetrievalTurn: createKnowledgeRetrievalTurn(),
        // The person detaches the Pod while the search runs; the authority itself still holds.
        beforeEffect: () => {
          if ((checks += 1) === 2) f.deps.store.updateChat(f.chatId, { localKnowledgeScopes: [] });
          return true;
        },
      },
    );

    expect(result).toMatchObject({ outcome: "failed", reason: "source-changed" });
    expect(asked).toEqual([]);
  });
});

describe("what the model reads moves the source's connection", () => {
  function reads(correlationId: string): { source: unknown; passages: number }[] {
    const seen: { source: unknown; passages: number }[] = [];
    bindSourceDeliveryReporter(correlationId, (source, passages) =>
      seen.push({ source, passages }),
    );
    return seen;
  }

  it("reports a read window and a search for the Pod it came from, and no inventory", async () => {
    const f = await fixture();
    const override = { correlationId: "delivery-documents" };
    const args = await documentArgs(f);
    const seen = reads("delivery-documents");
    const pod = { kind: "capsule", id: f.capsuleIds[0] };

    await call(f, "knowledge.documents", { view: "inventory" }, override);
    expect(seen).toEqual([]);
    await call(f, "knowledge.documents", { view: "read", ...args }, override);
    expect(seen).toEqual([{ source: pod, passages: 1 }]);
    await call(f, "knowledge.requirements", {}, override);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.source).toEqual(pod);
    expect(seen[1]?.passages).toBeGreaterThan(0);
  });

  it("reports searches, but no list of documents and no review from its cache", async () => {
    const f = await fixture();
    const override = { correlationId: "delivery-views" };
    const args = await documentArgs(f);
    const seen = reads("delivery-views");

    await call(f, "knowledge.requirements", { view: "documents" }, override);
    expect(seen).toEqual([]);
    await call(f, "knowledge.documents", { view: "search", query: "Schadenmeldungen" }, override);
    expect(seen).toHaveLength(1);
    const generated = vi.fn(() => Promise.resolve(response({ complete: true, findings: [] })));
    Object.assign(f.deps, { modelPortFactory: () => ({ call: generated }) });
    for (const passages of [2, 2]) {
      // The first review reads the window; the second is served from its cache.
      expect(await call(f, "knowledge.review", args, override)).toMatchObject({
        outcome: "succeeded",
      });
      expect(seen).toHaveLength(passages);
    }
  });

  it("keeps the read when the report fails, and records why", async () => {
    const f = await fixture();
    const args = await documentArgs(f);
    const record = vi.fn();
    Object.assign(f.deps, { diagnostics: { record } });
    bindSourceDeliveryReporter("delivery-fault", () => {
      throw new Error("no window");
    });

    const read = await call(
      f,
      "knowledge.documents",
      { view: "read", ...args },
      { correlationId: "delivery-fault" },
    );

    expect(read.outcome).toBe("succeeded");
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "chat.source-delivery.report",
        correlationId: "delivery-fault",
      }),
    );
  });

  it("does not count a passage whose text was withheld", async () => {
    const f = await fixture();
    const documentScope = (await documentArgs(f)).documentScope as string;
    const seen = reads("delivery-withheld");
    const reader = { chatId: context(f, {}).chatId, correlationId: "delivery-withheld" };
    const store = openKnowledgeStoreForDeps(f.deps, { recover: false });

    reportKnowledgeToolDelivery(f.deps, store.store, reader, {
      outcome: "succeeded",
      view: "retrieve",
      items: [
        { documentScope, sourceUnavailable: true },
        { documentScope, text: "" },
      ],
    });
    store.close();

    expect(seen).toEqual([]);
  });

  it("reports nothing for a refused read", async () => {
    const f = await fixture();
    const seen = reads("delivery-refused");

    await call(
      f,
      "knowledge.documents",
      { view: "read", documentScope: "nope", revisionDigest: "0".repeat(64) },
      { correlationId: "delivery-refused" },
    );

    expect(seen).toEqual([]);
  });
});
