import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import type { GroundedAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import { splitOwnAssessment } from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import { createInMemoryEvidenceStore, loadEvidence } from "@oscharko-dev/keiko-evidence";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  openKnowledgeStore,
  resolveKnowledgeStorePath,
  updateCapsuleState,
} from "@oscharko-dev/keiko-local-knowledge";
import { seedCapsuleWithVectors } from "@oscharko-dev/keiko-local-knowledge/testing";
import {
  createDefaultChatCapability,
  parseGatewayConfig,
  type GatewayCallRequest,
} from "@oscharko-dev/keiko-model-gateway";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import {
  buildRedactor,
  buildUiHandlerDeps,
  currentConversationReady,
  type UiHandlerDeps,
} from "./deps.js";
import { readChatContextStatus } from "./chat-context-status.js";
import { handleGroundedAsk } from "./grounded-qa.js";
import { installKnowledgeChatCatalogRuntime } from "./knowledge-chat-catalog.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore } from "./store/index.js";
import { mockRequest, mockResponse } from "./_support.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectRegisteredActivityLogLine,
  formatActivityLogProofLine,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const MODEL = "general-knowledge-authority-proof";
const GENERAL =
  "<assessment>Compare the benefits and tradeoffs. This is general learned knowledge, without live verification.</assessment>";
const TOPOLOGIES = ["single", "plural", "pod", "hybrid"] as const;
type Topology = (typeof TOPOLOGIES)[number];
type ScriptedAnswer = string | ((request: GatewayCallRequest) => string);
const cleanups: (() => void)[] = [];

afterEach(() => {
  resetServerLogger();
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function scriptedModel(
  calls: GatewayCallRequest[],
  responses: readonly ScriptedAnswer[],
): ModelPort {
  let synthesisIndex = 0;
  return {
    call(request): ReturnType<ModelPort["call"]> {
      calls.push(request);
      const scripted = request.messages[0]?.content.startsWith("Rewrite broad retrieval questions")
        ? '{"queries":[]}'
        : (responses[synthesisIndex++] ?? responses.at(-1) ?? GENERAL);
      const content = typeof scripted === "string" ? scripted : scripted(request);
      return Promise.resolve({
        modelId: MODEL,
        content,
        toolCalls: [],
        structuredOutput: null,
        finishReason: "stop",
        usage: {
          requestId: "general-knowledge-proof",
          promptTokens: 1,
          completionTokens: 1,
          latencyMs: 1,
          costClass: "medium",
        },
      });
    },
  };
}

interface Fixture {
  readonly deps: UiHandlerDeps;
  readonly chatId: string;
  readonly calls: GatewayCallRequest[];
  readonly directory: string;
}

function seedFolders(directory: string, empty: boolean): readonly string[] {
  const roots = ["alpha", "beta"].map((name) => join(directory, name));
  for (const root of roots) {
    mkdirSync(join(root, "src"), { recursive: true });
    if (!empty) writeFileSync(join(root, "src/Feature.ts"), "export const Feature = true;\n");
  }
  return roots;
}

function synthesisWindow(size = 32768): number {
  return size;
}

async function fixture(
  topology: Topology,
  responses: readonly ScriptedAnswer[],
  options: {
    readonly disabled?: boolean;
    readonly empty?: boolean;
    readonly compact?: boolean;
    readonly window?: number;
    readonly pods?: number;
  } = {},
): Promise<Fixture> {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "keiko-general-authority-")));
  vi.stubEnv("KEIKO_STATE_DIR", join(directory, "state"));
  const config = parseGatewayConfig({
    providers: [
      { modelId: MODEL, baseUrl: "https://general.example.invalid/v1", apiKey: "fixture" },
    ],
    capabilities: [
      {
        ...createDefaultChatCapability(MODEL),
        contextWindow: options.compact ? 8192 : synthesisWindow(options.window),
        maxOutputTokens: 1024,
      },
    ],
    ...(options.disabled ? { groundedAnswers: { ownAssessment: "disabled" } } : {}),
  });
  const store = createInMemoryUiStore();
  cleanups.push(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const roots = seedFolders(directory, options.empty === true);
  const root = roots[0];
  if (root === undefined) throw new TypeError("Missing fixture root");
  store.createProject(root, "General knowledge authority");
  const chat = store.createChat(root, "General knowledge authority", MODEL);
  if (topology !== "pod")
    store.updateChat(chat.id, {
      connectedScopes: roots.slice(0, topology === "plural" ? 2 : 1).map((folder) => ({
        kind: "directory",
        root: folder,
        relativePaths: ["src"],
        connectedAtMs: 1,
      })),
    });
  const calls: GatewayCallRequest[] = [];
  const model = scriptedModel(calls, responses);
  const deps: UiHandlerDeps = {
    config,
    configPresent: true,
    env: {},
    uiDbPath: join(directory, "state/ui.db"),
    store,
    redactor: buildRedactor({}, config),
    registry: createRunRegistry(),
    evidenceStore: createInMemoryEvidenceStore(),
    modelPortFactory: () => model,
  };
  if (topology === "pod" || topology === "hybrid") await connectPod(deps, chat.id, options.pods);
  if (options.compact) seedLongHistory(deps, chat.id);
  return { deps, chatId: chat.id, calls, directory };
}

function seedLongHistory(deps: UiHandlerDeps, chatId: string): void {
  for (let index = 0; index < 80; index += 1)
    deps.store.createMessage({
      chatId,
      role: index % 2 === 0 ? "user" : "assistant",
      content:
        (index === 0 ? "Meet at the lilac bench. " : "") +
        "Discuss general engineering tradeoffs and preserve the selected source authority. ".repeat(
          40,
        ),
      timestamp: Date.now() - 100000 + index,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
}

async function connectPod(deps: UiHandlerDeps, chatId: string, count = 1): Promise<void> {
  const runtimeStateDir = dirname(deps.uiDbPath ?? "");
  const store = openKnowledgeStore({ dbPath: resolveKnowledgeStorePath({ runtimeStateDir }) });
  try {
    const localKnowledgeScopes = [];
    for (let index = 0; index < count; index += 1) {
      const id = String(index).padStart(2, "0");
      const pod = await seedCapsuleWithVectors(store, {
        displayName: `General knowledge authority ${id}`,
        ...(count === 1
          ? {}
          : {
              capsuleId: `cap-detail-${id}`,
              sourceId: `src-detail-${id}`,
              documentId: `doc-detail-${id}`,
              contentHash: id.repeat(32),
            }),
        text: "Feature is true. This source explains Feature.",
      });
      updateCapsuleState(store, pod.capsuleId, "ready");
      localKnowledgeScopes.push({
        kind: "capsule" as const,
        capsuleId: pod.capsuleId,
        connectedAtMs: 1,
      });
    }
    deps.store.updateChat(chatId, { localKnowledgeScopes });
  } finally {
    store.close();
  }
}

async function ask(setup: Fixture, content: string): Promise<GroundedAnswer> {
  const result = await handleGroundedAsk(
    {
      params: {},
      correlationId: "general-knowledge-public",
      url: new URL("http://localhost/api/chats/messages/grounded"),
      req: mockRequest({ body: JSON.stringify({ chatId: setup.chatId, content }) }),
      res: mockResponse().res,
    },
    setup.deps,
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body as GroundedAnswer;
}

it.each([8192, 32768, 128000])("fits fifteen Pods alongside long history at %i", async (window) => {
  const setup = await fixture("pod", ["Feature is true [1]."], { window, pods: 15 });
  seedLongHistory(setup.deps, setup.chatId);
  const answer = await ask(setup, "What does the source say about Feature?");
  const prompt =
    synthesisCalls(setup)
      .at(-1)
      ?.messages.map((message) => message.content)
      .join("\n") ?? "";
  expect(answer.groundingKind).toBe("hybrid");
  const usage = answer.promptContext;
  if (usage?.inputBudgetTokens === undefined) throw new Error("Missing dispatched prompt budget");
  expect(usage.sentReferenceCount).toBe(16);
  expect(prompt.includes("Discuss general engineering")).toBe(true);
  expect(usage.estimatedPromptTokens).toBeLessThanOrEqual(usage.inputBudgetTokens);
  if (window === 128000) expect(prompt.includes("Meet at the lilac bench.")).toBe(true);
  const status = readChatContextStatus(setup.deps, setup.chatId, MODEL);
  expect(status.lastRequest?.promptTokens).toBe(usage.promptTokens);
  expect(status.knowledgeSources?.tokens).toBe(usage.sourceTokens);
  expect(status.compaction).toBeUndefined();
  expect(setup.deps.store.readChatContinuityCheckpoint(setup.chatId)).toBeUndefined();
  const records = setup.deps.evidenceStore
    .list()
    .filter((id) => id.startsWith("chat-"))
    .flatMap((id) => loadEvidence(setup.deps.evidenceStore, id)?.compaction ?? []);
  expect(records.every((record) => record.conversationCoverage === undefined)).toBe(true);
  expect(records.length > 0).toBe(window !== 128000);
  setup.deps.store.updateChat(setup.chatId, { localKnowledgeScopes: [], connectedScopes: [] });
  const plain = readChatContextStatus(setup.deps, setup.chatId, MODEL);
  expect(plain.knowledgeSources).toBeUndefined();
  expect(plain.compaction).toBeUndefined();
  if (window === 128000) expect(plain.pendingCompaction).toBeUndefined();
});

function synthesisCalls(setup: Fixture): readonly GatewayCallRequest[] {
  return setup.calls.filter(
    (request) => !request.messages[0]?.content.startsWith("Rewrite broad retrieval questions"),
  );
}

function sourceCitationCount(answer: GroundedAnswer): number {
  return (
    answer.citations.length +
    (answer.groundingKind === "hybrid" ? answer.knowledgeCitations.length : 0)
  );
}

function sourcedFolderResponse(topology: Topology): ScriptedAnswer {
  return (request): string => {
    const messages = request.messages.map((message) => message.content).join("\n");
    const hybridMarker = /\[(\d+)\] ### Folder source:/u.exec(messages)?.[1];
    if (topology === "hybrid" && hybridMarker === undefined)
      throw new TypeError("Missing actual sent folder marker");
    const marker =
      topology === "hybrid"
        ? `[${hybridMarker ?? ""}]`
        : topology === "plural"
          ? "[source:1|src/Feature.ts:1]"
          : "[src/Feature.ts:1]";
    return `Feature is false ${marker}.`;
  };
}

function assertAssessmentOnly(answer: GroundedAnswer): void {
  expect(splitOwnAssessment(answer.content).assessment).toContain("Compare the benefits");
  expect(sourceCitationCount(answer)).toBe(0);
  if (answer.groundingKind === "connected-context" || answer.groundingKind === "hybrid")
    expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(false);
  expect(
    answer.uncertainty.some(
      (marker) => marker.kind === "no-evidence" || marker.kind === "low-confidence-selection",
    ),
  ).toBe(false);
}

function persistedEvidence(setup: Fixture): {
  readonly text: string;
  readonly records: readonly Record<string, unknown>[];
  readonly analysis: ReturnType<typeof analyzeLogText>;
} {
  const text = readPersistedActivityLog(join(setup.directory, "state"));
  const records = text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const record = JSON.parse(line) as Record<string, unknown>;
      return expectRegisteredActivityLogLine(String(record.op), line);
    });
  expect(text).not.toContain("Compare the benefits");
  expect(text).not.toContain("src/Feature.ts");
  const analysis = analyzeLogText(text);
  expect(analysis.evidence.classification).toBe("supported");
  return { text, records, analysis };
}

function usePersistedEvidence(): void {
  vi.stubEnv("KEIKO_LOG_LEVEL", "debug");
  resetServerLogger();
}

describe("accepted assessment authority reaches the persisted support analyzer", () => {
  it("suppresses only incidental selection misses for a final learned-knowledge answer", async () => {
    const setup = await fixture("single", [GENERAL], { empty: true });
    usePersistedEvidence();
    assertAssessmentOnly(await ask(setup, "What causes oscillation?"));
    const { text, records, analysis } = persistedEvidence(setup);
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "search.connected-context.completed",
        selectedFileCount: 0,
        retrievalIntent: "targeted-code-search",
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "search.answer.assessed",
        phase: "accepted-final",
        outcome: "assessment-only",
        sourceBackedChars: 0,
      }),
    );
    expect(analysis.findings ?? []).toEqual([]);
    const partial = text
      .split("\n")
      .filter((line) => !line.includes('"phase":"accepted-final"'))
      .join("\n");
    expect(analyzeLogText(partial).findings).toContainEqual(
      expect.objectContaining({ reason: "semantic-unavailable-with-miss" }),
    );
    expect(synthesisCalls(setup)).toHaveLength(1);
  });

  it("retains an actual selection miss when an assessment-only repair changes source content", async () => {
    const source = "The workspace guarantees every requested option.";
    const setup = await fixture("single", [source, GENERAL]);
    usePersistedEvidence();
    const answer = await ask(setup, "Explain src/Feature.ts and src/Missing.ts");
    expect(answer.content).toBe(source);
    const { records, analysis } = persistedEvidence(setup);
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "search.connected-context.answer-details",
        citationRepairDisposition: "rejected-content-changed",
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "search.answer.assessed",
        phase: "accepted-final",
        outcome: "none",
      }),
    );
    expect(analysis.findings).toContainEqual(
      expect.objectContaining({ kind: "retrieval-miss", reason: "explicit-path-rejected" }),
    );
    expect(synthesisCalls(setup)).toHaveLength(2);
  });

  it("retains the real unread source gap after an assessment-only second pass", async () => {
    const setup = await fixture("single", [
      "I need more evidence.\nMissing evidence: [src/Companion.ts]",
      GENERAL,
    ]);
    writeFileSync(join(setup.directory, "alpha/src/Companion.ts"), "42;\n");
    usePersistedEvidence();
    const answer = await ask(setup, "Explain src/Feature.ts");
    expect(splitOwnAssessment(answer.content).assessment).toContain("Compare the benefits");
    const { records, analysis } = persistedEvidence(setup);
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "search.connected-context.answer-details",
        followUpPassCount: 1,
        followUpOutcome: "still-insufficient",
      }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        op: "search.citations.reconciled",
        followUpPass: 0,
        declaredUnreadInScopeCount: 1,
      }),
    );
    for (const reason of ["declared-unread-in-scope", "follow-up-still-insufficient"])
      expect(analysis.findings).toContainEqual(
        expect.objectContaining({ kind: "retrieval-miss", reason }),
      );
    expect(synthesisCalls(setup)).toHaveLength(2);
  });
});

describe("learned knowledge uses the existing assessment authority across connected sources", () => {
  it.each(["plural", "hybrid"] as const)(
    "binds final accepted assessment evidence to each actual retrieved folder in %s",
    async (topology) => {
      const setup = await fixture(topology, [GENERAL]);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      assertAssessmentOnly(await ask(setup, "How should a team compare alternatives?"));
      const accepted = sink.events.filter(
        (event) => event.op === "search.answer.assessed" && event.extra?.phase === "accepted-final",
      );
      expect(accepted).toHaveLength(topology === "plural" ? 2 : 1);
      const retrieved = new Set(
        sink.events
          .filter((event) => event.op.startsWith("search.connected-context."))
          .map((event) => event.extra?.scopeIdentitySha256),
      );
      for (const event of accepted) {
        expect(event.extra).toMatchObject({
          policy: "allowed",
          outcome: "assessment-only",
          sourceBackedChars: 0,
        });
        expect(event.extra?.queryIdentitySha256).toMatch(/^[a-f0-9]{64}$/u);
        expect(retrieved.has(event.extra?.scopeIdentitySha256)).toBe(true);
        const line = formatActivityLogProofLine(event);
        expect(line).toContain("accepted-final");
        expect(line).not.toContain("Compare the benefits");
        expect(line).not.toContain("src/Feature.ts");
      }
    },
  );
  it.each(TOPOLOGIES)(
    "permits general learned knowledge in %s without another synthesis call",
    async (topology) => {
      const setup = await fixture(topology, [GENERAL]);
      const answer = await ask(setup, "How should a team compare alternatives?");
      assertAssessmentOnly(answer);
      expect(synthesisCalls(setup)).toHaveLength(1);
      expect(synthesisCalls(setup)[0]?.messages[0]?.content).toContain("general explanations");
      expect(synthesisCalls(setup)[0]?.messages[0]?.content).toContain("live verification");
    },
  );

  it.each(["single", "plural", "hybrid"] as const)(
    "allows a zero-folder-evidence general answer in %s",
    async (topology) => {
      const setup = await fixture(topology, [GENERAL], { empty: true });
      const answer = await ask(setup, "Wie kann ein Team Alternativen vergleichen?");
      assertAssessmentOnly(answer);
      expect(synthesisCalls(setup)).toHaveLength(1);
      if (answer.groundingKind === "connected-context")
        expect(answer.contextPack.filesInPrompt).toBe(0);
      if (answer.groundingKind === "hybrid")
        expect(answer.contextPack.folder.filesInPrompt).toBe(0);
    },
  );

  it.each(TOPOLOGIES)(
    "neutralizes model-authored assessment when the operator disables it in %s",
    async (topology) => {
      const setup = await fixture(topology, [GENERAL], { disabled: true });
      const answer = await ask(setup, "Explain src/Feature.ts");
      expect(splitOwnAssessment(answer.content).assessment).toBeUndefined();
      expect(answer.content).not.toContain("Compare the benefits");
      expect(synthesisCalls(setup).length).toBeLessThanOrEqual(1);
      expect(synthesisCalls(setup)[0]?.messages[0]?.content ?? "").not.toContain(
        "general explanations",
      );
    },
  );

  it.each(["plural", "hybrid"] as const)(
    "keeps a mixed source claim cited and the assessment separate in %s",
    async (topology) => {
      const citation = topology === "plural" ? "[source:1|src/Feature.ts:1]" : "[1]";
      const setup = await fixture(topology, [`Feature is true ${citation}.\n\n${GENERAL}`]);
      const answer = await ask(setup, "Explain src/Feature.ts and discuss general tradeoffs.");
      expect(sourceCitationCount(answer)).toBeGreaterThan(0);
      expect(splitOwnAssessment(answer.content).assessment).toContain("Compare the benefits");
      expect(synthesisCalls(setup)).toHaveLength(1);
    },
  );

  it.each(["single", "plural", "hybrid"] as const)(
    "persists a pure clarification without an uncited warning or repair in %s",
    async (topology) => {
      const clarification = "Which function do you mean?";
      const setup = await fixture(topology, [clarification]);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const answer = await ask(setup, "Explain src/Feature.ts");
      if (answer.groundingKind !== "connected-context" && answer.groundingKind !== "hybrid")
        throw new TypeError("Expected folder evidence authority");
      expect(answer.content).toBe(clarification);
      expect(answer.answerKind).toBe("clarification");
      expect(sourceCitationCount(answer)).toBe(0);
      expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(false);
      expect(synthesisCalls(setup)).toHaveLength(1);
      expect(setup.deps.store.listMessages(setup.chatId).at(-1)?.groundedAnswer).toEqual(answer);
      const details = sink.events.filter(
        (event) => event.op === "search.connected-context.answer-details",
      );
      expect(details).not.toHaveLength(0);
      for (const event of details)
        expect(event.extra).toMatchObject({
          answerKind: "clarification",
          citationRepairDisposition: "not-needed",
        });
    },
  );

  it.each(["plural", "hybrid"] as const)(
    "retains the citation requirement for an unsupported source claim in %s",
    async (topology) => {
      const setup = await fixture(topology, [`Feature is false.\n\n${GENERAL}`]);
      const answer = await ask(setup, "Explain src/Feature.ts");
      expect(synthesisCalls(setup)).toHaveLength(2);
      if (answer.groundingKind !== "connected-context" && answer.groundingKind !== "hybrid")
        throw new TypeError("Expected folder evidence authority");
      expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(true);
      expect(sourceCitationCount(answer)).toBe(0);
    },
  );
  it.each(["single", "plural", "hybrid"] as const)(
    "keeps a disabled zero-source scope closed in %s",
    async (topology) => {
      const setup = await fixture(topology, [GENERAL], { disabled: true, empty: true });
      const answer = await ask(setup, "Danke");
      expect(synthesisCalls(setup)).toHaveLength(0);
      expect(splitOwnAssessment(answer.content).assessment).toBeUndefined();
    },
  );

  it.each(TOPOLOGIES)("supports ordinary short conversation in %s", async (topology) => {
    const setup = await fixture(topology, [GENERAL]);
    assertAssessmentOnly(await ask(setup, "Danke"));
    expect(synthesisCalls(setup)).toHaveLength(1);
  });

  it.each(["plural", "hybrid"] as const)(
    "supports actual no-anchor conversation without inventing a ready plan in %s",
    async (topology) => {
      const setup = await fixture(topology, [GENERAL]);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      assertAssessmentOnly(await ask(setup, "?"));
      expect(synthesisCalls(setup)).toHaveLength(1);
      const retrievals = sink.events.filter(
        (event) => event.op === "search.connected-context.completed",
      );
      expect(retrievals).toHaveLength(topology === "plural" ? 2 : 1);
      for (const event of retrievals)
        expect(event.extra).toMatchObject({
          retrievalIntent: "clarification-needed",
          retrievalAnchorCount: 0,
          plannedRingCount: 0,
          usageSearchCalls: 0,
          usageFilesRead: 0,
        });
    },
  );

  it.each(TOPOLOGIES)(
    "preserves source → general → source authority through actual history compaction in %s",
    async (topology) => {
      const citation =
        topology === "single"
          ? "[src/Feature.ts:1]"
          : topology === "plural"
            ? "[source:1|src/Feature.ts:1]"
            : "[1]";
      const sourced = `Feature is true ${citation}.`;
      const setup = await fixture(topology, [sourced, GENERAL, sourced], { compact: true });
      const first = await ask(setup, "Explain Feature in src/Feature.ts");
      expect(sourceCitationCount(first)).toBeGreaterThan(0);
      assertAssessmentOnly(await ask(setup, "Wie kann ein Team Alternativen vergleichen?"));
      const final = await ask(setup, "Explain Feature in src/Feature.ts again");
      expect(sourceCitationCount(final)).toBeGreaterThan(0);
      expect(synthesisCalls(setup)).toHaveLength(3);
      expect(
        setup.deps.store
          .listMessages(setup.chatId, 100)
          .some(
            (message) => message.role === "assistant" && message.content.includes("<assessment>"),
          ),
      ).toBe(true);
      const contextEvidence = setup.deps.evidenceStore
        .list()
        .filter((id) => id.startsWith("chat-"));
      expect(
        contextEvidence.some(
          (id) => (loadEvidence(setup.deps.evidenceStore, id)?.compaction?.length ?? 0) > 0,
        ),
      ).toBe(true);
    },
  );
  it.each(["single", "plural", "hybrid"] as const)(
    "keeps a suggested path as an untrusted hint until a human requests its source in %s",
    async (topology) => {
      const suggestion =
        "<assessment>Compare the benefits and tradeoffs. A proposed example could use src/Feature.ts.</assessment>";
      const setup = await fixture(
        topology,
        [suggestion, GENERAL, sourcedFolderResponse(topology)],
        { compact: true },
      );
      assertAssessmentOnly(await ask(setup, "How should a team compare alternatives?"));
      assertAssessmentOnly(await ask(setup, "Please expand these general tradeoffs."));
      for (const name of ["alpha", "beta"])
        writeFileSync(
          join(setup.directory, name, "src/Feature.ts"),
          "export const Feature = false;\n",
        );
      const answer = await ask(setup, "Explain the suggested src/Feature.ts file now.");
      if (answer.groundingKind === "local-knowledge")
        throw new TypeError("Expected connected folder answer");
      expect(answer.citations.some((citation) => citation.scopePath === "src/Feature.ts")).toBe(
        true,
      );
      expect(synthesisCalls(setup)).toHaveLength(3);
      const finalPrompt =
        synthesisCalls(setup)
          .at(-1)
          ?.messages.map((message) => message.content)
          .join("\n") ?? "";
      expect(finalPrompt).toContain("export const Feature = false;");
      expect(splitOwnAssessment(answer.content).assessment).toBeUndefined();
    },
  );
});

function trueFolderResponse(topology: Topology): ScriptedAnswer {
  const cited = sourcedFolderResponse(topology);
  return (request): string => {
    const content = typeof cited === "string" ? cited : cited(request);
    return content.replace("Feature is false", "Feature is true");
  };
}

function withReadinessOwner(setup: Fixture): { setup: Fixture; owner: UiHandlerDeps } {
  const owner = buildUiHandlerDeps({
    configPath: join(setup.directory, "readiness/gateway.json"),
    evidenceDir: join(setup.directory, "readiness/evidence"),
    uiDbPath: join(setup.directory, "readiness/ui.db"),
    env: {},
  });
  const holder = owner.gatewayConfig;
  if (holder === undefined || setup.deps.config === undefined)
    throw new TypeError("Missing canonical readiness holder");
  holder.set(setup.deps.config, true);
  return { setup: { ...setup, deps: { ...setup.deps, gatewayConfig: holder } }, owner };
}

function recordReadiness(setup: Fixture, ready: boolean): void {
  const holder = setup.deps.gatewayConfig;
  if (holder === undefined) throw new TypeError("Missing canonical readiness holder");
  holder.recordVerifiedCapability(
    MODEL,
    { conversationReady: ready },
    new Date().toISOString(),
    holder.generation(),
  );
}

describe("an admitted source answer retains its bounded citation repair", () => {
  it.each(["single", "plural", "hybrid"] as const)(
    "completes one repair after a successful first synthesis exceeds five minutes in %s",
    async (topology) => {
      const startedAt = Date.now();
      const setup = await fixture(topology, [
        (): string => {
          vi.setSystemTime(startedAt + 300_001);
          return "Feature is true.";
        },
        trueFolderResponse(topology),
      ]);
      const admitted = withReadinessOwner(setup);
      try {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(startedAt);
        recordReadiness(admitted.setup, true);
        const generation = admitted.setup.deps.gatewayConfig?.generation();
        expect(generation).toBeDefined();
        expect(currentConversationReady(admitted.setup.deps, MODEL)).toBe(true);
        const answer = await ask(admitted.setup, "Explain src/Feature.ts");
        if (answer.groundingKind === "local-knowledge")
          throw new TypeError("Expected connected source answer");
        expect(Date.now() - startedAt).toBe(300_001);
        expect(admitted.setup.deps.gatewayConfig?.generation()).toBe(generation);
        expect(currentConversationReady(admitted.setup.deps, MODEL)).toBe(true);
        expect(synthesisCalls(admitted.setup)).toHaveLength(2);
        expect(answer.content.replace(/\s*\[[^\]]+\]/gu, "").trim()).toBe("Feature is true.");
        expect(sourceCitationCount(answer)).toBe(1);
        expect(answer.citationBehaviour).toBe("cites-after-repair");
        expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(false);
        expect(admitted.setup.deps.store.listMessages(setup.chatId).at(-1)?.groundedAnswer).toEqual(
          answer,
        );
      } finally {
        vi.useRealTimers();
        await admitted.owner.dispose?.();
      }
    },
  );

  it("refuses repair after an explicit not-ready observation without charging another dispatch", async () => {
    const setup = await fixture("single", [
      (): string => {
        recordReadiness(admitted.setup, false);
        return "Feature is true.";
      },
    ]);
    const admitted = withReadinessOwner(setup);
    const current = admitted.setup;
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      recordReadiness(current, true);
      expect(currentConversationReady(current.deps, MODEL)).toBe(true);
      const answer = await ask(current, "Explain src/Feature.ts");
      expect(currentConversationReady(current.deps, MODEL)).toBe(false);
      expect(synthesisCalls(current)).toHaveLength(1);
      expect(answer.content).toBe("Feature is true.");
      expect(answer.groundingKind).toBe("connected-context");
      if (answer.groundingKind !== "connected-context")
        throw new TypeError("Missing folder answer");
      const first = synthesisCalls(current)[0];
      if (first === undefined) throw new TypeError("Missing successful synthesis request");
      expect(answer.contextPack.usage.modelInputTokens).toBe(countGatewayPromptTokens(first));
      expect(answer.contextPack.usage.modelOutputTokens).toBe(1);
      expect(answer.uncertainty.some((marker) => marker.kind === "uncited-answer")).toBe(true);
      expect(current.deps.store.listMessages(setup.chatId).at(-1)?.groundedAnswer).toEqual(answer);
      const details = sink.events.find(
        (event) => event.op === "search.connected-context.answer-details",
      );
      expect(details).toBeDefined();
      expect(details?.extra).toMatchObject({
        synthesisCallCount: 1,
        completedSynthesisCallCount: 1,
        synthesisReservedOutputTokens: 0,
      });
    } finally {
      await admitted.owner.dispose?.();
    }
  });
});

it("answers a Pod question in plain text with a model that has no verified tool calling", async () => {
  const setup = await fixture("pod", ["Feature is true [1]."]);
  const deps = installKnowledgeChatCatalogRuntime(setup.deps, {
    primary: createBufferedServerLogSink(),
    diagnostics: { record: () => undefined },
  });
  const sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "info" }));

  const answer = await ask({ ...setup, deps }, "Is Feature true?");

  expect(answer.content).toContain("Feature is true");
  expect(sourceCitationCount(answer)).toBe(1);
  expect(synthesisCalls(setup).every((request) => request.toolCatalog === undefined)).toBe(true);
  const admission = sink.events.find(
    (event) =>
      event.op === "gateway.conversation.admission" &&
      event.extra?.disposition === "allowed-without-tools",
  );
  expect(admission).toMatchObject({
    correlationId: "general-knowledge-public",
    extra: { reason: "unverified" },
  });
});
