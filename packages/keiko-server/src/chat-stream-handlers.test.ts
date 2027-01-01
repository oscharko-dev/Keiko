import { seedRecallHistory } from "./test-support/recallHistory.js";
import type { ChatMessage } from "./store/index.js";
import {
  chatCutAnswerReason,
  chatTurnEndAnswerFingerprint,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import * as promptBudget from "./chat-prompt-budget.js";
import {
  DEFAULT_PARALLEL_SESSION_LIMIT,
  PARALLEL_SESSION_LIMIT_ENV,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { initializeConfiguredConversationReadiness } from "./gateway-readiness.js";
import { handleUpdateChat } from "./store-handlers.js";
import { runSerializedChatTurn } from "./chat-turn-serializer.js";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
// Behavioural tests for the desktop chat SSE streaming handler (#152). The regression these guard:
// the streamed prompt previously built the gateway messages BEFORE persisting the current user turn,
// so prompt assembly omitted it — a fresh chat sent `[system]`
// only (the model hallucinated) and a history chat ended on an `assistant` turn (some providers
// reject it 400). The fix mirrors the buffered persistModelChatTurn ordering: persist the user turn
// BEFORE building the prompt. These tests are mutation-robust — each fails on the pre-fix code.
//
// The handler is driven directly (not over HTTP) so the cancel path is deterministic with no timers:
// `req` is a node Readable carrying the JSON body (satisfying readBody's data/end events) that also
// emits "aborted"; `res` captures writeHead/write/end. The fake ModelPort records the prompt it was
// streamed and yields a `delta` then a `done` chunk.

import { mkdirSync, mkdtempSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Readable } from "node:stream";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  handleSendDesktopChatStream,
  MAX_ACTIVE_CHAT_STREAMS_ENV,
  maxActiveChatStreams,
  _resetActiveChatStreamsForTests,
} from "./chat-stream-handlers.js";
import {
  handleRegenerateDesktopChat,
  handleSendDesktopChat,
  buildGatewayAssembly,
  captureGatewayTurnSnapshot,
} from "./chat-handlers.js";
import {
  canonicalChatTurnGroundingScopeIdentity,
  canonicalChatTurnIdentityContent,
  canonicalChatTurnMemorySemantics,
} from "./chat-turn-identity.js";
import type { ConversationMemoryRuntimeContext } from "./memory-conversation-context.js";
import { CONVERSATION_MEMORY_OFF_NOTICE } from "./memory-turn-enablement.js";
import { composeDiscussionDirectiveBlock } from "./discussion-prompt.js";
import { STREAMING, type HandlerOutcome, type RouteContext } from "./routes.js";
import { QUEUED_STREAM_OPEN_MS } from "./chat-stream-queue.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "./index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import {
  bindRequestStreamAuthority,
  endSseStreamIfAuthorityEnded,
  SSE_STALLED_READER_TIMEOUT_MS,
} from "./sse-write.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import type { RuntimeGatewayConfig } from "./deps.js";
import { openNodeUiDatabase, buildUiStoreOverDatabase } from "./store/db.js";
import { createInMemoryUiStore, createNodeUiStore, type UiStore } from "./store/index.js";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import type {
  GatewayCallRequest,
  GatewayConfig,
  GatewayRequest,
  GatewayStreamChunk,
  NormalizedResponse,
  OpenAIEmbeddingOutcome,
  OpenAIEmbeddingRequest,
} from "@oscharko-dev/keiko-model-gateway";
import {
  Gateway,
  createDefaultChatCapability,
  parseGatewayConfig,
} from "@oscharko-dev/keiko-model-gateway";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { PROMPT_COMPACTION_SYSTEM } from "./chat-prompt-compaction.js";
import { deferred } from "./_support.js";
import type {
  Chat,
  ConversationMemoryRequestWire,
  MemoryId,
  MemoryRecord,
  MemoryScope,
  MemoryUserId,
} from "@oscharko-dev/keiko-contracts";
import type { ConversationId, ProjectId, WorkspaceId } from "@oscharko-dev/keiko-contracts/memory";
import type { GroundedAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import { UNVERIFIED_GATEWAY } from "@oscharko-dev/keiko-contracts/runtime/gateway-verification";
import {
  GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  initializeGitChangeDescriptionFixture,
} from "./gitChangeChatTestSupport.js";
import { modelIdEvidence } from "./observability/model-id-evidence.js";
import { currentContextProfileForModel, currentConversationReady } from "./deps.js";
import { deriveContextProfile } from "@oscharko-dev/keiko-contracts/runtime/context-engineering";
import { selectGatewayPromptAssembly } from "./chat-prompt-budget.js";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { compactChatContext } from "./chat-context-status.js";
import { configuredEmbeddingProviders } from "./local-knowledge-handlers.js";
import { memoryEmbeddingProviderIdentity } from "./memory-embedding.js";
import {
  CancelledError,
  TimeoutError,
  ProviderError,
  ContextOverflowError,
} from "@oscharko-dev/keiko-security/errors/gateway";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { stateMemoryDecision, withMemoryAllowed } from "./test-support/memory-on-store.js";

// Frames that only count (answer text and the model's progress); every other frame is an event.
const COUNTED_FRAMES: ReadonlySet<unknown> = new Set(["token", "model-progress"]);

// The stream's event frames, after asserting that no counted frame follows the terminal one: a
// token or progress frame after `done`, `cancelled` or `error` is a defect, never filtered away.
const TERMINAL_FRAMES: ReadonlySet<unknown> = new Set(["done", "cancelled", "error"]);
function eventFrames<T extends { readonly event: unknown }>(records: readonly T[]): T[] {
  const terminal = records.findIndex((record) => TERMINAL_FRAMES.has(record.event));
  if (terminal >= 0)
    expect(
      records.slice(terminal + 1).filter((record) => COUNTED_FRAMES.has(record.event)),
    ).toEqual([]);
  return records.filter((record) => !COUNTED_FRAMES.has(record.event));
}
const CHAT_MODEL = "example-chat-model";
// A model id reaches a rejection line only as its digest (#3557 review), from the producer itself.
const CHAT_MODEL_DIGEST = modelIdEvidence(CHAT_MODEL).modelIdDigest;
const ALTERNATE_CHAT_MODEL = "alternate-chat-model";

let tmp: string;
let projectDir: string;
let store: UiStore;

interface SseRecord {
  readonly event: string;
  readonly data: unknown;
}

interface CapturedRes {
  readonly res: ServerResponse;
  readonly writes: string[];
  status?: number;
  ended: boolean;
}

// A capturing ServerResponse double: records the status from writeHead, every write chunk, and end.
// Only the surface the handler touches is implemented; the rest is unused at runtime.
function captureRes(): CapturedRes {
  const writes: string[] = [];
  const captured: CapturedRes = {
    res: undefined as unknown as ServerResponse,
    writes,
    ended: false,
  };
  const res = {
    writeHead(status: number): ServerResponse {
      captured.status = status;
      return res as unknown as ServerResponse;
    },
    write(chunk: string): boolean {
      writes.push(chunk);
      return true;
    },
    end(): ServerResponse {
      captured.ended = true;
      return res as unknown as ServerResponse;
    },
    on(): ServerResponse {
      return res as unknown as ServerResponse;
    },
    once(): ServerResponse {
      return res as unknown as ServerResponse;
    },
    off(): ServerResponse {
      return res as unknown as ServerResponse;
    },
  };
  return { ...captured, res: res as unknown as ServerResponse, writes };
}

interface CapturedResWithEvents {
  res: ServerResponse;
  readonly writes: string[];
  status?: number | undefined;
  ended: boolean;
  destroyed: boolean;
  // Emits "close" on the response so abortOnDisconnect fires — simulates a client disconnect.
  emitClose: () => void;
  // Emits "drain" on the response — simulates the peer taking what Node buffered.
  emitDrain: () => void;
  // Controls what res.write() returns (default true; set false to simulate backpressure).
  writeReturns: boolean;
}

// Like captureRes but backed by an EventEmitter so res.on("close") listeners actually fire.
// Used for the cancel (disconnect) test and the backpressure test.
// NOTE: this function returns the mutable state object directly (no spread) so that mutations to
// `writeReturns` made by the test after construction are visible inside res.write().
function captureResWithEvents(): CapturedResWithEvents {
  const writes: string[] = [];
  const emitter = new EventEmitter();
  const result: CapturedResWithEvents = {
    res: undefined as unknown as ServerResponse,
    writes,
    status: undefined,
    ended: false,
    destroyed: false,
    writeReturns: true,
    emitClose: (): void => {
      emitter.emit("close");
    },
    emitDrain: (): void => {
      emitter.emit("drain");
    },
  };
  const res = {
    get destroyed(): boolean {
      return result.destroyed;
    },
    get writableEnded(): boolean {
      return result.ended;
    },
    writeHead(status: number): ServerResponse {
      result.status = status;
      return res as unknown as ServerResponse;
    },
    write(chunk: string): boolean {
      writes.push(chunk);
      return result.writeReturns;
    },
    end(): ServerResponse {
      result.ended = true;
      return res as unknown as ServerResponse;
    },
    // Like a real response: destroying marks it destroyed and fires `close`.
    destroy(): void {
      result.destroyed = true;
      emitter.emit("close");
    },
    on(event: string, listener: (...args: unknown[]) => void): ServerResponse {
      emitter.on(event, listener);
      return res as unknown as ServerResponse;
    },
    once(event: string, listener: (...args: unknown[]) => void): ServerResponse {
      emitter.once(event, listener);
      return res as unknown as ServerResponse;
    },
    off(event: string, listener: (...args: unknown[]) => void): ServerResponse {
      emitter.off(event, listener);
      return res as unknown as ServerResponse;
    },
    emit(event: string): boolean {
      return emitter.emit(event);
    },
  };
  result.res = res as unknown as ServerResponse;
  return result;
}

// A request double: a Readable that streams the JSON body (so readBody resolves) and also serves as
// the EventEmitter abortOnDisconnect listens on for "aborted"/"close".
function makeReq(body: Record<string, unknown>): IncomingMessage {
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body), "utf8")]), {
    headers: {},
  });
  return req as unknown as IncomingMessage;
}

function routeContext(req: IncomingMessage, res: ServerResponse): RouteContext {
  return {
    correlationId: undefined,
    req,
    res,
    params: {},
    url: new URL("http://127.0.0.1/api/desktop/chat/stream"),
  };
}

function parseSse(writes: readonly string[]): SseRecord[] {
  const joined = writes.join("");
  const records: SseRecord[] = [];
  for (const block of joined.split("\n\n")) {
    const trimmed = block.trim();
    if (trimmed.length === 0) continue;
    let event = "";
    let data: unknown = undefined;
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event: ")) event = line.slice("event: ".length);
      else if (line.startsWith("data: ")) data = JSON.parse(line.slice("data: ".length));
    }
    records.push({ event, data });
  }
  return records;
}

function normalizedResponse(content: string, modelId = CHAT_MODEL): NormalizedResponse {
  return {
    modelId,
    content,
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: null,
    usage: {
      requestId: "desktop-chat-stream-test",
      promptTokens: 7,
      completionTokens: 3,
      latencyMs: 11,
      costClass: "high",
    },
  };
}

function twoChatModelConfig(): GatewayConfig {
  const base = customModelConfig(CHAT_MODEL);
  const provider = base.providers[0];
  const capability = base.capabilities?.[0];
  if (provider === undefined || capability === undefined) throw new Error("missing model fixture");
  return {
    ...base,
    providers: [provider, { ...provider, modelId: ALTERNATE_CHAT_MODEL }],
    capabilities: [capability, { ...capability, id: ALTERNATE_CHAT_MODEL }],
  };
}

function chatAndEmbeddingConfig(): GatewayConfig {
  const base = customModelConfig(CHAT_MODEL);
  const chatCapability = base.capabilities?.[0];
  if (chatCapability === undefined) throw new Error("missing chat capability fixture");
  return {
    ...base,
    providers: [
      ...base.providers,
      {
        modelId: "text-embedding-3-small",
        baseUrl: "https://provider.example/v1",
        apiKey: "test-config-secret-value-1234567890",
        timeoutMs: 30_000,
        maxRetries: 0,
        retryBaseDelayMs: 500,
      },
    ],
    capabilities: [
      chatCapability,
      {
        ...chatCapability,
        id: "text-embedding-3-small",
        kind: "embedding",
        contextWindow: 8_192,
        maxOutputTokens: 0,
        toolCalling: false,
        structuredOutput: false,
        streaming: false,
        workflowEligible: false,
      },
    ],
  };
}

function pausedMemoryQuery(): {
  readonly started: Promise<undefined>;
  readonly cancel: () => void;
  readonly request: (request: OpenAIEmbeddingRequest) => Promise<OpenAIEmbeddingOutcome>;
  readonly complete: () => void;
  readonly releaseAfterDisconnect: () => void;
} {
  const response = deferred<OpenAIEmbeddingOutcome>();
  const started = deferred<undefined>();
  const cancel = vi.fn(() => {
    response.resolve({ ok: false, kind: "cancelled" });
  });
  return {
    started: started.promise,
    cancel,
    request: (request: OpenAIEmbeddingRequest): Promise<OpenAIEmbeddingOutcome> => {
      request.signal?.addEventListener("abort", cancel, { once: true });
      started.resolve(undefined);
      return response.promise;
    },
    complete: (): void => {
      response.resolve({
        ok: true,
        value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
      });
    },
    releaseAfterDisconnect: (): void => {
      // Free the fixture if the regression recurs, without crediting cleanup as an adapter abort.
      if (cancel.mock.calls.length === 0) response.resolve({ ok: false, kind: "transport" });
    },
  };
}

interface StreamingModel {
  readonly model: ModelPort;
  readonly recorded: { request: GatewayCallRequest | undefined };
  readonly calls: { count: number };
}

function pausedPromptCompaction(): {
  readonly model: ModelPort;
  readonly started: Promise<undefined>;
  readonly release: () => void;
  readonly prompts: readonly GatewayCallRequest[];
} {
  const started = deferred<undefined>();
  const summary = deferred<NormalizedResponse>();
  const prompts: GatewayCallRequest[] = [];
  return {
    started: started.promise,
    prompts,
    release: (): void => {
      summary.resolve(normalizedResponse("Preserve the current task."));
    },
    model: {
      call(request): Promise<NormalizedResponse> {
        if (request.messages[0]?.content === PROMPT_COMPACTION_SYSTEM) {
          started.resolve(undefined);
          return summary.promise;
        }
        prompts.push(request);
        return Promise.resolve(normalizedResponse("Answer after compaction."));
      },
      async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
        prompts.push(request);
        yield await Promise.resolve({
          type: "done",
          response: normalizedResponse("Streamed answer."),
        });
      },
    },
  };
}

// A streaming ModelPort that records the prompt it is asked to stream, then yields one delta and one
// terminal done chunk. `onFirstDelta` (used by the cancel test) runs after the first delta is yielded
// so the test can abort the controller deterministically before the done chunk arrives.
function streamingModel(content: string, onFirstDelta?: () => void): StreamingModel {
  const recorded: { request: GatewayCallRequest | undefined } = { request: undefined };
  const calls = { count: 0 };
  const model: ModelPort = {
    call(): Promise<NormalizedResponse> {
      return Promise.resolve(normalizedResponse(content));
    },
    async *callStream(request: GatewayCallRequest): AsyncGenerator<GatewayStreamChunk> {
      calls.count += 1;
      recorded.request = request;
      yield { type: "delta", token: "hi" };
      if (onFirstDelta !== undefined) onFirstDelta();
      // Yield to the microtask queue so a synchronous abort fired in onFirstDelta is observed by
      // streamConversation's signal.aborted check before this terminal chunk is consumed.
      await Promise.resolve();
      yield { type: "done", response: normalizedResponse(content) };
    },
  };
  return { model, recorded, calls };
}

interface HeldStreamingModel {
  readonly model: ModelPort;
  // Resolves once the first delta has been consumed and published to the response.
  readonly firstDeltaPublished: Promise<undefined>;
  // Lets the held stream finish with its terminal `done` chunk.
  readonly release: () => void;
  readonly signal: () => AbortSignal | undefined;
}

// A streaming ModelPort that yields one delta and then holds, like a long generation whose reader
// has stopped reading. It resumes only when the request's signal aborts or `release()` is called.
function heldStreamingModel(content: string): HeldStreamingModel {
  const firstDeltaPublished = deferred<undefined>();
  const gate = deferred<undefined>();
  let streamSignal: AbortSignal | undefined;
  const model: ModelPort = {
    call: () => Promise.resolve(normalizedResponse(content)),
    async *callStream(
      _request: GatewayCallRequest,
      signal: AbortSignal,
    ): AsyncGenerator<GatewayStreamChunk> {
      streamSignal = signal;
      // Two blocks: the streaming redactor publishes the first one before the stream ends.
      yield { type: "delta", token: `${content}.\n\nnext block` };
      firstDeltaPublished.resolve(undefined);
      signal.addEventListener("abort", () => {
        gate.resolve(undefined);
      });
      await gate.promise;
      yield { type: "done", response: normalizedResponse(content) };
    },
  };
  return {
    model,
    firstDeltaPublished: firstDeltaPublished.promise,
    release: (): void => {
      gate.resolve(undefined);
    },
    signal: (): AbortSignal | undefined => streamSignal,
  };
}

function pausedActivityModel(
  started: ReturnType<typeof deferred<undefined>>,
  completion: ReturnType<typeof deferred<undefined>>,
): ModelPort {
  const wait = async (): Promise<NormalizedResponse> => {
    started.resolve(undefined);
    await completion.promise;
    return normalizedResponse("Completed answer.");
  };
  return {
    call: wait,
    async *callStream(): AsyncGenerator<GatewayStreamChunk> {
      yield { type: "done", response: await wait() };
    },
  };
}

function deps(model: ModelPort, overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: customModelConfig(CHAT_MODEL),
    configPresent: true,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => model,
    store,
    ...overrides,
  };
}

function pairedSkillFixture(model: ModelPort): {
  deps: UiHandlerDeps;
  request: (body: Record<string, unknown>) => IncomingMessage;
} {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const pair = channel.pair(fakePairingRequestBody());
  if (!pair.paired) throw new Error("Expected paired fixture");
  return {
    deps: deps(model, { codingAppSessionChannel: channel }),
    request: (body): IncomingMessage => {
      const req = makeReq(body);
      req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${pair.cookieToken}` };
      return req;
    },
  };
}

function readyRuntimeGatewayConfig(config: GatewayConfig): RuntimeGatewayConfig {
  let current = config;
  let generation = 0;
  const observations = new Map<string, ReturnType<RuntimeGatewayConfig["verifiedCapability"]>>();
  const holder: RuntimeGatewayConfig = {
    storagePath: join(tmp, "gateway.json"),
    current: () => current,
    present: () => true,
    set(next): void {
      if (next === undefined) throw new Error("test runtime config must stay configured");
      current = next;
      generation += 1;
      observations.clear();
    },
    generation: () => generation,
    verification: () => UNVERIFIED_GATEWAY,
    recordVerification: () => undefined,
    verifiedCapability: (modelId) => observations.get(modelId),
    recordVerifiedCapability(modelId, fields, checkedAt, observedGeneration): void {
      if (observedGeneration !== undefined && observedGeneration !== generation) return;
      observations.set(modelId, { modelId, generation, checkedAt, fields: { ...fields } });
    },
    clearVerifiedCapability(modelId, observedGeneration): boolean {
      if (observedGeneration !== undefined && observedGeneration !== generation) return false;
      return observations.delete(modelId);
    },
  };
  holder.recordVerifiedCapability(
    CHAT_MODEL,
    { conversationReady: true },
    new Date().toISOString(),
    holder.generation(),
  );
  expect(currentConversationReady({ gatewayConfig: holder }, CHAT_MODEL)).toBe(true);
  return holder;
}

function replaceWithReadyRuntimeConfig(holder: RuntimeGatewayConfig): void {
  holder.set(chatAndEmbeddingConfig(), true);
  holder.recordVerifiedCapability(
    CHAT_MODEL,
    { conversationReady: true },
    new Date().toISOString(),
    holder.generation(),
  );
  expect(currentConversationReady({ gatewayConfig: holder }, CHAT_MODEL)).toBe(true);
}

function customModelConfig(modelId: string): GatewayConfig {
  return {
    providers: [
      {
        modelId,
        baseUrl: "https://provider.example/v1",
        apiKey: "test-config-secret-value-1234567890",
        timeoutMs: 30_000,
        maxRetries: 0,
        retryBaseDelayMs: 500,
      },
    ],
    circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
    capabilities: [
      {
        id: modelId,
        kind: "chat",
        contextWindow: 64_000,
        maxOutputTokens: 4_096,
        toolCalling: true,
        structuredOutput: true,
        streaming: true,
        supportsImageInput: false,
        supportsDocumentInput: false,
        workflowEligible: false,
        costClass: "medium",
        latencyClass: "standard",
        throughputHint: "local endpoint",
        preferredUseCases: ["Local coding workflow"],
        knownLimitations: [],
      },
    ],
  };
}

function makeMemoryId(value: string): MemoryId {
  return value as MemoryId;
}

function makeMemoryUserId(value: string): MemoryUserId {
  const raw: unknown = value;
  return raw as MemoryUserId;
}

function insertAcceptedMemory(
  vault: MemoryVaultStore,
  body: string,
  scope: MemoryScope = { kind: "user", userId: makeMemoryUserId("local-operator") },
): MemoryRecord {
  const now = Date.now();
  return vault.insertMemory({
    id: makeMemoryId(`mem-${String(now)}`),
    schemaVersion: "1",
    scope,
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

function insertAcceptedMemoryWithEmbedding(vault: MemoryVaultStore, body: string): void {
  const provider = configuredEmbeddingProviders(chatAndEmbeddingConfig())[0];
  if (provider === undefined) {
    throw new TypeError("Fixture embedding provider missing");
  }
  const memory = insertAcceptedMemory(vault, body);
  vault.upsertEmbedding(memory.id, {
    provider: memoryEmbeddingProviderIdentity(provider),
    modelId: provider.modelId,
    metric: "cosine",
    vector: Float32Array.from([1, 0]),
  });
}

function seedChat(): string {
  const chat = store.createChat(projectDir, "Untitled chat", CHAT_MODEL);
  return chat.id;
}

interface PlainTurnIdentityOptions {
  readonly modelId?: string;
  readonly expectedGroundingScopeIdentity?: string;
  readonly memory?: Pick<ConversationMemoryRequestWire, "enabled" | "budgetTokens" | "mode">;
}

function requiredChat(chatId: string): Chat {
  const chat = store.findChatById(chatId);
  if (chat === undefined) throw new Error("expected persisted chat");
  return chat;
}

function testMemoryContext(chatId: string): ConversationMemoryRuntimeContext {
  return {
    userId: makeMemoryUserId("local-operator"),
    workspaceId: projectDir as WorkspaceId,
    projectId: projectDir as ProjectId,
    conversationId: chatId as ConversationId,
  };
}

function canonicalPlainTurnIdentity(
  chatId: string,
  content: string,
  options: PlainTurnIdentityOptions = {},
): string {
  const chat = requiredChat(chatId);
  return canonicalChatTurnIdentityContent({
    routeKind: "plain",
    content,
    modelId: options.modelId ?? chat.selectedModel,
    groundingScopeIdentity:
      options.expectedGroundingScopeIdentity ?? canonicalChatTurnGroundingScopeIdentity(chat),
    memory: canonicalChatTurnMemorySemantics(
      options.memory,
      options.memory === undefined ? undefined : testMemoryContext(chatId),
    ),
    documentContext: [],
    attachments: [],
    discussionMode: null,
  });
}

function seedMessage(chatId: string, role: "user" | "assistant", content: string): void {
  store.createMessage({
    chatId,
    role,
    content,
    timestamp: Date.now(),
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
}

function lastRecordedRole(recorded: { request: GatewayRequest | undefined }): string | undefined {
  return recorded.request?.messages.at(-1)?.role;
}

function contextSelectionFixture(
  dependencies: UiHandlerDeps,
  regenerate: boolean,
): {
  request: Record<string, unknown>;
  expected: () => NonNullable<ReturnType<typeof selectGatewayPromptAssembly>>;
} {
  const chatId = seedChat();
  for (let index = 0; index < 30; index += 1) {
    seedMessage(chatId, index % 2 === 0 ? "user" : "assistant", "private-history ".repeat(300));
  }
  const profile = currentContextProfileForModel(dependencies, CHAT_MODEL);
  if (profile === undefined) throw new Error("Missing fixture profile");
  if (regenerate) {
    seedMessage(chatId, "user", "private-current-prompt");
    seedMessage(chatId, "assistant", "original-answer");
  }
  return {
    expected: (): NonNullable<ReturnType<typeof selectGatewayPromptAssembly>> => {
      const current = [...store.listMessages(chatId)]
        .reverse()
        .find((message) => message.role === "user" && message.content === "private-current-prompt");
      if (current === undefined) throw new Error("Missing admitted fixture turn");
      const request = {
        chatId,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: current.content,
        attachments: [],
        documentContext: [],
        memory: undefined,
        discussionMode: undefined,
      };
      const snapshot = captureGatewayTurnSnapshot(dependencies, request, current);
      const currentIndex = snapshot.history.findIndex((message) => message.id === current.id);
      return buildGatewayAssembly(
        dependencies,
        request,
        {
          context: { enabled: false, text: "", memories: [], budget: { tokens: 0, used: 0 } },
          actions: [],
        },
        CHAT_MODEL,
        { ...snapshot, history: snapshot.history.slice(0, currentIndex + 1) },
      );
    },
    request: {
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "private-current-prompt",
      assistantMessageId: store.listMessages(chatId).at(-1)?.id,
    },
  };
}

function assertContextSelectionEvidence(
  event: ServerLogEvent | undefined,
  expected: NonNullable<ReturnType<typeof selectGatewayPromptAssembly>>,
  actualPromptTokens: number,
): void {
  const line = formatActivityLogProofLine(event ?? {});
  const persisted = expectActivityLogProof("chat.context.selected.budget", line);
  expect(persisted).toMatchObject({
    correlationId: "context-selection-failed-turn",
    state: "compacted",
    compactedHistoryMessages: expected.compaction?.itemsBefore,
    tokensBefore: expected.compaction?.tokensBefore,
    tokensAfter: expected.compaction?.tokensAfter,
    promptTokens: actualPromptTokens,
    inputBudget: expected.diagnostics.profile.effectiveInputBudget,
    imageCount: 0,
    imageReserveTokens: 0,
    completeness: "complete",
    loss: "none",
  });
  const report = analyzeLogText(line);
  expect(report.timelines).toContainEqual(
    expect.objectContaining({
      correlationId: "context-selection-failed-turn",
      lines: [expect.objectContaining({ op: "chat.context.selected" })],
    }),
  );
  expect(report.sufficiency).toMatchObject({ status: "complete", reasons: [] });
  expect(line).not.toContain("private-history");
  expect(line).not.toContain("private-current-prompt");
}

function lastRecordedContent(recorded: { request: GatewayRequest | undefined }): string {
  return recorded.request?.messages.at(-1)?.content ?? "";
}

beforeEach(() => {
  tmp = mkdtempSync(join(realpathSync(tmpdir()), "keiko-stream-"));
  projectDir = join(tmp, "repo");
  mkdirSync(projectDir);
  store = withMemoryAllowed(createInMemoryUiStore());
  store.createProject(projectDir, "repo");
});

afterEach(() => {
  resetServerLogger();
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("desktop chat SSE streaming handler", () => {
  // The `rotated` pin keeps its invariant (a replaced secret must be revalidated at a physical
  // retry) but rotates through the registry directly: the channel's own rotation now defers while
  // the request holds its operation (ADR-0141 D5, #4321), so it can no longer replace the secret
  // mid-call. The deferred case is pinned separately below.
  it.each(["revoked", "rotated", "rotation-deferred"] as const)(
    "revalidates %s paired skill authority at a physical retry",
    async (change) => {
      const chatId = seedChat();
      const skill = store.markdownSkills.import({
        fileName: "method.md",
        contentBase64: Buffer.from("# Private method\nCheck boundaries.").toString("base64"),
      });
      store.markdownSkills.select(chatId, skill, 0);
      const registry = createSessionRegistry();
      const channel = createCodingAppSessionChannel({
        registry,
        pairingPort: createFakeSessionPairingPort(),
      });
      const pair = channel.pair(fakePairingRequestBody());
      if (!pair.paired) throw new Error("Expected paired fixture");
      let observed = false;
      let deferred: ReturnType<typeof channel.rotate> | undefined;
      const model: ModelPort = {
        call: async (request) => {
          const grant = { promptTokens: 1, maxOutputTokens: 1 };
          expect(request.attemptAdmission?.(grant)).toBeDefined();
          if (change === "revoked") channel.signOut(pair.cookieToken);
          else if (change === "rotated") {
            const session = registry.verify(pair.cookieToken);
            if (session === undefined) throw new Error("Expected live session");
            expect(registry.rotate(session.sessionId)).toBeDefined();
          } else deferred = channel.rotate(pair.cookieToken);
          observed = true;
          request.attemptAdmission?.(grant);
          return Promise.resolve(normalizedResponse("Completes"));
        },
      };
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        content: "Review",
        modelId: CHAT_MODEL,
      });
      req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${pair.cookieToken}` };
      const result = await handleSendDesktopChat(
        routeContext(req, captureResWithEvents().res),
        deps(model, { codingAppSessionChannel: channel }),
      );
      expect(observed).toBe(true);
      const assistants = (): number =>
        store.listMessages(chatId).filter((message) => message.role === "assistant").length;
      if (change === "rotation-deferred") {
        // A rotation requested while the request is active is deferred without replacing the
        // secret, so the original authority stays valid and the turn completes.
        expect(deferred).toEqual({ rotated: false, status: "deferred" });
        expect(result).toMatchObject({ status: 200 });
        expect(assistants()).toBe(1);
        expect(channel.verifySession(pair.cookieToken)).toBeDefined();
        return;
      }
      expect(result).toMatchObject({ status: 404 });
      expect(assistants()).toBe(0);
    },
  );

  it.each(["buffered", "streamed"] as const)(
    "requires live server-owned skill authority for %s regardless of the client precondition",
    async (transport) => {
      const chatId = seedChat();
      const skill = store.markdownSkills.import({
        fileName: "method.md",
        contentBase64: Buffer.from("# Private method\nCheck boundaries.").toString("base64"),
      });
      store.markdownSkills.select(chatId, skill, 0);
      const gateway = streamingModel("Must not dispatch");
      const buffered = vi.spyOn(gateway.model, "call");
      const channel = createCodingAppSessionChannel({
        registry: createSessionRegistry(),
        pairingPort: createFakeSessionPairingPort(),
      });
      const pair = channel.pair(fakePairingRequestBody());
      if (!pair.paired) throw new Error("Expected paired fixture");
      channel.signOut(pair.cookieToken);
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      for (const revision of [undefined, 1, null]) {
        for (const cookie of [undefined, `${APP_SESSION_COOKIE_NAME}=${pair.cookieToken}`]) {
          const req = makeReq({
            chatId,
            projectPath: projectDir,
            content: "Review the reading",
            modelId: CHAT_MODEL,
            expectedSkillSelectionRevision: revision,
          });
          req.headers = cookie === undefined ? {} : { cookie };
          const result = await handlers[transport](
            routeContext(req, captureResWithEvents().res),
            deps(gateway.model, { codingAppSessionChannel: channel }),
          );
          expect(result).toMatchObject({ status: 404 });
          expect(store.listMessages(chatId)).toHaveLength(0);
        }
      }
      expect(buffered).not.toHaveBeenCalled();
      expect(gateway.calls.count).toBe(0);
    },
  );

  it.each([
    ["buffered", 0],
    ["streamed", 0],
    ["buffered", null],
    ["streamed", null],
  ] as const)(
    "refuses a mismatched skill selection before %s dispatch (observed %s)",
    async (transport, expectedSkillSelectionRevision) => {
      const chatId = seedChat();
      const skill = store.markdownSkills.import({
        fileName: "method.md",
        contentBase64: Buffer.from("# Synthetic\nCheck bounds.\n").toString("base64"),
      });
      store.markdownSkills.select(chatId, skill, 0);
      const gateway = streamingModel("Must not dispatch");
      const bufferedCall = vi.spyOn(gateway.model, "call");
      const paired = pairedSkillFixture(gateway.model);
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      const result = await handlers[transport](
        routeContext(
          paired.request({
            chatId,
            projectPath: projectDir,
            content: "Review boundary",
            modelId: CHAT_MODEL,
            clientTurnId: "stale-skill",
            expectedSkillSelectionRevision,
          }),
          captureResWithEvents().res,
        ),
        paired.deps,
      );
      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "SKILL_SELECTION_CHANGED" } },
      });
      expect(gateway.calls.count).toBe(0);
      expect(gateway.recorded.request).toBeUndefined();
      expect(bufferedCall).not.toHaveBeenCalled();
      expect(store.listMessages(chatId)).toHaveLength(0);
    },
  );

  it.each([
    ["buffered", undefined],
    ["streamed", undefined],
    ["buffered", 1],
    ["streamed", 1],
  ] as const)(
    "refuses a deleted skill selection before %s dispatch (observed %s)",
    async (transport, expectedSkillSelectionRevision) => {
      const chatId = seedChat();
      const skill = store.markdownSkills.import({
        fileName: "method.md",
        contentBase64: Buffer.from("# Synthetic\nCheck bounds.\n").toString("base64"),
      });
      store.markdownSkills.select(chatId, skill, 0);
      store.markdownSkills.delete(skill.id, skill.revision);
      const gateway = streamingModel("Must not dispatch");
      const bufferedCall = vi.spyOn(gateway.model, "call");
      const paired = pairedSkillFixture(gateway.model);
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      const result = await handlers[transport](
        routeContext(
          paired.request({
            chatId,
            projectPath: projectDir,
            content: "Review boundary",
            modelId: CHAT_MODEL,
            clientTurnId: "stale-skill",
            expectedSkillSelectionRevision,
          }),
          captureResWithEvents().res,
        ),
        paired.deps,
      );
      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "SKILL_SELECTION_CHANGED" } },
      });
      expect(gateway.calls.count).toBe(0);
      expect(gateway.recorded.request).toBeUndefined();
      expect(bufferedCall).not.toHaveBeenCalled();
      expect(store.listMessages(chatId)).toHaveLength(0);
    },
  );

  it.each(["buffered", "streamed"] as const)(
    "pins selected skills across %s send and regeneration",
    async (transport) => {
      const chatId = seedChat();
      const body = "# Synthetic method\nCheck boundary inputs before examples. Grüße 😀.\n";
      const skill = store.markdownSkills.import({
        fileName: "method.md",
        contentBase64: Buffer.from(body).toString("base64"),
      });
      store.markdownSkills.select(chatId, skill, 0);
      const requests: GatewayCallRequest[] = [];
      const model: ModelPort = {
        call: (request) => {
          requests.push(request);
          return Promise.resolve(normalizedResponse("Synthetic answer."));
        },
        callStream: async function* (request): AsyncGenerator<GatewayStreamChunk> {
          requests.push(request);
          yield {
            type: "done",
            response: await Promise.resolve(normalizedResponse("Synthetic answer.")),
          };
        },
      };
      const paired = pairedSkillFixture(model);
      const shared = paired.deps;
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      const result = await handlers[transport](
        routeContext(
          paired.request({
            chatId,
            projectPath: projectDir,
            content: "Review this.",
            modelId: CHAT_MODEL,
          }),
          captureResWithEvents().res,
        ),
        shared,
      );
      expect(result === STREAMING || result.status === 200).toBe(true);
      const assistant = store.listMessages(chatId).find((message) => message.role === "assistant");
      expect(assistant).toBeDefined();
      store.markdownSkills.select(chatId, null, 1);
      const regeneration = (): Promise<Awaited<ReturnType<typeof handleRegenerateDesktopChat>>> =>
        handleRegenerateDesktopChat(
          routeContext(
            paired.request({
              chatId,
              projectPath: projectDir,
              assistantMessageId: assistant?.id,
              modelId: CHAT_MODEL,
            }),
            captureResWithEvents().res,
          ),
          shared,
        );
      expect((await regeneration()).status).toBe(200);
      expect(requests).toHaveLength(2);
      for (const request of requests)
        expect(
          request.messages
            .map((message) => message.content)
            .join("\n")
            .split(body),
        ).toHaveLength(2);
      store.markdownSkills.delete(skill.id, skill.revision);
      expect((await regeneration()).status).toBe(409);
      expect(requests).toHaveLength(2);
    },
  );
  it.each([
    ["buffered", "unknown-chat"],
    ["streamed", "unknown-chat"],
    ["buffered", "empty-content"],
    ["streamed", "empty-content"],
    ["buffered", "unknown-model"],
    ["streamed", "unknown-model"],
  ] as const)(
    "does not renew a paired session for a rejected %s %s request",
    async (kind, reason) => {
      let clock = 0;
      const registry = createSessionRegistry({ now: () => clock });
      const channel = createCodingAppSessionChannel({
        registry,
        pairingPort: createFakeSessionPairingPort(),
      });
      const paired = channel.pair(fakePairingRequestBody());
      if (!paired.paired) throw new TypeError("Fixture pairing failed.");
      clock = 10 * 60_000;
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const req = makeReq({
        chatId: reason === "unknown-chat" ? "missing-chat" : seedChat(),
        projectPath: projectDir,
        content: reason === "empty-content" ? "" : "Inspect.",
        modelId: reason === "unknown-model" ? "missing-model" : CHAT_MODEL,
        ...(reason === "unknown-model" ? { clientTurnId: "queued-voice-model" } : {}),
      });
      req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}` };
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      const result = await handlers[kind](
        routeContext(req, captureResWithEvents().res),
        deps(streamingModel("must not run").model, { codingAppSessionChannel: channel }),
      );
      expect(typeof result === "object" ? result.status : 0).toBeGreaterThanOrEqual(400);
      if (reason === "unknown-model") {
        expect(result).toMatchObject({ status: 400, body: { error: { code: "NO_MODEL" } } });
        const refusal = sink.events.find((event) => event.op === "chat.send.rejected");
        expect(refusal).toMatchObject({ extra: { reason: "readiness", modelKind: "unknown" } });
        expect(JSON.stringify(sink.events)).not.toContain("missing-model");
      }
      expect(registry.inspect(paired.cookieToken)?.lastSeenAtMs).toBe(0);
      clock = 31 * 60_000;
      expect(registry.inspect(paired.cookieToken)).toBeUndefined();
    },
  );

  it.each(["buffered", "streamed"] as const)(
    "protects an existing paired session throughout a long %s model wait",
    async (kind) => {
      let clock = 0;
      const registry = createSessionRegistry({ now: () => clock });
      const channel = createCodingAppSessionChannel({
        registry,
        pairingPort: createFakeSessionPairingPort(),
      });
      const paired = channel.pair(fakePairingRequestBody());
      if (!paired.paired) throw new TypeError("Fixture pairing failed.");
      const started = deferred<undefined>();
      const completion = deferred<undefined>();
      const req = makeReq({
        chatId: seedChat(),
        projectPath: projectDir,
        content: "Inspect this.",
      });
      req.headers = { cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}` };
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      const request = handlers[kind](
        routeContext(req, captureResWithEvents().res),
        deps(pausedActivityModel(started, completion), { codingAppSessionChannel: channel }),
      );
      await started.promise;
      clock = 31 * 60_000;
      const authorityWhilePending = registry.inspect(paired.cookieToken);
      completion.resolve(undefined);
      await request;
      expect(authorityWhilePending).toBeDefined();
      expect(registry.inspect(paired.cookieToken)?.lastSeenAtMs).toBe(clock);
      clock = 62 * 60_000;
      expect(registry.inspect(paired.cookieToken)).toBeUndefined();
    },
  );

  it("regenerates the latest answer after manual compaction crosses its user boundary", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "Older notes. ".repeat(1000));
    seedMessage(chatId, "assistant", "Earlier answer.");
    const question = "Explain the latest decision. " + "Current source notes. ".repeat(800);
    seedMessage(chatId, "user", question);
    seedMessage(chatId, "assistant", "Original latest answer.");
    const recorded: GatewayCallRequest[] = [];
    const handlerDeps = deps(
      {
        call: (request) => {
          recorded.push(request);
          return Promise.resolve(normalizedResponse("Regenerated latest answer."));
        },
      },
      {
        evidenceStore: createInMemoryEvidenceStore(),
        contextProfile: deriveContextProfile({
          maxInputTokens: 4096,
          reservedOutputTokens: 1024,
          safetyMarginTokens: 128,
        }),
      },
    );
    const before = store.listMessages(chatId);
    expect(
      compactChatContext(handlerDeps, chatId, CHAT_MODEL, "corr-manual-before-regenerate")
        .compaction,
    ).toBeDefined();
    const result = await handleRegenerateDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          assistantMessageId: before.at(-1)?.id,
        }),
        captureRes().res,
      ),
      handlerDeps,
    );
    expect(result).toMatchObject({ status: 200 });
    expect(recorded.at(-1)?.messages.at(-1)?.content).toContain("Explain the latest decision");
    expect(store.listMessages(chatId).filter((message) => message.role === "user")).toEqual(
      before.filter((message) => message.role === "user"),
    );
  });
  it("rehydrates regeneration from the original large prompt instead of preparation boilerplate", async () => {
    const chatId = seedChat();
    for (let index = 0; index < 60; index += 1) {
      seedMessage(
        chatId,
        "user",
        index === 20
          ? "Leuchtturmvertrag Zahlungsziel: 63721 EUR."
          : `General documentation ${String(index)}. ${"Housekeeping notes. ".repeat(45)}`,
      );
      seedMessage(chatId, "assistant", "Understood.");
    }
    const recorded: GatewayCallRequest[] = [];
    const model: ModelPort = {
      call: (request) => {
        recorded.push(request);
        return Promise.resolve(normalizedResponse("Work on the requested contract."));
      },
    };
    const handlerDeps = deps(model, {
      evidenceStore: createInMemoryEvidenceStore(),
      contextProfile: deriveContextProfile({
        maxInputTokens: 4096,
        reservedOutputTokens: 1024,
        safetyMarginTokens: 128,
      }),
    });
    compactChatContext(handlerDeps, chatId, CHAT_MODEL, "corr-seed-checkpoint");
    seedMessage(
      chatId,
      "user",
      "Leuchtturmvertrag Zahlungsziel klären.\n" +
        "Unrelated redundant documentation. ".repeat(900),
    );
    seedMessage(chatId, "assistant", "Original answer.");
    const result = await handleRegenerateDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          assistantMessageId: store.listMessages(chatId).at(-1)?.id,
        }),
        captureRes().res,
      ),
      handlerDeps,
    );
    expect(result).toMatchObject({ status: 200 });
    expect(JSON.stringify(recorded.at(-1)?.messages)).toContain("63721 EUR");
  });
  it.each(["buffered", "streamed", "regenerated"] as const)(
    "leaves normal %s answers uncapped without qualification spending",
    async (mode) => {
      const chatId = seedChat();
      seedMessage(chatId, "user", "Original question");
      seedMessage(chatId, "assistant", "Original answer");
      const recorded: GatewayCallRequest[] = [];
      const model: ModelPort = {
        call: (request) => {
          recorded.push(request);
          return Promise.resolve(normalizedResponse("Complete answer"));
        },
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          recorded.push(request);
          yield await Promise.resolve({
            type: "done" as const,
            response: normalizedResponse("Complete answer"),
          });
        },
      };
      const handlers = {
        buffered: handleSendDesktopChat,
        streamed: handleSendDesktopChatStream,
        regenerated: handleRegenerateDesktopChat,
      };
      await handlers[mode](
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "Write a complete document",
            assistantMessageId: store.listMessages(chatId).at(-1)?.id,
          }),
          captureRes().res,
        ),
        deps(model, {
          contextProfile: deriveContextProfile({
            maxInputTokens: 128_000,
            reservedOutputTokens: 8_000,
            safetyMarginTokens: 4_000,
          }),
        }),
      );
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).not.toHaveProperty("maxOutputTokens");
    },
  );

  it.each([
    ["buffered", false],
    ["streamed", false],
    ["buffered", true],
    ["streamed", true],
  ] as const)("settles %s history capture failure (canonical=%s)", async (mode, canonical) => {
    const chatId = seedChat();
    const original = store.findChatById(chatId);
    const clientTurnId = "history-capture-failure";
    const content = "Current question";
    const scan = vi.spyOn(store, "visitGatewayMessageUnits").mockImplementationOnce(() => {
      throw new Error("SQLITE_BUSY private content must not appear");
    });
    const { model } = streamingModel("Recovered answer");
    const call = vi.spyOn(model, mode === "buffered" ? "call" : "callStream");
    const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
    const body = {
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content,
      ...(canonical ? { clientTurnId } : {}),
    };
    try {
      await expect(
        handler(routeContext(makeReq(body), captureRes().res), deps(model)),
      ).rejects.toThrow("SQLITE_BUSY");
      expect(scan).toHaveBeenCalledOnce();
      expect(call).not.toHaveBeenCalled();
      if (canonical) {
        expect(
          store.inspectChatTurn(chatId, clientTurnId, canonicalPlainTurnIdentity(chatId, content))
            .kind,
        ).toBe("retryable");
      } else {
        expect(store.listMessages(chatId)).toHaveLength(0);
        expect(store.findChatById(chatId)?.updatedAt).toBe(original?.updatedAt);
      }
      await handler(routeContext(makeReq(body), captureRes().res), deps(model));
      expect(call).toHaveBeenCalledOnce();
      expect(store.listMessages(chatId)).toHaveLength(2);
    } finally {
      scan.mockRestore();
    }
  });

  it.each(["buffered", "streamed"] as const)(
    "withdraws prepared memory when it is switched off during %s prompt compaction",
    async (mode) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const memoryDir = join(tmp, "prepared-memory-switch");
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      const fact = "I prefer fuchsia trestle tables.";
      const original = insertAcceptedMemory(memoryVault, fact);
      memoryVault.updateMemory(original.id, { pinned: true }, Date.now());
      const { model, started, release, prompts } = pausedPromptCompaction();
      try {
        const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
        const request = makeReq({
          chatId: seedChat(),
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Original task documentation. ".repeat(1200),
          memory: { enabled: true, context: {} },
        });
        const captured = captureResWithEvents();
        const response = handler(
          routeContext(request, captured.res),
          deps(model, {
            memoryVault,
            contextProfile: deriveContextProfile({
              maxInputTokens: 4096,
              reservedOutputTokens: 1024,
              safetyMarginTokens: 128,
            }),
          }),
        );
        await expect(Promise.race([started, response])).resolves.toBeUndefined();
        store.writeMemoryPersonSetting(false);
        release();
        const settled = await response;
        expect(prompts).toHaveLength(1);
        expect(JSON.stringify(prompts[0]?.messages)).not.toContain(fact);
        expect(
          JSON.stringify(mode === "buffered" ? settled : captured.writes.join("")),
        ).not.toContain(fact);
        const event = sink.events.find(({ op }) => op === "memory.recall.withdrawn");
        expect(
          expectActivityLogProof(
            "memory.recall.withdrawn.line",
            formatActivityLogProofLine(event ?? {}),
          ),
        ).toMatchObject({ stage: "assembly", reason: "memory-off-person" });
      } finally {
        release();
        memoryVault.close();
      }
    },
  );

  // #4698 review: a slow gateway resends the turn's prompt on every outage retry. A memory the
  // person forgets while the answer waits leaves the next attempt, and the turn still answers.
  it.each([
    ["buffered", "forgotten"],
    ["streamed", "forgotten"],
    ["buffered", "switched-off"],
    ["streamed", "switched-off"],
  ] as const)(
    "leaves memory out of a %s turn's next attempt once it is %s while the turn waits",
    async (mode, change) => {
      const memoryDir = join(tmp, `attempt-refresh-${mode}`);
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      const fact = "I prefer fuchsia trestle tables.";
      const original = insertAcceptedMemory(memoryVault, fact);
      memoryVault.updateMemory(original.id, { pinned: true }, Date.now());
      const sent: string[] = [];
      // Stands in for the gateway: two attempts of one call, the person forgets in between.
      const attempts = (request: GatewayCallRequest): void => {
        const refresh =
          request.refreshAttemptMessages ??
          ((messages): GatewayCallRequest["messages"] => messages);
        sent.push(JSON.stringify(refresh(request.messages)));
        if (change === "forgotten")
          memoryVault.updateMemory(original.id, { status: "forgotten" }, Date.now());
        else store.writeMemoryPersonSetting(false);
        sent.push(JSON.stringify(refresh(request.messages)));
      };
      const model: ModelPort = {
        call(request): Promise<NormalizedResponse> {
          attempts(request);
          return Promise.resolve(normalizedResponse("Answer after the wait."));
        },
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          attempts(request);
          yield await Promise.resolve({
            type: "done",
            response: normalizedResponse("Answer after the wait."),
          });
        },
      };
      try {
        const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
        const request = makeReq({
          chatId: seedChat(),
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Which tables do I like?",
          memory: { enabled: true, context: {} },
        });
        const captured = captureResWithEvents();
        const settled = await handler(
          routeContext(request, captured.res),
          deps(model, { memoryVault }),
        );
        expect(sent).toHaveLength(2);
        expect(sent[0]).toContain(fact);
        expect(sent[1]).not.toContain(fact);
        const answer = mode === "buffered" ? JSON.stringify(settled) : captured.writes.join("");
        expect(answer).toContain("Answer after the wait.");
        // The answer's disclosure follows what the later attempt could still send.
        expect(answer).not.toContain(fact);
        if (change === "switched-off") expect(answer).toContain('"enabled":false');
      } finally {
        store.writeMemoryPersonSetting(true);
        memoryVault.close();
      }
    },
  );

  it.each(["buffered", "streamed"] as const)(
    "settles a legacy %s turn rejected during prompt preparation",
    async (mode) => {
      const chatId = seedChat();
      const original = store.findChatById(chatId);
      const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
      let summaryCalls = 0;
      let answerCalls = 0;
      const model: ModelPort = {
        call: () => {
          summaryCalls += 1;
          replaceWithReadyRuntimeConfig(holder);
          return Promise.resolve(normalizedResponse("Preserve the current task."));
        },
        async *callStream(): AsyncGenerator<GatewayStreamChunk> {
          answerCalls += 1;
          yield await Promise.resolve({
            type: "done" as const,
            response: normalizedResponse("Must not run"),
          });
        },
      };
      const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
      await handler(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "Original task documentation. ".repeat(1200),
          }),
          captureRes().res,
        ),
        deps(model, {
          gatewayConfig: holder,
          contextProfile: deriveContextProfile({
            maxInputTokens: 4096,
            reservedOutputTokens: 1024,
            safetyMarginTokens: 128,
          }),
        }),
      );
      expect(summaryCalls).toBe(1);
      expect(answerCalls).toBe(0);
      expect(store.listMessages(chatId)).toHaveLength(0);
      expect(store.findChatById(chatId)?.updatedAt).toBe(original?.updatedAt);
    },
  );

  // #4698 review: only what the attempts sent decides the answer's memory note and disclosure.
  // Memory switched off after the last attempt went out with memory changes nothing about what
  // this answer received.
  it.each(["buffered", "streamed"] as const)(
    "keeps a %s answer's memory disclosure when Memory is switched off after its last attempt",
    async (mode) => {
      const memoryDir = join(tmp, `attempt-sent-${mode}`);
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      const fact = "I prefer fuchsia trestle tables.";
      const original = insertAcceptedMemory(memoryVault, fact);
      memoryVault.updateMemory(original.id, { pinned: true }, Date.now());
      const sent: string[] = [];
      const attempt = (request: GatewayCallRequest): void => {
        const refresh =
          request.refreshAttemptMessages ??
          ((messages): GatewayCallRequest["messages"] => messages);
        sent.push(JSON.stringify(refresh(request.messages)));
        // Between dispatch and the end of the answer.
        store.writeMemoryPersonSetting(false);
      };
      const model: ModelPort = {
        call(request): Promise<NormalizedResponse> {
          attempt(request);
          return Promise.resolve(normalizedResponse("Answer with memory."));
        },
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          attempt(request);
          yield await Promise.resolve({
            type: "done",
            response: normalizedResponse("Answer with memory."),
          });
        },
      };
      try {
        const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
        const captured = captureResWithEvents();
        const settled = await handler(
          routeContext(
            makeReq({
              chatId: seedChat(),
              projectPath: projectDir,
              modelId: CHAT_MODEL,
              content: "Which tables do I like?",
              memory: { enabled: true, context: {} },
            }),
            captured.res,
          ),
          deps(model, { memoryVault }),
        );
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain(fact);
        const answer = mode === "buffered" ? JSON.stringify(settled) : captured.writes.join("");
        expect(answer).toContain(fact);
        expect(answer).not.toContain('"enabled":false');
      } finally {
        store.writeMemoryPersonSetting(true);
        memoryVault.close();
      }
    },
  );

  // #4698 review: a retry after Memory was switched off goes out without the memory (relocated from
  // a refused attempt grant: the invariant is that no memory text reaches that retry).
  it("sends a retry without memory once memory is switched off before it", async () => {
    const memoryDir = join(tmp, "retry-memory-switch");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const fact = "I prefer ceramic blue cups.";
    const original = insertAcceptedMemory(memoryVault, fact);
    memoryVault.updateMemory(original.id, { pinned: true }, Date.now());
    const { model, recorded } = streamingModel("An answer.");
    try {
      await handleSendDesktopChatStream(
        routeContext(
          makeReq({
            chatId: seedChat(),
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "What should I use?",
            memory: { enabled: true, context: {} },
          }),
          captureRes().res,
        ),
        deps(model, { memoryVault }),
      );
      const sent = recorded.request;
      const refresh = sent?.refreshAttemptMessages;
      if (sent === undefined || refresh === undefined)
        throw new Error("expected a per-attempt refresh on the provider request");
      expect(JSON.stringify(refresh(sent.messages))).toContain(fact);
      store.writeMemoryPersonSetting(false);
      expect(JSON.stringify(refresh(sent.messages))).not.toContain(fact);
    } finally {
      store.writeMemoryPersonSetting(true);
      memoryVault.close();
    }
  });

  // Owner decision 2026-12-12: an overloaded gateway at peak hours is ridden out, and the person
  // sees calmly that Keiko waits, then that the model answers again, before the first token.
  it("rides out a gateway outage and tells the person Keiko keeps waiting", async () => {
    const captured = captureResWithEvents();
    const requests: GatewayCallRequest[] = [];
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("Unused")),
      async *callStream(request: GatewayCallRequest): AsyncGenerator<GatewayStreamChunk> {
        requests.push(request);
        request.retryObserver?.({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
        request.retryObserver?.({ kind: "scheduled", attempt: 2, retryPolicy: "outage-window" });
        await Promise.resolve();
        request.retryObserver?.({ kind: "settled", outcome: "answered" });
        yield { type: "delta", token: "Waited " };
        yield { type: "delta", token: "patiently." };
        yield { type: "done", response: normalizedResponse("Waited patiently.") };
      },
    };
    const result = await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId: seedChat(),
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Answer when the gateway has capacity again",
        }),
        captured.res,
      ),
      deps(model),
    );
    expect(result).toBe(STREAMING);
    expect(requests[0]?.outagePolicy).toBe("outage-window");
    const body = captured.writes.join("");
    const statusFrames = [...body.matchAll(/event: model-status\ndata: (.+)\n\n/gu)].map(
      (match) => match[1],
    );
    expect(statusFrames).toEqual(['{"state":"retrying"}', '{"state":"recovered"}']);
    expect(body.indexOf("event: model-status")).toBeLessThan(body.indexOf("event: token"));
    expect(body).toContain("event: done");
  });

  it.each(["buffered", "streamed"] as const)(
    "settles a legacy %s turn when final assembly cannot fit",
    async (mode) => {
      const chatId = seedChat();
      const original = store.findChatById(chatId);
      const calls: GatewayRequest[] = [];
      const model: ModelPort = {
        call: (request) => {
          calls.push(request);
          return Promise.resolve(normalizedResponse("Must not run"));
        },
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          calls.push(request);
          yield await Promise.resolve({
            type: "done",
            response: normalizedResponse("Must not run"),
          });
        },
      };
      const selection = vi
        .spyOn(promptBudget, "selectGatewayPromptAssembly")
        .mockReturnValue(undefined);
      try {
        const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
        await handler(
          routeContext(
            makeReq({
              chatId,
              projectPath: projectDir,
              modelId: CHAT_MODEL,
              content: "Current question",
            }),
            captureRes().res,
          ),
          deps(model),
        );
        expect(selection).toHaveBeenCalled();
        expect(calls).toHaveLength(0);
        expect(store.listMessages(chatId)).toHaveLength(0);
        expect(store.findChatById(chatId)?.updatedAt).toBe(original?.updatedAt);
      } finally {
        selection.mockRestore();
      }
    },
  );

  it.each([
    ["buffered", "timeout"],
    ["streamed", "timeout"],
    ["buffered", "provider"],
    ["streamed", "provider"],
    ["buffered", "overflow"],
    ["streamed", "overflow"],
    ["buffered", "cancelled"],
    ["streamed", "cancelled"],
  ] as const)("settles every legacy %s preparation failure: %s", async (mode, failure) => {
    const chatId = seedChat();
    const original = store.findChatById(chatId);
    const req = makeReq({
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Original task documentation. ".repeat(1200),
    });
    let preparationCalls = 0;
    let answerCalls = 0;
    const model: ModelPort = {
      call: (): Promise<NormalizedResponse> => {
        preparationCalls += 1;
        if (failure === "cancelled") {
          req.emit("aborted");
          return Promise.reject(new CancelledError("Preparation cancelled"));
        }
        if (failure === "provider")
          return Promise.reject(new ProviderError("Preparation unavailable", 503));
        if (failure === "overflow")
          return Promise.reject(new ContextOverflowError("Preparation overflow"));
        return Promise.reject(new TimeoutError("Preparation timed out"));
      },
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        answerCalls += 1;
        yield await Promise.resolve({ type: "done", response: normalizedResponse("Must not run") });
      },
    };
    const response = captureRes();
    const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
    await handler(
      routeContext(req, response.res),
      deps(model, {
        contextProfile: deriveContextProfile({
          maxInputTokens: 4096,
          reservedOutputTokens: 1024,
          safetyMarginTokens: 128,
        }),
      }),
    );
    expect(preparationCalls).toBe(1);
    expect(answerCalls).toBe(0);
    // The cancelled HTTP result can precede rollback; the next turn must see settled state.
    await runSerializedChatTurn(
      { store },
      chatId,
      new AbortController().signal,
      () => {
        expect(store.listMessages(chatId)).toHaveLength(0);
        expect(store.findChatById(chatId)?.updatedAt).toBe(original?.updatedAt);
      },
      undefined,
      "test-chat-turn",
    );
  });

  it.each([
    ["buffered", "timeout"],
    ["streamed", "timeout"],
    ["regenerated", "timeout"],
    ["buffered", "cancelled"],
    ["streamed", "cancelled"],
    ["regenerated", "cancelled"],
  ] as const)("records context selection before %s generation is %s", async (mode, failure) => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const captured = captureResWithEvents();
    const atProvider: ServerLogEvent[] = [];
    let sent: GatewayCallRequest | undefined;
    const fail = (): never => {
      atProvider.push(...sink.events.filter((event) => event.op === "chat.context.selected"));
      if (failure === "cancelled") captured.emitClose();
      throw failure === "timeout" ? new TimeoutError("fixture") : new CancelledError("fixture");
    };
    const model: ModelPort = {
      call: (request) => {
        sent = request;
        return Promise.resolve().then(fail);
      },
      callStream: async function* (request): AsyncGenerator<GatewayStreamChunk> {
        sent = request;
        yield await Promise.resolve().then(fail);
      },
    };
    const dependencies = deps(model, {
      contextProfile: deriveContextProfile({
        maxInputTokens: 32_000,
        reservedOutputTokens: 4_096,
        safetyMarginTokens: 1_024,
      }),
    });
    const fixture = contextSelectionFixture(dependencies, mode === "regenerated");
    const ctx = {
      ...routeContext(makeReq(fixture.request), captured.res),
      correlationId: "context-selection-failed-turn",
    };
    const handlers = {
      buffered: handleSendDesktopChat,
      streamed: handleSendDesktopChatStream,
      regenerated: handleRegenerateDesktopChat,
    };
    await handlers[mode](ctx, dependencies);
    expect(atProvider).toHaveLength(1);
    expect(sink.events.filter((event) => event.op === "chat.context.selected")).toEqual(atProvider);
    if (sent === undefined) throw new TypeError("Missing provider request");
    assertContextSelectionEvidence(
      atProvider[0],
      fixture.expected(),
      countGatewayPromptTokens(
        sent,
        currentContextProfileForModel(dependencies, CHAT_MODEL)?.tokenAccounting,
      ),
    );
  });

  it("rejects a tokenless plain stream on a grounded chat before admission or SSE", async () => {
    const chatId = seedChat();
    store.updateChat(chatId, {
      connectedScopes: [{ kind: "files", relativePaths: ["src/index.ts"], connectedAtMs: 10 }],
    });
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("must not run")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamCalls += 1;
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const captured = captureRes();

    const result = await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Do not bypass repository grounding",
        }),
        captured.res,
      ),
      deps(model),
    );

    expect(result).toMatchObject({ status: 409 });
    expect(captured.status).toBeUndefined();
    expect(captured.writes).toEqual([]);
    expect(streamCalls).toBe(0);
    expect(store.listMessages(chatId)).toEqual([]);
  });

  it("fails a captured canonical stream closed when the grounding scope changes", async () => {
    const chatId = seedChat();
    const capturedScopeIdentity = store.findChatById(chatId)?.groundingScopeIdentity;
    if (capturedScopeIdentity === undefined) throw new Error("expected a projected scope identity");
    store.updateChat(chatId, {
      connectedScopes: [{ kind: "files", relativePaths: ["src/index.ts"], connectedAtMs: 10 }],
    });
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("must not run")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamCalls += 1;
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const captured = captureRes();

    const result = await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Keep the final but do not answer against changed scope",
          clientTurnId: "stream-scope-drift",
          expectedGroundingScopeIdentity: capturedScopeIdentity,
        }),
        captured.res,
      ),
      deps(model),
    );

    expect(result).toMatchObject({ status: 409 });
    expect(captured.status).toBeUndefined();
    expect(captured.writes).toEqual([]);
    expect(streamCalls).toBe(0);
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", content: "Keep the final but do not answer against changed scope" },
    ]);
  });

  it("rejects a closed stream before admission and admits the same id after restore", async () => {
    const chatId = seedChat();
    store.updateChat(chatId, { status: "closed" });
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("must not run")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamCalls += 1;
        yield { type: "done", response: normalizedResponse("restored stream answer") };
      },
    };
    const sharedDeps = deps(model);
    const request = {
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "Stream only after restore.",
      clientTurnId: "closed-stream-turn",
    };
    const closedCapture = captureRes();
    const closed = await handleSendDesktopChatStream(
      routeContext(makeReq(request), closedCapture.res),
      sharedDeps,
    );

    expect(closed).toMatchObject({
      status: 409,
      body: { error: { code: "CHAT_CLOSED" } },
    });
    expect(closedCapture.status).toBeUndefined();
    expect(streamCalls).toBe(0);
    expect(store.listMessages(chatId)).toHaveLength(0);

    store.updateChat(chatId, { status: "open" });
    const restoredCapture = captureRes();
    const restored = await handleSendDesktopChatStream(
      routeContext(makeReq(request), restoredCapture.res),
      sharedDeps,
    );
    expect(restored).toBe(STREAMING);
    expect(streamCalls).toBe(1);
    expect(store.listMessages(chatId)).toHaveLength(2);

    store.updateChat(chatId, { status: "closed" });
    const replayCapture = captureRes();
    const replay = await handleSendDesktopChatStream(
      routeContext(makeReq(request), replayCapture.res),
      sharedDeps,
    );
    expect(replay).toBe(STREAMING);
    expect(streamCalls).toBe(1);
    expect(store.listMessages(chatId)).toHaveLength(2);
  });

  it("does not duplicate a legacy Composer user when streaming falls back to buffered", async () => {
    const chatId = seedChat();
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("buffered fallback")),
    };
    const sharedDeps = deps(model);
    const request = {
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "fallback without a client turn id",
    };
    const streamRes = captureRes();

    const streamResult = await handleSendDesktopChatStream(
      routeContext(makeReq(request), streamRes.res),
      sharedDeps,
    );
    expect(streamResult).toMatchObject({ status: 400 });
    expect(store.listMessages(chatId)).toEqual([]);

    const buffered = await handleSendDesktopChat(
      routeContext(makeReq(request), captureRes().res),
      sharedDeps,
    );
    expect(buffered.status).toBe(200);
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", content: "fallback without a client turn id" },
      { role: "assistant", content: "buffered fallback" },
    ]);
  });

  it("rejects a legacy buffered send without a provider before persisting", async () => {
    const chatId = seedChat();
    const sharedDeps = deps(
      { call: () => Promise.resolve(normalizedResponse("unused")) },
      { modelPortFactory: () => undefined },
    );

    const result = await handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "legacy buffered without provider",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );

    // NO_MODEL for a legacy request cannot settle a turn (no clientTurnId), so it must be
    // rejected BEFORE admission persists the user message — no orphan in the conversation.
    expect(result).toMatchObject({ status: 400, body: { error: { code: "NO_MODEL" } } });
    expect(store.listMessages(chatId)).toEqual([]);
  });

  it("shares one canonical turn identity across SSE fallback and buffered replay", async () => {
    const chatId = seedChat();
    let bufferedCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        bufferedCalls += 1;
        return Promise.resolve(normalizedResponse("canonical buffered answer"));
      },
    };
    const sharedDeps = deps(model);
    const request = {
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "retry this semantic turn through the buffered transport",
      clientTurnId: "cross-transport-canonical-turn",
    };

    const unsupported = await handleSendDesktopChatStream(
      routeContext(makeReq(request), captureRes().res),
      sharedDeps,
    );
    expect(unsupported).toMatchObject({
      status: 400,
      body: { error: { code: "STREAMING_UNSUPPORTED" } },
    });
    expect(store.listMessages(chatId)).toMatchObject([{ role: "user", content: request.content }]);

    await expect(
      handleSendDesktopChat(routeContext(makeReq(request), captureRes().res), sharedDeps),
    ).resolves.toMatchObject({ status: 200 });
    const persistedIds = store.listMessages(chatId).map((message) => message.id);
    expect(bufferedCalls).toBe(1);
    expect(persistedIds).toHaveLength(2);

    const replayCapture = captureRes();
    await expect(
      handleSendDesktopChatStream(routeContext(makeReq(request), replayCapture.res), sharedDeps),
    ).resolves.toBe(STREAMING);
    const replay = parseSse(replayCapture.writes).find((record) => record.event === "done")
      ?.data as { readonly messages: readonly { readonly id: string }[] } | undefined;
    expect(replay?.messages.map((message) => message.id)).toEqual(persistedIds);
    expect(bufferedCalls).toBe(1);
    expect(store.listMessages(chatId)).toHaveLength(2);
  });

  it("serializes buffered and streamed turns that target the same chat", async () => {
    const chatId = seedChat();
    const firstResponse = deferred<NormalizedResponse>();
    const firstStarted = deferred<undefined>();
    let streamCalls = 0;
    let streamedRequest: GatewayRequest | undefined;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        firstStarted.resolve(undefined);
        return firstResponse.promise;
      },
      async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
        streamCalls += 1;
        streamedRequest = request;
        await Promise.resolve();
        yield { type: "done", response: normalizedResponse("second answer") };
      },
    };
    const sharedDeps = deps(model);
    const firstRes = captureRes();
    const first = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "first question",
          clientTurnId: "first-turn",
        }),
        firstRes.res,
      ),
      sharedDeps,
    );
    await firstStarted.promise;

    const secondRes = captureRes();
    const second = handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "second question",
          clientTurnId: "second-turn",
        }),
        secondRes.res,
      ),
      sharedDeps,
    );
    // This is an event-loop barrier, not a timing wait: it lets the fully buffered request body and
    // all resulting promise continuations reach the chat serializer while the first model is gated.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(streamCalls).toBe(0);
    expect(store.listMessages(chatId).map((entry) => entry.content)).toEqual(["first question"]);

    firstResponse.resolve(normalizedResponse("first answer"));
    await expect(first).resolves.toMatchObject({ status: 200 });
    await expect(second).resolves.toBe(STREAMING);
    expect(streamCalls).toBe(1);
    expect(streamedRequest?.messages.map((entry) => entry.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(store.listMessages(chatId).map((entry) => entry.content)).toEqual([
      "first question",
      "first answer",
      "second question",
      "second answer",
    ]);
  });

  describe("a streamed turn queued behind the same chat (Codex review #5)", () => {
    // Holds the chat with a gated buffered turn, then sends a streamed turn for the same chat and
    // lets the hold open its stream before the first turn settles.
    async function queuedStream(
      model: ModelPort,
      sharedDeps: UiHandlerDeps = deps(model),
    ): Promise<{
      readonly captured: CapturedResWithEvents;
      readonly second: Promise<HandlerOutcome>;
      readonly finishFirst: () => Promise<void>;
    }> {
      const chatId = seedChat();
      const firstResponse = deferred<NormalizedResponse>();
      const firstStarted = deferred<undefined>();
      const gated: ModelPort = {
        ...model,
        call(request, options): Promise<NormalizedResponse> {
          if (request.messages.some((entry) => entry.content === "first question")) {
            firstStarted.resolve(undefined);
            return firstResponse.promise;
          }
          return model.call(request, options);
        },
      };
      const factory = sharedDeps.modelPortFactory;
      const gatedDeps: UiHandlerDeps = {
        ...sharedDeps,
        modelPortFactory: (modelId) => (factory(modelId) === model ? gated : factory(modelId)),
      };
      const first = handleSendDesktopChat(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "first question",
          }),
          captureRes().res,
        ),
        gatedDeps,
      );
      await firstStarted.promise;
      const captured = captureResWithEvents();
      Object.defineProperty(captured.res, "headersSent", {
        get: (): boolean => captured.status !== undefined,
      });
      const second = handleSendDesktopChatStream(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "second question",
            clientTurnId: "queued-turn",
          }),
          captured.res,
        ),
        gatedDeps,
      );
      await vi.advanceTimersByTimeAsync(QUEUED_STREAM_OPEN_MS);
      return {
        captured,
        second,
        finishFirst: async (): Promise<void> => {
          firstResponse.resolve(normalizedResponse("first answer"));
          await expect(first).resolves.toMatchObject({ status: 200 });
        },
      };
    }

    it("opens its stream while it waits and then streams the answer on it", async () => {
      vi.useFakeTimers();
      try {
        const model: ModelPort = {
          call: () => Promise.resolve(normalizedResponse("unused")),
          async *callStream(): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            yield { type: "done", response: normalizedResponse("second answer") };
          },
        };
        const queued = await queuedStream(model);
        expect(queued.captured.status).toBe(200);
        expect(eventFrames(parseSse(queued.captured.writes))).toEqual([]);
        await queued.finishFirst();
        await expect(queued.second).resolves.toBe(STREAMING);
        expect(eventFrames(parseSse(queued.captured.writes))).toEqual([
          expect.objectContaining({ event: "done" }),
        ]);
        expect(queued.captured.ended).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends an opened stream with the refusal a status would have carried", async () => {
      vi.useFakeTimers();
      try {
        const callOnly: ModelPort = { call: () => Promise.resolve(normalizedResponse("unused")) };
        const queued = await queuedStream(callOnly);
        await queued.finishFirst();
        await expect(queued.second).resolves.toBe(STREAMING);
        expect(eventFrames(parseSse(queued.captured.writes))).toEqual([
          expect.objectContaining({
            event: "error",
            data: expect.objectContaining({ code: "STREAMING_UNSUPPORTED" }) as unknown,
          }),
        ]);
        expect(queued.captured.ended).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends an opened stream with a redacted error when the turn fails before it starts", async () => {
      vi.useFakeTimers();
      try {
        const model: ModelPort = {
          call: () => Promise.resolve(normalizedResponse("unused")),
          async *callStream(): AsyncGenerator<GatewayStreamChunk> {
            await Promise.resolve();
            yield { type: "done", response: normalizedResponse("never") };
          },
        };
        let failNext = false;
        const sharedDeps = deps(model, {
          modelPortFactory: (): ModelPort => {
            if (failNext) throw new Error("raw factory detail");
            return model;
          },
        });
        const queued = await queuedStream(model, sharedDeps);
        failNext = true;
        await queued.finishFirst().catch(() => undefined);
        await expect(queued.second).resolves.toBe(STREAMING);
        const frames = eventFrames(parseSse(queued.captured.writes));
        expect(frames).toEqual([
          expect.objectContaining({
            event: "error",
            data: expect.objectContaining({ code: "INTERNAL" }) as unknown,
          }),
        ]);
        expect(queued.captured.writes.join("")).not.toContain("raw factory detail");
        expect(queued.captured.ended).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("revalidates the chat title and selected model after waiting for the chat turn lock", async () => {
    const chat = store.createChat(projectDir, "New chat", CHAT_MODEL);
    const firstResponse = deferred<NormalizedResponse>();
    const firstStarted = deferred<undefined>();
    let alternateCalls = 0;
    let defaultCalls = 0;
    const alternateModel: ModelPort = {
      call(): Promise<NormalizedResponse> {
        alternateCalls += 1;
        if (alternateCalls === 1) {
          firstStarted.resolve(undefined);
          return firstResponse.promise;
        }
        return Promise.resolve(normalizedResponse("second answer", ALTERNATE_CHAT_MODEL));
      },
    };
    const defaultModel: ModelPort = {
      call(): Promise<NormalizedResponse> {
        defaultCalls += 1;
        return Promise.resolve(normalizedResponse("stale-model answer"));
      },
    };
    const sharedDeps = deps(defaultModel, {
      config: twoChatModelConfig(),
      modelPortFactory: (modelId) =>
        modelId === ALTERNATE_CHAT_MODEL ? alternateModel : defaultModel,
    });
    const first = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId: chat.id,
          projectPath: projectDir,
          modelId: ALTERNATE_CHAT_MODEL,
          content: "first question",
          clientTurnId: "fresh-chat-first",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await firstStarted.promise;
    const second = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId: chat.id,
          projectPath: projectDir,
          content: "second question",
          clientTurnId: "fresh-chat-second",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    firstResponse.resolve(normalizedResponse("first answer", ALTERNATE_CHAT_MODEL));
    await expect(first).resolves.toMatchObject({ status: 200 });
    await expect(second).resolves.toMatchObject({ status: 200 });

    expect(alternateCalls).toBe(2);
    expect(defaultCalls).toBe(0);
    expect(store.findChatById(chat.id)).toMatchObject({
      title: "first question",
      selectedModel: ALTERNATE_CHAT_MODEL,
    });
  });

  it("waits before validating an SSE turn against a selected model changed by its predecessor", async () => {
    const chat = store.createChat(projectDir, "Existing chat", "retired-chat-model");
    const firstResponse = deferred<NormalizedResponse>();
    const firstStarted = deferred<undefined>();
    let bufferedCalls = 0;
    let streamCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        bufferedCalls += 1;
        firstStarted.resolve(undefined);
        return firstResponse.promise;
      },
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamCalls += 1;
        yield { type: "done", response: normalizedResponse("streamed after model refresh") };
      },
    };
    const sharedDeps = deps(model);
    const first = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId: chat.id,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "select the valid model",
          clientTurnId: "selected-model-first",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await firstStarted.promise;
    const captured = captureRes();
    const second = handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId: chat.id,
          projectPath: projectDir,
          content: "use the refreshed selected model",
          clientTurnId: "selected-model-second",
        }),
        captured.res,
      ),
      sharedDeps,
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(streamCalls).toBe(0);

    firstResponse.resolve(normalizedResponse("selection committed"));
    await expect(first).resolves.toMatchObject({ status: 200 });
    await expect(second).resolves.toBe(STREAMING);
    expect(bufferedCalls).toBe(1);
    expect(streamCalls).toBe(1);
    expect(parseSse(captured.writes).map((record) => record.event)).toContain("done");
  });

  it("does not persist an assistant when a buffered provider resolves after disconnect", async () => {
    const chatId = seedChat();
    const response = deferred<NormalizedResponse>();
    const started = deferred<undefined>();
    let observedSignal: AbortSignal | undefined;
    let modelCalls = 0;
    const modelRequests: GatewayRequest[] = [];
    const model: ModelPort = {
      call(request, signal): Promise<NormalizedResponse> {
        modelCalls += 1;
        modelRequests.push(request);
        observedSignal = signal;
        started.resolve(undefined);
        return response.promise;
      },
    };
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "keep the transcript only",
          clientTurnId: "buffered-disconnect",
        }),
        captured.res,
      ),
      deps(model),
    );
    await started.promise;

    captured.emitClose();
    expect(observedSignal?.aborted).toBe(true);
    await expect(outcome).resolves.toMatchObject({
      status: 499,
      body: { error: { code: "REQUEST_CANCELLED" } },
    });
    const successor = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "successor waits for cancelled provider",
          clientTurnId: "buffered-successor",
        }),
        captureRes().res,
      ),
      deps(model),
    );
    await Promise.resolve();
    expect(modelCalls).toBe(1);
    response.resolve(normalizedResponse("successor answer"));

    await expect(successor).resolves.toMatchObject({ status: 200 });
    expect(modelCalls).toBe(2);
    expect(modelRequests[1]?.messages).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "user", content: "keep the transcript only" }),
      ]),
    );
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", content: "keep the transcript only", turnState: "cancelled" },
      { role: "user", content: "successor waits for cancelled provider" },
      { role: "assistant", content: "successor answer" },
    ]);
    expect(
      store.inspectChatTurn(
        chatId,
        "buffered-disconnect",
        canonicalPlainTurnIdentity(chatId, "keep the transcript only"),
      ).kind,
    ).toBe("conflict");
  });

  it("maps a generic buffered provider abort rejection to a canonical cancellation", async () => {
    const chatId = seedChat();
    const started = deferred<undefined>();
    const model: ModelPort = {
      call(_request, signal): Promise<NormalizedResponse> {
        started.resolve(undefined);
        return new Promise<NormalizedResponse>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("provider emitted a generic abort error"));
            },
            { once: true },
          );
        });
      },
    };
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "generic provider abort",
          clientTurnId: "generic-provider-abort",
        }),
        captured.res,
      ),
      deps(model),
    );
    await started.promise;

    captured.emitClose();

    await expect(outcome).resolves.toMatchObject({ status: 499 });
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", content: "generic provider abort", turnState: "cancelled" },
    ]);
    expect(
      store.inspectChatTurn(
        chatId,
        "generic-provider-abort",
        canonicalPlainTurnIdentity(chatId, "generic provider abort"),
      ).kind,
    ).toBe("retryable");
  });

  it.each([
    { label: "legacy turn", clientTurnId: undefined },
    { label: "canonical turn", clientTurnId: "buffered-memory-disconnect" },
  ])(
    "keeps $label assistant-free when cancellation lands during memory preparation",
    async (testCase) => {
      const chatId = seedChat();
      const memoryDir = join(tmp, `memory-${testCase.label.replace(" ", "-")}`);
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      const embedding = deferred<OpenAIEmbeddingOutcome>();
      const embeddingStarted = deferred<undefined>();
      let modelFinished = false;
      let modelCalls = 0;
      const model: ModelPort = {
        call(): Promise<NormalizedResponse> {
          modelCalls += 1;
          modelFinished = true;
          return Promise.resolve(normalizedResponse("assistant must remain uncommitted"));
        },
      };
      const sharedDeps = deps(model, {
        config: chatAndEmbeddingConfig(),
        memoryVault,
        localKnowledgeEmbeddingRequest: () => {
          if (modelFinished) {
            embeddingStarted.resolve(undefined);
            return embedding.promise;
          }
          return Promise.resolve({
            ok: true,
            value: {
              vector: Float32Array.from([1, 0]),
              modelId: "text-embedding-3-small",
            },
          });
        },
      });
      const captured = captureResWithEvents();
      const outcome = handleSendDesktopChat(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            content: "Remember that deployment waits for green CI.",
            memory: { enabled: true, budgetTokens: 900, context: {} },
            ...(testCase.clientTurnId === undefined ? {} : { clientTurnId: testCase.clientTurnId }),
          }),
          captured.res,
        ),
        sharedDeps,
      );
      await embeddingStarted.promise;

      captured.emitClose();
      await expect(outcome).resolves.toMatchObject({ status: 499 });
      expect(store.listMessages(chatId)).toMatchObject([
        { role: "user", content: "Remember that deployment waits for green CI." },
      ]);
      const successor = handleSendDesktopChat(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            content: `successor after ${testCase.label}`,
            clientTurnId: `successor-${testCase.label.replace(" ", "-")}`,
          }),
          captureRes().res,
        ),
        sharedDeps,
      );
      await Promise.resolve();
      expect(modelCalls).toBe(1);
      embedding.resolve({
        ok: true,
        value: {
          vector: Float32Array.from([1, 0]),
          modelId: "text-embedding-3-small",
        },
      });

      await expect(successor).resolves.toMatchObject({ status: 200 });
      expect(modelCalls).toBe(2);
      expect(store.listMessages(chatId)).toMatchObject([
        { role: "user", content: "Remember that deployment waits for green CI." },
        { role: "user", content: `successor after ${testCase.label}` },
        { role: "assistant", content: "assistant must remain uncommitted" },
      ]);
      if (testCase.clientTurnId !== undefined) {
        expect(
          store.inspectChatTurn(
            chatId,
            testCase.clientTurnId,
            canonicalPlainTurnIdentity(chatId, "Remember that deployment waits for green CI.", {
              memory: { enabled: true, budgetTokens: 900 },
            }),
          ).kind,
        ).toBe("conflict");
      }
      memoryVault.close();
    },
  );

  // #4214: a streamed turn refuses a remember and tells the answer memory is off, with the closed
  // outcome in the final event, whichever switch is off.
  it.each([
    [
      "operator off",
      { memoryOperatorSwitch: "off" as const },
      "allowed" as const,
      "memory-off-operator",
    ],
    [
      "operator invalid",
      { memoryOperatorSwitch: "invalid" as const },
      "allowed" as const,
      "memory-off-operator",
    ],
    ["person off", {}, "off" as const, "memory-off-person"],
    ["person undecided", {}, "undecided" as const, "memory-off-person"],
  ])(
    "refuses a streamed remember and stores nothing when %s",
    async (_name, extra, decision, reason) => {
      const chatId = seedChat();
      const memoryDir = join(tmp, "stream-memory-switch");
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      const prompts: string[] = [];
      const model: ModelPort = {
        call: () => Promise.resolve(normalizedResponse("unused")),
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          await Promise.resolve();
          prompts.push(request.messages.map((message) => message.content).join("\n"));
          yield { type: "done", response: normalizedResponse("streamed answer") };
        },
      };
      const sharedDeps = deps(model, { memoryVault, ...extra });
      stateMemoryDecision(sharedDeps.store, decision);
      const captured = captureResWithEvents();
      await handleSendDesktopChatStream(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            content: "remember that I prefer zebra-striped tables",
            memory: { enabled: true, context: {} },
          }),
          captured.res,
        ),
        sharedDeps,
      );
      const frames = captured.writes.join("");
      expect(frames).toContain(`"reason":"${reason}"`);
      expect(frames).toContain('"explicitStatement":true');
      expect(prompts.join("\n")).toContain(CONVERSATION_MEMORY_OFF_NOTICE);
      expect(
        memoryVault.listMemoriesAcrossScopes(memoryVault.listMemoryScopes(), {
          includeExpired: true,
        }),
      ).toEqual([]);
      memoryVault.close();
    },
  );

  it("keeps a streamed assistant uncommitted when cancellation lands during memory preparation", async () => {
    const chatId = seedChat();
    const memoryDir = join(tmp, "stream-memory-disconnect");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const embeddingStarted = deferred<undefined>();
    let streamFinished = false;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamFinished = true;
        yield { type: "done", response: normalizedResponse("stream must remain uncommitted") };
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      memoryVault,
      localKnowledgeEmbeddingRequest: () => {
        if (streamFinished) {
          embeddingStarted.resolve(undefined);
          return embedding.promise;
        }
        return Promise.resolve({
          ok: true,
          value: {
            vector: Float32Array.from([1, 0]),
            modelId: "text-embedding-3-small",
          },
        });
      },
    });
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "Remember that streamed deployment also waits for green CI.",
          clientTurnId: "stream-memory-disconnect",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captured.res,
      ),
      sharedDeps,
    );
    await embeddingStarted.promise;

    captured.emitClose();
    embedding.resolve({
      ok: true,
      value: {
        vector: Float32Array.from([1, 0]),
        modelId: "text-embedding-3-small",
      },
    });

    await expect(outcome).resolves.toBe(STREAMING);
    expect(parseSse(captured.writes).map((record) => record.event)).not.toContain("done");
    expect(store.listMessages(chatId)).toMatchObject([
      {
        role: "user",
        content: "Remember that streamed deployment also waits for green CI.",
      },
    ]);
    // The handler returns once the reader is gone; the turn settles when capture finishes.
    await vi.waitFor(() => {
      expect(
        store.inspectChatTurn(
          chatId,
          "stream-memory-disconnect",
          canonicalPlainTurnIdentity(
            chatId,
            "Remember that streamed deployment also waits for green CI.",
            { memory: { enabled: true, budgetTokens: 900 } },
          ),
        ).kind,
      ).toBe("retryable");
    });
    expect(store.listMessages(chatId)).toHaveLength(1);
    memoryVault.close();
  });

  it("does not start a provider stream after cancellation during memory retrieval", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const memoryDir = join(tmp, "stream-memory-retrieval-disconnect");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "retrieve this candidate before streaming");
    const embedding = pausedMemoryQuery();
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamCalls += 1;
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      memoryVault,
      localKnowledgeEmbeddingRequest: embedding.request,
    });
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "retrieve memory before streaming",
          clientTurnId: "stream-memory-retrieval-disconnect",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captured.res,
      ),
      sharedDeps,
    );
    await expect(Promise.race([embedding.started, outcome])).resolves.toBeUndefined();

    captured.emitClose();
    embedding.releaseAfterDisconnect();

    await expect(outcome).resolves.toBe(STREAMING);
    // The disconnect can return before the serialized memory work settles the turn.
    await vi.waitFor(() => {
      expect(
        store.inspectChatTurn(
          chatId,
          "stream-memory-retrieval-disconnect",
          canonicalPlainTurnIdentity(chatId, "retrieve memory before streaming", {
            memory: { enabled: true, budgetTokens: 900 },
          }),
        ).kind,
      ).toBe("retryable");
    });
    expect(streamCalls).toBe(0);
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", content: "retrieve memory before streaming" },
    ]);
    memoryVault.close();
    expect(embedding.cancel).toHaveBeenCalledTimes(1);
    expect(sink.events.filter(({ op }) => op === "embedding.memory.failed")).toMatchObject([
      { errorKind: "cancelled", extra: { failureKind: "cancelled" } },
    ]);
  });

  it("logs a streamed send rejected by the admission-time readiness observation", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const holder = readyRuntimeGatewayConfig(customModelConfig(CHAT_MODEL));
    holder.clearVerifiedCapability(CHAT_MODEL, holder.generation());
    const streaming = streamingModel("must not run");
    const captured = captureRes();
    const outcome = await handleSendDesktopChatStream(
      {
        ...routeContext(
          makeReq({ chatId, projectPath: projectDir, content: "private user turn" }),
          captured.res,
        ),
        correlationId: "corr-stream-admission-unready",
      },
      deps(streaming.model, { gatewayConfig: holder }),
    );

    expect(outcome).toMatchObject({
      status: 400,
      body: { error: { code: "CONVERSATION_MODEL_NOT_READY" } },
    });
    expect(streaming.calls.count).toBe(0);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        op: "chat.send.rejected",
        correlationId: "corr-stream-admission-unready",
        errorKind: "unavailable",
      }),
    );
    expect(JSON.stringify(sink.events)).not.toContain("private user turn");
  });

  it.each(["buffered", "streamed"] as const)(
    "rejects a mixed attachment overflow before %s admission without consuming the image",
    async (transport) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const chatId = seedChat();
      const gateway = streamingModel("Must not dispatch");
      const buffered = vi.spyOn(gateway.model, "call");
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      const documents = Array.from({ length: 16 }, (_, index) => ({
        kind: "document",
        mimeType: "text/plain",
        sizeBytes: 2,
        id: `document-${String(index)}`,
      }));
      const image = { kind: "image", mimeType: "image/png", sizeBytes: 10, id: "private-image" };
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        content: "private question",
        clientTurnId: "mixed-overflow",
        attachments: [...documents, image],
        attachmentIntent: "deliver-images-to-selected-model",
      });
      const result = await handlers[transport](
        { ...routeContext(req, captureResWithEvents().res), correlationId: "corr-mixed-limit" },
        deps(gateway.model),
      );
      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
      expect(store.listMessages(chatId)).toHaveLength(0);
      expect(buffered).not.toHaveBeenCalled();
      expect(gateway.calls.count).toBe(0);
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          op: "chat.send.rejected",
          correlationId: "corr-mixed-limit",
          errorKind: "invalid-request",
          extra: expect.objectContaining({ reason: "attachment-limit" }) as unknown,
        }),
      );
      expect(JSON.stringify(sink.events)).not.toMatch(/private question|private-image/u);
    },
  );

  it.each(["buffered", "streamed"] as const)(
    "applies the attachment count at the %s request boundary, including context-only requests",
    async (transport) => {
      const chatId = seedChat();
      const gateway = streamingModel("Accepted at the limit");
      const handlers = { buffered: handleSendDesktopChat, streamed: handleSendDesktopChatStream };
      const documents = Array.from({ length: 16 }, (_, index) => ({
        kind: "document",
        mimeType: "text/plain",
        sizeBytes: 2,
        extractedBytes: 2,
        id: `document-${String(index)}`,
        displayName: "note.txt",
        text: "ok",
        truncated: false,
      }));
      const body = { chatId, projectPath: projectDir, content: "Question" };
      const send = (
        payload: Record<string, unknown>,
      ): ReturnType<typeof handleSendDesktopChatStream> =>
        handlers[transport](
          routeContext(makeReq({ ...body, ...payload }), captureResWithEvents().res),
          deps(gateway.model),
        );
      expect(await send({ documentContext: [...documents, documents[0]] })).toMatchObject({
        status: 400,
        body: { error: { code: "BAD_REQUEST" } },
      });
      expect(store.listMessages(chatId)).toHaveLength(0);
      await send({ attachments: documents, documentContext: documents });
      expect(store.listMessages(chatId)).toHaveLength(2);
      expect(store.listMessages(chatId)[0]?.documentContext).toHaveLength(16);
    },
  );

  it("logs regeneration rejected by the admission-time readiness observation", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    seedMessage(chatId, "user", "private regeneration question");
    seedMessage(chatId, "assistant", "private regeneration answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    const holder = readyRuntimeGatewayConfig(customModelConfig(CHAT_MODEL));
    holder.recordVerifiedCapability(
      CHAT_MODEL,
      { conversationReady: false },
      new Date().toISOString(),
      holder.generation(),
    );
    const outcome = await handleRegenerateDesktopChat(
      {
        ...routeContext(
          makeReq({ chatId, projectPath: projectDir, assistantMessageId: assistant.id }),
          captureRes().res,
        ),
        correlationId: "corr-regeneration-admission-unready",
      },
      deps(streamingModel("must not run").model, { gatewayConfig: holder }),
    );

    expect(outcome).toMatchObject({
      status: 400,
      body: { error: { code: "CONVERSATION_MODEL_NOT_READY" } },
    });
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        op: "chat.regeneration.rejected",
        correlationId: "corr-regeneration-admission-unready",
        errorKind: "unavailable",
        // A check ran for this model in this process and failed: the refusal says so, so it never
        // reads like a refusal without any check (#3557, the live dev log after a BFF restart).
        extra: expect.objectContaining({
          reason: "readiness",
          modelIdDigest: CHAT_MODEL_DIGEST,
          readinessObservation: "not-ready",
        }) as unknown,
      }),
    );
    expect(JSON.stringify(sink.events)).not.toContain("private regeneration question");
  });

  it.each(["buffered", "streamed", "regenerated"] as const)(
    "cancels a %s readiness waiter on source change without cancelling the shared probe",
    async (surface) => {
      const chatId = seedChat();
      seedMessage(chatId, "user", "Earlier question");
      seedMessage(chatId, "assistant", "Earlier answer");
      const history = store.listMessages(chatId);
      const holder = readyRuntimeGatewayConfig(customModelConfig(CHAT_MODEL));
      holder.clearVerifiedCapability(CHAT_MODEL, holder.generation());
      const response = deferred<Response>();
      const events: ServerLogEvent[] = [];
      let probeSignal: AbortSignal | null | undefined;
      const model = streamingModel("must not run");
      const handlerDeps = deps(model.model, {
        gatewayConfig: holder,
        gatewayReadinessFetch: (_input, init): Promise<Response> => {
          probeSignal = init?.signal;
          return response.promise;
        },
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
      });
      initializeConfiguredConversationReadiness(handlerDeps, "scope-readiness-proof");
      const body =
        surface === "regenerated"
          ? { chatId, projectPath: projectDir, assistantMessageId: history.at(-1)?.id }
          : { chatId, projectPath: projectDir, content: "New question" };
      const handlers = {
        buffered: handleSendDesktopChat,
        streamed: handleSendDesktopChatStream,
        regenerated: handleRegenerateDesktopChat,
      };
      const pending = handlers[surface](routeContext(makeReq(body), captureRes().res), handlerDeps);
      let outcome: Awaited<typeof pending> | undefined;
      void pending.then((result) => {
        outcome = result;
      });
      try {
        await vi.waitFor(() => {
          expect(events.some((event) => event.op === "gateway.readiness.automatic.joined")).toBe(
            true,
          );
        });
        const patch = await handleUpdateChat(
          {
            ...routeContext(
              makeReq({
                connectedScopes: [{ kind: "workspace-root", relativePaths: [], connectedAtMs: 2 }],
              }),
              captureRes().res,
            ),
            url: new URL(`http://localhost/api/chats?id=${chatId}`),
          },
          handlerDeps,
        );
        expect(patch.status).toBe(200);
        await vi.waitFor(
          () => {
            expect(outcome).toMatchObject({ status: 499 });
          },
          { timeout: 500 },
        );
        expect(probeSignal?.aborted).toBe(false);
        expect(model.calls.count).toBe(0);
        expect(store.listMessages(chatId)).toEqual(history);
      } finally {
        response.resolve(
          new Response(
            JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }),
            { headers: { "content-type": "application/json" } },
          ),
        );
        await pending;
      }
    },
  );

  // ADR-0141 (#4673): a turn admitted on a browser session that ends while the turn waits for the
  // gateway readiness neither persists nor dispatches; a live session's turn on another chat still
  // completes once the same readiness settles.
  it.each(["buffered", "streamed", "regenerated"] as const)(
    "refuses a %s turn whose browser session ended during the readiness wait",
    async (surface) => {
      const endedChat = seedChat();
      const liveChat = seedChat();
      for (const chatId of [endedChat, liveChat]) {
        seedMessage(chatId, "user", "Earlier question");
        seedMessage(chatId, "assistant", "Earlier answer");
      }
      const endedHistory = store.listMessages(endedChat);
      const liveHistory = store.listMessages(liveChat);
      const holder = readyRuntimeGatewayConfig(customModelConfig(CHAT_MODEL));
      holder.clearVerifiedCapability(CHAT_MODEL, holder.generation());
      const response = deferred<Response>();
      const events: ServerLogEvent[] = [];
      const model = streamingModel("live answer");
      const handlerDeps = deps(model.model, {
        gatewayConfig: holder,
        gatewayReadinessFetch: (): Promise<Response> => response.promise,
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
      });
      initializeConfiguredConversationReadiness(handlerDeps, "session-end-readiness-proof");
      const handlers = {
        buffered: handleSendDesktopChat,
        streamed: handleSendDesktopChatStream,
        regenerated: handleRegenerateDesktopChat,
      };
      const send = (chatId: string, live: () => boolean): Promise<unknown> => {
        const body =
          surface === "regenerated"
            ? {
                chatId,
                projectPath: projectDir,
                assistantMessageId: store.listMessages(chatId).at(-1)?.id,
              }
            : { chatId, projectPath: projectDir, content: "New question" };
        const req = makeReq(body);
        const captured = captureRes();
        Object.assign(captured.res, { req });
        bindRequestStreamAuthority(req, live);
        return handlers[surface](routeContext(req, captured.res), handlerDeps);
      };
      let endedLive = true;
      const ended = send(endedChat, () => endedLive);
      const live = send(liveChat, () => true);
      await vi.waitFor(() => {
        expect(
          events.filter((event) => event.op === "gateway.readiness.automatic.joined").length,
        ).toBeGreaterThanOrEqual(2);
      });
      endedLive = false;
      response.resolve(
        new Response(
          JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }),
          { headers: { "content-type": "application/json" } },
        ),
      );
      await expect(ended).resolves.toMatchObject({
        status: 401,
        body: { error: { code: "BROWSER_SESSION_REQUIRED" } },
      });
      const liveOutcome = await live;
      if (surface === "streamed") expect(liveOutcome).toBe(STREAMING);
      else expect(liveOutcome).toMatchObject({ status: 200 });
      expect(store.listMessages(endedChat)).toEqual(endedHistory);
      expect(store.listMessages(liveChat)).not.toEqual(liveHistory);
    },
  );

  // ADR-0141 (#4673): the provider dispatch is the last re-check. A buffered or regenerated turn
  // whose session passes every earlier check and ends during its preparation never reaches the
  // provider, while another chat's live turn still completes. The earlier checks are counted, so
  // only the final provider-boundary check sees the ended session.
  it.each([
    { surface: "buffered", earlierChecks: 2 },
    { surface: "regenerated", earlierChecks: 1 },
  ] as const)(
    "refuses a $surface provider dispatch once the session ended during preparation",
    async ({ surface, earlierChecks }) => {
      const endedChat = seedChat();
      const liveChat = seedChat();
      for (const chatId of [endedChat, liveChat]) {
        seedMessage(chatId, "user", "Earlier question");
        seedMessage(chatId, "assistant", "Earlier answer");
      }
      const liveHistory = store.listMessages(liveChat);
      const calls = { count: 0 };
      const model: ModelPort = {
        call: (): Promise<NormalizedResponse> => {
          calls.count += 1;
          return Promise.resolve(normalizedResponse("live answer"));
        },
      };
      const handlerDeps = deps(model);
      const handler = surface === "buffered" ? handleSendDesktopChat : handleRegenerateDesktopChat;
      const send = (chatId: string, live: () => boolean): Promise<unknown> => {
        const body =
          surface === "regenerated"
            ? {
                chatId,
                projectPath: projectDir,
                assistantMessageId: store.listMessages(chatId).at(-1)?.id,
              }
            : { chatId, projectPath: projectDir, content: "New question" };
        const req = makeReq(body);
        bindRequestStreamAuthority(req, live);
        return handler(routeContext(req, captureRes().res), handlerDeps);
      };
      let checks = 0;
      await expect(send(endedChat, () => ++checks <= earlierChecks)).resolves.toMatchObject({
        status: 401,
        body: { error: { code: "BROWSER_SESSION_REQUIRED" } },
      });
      expect(checks).toBe(earlierChecks + 1);
      expect(calls.count).toBe(0);
      await expect(send(liveChat, () => true)).resolves.toMatchObject({ status: 200 });
      expect(calls.count).toBe(1);
      expect(store.listMessages(liveChat)).not.toEqual(liveHistory);
    },
  );

  // #4673: the streamed turn binds the same request-scoped liveness check, so a session that ends
  // after admission and the readiness checks never reaches the streamed model; a live chat streams.
  it("refuses a streamed provider dispatch once the session ended during preparation", async () => {
    const endedChat = seedChat();
    const liveChat = seedChat();
    const streaming = streamingModel("live answer");
    const handlerDeps = deps(streaming.model);
    const send = (chatId: string, live: () => boolean): Promise<CapturedRes> => {
      const req = makeReq({ chatId, projectPath: projectDir, content: "New question" });
      bindRequestStreamAuthority(req, live);
      const captured = captureRes();
      return handleSendDesktopChatStream(routeContext(req, captured.res), handlerDeps).then(
        () => captured,
      );
    };
    let checks = 0;
    const ended = await send(endedChat, () => ++checks <= 2);
    expect(checks).toBe(3);
    expect(streaming.calls.count).toBe(0);
    expect(ended.writes.join("")).toContain("event: cancelled");
    const live = await send(liveChat, () => true);
    expect(streaming.calls.count).toBe(1);
    expect(live.writes.join("")).toContain("event: done");
  });

  // #4673: the gateway can issue a further transport attempt inside one model call. Each physical
  // attempt re-checks the session, so a session that ends after the first attempt sends no second.
  it.each(["buffered", "streamed"] as const)(
    "refuses a %s transport retry once the session ended after the first attempt",
    async (surface) => {
      const chatId = seedChat();
      let live = true;
      const attempts = { admitted: 0 };
      const retryingAttempts = (request: GatewayCallRequest): void => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          attempts.admitted += 1;
          live = false; // the first attempt fails in transport while the session ends
        }
      };
      const model: ModelPort = {
        call: (request): Promise<NormalizedResponse> => {
          retryingAttempts(request);
          return Promise.resolve(normalizedResponse("never"));
        },
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          retryingAttempts(request);
          await Promise.resolve();
          yield { type: "done", response: normalizedResponse("never") };
        },
      };
      const req = makeReq({ chatId, projectPath: projectDir, content: "New question" });
      bindRequestStreamAuthority(req, () => live);
      const captured = captureRes();
      const handler = surface === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
      const outcome = await handler(routeContext(req, captured.res), deps(model));
      expect(attempts.admitted).toBe(1);
      if (surface === "buffered") {
        expect(outcome).toMatchObject({
          status: 401,
          body: { error: { code: "BROWSER_SESSION_REQUIRED" } },
        });
      } else {
        expect(captured.writes.join("")).toContain("event: cancelled");
      }
    },
  );

  // #4673: a buffered turn refused at the provider-attempt boundary settles as cancelled. A legacy
  // turn that never dispatched leaves no user row; a canonical turn whose first attempt dispatched
  // keeps its row and records the cancellation.
  it.each([
    { label: "legacy turn before any dispatch", canonical: false, admittedBeforeEnd: 0 },
    { label: "canonical turn after one dispatch", canonical: true, admittedBeforeEnd: 1 },
  ])("settles a $label refused at the attempt boundary as cancelled", async (c) => {
    const chatId = seedChat();
    let live = true;
    const model: ModelPort = {
      call: (request): Promise<NormalizedResponse> => {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          if (attempt === c.admittedBeforeEnd) live = false;
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
        }
        return Promise.resolve(normalizedResponse("never"));
      },
    };
    const failTurn = vi.spyOn(store, "failChatTurn");
    const req = makeReq({
      chatId,
      projectPath: projectDir,
      content: "New question",
      ...(c.canonical ? { clientTurnId: "attempt-refused" } : {}),
    });
    bindRequestStreamAuthority(req, () => live);
    const outcome = await handleSendDesktopChat(routeContext(req, captureRes().res), deps(model));
    expect(outcome).toMatchObject({
      status: 401,
      body: { error: { code: "BROWSER_SESSION_REQUIRED" } },
    });
    if (c.canonical) {
      expect(failTurn).toHaveBeenCalledWith(chatId, "attempt-refused", "cancelled");
      expect(failTurn).not.toHaveBeenCalledWith(chatId, "attempt-refused", "failed");
    } else {
      expect(store.listMessages(chatId)).toHaveLength(0);
    }
    failTurn.mockRestore();
  });

  // #4673: a session that ends between two attempts of a compaction summary settles the turn as
  // cancelled on both transports; the dispatched summary keeps the turn's user row as evidence.
  it.each([
    { mode: "buffered", canonical: false },
    { mode: "buffered", canonical: true },
    { mode: "streamed", canonical: false },
    { mode: "streamed", canonical: true },
  ] as const)(
    "settles a $mode turn refused during compaction as cancelled (canonical=$canonical)",
    async ({ mode, canonical }) => {
      const chatId = seedChat();
      let live = true;
      const answers = { count: 0 };
      const model: ModelPort = {
        call: (request): Promise<NormalizedResponse> => {
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          live = false; // the summary's first attempt dispatched, then the session ends
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          return Promise.resolve(normalizedResponse("never"));
        },
        async *callStream(): AsyncGenerator<GatewayStreamChunk> {
          answers.count += 1;
          yield await Promise.resolve({ type: "done", response: normalizedResponse("never") });
        },
      };
      const failTurn = vi.spyOn(store, "failChatTurn");
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "Original task documentation. ".repeat(1200),
        ...(canonical ? { clientTurnId: "compaction-refused" } : {}),
      });
      bindRequestStreamAuthority(req, () => live);
      const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
      await handler(
        routeContext(req, captureRes().res),
        deps(model, {
          contextProfile: deriveContextProfile({
            maxInputTokens: 4096,
            reservedOutputTokens: 1024,
            safetyMarginTokens: 128,
          }),
        }),
      );
      expect(answers.count).toBe(0);
      await runSerializedChatTurn(
        { store },
        chatId,
        new AbortController().signal,
        () => {
          if (canonical) {
            expect(failTurn).toHaveBeenCalledWith(chatId, "compaction-refused", "cancelled");
            expect(failTurn).not.toHaveBeenCalledWith(chatId, "compaction-refused", "failed");
          } else {
            expect(store.listMessages(chatId)).toHaveLength(1);
          }
        },
        undefined,
        "test-chat-turn",
      );
      failTurn.mockRestore();
    },
  );

  it.each([
    { canonical: false, admitted: 0 },
    { canonical: true, admitted: 0 },
    { canonical: false, admitted: 1 },
    { canonical: true, admitted: 1 },
  ] as const)(
    "settles a streamed turn refused after $admitted admitted attempts as cancelled (canonical=$canonical)",
    async ({ canonical, admitted }) => {
      const chatId = seedChat();
      let live = true;
      const model: ModelPort = {
        call: (): Promise<NormalizedResponse> => Promise.resolve(normalizedResponse("never")),
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          if (admitted > 0) request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          live = false; // the session ends before the next attempt is admitted
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          yield await Promise.resolve({ type: "done", response: normalizedResponse("never") });
        },
      };
      const failTurn = vi.spyOn(store, "failChatTurn");
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "short question",
        ...(canonical ? { clientTurnId: "first-attempt-refused" } : {}),
      });
      bindRequestStreamAuthority(req, () => live);
      await handleSendDesktopChatStream(routeContext(req, captureRes().res), deps(model));
      await runSerializedChatTurn(
        { store },
        chatId,
        new AbortController().signal,
        () => {
          if (canonical) {
            expect(failTurn).toHaveBeenCalledWith(chatId, "first-attempt-refused", "cancelled");
            expect(failTurn).not.toHaveBeenCalledWith(chatId, "first-attempt-refused", "failed");
          } else {
            // A turn that reached the provider keeps its user row; one that never did leaves none.
            expect(store.listMessages(chatId)).toHaveLength(admitted);
          }
        },
        undefined,
        "test-chat-turn",
      );
      failTurn.mockRestore();
    },
  );

  it("joins initialization before regenerating without exposing the original turn to its probe", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "private regeneration question");
    seedMessage(chatId, "assistant", "private regeneration answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    const holder = readyRuntimeGatewayConfig(customModelConfig(CHAT_MODEL));
    holder.clearVerifiedCapability(CHAT_MODEL, holder.generation());
    const response = deferred<Response>();
    const fetchImpl = vi.fn(() => response.promise);
    const activityEvents: ServerLogEvent[] = [];
    const handlerDeps = deps(streamingModel("replacement answer").model, {
      gatewayConfig: holder,
      gatewayReadinessFetch: fetchImpl,
      activityLog: { write: (event): void => void activityEvents.push(event) },
    });
    initializeConfiguredConversationReadiness(handlerDeps, "corr-regeneration-initialization");
    const pendingOutcome = handleRegenerateDesktopChat(
      {
        ...routeContext(
          makeReq({ chatId, projectPath: projectDir, assistantMessageId: assistant.id }),
          captureRes().res,
        ),
        correlationId: "corr-regeneration-on-demand-ready",
      },
      handlerDeps,
    );

    await vi.waitFor(() => {
      expect(activityEvents).toContainEqual(
        expect.objectContaining({ op: "gateway.readiness.automatic.joined" }),
      );
    });
    response.resolve(
      new Response(
        JSON.stringify({ choices: [{ message: { role: "assistant", content: "OK" } }] }),
        { headers: { "content-type": "application/json" } },
      ),
    );
    const outcome = await pendingOutcome;
    expect(outcome.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(holder.verifiedCapability(CHAT_MODEL)?.fields.conversationReady).toBe(true);
    const started = activityEvents.find(
      (event) => event.op === "gateway.readiness.automatic.started",
    );
    const completed = activityEvents.find(
      (event) => event.op === "gateway.readiness.automatic.completed",
    );
    // The model appears only as its digest on readiness lines (#3557 review).
    expect(started).toMatchObject({
      parentCorrelationId: "corr-regeneration-initialization",
      correlationId: started?.correlationId,
      extra: { modelIdDigest: CHAT_MODEL_DIGEST, probeCount: 1 },
    });
    expect(completed).toMatchObject({
      correlationId: started?.correlationId,
      parentCorrelationId: "corr-regeneration-initialization",
      extra: { modelIdDigest: CHAT_MODEL_DIGEST, overallStatus: "ready", probeCount: 1 },
    });
    expect(started?.extra).not.toHaveProperty("modelId");
    expect(completed?.extra).not.toHaveProperty("modelId");
    expect(activityEvents).toContainEqual(
      expect.objectContaining({
        op: "gateway.readiness.automatic.joined",
        correlationId: "corr-regeneration-on-demand-ready",
        parentCorrelationId: started?.correlationId,
      }),
    );
    expect(JSON.stringify(vi.mocked(fetchImpl).mock.calls)).not.toContain(
      "private regeneration question",
    );
  });

  it("rejects a buffered turn when the gateway generation changes during memory retrieval", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const memoryDir = join(tmp, "buffered-readiness-generation-race");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "buffered generation race candidate");
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const embeddingStarted = deferred<undefined>();
    const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
    let factoryCalls = 0;
    let providerCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        providerCalls += 1;
        return Promise.resolve(normalizedResponse("must not run"));
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
      memoryVault,
      modelPortFactory: () => {
        factoryCalls += 1;
        return model;
      },
      localKnowledgeEmbeddingRequest: () => {
        embeddingStarted.resolve(undefined);
        return embedding.promise;
      },
    });
    const secretContent = "BUFFERED_GENERATION_RACE_SECRET_7A12";
    const outcome = handleSendDesktopChat(
      {
        ...routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            content: secretContent,
            clientTurnId: "buffered-readiness-generation-race",
            memory: { enabled: true, budgetTokens: 900, context: {} },
          }),
          captureRes().res,
        ),
        correlationId: "corr-buffered-readiness-race",
      },
      sharedDeps,
    );
    await expect(Promise.race([embeddingStarted.promise, outcome])).resolves.toBeUndefined();
    replaceWithReadyRuntimeConfig(holder);
    embedding.resolve({
      ok: true,
      value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
    });

    const rejected = await outcome;
    expect(rejected).toMatchObject({
      status: 409,
      body: { error: { code: "GATEWAY_CONFIG_CHANGED" } },
    });
    expect(JSON.stringify(rejected.body)).not.toContain(secretContent);
    expect(factoryCalls).toBe(0);
    expect(providerCalls).toBe(0);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        op: "chat.send.rejected",
        correlationId: "corr-buffered-readiness-race",
        status: 409,
        errorKind: "internal",
        extra: {
          reason: "generation",
          modelKind: "chat",
          modelIdDigest: CHAT_MODEL_DIGEST,
          completeness: "complete",
          loss: "none",
        },
      }),
    );
    expect(JSON.stringify(sink.events)).not.toContain(secretContent);
    memoryVault.close();
  });

  it("settles the admitted turn when pre-stream memory resolution rejects", async () => {
    const chatId = seedChat();
    const memoryDir = join(tmp, "streamed-memory-rejection-settles");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "memory rejection settle candidate");
    const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
    let providerCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        providerCalls += 1;
        await Promise.resolve();
        yield { type: "done", response: normalizedResponse("retry succeeded") };
      },
    };
    // Retrieval-time vault failure (index/SQLite class): every vault operation throws. The
    // embedding seam is deliberately self-contained, so the vault is the uncontained boundary
    // this regression pins.
    const explodingVault = new Proxy(memoryVault, {
      get(target, prop, receiver): unknown {
        if (prop === "close") return Reflect.get(target, prop, receiver);
        return (): never => {
          throw new Error("vault exploded");
        };
      },
    });
    const embeddingOk = (): Promise<OpenAIEmbeddingOutcome> =>
      Promise.resolve({
        ok: true,
        value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
      });
    const failingDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
      memoryVault: explodingVault,
      localKnowledgeEmbeddingRequest: embeddingOk,
    });
    const healthyDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
      memoryVault,
      localKnowledgeEmbeddingRequest: embeddingOk,
    });
    const request = {
      chatId,
      projectPath: projectDir,
      content: "memory rejection must settle the turn",
      clientTurnId: "memory-rejection-settles",
      memory: { enabled: true, budgetTokens: 900, context: {} },
    };

    // First attempt: memory retrieval throws AFTER admission. The turn MUST be settled —
    // an unsettled "pending" turn would answer every retry with CHAT_TURN_IN_PROGRESS forever.
    await expect(
      handleSendDesktopChatStream(routeContext(makeReq(request), captureRes().res), failingDeps),
    ).rejects.toThrow("vault exploded");
    expect(providerCalls).toBe(0);

    const retry = await handleSendDesktopChatStream(
      routeContext(makeReq(request), captureRes().res),
      healthyDeps,
    );
    expect(retry).toBe(STREAMING);
    expect(providerCalls).toBe(1);
    memoryVault.close();
  });

  it("rejects a legacy stream on a call-only port before persisting, with a ready gateway", async () => {
    const chatId = seedChat();
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("buffered only")),
    };
    const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
    });
    const request = {
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "legacy stream with a configured gateway",
    };

    const streamResult = await handleSendDesktopChatStream(
      routeContext(makeReq(request), captureRes().res),
      sharedDeps,
    );

    // A legacy rejection cannot settle a turn (no clientTurnId), so it must happen BEFORE
    // admission persists the user message — otherwise the buffered fallback duplicates it.
    expect(streamResult).toMatchObject({ status: 400 });
    expect(store.listMessages(chatId)).toEqual([]);
  });

  it("rejects a streamed turn when the gateway generation changes during memory retrieval", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const memoryDir = join(tmp, "streamed-readiness-generation-race");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "streamed generation race candidate");
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const embeddingStarted = deferred<undefined>();
    const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
    let factoryCalls = 0;
    let providerCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        providerCalls += 1;
        await Promise.resolve();
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
      memoryVault,
      modelPortFactory: () => {
        factoryCalls += 1;
        return model;
      },
      localKnowledgeEmbeddingRequest: () => {
        embeddingStarted.resolve(undefined);
        return embedding.promise;
      },
    });
    const secretContent = "STREAMED_GENERATION_RACE_SECRET_8B23";
    const captured = captureRes();
    const outcome = handleSendDesktopChatStream(
      {
        ...routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            content: secretContent,
            clientTurnId: "streamed-readiness-generation-race",
            memory: { enabled: true, budgetTokens: 900, context: {} },
          }),
          captured.res,
        ),
        correlationId: "corr-streamed-readiness-race",
      },
      sharedDeps,
    );
    await expect(Promise.race([embeddingStarted.promise, outcome])).resolves.toBeUndefined();
    replaceWithReadyRuntimeConfig(holder);
    embedding.resolve({
      ok: true,
      value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
    });

    const rejected = await outcome;
    expect(rejected).toMatchObject({
      status: 409,
      body: { error: { code: "GATEWAY_CONFIG_CHANGED" } },
    });
    expect(JSON.stringify(rejected)).not.toContain(secretContent);
    expect(captured.status).toBeUndefined();
    expect(captured.writes).toEqual([]);
    expect(factoryCalls).toBe(0);
    expect(providerCalls).toBe(0);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        op: "chat.send.rejected",
        correlationId: "corr-streamed-readiness-race",
        status: 409,
        errorKind: "internal",
        extra: {
          reason: "generation",
          modelKind: "chat",
          modelIdDigest: CHAT_MODEL_DIGEST,
          completeness: "complete",
          loss: "none",
        },
      }),
    );
    expect(JSON.stringify(sink.events)).not.toContain(secretContent);
    memoryVault.close();
  });

  it("discards the persisted legacy user row when the stream is rejected after memory retrieval", async () => {
    const chatId = seedChat();
    const memoryDir = join(tmp, "legacy-streamed-readiness-generation-race");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "legacy streamed race candidate");
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const embeddingStarted = deferred<undefined>();
    const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
      memoryVault,
      modelPortFactory: () => model,
      localKnowledgeEmbeddingRequest: () => {
        embeddingStarted.resolve(undefined);
        return embedding.promise;
      },
    });
    const messagesBefore = sharedDeps.store.countMessages(chatId);
    const captured = captureRes();
    // No clientTurnId: the ledger cannot settle this turn, so the post-admission readiness
    // rejection must discard the just-admitted user row — otherwise the rejected request
    // leaves an orphaned message and every client retry duplicates it.
    const outcome = handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "legacy row must not survive rejection",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captured.res,
      ),
      sharedDeps,
    );
    await expect(Promise.race([embeddingStarted.promise, outcome])).resolves.toBeUndefined();
    replaceWithReadyRuntimeConfig(holder);
    embedding.resolve({
      ok: true,
      value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
    });

    const rejected = await outcome;
    expect(rejected).toMatchObject({
      status: 409,
      body: { error: { code: "GATEWAY_CONFIG_CHANGED" } },
    });
    expect(sharedDeps.store.countMessages(chatId)).toBe(messagesBefore);
    expect(
      sharedDeps.store
        .listMessages(chatId)
        .some((message) => message.content === "legacy row must not survive rejection"),
    ).toBe(false);
    memoryVault.close();
  });

  it("discards the persisted legacy user row when a buffered memory failure rejects the turn", async () => {
    const chatId = seedChat();
    const memoryDir = join(tmp, "legacy-buffered-memory-failure");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
    let providerCalls = 0;
    const model: ModelPort = {
      call: () => {
        providerCalls += 1;
        return Promise.resolve(normalizedResponse("must not run"));
      },
    };
    // Retrieval-time vault failure, same class as the streamed settle pin above — but for a
    // LEGACY request the ledger cannot settle, so the just-admitted user row must be discarded.
    const explodingVault = new Proxy(memoryVault, {
      get(target, prop, receiver): unknown {
        if (prop === "close") return Reflect.get(target, prop, receiver);
        return (): never => {
          throw new Error("vault exploded");
        };
      },
    });
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
      memoryVault: explodingVault,
      modelPortFactory: () => model,
      localKnowledgeEmbeddingRequest: () =>
        Promise.resolve({
          ok: true,
          value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
        }),
    });
    const messagesBefore = sharedDeps.store.countMessages(chatId);
    const send = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "legacy buffered row must not survive rejection",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    const outcome = await send.then(
      (result) => result.status,
      () => "rejected" as const,
    );
    expect(outcome === "rejected" || outcome >= 500).toBe(true);
    expect(providerCalls).toBe(0);
    expect(sharedDeps.store.countMessages(chatId)).toBe(messagesBefore);
    memoryVault.close();
  });

  it("discards the legacy user row when cancellation lands during buffered memory retrieval", async () => {
    const chatId = seedChat();
    const memoryDir = join(tmp, "legacy-buffered-cancel-during-memory");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "legacy buffered cancel candidate");
    let providerCalls = 0;
    const model: ModelPort = {
      call: () => {
        providerCalls += 1;
        return Promise.resolve(normalizedResponse("must not run"));
      },
    };
    const captured = captureResWithEvents();
    // The client disconnects DURING retrieval, and retrieval then completes NORMALLY: the
    // vault read itself fires the close event and continues, so the abort is guaranteed to
    // land inside the memory window regardless of the semantic-gate embedding path.
    const abortingVault = new Proxy(memoryVault, {
      get(target, property, receiver): unknown {
        const original = Reflect.get(target, property, receiver) as unknown;
        if (property === "listMemoriesByScope" && typeof original === "function") {
          return (...args: unknown[]): unknown => {
            captured.emitClose();
            return (original as (...inner: unknown[]) => unknown).apply(target, args);
          };
        }
        return original;
      },
    });
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: readyRuntimeGatewayConfig(chatAndEmbeddingConfig()),
      memoryVault: abortingVault,
      modelPortFactory: () => model,
      localKnowledgeEmbeddingRequest: () =>
        Promise.resolve({
          ok: true,
          value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
        }),
    });
    const messagesBefore = sharedDeps.store.countMessages(chatId);
    const result = await handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "legacy cancel during memory must discard the row",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captured.res,
      ),
      sharedDeps,
    );
    expect(result.status).toBe(499);
    expect(providerCalls).toBe(0);
    expect(sharedDeps.store.countMessages(chatId)).toBe(messagesBefore);
    memoryVault.close();
  });

  it("cancels the buffered query adapter on disconnect and discards the legacy user row", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const memoryDir = join(tmp, "legacy-buffered-query-disconnect");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "buffered query cancellation candidate");
    const embedding = pausedMemoryQuery();
    const call = vi.fn(() => Promise.resolve(normalizedResponse("must not run")));
    const config = chatAndEmbeddingConfig();
    const sharedDeps = deps(
      { call },
      {
        config,
        gatewayConfig: readyRuntimeGatewayConfig(config),
        memoryVault,
        localKnowledgeEmbeddingRequest: embedding.request,
      },
    );
    const messagesBefore = store.countMessages(chatId);
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "retrieve memory before buffered response",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captured.res,
      ),
      sharedDeps,
    );
    await expect(Promise.race([embedding.started, outcome])).resolves.toBeUndefined();
    captured.emitClose();
    embedding.releaseAfterDisconnect();

    await expect(outcome).resolves.toMatchObject({
      status: 499,
      body: { error: { code: "REQUEST_CANCELLED" } },
    });
    await vi.waitFor(() => {
      expect(store.countMessages(chatId)).toBe(messagesBefore);
    });
    expect(call).not.toHaveBeenCalled();
    memoryVault.close();
    expect(embedding.cancel).toHaveBeenCalledTimes(1);
    expect(sink.events.filter(({ op }) => op === "embedding.memory.failed")).toMatchObject([
      { errorKind: "cancelled", extra: { failureKind: "cancelled" } },
    ]);
  });

  it.each([true, false] as const)(
    "handles regeneration query lifetime with disconnect=%s",
    async (disconnect) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const chatId = seedChat();
      seedMessage(chatId, "user", "original regeneration question");
      seedMessage(chatId, "assistant", "original regeneration answer");
      const assistant = store.listMessages(chatId).at(-1);
      if (assistant === undefined) throw new Error("missing assistant fixture");
      const memoryDir = join(tmp, "regeneration-query-disconnect");
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      insertAcceptedMemoryWithEmbedding(memoryVault, "regeneration cancellation candidate");
      const embedding = pausedMemoryQuery();
      const call = vi.fn(() => Promise.resolve(normalizedResponse("replacement answer")));
      const config = chatAndEmbeddingConfig();
      const captured = captureResWithEvents();
      const before = store.listMessages(chatId);
      const outcome = handleRegenerateDesktopChat(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            assistantMessageId: assistant.id,
            memory: { enabled: true, budgetTokens: 900, context: {} },
          }),
          captured.res,
        ),
        deps(
          { call },
          {
            config,
            gatewayConfig: readyRuntimeGatewayConfig(config),
            memoryVault,
            localKnowledgeEmbeddingRequest: embedding.request,
          },
        ),
      );
      try {
        await expect(Promise.race([embedding.started, outcome])).resolves.toBeUndefined();
        if (disconnect) {
          captured.emitClose();
          embedding.releaseAfterDisconnect();
        } else {
          embedding.complete();
        }
        await expect(outcome).resolves.toMatchObject({ status: disconnect ? 499 : 200 });
        expect(embedding.cancel).toHaveBeenCalledTimes(disconnect ? 1 : 0);
        expect(call).toHaveBeenCalledTimes(disconnect ? 0 : 1);
        if (disconnect) expect(store.listMessages(chatId)).toEqual(before);
        else expect(store.listMessages(chatId).at(-1)?.content).toBe("replacement answer");
        expect(sink.events.filter(({ op }) => op === "embedding.memory.failed")).toMatchObject(
          disconnect ? [{ errorKind: "cancelled", extra: { failureKind: "cancelled" } }] : [],
        );
      } finally {
        embedding.releaseAfterDisconnect();
        await outcome.catch(() => undefined);
        memoryVault.close();
      }
    },
  );

  it("rejects regeneration when the gateway generation changes during memory retrieval", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    seedMessage(chatId, "user", "original regeneration question");
    seedMessage(chatId, "assistant", "original regeneration answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    const memoryDir = join(tmp, "regenerate-readiness-generation-race");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "regeneration generation race candidate");
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const embeddingStarted = deferred<undefined>();
    const holder = readyRuntimeGatewayConfig(chatAndEmbeddingConfig());
    let factoryCalls = 0;
    let providerCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        providerCalls += 1;
        return Promise.resolve(normalizedResponse("must not run"));
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      gatewayConfig: holder,
      memoryVault,
      modelPortFactory: () => {
        factoryCalls += 1;
        return model;
      },
      localKnowledgeEmbeddingRequest: () => {
        embeddingStarted.resolve(undefined);
        return embedding.promise;
      },
    });
    const outcome = handleRegenerateDesktopChat(
      {
        ...routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            assistantMessageId: assistant.id,
            memory: { enabled: true, budgetTokens: 900, context: {} },
          }),
          captureRes().res,
        ),
        correlationId: "corr-regeneration-readiness-race",
      },
      sharedDeps,
    );
    await expect(Promise.race([embeddingStarted.promise, outcome])).resolves.toBeUndefined();
    replaceWithReadyRuntimeConfig(holder);
    embedding.resolve({
      ok: true,
      value: { vector: Float32Array.from([1, 0]), modelId: "text-embedding-3-small" },
    });

    const rejected = await outcome;
    expect(rejected).toMatchObject({
      status: 409,
      body: { error: { code: "GATEWAY_CONFIG_CHANGED" } },
    });
    expect(JSON.stringify(rejected.body)).not.toContain("original regeneration question");
    expect(factoryCalls).toBe(0);
    expect(providerCalls).toBe(0);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        op: "chat.regeneration.rejected",
        correlationId: "corr-regeneration-readiness-race",
        status: 409,
        errorKind: "internal",
        extra: {
          reason: "generation",
          modelKind: "chat",
          modelIdDigest: CHAT_MODEL_DIGEST,
          completeness: "complete",
          loss: "none",
        },
      }),
    );
    memoryVault.close();
  });

  it("freezes the buffered prompt snapshot before asynchronous memory retrieval", async () => {
    const chatId = seedChat();
    const memoryDir = join(tmp, "buffered-prompt-snapshot");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "snapshot memory candidate");
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const embeddingStarted = deferred<undefined>();
    let recorded: GatewayRequest | undefined;
    const model: ModelPort = {
      call(request): Promise<NormalizedResponse> {
        recorded = request;
        return Promise.resolve(normalizedResponse("snapshot answer"));
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      memoryVault,
      localKnowledgeEmbeddingRequest: () => {
        embeddingStarted.resolve(undefined);
        return embedding.promise;
      },
    });
    const admitted = "ADMITTED_BUFFERED_SNAPSHOT_7F3A";
    const future = "FUTURE_BUFFERED_RAW_WRITER_91BC";
    const outcome = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: admitted,
          clientTurnId: "buffered-prompt-snapshot",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await expect(Promise.race([embeddingStarted.promise, outcome])).resolves.toBeUndefined();
    seedMessage(chatId, "user", future);
    embedding.resolve({
      ok: true,
      value: {
        vector: Float32Array.from([1, 0]),
        modelId: "text-embedding-3-small",
      },
    });

    await expect(outcome).resolves.toMatchObject({ status: 200 });
    const prompt = recorded?.messages.map((message) => message.content).join("\n") ?? "";
    expect(prompt.split(admitted)).toHaveLength(2);
    expect(prompt).not.toContain(future);
    expect(store.listMessages(chatId).some((message) => message.content === future)).toBe(true);
    memoryVault.close();
  });

  it("freezes the streamed prompt snapshot before asynchronous memory retrieval", async () => {
    const chatId = seedChat();
    const memoryDir = join(tmp, "streamed-prompt-snapshot");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    insertAcceptedMemoryWithEmbedding(memoryVault, "streamed snapshot memory candidate");
    const embedding = deferred<OpenAIEmbeddingOutcome>();
    const embeddingStarted = deferred<undefined>();
    let recorded: GatewayRequest | undefined;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
        recorded = request;
        await Promise.resolve();
        yield { type: "done", response: normalizedResponse("streamed snapshot answer") };
      },
    };
    const sharedDeps = deps(model, {
      config: chatAndEmbeddingConfig(),
      memoryVault,
      localKnowledgeEmbeddingRequest: () => {
        embeddingStarted.resolve(undefined);
        return embedding.promise;
      },
    });
    const admitted = "ADMITTED_STREAMED_SNAPSHOT_6D2E";
    const future = "FUTURE_STREAMED_RAW_WRITER_A4C8";
    const captured = captureRes();
    const outcome = handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: admitted,
          clientTurnId: "streamed-prompt-snapshot",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        captured.res,
      ),
      sharedDeps,
    );
    await expect(Promise.race([embeddingStarted.promise, outcome])).resolves.toBeUndefined();
    seedMessage(chatId, "user", future);
    embedding.resolve({
      ok: true,
      value: {
        vector: Float32Array.from([1, 0]),
        modelId: "text-embedding-3-small",
      },
    });

    await expect(outcome).resolves.toBe(STREAMING);
    const prompt = recorded?.messages.map((message) => message.content).join("\n") ?? "";
    expect(prompt.split(admitted)).toHaveLength(2);
    expect(prompt).not.toContain(future);
    expect(store.listMessages(chatId).some((message) => message.content === future)).toBe(true);
    expect(parseSse(captured.writes).filter((record) => record.event === "done")).toHaveLength(1);
    memoryVault.close();
  });

  it.each(["buffered", "streamed"] as const)(
    "preserves a concurrent title and model patch after a %s turn",
    async (transport) => {
      const chatId = seedChat();
      const response = deferred<NormalizedResponse>();
      const started = deferred<undefined>();
      const model: ModelPort = {
        call(): Promise<NormalizedResponse> {
          started.resolve(undefined);
          return response.promise;
        },
        async *callStream(): AsyncGenerator<GatewayStreamChunk> {
          started.resolve(undefined);
          const final = await response.promise;
          yield { type: "done", response: final };
        },
      };
      const sharedDeps = deps(model, { config: twoChatModelConfig() });
      const request = makeReq({
        chatId,
        projectPath: projectDir,
        content: `${transport} stale chat patch`,
        modelId: CHAT_MODEL,
      });
      const outcome =
        transport === "buffered"
          ? handleSendDesktopChat(routeContext(request, captureRes().res), sharedDeps)
          : handleSendDesktopChatStream(routeContext(request, captureRes().res), sharedDeps);
      await started.promise;

      store.updateChat(chatId, {
        title: "User rename",
        selectedModel: ALTERNATE_CHAT_MODEL,
      });
      response.resolve(normalizedResponse("completed after patch"));

      if (transport === "buffered") await expect(outcome).resolves.toMatchObject({ status: 200 });
      else await expect(outcome).resolves.toBe(STREAMING);
      expect(store.findChatById(chatId)).toMatchObject({
        title: "User rename",
        selectedModel: ALTERNATE_CHAT_MODEL,
      });
    },
  );

  it("captures a buffered disconnect that happens before request body parsing finishes", async () => {
    const chatId = seedChat();
    let modelCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        modelCalls += 1;
        return Promise.resolve(normalizedResponse("must not run"));
      },
    };
    const req = new PassThrough() as unknown as IncomingMessage;
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChat(routeContext(req, captured.res), deps(model));

    (req as unknown as PassThrough).write(Buffer.from(`{"chatId":"${chatId}",`));
    req.emit("aborted");

    await expect(outcome).resolves.toMatchObject({ status: 499 });
    expect(modelCalls).toBe(0);
    expect(store.listMessages(chatId)).toEqual([]);
    expect(req.listenerCount("data")).toBe(0);
    expect(req.listenerCount("end")).toBe(1);
    expect(req.listenerCount("error")).toBe(1);
    expect(req.listenerCount("close")).toBe(1);
    expect(req.listenerCount("aborted")).toBe(0);
    const closed = new Promise<void>((resolve) => {
      req.once("close", resolve);
    });
    (req as unknown as PassThrough).destroy();
    await closed;
    expect(req.listenerCount("end")).toBe(0);
    expect(req.listenerCount("error")).toBe(0);
    expect(req.listenerCount("close")).toBe(0);
  });

  it("captures an SSE disconnect before body parsing without admission, provider, or headers", async () => {
    const chatId = seedChat();
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamCalls += 1;
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const req = new PassThrough() as unknown as IncomingMessage;
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChatStream(routeContext(req, captured.res), deps(model));

    (req as unknown as PassThrough).write(Buffer.from(`{"chatId":"${chatId}",`));
    captured.emitClose();

    await expect(outcome).resolves.toMatchObject({ status: 499 });
    expect(streamCalls).toBe(0);
    expect(captured.status).toBeUndefined();
    expect(captured.writes).toEqual([]);
    expect(store.listMessages(chatId)).toEqual([]);
    expect(req.listenerCount("data")).toBe(0);
    expect(req.listenerCount("end")).toBe(1);
    expect(req.listenerCount("error")).toBe(1);
    expect(req.listenerCount("close")).toBe(1);
    expect(req.listenerCount("aborted")).toBe(0);
    const closed = new Promise<void>((resolve) => {
      req.once("close", resolve);
    });
    (req as unknown as PassThrough).destroy();
    await closed;
    expect(req.listenerCount("end")).toBe(0);
    expect(req.listenerCount("error")).toBe(0);
    expect(req.listenerCount("close")).toBe(0);
  });

  it("does not write an SSE replay after disconnecting before its body finishes", async () => {
    const chatId = seedChat();
    const clientTurnId = "completed-replay-before-body";
    const content = "completed replay question";
    const identityContent = canonicalPlainTurnIdentity(chatId, content);
    const admission = store.admitChatTurn(
      clientTurnId,
      {
        chatId,
        role: "user",
        content,
        timestamp: 1,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      { identityContent },
    );
    if (admission.kind !== "admitted") throw new Error("expected canonical admission");
    const assistant = store.createTurnAssistant(admission.userMessage.id, {
      chatId,
      role: "assistant",
      content: "completed replay answer",
      timestamp: 2,
      runId: undefined,
      workflowId: undefined,
      workflowStatus: undefined,
      shortResult: undefined,
      taskType: undefined,
    });
    expect(store.completeChatTurn(chatId, clientTurnId, identityContent, assistant.id).kind).toBe(
      "completed",
    );
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        streamCalls += 1;
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const req = new PassThrough() as unknown as IncomingMessage;
    const captured = captureResWithEvents();
    const outcome = handleSendDesktopChatStream(routeContext(req, captured.res), deps(model));

    (req as unknown as PassThrough).write(Buffer.from(`{"chatId":"${chatId}",`));
    captured.emitClose();

    await expect(outcome).resolves.toMatchObject({ status: 499 });
    expect(streamCalls).toBe(0);
    expect(captured.status).toBeUndefined();
    expect(captured.writes).toEqual([]);
    expect(captured.ended).toBe(false);
    (req as unknown as PassThrough).destroy();
  });

  it("captures a regeneration disconnect before body parsing without calling the model", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "original question");
    seedMessage(chatId, "assistant", "original answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    let modelCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        modelCalls += 1;
        return Promise.resolve(normalizedResponse("must not run"));
      },
    };
    const req = new PassThrough() as unknown as IncomingMessage;
    const captured = captureResWithEvents();
    const outcome = handleRegenerateDesktopChat(routeContext(req, captured.res), deps(model));

    (req as unknown as PassThrough).write(Buffer.from(`{"chatId":"${chatId}",`));
    req.emit("aborted");

    await expect(outcome).resolves.toMatchObject({ status: 499 });
    expect(modelCalls).toBe(0);
    expect(store.listMessages(chatId).map((message) => message.content)).toEqual([
      "original question",
      "original answer",
    ]);
    expect(req.listenerCount("data")).toBe(0);
    expect(req.listenerCount("end")).toBe(1);
    expect(req.listenerCount("error")).toBe(1);
    expect(req.listenerCount("close")).toBe(1);
    expect(req.listenerCount("aborted")).toBe(0);
    const closed = new Promise<void>((resolve) => {
      req.once("close", resolve);
    });
    (req as unknown as PassThrough).destroy();
    await closed;
    expect(req.listenerCount("end")).toBe(0);
    expect(req.listenerCount("error")).toBe(0);
    expect(req.listenerCount("close")).toBe(0);
  });

  it("maps a generic regeneration provider abort rejection to cancellation", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "original question");
    seedMessage(chatId, "assistant", "original answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    const started = deferred<undefined>();
    const model: ModelPort = {
      call(_request, signal): Promise<NormalizedResponse> {
        started.resolve(undefined);
        return new Promise<NormalizedResponse>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new Error("provider emitted a generic abort error"));
            },
            { once: true },
          );
        });
      },
    };
    const captured = captureResWithEvents();
    const outcome = handleRegenerateDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          assistantMessageId: assistant.id,
        }),
        captured.res,
      ),
      deps(model),
    );
    await started.promise;

    captured.emitClose();

    await expect(outcome).resolves.toMatchObject({ status: 499 });
    expect(store.listMessages(chatId).map((message) => message.content)).toEqual([
      "original question",
      "original answer",
    ]);
  });

  it("keeps regeneration serialized until an abort-ignoring provider actually settles", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "original question");
    seedMessage(chatId, "assistant", "original answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    const response = deferred<NormalizedResponse>();
    const started = deferred<undefined>();
    let modelCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        modelCalls += 1;
        started.resolve(undefined);
        return response.promise;
      },
    };
    const sharedDeps = deps(model);
    const captured = captureResWithEvents();
    const regeneration = handleRegenerateDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          assistantMessageId: assistant.id,
        }),
        captured.res,
      ),
      sharedDeps,
    );
    await started.promise;
    captured.emitClose();
    await expect(regeneration).resolves.toMatchObject({ status: 499 });

    const successor = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "successor after regeneration",
          clientTurnId: "regeneration-successor",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await Promise.resolve();
    expect(modelCalls).toBe(1);
    response.resolve(normalizedResponse("successor answer"));

    await expect(successor).resolves.toMatchObject({ status: 200 });
    expect(modelCalls).toBe(2);
    expect(store.listMessages(chatId).map((message) => message.content)).toEqual([
      "original question",
      "original answer",
      "successor after regeneration",
      "successor answer",
    ]);
  });

  it.each([
    ["parallel edit", 1],
    ["original answer", 0],
  ] as const)(
    "rejects regeneration when the target assistant changes during the provider call (%s)",
    async (replacement, delta) => {
      const chatId = seedChat();
      seedMessage(chatId, "user", "original question");
      seedMessage(chatId, "assistant", "original answer");
      const assistant = store.listMessages(chatId).at(-1);
      if (assistant === undefined) throw new Error("missing assistant fixture");
      const response = deferred<NormalizedResponse>();
      const started = deferred<undefined>();
      const model: ModelPort = {
        call(): Promise<NormalizedResponse> {
          started.resolve(undefined);
          return response.promise;
        },
      };
      const outcome = handleRegenerateDesktopChat(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            assistantMessageId: assistant.id,
          }),
          captureRes().res,
        ),
        deps(model),
      );
      await started.promise;

      store.createAssistantResponseVersion(assistant.id, replacement, assistant.timestamp + delta);
      response.resolve(normalizedResponse("stale regenerated answer"));

      await expect(outcome).resolves.toMatchObject({
        status: 409,
        body: { error: { code: "NOT_APPLIABLE" } },
      });
      expect(store.listMessages(chatId).map((message) => message.content)).toEqual([
        "original question",
        replacement,
      ]);
    },
  );

  it("rejects regeneration of grounded metadata after the chat scope is detached", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "grounded question");
    seedMessage(chatId, "assistant", "grounded answer");
    const [user, assistant] = store.listMessages(chatId);
    if (user === undefined || assistant === undefined) throw new Error("missing grounded fixture");
    store.attachGroundedAnswer(assistant.id, {
      groundingKind: "connected-context",
      userMessageId: user.id,
      assistantMessageId: assistant.id,
      content: assistant.content,
      citations: [],
      uncertainty: [],
      omittedCount: 0,
      elapsedMs: 0,
      contextPack: {},
    } as unknown as GroundedAnswer);
    const groundedBeforeDetach = store.findMessageById(assistant.id)?.groundedAnswer;
    store.updateChat(chatId, { connectedScope: null, connectedScopes: null });
    let modelCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        modelCalls += 1;
        return Promise.resolve(normalizedResponse("must not replace grounded answer"));
      },
    };

    const outcome = await handleRegenerateDesktopChat(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, assistantMessageId: assistant.id }),
        captureRes().res,
      ),
      deps(model),
    );

    expect(outcome).toMatchObject({
      status: 409,
      body: { error: { code: "NOT_APPLIABLE" } },
    });
    expect(modelCalls).toBe(0);
    expect(store.findMessageById(assistant.id)?.content).toBe("grounded answer");
    expect(store.findMessageById(assistant.id)?.groundedAnswer).toEqual(groundedBeforeDetach);
    expect(store.findMessageById(assistant.id)?.responseVersions).toBeUndefined();
  });

  it("preserves a concurrent title and model patch after regeneration", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "original question");
    seedMessage(chatId, "assistant", "original answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    const response = deferred<NormalizedResponse>();
    const started = deferred<undefined>();
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        started.resolve(undefined);
        return response.promise;
      },
    };
    const sharedDeps = deps(model, { config: twoChatModelConfig() });
    const outcome = handleRegenerateDesktopChat(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, assistantMessageId: assistant.id }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await started.promise;

    store.updateChat(chatId, { title: "User rename", selectedModel: ALTERNATE_CHAT_MODEL });
    response.resolve(normalizedResponse("regenerated after patch"));

    await expect(outcome).resolves.toMatchObject({ status: 200 });
    expect(store.findChatById(chatId)).toMatchObject({
      title: "User rename",
      selectedModel: ALTERNATE_CHAT_MODEL,
    });
  });

  it("serializes regeneration with a following canonical send and refreshes its model", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "original question");
    seedMessage(chatId, "assistant", "original answer");
    const assistant = store.listMessages(chatId).at(-1);
    if (assistant === undefined) throw new Error("missing assistant fixture");
    const regenerated = deferred<NormalizedResponse>();
    const regenerateStarted = deferred<undefined>();
    let alternateCalls = 0;
    let defaultCalls = 0;
    const alternateModel: ModelPort = {
      call(): Promise<NormalizedResponse> {
        alternateCalls += 1;
        if (alternateCalls === 1) {
          regenerateStarted.resolve(undefined);
          return regenerated.promise;
        }
        return Promise.resolve(normalizedResponse("following answer", ALTERNATE_CHAT_MODEL));
      },
    };
    const defaultModel: ModelPort = {
      call(): Promise<NormalizedResponse> {
        defaultCalls += 1;
        return Promise.resolve(normalizedResponse("stale following answer"));
      },
    };
    const sharedDeps = deps(defaultModel, {
      config: twoChatModelConfig(),
      modelPortFactory: (modelId) =>
        modelId === ALTERNATE_CHAT_MODEL ? alternateModel : defaultModel,
    });
    const regenerate = handleRegenerateDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          assistantMessageId: assistant.id,
          modelId: ALTERNATE_CHAT_MODEL,
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await regenerateStarted.promise;
    const following = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "following question",
          clientTurnId: "following-canonical-turn",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const defaultCallsBeforeRelease = defaultCalls;
    const alternateCallsBeforeRelease = alternateCalls;

    regenerated.resolve(normalizedResponse("regenerated answer", ALTERNATE_CHAT_MODEL));
    await expect(regenerate).resolves.toMatchObject({ status: 200 });
    await expect(following).resolves.toMatchObject({ status: 200 });

    expect(defaultCallsBeforeRelease).toBe(0);
    expect(alternateCallsBeforeRelease).toBe(1);
    expect(defaultCalls).toBe(0);
    expect(alternateCalls).toBe(2);
    expect(store.listMessages(chatId).map((entry) => entry.content)).toEqual([
      "original question",
      "regenerated answer",
      "following question",
      "following answer",
    ]);
  });

  it("rejects a queued regeneration when its assistant is no longer the latest turn", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "original question");
    seedMessage(chatId, "assistant", "original answer");
    const target = store.listMessages(chatId).at(-1);
    if (target === undefined) throw new Error("missing assistant fixture");
    const firstResponse = deferred<NormalizedResponse>();
    const firstStarted = deferred<undefined>();
    let modelCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        modelCalls += 1;
        firstStarted.resolve(undefined);
        return firstResponse.promise;
      },
    };
    const sharedDeps = deps(model);
    const newer = handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "newer question",
          clientTurnId: "newer-before-regenerate",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await firstStarted.promise;
    const regenerate = handleRegenerateDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          assistantMessageId: target.id,
        }),
        captureRes().res,
      ),
      sharedDeps,
    );
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(modelCalls).toBe(1);

    firstResponse.resolve(normalizedResponse("newer answer"));
    await expect(newer).resolves.toMatchObject({ status: 200 });
    await expect(regenerate).resolves.toMatchObject({
      status: 409,
      body: { error: { code: "NOT_APPLIABLE" } },
    });
    expect(modelCalls).toBe(1);
    expect(store.listMessages(chatId).map((message) => message.content)).toEqual([
      "original question",
      "original answer",
      "newer question",
      "newer answer",
    ]);
  });

  it("rejects a failed canonical retry after a newer turn has completed", async () => {
    const chatId = seedChat();
    const failed = store.admitChatTurn(
      "failed-old-turn",
      {
        chatId,
        role: "user",
        content: "old question",
        timestamp: Date.now(),
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      {
        identityContent: canonicalPlainTurnIdentity(chatId, "old question"),
      },
    );
    expect(failed.kind).toBe("admitted");
    store.failChatTurn(chatId, "failed-old-turn");
    let modelCalls = 0;
    const model: ModelPort = {
      call(): Promise<NormalizedResponse> {
        modelCalls += 1;
        return Promise.resolve(normalizedResponse("new answer"));
      },
    };
    const sharedDeps = deps(model);
    await expect(
      handleSendDesktopChat(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            content: "new question",
            clientTurnId: "newer-turn",
          }),
          captureRes().res,
        ),
        sharedDeps,
      ),
    ).resolves.toMatchObject({ status: 200 });

    const retry = await handleSendDesktopChat(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          content: "old question",
          clientTurnId: "failed-old-turn",
        }),
        captureRes().res,
      ),
      sharedDeps,
    );

    expect(retry).toMatchObject({
      status: 409,
      body: { error: { code: "CHAT_TURN_IDEMPOTENCY_CONFLICT" } },
    });
    expect(modelCalls).toBe(1);
    expect(store.listMessages(chatId).map((entry) => entry.content)).toEqual([
      "old question",
      "new question",
      "new answer",
    ]);
  });

  it("includes the current user turn as the LAST prompt message on a fresh chat", async () => {
    const chatId = seedChat();
    const { model, recorded } = streamingModel("answer");
    const res = captureRes();
    await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "What is the capital of France?",
        }),
        res.res,
      ),
      deps(model),
    );

    // Pre-fix the prompt was built before the user turn was persisted, so the recorded messages
    // were `[system]` only — the LAST role would be "system". The fix makes the user turn last.
    expect(lastRecordedRole(recorded)).toBe("user");
    expect(lastRecordedContent(recorded)).toContain("What is the capital of France?");
  });

  it("pins compaction accounting before admitting the streamed user turn", async () => {
    const chatId = seedChat();
    const { model } = streamingModel("answer");
    const res = captureRes();
    let countAtAccounting = -1;
    const observingStore: UiStore = {
      ...store,
      countMessages: (id) => {
        countAtAccounting = store.countMessages(id);
        return countAtAccounting;
      },
    };

    await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "fresh turn" }),
        res.res,
      ),
      deps(model, { store: observingStore }),
    );

    expect(countAtAccounting).toBe(0);
  });

  it("ends the prompt on the NEW user turn (not the prior assistant turn) for a history chat", async () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "earlier question");
    seedMessage(chatId, "assistant", "earlier assistant answer");
    const { model, recorded } = streamingModel("answer");
    const res = captureRes();
    await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "follow-up question",
        }),
        res.res,
      ),
      deps(model),
    );

    const roles = recorded.request?.messages.map((message) => message.role) ?? [];
    // Pre-fix the array ended on the prior "assistant" turn (the new user turn was missing).
    expect(roles.at(-1)).toBe("user");
    expect(lastRecordedContent(recorded)).toContain("follow-up question");
    // The prior assistant content is still present earlier in the conversation.
    const assistantContents = (recorded.request?.messages ?? [])
      .filter((message) => message.role === "assistant")
      .map((message) => message.content);
    expect(assistantContents.some((content) => content.includes("earlier assistant answer"))).toBe(
      true,
    );
  });

  // Codex review 2026-12-12: the turn's stream carries the model's own progress per step (counts
  // only, before redaction publishes the paragraph), and nothing follows its terminal frame.
  it("streams the model's progress as counts only, before the terminal frame", async () => {
    const chatId = seedChat();
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("One long paragraph.")),
      async *callStream(request: GatewayCallRequest): AsyncGenerator<GatewayStreamChunk> {
        // What the gateway hears while redaction still holds the paragraph back.
        request.generationObserver?.(19);
        await Promise.resolve();
        yield { type: "delta", token: "One long paragraph." };
        yield { type: "done", response: normalizedResponse("One long paragraph.") };
      },
    };
    const res = captureRes();
    await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "explain" }),
        res.res,
      ),
      deps(model),
    );

    const records = parseSse(res.writes);
    const progress = records.filter((record) => record.event === "model-progress");
    expect(progress.map((record) => record.data)).toEqual([
      { step: 1, chars: 0 },
      { step: 1, chars: 19 },
    ]);
    expect(records.findIndex((record) => record.event === "model-progress")).toBeLessThan(
      records.findIndex((record) => record.event === "token"),
    );
    expect(eventFrames(records).map((record) => record.event)).toEqual(["done"]);
  });

  it("persists exactly one user + one assistant message on done (no duplicate user)", async () => {
    const chatId = seedChat();
    const before = store.listMessages(chatId).length;
    const { model } = streamingModel("the answer");
    const res = captureRes();
    await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        res.res,
      ),
      deps(model),
    );

    const after = store.listMessages(chatId);
    // Exactly two new rows — if persistStreamedTurn ALSO created a user message (the duplicate the
    // fix removes), this would be 3. The single "hello" turn must appear exactly once.
    expect(after.length - before).toBe(2);
    expect(after.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(
      after.filter((message) => message.role === "user" && message.content === "hello"),
    ).toHaveLength(1);

    const terminal = eventFrames(parseSse(res.writes));
    expect(terminal).toHaveLength(1);
    const done = terminal.find((record) => record.event === "done");
    expect(done).toBeDefined();
    const payload = done?.data as { messages: { role: string }[] };
    expect(payload.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
  });

  it("replays a completed stream as the same done payload without a second stream", async () => {
    const chatId = seedChat();
    const streaming = streamingModel("the replayable answer");
    const request = {
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "stream exactly once",
      clientTurnId: "stream-turn-1",
    };
    const first = captureRes();
    await handleSendDesktopChatStream(
      routeContext(makeReq(request), first.res),
      deps(streaming.model),
    );
    const replay = captureRes();
    await handleSendDesktopChatStream(
      routeContext(makeReq(request), replay.res),
      deps(streaming.model, {
        config: customModelConfig("retired-model"),
        modelPortFactory: (): never => {
          throw new Error("completed stream replay reached provider resolution");
        },
      }),
    );

    const firstTerminal = eventFrames(parseSse(first.writes));
    const replayTerminal = eventFrames(parseSse(replay.writes));
    expect(firstTerminal).toHaveLength(1);
    expect(replayTerminal).toHaveLength(1);
    const firstDone = firstTerminal.find((record) => record.event === "done")?.data as {
      messages: readonly { id: string }[];
    };
    const replayDone = replayTerminal.find((record) => record.event === "done")?.data as {
      messages: readonly { id: string }[];
    };
    expect(replayDone.messages.map((message) => message.id)).toEqual(
      firstDone.messages.map((message) => message.id),
    );
    expect(streaming.calls.count).toBe(1);
    expect(store.listMessages(chatId)).toHaveLength(2);
  });

  describe.each(["buffered", "streamed", "regenerated"] as const)(
    "%s plain Chat completion",
    (mode) => {
      const handler = {
        buffered: handleSendDesktopChat,
        streamed: handleSendDesktopChatStream,
        regenerated: handleRegenerateDesktopChat,
      }[mode];

      async function incompleteTurn(
        chatId: string,
        model: ModelPort,
        reason: "length" | "error" | "cancelled",
      ): Promise<{ captured: CapturedRes; outcome: unknown }> {
        const captured = captureRes();
        const records: import("./diagnostics-log.js").ServerDiagnosticRecord[] = [];
        const correlationId = `incomplete-${mode}-${reason}`;
        const outcome = await handler(
          { ...routeContext(turnInput(chatId), captured.res), correlationId },
          deps(model, { diagnostics: { record: (record) => records.push(record) } }),
        );
        expect(records).toHaveLength(1);
        const exhausted = reason === "length";
        expect(records[0]).toMatchObject({
          correlationId,
          code: exhausted ? "GATEWAY_OUTPUT_EXHAUSTED" : "GATEWAY_PROVIDER_ERROR",
          errorClass: exhausted ? "ProviderOutputExhaustedError" : "ProviderError",
          message: "server-operation-failed",
          source: mode === "streamed" ? "chat.stream" : "chat.send",
        });
        const evidence = JSON.stringify(records);
        expect(evidence).not.toMatch(/The total is 12|compute the total|original answer/u);
        return { captured, outcome };
      }

      function turnInput(
        chatId: string,
        clientTurn: { readonly clientTurnId?: string } = {
          clientTurnId: "plain-completion-check",
        },
      ): IncomingMessage {
        seedMessage(chatId, "user", "original question");
        seedMessage(chatId, "assistant", "original answer");
        return makeReq({
          chatId,
          projectPath: projectDir,
          content: "compute the total",
          assistantMessageId: store.listMessages(chatId).at(-1)?.id,
          modelId: CHAT_MODEL,
          ...clientTurn,
        });
      }

      it("keeps an answer cut at the length limit and names it as unfinished (#4885)", async () => {
        const chatId = seedChat();
        const response: NormalizedResponse = {
          ...normalizedResponse("The total is 12"),
          finishReason: "length",
        };
        const model: ModelPort = {
          call: () => Promise.resolve(response),
          async *callStream(): AsyncGenerator<GatewayStreamChunk> {
            yield { type: "delta", token: response.content };
            yield await Promise.resolve({ type: "done", response });
          },
        };
        const captured = captureRes();
        const outcome = await handler(routeContext(turnInput(chatId), captured.res), deps(model));
        const messages = store.listMessages(chatId);
        const answer = messages.filter(({ role }) => role === "assistant").at(-1);
        expect(answer?.content).toBe(response.content);
        const records = messages.flatMap((message) => message.toolTranscript?.cutAnswers ?? []);
        expect(records).toEqual([
          { reason: "length", answer: chatTurnEndAnswerFingerprint(response.content) },
        ]);
        // The reply carries the user turn with its record: the Chat reads it from there.
        if (mode === "streamed") expect(captured.writes.join("")).toContain('"cutAnswers"');
        else {
          const { body } = outcome as { body: { messages: readonly ChatMessage[] } };
          expect(body.messages.flatMap((m) => m.toolTranscript?.cutAnswers ?? [])).toEqual(records);
        }
      });

      // A cut can split an emoji; the store keeps the lone half as U+FFFD.
      it("still names an answer cut in the middle of a character", async () => {
        const chatId = seedChat();
        const response: NormalizedResponse = {
          ...normalizedResponse("The total is \uD83D"),
          finishReason: "length",
        };
        const model: ModelPort = {
          call: () => Promise.resolve(response),
          async *callStream(): AsyncGenerator<GatewayStreamChunk> {
            yield await Promise.resolve({ type: "done", response });
          },
        };
        await handler(routeContext(turnInput(chatId), captureRes().res), deps(model));
        const messages = store.listMessages(chatId);
        const answer = messages.filter(({ role }) => role === "assistant").at(-1);
        const records = messages.flatMap((message) => message.toolTranscript?.cutAnswers ?? []);
        expect(answer?.content).toBe("The total is \uFFFD");
        expect(chatCutAnswerReason(records, answer?.content ?? "")).toBe("length");
      });

      it("commits no cut answer whose record could not be written", async () => {
        const chatId = seedChat();
        const response: NormalizedResponse = {
          ...normalizedResponse("The total is 12"),
          finishReason: "length",
        };
        const model: ModelPort = {
          call: () => Promise.resolve(response),
          async *callStream(): AsyncGenerator<GatewayStreamChunk> {
            yield await Promise.resolve({ type: "done", response });
          },
        };
        // Without a client turn id the answer row is written on its own: the record must be first.
        const input = turnInput(chatId, mode === "regenerated" ? undefined : {});
        vi.spyOn(store, "updateChatToolTranscript").mockImplementation(() => {
          throw new Error("disk full");
        });
        await Promise.resolve(handler(routeContext(input, captureRes().res), deps(model))).catch(
          () => undefined,
        );
        expect(store.listMessages(chatId).map(({ content }) => content)).not.toContain(
          response.content,
        );
      });

      // A regeneration may finish the very text an earlier version was cut at.
      it.runIf(mode === "regenerated")(
        "withdraws the record of a text finished later",
        async () => {
          const chatId = seedChat();
          // The reply returns the person's turn too; its attached text must not travel with it.
          const row = { chatId, runId: undefined, workflowId: undefined, taskType: undefined };
          const rest = { ...row, workflowStatus: undefined, shortResult: undefined };
          const user = store.createMessage({
            ...rest,
            role: "user",
            content: "sum the file",
            timestamp: 1,
            documentContext: [
              {
                id: "d1",
                displayName: "a.txt",
                mimeType: "text/plain",
                sizeBytes: 1,
                extractedBytes: 1,
                text: "x",
                truncated: false,
                truncationMarker: undefined,
              },
            ],
          });
          const earlier = store.createMessage({
            ...rest,
            role: "assistant",
            content: "original answer",
            timestamp: 2,
          });
          const input = makeReq({
            chatId,
            projectPath: projectDir,
            content: "compute the total",
            assistantMessageId: earlier.id,
            modelId: CHAT_MODEL,
            clientTurnId: "plain-completion-check",
          });
          const answer = chatTurnEndAnswerFingerprint("The total is 12");
          store.updateChatToolTranscript(
            user.id,
            { kind: "answer-cut", cut: { reason: "length", answer } },
            "earlier",
          );
          const response = normalizedResponse("The total is 12");
          const model: ModelPort = {
            call: () => Promise.resolve(response),
            async *callStream(): AsyncGenerator<GatewayStreamChunk> {
              yield await Promise.resolve({ type: "done", response });
            },
          };
          const outcome = await handler(routeContext(input, captureRes().res), deps(model));
          expect(store.findMessageById(user.id)?.toolTranscript?.cutAnswers).toBeUndefined();
          const { body } = outcome as { body: { messages: readonly ChatMessage[] } };
          expect(body.messages.some((m) => m.documentContext !== undefined)).toBe(false);
          expect(body.messages.map(({ id }) => id)).toContain(user.id);
          expect(body.messages.some((m) => m.documentContext !== undefined)).toBe(false);
        },
      );

      // The version limit refuses the write: the text already stored was cut and stays marked.
      it.runIf(mode === "regenerated")(
        "keeps the record when the finished version cannot be written",
        async () => {
          const chatId = seedChat();
          const row = { chatId, runId: undefined, workflowId: undefined, taskType: undefined };
          const rest = { ...row, workflowStatus: undefined, shortResult: undefined };
          const user = store.createMessage({ ...rest, role: "user", content: "q", timestamp: 1 });
          const earlier = store.createMessage({
            ...rest,
            role: "assistant",
            content: "The total is 12",
            timestamp: 2,
          });
          const cut = {
            reason: "length",
            answer: chatTurnEndAnswerFingerprint("The total is 12"),
          } as const;
          store.updateChatToolTranscript(user.id, { kind: "answer-cut", cut }, "earlier");
          vi.spyOn(store, "createAssistantResponseVersion").mockImplementation(() => {
            throw new Error("too many versions");
          });
          const input = makeReq({
            chatId,
            projectPath: projectDir,
            content: "q",
            assistantMessageId: earlier.id,
            modelId: CHAT_MODEL,
            clientTurnId: "refused-version",
          });
          const response = normalizedResponse("The total is 12");
          const model: ModelPort = {
            call: () => Promise.resolve(response),
            async *callStream(): AsyncGenerator<GatewayStreamChunk> {
              yield await Promise.resolve({ type: "done", response });
            },
          };
          await expect(handler(routeContext(input, captureRes().res), deps(model))).rejects.toThrow(
            "too many versions",
          );
          expect(store.findMessageById(user.id)?.toolTranscript?.cutAnswers).toEqual([cut]);
        },
      );

      it.runIf(mode === "regenerated")(
        "keeps the finished version when its old record cannot be withdrawn",
        async () => {
          const chatId = seedChat();
          const row = { chatId, runId: undefined, workflowId: undefined, taskType: undefined };
          const rest = { ...row, workflowStatus: undefined, shortResult: undefined };
          const user = store.createMessage({ ...rest, role: "user", content: "q", timestamp: 1 });
          const earlier = store.createMessage({
            ...rest,
            role: "assistant",
            content: "original answer",
            timestamp: 2,
          });
          const answer = chatTurnEndAnswerFingerprint("The total is 12");
          const cut = { reason: "length", answer } as const;
          store.updateChatToolTranscript(user.id, { kind: "answer-cut", cut }, "earlier");
          vi.spyOn(store, "updateChatToolTranscript").mockImplementation(() => {
            throw new Error("database is busy");
          });
          const input = makeReq({
            chatId,
            projectPath: projectDir,
            content: "q",
            assistantMessageId: earlier.id,
            modelId: CHAT_MODEL,
            clientTurnId: "refused-withdrawal",
          });
          const response = normalizedResponse("The total is 12");
          const model: ModelPort = {
            call: () => Promise.resolve(response),
            async *callStream(): AsyncGenerator<GatewayStreamChunk> {
              yield await Promise.resolve({ type: "done", response });
            },
          };
          const records: import("./diagnostics-log.js").ServerDiagnosticRecord[] = [];
          const diagnostics = {
            record: (entry: (typeof records)[number]): void => void records.push(entry),
          };
          const context = {
            ...routeContext(input, captureRes().res),
            correlationId: "cut-withdraw-1",
          };
          await handler(context, deps(model, { diagnostics }));
          expect(store.findMessageById(earlier.id)?.content).toBe("The total is 12");
          expect(store.findMessageById(user.id)?.toolTranscript?.cutAnswers).toEqual([cut]);
          expect(records).toContainEqual(
            expect.objectContaining({
              operation: "chat.regeneration.cut-record",
              source: "chat.regeneration.post-commit",
              correlationId: "cut-withdraw-1",
              errorClass: "Error",
            }),
          );
        },
      );

      // Only blank text arrived before the limit: nothing to keep, and the true reason is named.
      it("names the output limit when the model cut before any text", async () => {
        const chatId = seedChat();
        const response: NormalizedResponse = {
          ...normalizedResponse(" \n "),
          finishReason: "length",
        };
        const model: ModelPort = {
          call: () => Promise.resolve(response),
          async *callStream(): AsyncGenerator<GatewayStreamChunk> {
            yield await Promise.resolve({ type: "done", response });
          },
        };
        const { captured, outcome } = await incompleteTurn(chatId, model, "length");
        const code =
          mode === "streamed"
            ? (eventFrames(parseSse(captured.writes))[0] as { data: { code: string } }).data.code
            : (outcome as { body: { error: { code: string } } }).body.error.code;
        expect(code).toBe("GATEWAY_OUTPUT_EXHAUSTED");
      });

      it.each(["error", "cancelled"] as const)(
        "keeps a nonempty prefix ending in %s out of responses and history",
        async (finishReason) => {
          const chatId = seedChat();
          const response = { ...normalizedResponse("The total is 12"), finishReason };
          const model: ModelPort = {
            call: () => Promise.resolve(response),
            async *callStream(): AsyncGenerator<GatewayStreamChunk> {
              yield { type: "delta", token: response.content };
              yield await Promise.resolve({ type: "done", response });
            },
          };
          const { captured, outcome } = await incompleteTurn(chatId, model, finishReason);
          if (mode === "streamed") {
            expect(eventFrames(parseSse(captured.writes))).toMatchObject([
              { event: "error", data: { code: "GATEWAY_PROVIDER_ERROR" } },
            ]);
          } else {
            expect(outcome).toMatchObject({
              status: 502,
              body: { error: { code: "GATEWAY_PROVIDER_ERROR" } },
            });
          }
          expect(
            store.listMessages(chatId).filter(({ role }) => role === "assistant"),
          ).toMatchObject([{ content: "original answer" }]);
          expect(
            store.listGatewayMessages(chatId, "", 20).map(({ content }) => content),
          ).not.toContain(response.content);
        },
      );

      it("keeps a newer picker choice when a turn reaches the server late", async () => {
        const chatId = seedChat();
        const request = turnInput(chatId);
        request.headers["x-keiko-chat-model-scope"] = "turn";
        store.updateChat(chatId, { selectedModel: ALTERNATE_CHAT_MODEL });
        const { model } = streamingModel("finished the earlier request");
        const captured = captureRes();
        const outcome = await handler(
          routeContext(request, captured.res),
          deps(model, { config: twoChatModelConfig() }),
        );
        if (mode === "streamed") {
          expect(eventFrames(parseSse(captured.writes))).toMatchObject([{ event: "done" }]);
        } else {
          expect(outcome).toMatchObject({ status: 200 });
        }
        expect(store.listMessages(chatId).at(-1)?.content).toBe("finished the earlier request");
        expect(requiredChat(chatId).selectedModel).toBe(ALTERNATE_CHAT_MODEL);
      });
    },
  );

  it("emits an error and does not persist a fake assistant when done content is empty", async () => {
    const chatId = seedChat();
    const { model } = streamingModel("");
    const res = captureRes();

    await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        res.res,
      ),
      deps(model),
    );

    const records = parseSse(res.writes);
    expect(records.some((record) => record.event === "done")).toBe(false);
    const terminal = eventFrames(records);
    expect(terminal).toHaveLength(1);
    const error = terminal.find((record) => record.event === "error");
    expect(error).toBeDefined();
    expect((error?.data as { code?: string }).code).toBe("GATEWAY_PROVIDER_ERROR");
    const persisted = store.listMessages(chatId);
    expect(persisted.map((message) => message.role)).toEqual(["user"]);
    expect(JSON.stringify(persisted)).not.toContain("The model returned an empty response.");
  });

  it.each(["after some text", "before any text"])(
    "names a full disk %s, also when the turn cannot be settled either",
    async (moment) => {
      const chatId = seedChat();
      const full = (): never => {
        throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
      };
      const model: ModelPort = {
        call: () => Promise.resolve(normalizedResponse("x")),
        async *callStream(): AsyncGenerator<GatewayStreamChunk> {
          if (moment === "after some text")
            yield { type: "delta", token: "A visible answer begins.\n\nHeldTail" };
          await Promise.resolve();
          full();
        },
      };
      const admit = vi.spyOn(store, "admitChatTurn");
      const retain = vi.spyOn(store, "retainInterruptedChatAnswer").mockImplementation(full);
      const fail = vi.spyOn(store, "failChatTurn").mockImplementation(full);
      const records: { source: string }[] = [];
      const res = captureRes();
      const body = {
        chatId,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello",
        clientTurnId: "turn-full-disk-0001",
      };
      await handleSendDesktopChatStream(
        { ...routeContext(makeReq(body), res.res), correlationId: "full-disk-request" },
        deps(model, { diagnostics: { record: (record) => records.push(record) } }),
      );
      expect(retain).toHaveBeenCalledTimes(moment === "after some text" ? 1 : 0);
      expect(fail).toHaveBeenCalled();
      // The store logs a refused ending under the request that asked the question.
      expect(admit.mock.lastCall?.[2]?.correlationId).toBe("full-disk-request");
      expect(records.map((record) => record.source)).toContain("chat.stream.settle");
      const error = parseSse(res.writes).find((record) => record.event === "error");
      expect(error?.data).toMatchObject({
        code: "STORAGE_FULL",
        message: "The disk of this computer is full. Free some space, then try again.",
      });
    },
  );

  it("RB-6: an unexpected mid-stream throw emits INTERNAL with body-free diagnostics", async () => {
    // GEN-OBS-DIAGNOSTICS-602 + STATUS-403: before RB-6 an unexpected (non-gateway) mid-stream throw
    // was silently relabelled GATEWAY_ERROR — falsely blaming the provider — and the cause was
    // dropped with no server-side trace. Now: honest INTERNAL code, a correlation id on the frame,
    // and a redacted diagnostic record.
    const chatId = seedChat();
    const records: {
      correlationId: string;
      source: string;
      message: string;
      errorClass: string;
    }[] = [];
    const throwingModel: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("x")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        yield { type: "delta", token: "partial" };
        await Promise.resolve();
        throw new Error("boom-unexpected-mid-stream");
      },
    };
    const res = captureRes();
    const ctx: RouteContext = {
      ...routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        res.res,
      ),
      correlationId: "cid-mid-stream-000001",
    };
    await handleSendDesktopChatStream(
      ctx,
      deps(throwingModel, { diagnostics: { record: (r) => records.push(r) } }),
    );

    const error = parseSse(res.writes).find((record) => record.event === "error");
    expect(error).toBeDefined();
    const data = error?.data as { code?: string; message?: string; correlationId?: string };
    expect(data.code).toBe("INTERNAL");
    expect(data.code).not.toBe("GATEWAY_ERROR");
    expect(data.correlationId).toBe("cid-mid-stream-000001");

    // Body-free metadata is captured server-side, keyed by the same id.
    expect(records).toHaveLength(1);
    const [record] = records;
    expect(record?.correlationId).toBe("cid-mid-stream-000001");
    expect(record?.source).toBe("chat.stream");
    expect(record?.message).toBe("server-operation-failed");
    expect(JSON.stringify(record)).not.toContain("boom-unexpected-mid-stream");
  });

  it.each(["buffered", "streamed"] as const)(
    "keeps caller admission typed on the public %s boundary",
    async (mode) => {
      const chatId = seedChat();
      const fetchImpl = vi.fn<typeof fetch>();
      const gateway = new Gateway(
        parseGatewayConfig({
          providers: [
            {
              modelId: CHAT_MODEL,
              baseUrl: "https://admission.example.invalid/v1",
              apiKey: "fixture",
              maxRetries: 0,
            },
          ],
          capabilities: [createDefaultChatCapability(CHAT_MODEL)],
        }),
        { fetchImpl },
      );
      const model: ModelPort = {
        call: (request) => gateway.chat({ ...request, attemptAdmission: () => undefined }),
        callStream: (request) =>
          gateway.chatStream({ ...request, attemptAdmission: () => undefined }),
      };
      const records: import("./diagnostics-log.js").ServerDiagnosticRecord[] = [];
      const response = captureRes();
      const ctx = {
        ...routeContext(
          makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
          response.res,
        ),
        correlationId: "cid-caller-admission",
      };
      const handler = mode === "buffered" ? handleSendDesktopChat : handleSendDesktopChatStream;
      const result: unknown = await handler(
        ctx,
        deps(model, { diagnostics: { record: (record) => records.push(record) } }),
      );
      expect(fetchImpl).not.toHaveBeenCalled();
      if (mode === "buffered")
        expect(result).toMatchObject({
          status: 403,
          body: { error: { code: "GATEWAY_ATTEMPT_ADMISSION_DENIED" } },
        });
      else {
        const error = parseSse(response.writes).find((record) => record.event === "error");
        expect(error?.data).toMatchObject({
          code: "GATEWAY_ATTEMPT_ADMISSION_DENIED",
          correlationId: "cid-caller-admission",
        });
      }
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        code: "GATEWAY_ATTEMPT_ADMISSION_DENIED",
        errorClass: "CallerAttemptAdmissionError",
        correlationId: "cid-caller-admission",
        message: "server-operation-failed",
      });
      expect(JSON.stringify(records)).not.toContain("Caller synthesis attempt grant");
      expect(gateway.circuitStatus(CHAT_MODEL)).toMatchObject({
        state: "closed",
        consecutiveFailures: 0,
      });
    },
  );

  // ADR-0173 D5: the streaming call site (streamAndPersist) must stamp the request's correlation id
  // into GatewayCallRequest.logContext, mirroring the buffered path, so a gateway retry line for a
  // streamed turn joins the same trail as the rest of the request.
  it.each(["buffered", "streamed", "regenerated"])(
    "joins %s assistant rendering to its request",
    async (mode) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "debug" }));
      const chatId = seedChat();
      seedMessage(chatId, "user", "original question");
      seedMessage(chatId, "assistant", "original answer");
      const original = store.listMessages(chatId).at(-1);
      const model = streamingModel("continued list");
      const ctx: RouteContext = {
        ...routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "hello",
            assistantMessageId: original?.id,
          }),
          captureRes().res,
        ),
        correlationId: "request-list-render-bridge",
      };
      const handlers = {
        buffered: handleSendDesktopChat,
        streamed: handleSendDesktopChatStream,
        regenerated: handleRegenerateDesktopChat,
      };
      const handler = handlers[mode as keyof typeof handlers];
      await handler(ctx, deps(model.model));
      const assistant = store.listMessages(chatId).at(-1);
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          op: "chat.response.message",
          correlationId: assistant?.id,
          parentCorrelationId: ctx.correlationId,
        }),
      );
    },
  );

  it("threads the request correlation id into the streaming model gateway call's logContext", async () => {
    const chatId = seedChat();
    const streaming = streamingModel("hi");
    const res = captureRes();
    const ctx: RouteContext = {
      ...routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        res.res,
      ),
      correlationId: "cid-stream-logcontext-000001",
    };

    await handleSendDesktopChatStream(ctx, deps(streaming.model));

    expect(streaming.calls.count).toBe(1);
    expect(streaming.recorded.request?.logContext?.correlationId).toBe(
      "cid-stream-logcontext-000001",
    );
  });

  it("persists the user message but NO assistant message when the stream is cancelled", async () => {
    const chatId = seedChat();
    // captureResWithEvents is required here so the res.on("close") listener registered by
    // abortOnDisconnect actually fires when emitClose() is called. The deprecated req "aborted"
    // path was removed; res "close" is now the canonical abort trigger.
    const captured = captureResWithEvents();
    const req = makeReq({
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "cancel me",
    });
    // The generator yields one delta, fires emitClose() (res "close" → controller.abort), then
    // streamConversation sees signal.aborted at the next loop iteration and returns undefined.
    const { model } = streamingModel("never persisted", () => {
      captured.emitClose();
    });
    await handleSendDesktopChatStream(routeContext(req, captured.res), deps(model));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    const events = parseSse(captured.writes).map((record) => record.event);
    expect(events.filter((event) => event === "cancelled")).toHaveLength(1);
    expect(eventFrames(events.map((event) => ({ event }))).map((record) => record.event)).toEqual([
      "cancelled",
    ]);
    expect(events).not.toContain("done");

    const persisted = store.listMessages(chatId);
    expect(persisted.map((message) => message.role)).toEqual(["user"]);
    expect(persisted.some((message) => message.role === "assistant")).toBe(false);
  });

  it.each([
    { mode: "disconnected browser", clientTurnId: "interrupted-disconnect", state: "cancelled" },
    { mode: "provider error", clientTurnId: "interrupted-provider", state: "failed" },
    { mode: "provider EOF", clientTurnId: "interrupted-eof", state: "failed" },
    { mode: "provider error", clientTurnId: undefined, state: "failed" },
  ] as const)(
    "retains only published answer text after a $mode (turn $clientTurnId)",
    async ({ mode, clientTurnId, state }) => {
      const chatId = seedChat();
      const captured = captureResWithEvents();
      const model: ModelPort = {
        call: () => Promise.resolve(normalizedResponse("Buffered output.")),
        async *callStream(): AsyncGenerator<GatewayStreamChunk> {
          yield await Promise.resolve({
            type: "delta" as const,
            token: "A visible answer begins.\n\nHeldTail",
          });
          if (mode === "disconnected browser") captured.emitClose();
          if (mode === "provider error") throw new Error("The provider connection ended.");
        },
      };
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        content: "Keep the visible answer",
        ...(clientTurnId === undefined ? {} : { clientTurnId }),
      });

      const sink = createBufferedServerLogSink();
      const correlationId = "stream-interrupted-answer-proof";
      await handleSendDesktopChatStream(
        { ...routeContext(req, captured.res), correlationId },
        deps(model, { activityLog: sink }),
      );

      const frames = parseSse(captured.writes);
      const published = frames
        .flatMap(({ event, data }) => {
          if (event !== "token" || typeof data !== "object" || data === null || !("text" in data)) {
            return [];
          }
          return typeof data.text === "string" ? [data.text] : [];
        })
        .join("");
      expect(published).toContain("A visible answer begins.");
      expect(published).not.toContain("HeldTail");
      expect(eventFrames(frames).map(({ event }) => event)).not.toContain("done");

      const stored = store.listMessages(chatId);
      expect(stored.filter((message) => message.role === "assistant")).toMatchObject([
        { content: published, turnState: state },
      ]);
      expect(store.listGatewayMessages(chatId, "another-turn", 20)).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ content: published })]),
      );
      const retained = sink.events.filter((event) => event.op === "chat.stream.answer-retained");
      expect(retained).toHaveLength(1);
      const line = formatActivityLogProofLine(retained[0] ?? {});
      expect(expectActivityLogProof("chat.stream.answer-retained.line", line)).toMatchObject({
        correlationId,
        state,
        retainedChars: published.length,
      });
      expect(line).not.toContain("A visible answer begins.");
    },
  );

  it.each([false, true])(
    "settles the dispatched answer privately after expiry (signed out: %s)",
    async (signedOut) => {
      const tail = "final paragraph";
      const chatId = seedChat();
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        content: "Question",
        clientTurnId: "expiry",
      });
      const captured = captureResWithEvents();
      Object.assign(captured.res, { req });
      let live = true;
      let runOut = false;
      bindRequestStreamAuthority(
        req,
        () => live,
        "session",
        () => runOut,
      );
      const model: ModelPort = {
        call: () => Promise.resolve(normalizedResponse("Buffered answer")),
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          yield await Promise.resolve({
            type: "delta" as const,
            token: "Visible text.\n\nHeldTail",
          });
          live = false;
          runOut = true;
          endSseStreamIfAuthorityEnded(captured.res);
          if (signedOut) runOut = false;
          yield { type: "delta", token: tail };
          yield { type: "done", response: normalizedResponse("Visible text.\n\nHeldTail" + tail) };
        },
      };
      await handleSendDesktopChatStream(routeContext(req, captured.res), deps(model));
      expect(captured.destroyed).toBe(true);
      expect(captured.writes.join("")).not.toContain("HeldTail");
      expect(captured.writes.join("")).not.toContain("event: done");
      if (signedOut) {
        expect(store.listMessages(chatId)).toMatchObject([
          { role: "user", turnState: "cancelled" },
        ]);
        return;
      }
      expect(store.listMessages(chatId)).toMatchObject([
        { role: "user", turnState: "completed" },
        { role: "assistant", content: "Visible text.\n\nHeldTail" + tail },
      ]);
    },
  );

  it("finishes the answer and reports once when a checkpoint cannot be written", async () => {
    let attempts = 0;
    store = {
      ...store,
      checkpointChatAnswer: (): void => {
        attempts += 1;
        throw new Error("database or disk is full");
      },
    };
    const chatId = seedChat();
    const req = makeReq({
      chatId,
      projectPath: projectDir,
      content: "Question",
      clientTurnId: "checkpoint-refused",
    });
    const captured = captureResWithEvents();
    const diagnostics: import("./diagnostics-log.js").ServerDiagnosticRecord[] = [];
    const held = heldStreamingModel("Already visible");
    const running = handleSendDesktopChatStream(
      routeContext(req, captured.res),
      deps(held.model, { diagnostics: { record: (record) => diagnostics.push(record) } }),
    );
    await held.firstDeltaPublished;
    held.release();
    await running;
    expect(captured.writes.join("")).toContain("event: done");
    expect(store.listMessages(chatId)[0]).toMatchObject({ turnState: "completed" });
    expect(attempts).toBe(1);
    expect(
      diagnostics.filter(({ operation }) => operation === "chat.answer.checkpoint"),
    ).toHaveLength(1);
  });

  it("recovers the published prefix after restart before the provider settles", async () => {
    store.close();
    const path = join(tmp, "running.db");
    store = withMemoryAllowed(createNodeUiStore(path));
    store.createProject(projectDir, "repo");
    const chatId = seedChat();
    const clientTurnId = "crash-between-deltas";
    const req = makeReq({ chatId, projectPath: projectDir, content: "Question", clientTurnId });
    const captured = captureResWithEvents();
    const held = heldStreamingModel("Already visible");
    const running = handleSendDesktopChatStream(routeContext(req, captured.res), deps(held.model));
    await held.firstDeltaPublished;
    try {
      expect(captured.writes.join("")).toContain("Already visible.");
      const events = createBufferedServerLogSink();
      const reopened = buildUiStoreOverDatabase(openNodeUiDatabase(path, events));
      try {
        expect(reopened.listMessages(chatId)).toMatchObject([
          { role: "user", turnState: "failed" },
          { role: "assistant", turnState: "failed", content: "Already visible.\n\n" },
        ]);
        const identity = canonicalPlainTurnIdentity(chatId, "Question");
        expect(reopened.inspectChatTurn(chatId, clientTurnId, identity).kind).toBe("interrupted");
        expect(events.events.find((event) => event.op === "store.opened")?.extra).toMatchObject({
          recoveredAnswerCount: 1,
        });
        expect(JSON.stringify(events.events)).not.toContain("Already visible");
      } finally {
        reopened.close();
      }
    } finally {
      held.release();
      await running;
    }
  });

  it.each([
    { ended: "revoked", ranOut: false },
    { ended: "past its time", ranOut: true },
  ])("keeps emitted text only of a session that ran out ($ended)", async ({ ranOut }) => {
    const chatId = seedChat();
    const clientTurnId = "ended-between-deltas";
    const req = makeReq({ chatId, projectPath: projectDir, content: "Question", clientTurnId });
    const captured = captureResWithEvents();
    let live = true;
    Object.assign(captured.res, { req });
    bindRequestStreamAuthority(
      req,
      () => live,
      "session",
      () => ranOut,
    );
    const sink = createBufferedServerLogSink();
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("Buffered answer")),
      async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
        request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
        yield await Promise.resolve({ type: "delta" as const, token: "Visible text.\n\nHeldTail" });
        live = false;
        endSseStreamIfAuthorityEnded(captured.res);
        yield { type: "delta", token: "More text" };
      },
    };

    await handleSendDesktopChatStream(
      routeContext(req, captured.res),
      deps(model, { activityLog: sink }),
    );

    expect(captured.destroyed).toBe(true);
    expect(captured.writes.join("")).toContain("Visible text.");
    expect(captured.writes.join("")).not.toContain("More text");
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", turnState: "cancelled" },
      ...(ranOut
        ? [{ role: "assistant", turnState: "cancelled", content: "Visible text.\n\n" }]
        : []),
    ]);
    expect(sink.events.some((event) => event.op === "chat.stream.answer-retained")).toBe(ranOut);
  });

  it.each([false, true])(
    "settles a refused next attempt by whether the session ran out (%s)",
    async (ranOut) => {
      const chatId = seedChat();
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        content: "Question",
        clientTurnId: "ended-between-attempts",
      });
      const captured = captureResWithEvents();
      let live = true;
      bindRequestStreamAuthority(
        req,
        () => live,
        "session",
        () => ranOut,
      );
      const model: ModelPort = {
        call: () => Promise.resolve(normalizedResponse("Buffered answer")),
        async *callStream(request): AsyncGenerator<GatewayStreamChunk> {
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          yield await Promise.resolve({ type: "delta" as const, token: "Visible text.\n\n" });
          live = false;
          request.attemptAdmission?.({ promptTokens: 1, maxOutputTokens: 1 });
          yield { type: "delta", token: "More text" };
        },
      };

      await handleSendDesktopChatStream(
        routeContext(req, captured.res),
        deps(model, { chatTurnBrowserSessionEnded: () => !live }),
      );

      expect(captured.writes.join("")).not.toContain("More text");
      expect(store.listMessages(chatId)).toMatchObject([
        { role: "user", turnState: "cancelled" },
        ...(ranOut
          ? [{ role: "assistant", turnState: "cancelled", content: "Visible text.\n\n" }]
          : []),
      ]);
    },
  );

  it("keeps the original partial answer on a matching retry of the interrupted turn", async () => {
    const chatId = seedChat();
    const clientTurnId = "interrupted-retry";
    const request = { chatId, projectPath: projectDir, content: "Question", clientTurnId };
    const streamAttempt = vi.fn(async function* (): AsyncGenerator<GatewayStreamChunk> {
      yield await Promise.resolve({ type: "delta" as const, token: "Visible text.\n\nHeldTail" });
    });
    const bufferedAttempt = vi.fn(() => Promise.resolve(normalizedResponse("Buffered answer")));
    const handlers = deps({ call: bufferedAttempt, callStream: streamAttempt });
    await handleSendDesktopChatStream(routeContext(makeReq(request), captureRes().res), handlers);

    for (const send of [handleSendDesktopChatStream, handleSendDesktopChat]) {
      const replay = await send(routeContext(makeReq(request), captureRes().res), handlers);
      expect(replay).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "CHAT_TURN_IDEMPOTENCY_CONFLICT",
            message: "This chat turn was interrupted. Its partial answer is saved in the chat.",
          },
        },
      });
    }

    expect(streamAttempt).toHaveBeenCalledTimes(1);
    expect(bufferedAttempt).not.toHaveBeenCalled();
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", turnState: "failed" },
      { role: "assistant", turnState: "failed", content: "Visible text.\n\n" },
    ]);
  });

  it("leaves a completed legacy answer alone when the stream reports a late interruption", () => {
    const chatId = seedChat();
    seedMessage(chatId, "user", "Earlier question.");
    const user = store.listMessages(chatId)[0];
    if (user === undefined) throw new Error("Missing legacy question fixture");
    seedMessage(chatId, "assistant", "The whole answer.");

    expect(
      store.retainInterruptedChatAnswer({
        chatId,
        userMessageId: user.id,
        state: "failed",
        content: "The whole",
      }),
    ).toBeUndefined();
    expect(
      store.listMessages(chatId).filter((message) => message.role === "assistant"),
    ).toMatchObject([{ content: "The whole answer." }]);
  });

  it("closes a successful provider iterator exactly once after its done chunk", async () => {
    const chatId = seedChat();
    const release = vi.fn(() =>
      Promise.resolve({ done: true, value: undefined } as IteratorResult<GatewayStreamChunk>),
    );
    const iterator: AsyncIterator<GatewayStreamChunk> = {
      next: () =>
        Promise.resolve({
          done: false,
          value: { type: "done", response: normalizedResponse("iterator answer") },
        }),
      return: release,
    };
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("buffered")),
      callStream: () => ({ [Symbol.asyncIterator]: () => iterator }),
    };
    const captured = captureRes();

    await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, content: "close normal iterator" }),
        captured.res,
      ),
      deps(model),
    );

    expect(release).toHaveBeenCalledOnce();
    expect(eventFrames(parseSse(captured.writes))).toEqual([
      expect.objectContaining({ event: "done" }),
    ]);
  });

  it("keeps the chat lock until a provider iterator that ignored cancellation settles", async () => {
    vi.useFakeTimers();
    try {
      const chatId = seedChat();
      const nextStarted = deferred<undefined>();
      const pendingNext = deferred<IteratorResult<GatewayStreamChunk>>();
      const release = vi.fn(() =>
        Promise.resolve({ done: true, value: undefined } as IteratorResult<GatewayStreamChunk>),
      );
      const iterator: AsyncIterator<GatewayStreamChunk> = {
        next: () => {
          nextStarted.resolve(undefined);
          return pendingNext.promise;
        },
        return: release,
      };
      const model: ModelPort = {
        call: () => Promise.resolve(normalizedResponse("successor answer")),
        callStream: () => ({ [Symbol.asyncIterator]: () => iterator }),
      };
      const sharedDeps = deps(model);
      const captured = captureResWithEvents();
      const first = handleSendDesktopChatStream(
        routeContext(
          makeReq({ chatId, projectPath: projectDir, content: "stuck stream" }),
          captured.res,
        ),
        sharedDeps,
      );
      await nextStarted.promise;
      const successor = handleSendDesktopChat(
        routeContext(
          makeReq({ chatId, projectPath: projectDir, content: "successor turn" }),
          captureRes().res,
        ),
        sharedDeps,
      );

      captured.emitClose();

      await expect(first).resolves.toBe(STREAMING);
      let successorSettled = false;
      void successor.then(() => {
        successorSettled = true;
      });
      await Promise.resolve();
      expect(successorSettled).toBe(false);
      expect(store.listMessages(chatId).map((message) => message.content)).toEqual([
        "stuck stream",
      ]);

      pendingNext.resolve({ done: true, value: undefined });
      await expect(successor).resolves.toMatchObject({ status: 200 });
      expect(release).toHaveBeenCalledOnce();
      expect(captured.status).toBe(200);
      const terminal = eventFrames(parseSse(captured.writes));
      expect(terminal).toEqual([expect.objectContaining({ event: "cancelled" })]);
      const writesAfterSettlement = captured.writes.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(captured.writes).toHaveLength(writesAfterSettlement);
    } finally {
      vi.useRealTimers();
    }
  });

  // ADR-0141 (#4673): the terminal `done` frame is written only while the browser session that
  // opened the stream is still live, like every other frame.
  it("writes no terminal done frame once the stream's browser session has ended", async () => {
    const chatId = seedChat();
    const captured = captureResWithEvents();
    const req = makeReq({
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "hello ended session",
    });
    let live = true;
    Object.assign(captured.res, { req });
    bindRequestStreamAuthority(req, () => live);
    // The session ends as the provider is asked, before any frame reaches the stream: the step's
    // `model-progress` start frame is written on the stream's first read, after this point (#4689).
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("answer")),
      callStream: (): AsyncGenerator<GatewayStreamChunk> => {
        live = false;
        // eslint-disable-next-line @typescript-eslint/require-await
        return (async function* answer(): AsyncGenerator<GatewayStreamChunk> {
          yield { type: "done", response: normalizedResponse("answer") };
        })();
      },
    };
    await handleSendDesktopChatStream(routeContext(req, captured.res), deps(model));

    expect(parseSse(captured.writes)).toEqual([]);
    expect(captured.destroyed).toBe(true);
  });

  // The terminal gate on its own: the session ends right after the answer's text reached the
  // stream, so the next frame the turn writes is its terminal `done` frame.
  it("writes no terminal done frame when the browser session ends after the answer streamed", async () => {
    const chatId = seedChat();
    const captured = captureResWithEvents();
    const req = makeReq({
      chatId,
      projectPath: projectDir,
      modelId: CHAT_MODEL,
      content: "hello late end",
    });
    let live = true;
    Object.assign(captured.res, { req });
    bindRequestStreamAuthority(req, () => live);
    const write = captured.res.write.bind(captured.res);
    Object.assign(captured.res, {
      write: (frame: string): boolean => {
        const written = write(frame);
        if (frame.startsWith("event: token")) live = false;
        return written;
      },
    });
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("answer")),
      // eslint-disable-next-line @typescript-eslint/require-await
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        yield { type: "delta", token: "answer" };
        yield { type: "done", response: normalizedResponse("answer") };
      },
    };
    await handleSendDesktopChatStream(routeContext(req, captured.res), deps(model));

    const events = parseSse(captured.writes).map((frame) => frame.event);
    expect(events).toContain("token");
    expect(events).not.toContain("done");
    expect(captured.destroyed).toBe(true);
  });

  it("destroys the socket and aborts the controller when the reader stalls after res.write() returns false (backpressure)", async () => {
    // RED reason: before this fix the token write called ctx.res.write() directly and discarded the
    // return value, so a slow client's backpressure signal was silently ignored.
    // GREEN reason: writeSseFrame queues the frame, waits for drain, and once the reader has drained
    // nothing for SSE_STALLED_READER_TIMEOUT_MS calls controller.abort() + res.destroy().
    vi.useFakeTimers();
    try {
      const chatId = seedChat();
      const captured = captureResWithEvents();
      // Signal backpressure on the first write so the very first token starts the stall wait.
      captured.writeReturns = false;
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello slow client",
      });
      const held = heldStreamingModel("answer");
      const outcome = handleSendDesktopChatStream(
        routeContext(req, captured.res),
        deps(held.model),
      );
      await held.firstDeltaPublished;
      await vi.advanceTimersByTimeAsync(0);

      // The frame is queued, not dropped, and a false write alone tears nothing down.
      expect(parseSse(captured.writes).map((record) => record.event)).toContain("token");
      expect(captured.destroyed).toBe(false);
      expect(held.signal()?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(SSE_STALLED_READER_TIMEOUT_MS - 1);
      expect(captured.destroyed).toBe(false);
      expect(held.signal()?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await outcome;

      // The socket must have been destroyed and the producer aborted.
      expect(captured.destroyed).toBe(true);
      expect(held.signal()?.aborted).toBe(true);
      // After backpressure the controller was aborted, so no "done" event is written.
      const events = parseSse(captured.writes).map((record) => record.event);
      expect(events).not.toContain("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT relabel a backpressure kill as a user 'cancelled' event (GEN-PERF-CHAT-006)", async () => {
    // RED reason: pre-fix, a backpressure kill left turn === undefined and the handler unconditionally
    // wrote sseMessage('cancelled') to the already-destroyed socket, so a slow-client termination was
    // indistinguishable downstream from an intentional user cancel.
    // GREEN reason: streamConversation flags termination.backpressure via the writeSseFrame signal;
    // the caller then skips the 'cancelled' terminal frame, keeping the two terminations distinct.
    vi.useFakeTimers();
    try {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const chatId = seedChat();
      const captured = captureResWithEvents();
      captured.writeReturns = false; // backpressure on the first token write
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello slow client",
      });
      const held = heldStreamingModel("answer");
      const outcome = handleSendDesktopChatStream(
        routeContext(req, captured.res),
        deps(held.model),
      );
      await held.firstDeltaPublished;
      await vi.advanceTimersByTimeAsync(SSE_STALLED_READER_TIMEOUT_MS - 1);
      expect(captured.destroyed).toBe(false);
      expect(held.signal()?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await outcome;

      const events = parseSse(captured.writes).map((record) => record.event);
      expect(captured.destroyed).toBe(true);
      // The distinguishing assertion: a backpressure kill is NOT surfaced as a user cancel.
      expect(events).not.toContain("cancelled");
      expect(events).not.toContain("done");
      const closed = sink.events.find((event) => event.op === "sse.stream.closed");
      expect((closed?.extra as { reason?: unknown } | undefined)?.reason).toBe(
        "backpressure-killed",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("pauses model iterator pulls after a false write until the response drains", async () => {
    const chatId = seedChat();
    const captured = captureResWithEvents();
    captured.writeReturns = false;
    let drained = false;
    Object.defineProperty(captured.res, "writableNeedDrain", {
      get: () => captured.writes.length > 0 && !drained,
    });
    const next = vi
      .fn<() => Promise<IteratorResult<GatewayStreamChunk>>>()
      .mockResolvedValueOnce({
        done: false,
        value: { type: "delta", token: "First answer block.\n\nSecond block" },
      })
      .mockResolvedValueOnce({
        done: false,
        value: {
          type: "done",
          response: normalizedResponse("First answer block."),
        },
      });
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("buffered")),
      callStream: () => ({ [Symbol.asyncIterator]: () => ({ next }) }),
    };
    const outcome = handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "respect the reader pace",
        }),
        captured.res,
      ),
      deps(model),
    );
    try {
      await vi.waitFor(() => {
        expect(parseSse(captured.writes).map((record) => record.event)).toContain("token");
      });
      expect(next).toHaveBeenCalledTimes(1);
      expect(captured.ended).toBe(false);
      expect(captured.destroyed).toBe(false);

      drained = true;
      captured.writeReturns = true;
      captured.emitDrain();
      await outcome;

      expect(next).toHaveBeenCalledTimes(2);
      expect(parseSse(captured.writes).map((record) => record.event)).toContain("done");
      expect(captured.destroyed).toBe(false);
    } finally {
      drained = true;
      captured.writeReturns = true;
      captured.emitDrain();
      await outcome;
    }
  });

  it("keeps the stream open when a false write is followed by drain", async () => {
    vi.useFakeTimers();
    try {
      const chatId = seedChat();
      const captured = captureResWithEvents();
      captured.writeReturns = false;
      const req = makeReq({
        chatId,
        projectPath: projectDir,
        modelId: CHAT_MODEL,
        content: "hello draining client",
      });
      const held = heldStreamingModel("answer");
      const outcome = handleSendDesktopChatStream(
        routeContext(req, captured.res),
        deps(held.model),
      );
      await held.firstDeltaPublished;

      captured.emitDrain();
      captured.writeReturns = true;
      await vi.advanceTimersByTimeAsync(SSE_STALLED_READER_TIMEOUT_MS * 2);
      expect(captured.destroyed).toBe(false);
      expect(held.signal()?.aborted).toBe(false);

      held.release();
      await outcome;

      const events = parseSse(captured.writes).map((record) => record.event);
      expect(captured.destroyed).toBe(false);
      expect(held.signal()?.aborted).toBe(false);
      expect(events).toContain("done");
      expect(events).not.toContain("cancelled");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { count: 0, expected: true },
    { count: 20, expected: false },
    { count: 50, expected: true },
  ])(
    "applies the Chat lexical floor in the streamed prompt at $count prior messages (#4841)",
    async ({ count, expected }) => {
      const memoryDir = join(tmp, "memory-vault");
      mkdirSync(memoryDir);
      const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
      insertAcceptedMemory(memoryVault, "Use pnpm instead of npm for installs.");

      const chatId = seedChat();
      if (count > 0) seedRecallHistory(store, projectDir, count);
      const { model, recorded } = streamingModel("answer");
      const res = captureRes();
      await handleSendDesktopChatStream(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "Which package manager should I use?",
            memory: { enabled: true, budgetTokens: 900, context: {} },
          }),
          res.res,
        ),
        deps(model, { memoryVault }),
      );

      expect(lastRecordedRole(recorded)).toBe("user");
      expect(lastRecordedContent(recorded).includes("Included memory context:")).toBe(expected);
      expect(lastRecordedContent(recorded).includes("Use pnpm instead of npm")).toBe(expected);
      memoryVault.close();
    },
  );

  it("persists the canonical user before a fallible streamed-memory retrieval", async () => {
    const memoryDir = join(tmp, "failing-memory-vault");
    mkdirSync(memoryDir);
    const memoryVault = createMemoryVault({ memoryDir, redactString: (value) => value });
    const failingMemoryVault = new Proxy(memoryVault, {
      get(target, property, receiver): unknown {
        if (property === "listMemoriesByScope") {
          return (): never => {
            throw new Error("memory retrieval failed");
          };
        }
        return Reflect.get(target, property, receiver) as unknown;
      },
    });
    const chatId = seedChat();
    const { model, recorded } = streamingModel("must not answer");
    const res = captureRes();

    await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Keep this final transcript",
          memory: { enabled: true, budgetTokens: 900, context: {} },
        }),
        res.res,
      ),
      deps(model, { memoryVault: failingMemoryVault }),
    );

    expect(recorded.request).toBeUndefined();
    expect(store.listMessages(chatId)).toMatchObject([
      { role: "user", content: "Keep this final transcript" },
    ]);
    expect(parseSse(res.writes).map((record) => record.event)).toContain("error");
    memoryVault.close();
  });

  // Issue #502 — the streaming send path threads a selected discussion mode onto the latest user turn,
  // exactly like the non-streaming path. Asserting the turn STARTS WITH the rendered block (not merely
  // contains it) catches template rewording, truncation, or block misplacement.
  it("prepends the discussion directive block onto the streamed prompt's latest user turn", async () => {
    const chatId = seedChat();
    const { model, recorded } = streamingModel("answer");
    const res = captureRes();
    await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Should we ship this?",
          discussionMode: "challenge",
        }),
        res.res,
      ),
      deps(model),
    );

    expect(lastRecordedRole(recorded)).toBe("user");
    const content = lastRecordedContent(recorded);
    expect(content.startsWith(composeDiscussionDirectiveBlock("challenge"))).toBe(true);
    // The user draft still follows the additive block.
    expect(content).toContain("Should we ship this?");
  });

  it("leaves the streamed prompt unchanged when no discussion mode is selected (backward-compatible)", async () => {
    const chatId = seedChat();
    const { model, recorded } = streamingModel("answer");
    const res = captureRes();
    await handleSendDesktopChatStream(
      routeContext(
        makeReq({
          chatId,
          projectPath: projectDir,
          modelId: CHAT_MODEL,
          content: "Should we ship this?",
        }),
        res.res,
      ),
      deps(model),
    );

    const content = lastRecordedContent(recorded);
    expect(content).not.toContain("Discussion mode directives:");
    // With no mode, docs, or memory the latest turn is the bare draft.
    expect(content).toBe("Should we ship this?");
  });
});

// Issue #3400 (epic #3384, contract correction 4) — the SSE streaming send is the transport the
// desktop client actually uses (packages/keiko-ui/src/lib/api.ts posts to
// /api/desktop/chat/stream, not the buffered /api/desktop/chat), so the git-change
// description-authority gate proven against the buffered path in chat-handlers.test.ts must ALSO
// gate this path. Before admitGitChangeScopedTurn was wired into prepareDesktopChatStream /
// runAdmittedDesktopChatStream, a git-change-connected chat sent over the stream endpoint reached
// the Model Gateway (callStream invoked) with no re-derivation of the description authority at all.
describe("git-change description-authority admission on the streaming send path (#3400)", () => {
  function attachGitChangeScope(chatId: string): void {
    store.updateChat(chatId, {
      gitChangeScopes: [
        {
          kind: "git-change",
          relationshipId: "rel-stream-1",
          remoteDigest: "d".repeat(64),
          comparisonLabel: "main...feature/stream",
          baseRef: "main",
          headRef: "feature/stream",
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          mergeBaseSha: "c".repeat(40),
          snapshotDigest: "e".repeat(64),
          fileCount: 1,
          totalFiles: 1,
          omittedFiles: 0,
          truncatedFiles: 0,
          descriptionStatus: "current",
          connectedAtMs: 10,
        },
      ],
    });
  }

  it("denies the streamed turn before any callStream when no description authority port is wired", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    attachGitChangeScope(chatId);
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("must not run")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        streamCalls += 1;
        await Promise.resolve();
        yield { type: "done", response: normalizedResponse("must not run") };
      },
    };
    const captured = captureRes();

    const result = await handleSendDesktopChatStream(
      {
        ...routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "refine the description",
          }),
          captured.res,
        ),
        correlationId: "corr-stream-git-change-1",
      },
      deps(model),
    );

    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "GIT_CHANGE_DESCRIPTION_AUTHORITY_DENIED" } },
    });
    expect(captured.status).toBeUndefined();
    expect(captured.writes).toEqual([]);
    expect(streamCalls).toBe(0);
    expect(sink.events).toContainEqual(
      expect.objectContaining({
        category: "security",
        op: "pr-description.chat.turn.denied",
        correlationId: "corr-stream-git-change-1",
        errorKind: "authority-denied",
        extra: {
          relationshipId: "rel-stream-1",
          reason: "model-egress-denied",
          completeness: "complete",
          loss: "none",
        },
      }),
    );
  });

  it(
    "refuses a stale source identity before starting a Git description stream",
    async () => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const chatId = seedChat();
      const original = store.findChatById(chatId);
      if (original === undefined) throw new TypeError("Missing fixture chat");
      const expectedGroundingScopeIdentity = canonicalChatTurnGroundingScopeIdentity(original);
      const description = await initializeGitChangeDescriptionFixture(projectDir);
      store.updateChat(chatId, { gitChangeScopes: [description.scope] });
      const { model, calls } = streamingModel("must not run");
      const captured = captureRes();
      const mintDescriptionAuthority =
        vi.fn<NonNullable<UiHandlerDeps["mintDescriptionAuthority"]>>();
      const result = await handleSendDesktopChatStream(
        {
          ...routeContext(
            makeReq({
              chatId,
              projectPath: projectDir,
              modelId: CHAT_MODEL,
              content: "refine description",
              expectedGroundingScopeIdentity,
              memory: { enabled: false, budgetTokens: 0, mode: "supervised-coding", context: {} },
            }),
            captured.res,
          ),
          correlationId: "stale-stream-git-description",
        },
        {
          ...deps(model),
          ...description.deps,
          codingRuntimeDeploymentCeiling: "autonomous-delivery",
          mintDescriptionAuthority,
          gitChangeDescriptionAuthorityPort: {
            current: (scope) => ({
              scope,
              effectiveMode: "supervised-coding",
              expiresAt: "9999-12-31T23:59:59.999Z",
            }),
          },
        },
      );
      expect(result).toMatchObject({
        status: 409,
        body: { error: { code: "GROUNDING_SCOPE_CHANGED" } },
      });
      expect(captured.status).toBeUndefined();
      expect(captured.writes).toEqual([]);
      expect(calls.count).toBe(0);
      expect(mintDescriptionAuthority).not.toHaveBeenCalled();
      expect(store.listMessages(chatId)).toEqual([]);
      const rejection = sink.events.find((event) => event.op === "chat.send.rejected");
      expect(rejection?.correlationId).toBe("stale-stream-git-description");
      expect(rejection?.extra?.reason).toBe("grounding-scope");
    },
    GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  );

  it(
    "admits the streamed turn once a live description authority record exists for the exact scope",
    async () => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      const chatId = seedChat();
      const description = await initializeGitChangeDescriptionFixture(projectDir);
      store.updateChat(chatId, { gitChangeScopes: [description.scope] });
      let streamCalls = 0;
      const model: ModelPort = {
        call: () => Promise.resolve(normalizedResponse("unused")),
        async *callStream(): AsyncGenerator<GatewayStreamChunk> {
          streamCalls += 1;
          await Promise.resolve();
          yield { type: "done", response: normalizedResponse("streamed description turn") };
        },
      };
      const mintDescriptionAuthority =
        vi.fn<NonNullable<UiHandlerDeps["mintDescriptionAuthority"]>>();
      const admittingDeps = {
        ...deps(model),
        ...description.deps,
        codingRuntimeDeploymentCeiling: "autonomous-delivery",
        mintDescriptionAuthority,
        gitChangeDescriptionAuthorityPort: {
          current: (): { readonly effectiveMode: string } => ({ effectiveMode: "governed-assist" }),
        },
      } as unknown as UiHandlerDeps;
      const captured = captureRes();

      const result = await handleSendDesktopChatStream(
        {
          ...routeContext(
            makeReq({
              chatId,
              projectPath: projectDir,
              modelId: CHAT_MODEL,
              content: "refine the description",
              memory: {
                enabled: false,
                budgetTokens: 0,
                mode: "supervised-coding",
                context: {},
              },
            }),
            captured.res,
          ),
          correlationId: "corr-stream-git-change-2",
        },
        admittingDeps,
      );

      expect(result).toBe(STREAMING);
      expect(streamCalls).toBe(0);
      expect(captured.writes.join("\n")).toContain("Update the exported value.");
      const mintRequest = mintDescriptionAuthority.mock.calls.at(-1)?.[0];
      expect(mintRequest).toMatchObject({
        scope: { snapshotDigest: description.scope.snapshotDigest },
        requestedMode: "supervised-coding",
        correlationId: "corr-stream-git-change-2",
      });
      expect(Date.parse(mintRequest?.nowIso ?? "")).not.toBeNaN();
      expect(sink.events).toContainEqual(
        expect.objectContaining({
          category: "security",
          op: "pr-description.chat.turn.admitted",
          correlationId: "corr-stream-git-change-2",
          extra: {
            relationshipId: "rel-description",
            completeness: "complete",
            loss: "none",
          },
        }),
      );
    },
    GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  );

  // Review 4903487412: a Git-connected turn waits through a slow gateway like every Chat turn.
  it(
    "opens a Git-connected turn's stream with the wait notice while the gateway retries",
    async () => {
      const chatId = seedChat();
      const description = await initializeGitChangeDescriptionFixture(projectDir);
      store.updateChat(chatId, { gitChangeScopes: [description.scope] });
      const generation = description.deps.prDescriptionGeneration;
      if (generation === undefined) throw new Error("expected a description generation fixture");
      const requests: GatewayCallRequest[] = [];
      const held = deferred<undefined>();
      const dispatched = deferred<undefined>();
      const heldGeneration = {
        ...generation,
        gateway: {
          chat: async (request: GatewayCallRequest): Promise<NormalizedResponse> => {
            requests.push(request);
            request.retryObserver?.({
              kind: "scheduled",
              attempt: 1,
              retryPolicy: "outage-window",
            });
            dispatched.resolve(undefined);
            await held.promise;
            request.retryObserver?.({ kind: "settled", outcome: "answered" });
            return generation.gateway.chat(request);
          },
        },
      };
      const captured = captureResWithEvents();
      Object.defineProperty(captured.res, "headersSent", {
        get: (): boolean => captured.status !== undefined,
      });
      const result = handleSendDesktopChatStream(
        {
          ...routeContext(
            makeReq({
              chatId,
              projectPath: projectDir,
              modelId: CHAT_MODEL,
              content: "refine the description",
              memory: { enabled: false, budgetTokens: 0, mode: "supervised-coding", context: {} },
            }),
            captured.res,
          ),
          correlationId: "corr-stream-git-change-slow",
        },
        {
          ...deps(streamingModel("must not run").model),
          ...description.deps,
          prDescriptionGeneration: heldGeneration,
          codingRuntimeDeploymentCeiling: "autonomous-delivery",
          mintDescriptionAuthority: vi.fn<NonNullable<UiHandlerDeps["mintDescriptionAuthority"]>>(),
          gitChangeDescriptionAuthorityPort: {
            current: (): { readonly effectiveMode: string } => ({
              effectiveMode: "governed-assist",
            }),
          },
        } as unknown as UiHandlerDeps,
      );
      await dispatched.promise;
      // The stream is open and names the wait before the provider answers.
      expect(captured.status).toBe(200);
      expect(captured.ended).toBe(false);
      expect(captured.writes.join("")).toContain('event: model-status\ndata: {"state":"retrying"}');
      expect(requests[0]?.outagePolicy).toBe("outage-window");
      held.resolve(undefined);
      await expect(result).resolves.toBe(STREAMING);
      const body = captured.writes.join("");
      expect(body).toContain('data: {"state":"recovered"}');
      expect(body).toContain("Update the exported value.");
      expect(eventFrames(parseSse(captured.writes)).at(-1)).toMatchObject({ event: "done" });
      expect(captured.ended).toBe(true);
    },
    GIT_DESCRIPTION_FIXTURE_TIMEOUT_MS,
  );

  it("never gates a streamed turn on a chat with no connected git-change scope", async () => {
    const chatId = seedChat();
    let streamCalls = 0;
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        streamCalls += 1;
        await Promise.resolve();
        yield { type: "done", response: normalizedResponse("ordinary streamed turn") };
      },
    };
    const result = await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        captureRes().res,
      ),
      deps(model),
    );

    expect(result).toBe(STREAMING);
    expect(streamCalls).toBe(1);
  });
});

// GEN-PERF-CHATSTREAM-001 — the chat SSE route was the only stream type without a
// concurrency bulkhead (agent runs cap at 16, QI at 2, voice at 64). Above the cap the
// route must reject with a JSON 429 BEFORE any SSE header (so the client degrades to the
// buffered path) and must free the slot when a stream settles.
describe("concurrent chat stream bulkhead", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    _resetActiveChatStreamsForTests();
  });

  it("defaults the stream cap to the parallel-session limit and keeps the explicit override", () => {
    expect(maxActiveChatStreams({})).toBe(DEFAULT_PARALLEL_SESSION_LIMIT);
    expect(maxActiveChatStreams({ [PARALLEL_SESSION_LIMIT_ENV]: "3" })).toBe(3);
    expect(maxActiveChatStreams({ [PARALLEL_SESSION_LIMIT_ENV]: "not-a-number" })).toBe(
      DEFAULT_PARALLEL_SESSION_LIMIT,
    );
    expect(
      maxActiveChatStreams({
        [PARALLEL_SESSION_LIMIT_ENV]: "3",
        [MAX_ACTIVE_CHAT_STREAMS_ENV]: "9",
      }),
    ).toBe(9);
    expect(
      maxActiveChatStreams({
        [PARALLEL_SESSION_LIMIT_ENV]: "3",
        [MAX_ACTIVE_CHAT_STREAMS_ENV]: "0",
      }),
    ).toBe(3);
  });

  it("releases its active slot when a partial request body disconnects", async () => {
    vi.stubEnv(MAX_ACTIVE_CHAT_STREAMS_ENV, "1");
    const chatId = seedChat();
    const { model, calls } = streamingModel("accepted after disconnect");
    const sharedDeps = deps(model);
    const partialReq = new PassThrough() as unknown as IncomingMessage;
    const disconnected = captureResWithEvents();
    const first = handleSendDesktopChatStream(
      routeContext(partialReq, disconnected.res),
      sharedDeps,
    );
    (partialReq as unknown as PassThrough).write(Buffer.from(`{"chatId":"${chatId}",`));

    disconnected.emitClose();

    await expect(first).resolves.toMatchObject({ status: 499 });
    expect(disconnected.status).toBeUndefined();
    const accepted = captureRes();
    await expect(
      handleSendDesktopChatStream(
        routeContext(
          makeReq({
            chatId,
            projectPath: projectDir,
            modelId: CHAT_MODEL,
            content: "slot must be reusable",
          }),
          accepted.res,
        ),
        sharedDeps,
      ),
    ).resolves.toBe(STREAMING);
    expect(calls.count).toBe(1);
    expect(parseSse(accepted.writes).some((record) => record.event === "done")).toBe(true);
    (partialReq as unknown as PassThrough).destroy();
  });

  it("rejects streams above the cap with 429 and frees the slot after settle", async () => {
    vi.stubEnv(MAX_ACTIVE_CHAT_STREAMS_ENV, "1");
    const chatId = seedChat();
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const model: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("buffered")),
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        yield { type: "delta", token: "Ready.\n" };
        await gate;
        yield { type: "done", response: normalizedResponse("Ready.\n") };
      },
    };
    const d = deps(model);
    const first = captureRes();
    const firstOutcome = handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "one" }),
        first.res,
      ),
      d,
    );
    // Wait until the first stream actually holds the slot (its first token frame is out).
    await vi.waitFor(() => {
      expect(first.writes.join("")).toContain("event: token");
    });
    const second = captureRes();
    const rejected = await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "two" }),
        second.res,
      ),
      d,
    );
    expect(rejected).toMatchObject({
      status: 429,
      body: { error: { code: "TOO_MANY_STREAMS" } },
    });
    // The rejection happened before any SSE header/frame reached the second response.
    expect(second.status).toBeUndefined();
    expect(second.writes).toHaveLength(0);
    releaseFirst();
    await expect(firstOutcome).resolves.toBe(STREAMING);
    const third = captureRes();
    const accepted = await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "three" }),
        third.res,
      ),
      d,
    );
    expect(accepted).toBe(STREAMING);
    expect(parseSse(third.writes).some((record) => record.event === "done")).toBe(true);
  });

  it("keeps the slot accounting correct when the stream handler throws", async () => {
    vi.stubEnv(MAX_ACTIVE_CHAT_STREAMS_ENV, "1");
    const chatId = seedChat();
    const failing: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      // The stream failing before its first chunk IS the scenario under test.
      // eslint-disable-next-line require-yield -- fails before any chunk by design
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        throw new Error("upstream exploded");
      },
    };
    const first = captureRes();
    const outcome = await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "boom" }),
        first.res,
      ),
      deps(failing),
    );
    expect(outcome).toBe(STREAMING);
    // The slot must be released by the finally even though the stream errored.
    const { model } = streamingModel("recovered");
    const second = captureRes();
    const accepted = await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "again" }),
        second.res,
      ),
      deps(model),
    );
    expect(accepted).toBe(STREAMING);
    expect(parseSse(second.writes).some((record) => record.event === "done")).toBe(true);
  });
});

// Finding 0 (#2902 audit): the request-scoped correlationId never reached the terminal
// `sse.stream.closed` line on the desktop chat stream. The heartbeat's own write is deferred to
// its interval timer, so in practice the first model token — written via streamConversation's
// writeSseFrame call — is the write that actually attaches it first.
describe("desktop chat SSE stream correlationId threading (#2902 audit finding 0)", () => {
  afterEach(() => {
    resetServerLogger();
  });

  it("attaches the supplied correlationId to the sse.stream.closed terminal line", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const captured = captureResWithEvents();
    const { model } = streamingModel("answer");
    const ctx: RouteContext = {
      ...routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        captured.res,
      ),
      correlationId: "corr-chat-stream-1",
    };

    await handleSendDesktopChatStream(ctx, deps(model));
    captured.emitClose();

    const closed = sink.events.filter((event) => event.op === "sse.stream.closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]?.correlationId).toBe("corr-chat-stream-1");
  });

  it("omits correlationId from the terminal line when none is supplied (unchanged behavior)", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const captured = captureResWithEvents();
    const { model } = streamingModel("answer");

    await handleSendDesktopChatStream(
      routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        captured.res,
      ),
      deps(model),
    );
    captured.emitClose();

    const closed = sink.events.filter((event) => event.op === "sse.stream.closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]?.correlationId).toBeUndefined();
  });

  it("attaches the correlationId to sse.stream.closed even when the model throws before the first chunk", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const chatId = seedChat();
    const captured = captureResWithEvents();
    const failing: ModelPort = {
      call: () => Promise.resolve(normalizedResponse("unused")),
      // eslint-disable-next-line require-yield -- fails before any chunk by design
      async *callStream(): AsyncGenerator<GatewayStreamChunk> {
        await Promise.resolve();
        throw new Error("upstream exploded before first token");
      },
    };
    const ctx: RouteContext = {
      ...routeContext(
        makeReq({ chatId, projectPath: projectDir, modelId: CHAT_MODEL, content: "hello" }),
        captured.res,
      ),
      correlationId: "corr-chat-stream-early-failure",
    };

    await handleSendDesktopChatStream(ctx, deps(failing));
    captured.emitClose();

    const closed = sink.events.filter((event) => event.op === "sse.stream.closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]?.correlationId).toBe("corr-chat-stream-early-failure");
  });
});

async function nativeStreamResponse(
  d: UiHandlerDeps,
  body: Record<string, unknown>,
): Promise<string> {
  const server = createServer({ highWaterMark: 1024 }, (req, res) => {
    void handleSendDesktopChatStream(routeContext(req, res), d).then(
      (outcome) => {
        if (outcome === STREAMING) return;
        res.writeHead(outcome.status);
        res.end(JSON.stringify(outcome.body));
      },
      (error: unknown) => res.destroy(error instanceof Error ? error : new Error("handler failed")),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing native listener");
    const response = await fetch(
      `http://127.0.0.1:${address.port.toString()}/api/desktop/chat/stream`,
      {
        method: "POST",
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(3000),
        headers: { "content-type": "application/json" },
      },
    );
    expect(response.status).toBe(200);
    return await response.text();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error === undefined) resolve();
        else reject(error);
      });
    });
  }
}

it("publishes a complete code block larger than the real HTTP high-water mark to a fast client", async () => {
  const chatId = seedChat();
  const source =
    "```typescript\n" +
    Array.from(
      { length: 64 },
      (_, index) => `const marker${index.toString()} = "public-value";`,
    ).join("\n") +
    "\n```\n";
  expect(Buffer.byteLength(source)).toBeGreaterThan(1024);
  const model: ModelPort = {
    call: () => Promise.resolve(normalizedResponse(source)),
    async *callStream(): AsyncGenerator<GatewayStreamChunk> {
      yield { type: "delta", token: source };
      await Promise.resolve();
      yield { type: "done", response: normalizedResponse(source) };
    },
  };
  const body = await nativeStreamResponse(deps(model), {
    chatId,
    projectPath: projectDir,
    modelId: CHAT_MODEL,
    content: "Generate complete tests",
  });
  const records = parseSse([body]);
  const tokens = records.filter((record) => record.event === "token");
  expect(tokens.length).toBeGreaterThan(1);
  expect(tokens.map((record) => (record.data as { text: string }).text).join("")).toBe(source);
  expect(records.filter((record) => record.event === "done")).toHaveLength(1);
  expect(store.listMessages(chatId).find((message) => message.role === "assistant")?.content).toBe(
    source,
  );
});

it("keeps only the fragment published before a disconnect between HTTP writes", async () => {
  const chatId = seedChat();
  const source = "```text\n" + "synthetic content\n".repeat(96) + "```\n";
  const captured = captureResWithEvents();
  Object.defineProperty(captured.res, "writableHighWaterMark", { value: 256 });
  const write = captured.res.write.bind(captured.res);
  let disconnectScheduled = false;
  vi.spyOn(captured.res, "write").mockImplementation((chunk: string | Uint8Array) => {
    const accepted = write(chunk);
    if (typeof chunk === "string" && chunk.startsWith("event: token\n") && !disconnectScheduled) {
      disconnectScheduled = true;
      setImmediate(captured.emitClose);
    }
    return accepted;
  });
  const model: ModelPort = {
    call: () => Promise.resolve(normalizedResponse(source)),
    async *callStream(): AsyncGenerator<GatewayStreamChunk> {
      yield { type: "delta", token: source };
      await Promise.resolve();
      yield { type: "done", response: normalizedResponse(source) };
    },
  };
  const outcome = await handleSendDesktopChatStream(
    routeContext(
      makeReq({ chatId, projectPath: projectDir, content: "Show the example" }),
      captured.res,
    ),
    deps(model),
  );
  expect(outcome).toBe(STREAMING);
  await vi.waitFor(() => {
    expect(captured.ended).toBe(true);
  });
  const events = parseSse(captured.writes);
  const published = events.filter((entry) => entry.event === "token");
  expect(published).toHaveLength(1);
  expect(events.some((entry) => entry.event === "done")).toBe(false);
  expect(store.listMessages(chatId)).toMatchObject([
    { role: "user" },
    {
      role: "assistant",
      turnState: "cancelled",
      content: (published[0]?.data as { text: string }).text,
    },
  ]);
});
