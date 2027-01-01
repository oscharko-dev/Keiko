// A stored passage reaches every reader whole. Pods store passages of up to about
// 2,048 characters; the model and the reranker once received only the first 900 (1,200 in a
// follow-up search), so a value further back read as "no evidence".

import { afterEach, describe, expect, it } from "vitest";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";

import type { GroundedAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { scriptedAdapter } from "@oscharko-dev/keiko-local-knowledge/testing";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type { GatewayCallRequest } from "@oscharko-dev/keiko-model-gateway";

import { podFixture, type PodFixture } from "./_requirementSupport.js";
import type { UiHandlerDeps } from "./deps.js";
import {
  createKnowledgeRetrievalTurn,
  type KnowledgeRetrievalTurn,
} from "./knowledge-retrieval-turn.js";
import { createKnowledgeRequirementsProvider } from "./requirementsTool.js";
import {
  enforcedNoEvidenceReason,
  handleLocalKnowledgeGroundedAsk,
  LOCAL_KNOWLEDGE_SYSTEM_PROMPT,
} from "./local-knowledge-grounded-qa.js";

// The fixed instructions take their part of every window, so a small window is stated as the room
// beside them and follows them when they grow. The reserve for the answer grows a little with it.
const INSTRUCTION_TOKENS = countGatewayPromptTokens({
  messages: [{ role: "system", content: LOCAL_KNOWLEDGE_SYSTEM_PROMPT }],
});
/** Too little for the whole passage. */
const SMALL_WINDOW = INSTRUCTION_TOKENS + 1_475;
/** Holds the whole passage once, but not again beside an answer to repair. */
const ONE_PASSAGE_WINDOW = INSTRUCTION_TOKENS + 1_795;

const VALUE = "QX-7731-HALDE";
const FILLER = "Die Anlage wird taeglich von der Schicht geprueft und das Ergebnis notiert. ";
// Below 512 tokens, so the chunker keeps it as one passage, with the value beyond 1,200 characters.
const PASSAGE = `Betriebsanweisung Nordwerk. ${FILLER.repeat(22)}Der Freigabecode lautet ${VALUE}.`;

const fixtures: PodFixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.cleanup();
});

async function fixture(text = PASSAGE, name = "cap-passage.md"): Promise<PodFixture> {
  const created = await podFixture(
    [{ capsuleId: "cap-passage", text, name, maxChunkTokens: 512 }],
    {
      redactor: (value) => value,
    },
  );
  fixtures.push(created);
  return created;
}

type Config = NonNullable<UiHandlerDeps["config"]>;

function config(contextWindow: number, maxExcerptChars?: number): Config {
  const provider = (modelId: string): Config["providers"][number] => ({
    modelId,
    baseUrl: "https://provider.example/v1",
    apiKey: "test-key",
    timeoutMs: 30_000,
    maxRetries: 0,
    retryBaseDelayMs: 500,
  });
  const capability = {
    maxOutputTokens: 1_024,
    toolCalling: true,
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "medium" as const,
    latencyClass: "standard" as const,
    throughputHint: "test",
    preferredUseCases: [],
    knownLimitations: [],
  };
  return {
    providers: [provider("chat-model"), provider("text-embedding-3-small")],
    ...(maxExcerptChars === undefined ? {} : { grounding: { maxExcerptChars } }),
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [
      { ...capability, id: "chat-model", kind: "chat", contextWindow },
      { ...capability, id: "text-embedding-3-small", kind: "embedding", contextWindow: 8_191 },
    ],
    reranker: {
      modelId: "qwen3-reranker",
      baseUrl: "https://reranker.example/v1",
      apiKey: "reranker-test-key",
      timeoutMs: 30_000,
    },
  };
}

interface Sent {
  readonly prompts: string[];
  readonly reranked: string[];
}

type PodAnswer = Extract<GroundedAnswer, { groundingKind: "local-knowledge" }>;

async function ask(
  f: PodFixture,
  contextWindow = 64_000,
  reply: string | ((call: number) => string) = `${VALUE} [1].`,
  chatToolTurn?: object,
  maxExcerptChars?: number,
): Promise<Sent & { readonly answer: string; readonly body: PodAnswer }> {
  const sent: Sent = { prompts: [], reranked: [] };
  const model: ModelPort = {
    call: (request) => {
      sent.prompts.push(JSON.stringify(request.messages));
      return Promise.resolve({
        modelId: "chat-model",
        content: typeof reply === "string" ? reply : reply(sent.prompts.length),
        finishReason: "stop" as const,
        toolCalls: [],
        structuredOutput: null,
        usage: {
          requestId: "passage",
          promptTokens: 5,
          completionTokens: 5,
          latencyMs: 1,
          costClass: "medium" as const,
        },
      });
    },
  };
  const deps: UiHandlerDeps = {
    ...f.deps,
    ...(chatToolTurn === undefined ? {} : { chatToolTurn: chatToolTurn as never }),
    config: config(contextWindow, maxExcerptChars),
    configPresent: true,
    modelPortFactory: () => model,
    localKnowledgeEmbeddingRequest: scriptedAdapter().request,
    rerankRequest: (request) => {
      sent.reranked.push(...request.documents);
      return Promise.resolve({
        ok: true,
        value: { modelId: "qwen3-reranker", results: [{ index: 0, relevanceScore: 1 }] },
      });
    },
  };
  const chat = deps.store.findChatById(f.chatId);
  if (chat === undefined) throw new Error("Expected the fixture chat.");
  const result = await handleLocalKnowledgeGroundedAsk(
    chat,
    { chatId: chat.id, content: "Wie lautet der Freigabecode?", modelId: "chat-model" },
    deps,
    new AbortController().signal,
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const body = result.body as GroundedAnswer | undefined;
  if (body?.groundingKind !== "local-knowledge")
    throw new Error("Expected a Knowledge Pod answer.");
  const stored = deps.store.listMessages(f.chatId).find((message) => message.role === "assistant");
  return {
    ...sent,
    answer: stored?.content ?? "",
    body,
  };
}

async function search(
  f: PodFixture,
  turn: KnowledgeRetrievalTurn = createKnowledgeRetrievalTurn(),
): Promise<CatalogJsonObject> {
  const tool = createKnowledgeRequirementsProvider(f.deps)
    .tools()
    .find((candidate) => candidate.name === "knowledge.documents");
  if (tool === undefined) throw new Error("Expected the shared Knowledge tool.");
  const result = await tool.execute(
    { view: "retrieve", query: "Freigabecode Betriebsanweisung" },
    {
      chatId: f.chatId,
      userMessageId: "passage-turn",
      invocationId: "passage-invocation",
      correlationId: "passage-correlation",
      signal: new AbortController().signal,
      beforeEffect: () => true,
      meterModel: (model) => model,
      knowledgeRetrievalTurn: turn,
    },
  );
  return result.data;
}

describe("a stored passage reaches its readers whole", () => {
  it("is longer than the old limits, so this proof can fail", () => {
    expect(PASSAGE.indexOf(VALUE)).toBeGreaterThan(1_200);
    expect(PASSAGE.length).toBeLessThanOrEqual(2_048);
  });

  it("gives the answer model and the reranker the value at its end", async () => {
    const sent = await ask(await fixture());
    expect(sent.reranked.join("\n")).toContain(VALUE);
    expect(sent.prompts[0]).toContain(`lautet ${VALUE}`);
  });

  it('says the passages were shortened, and never plain "no evidence", on a small window', async () => {
    const refusal = "No evidence found in the selected knowledge scope.";
    const sent = await ask(await fixture(), SMALL_WINDOW, refusal);
    expect(sent.prompts[0]).not.toContain(VALUE);
    expect(sent.prompts[0]).toContain("cut short");
    // The question is German, so the person reads it in German.
    expect(sent.answer).toContain("gekürzten Textstellen");
    expect(sent.answer).not.toBe(refusal);
    expect(sent.body.uncertainty.map((marker) => marker.kind)).toEqual(["passages-shortened"]);
    expect(sent.body.retrievalActivity?.pods[0]?.reasonCodes).toContain("passages-shortened");
  });

  it("qualifies the refusal in front of the model's own assessment and keeps that", async () => {
    const reply =
      "No evidence found in the selected knowledge scope.\n\n<assessment>\nVermutlich 1234.\n</assessment>";
    const sent = await ask(await fixture(), SMALL_WINDOW, reply);
    expect(sent.answer).toContain("gekürzten Textstellen");
    expect(sent.answer).not.toContain("No evidence found");
    expect(sent.answer).toContain("Vermutlich 1234.");
  });

  it("adds no refusal to an answer that is the model's assessment alone", async () => {
    const reply = "<assessment>\nJava 21 ist eine gute Wahl.\n</assessment>";
    const sent = await ask(await fixture(), SMALL_WINDOW, reply);
    expect(sent.answer).not.toContain("gekürzten");
    // Marked all the same, so that no screen says plain "no evidence" over shortened passages.
    expect(sent.body.uncertainty.map((marker) => marker.kind)).toEqual(["passages-shortened"]);
  });

  it("adds no shortened notice to the report of a tool action", async () => {
    const reply = "Report created. No evidence found for requirement 3.";
    const toolTurn = {
      knowledgeCitations: {
        open: (): void => undefined,
        base: (): undefined => undefined,
        passages: (): readonly [] => [],
        shortened: (): boolean => true,
      },
      bindEvidenceSources: (): void => undefined,
      call: (model: ModelPort, request: unknown, signal: AbortSignal): unknown =>
        model.call(request as never, signal),
      endedEarly: false,
      reportsToolAction: true,
      hasUsableObservation: (): boolean => false,
    };
    const sent = await ask(await fixture(), 64_000, reply, toolTurn);
    expect(sent.body.uncertainty.map((marker) => marker.kind)).not.toContain("passages-shortened");
    expect(sent.answer).not.toContain("gekürzten");
  });

  it("qualifies the refusal when only a follow-up search of the turn was shortened", async () => {
    const refusal = "No evidence found in the selected knowledge scope.";
    const toolTurn = {
      knowledgeCitations: {
        open: (): void => undefined,
        base: (): undefined => undefined,
        passages: (): readonly [] => [],
        shortened: (): boolean => true,
      },
      bindEvidenceSources: (): void => undefined,
      call: (model: ModelPort, request: unknown, signal: AbortSignal): unknown =>
        model.call(request as never, signal),
      endedEarly: false,
      reportsToolAction: false,
      hasUsableObservation: (): boolean => false,
    };
    const sent = await ask(await fixture(), 64_000, refusal, toolTurn);
    expect(sent.prompts[0]).toContain(`lautet ${VALUE}`);
    expect(sent.answer).toContain("gekürzten Textstellen");
  });

  it("keeps the plain refusal where the model saw every passage whole", async () => {
    const sent = await ask(
      await fixture(),
      64_000,
      "No evidence found in the selected knowledge scope.",
    );
    expect(sent.prompts[0]).not.toContain("cut short");
    expect(sent.answer).not.toContain("gekürzten");
  });

  it("keeps a document's ellipsis when its entire excerpt fits", async () => {
    const excerpt = "Betriebsanweisung. Der Freigabecode folgt…";
    const sent = await ask(
      await fixture(excerpt),
      SMALL_WINDOW,
      "Keine Belege in den Dokumenten gefunden.",
      undefined,
      900,
    );
    expect(sent.prompts[0]).toContain(excerpt);
    expect(sent.prompts[0]).not.toContain("cut short");
    expect(sent.body.uncertainty.map((marker) => marker.kind)).not.toContain("passages-shortened");
  });

  it("tells the reader when a cited answer used a shortened passage", async () => {
    const reply = "Die Schicht prüft die Anlage täglich [1].";
    const sent = await ask(await fixture(), SMALL_WINDOW, reply);
    expect(sent.prompts[0]).toContain("cut short");
    expect(sent.answer).toBe(reply);
    expect(sent.body.uncertainty.map((marker) => marker.kind)).toContain("passages-shortened");
  });

  it("checks a citation against the sent excerpt instead of its omitted tail", async () => {
    const tail = "Magenta basalt accounts for crystalline phosphates.";
    const value = `Betriebsanweisung Freigabecode. ${FILLER.repeat(22)}${tail}`;
    const sent = await ask(await fixture(value), SMALL_WINDOW, `${tail.slice(0, -1)} [1].`);
    expect(sent.prompts[0]).not.toContain(tail);
    expect(sent.body.citations[0]?.lexicalSupport).toBe("weak");
  });

  it("keeps prompt labels out of the source text used for lexical citation support", async () => {
    const sent = await ask(
      await fixture(),
      SMALL_WINDOW,
      "The process flagged a shortened excerpt [1].",
    );
    expect(sent.prompts[0]).toContain("(shortened excerpt)");
    expect(sent.body.citations[0]?.lexicalSupport).toBe("weak");
  });

  it("counts the exact displayed source label as evidence for a claim that names its file", async () => {
    const file = "code-parser.ts";
    const sent = await ask(
      await fixture("Betriebsanweisung Freigabecode. Repository symbols are visited.", file),
      64_000,
      `The repository has \`${file}\` [1].`,
    );
    expect(sent.prompts[0]).toContain(file);
    expect(sent.body.citations[0]).toHaveProperty("label", expect.stringContaining(file));
    expect(sent.body.citations[0]?.marker).toBe("[1]");
    expect(sent.body.citations[0]?.lexicalSupport).toBeUndefined();
  });

  it("fits a mixed-tool citation repair using the shortened prompt it can actually send", async () => {
    const claim = "Die Schicht prüft die Anlage täglich";
    const publishedElisions: boolean[] = [];
    const chatToolTurn = {
      bindEvidenceSources: (): void => undefined,
      call: (model: ModelPort, request: unknown, signal: AbortSignal): unknown =>
        model.call(request as never, signal),
      readOnlySynthesisRequest: (
        request: GatewayCallRequest,
        publish = true,
      ): GatewayCallRequest => {
        publishedElisions.push(publish);
        return request;
      },
      endedEarly: false,
      reportsToolAction: false,
      hasUsableObservation: (): boolean => false,
    };
    const sent = await ask(
      await fixture(),
      SMALL_WINDOW,
      (call) =>
        call === 1
          ? `${claim}.`
          : JSON.stringify({ insertions: [{ after: claim, marker: "[1]" }] }),
      chatToolTurn,
    );
    expect(sent.prompts).toHaveLength(2);
    expect(publishedElisions).toContain(false);
    expect(publishedElisions.filter(Boolean)).toHaveLength(1);
    expect(sent.prompts[1]).toContain("Original answer");
    expect(sent.answer).toBe(`${claim} [1].`);
  });

  it("keeps the original passage disclosure when a shorter citation repair is discarded", async () => {
    const claim = "Die Schicht prüft die Anlage täglich.";
    const chatToolTurn = {
      bindEvidenceSources: (): void => undefined,
      call: (model: ModelPort, request: unknown, signal: AbortSignal): unknown =>
        model.call(request as never, signal),
      readOnlySynthesisRequest: (request: GatewayCallRequest): GatewayCallRequest => ({
        ...request,
        messages: [
          ...request.messages,
          { role: "system", content: "Established observation. ".repeat(27) },
        ],
      }),
      endedEarly: false,
      reportsToolAction: false,
      hasUsableObservation: (): boolean => false,
    };
    const sent = await ask(
      await fixture(),
      ONE_PASSAGE_WINDOW,
      (call) => (call === 1 ? claim : "invalid annotation"),
      chatToolTurn,
    );
    expect(sent.prompts).toHaveLength(2);
    expect(sent.prompts[0]).toContain(VALUE);
    expect(sent.prompts[1]).toContain("(shortened excerpt)");
    expect(sent.prompts[1]).not.toContain(VALUE);
    expect(sent.answer).toBe(claim);
    expect(sent.body.uncertainty.map((marker) => marker.kind)).not.toContain("passages-shortened");
  });

  it("assigns the shortening instruction to instructions in the context meter", async () => {
    const sent = await ask(await fixture(), SMALL_WINDOW);
    const messages = JSON.parse(sent.prompts[0] ?? "[]") as {
      role: "system" | "user";
      content: string;
    }[];
    const noSources = messages.map((message) =>
      message.role === "system"
        ? message
        : {
            ...message,
            content: message.content
              .replace(/\n\[1\] [^\n]+\n```text\n[\s\S]*?\n```/u, "")
              .replace("1 retrieved reference(s)", "0 retrieved reference(s)"),
          },
    );
    expect(messages[0]?.content).toContain("cut short");
    const sourceTokens =
      countGatewayPromptTokens({ messages }) - countGatewayPromptTokens({ messages: noSources });
    // The source-free message also reports zero retrieved references, which has the same token cost.
    expect(sent.body.promptContext?.sourceTokens).toBe(sourceTokens);
  });

  it("gives a follow-up search the value at its end", async () => {
    const found = await search(await fixture());
    expect(JSON.stringify(found.items)).toContain(`lautet ${VALUE}`);
  });
});

describe("a follow-up search and its result bounds", () => {
  it("cuts passages for a small window, marks them and remembers it for the answer", async () => {
    const turn = createKnowledgeRetrievalTurn();
    // The full passage exceeds this window even on its own.
    turn.modelWindowTokens = 1_200;
    const found = await search(await fixture(), turn);
    expect(JSON.stringify(found.items)).not.toContain(VALUE);
    expect(found.nextStep).toContain("shortened to fit");
    expect(turn.shortened).toBe(true);
  });

  it("returns a single long hit whole when the actual page fits the model", async () => {
    const turn = createKnowledgeRetrievalTurn();
    turn.modelWindowTokens = 16_000;
    const found = await search(await fixture(), turn);
    expect(JSON.stringify(found.items)).toContain(VALUE);
    expect(turn.shortened).toBe(false);
  });

  it("lets short hits leave room for a long hit on the same page", async () => {
    const turn = createKnowledgeRetrievalTurn();
    turn.modelWindowTokens = 16_000;
    const created = await podFixture(
      [
        { capsuleId: "cap-long", text: PASSAGE, maxChunkTokens: 512 },
        ...Array.from({ length: 12 }, (_, index) => ({
          capsuleId: `cap-short-${String(index)}`,
          text: `Betriebsanweisung Freigabecode für Arbeit ${String(index)}.`,
          maxChunkTokens: 512,
        })),
      ],
      { redactor: (value) => value },
    );
    fixtures.push(created);
    const found = await search(created, turn);
    expect(found.items).toHaveLength(13);
    expect(JSON.stringify(found.items)).toContain(VALUE);
    expect(turn.shortened).toBe(false);
  });

  it("keeps the turn unmarked where every passage is whole", async () => {
    const turn = createKnowledgeRetrievalTurn();
    const found = await search(await fixture(), turn);
    expect(found.nextStep).not.toContain("shortened to fit");
    expect(turn.shortened).toBe(false);
  });

  it("shortens long padded passages before it returns fewer of them", async () => {
    const padded = `Freigabecode Betriebsanweisung. ${"Wert          Stand          Ort          ".repeat(90)}`;
    const pods = Array.from({ length: 16 }, (_, index) => ({
      capsuleId: `cap-padded-${String(index)}`,
      text: `${padded} Nummer ${String(index)}.`,
      maxChunkTokens: 512,
    }));
    const f = await podFixture(pods, { redactor: (value) => value });
    fixtures.push(f);
    const found = await search(f);
    expect(found.items).toHaveLength(16);
  });

  it("says passages were shortened also when the model returned nothing", () => {
    const result = { answer: "", noEvidence: false, references: [], citations: [] };
    expect(
      enforcedNoEvidenceReason({ ...result, pack: undefined as never, passagesShortened: true }),
    ).toBe("passages-shortened");
    expect(enforcedNoEvidenceReason({ ...result, pack: undefined as never })).toBe("empty-answer");
  });
});
