import { withGitHubPodNotice } from "./github/chatSourceNotice.js";
import { chatToolExchangeIdentity } from "@oscharko-dev/keiko-contracts/runtime/chat-tool-server-question";
import { chatAuthenticationInterruption } from "./chat-authentication-interruption.js";
import {
  PARALLEL_SESSION_LIMIT_ENV,
  parseParallelSessionLimit,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { browserChatMessages } from "./chat-message-projection.js";
import { newCorrelationId, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { hasMixedToolGroundingScope } from "./chat-grounding.js";
import { prepareScopedChatToolTurn, type ChatToolTurnPort } from "./chat-tool-runtime.js";
import {
  currentContentRedactor,
  deploymentContentPolicy,
  withChatContentPolicy,
} from "./content-redactor.js";
import { setImmediate as yieldHttpWrites } from "node:timers/promises";
import { createStreamingRedactor } from "@oscharko-dev/keiko-security/redaction";
import { currentRedactionSecrets } from "./deps.js";
import { TransportError } from "@oscharko-dev/keiko-security/errors/gateway";
import { recordInterruptedChatAnswer } from "./chat-tool-turn-ending.js";
import { processServerLogSink } from "./process-log-sink.js";
import { raceAbort } from "./abort-race.js";
import { iterateSequentialResults } from "./bounded-concurrency.js";
import { withAttemptCheck } from "./gateway-attempt-check.js";
import { withMarkdownSkillRequestAuthority } from "./markdown-skill-authority.js";
import { protectMarkdownSkillRequest } from "./markdown-skill-admission.js";
import { gatewayAssemblyOutputAllocation } from "./chat-prompt-budget.js";
import { beginAppSessionOperation } from "./coding-app-session/appSessionReadAuthority.js";
import {
  admitChatTurnAttempt,
  chatTurnBrowserSessionEnded,
  chatTurnBrowserSessionRefusal,
  withChatTurnBrowserSession,
} from "./chat-browser-session-authority.js";
import {
  withAdoptedContextWindowRetry,
  type ContextWindowAttempt,
} from "./gateway-context-window.js";
import { logChatResponseMessages } from "./chat-activity.js";
// Desktop chat SSE streaming BFF route (#152). ADDITIVE to the buffered /api/desktop/chat path,
// which stays byte-identical as the client's fallback. This handler reuses the buffered path's
// front-matter (parseDesktopChatSend → validate, #149 guardrail, memory) and its
// message assembly so the streamed prompt is identical, then streams content
// deltas as SSE `token` events and persists the turn EXACTLY like persistModelChatTurn on `done`.
//
// Redaction is applied per token AND on the final content (#154): a model echoing a context secret
// is scrubbed before it ever reaches the wire. Guardrail/validation/model errors are returned as a
// JSON RouteResult BEFORE any SSE header so the client can fall back to the buffered route.

import { startSseHeartbeat, openSseResponse } from "./sse.js";
import { chatModelWaitTrace } from "./chat-model-wait.js";
import {
  withChatModelProgress,
  type ChatModelProgress,
  type ChatModelSteps,
} from "./chat-model-progress.js";
import { retainDeliveredTurnImages } from "./chat-turn-images.js";
import {
  endSseStreamIfAuthorityEnded,
  requestAuthorityRanOut,
  recordSseStreamFrame,
  whenSseWritable,
  writeSseFrame,
} from "./sse-write.js";
import {
  STREAMING,
  errorBody,
  type HandlerOutcome,
  type RouteContext,
  type RouteResult,
} from "./routes.js";
import { emitGatewayErrorDiagnostic } from "./gateway-error-diagnostic.js";
import type { ConversationCompactionOutcome } from "./conversation-compaction.js";
import type { UiHandlerDeps } from "./deps.js";
import type { ChatMessage } from "./store/index.js";
import { awaitInitializedConversationReadiness } from "./gateway-readiness.js";
import type { ConversationMemoryRuntimeContext } from "./memory-conversation-context.js";
import { memoryAsDelivered, protectMemoryPromptRequest } from "./memory-turn-enablement.js";
import type {
  ConversationMemoryResultWire,
  DesktopChatSendResponse,
  DesktopChatModelStatusState,
  DesktopChatStreamEvent,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  commitChatAfterTurn,
  keptChatAnswer,
  createKeptAssistantMessage,
  buildGatewayAssembly,
  prepareDesktopChatPrompt,
  assemblyWithConversationImages,
  turnDeliveryReceipts,
  buildMemoryResult,
  captureDesktopChatExecutionAdmission,
  desktopChatProviderBoundaryRejectionReason,
  captureAdmittedSnapshot,
  collectMemoryActions,
  completeDesktopChatTurn,
  desktopChatErrorResult,
  emptyMemoryResult,
  failDesktopChatTurn,
  settleRejectedDesktopChatTurn,
  settleBrowserSessionEndedTurn,
  settlePromptPreparationRejection,
  settleFailedChatPromptPreparation,
  type AdmittedTurnHandle,
  gatewayHistoryPrefix,
  admitDesktopChatTurn,
  admitPreparedGitChangeTurn,
  inspectDesktopChatTurn,
  parseDesktopChatSend,
  persistGitChangeDescriptionTurn,
  recordChatCompaction,
  validateDesktopChatSend,
  validateDesktopChatProviderBoundary,
  logChatRejection,
  validateCurrentDesktopChatSend,
  runPostCommitConversationMemorySideEffects,
  type ParsedDesktopChatSend,
  type PreparedDesktopChatSend,
  type SendDesktopChatRequest,
  type GatewayTurnSnapshot,
  type DesktopChatExecutionAdmission,
  activeGitChangeScope,
} from "./chat-handlers.js";
import { unhandledFailure } from "./route-error.js";
import { CHAT_TURN_WAIT_CANCELLED, runSerializedChatTurn } from "./chat-turn-serializer.js";
import { holdQueuedChatStream, type QueuedStreamHold } from "./chat-stream-queue.js";
import { createRequestCancellation, isDetachedRequestResponse } from "./request-cancellation.js";
import { createChatApprovalContinuation } from "./chat-approval-continuation.js";

// One SSE message. JSON.stringify never emits a raw newline inside a string (newlines escape to
// `\n`), so a single `data:` line is always valid framing — no manual escaping, mirroring sse.ts.
function sseMessage(message: DesktopChatStreamEvent): string {
  return `event: ${message.event}\ndata: ${JSON.stringify(message.data)}\n\n`;
}

// GEN-PERF-CHATSTREAM-001 — bulkhead for concurrent chat SSE streams, mirroring the caps every
// sibling stream type already has (agent runs 16, QI runs 2, voice sessions 64). Without it, N
// open windows could fan out N unbounded upstream gateway streams. The rejection is a JSON 429
// BEFORE any SSE header, which the client maps to StreamingUnavailableError and transparently
// degrades to the buffered /api/desktop/chat path — no user-facing failure, no held SSE socket.
// The default is the product's parallel-session limit (owner decision 2026-12-12): at most that many
// Chats are open at once, so as many streams run at once. The explicit stream variable still wins.
export const MAX_ACTIVE_CHAT_STREAMS_ENV = "KEIKO_CHAT_MAX_ACTIVE_STREAMS";
const HARD_MAX_ACTIVE_CHAT_STREAMS = 64;
let activeChatStreams = 0;

export function maxActiveChatStreams(env: NodeJS.ProcessEnv = process.env): number {
  const fallback = parseParallelSessionLimit(env[PARALLEL_SESSION_LIMIT_ENV]);
  const raw = env[MAX_ACTIVE_CHAT_STREAMS_ENV];
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(parsed, HARD_MAX_ACTIVE_CHAT_STREAMS);
}

// Test seam: not exported via index.ts. The counter is module state; parallel test files
// each get their own module instance, so a reset keeps cases order-independent.
export function _resetActiveChatStreamsForTests(): void {
  activeChatStreams = 0;
}

interface StreamedTurn {
  readonly response: import("@oscharko-dev/keiko-model-gateway").NormalizedResponse;
  readonly publishTail: () => Promise<void>;
}

// Iterates the gateway stream: writes one redacted `token` event per delta, returns the terminal
// response from the `done` chunk. Returns undefined if the signal aborted (no `done` arrived).
// writeSseFrame queues a frame above Node's high-water mark and waits for drain. Only a reader
// that makes no progress within the shared stalled-reader bound aborts the controller and socket.
// Terminal reason for a stream that did not reach `done`: an intentional user cancel vs a backpressure
// kill (slow client). Threaded out so the caller can emit a DISTINCT terminal signal and avoid
// relabeling a backpressure termination as a user cancel (GEN-PERF-CHAT-006).
interface StreamTermination {
  backpressure: boolean;
  // Only redacted token frames that the response accepted. They also forbid a retry.
  readonly published: string[];
  readonly checkpoint: (offset: number, token: string) => void;
}

function requestIsAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function reportStreamIteratorCleanupFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: unknown,
): void {
  emitGatewayErrorDiagnostic(
    deps,
    error,
    ctx.correlationId,
    "POST /api/desktop/chat/stream",
    "chat.stream.iterator-cleanup",
  );
}

function releaseStreamIterator(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  iterator: AsyncIterator<import("@oscharko-dev/keiko-model-gateway").GatewayStreamChunk>,
): void {
  try {
    const cleanup = iterator.return?.();
    if (cleanup !== undefined) {
      void cleanup.catch((error: unknown) => {
        reportStreamIteratorCleanupFailure(ctx, deps, error);
      });
    }
  } catch (error) {
    reportStreamIteratorCleanupFailure(ctx, deps, error);
  }
}

function tokenChunkCapacity(res: RouteContext["res"], remaining: number): number {
  const ceiling = res.writableHighWaterMark;
  if (!Number.isFinite(ceiling) || ceiling <= 0) return remaining;
  const queued = Number.isFinite(res.writableLength) ? res.writableLength : 0;
  const framing = Buffer.byteLength(sseMessage({ event: "token", data: { text: "" } }));
  // JSON can expand one UTF-16 unit to six bytes. Half the available body capacity leaves
  // room for HTTP framing and the existing buffered headers without raising any queue bound.
  return Math.max(1, Math.floor((ceiling - queued - framing) / 12));
}

function tokenChunkEnd(text: string, from: number, capacity: number): number {
  let end = Math.min(text.length, from + capacity);
  if ((text.codePointAt(end - 1) ?? 0) > 0xffff) end += end - from === 1 ? 1 : -1;
  return end;
}

// Only an answer already in flight can finish into private history after a clock
// expiry. The SSE socket still closes, and every new physical attempt revalidates.
const answering = new WeakSet<RouteContext["res"]>();

// The checkpoint only serves recovery after a crash. A refused write (full disk, busy store) must
// not fail an answer that is streaming fine, so the turn reports it once and stops checkpointing:
// a later chunk would leave a hole in the recovered text.
function answerCheckpoint(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  userMessageId: string,
): StreamTermination["checkpoint"] {
  let stopped = false;
  return (offset, token): void => {
    if (stopped) return;
    try {
      deps.store.checkpointChatAnswer(userMessageId, offset, token);
    } catch (error) {
      stopped = true;
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId: ctx.correlationId ?? newCorrelationId(),
          operation: "chat.answer.checkpoint",
          source: "chat-stream",
          error,
          redact: (): string => "chat-answer-checkpoint-failed",
        }),
      );
    }
  };
}

function tokenPublisher(
  ctx: RouteContext,
  controller: AbortController,
  termination: StreamTermination,
): (text: string) => Promise<void> {
  let sequence = 0;
  const writeChunk = (text: string, from: number): number => {
    const end = tokenChunkEnd(text, from, tokenChunkCapacity(ctx.res, text.length - from));
    const token = text.slice(from, end);
    // Commit the redacted chunk before the socket can expose it. The live write
    // still checks authority and only accepted frames enter ordinary settlement.
    if (ctx.res.destroyed || ctx.res.writableEnded || endSseStreamIfAuthorityEnded(ctx.res))
      return text.length;
    termination.checkpoint(sequence, token);
    sequence += 1;
    const queued = writeSseFrame(
      ctx.res,
      sseMessage({ event: "token", data: { text: token } }),
      controller,
      () => {
        termination.backpressure = true;
      },
      ctx.correlationId,
    );
    if (queued) termination.published.push(token);
    return queued ? end : text.length;
  };
  return async (text): Promise<void> => {
    if (isDetachedRequestResponse(ctx.res) || text.length === 0 || controller.signal.aborted)
      return;
    let from = writeChunk(text, 0);
    if (from >= text.length || requestIsAborted(controller.signal)) return;
    // Each turn waits for the HTTP queue to move before measuring the next chunk's capacity.
    function* remainingOffsets(): Generator<number> {
      while (from < text.length && !controller.signal.aborted) yield from;
    }
    for await (const offset of iterateSequentialResults(remainingOffsets(), (offset) =>
      yieldHttpWrites(offset),
    )) {
      if (requestIsAborted(controller.signal)) return;
      from = writeChunk(text, offset);
    }
  };
}

async function streamConversation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  stream: AsyncIterable<import("@oscharko-dev/keiko-model-gateway").GatewayStreamChunk>,
  controller: AbortController,
  termination: StreamTermination,
): Promise<StreamedTurn | undefined> {
  const iterator = stream[Symbol.asyncIterator]();
  const publication = createStreamingRedactor(
    (text): string => currentContentRedactor(deps)(text) as string,
    currentRedactionSecrets(deps),
    { releaseProse: deploymentContentPolicy(deps) === "preserve" },
  );
  const publishTokens = tokenPublisher(ctx, controller, termination);
  const publish = (text: string): Promise<void> =>
    publishTokens(
      text.length > 0 && termination.published.length === 0
        ? withGitHubPodNotice(deps.chatGitHubUnavailableNotice, text)
        : text,
    );
  try {
    for (;;) {
      await waitForStreamDelivery(ctx.res);
      if (requestIsAborted(controller.signal)) return undefined;
      const next = await iterator.next();
      if (next.done === true || controller.signal.aborted) return undefined;
      const chunk = next.value;
      // #3878: the gateway hands reasoning only to the Coding Workbench; a conversation answer
      // never shows it, so a reasoning chunk (none reaches this surface today) is passed over.
      if (chunk.type === "reasoning") continue;
      if (chunk.type === "delta") {
        await publish(publication.push(chunk.token));
        if (requestIsAborted(controller.signal)) return undefined;
        continue;
      }
      return { response: chunk.response, publishTail: () => publish(publication.finish()) };
    }
  } finally {
    releaseStreamIterator(ctx, deps, iterator);
  }
}

async function waitForStreamDelivery(res: RouteContext["res"]): Promise<void> {
  if (!isDetachedRequestResponse(res)) await whenSseWritable(res);
}

// A backpressure kill destroys the socket; writing another SSE frame to it is a no-op at best and can
// throw on some transports. Guard terminal writes so we never write-after-destroy nor relabel a
// backpressure termination as a user cancel.
//
// Every terminal frame is recorded via `recordSseStreamFrame` BEFORE the write (#2902 audit finding
// 0 follow-up), not only the per-token `writeSseFrame` calls inside `streamConversation`. Without
// this, a stream that errors or is cancelled before its first token (e.g. the model throws on the
// very first `callStream` iteration) never calls `recordSseStreamFrame` at all: the per-stream state
// — and the `res.on("close", …)` listener that emits the terminal `sse.stream.closed` line — is only
// created lazily on the first recorded frame, so such a stream produced no closed line and no
// correlationId, silently disappearing from the operator trail.
// Like every other frame, a terminal frame reaches only a stream whose browser session is still live
// (ADR-0141, #4673).
function writeTerminalFrame(ctx: RouteContext, frame: string): void {
  if (ctx.res.writableEnded || ctx.res.destroyed) return;
  if (endSseStreamIfAuthorityEnded(ctx.res)) return;
  recordSseStreamFrame(ctx.res, frame, ctx.correlationId);
  ctx.res.write(frame);
}

function settlementAuthority(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal: AbortSignal,
): { expired: () => boolean; refused: () => boolean } {
  const expired = (): boolean => answering.has(ctx.res) && requestAuthorityRanOut(ctx.req);
  const refused = (): boolean => {
    // A cookie can be withdrawn during a memory read, before the next heartbeat.
    if (!isDetachedRequestResponse(ctx.res)) endSseStreamIfAuthorityEnded(ctx.res);
    return (
      requestIsAborted(signal) || (deps.chatTurnBrowserSessionEnded?.() === true && !expired())
    );
  };
  return { expired, refused };
}

// A live turn follows the buffered path. After expiry only the redacted answer
// already dispatched can settle, without fresh calls or memory side effects.
// The user message is created BEFORE the prompt is built (mirroring the buffered path), so it is
// threaded in here rather than created again — creating it twice would duplicate the turn.
async function persistStreamedTurn(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: AdmittedDesktopChatStream,
  assembly: ReturnType<typeof buildGatewayAssembly>,
  turn: StreamedTurn,
  signal: AbortSignal,
  correlationId: string,
): Promise<DesktopChatSendResponse | undefined> {
  const { prepared, userMessage } = admitted;
  const { request, chat, modelId, memoryContext: context } = prepared;
  const memory = memoryAsDelivered(deps, assembly.memory);
  const answer = keptChatAnswer(deps, turn.response, modelId);
  // A rejected terminal response cannot release text the browser has yet to see.
  await turn.publishTail();
  const { expired, refused } = settlementAuthority(ctx, deps, signal);
  if (refused()) return undefined;
  const actions = expired()
    ? []
    : await collectMemoryActions(deps, request, context, correlationId, userMessage.id);
  if (refused()) return undefined;
  const createdAssistant = createKeptAssistantMessage(
    deps,
    request,
    answer,
    modelId,
    userMessage,
    correlationId,
  );
  const updatedChat = commitChatAfterTurn(deps, chat, request, modelId, correlationId);
  const [user, saved] = completeDesktopChatTurn(deps, prepared, userMessage, createdAssistant);
  if (!expired()) {
    const source = { ...request, sourceMessageId: userMessage.id };
    retainDeliveredTurnImages(deps, request, correlationId);
    const text = answer.content;
    runPostCommitConversationMemorySideEffects(deps, source, context, memory, text, saved.id);
  }
  return {
    chat: updatedChat,
    messages: browserChatMessages([user, saved]),
    usage: turn.response.usage,
    memory: { ...memory, actions },
    ...turnDeliveryReceipts(request, assembly.documentDeliveries),
  };
}

function resolveMemory(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  memoryContext: ConversationMemoryRuntimeContext | undefined,
  signal: AbortSignal,
): Promise<ConversationMemoryResultWire> {
  return memoryContext === undefined
    ? Promise.resolve(emptyMemoryResult(false))
    : buildMemoryResult(request, deps, memoryContext, signal);
}

// Maps a thrown gateway error to a REDACTED { code, message, correlationId } SSE error payload,
// reusing the buffered path's desktopChatErrorResult so a raw provider message can never leak (#154).
//
// RB-6 (GEN-OBS-DIAGNOSTICS-602, STATUS-403): before returning ANY frame, the real cause is routed —
// redacted — to the operator diagnostic sink, keyed by the request correlation id, so a mid-stream
// failure is no longer an untraceable black box. desktopChatErrorResult rethrows for unexpected
// (non-Gateway, non-store) errors; once SSE headers are committed we can no longer return a JSON 500,
// so an unexpected error now surfaces as an honest `INTERNAL` code (NOT a misleading `GATEWAY_ERROR`,
// which falsely blamed the provider) carrying the correlation id.
function errorEvent(
  error: unknown,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): { code: string; message: string; correlationId?: string } {
  emitGatewayErrorDiagnostic(
    deps,
    error,
    correlationId,
    "POST /api/desktop/chat/stream",
    "chat.stream",
  );
  const withId = (payload: {
    code: string;
    message: string;
  }): {
    code: string;
    message: string;
    correlationId?: string;
  } => (correlationId === undefined ? payload : { ...payload, correlationId });
  let result;
  try {
    // emitDiagnostic: false — the diagnostic for this exact error was already emitted above; this
    // call is reused purely for its redacted code/message mapping (#154), not as a second response.
    result = desktopChatErrorResult(error, deps, correlationId, false);
  } catch {
    const { code, message } = unhandledFailure(error);
    return withId({ code, message });
  }
  const body = result.body as { error?: { code?: string; message?: string } };
  return withId({
    code: body.error?.code ?? "GATEWAY_ERROR",
    message: body.error?.message ?? "The model request failed.",
  });
}

// The person's terminal frame never depends on this record: what ended the answer, such as a full
// disk, can refuse the settlement too, and a restart settles a turn that stays pending.
function guardStreamSettlement(ctx: RouteContext, deps: UiHandlerDeps, settle: () => void): void {
  try {
    settle();
  } catch (error) {
    emitGatewayErrorDiagnostic(
      deps,
      error,
      ctx.correlationId,
      "POST /api/desktop/chat/stream",
      "chat.stream.settle",
    );
  }
}

function settleInterruptedStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  turn: AdmittedDesktopChatStream,
  termination: StreamTermination,
  state: "failed" | "cancelled",
): void {
  const { request } = turn.prepared;
  const content = termination.published.join("");
  if (content === "") {
    failDesktopChatTurn(deps, request, state);
    return;
  }
  try {
    const saved = deps.store.retainInterruptedChatAnswer({
      chatId: request.chatId,
      clientTurnId: request.clientTurnId,
      userMessageId: turn.userMessage.id,
      state,
      content,
    });
    if (saved !== undefined) {
      recordInterruptedChatAnswer(
        deps.activityLog ?? processServerLogSink(),
        ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
        state,
        saved.content.length,
      );
    }
  } catch (error) {
    emitGatewayErrorDiagnostic(
      deps,
      error,
      ctx.correlationId,
      "POST /api/desktop/chat/stream",
      "chat.stream.interrupted-store",
    );
    failDesktopChatTurn(deps, request, state);
  }
}

function failCancelledStreamTurn(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  turn: AdmittedDesktopChatStream,
  termination: StreamTermination,
  controller: AbortController,
): void {
  if (settleStreamWithEndedBrowserSession(ctx, deps, turn, termination, controller)) return;
  const failure = authenticationStreamFailure(ctx, deps, controller.signal);
  const state = failure === undefined && !termination.backpressure ? "cancelled" : "failed";
  guardStreamSettlement(ctx, deps, () => {
    settleInterruptedStream(ctx, deps, turn, termination, state);
  });
  if (!termination.backpressure)
    writeTerminalFrame(ctx, sseMessage(failure ?? { event: "cancelled", data: {} }));
}

function authenticationStreamFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal: AbortSignal,
): Extract<DesktopChatStreamEvent, { event: "error" }> | undefined {
  const failure = chatAuthenticationInterruption(
    signal,
    deps,
    ctx.correlationId,
    "POST /api/desktop/chat/stream",
  );
  if (failure === undefined) return undefined;
  const body = failure.body as { error: { code: string; message: string; correlationId?: string } };
  return { event: "error", data: body.error };
}

async function streamAndPersist(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: AdmittedDesktopChatStream,
  controller: AbortController,
  termination: StreamTermination,
): Promise<void> {
  const { prepared } = admitted;
  const { request, memoryContext } = prepared;
  const startedAt = Date.now();
  const memory =
    admitted.memory ?? (await resolveMemory(deps, request, memoryContext, controller.signal));
  if (requestIsAborted(controller.signal)) {
    failCancelledStreamTurn(ctx, deps, admitted, termination, controller);
    return;
  }
  const { assembly, turn } = await streamWithWindowRetry(
    ctx,
    deps,
    admitted,
    memory,
    controller,
    termination,
  );
  if (turn === undefined && !controller.signal.aborted && termination.published.length > 0) {
    throw new TransportError("The reply stream ended before the answer finished.");
  }
  if (turn === undefined || requestIsAborted(controller.signal)) {
    failCancelledStreamTurn(ctx, deps, admitted, termination, controller);
    return;
  }
  const payload = await persistStreamedTurn(
    ctx,
    deps,
    admitted,
    assembly,
    turn,
    controller.signal,
    ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
  );
  if (payload === undefined) {
    failCancelledStreamTurn(ctx, deps, admitted, termination, controller);
    return;
  }
  finalizeStreamedTurn(ctx, deps, payload, assembly.compaction, admitted, startedAt);
}

// Plans the prompt from the CURRENT context profile and streams it. When the provider's overflow
// answer taught Keiko the real window before any token reached the client, the whole attempt runs
// once more against the adopted window (gateway-context-window.ts).
interface StreamWindowResult {
  readonly assembly: ReturnType<typeof buildGatewayAssembly>;
  readonly turn: StreamedTurn | undefined;
}

function streamWithWindowRetry(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: AdmittedDesktopChatStream,
  memory: ConversationMemoryResultWire,
  controller: AbortController,
  termination: StreamTermination,
): Promise<StreamWindowResult> {
  const { modelId } = admitted.prepared;
  let retainedAssembly: ReturnType<typeof buildGatewayAssembly> | undefined;
  const retry = {
    modelId,
    surface: "chat-stream" as const,
    correlationId: ctx.correlationId,
    retryable: (): boolean => termination.published.length === 0,
    settleRetryFailure: (
      error: unknown,
      originalFailure: unknown,
    ): Promise<StreamWindowResult | undefined> =>
      settleStreamWindowFailure(ctx, deps, admitted, {
        controller,
        termination,
        assembly: retainedAssembly,
        error,
        originalFailure,
      }),
  };
  return withAdoptedContextWindowRetry(deps, retry, (attempt) =>
    streamWindowAttempt(ctx, deps, admitted, memory, {
      controller,
      termination,
      attempt,
      observeAssembly: (assembly) => {
        if (!attempt.retrying) retainedAssembly = assembly;
      },
    }),
  );
}

async function streamWindowAttempt(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: AdmittedDesktopChatStream,
  memory: ConversationMemoryResultWire,
  run: {
    readonly controller: AbortController;
    readonly termination: StreamTermination;
    readonly attempt: ContextWindowAttempt;
    readonly observeAssembly: (assembly: ReturnType<typeof buildGatewayAssembly>) => void;
  },
): Promise<StreamWindowResult> {
  const assembly = await buildPreparedStreamAssembly(ctx, deps, admitted, memory, {
    signal: run.controller.signal,
    attempt: run.attempt,
  });
  run.observeAssembly(assembly);
  const modelWait = chatModelWaitTrace(
    (state) => writeModelStatusFrame(ctx, run.controller, state),
    ctx.correlationId,
  );
  const request = protectMarkdownSkillRequest(
    protectMemoryPromptRequest(deps, assembly.memory, {
      modelId: admitted.prepared.modelId,
      messages: assembly.messages,
      ...gatewayAssemblyOutputAllocation(assembly),
      logContext: { correlationId: ctx.correlationId },
      reasoningScope: `chat:${admitted.prepared.chat.id}`,
      ...modelWait.policy,
    }),
    deps.store.markdownSkills,
    admitted.gatewayTurn.currentUserMessageId,
    deps.markdownSkillAuthority,
  );
  const callStream = countedCallStream(ctx, admitted.callStream, run.controller);
  const { signal } = run.controller;
  if (admitted.toolTurn === undefined && admitted.prepared.request.clientTurnId !== undefined)
    answering.add(ctx.res);
  const stream =
    admitted.toolTurn === undefined
      ? callStream(request, signal)
      : admitted.toolTurn.stream(callStream, request, signal, run.attempt.retryFollows);
  return {
    assembly,
    turn: await streamConversation(ctx, deps, stream, run.controller, run.termination),
  };
}

// The turn's model calls, each counted for the Chat's speed indicator (`model-progress` frames).
function countedCallStream(
  ctx: RouteContext,
  callStream: AdmittedDesktopChatStream["callStream"],
  controller: AbortController,
): AdmittedDesktopChatStream["callStream"] {
  return withChatModelProgress(
    callStream,
    (progress) => {
      writeModelProgressFrame(ctx, controller, progress);
    },
    turnModelSteps(controller),
  );
}

// Every attempt of one turn shares its controller, so a context-window retry continues the count.
const modelSteps = new WeakMap<AbortController, ChatModelSteps>();
function turnModelSteps(controller: AbortController): ChatModelSteps {
  let steps = modelSteps.get(controller);
  if (steps === undefined) {
    steps = { count: 0 };
    modelSteps.set(controller, steps);
  }
  return steps;
}

// One `model-progress` frame (counts only); nothing once the turn was cancelled or its stream went
// away. A frame the stream could not take is dropped: the next one carries the newer count.
function writeModelProgressFrame(
  ctx: RouteContext,
  controller: AbortController,
  progress: ChatModelProgress,
): void {
  if (controller.signal.aborted || isDetachedRequestResponse(ctx.res)) return;
  writeSseFrame(
    ctx.res,
    sseMessage({ event: "model-progress", data: { step: progress.step, chars: progress.chars } }),
    controller,
    undefined,
    ctx.correlationId,
  );
}

// One `model-status` frame on the turn's stream; nothing once the turn was cancelled or its stream
// went away.
function writeModelStatusFrame(
  ctx: RouteContext,
  controller: AbortController,
  state: DesktopChatModelStatusState,
): boolean {
  if (controller.signal.aborted || isDetachedRequestResponse(ctx.res)) return false;
  return writeSseFrame(
    ctx.res,
    sseMessage({ event: "model-status", data: { state } }),
    controller,
    undefined,
    ctx.correlationId,
  );
}

async function settleStreamWindowFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  admitted: AdmittedDesktopChatStream,
  failure: {
    readonly controller: AbortController;
    readonly termination: StreamTermination;
    readonly assembly: ReturnType<typeof buildGatewayAssembly> | undefined;
    readonly error: unknown;
    readonly originalFailure: unknown;
  },
): Promise<StreamWindowResult | undefined> {
  if (failure.assembly === undefined) return undefined;
  const response = admitted.toolTurn?.settleRetryFailure(
    failure.error,
    failure.originalFailure,
    admitted.prepared.modelId,
    failure.controller.signal,
  );
  if (response === undefined) return undefined;
  return {
    assembly: failure.assembly,
    turn: await streamConversation(
      ctx,
      deps,
      settledRetryStream(response),
      failure.controller,
      failure.termination,
    ),
  };
}

function settledRetryStream(
  response: StreamedTurn["response"],
): AsyncIterable<import("@oscharko-dev/keiko-model-gateway").GatewayStreamChunk> {
  function* chunks(): Generator<import("@oscharko-dev/keiko-model-gateway").GatewayStreamChunk> {
    if (response.content.length > 0) yield { type: "delta", token: response.content };
    yield { type: "done", response };
  }
  return {
    [Symbol.asyncIterator](): AsyncIterator<
      import("@oscharko-dev/keiko-model-gateway").GatewayStreamChunk
    > {
      const iterator = chunks();
      return {
        next: () => Promise.resolve(iterator.next()),
        return: () => Promise.resolve(iterator.return(undefined)),
      };
    },
  };
}

async function buildPreparedStreamAssembly(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  turn: AdmittedDesktopChatStream,
  memory: ConversationMemoryResultWire,
  { signal, attempt }: { readonly signal: AbortSignal; readonly attempt: ContextWindowAttempt },
): Promise<ReturnType<typeof buildGatewayAssembly>> {
  const { request, modelId } = turn.prepared;
  try {
    const executionRequest = await prepareDesktopChatPrompt(
      deps,
      request,
      modelId,
      turn.executionAdmission,
      signal,
      ctx.correlationId,
      { userMessageId: turn.gatewayTurn.currentUserMessageId, browserRoute: STREAM_OP },
    );
    return assemblyWithConversationImages(
      deps,
      executionRequest,
      modelId,
      buildGatewayAssembly(
        deps,
        executionRequest,
        memory,
        modelId,
        turn.gatewayTurn,
        ctx.correlationId,
      ),
      ctx.correlationId,
    );
  } catch (error) {
    // A summary call that taught Keiko the model's real window is retried with the whole turn:
    // the admitted turn stays open for it.
    if (!attempt.retryFollows(error)) {
      settleFailedChatPromptPreparation(deps, turn.prepared, turn.admitted, error, signal);
    }
    throw error;
  }
}

// Split out of streamAndPersist to keep it within the line budget: records the compaction evidence
// for this turn and writes the terminal SSE `done` frame the client is waiting on.
function finalizeStreamedTurn(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  payload: DesktopChatSendResponse,
  compaction: ConversationCompactionOutcome["compaction"],
  admitted: AdmittedDesktopChatStream,
  startedAt: number,
): void {
  const { prepared, gatewayTurn, messageCountBeforeTurn } = admitted;
  recordChatCompaction(deps, {
    compaction,
    request: prepared.request,
    modelId: prepared.modelId,
    messageCount: messageCountBeforeTurn,
    startedAt,
    historyPrefix: gatewayHistoryPrefix(gatewayTurn),
    correlationId: ctx.correlationId,
  });
  logChatResponseMessages(payload, ctx.correlationId);
  writeTerminalFrame(ctx, sseMessage({ event: "done", data: payload }));
}

export async function handleSendDesktopChatStream(
  ctx: RouteContext,
  requestDeps: UiHandlerDeps,
): Promise<HandlerOutcome> {
  const deps = withChatTurnBrowserSession(
    withMarkdownSkillRequestAuthority(requestDeps, ctx.req),
    ctx.req,
  );
  const continuationOwner: { current?: ReturnType<typeof createChatApprovalContinuation> } = {};
  const cancellation = createRequestCancellation(ctx, "desktop chat stream cancelled", {
    retainOnClose: () =>
      continuationOwner.current?.retainOnClose() === true ||
      (answering.has(ctx.res) && requestAuthorityRanOut(ctx.req)),
  });
  const continuation = createChatApprovalContinuation(ctx, deps, cancellation.controller);
  continuationOwner.current = continuation;
  let releaseSession = (): void => undefined;
  try {
    // GEN-PERF-CHATSTREAM-001 — reject before any work (and before any SSE header) so the
    // client degrades to the buffered path instead of stacking an unbounded upstream fan-out.
    if (activeChatStreams >= maxActiveChatStreams()) {
      return {
        status: 429,
        body: errorBody(
          "TOO_MANY_STREAMS",
          "Too many concurrent chat streams; retry buffered.",
          ctx.correlationId,
        ),
      };
    }
    activeChatStreams += 1;
    try {
      return await runDesktopChatStream(ctx, deps, cancellation.controller, (message): void => {
        continuation.admit(message);
        releaseSession = beginAppSessionOperation(deps, ctx.req, cancellation.signal, {
          correlationId: ctx.correlationId,
          surface: "streaming-chat",
        });
      });
    } finally {
      activeChatStreams -= 1;
    }
  } finally {
    releaseSession();
    continuation.dispose();
    cancellation.dispose();
  }
}

type StreamCall = NonNullable<import("@oscharko-dev/keiko-harness").ModelPort["callStream"]>;

interface PreparedDesktopChatStream {
  readonly kind: "ready";
  readonly parsed: ParsedDesktopChatSend;
}

type DesktopChatStreamPreparation =
  | PreparedDesktopChatStream
  | { readonly kind: "outcome"; readonly outcome: HandlerOutcome }
  | { readonly kind: "replay"; readonly response: DesktopChatSendResponse };

function streamingUnsupportedOutcome(correlationId: string | undefined): RouteResult {
  return {
    status: 400,
    body: errorBody(
      "STREAMING_UNSUPPORTED",
      "Streaming is not available for this model.",
      correlationId,
    ),
  };
}

function streamingReplayOutcome(
  ctx: RouteContext,
  response: DesktopChatSendResponse,
): HandlerOutcome {
  // A queued turn may have opened its stream already while it waited (Codex review #5).
  if (!ctx.res.headersSent) openSseResponse(ctx.res, { openFrame: false });
  logChatResponseMessages(response, ctx.correlationId);
  writeTerminalFrame(ctx, sseMessage({ event: "done", data: response }));
  ctx.res.end();
  return STREAMING;
}

function inspectedStreamPreparation(
  inspection: ReturnType<typeof inspectDesktopChatTurn>,
): DesktopChatStreamPreparation | undefined {
  if (inspection.kind === "rejected") return { kind: "outcome", outcome: inspection.result };
  return inspection.kind === "replay"
    ? { kind: "replay", response: inspection.response }
    : undefined;
}

/** Every `HandlerOutcome` return below funnels through this identity call so a function that
 * legitimately returns either a `RouteResult` object or the `STREAMING` sentinel symbol is never
 * reported as "returning different types" -- each return's expression is a call to this one
 * helper, whose own signature is the annotated union, not the narrower literal type of whichever
 * branch produced the value. */
function asHandlerOutcome(value: HandlerOutcome): HandlerOutcome {
  return value;
}

/** Same identity-call idiom as `asHandlerOutcome`, generalized to the `T | RouteResult` shape
 * used by `resolveDesktopChatStreamCall` below, where `T` is a callable (`StreamCall`) rather than
 * a plain object. */
function asCallableOrRouteResult<T>(value: T | RouteResult): T | RouteResult {
  return value;
}

function nonAdmittedStreamOutcome(
  ctx: RouteContext,
  admission: Exclude<ReturnType<typeof admitDesktopChatTurn>, { readonly kind: "admitted" }>,
): HandlerOutcome {
  if (admission.kind === "rejected") return asHandlerOutcome(admission.result);
  return asHandlerOutcome(streamingReplayOutcome(ctx, admission.response));
}

async function prepareDesktopChatStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal: AbortSignal,
): Promise<DesktopChatStreamPreparation> {
  const parsed = await parseDesktopChatSend(ctx, deps, signal);
  if ("status" in parsed) return { kind: "outcome", outcome: parsed };
  if (
    hasMixedToolGroundingScope(
      parsed.chat,
      deps.mcpSettings
        ?.read(ctx.correlationId ?? "unknown")
        .servers.some((server) => server.enabled) ?? false,
    )
  )
    return { kind: "outcome", outcome: streamingUnsupportedOutcome(ctx.correlationId) };
  const prepared = validateDesktopChatSend(parsed, deps);
  if ("status" in prepared) return { kind: "outcome", outcome: prepared };
  // Same fast-fail gate as the buffered /api/desktop/chat path (handleSendDesktopChat): a
  // git-change-connected chat must re-derive its description authority before ANY diff content
  // reaches the Model Gateway, streaming transport included.
  const gitChangeDenial = admitPreparedGitChangeTurn(deps, prepared, ctx.correlationId);
  if (gitChangeDenial !== undefined) return { kind: "outcome", outcome: gitChangeDenial };
  const inspection = inspectDesktopChatTurn(deps, prepared);
  const inspected = inspectedStreamPreparation(inspection);
  if (inspected !== undefined) return inspected;
  return {
    kind: "ready",
    parsed,
  };
}

function resolveDesktopChatStreamCall(
  prepared: PreparedDesktopChatSend,
  executionAdmission: DesktopChatExecutionAdmission,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): StreamCall | RouteResult {
  const invalidExecution = validateDesktopChatProviderBoundary(
    prepared.modelId,
    executionAdmission,
    deps,
  );
  if (invalidExecution !== undefined) {
    logChatRejection(
      "chat.send.rejected",
      correlationId,
      prepared.modelId,
      deps,
      invalidExecution.status,
      desktopChatProviderBoundaryRejectionReason(prepared.modelId, executionAdmission, deps),
    );
    return asCallableOrRouteResult<StreamCall>(invalidExecution);
  }
  const resolvedModel = deps.modelPortFactory(prepared.modelId);
  const model =
    resolvedModel === undefined ? undefined : withChatContentPolicy(deps, resolvedModel);
  return model?.callStream === undefined
    ? asCallableOrRouteResult<StreamCall>(streamingUnsupportedOutcome(correlationId))
    : asCallableOrRouteResult<StreamCall>(model.callStream.bind(model));
}

interface AdmittedDesktopChatStream {
  readonly toolTurn?: ChatToolTurnPort | undefined;
  readonly admitted: AdmittedTurnHandle;
  readonly prepared: PreparedDesktopChatSend;
  readonly callStream: StreamCall;
  readonly executionAdmission: DesktopChatExecutionAdmission;
  readonly memory: ConversationMemoryResultWire | undefined;
  readonly userMessage: ChatMessage;
  readonly gatewayTurn: GatewayTurnSnapshot;
  readonly messageCountBeforeTurn: number;
}

function writeStreamFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  turn: AdmittedDesktopChatStream,
  controller: AbortController,
  termination: StreamTermination,
  error: unknown,
): void {
  const authentication = authenticationStreamFailure(ctx, deps, controller.signal);
  const cancelled =
    requestIsAborted(controller.signal) &&
    authentication === undefined &&
    !termination.backpressure;
  guardStreamSettlement(ctx, deps, () => {
    if (
      !settleStreamWithEndedBrowserSession(ctx, deps, turn, termination, controller) &&
      !settlePromptPreparationRejection(deps, turn.prepared, turn.admitted, error)
    ) {
      settleInterruptedStream(ctx, deps, turn, termination, cancelled ? "cancelled" : "failed");
    }
  });
  const event: DesktopChatStreamEvent =
    authentication ??
    (cancelled
      ? { event: "cancelled", data: {} }
      : { event: "error", data: errorEvent(error, deps, ctx.correlationId) });
  writeTerminalFrame(ctx, sseMessage(event));
}

export function toolTranscriptEvents(message: ChatMessage): readonly DesktopChatStreamEvent[] {
  const transcript = message.toolTranscript;
  const events: DesktopChatStreamEvent[] = [];
  if (transcript?.readGrant !== undefined)
    events.push({
      event: "tool-read-consent",
      data: { messageId: message.id, grant: transcript.readGrant },
    });
  for (const { approval, ...exchange } of transcript?.exchanges ?? []) {
    events.push({ event: "tool-exchange", data: { messageId: message.id, exchange } });
    if (approval !== undefined)
      events.push({
        event: "tool-write-approval",
        data: { messageId: message.id, call: exchange.call, approval },
      });
  }
  return events;
}
export function toolEventIdentity(event: DesktopChatStreamEvent): string | undefined {
  switch (event.event) {
    case "tool-read-consent":
      return `read:${event.data.grant.grantId}:${event.data.grant.state}`;
    case "tool-write-approval":
      return `write:${event.data.approval.approvalId}:${event.data.approval.state}`;
    case "tool-exchange":
      return chatToolExchangeIdentity(event.data.exchange);
    default:
      return undefined;
  }
}

function registerReadConsentStream(
  ctx: RouteContext,
  turn: AdmittedDesktopChatStream,
  controller: AbortController,
): void {
  const sent = new Set<string>();
  turn.toolTurn?.onTranscript((message): void => {
    if (controller.signal.aborted || isDetachedRequestResponse(ctx.res)) return;
    for (const event of toolTranscriptEvents(message)) {
      const identity = toolEventIdentity(event);
      if (identity === undefined || sent.has(identity)) continue;
      sent.add(identity);
      writeSseFrame(ctx.res, sseMessage(event), controller, undefined, ctx.correlationId);
    }
  });
}

async function executeAdmittedDesktopChatStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  turn: AdmittedDesktopChatStream,
  controller: AbortController,
  markStreamStarted: () => void,
): Promise<HandlerOutcome> {
  let stopHeartbeat: (() => void) | undefined;
  const termination: StreamTermination = {
    backpressure: false,
    published: [],
    checkpoint: answerCheckpoint(ctx, deps, turn.userMessage.id),
  };
  try {
    // A queued turn may have opened its stream already while it waited (Codex review #5).
    if (!ctx.res.headersSent)
      openSseResponse(ctx.res, { correlationId: ctx.correlationId, openFrame: false });
    markStreamStarted();
    // correlationId (#2902 w5-sse-counters) is threaded here AND into streamConversation's
    // per-token writeSseFrame call: whichever write actually happens first attaches it to the
    // terminal `sse.stream.closed` line (sse-write.ts's per-stream state is set-once-wins). The
    // heartbeat's own write is deferred to its interval timer, so in practice the first model
    // token — not the heartbeat — is usually the write that sets it.
    stopHeartbeat = startSseHeartbeat(ctx.res, undefined, undefined, {
      controller,
      ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
    });
    registerReadConsentStream(ctx, turn, controller);
    await streamAndPersist(ctx, deps, turn, controller, termination);
  } catch (error) {
    writeStreamFailure(ctx, deps, turn, controller, termination, error);
  } finally {
    answering.delete(ctx.res);
    stopHeartbeat?.();
    ctx.res.end();
  }
  return STREAMING;
}

interface DesktopChatStreamExecutionPreflight {
  readonly legacyExecutionAdmission: DesktopChatExecutionAdmission | undefined;
  readonly legacyCall: StreamCall | undefined;
}

function preflightDesktopChatStreamExecution(
  prepared: PreparedDesktopChatSend,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): DesktopChatStreamExecutionPreflight | RouteResult {
  const legacyExecutionAdmission =
    prepared.request.clientTurnId === undefined
      ? captureDesktopChatExecutionAdmission(
          prepared.request,
          prepared.chat,
          prepared.modelId,
          deps,
          { operation: "chat.send.rejected", correlationId },
        )
      : undefined;
  if (legacyExecutionAdmission !== undefined && "status" in legacyExecutionAdmission) {
    return legacyExecutionAdmission;
  }
  // Probe stream support for EVERY legacy request while nothing is persisted yet: a legacy
  // rejection after admission cannot settle the turn (failDesktopChatTurn is a no-op without
  // a clientTurnId) and would orphan the user message — the pre-#3182 invariant.
  const probed =
    legacyExecutionAdmission === undefined
      ? undefined
      : resolveDesktopChatStreamCall(prepared, legacyExecutionAdmission, deps, correlationId);
  if (probed !== undefined && typeof probed !== "function") return probed;
  return {
    legacyExecutionAdmission,
    // The gateway arm re-resolves after the memory await (#3182 provider-boundary freshness);
    // the probe above already rejected unstreamable models before persistence.
    legacyCall: deps.gatewayConfig === undefined ? probed : undefined,
  };
}

type PreparedStreamProvider = Pick<
  AdmittedDesktopChatStream,
  "callStream" | "memory" | "toolTurn"
> & { readonly deps: UiHandlerDeps };
function rejectPreparedStream(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  admitted: AdmittedTurnHandle,
  signal: AbortSignal,
  error: unknown,
  correlationId: string | undefined,
): RouteResult {
  const cancelled = requestIsAborted(signal);
  settleRejectedDesktopChatTurn(deps, prepared, admitted, cancelled ? "cancelled" : "failed");
  return cancelled
    ? { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") }
    : desktopChatErrorResult(error, deps, correlationId);
}

async function prepareDesktopChatProviderStream(
  deps: UiHandlerDeps,
  prepared: PreparedDesktopChatSend,
  executionAdmission: DesktopChatExecutionAdmission,
  legacyCall: StreamCall | undefined,
  controller: AbortController,
  admitted: AdmittedTurnHandle,
  correlationId: string | undefined,
): Promise<PreparedStreamProvider | RouteResult> {
  let memory: AdmittedDesktopChatStream["memory"];
  let toolTurn: ChatToolTurnPort | undefined;
  try {
    const scope = await prepareScopedChatToolTurn(
      deps,
      prepared.modelId,
      admitted.userMessage,
      controller.signal,
      correlationId,
      prepared.request,
    );
    ({ deps, toolTurn } = scope);
    memory =
      deps.gatewayConfig === undefined
        ? undefined
        : await resolveMemory(deps, prepared.request, prepared.memoryContext, controller.signal);
  } catch (error) {
    return rejectPreparedStream(deps, prepared, admitted, controller.signal, error, correlationId);
  }
  if (requestIsAborted(controller.signal)) {
    settleRejectedDesktopChatTurn(deps, prepared, admitted, "cancelled");
    return { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") };
  }
  const callStream =
    legacyCall ?? resolveDesktopChatStreamCall(prepared, executionAdmission, deps, correlationId);
  if (typeof callStream === "function")
    return {
      callStream: sessionGuardedStreamCall(callStream, deps, controller, correlationId),
      memory,
      toolTurn,
      deps,
    };
  settleRejectedDesktopChatTurn(deps, prepared, admitted);
  return callStream;
}

// The streams the session guard refused: their turn settles like every ended-session turn, by
// whether an attempt already reached the provider, not by the abort the refusal raised.
const sessionEndedStreams = new WeakSet<AbortController>();

function settleStreamWithEndedBrowserSession(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  turn: AdmittedDesktopChatStream,
  termination: StreamTermination,
  controller: AbortController,
): boolean {
  if (!sessionEndedStreams.has(controller)) {
    // The response can close on revocation between provider attempts.
    if (deps.chatTurnBrowserSessionEnded?.() !== true) return false;
    chatTurnBrowserSessionRefusal(deps, ctx.correlationId, STREAM_OP);
  }
  // A session whose time ran out ends the stream (ADR-0141 D5), not the answer the person was
  // reading. A sign-out or a withdrawn approval is a decision, so it still keeps nothing.
  if (termination.published.length > 0 && requestAuthorityRanOut(ctx.req))
    settleInterruptedStream(ctx, deps, turn, termination, "cancelled");
  else settleBrowserSessionEndedTurn(deps, turn.prepared, turn.admitted);
  return true;
}

// #4673: every streamed provider call, tool rounds and context-window retries included, first
// re-checks the admitted browser session without renewing it, on every physical attempt. An ended
// session cancels the turn before the model is reached; the refusal is recorded on the request's
// correlation.
function sessionGuardedStreamCall(
  call: StreamCall,
  deps: UiHandlerDeps,
  controller: AbortController,
  correlationId: string | undefined,
): StreamCall {
  const ended = deps.chatTurnBrowserSessionEnded;
  if (ended === undefined) return call;
  const refuse = (): void => {
    chatTurnBrowserSessionRefusal(deps, correlationId, STREAM_OP);
    sessionEndedStreams.add(controller);
    controller.abort();
    controller.signal.throwIfAborted();
  };
  // Checked at the call; each physical attempt, a gateway transport retry included, is checked
  // again and counted for the turn.
  return (request, signal) => {
    if (ended()) refuse();
    return call(
      withAttemptCheck(request, () => {
        if (!admitChatTurnAttempt(deps)) refuse();
      }),
      signal,
    );
  };
}

interface StreamedChatPreflight {
  readonly prepared: PreparedDesktopChatSend;
  readonly preflight: DesktopChatStreamExecutionPreflight;
}

// Re-derives the git-change description authority immediately before dispatch (not only at the
// earlier fast-fail check in prepareDesktopChatStream): a queued turn may wait long enough for the
// authority to expire in between, exactly as the buffered path re-checks inside its
// serialized-turn callback. Extracted so runAdmittedDesktopChatStream stays under the function
// line budget.
function resolveStreamedChatPreflight(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  start: PreparedDesktopChatStream,
): StreamedChatPreflight | RouteResult {
  const prepared = validateCurrentDesktopChatSend(start.parsed, deps);
  if ("status" in prepared) return prepared;
  const gitChangeDenial = admitPreparedGitChangeTurn(deps, prepared, ctx.correlationId);
  if (gitChangeDenial !== undefined) return gitChangeDenial;
  const preflight = preflightDesktopChatStreamExecution(prepared, deps, ctx.correlationId);
  if ("status" in preflight) return preflight;
  return { prepared, preflight };
}

function captureStreamExecutionAdmission(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  resolved: StreamedChatPreflight,
): DesktopChatExecutionAdmission | RouteResult {
  const { prepared, preflight } = resolved;
  return (
    preflight.legacyExecutionAdmission ??
    captureDesktopChatExecutionAdmission(prepared.request, prepared.chat, prepared.modelId, deps, {
      operation: "chat.send.rejected",
      correlationId: ctx.correlationId,
    })
  );
}

async function runAdmittedDesktopChatStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  start: PreparedDesktopChatStream,
  controller: AbortController,
  markStreamStarted: () => void,
  onAdmitted: (message: ChatMessage) => void,
): Promise<HandlerOutcome> {
  const sessionEnded = chatTurnBrowserSessionEnded(ctx.req, deps, ctx.correlationId, STREAM_OP);
  if (sessionEnded !== undefined) return sessionEnded;
  const resolved = resolveStreamedChatPreflight(ctx, deps, start);
  if ("status" in resolved) return resolved;
  const { prepared, preflight } = resolved;
  const messageCountBeforeTurn = deps.store.countMessages(prepared.request.chatId);
  const admission = admitDesktopChatTurn(deps, prepared, ctx.correlationId);
  if (admission.kind !== "admitted") return nonAdmittedStreamOutcome(ctx, admission);
  const executionAdmission = captureStreamExecutionAdmission(ctx, deps, resolved);
  if ("status" in executionAdmission) {
    settleRejectedDesktopChatTurn(deps, prepared, admission);
    return executionAdmission;
  }
  onAdmitted(admission.userMessage);
  const provider = await prepareDesktopChatProviderStream(
    deps,
    prepared,
    executionAdmission,
    preflight.legacyCall,
    controller,
    admission,
    ctx.correlationId,
  );
  if ("status" in provider) return provider;
  const endedBeforeDispatch = chatTurnBrowserSessionEnded(
    ctx.req,
    deps,
    ctx.correlationId,
    STREAM_OP,
  );
  if (endedBeforeDispatch !== undefined) {
    settleRejectedDesktopChatTurn(deps, prepared, admission, "cancelled");
    return endedBeforeDispatch;
  }
  return dispatchPreparedProviderStream(
    ctx,
    provider,
    { admitted: admission, prepared, executionAdmission, messageCountBeforeTurn },
    controller,
    markStreamStarted,
  );
}

function dispatchPreparedProviderStream(
  ctx: RouteContext,
  provider: PreparedStreamProvider,
  admission: Pick<
    AdmittedDesktopChatStream,
    "admitted" | "prepared" | "executionAdmission" | "messageCountBeforeTurn"
  >,
  controller: AbortController,
  markStreamStarted: () => void,
): Promise<HandlerOutcome> {
  const gatewayTurn = captureAdmittedSnapshot(
    provider.deps,
    admission.prepared,
    admission.admitted,
    controller.signal,
    ctx.correlationId,
  );
  return executeAdmittedDesktopChatStream(
    ctx,
    provider.deps,
    {
      ...admission,
      callStream: provider.callStream,
      memory: provider.memory,
      toolTurn: provider.toolTurn,
      userMessage: admission.admitted.userMessage,
      gatewayTurn,
    },
    controller,
    markStreamStarted,
  );
}

const STREAM_OP = "POST /api/desktop/chat/stream";

interface DesktopChatStreamState {
  started: boolean;
}

function writeGitChangeDescriptionStream(
  ctx: RouteContext,
  response: DesktopChatSendResponse,
  hold: QueuedStreamHold,
): HandlerOutcome {
  if (!hold.opened()) openSseResponse(ctx.res, { openFrame: false });
  const assistant = response.messages.find((message) => message.role === "assistant");
  if (assistant !== undefined) {
    writeTerminalFrame(ctx, sseMessage({ event: "token", data: { text: assistant.content } }));
  }
  logChatResponseMessages(response, ctx.correlationId);
  writeTerminalFrame(ctx, sseMessage({ event: "done", data: response }));
  ctx.res.end();
  return STREAMING;
}

// A Git-connected turn writes the change description and waits through a slow gateway like every
// Chat turn (owner decision 2026-12-12): its stream opens while it waits, or at once when the
// gateway reports a retry, keeps the heartbeat, and carries the calm `model-status` notice.
async function runGitChangeDescriptionStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  start: Extract<DesktopChatStreamPreparation, { readonly kind: "ready" }>,
  controller: AbortController,
): Promise<HandlerOutcome> {
  const hold = holdQueuedChatStream(ctx, controller);
  const waitPolicy = chatModelWaitTrace(
    (state) => hold.openNow() && writeModelStatusFrame(ctx, controller, state),
    ctx.correlationId,
  ).policy;
  try {
    const result = await runSerializedChatTurn(
      deps,
      start.parsed.request.chatId,
      controller.signal,
      async () => {
        const prepared = validateCurrentDesktopChatSend(start.parsed, deps);
        if ("status" in prepared) return prepared;
        const denial =
          chatTurnBrowserSessionEnded(ctx.req, deps, ctx.correlationId, STREAM_OP) ??
          admitPreparedGitChangeTurn(deps, prepared, ctx.correlationId);
        return (
          denial ??
          persistGitChangeDescriptionTurn(ctx, deps, prepared, controller.signal, waitPolicy)
        );
      },
      controller,
      ctx.correlationId,
    );
    return gitChangeDescriptionOutcome(ctx, deps, hold, result, controller.signal);
  } catch (error) {
    // Headers are committed once the stream opened: the failure ends it with a redacted frame.
    if (!hold.opened()) throw error;
    return writeQueuedStreamFailure(ctx, deps, error);
  } finally {
    hold.settle();
  }
}

function gitChangeDescriptionOutcome(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  hold: QueuedStreamHold,
  result: HandlerOutcome | typeof CHAT_TURN_WAIT_CANCELLED,
  signal: AbortSignal,
): HandlerOutcome {
  if (result === CHAT_TURN_WAIT_CANCELLED) {
    if (!hold.opened()) {
      return { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") };
    }
    writeQueuedStreamCancellation(ctx, deps, signal);
    return STREAMING;
  }
  return result !== STREAMING && result.status === 200
    ? writeGitChangeDescriptionStream(ctx, result.body as DesktopChatSendResponse, hold)
    : queuedStreamOutcome(ctx, hold, result);
}

async function runDesktopChatStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  controller: AbortController,
  onAdmitted: (message: ChatMessage) => void,
): Promise<HandlerOutcome> {
  const start = await prepareDesktopChatStream(ctx, deps, controller.signal);
  if (controller.signal.aborted) {
    return { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") };
  }
  if (start.kind === "outcome") return start.outcome;
  if (start.kind === "replay") return streamingReplayOutcome(ctx, start.response);
  if (activeGitChangeScope(start.parsed.chat) !== undefined) {
    return runGitChangeDescriptionStream(ctx, deps, start, controller);
  }
  return runHeldDesktopChatStream(ctx, deps, start, controller, onAdmitted);
}

async function runHeldDesktopChatStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  start: PreparedDesktopChatStream,
  controller: AbortController,
  onAdmitted: (message: ChatMessage) => void,
): Promise<HandlerOutcome> {
  const streamState: DesktopChatStreamState = { started: false };
  const hold = holdQueuedChatStream(ctx, controller);
  try {
    const result = await runQueuedDesktopChatStream(ctx, deps, start, controller, {
      streamState,
      hold,
      onAdmitted,
    });
    if (result !== CHAT_TURN_WAIT_CANCELLED) return queuedStreamOutcome(ctx, hold, result);
    if (hold.opened() && !streamState.started) {
      writeQueuedStreamCancellation(ctx, deps, controller.signal);
      return STREAMING;
    }
    return interruptedStreamOutcome(ctx, deps, controller.signal, streamState);
  } catch (error) {
    // Headers are committed once the hold opened: a failure before the turn's own stream started
    // can no longer become a JSON error, so it ends the opened stream with a redacted error frame
    // whose diagnostic errorEvent records under the request's correlation id.
    if (!hold.opened() || streamState.started) throw error;
    return writeQueuedStreamFailure(ctx, deps, error);
  } finally {
    hold.settle();
  }
}

interface QueuedStreamRun {
  readonly streamState: DesktopChatStreamState;
  readonly hold: QueuedStreamHold;
  readonly onAdmitted: (message: ChatMessage) => void;
}

function runQueuedDesktopChatStream(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  start: PreparedDesktopChatStream,
  controller: AbortController,
  run: QueuedStreamRun,
): Promise<HandlerOutcome | typeof CHAT_TURN_WAIT_CANCELLED> {
  const { streamState, hold, onAdmitted } = run;
  return runSerializedChatTurn(
    deps,
    start.parsed.request.chatId,
    controller.signal,
    async () => {
      // Cancel this waiter without aborting the shared configuration-owned readiness probe.
      await raceAbort(
        awaitInitializedConversationReadiness(
          deps,
          start.parsed.request.modelId ?? start.parsed.chat.selectedModel,
          ctx.correlationId,
        ),
        controller.signal,
      );
      return runAdmittedDesktopChatStream(
        ctx,
        deps,
        start,
        controller,
        () => {
          // The admitted stream keeps its own heartbeat from here on.
          hold.settle();
          streamState.started = true;
        },
        onAdmitted,
      );
    },
    controller,
    ctx.correlationId,
  );
}

// A queued turn whose stream already opened ends with a terminal frame, not an HTTP status: the
// same error body (or the answer) the status would have carried.
function queuedStreamOutcome(
  ctx: RouteContext,
  hold: QueuedStreamHold,
  outcome: HandlerOutcome,
): HandlerOutcome {
  if (outcome === STREAMING || !hold.opened()) return outcome;
  const event: DesktopChatStreamEvent =
    outcome.status < 400
      ? { event: "done", data: outcome.body as DesktopChatSendResponse }
      : { event: "error", data: queuedErrorPayload(outcome.body) };
  writeTerminalFrame(ctx, sseMessage(event));
  ctx.res.end();
  return STREAMING;
}

function queuedErrorPayload(body: unknown): {
  readonly code: string;
  readonly message: string;
  readonly correlationId?: string;
} {
  const error = (
    body as { readonly error?: { readonly code?: unknown; readonly message?: unknown } }
  ).error;
  return typeof error?.code === "string" && typeof error.message === "string"
    ? (error as { readonly code: string; readonly message: string })
    : { code: "INTERNAL", message: "The request failed." };
}

function writeQueuedStreamFailure(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: unknown,
): HandlerOutcome {
  writeTerminalFrame(
    ctx,
    sseMessage({ event: "error", data: errorEvent(error, deps, ctx.correlationId) }),
  );
  ctx.res.end();
  return STREAMING;
}

function writeQueuedStreamCancellation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal: AbortSignal,
): void {
  writeTerminalFrame(
    ctx,
    sseMessage(authenticationStreamFailure(ctx, deps, signal) ?? { event: "cancelled", data: {} }),
  );
  ctx.res.end();
}

function interruptedStreamOutcome(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  signal: AbortSignal,
  state: DesktopChatStreamState,
): HandlerOutcome {
  if (state.started) return STREAMING;
  return (
    chatAuthenticationInterruption(
      signal,
      deps,
      ctx.correlationId,
      "POST /api/desktop/chat/stream",
    ) ?? { status: 499, body: errorBody("REQUEST_CANCELLED", "Request was cancelled.") }
  );
}
