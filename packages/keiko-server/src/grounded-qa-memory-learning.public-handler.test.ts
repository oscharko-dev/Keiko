import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import type { MemoryUserId } from "@oscharko-dev/keiko-contracts";
import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import {
  createDefaultChatCapability,
  parseGatewayConfig,
  type GatewayCallRequest,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { PROMPT_COMPACTION_SYSTEM } from "./chat-prompt-compaction.js";
import { CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE } from "./conversation-prompt.js";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { createInMemoryUiStore } from "./store/index.js";
import { createRunRegistry } from "./runs.js";
import { handleGroundedAsk } from "./grounded-qa.js";
import { disposeMemoryLearningRuntime, memoryLearningRuntime } from "./memory-learning.js";
import type { RouteContext } from "./routes.js";
import { mockRequest, mockResponse } from "./_support.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { withMemoryAllowed } from "./test-support/memory-on-store.js";

// A grounded prompt too long for the model is compacted before the answer: a model summary
// replaces the person's text in the answer prompt. Learning and recall must still read what the
// person wrote, never that summary, or a fact the person did not state could be learned as theirs.

const MODEL = "memory-learning-fixture";
const OWN_WORDS = "Ich arbeite für Tabellen immer mit Numbers.";
const SUMMARY = "Zusammenfassung des Modells: Ich nutze Excel für alle Tabellen.";
const MEMORY = "Numbers ist das Programm der Person.";
// Unrelated to the question: recall must choose by the person's words, not hand over everything.
const UNRELATED = "Der Hund der Person heißt Bello.";
// The person's words stand in the middle, where the compacted prompt keeps no original fragment.
const FILLER = "Bitte prüfe den Ordner gründlich und vollständig. ".repeat(300);
const CONTENT = `${FILLER}${OWN_WORDS} ${FILLER}Welche Dateien beschreiben den Ordner?`;
const cleanups: (() => void)[] = [];
afterEach(async () => {
  await setImmediate();
  vi.restoreAllMocks();
  resetServerLogger();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function response(content: string): NormalizedResponse {
  return {
    modelId: MODEL,
    content,
    toolCalls: [],
    structuredOutput: null,
    finishReason: "stop",
    usage: {
      requestId: "memory-learning-fixture",
      promptTokens: 30,
      completionTokens: 7,
      latencyMs: 1,
      costClass: "medium",
    },
  };
}

function systemOf(request: GatewayCallRequest): string {
  const system = request.messages.find((message) => message.role === "system")?.content;
  return typeof system === "string" ? system : "";
}

function isSalienceCall(request: GatewayCallRequest): boolean {
  return systemOf(request).startsWith("You extract the durable facts about the person");
}

function scriptedModel(calls: GatewayCallRequest[]): ModelPort {
  return {
    call: (request): Promise<NormalizedResponse> => {
      calls.push(request);
      if (systemOf(request) === PROMPT_COMPACTION_SYSTEM) return Promise.resolve(response(SUMMARY));
      if (isSalienceCall(request)) return Promise.resolve(response('{"items":[]}'));
      return Promise.resolve(response("Numbers passt dafür."));
    },
  };
}

function seedMemory(vault: MemoryVaultStore, id: string, body: string): void {
  const now = Date.now();
  vault.insertMemory({
    id: id as MemoryId,
    schemaVersion: "1",
    scope: { kind: "user", userId: "local-operator" as MemoryUserId },
    // A fact, not a preference: preferences reach every answer through the standing profile
    // (#4228), and this fixture proves retrieval by the question.
    type: "semantic-fact",
    body,
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: now,
      confidence: 1,
      sensitivity: "public",
    },
    validity: { validFrom: now },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: now,
    updatedAt: now,
  });
}

function fixture(calls: GatewayCallRequest[]): {
  readonly deps: UiHandlerDeps;
  readonly root: string;
  readonly chatId: string;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-grounded-memory-learning-")));
  const store = withMemoryAllowed(createInMemoryUiStore());
  const memoryDir = join(root, "memory");
  mkdirSync(memoryDir);
  const vault = createMemoryVault({ memoryDir, redactString: (text) => text });
  cleanups.push(() => {
    disposeMemoryLearningRuntime({ store });
    vault.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  seedMemory(vault, "memory-numbers", MEMORY);
  seedMemory(vault, "memory-dog", UNRELATED);
  store.createProject(root, "Grounded memory learning");
  const chat = store.createChat(root, "Grounded memory learning", MODEL);
  const workspaceRoot = join(root, "folder");
  mkdirSync(join(workspaceRoot, "src"), { recursive: true });
  store.updateChat(chat.id, {
    connectedScopes: [
      { kind: "directory", root: workspaceRoot, relativePaths: ["src"], connectedAtMs: 1 },
    ],
  });
  const config = parseGatewayConfig({
    providers: [
      { modelId: MODEL, baseUrl: "https://memory.example.invalid/v1", apiKey: "fixture" },
    ],
    capabilities: [{ ...createDefaultChatCapability(MODEL), contextWindow: 4_096 }],
  });
  const deps: UiHandlerDeps = {
    config,
    configPresent: true,
    env: { KEIKO_MEMORY: "on" },
    store,
    memoryVault: vault,
    redactor: buildRedactor({}, config),
    registry: createRunRegistry(),
    evidenceStore: createInMemoryEvidenceStore(),
    modelPortFactory: () => scriptedModel(calls),
  };
  return { root, chatId: chat.id, deps };
}

function groundedRoute(
  root: string,
  chatId: string,
  content: string,
  memory: { readonly enabled?: boolean; readonly surface?: "voice" } = {},
): RouteContext {
  return {
    correlationId: "grounded-memory-learning",
    req: mockRequest({
      body: JSON.stringify({
        chatId,
        content,
        memory: {
          enabled: true,
          ...memory,
          budgetTokens: 1200,
          mode: "governed-assist",
          context: {
            userId: "local-operator",
            workspaceId: root,
            projectId: root,
            conversationId: chatId,
          },
        },
      }),
    }),
    res: mockResponse().res,
    params: {},
    url: new URL("http://localhost/api/chats/messages/grounded"),
  };
}

function texts(requests: readonly GatewayCallRequest[], role: "user" | "system"): string {
  return requests
    .flatMap((request) => request.messages.filter((message) => message.role === role))
    .map((message) => (typeof message.content === "string" ? message.content : ""))
    .join("\n");
}

it("learns from the person's own words when a long grounded prompt was compacted", async () => {
  const calls: GatewayCallRequest[] = [];
  const { deps, root, chatId } = fixture(calls);
  const result = await handleGroundedAsk(groundedRoute(root, chatId, CONTENT), deps);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(calls.some((request) => systemOf(request) === PROMPT_COMPACTION_SYSTEM)).toBe(true);
  // Learning runs in a background pass after the turn, not in the turn's tail (#4213).
  await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
    "completed",
  );
  expect(calls.some((call) => isSalienceCall(call))).toBe(true);
  const learner = texts(
    calls.filter((call) => isSalienceCall(call)),
    "user",
  );
  expect(learner).toContain(OWN_WORDS);
  expect(learner).not.toContain(SUMMARY);
});

it("recalls memory for the person's own words when a long grounded prompt was compacted", async () => {
  const calls: GatewayCallRequest[] = [];
  const { deps, root, chatId } = fixture(calls);
  const result = await handleGroundedAsk(groundedRoute(root, chatId, CONTENT), deps);
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  const answering = calls.filter(
    (request) => systemOf(request) !== PROMPT_COMPACTION_SYSTEM && !isSalienceCall(request),
  );
  const prompt = `${texts(answering, "system")}\n${texts(answering, "user")}`;
  expect(prompt).toContain(MEMORY);
  expect(prompt).not.toContain(UNRELATED);
  // The answer itself still reads the compacted prompt, never the person's original long text.
  expect(texts(answering, "user")).toContain(SUMMARY);
  expect(prompt).not.toContain(OWN_WORDS);
  expect(JSON.stringify((result.body as { readonly memory?: unknown }).memory)).toContain(
    "memory-numbers",
  );
});

it.each([
  ["operator", "off"],
  ["invalid operator", "invalid"],
  ["person", undefined],
] as const)(
  "keeps memories out of grounded synthesis when %s disables recall",
  async (_, operator) => {
    const calls: GatewayCallRequest[] = [];
    const { deps, root, chatId } = fixture(calls);
    if (operator === undefined) deps.store.writeMemoryPersonSetting(false);
    const result = await handleGroundedAsk(groundedRoute(root, chatId, CONTENT), {
      ...deps,
      memoryOperatorSwitch: operator,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ memory: { context: { enabled: false, memories: [] } } });
    expect(`${texts(calls, "system")}\n${texts(calls, "user")}`).not.toContain(MEMORY);
  },
);

it.each([
  ["operator", "off"],
  ["invalid operator", "invalid"],
  ["person", undefined],
] as const)(
  "does not queue or learn the grounded turn when %s disables learning",
  async (_, operator) => {
    const calls: GatewayCallRequest[] = [];
    const { deps, root, chatId } = fixture(calls);
    if (operator === undefined) deps.store.writeMemoryPersonSetting(false);
    const switched = { ...deps, memoryOperatorSwitch: operator };
    expect((await handleGroundedAsk(groundedRoute(root, chatId, CONTENT), switched)).status).toBe(
      200,
    );
    expect(deps.store.memoryLearning?.hasPendingMarkedUser(chatId)).toBe(false);
    await memoryLearningRuntime(switched).runPass("inactivity", undefined);
    expect(calls.some((call) => isSalienceCall(call))).toBe(false);
  },
);

// #4698 review: Memory switched off while a grounded answer waits leaves the prepared memory out of
// the next provider attempt; the answer goes on without it and says so, never "send again".
it("sends a prepared grounded memory prompt without its memory after Memory is disabled", async () => {
  const calls: GatewayCallRequest[] = [];
  const { deps, root, chatId } = fixture(calls);
  const switched = vi.fn(() => {
    deps.store.writeMemoryPersonSetting(false);
  });
  const result = await handleGroundedAsk(groundedRoute(root, chatId, CONTENT), {
    ...deps,
    modelPortFactory: (modelId) => {
      const model = deps.modelPortFactory(modelId);
      if (model === undefined) return undefined;
      return {
        call: (request, signal): Promise<NormalizedResponse> => {
          if (JSON.stringify(request.messages).includes(MEMORY)) switched();
          // Stands in for the gateway's dispatch boundary of this attempt.
          const messages = request.refreshAttemptMessages?.(request.messages) ?? request.messages;
          request.attemptAdmission?.({ promptTokens: 200, maxOutputTokens: 100 });
          return model.call({ ...request, messages }, signal);
        },
      };
    },
  });
  expect(switched).toHaveBeenCalled();
  expect(result.status).toBe(200);
  expect(`${texts(calls, "system")}\n${texts(calls, "user")}`).not.toContain(MEMORY);
  expect(JSON.stringify(result.body)).not.toContain(MEMORY);
  expect(result.body).toMatchObject({ memory: { context: { enabled: false } } });
});

// #4698 review: a slow gateway resends a grounded answer's prompt on every outage retry. A memory
// the person forgets while the answer waits leaves the next attempt, and the answer still arrives.
it("leaves a memory forgotten while a grounded answer waits out of the next attempt", async () => {
  const calls: GatewayCallRequest[] = [];
  const { deps, root, chatId } = fixture(calls);
  const sent: string[] = [];
  const result = await handleGroundedAsk(groundedRoute(root, chatId, CONTENT), {
    ...deps,
    modelPortFactory: (modelId) => {
      const model = deps.modelPortFactory(modelId);
      if (model === undefined) return undefined;
      return {
        call: (request, signal): Promise<NormalizedResponse> => {
          const refresh = request.refreshAttemptMessages;
          if (refresh !== undefined && JSON.stringify(request.messages).includes(MEMORY)) {
            // Stands in for the gateway: two attempts, the person forgets in between.
            sent.push(JSON.stringify(refresh(request.messages)));
            deps.memoryVault?.updateMemory(
              "memory-numbers" as MemoryId,
              { status: "forgotten" },
              Date.now(),
            );
            const retried = refresh(request.messages);
            sent.push(JSON.stringify(retried));
            return model.call({ ...request, messages: retried }, signal);
          }
          return model.call(request, signal);
        },
      };
    },
  });
  expect(result.status).toBe(200);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toContain(MEMORY);
  expect(sent[1]).not.toContain(MEMORY);
  // The answer's disclosure follows what the later attempt could still send.
  expect(JSON.stringify(result.body)).not.toContain(MEMORY);
});

// PR #4568 review: compaction replaces the prompt with the model's summary, which no longer starts
// with the person's "Merke dir". The memory-off notice reads the person's own words, so a clear
// remember request with Chat memory off is still answered as not stored.
it("tells a compacted remember request with memory off that nothing was stored", async () => {
  const calls: GatewayCallRequest[] = [];
  const { deps, root, chatId } = fixture(calls);
  const content = `Merke dir: ${OWN_WORDS} ${FILLER}${FILLER}`;
  const result = await handleGroundedAsk(
    groundedRoute(root, chatId, content, { enabled: false }),
    deps,
  );
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  expect(calls.some((request) => systemOf(request) === PROMPT_COMPACTION_SYSTEM)).toBe(true);
  const answering = calls.filter(
    (request) => systemOf(request) !== PROMPT_COMPACTION_SYSTEM && !isSalienceCall(request),
  );
  expect(texts(answering, "user")).toContain(SUMMARY);
  expect(texts(answering, "user")).toContain(CONVERSATION_REMEMBER_MEMORY_OFF_NOTICE);
});

it.each([true, false])(
  "keeps the grounded Voice predecessor available only with consent (%s)",
  async (enabled) => {
    const calls: GatewayCallRequest[] = [];
    const { deps, root, chatId } = fixture(calls);
    const vault = deps.memoryVault;
    if (vault === undefined) throw new Error("memory vault missing");
    const predecessor = "Ich habe eine neue Regel für meine Berichte.";
    const followup = "Sie beginnen immer mit einer Zusammenfassung.";
    const unavailable = vi.spyOn(vault, "listMemoriesByScope").mockImplementationOnce(() => {
      throw new Error("synthetic retrieval failure");
    });
    const first = await handleGroundedAsk(
      groundedRoute(root, chatId, predecessor, { enabled, surface: "voice" }),
      deps,
    );
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    if (enabled) {
      expect(unavailable).toHaveBeenCalled();
      expect(first.body).not.toHaveProperty("memory");
    }
    unavailable.mockRestore();

    const second = await handleGroundedAsk(
      groundedRoute(root, chatId, followup, { surface: "voice" }),
      deps,
    );
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const pending = deps.store.memoryLearning?.listPending(chatId, 64);
    const stored = pending?.find((message) => message.role === "user");
    expect(stored?.mark).toEqual(
      enabled ? { surface: "voice", mode: "governed-assist", sourceSurface: "voice" } : undefined,
    );

    await expect(memoryLearningRuntime(deps).runPass("inactivity", undefined)).resolves.toBe(
      "completed",
    );
    const followupCall = calls
      .filter((call) => isSalienceCall(call))
      .find((call) => texts([call], "user").includes(followup));
    expect(followupCall).toBeDefined();
    if (followupCall === undefined) return;
    expect(texts([followupCall], "user").includes(predecessor)).toBe(enabled);
  },
);
