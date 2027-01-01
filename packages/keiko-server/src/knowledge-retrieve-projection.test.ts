import { afterEach, expect, it, vi, type Mock } from "vitest";
import { QualityIntelligenceHandoff } from "@oscharko-dev/keiko-local-knowledge";
import { podFixture, specification, type PodFixture } from "./_requirementSupport.js";
import { createKnowledgeDocumentsTool } from "./knowledgeDocumentsTool.js";
import { createKnowledgeRetrievalTurn } from "./knowledge-retrieval-turn.js";
import type { RequirementsToolContext } from "./requirementsTool.js";

let fixture: PodFixture | undefined;
afterEach(() => {
  vi.restoreAllMocks();
  fixture?.cleanup();
  fixture = undefined;
});

async function searches(contentRedaction: "preserve" | "redact" = "preserve"): Promise<{
  readonly env: Record<string, string>;
  readonly pod: PodFixture;
  readonly read: Mock<typeof QualityIntelligenceHandoff.readScopeDocumentText>;
  readonly follow: (turn: ReturnType<typeof createKnowledgeRetrievalTurn>) => Promise<unknown>;
}> {
  const f = await podFixture([{ capsuleId: "cap-repeat", text: specification(5).text }]);
  fixture = f;
  const read = vi.spyOn(QualityIntelligenceHandoff, "readScopeDocumentText");
  const env: Record<string, string> = {};
  const tool = createKnowledgeDocumentsTool<RequirementsToolContext>({
    ...f.deps,
    env,
    contentRedaction,
  });
  async function follow(
    knowledgeRetrievalTurn: ReturnType<typeof createKnowledgeRetrievalTurn>,
  ): Promise<unknown> {
    const result = await tool.execute(
      { view: "retrieve", query: "Schadenmeldungen telefonisch erfasst" },
      {
        chatId: f.chatId,
        userMessageId: "follow-up",
        invocationId: "search",
        correlationId: "search",
        signal: new AbortController().signal,
        beforeEffect: () => true,
        meterModel: (model) => model,
        knowledgeRetrievalTurn,
      },
    );
    return result.data;
  }
  return { read, follow, pod: f, env };
}

it("reuses the document within a turn and still reads it once for each delivery", async () => {
  const { read, follow } = await searches();
  const turn = createKnowledgeRetrievalTurn();
  expect(await follow(turn)).toMatchObject({ outcome: "succeeded", evidence: "found" });
  expect(read).toHaveBeenCalledTimes(2);
  read.mockClear();
  expect(await follow(turn)).toMatchObject({ outcome: "succeeded", evidence: "found" });
  expect(read).toHaveBeenCalledTimes(1);
  read.mockClear();
  await follow(createKnowledgeRetrievalTurn());
  expect(read).toHaveBeenCalledTimes(2);
});

it("rejects a saved projection when extracted text changes under the same metadata", async () => {
  const { follow, pod } = await searches();
  const turn = createKnowledgeRetrievalTurn();
  expect(await follow(turn)).toMatchObject({ evidence: "found" });
  pod.withStore((store) => {
    store._internal.db
      .prepare("UPDATE document_texts SET normalized_text = ?")
      .run(store._internal.contentCipher.sealText(specification(5).text + " Extra."));
  });
  const result = await follow(turn);
  expect(result).toMatchObject({ outcome: "failed", reason: "source-changed" });
  expect(result).not.toHaveProperty("items");
});

it("projects again when the active policy inputs change during the turn", async () => {
  const { follow, env, read } = await searches();
  const turn = createKnowledgeRetrievalTurn();
  expect(await follow(turn)).toMatchObject({ evidence: "found" });
  read.mockClear();
  env.FIGMA_ACCESS_TOKEN = "Schadenmeldungen";
  const result = await follow(turn);
  expect(result).toMatchObject({ evidence: "found" });
  expect(JSON.stringify(result)).not.toContain("Schadenmeldungen");
  expect(read).toHaveBeenCalledTimes(2);
});

it("leaves a custom policy in charge of every search", async () => {
  const { read, follow } = await searches("redact");
  const turn = createKnowledgeRetrievalTurn();
  expect(await follow(turn)).toMatchObject({ evidence: "found" });
  read.mockClear();
  expect(await follow(turn)).toMatchObject({ evidence: "found" });
  expect(read).toHaveBeenCalledTimes(2);
});

it("refuses follow-up searches after the Pod is disconnected", async () => {
  const { pod, follow, read } = await searches();
  const turn = createKnowledgeRetrievalTurn();
  expect(await follow(turn)).toMatchObject({ evidence: "found" });
  pod.deps.store.updateChat(pod.chatId, { localKnowledgeScopes: [] });
  read.mockClear();
  expect(await follow(turn)).toMatchObject({ outcome: "failed", reason: "no-knowledge-pod" });
  expect(read).not.toHaveBeenCalled();
});
