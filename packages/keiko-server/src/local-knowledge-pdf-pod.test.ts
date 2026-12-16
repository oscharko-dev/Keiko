// The Knowledge Pod path for PDF files (#4757): index real PDF files of a folder, connect the Pod
// to a Chat, and ask. A Pod whose files cannot be read says which file and why.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";
import type { GroundedAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  addSourceToCapsule,
  createCapsule,
  createDefaultParserRegistry,
  openKnowledgeStore,
  resolveKnowledgeStorePath,
  runIndexingJob,
} from "@oscharko-dev/keiko-local-knowledge";
import { scriptedAdapter } from "@oscharko-dev/keiko-local-knowledge/testing";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type { UiHandlerDeps } from "./deps.js";
import { handleLocalKnowledgeGroundedAsk } from "./local-knowledge-grounded-qa.js";
import { createRunRegistry } from "./runs.js";
import { createInMemoryUiStore, type UiStore } from "./store/index.js";
import { scannedPdf, textPdf } from "../../../tests/support/text-pdf.js";

type PodAnswer = Extract<GroundedAnswer, { readonly groundingKind: "local-knowledge" }>;
type GatewayConfig = NonNullable<UiHandlerDeps["config"]>;

// The identity `scriptedAdapter` answers with when none is given.
const EMBEDDING = {
  provider: "openai",
  modelId: "text-embedding-3-small",
  vectorDimensions: 1536,
  vectorMetric: "cosine",
} as const;
const CAPSULE = "cap-pdf-pod" as KnowledgeCapsuleId;

let stateDir = "";
let folder = "";
let store: UiStore;
let prompts: string[] = [];

beforeEach(() => {
  stateDir = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-pdf-pod-")));
  folder = join(stateDir, "folder");
  mkdirSync(folder);
  store = createInMemoryUiStore();
  prompts = [];
});

afterEach(() => {
  store.close();
  rmSync(stateDir, { recursive: true, force: true });
});

function put(name: string, content: string | Uint8Array): void {
  writeFileSync(join(folder, name), content);
}

async function indexFolder(): Promise<readonly string[]> {
  const knowledge = openKnowledgeStore({
    dbPath: resolveKnowledgeStorePath({ runtimeStateDir: stateDir }),
  });
  try {
    createCapsule(knowledge, {
      id: CAPSULE,
      displayName: "PDF Pod",
      tags: [],
      retrievalEffort: "default",
      outputMode: "answers",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: EMBEDDING,
      lifecycleState: "draft",
      storageReference: "server/pdf-pod",
    });
    addSourceToCapsule(knowledge, CAPSULE, {
      id: "src-pdf-pod" as KnowledgeSourceId,
      displayName: "Folder",
      tags: [],
      scope: { kind: "folder", rootPath: folder, recursive: true },
    });
    const job = runIndexingJob({
      capsuleId: CAPSULE,
      parserRegistry: createDefaultParserRegistry(),
      workspaceFs: nodeWorkspaceFs,
      embeddingAdapter: scriptedAdapter(),
      store: knowledge,
    });
    const kinds: string[] = [];
    for await (const event of job) kinds.push(event.kind);
    return kinds;
  } finally {
    knowledge.close();
  }
}

function capability(id: string, kind: "chat" | "embedding"): Readonly<Record<string, unknown>> {
  return {
    id,
    kind,
    contextWindow: 64_000,
    maxOutputTokens: kind === "chat" ? 4_096 : 0,
    toolCalling: false,
    structuredOutput: false,
    streaming: false,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: false,
    costClass: "low",
    latencyClass: "standard",
    throughputHint: "test",
    preferredUseCases: [],
    knownLimitations: [],
  };
}

function gatewayConfig(): GatewayConfig {
  const ids = ["chat-model", EMBEDDING.modelId];
  return {
    providers: ids.map((modelId) => ({
      modelId,
      baseUrl: "https://provider.example/v1",
      apiKey: "test-api-key-1234567890",
      timeoutMs: 30_000,
      maxRetries: 0,
      retryBaseDelayMs: 500,
    })),
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [capability("chat-model", "chat"), capability(EMBEDDING.modelId, "embedding")],
  } as unknown as GatewayConfig;
}

const model: ModelPort = {
  call: (request) => {
    prompts.push(request.messages.map((message) => message.content).join("\n"));
    const rewrites = request.messages[0]?.content.includes("Rewrite broad") === true;
    return Promise.resolve({
      modelId: "chat-model",
      content: rewrites ? '{"queries":["pressure"]}' : "The pressure is 7.3 bar [1].",
      finishReason: "stop" as const,
      toolCalls: [],
      structuredOutput: null,
      usage: {
        requestId: "pdf-pod",
        promptTokens: 1,
        completionTokens: 1,
        latencyMs: 1,
        costClass: "low" as const,
      },
    });
  },
};

async function ask(content: string): Promise<PodAnswer> {
  const project = store.createProject(stateDir, "pdf-pod-project");
  const created = store.createChat(project.path, "PDF Pod", "chat-model");
  const chat = store.updateChat(created.id, {
    localKnowledgeScope: { kind: "capsule", capsuleId: CAPSULE, connectedAtMs: 1 },
  });
  const deps: UiHandlerDeps = {
    config: gatewayConfig(),
    configPresent: true,
    evidenceStore: {
      put: () => "",
      list: () => [],
      get: () => undefined,
      delete: () => undefined,
    },
    env: {},
    redactor: (value: unknown): unknown => value,
    registry: createRunRegistry(),
    modelPortFactory: () => model,
    store,
    uiDbPath: join(stateDir, "keiko-ui.db"),
    localKnowledgeEmbeddingRequest: scriptedAdapter().request,
  };
  const result = await handleLocalKnowledgeGroundedAsk(
    chat,
    { chatId: chat.id, content, modelId: "chat-model" },
    deps,
    new AbortController().signal,
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body as PodAnswer;
}

describe("a Knowledge Pod of PDF files (#4757)", () => {
  it("answers from the PDF and cites it, although a neighbour cannot be read", async () => {
    put("handbook.pdf", textPdf([["Manual Northwind pump"], ["The pressure is 7.3 bar."]]));
    put("scan.pdf", scannedPdf());
    expect(await indexFolder()).toContain("job-completed");
    const answer = await ask("What is the pressure of the pump?");
    expect(prompts.some((prompt) => prompt.includes("The pressure is 7.3 bar."))).toBe(true);
    expect(answer.citations).toHaveLength(1);
    expect(JSON.stringify(answer.citations)).toContain("handbook.pdf");
  });

  it.each([
    ["Fasse mir die PDF-Dateien zusammen.", "- broken.pdf: Die Datei ist beschädigt."],
    ["Summarize the PDF files.", "- broken.pdf: The file is damaged."],
  ])("names the file and the reason when no PDF can be read: %s", async (question, line) => {
    put("broken.pdf", "%PDF-1.4\nno objects\n%%EOF\n");
    await indexFolder();
    const answer = await ask(question);
    expect(answer.content).toContain(line);
    expect(answer.citations).toEqual([]);
    expect(prompts).toEqual([]);
  });
});
