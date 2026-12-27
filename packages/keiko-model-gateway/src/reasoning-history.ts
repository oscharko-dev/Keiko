import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { redactContent } from "@oscharko-dev/keiko-security";
import {
  ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { toolCallingConfigurationFingerprint } from "./provider-identity.js";
import type { GatewayCallRequest } from "./gateway.js";
import type { ModelGatewayLogSink } from "./observability.js";
import {
  atStartOfLaterTurn,
  endOfStep,
  foldHistory,
  namesReasoning,
  requestIndex,
} from "./reasoning-fold.js";
import type { ChatMessage, ModelProviderConfig, NormalizedResponse } from "./types.js";

export const REASONING_HISTORY_MAX_BYTES = 128 * 1024 * 1024;
export const REASONING_HISTORY_MAX_ENTRIES = 16_384;
export const REASONING_HISTORY_TTL_MS = 30 * 60_000;
// A turn nobody ends (abandoned outside the gateway) keeps its reasoning no longer than this.
export const REASONING_HISTORY_OPEN_TURN_MS = 24 * 60 * 60_000;

const HISTORY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "gateway.reasoning-history",
  category: "gateway",
  owner: "keiko-model-gateway",
  emitter: "reasoning-history.GatewayReasoningHistory.record",
  fields: {
    state: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "restored",
        "retained",
        "unavailable",
        "capacity-exceeded",
        "learned",
        "learned-kept",
        "learned-until-restart",
        "unlearned",
        "folded",
      ],
    },
    messageCount: { type: "integer", dataClass: "count", required: true },
    reasoningBytes: { type: "integer", dataClass: "count", required: true },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["gateway-chat-call", "gateway-stream-call"],
  proofIds: ["gateway.reasoning-history.lifecycle"],
  releaseImpact: "patch",
});

/**
 * Deployments whose provider demands the reasoning of EARLIER turns, remembered beyond a restart.
 * A key is the deployment's configuration fingerprint; no reasoning is ever stored. The correlation
 * id is that of the request which asks, for the diagnostic of a store that cannot answer it.
 */
export interface ReasoningDemandStore {
  readonly has: (deployment: string, correlationId?: string) => boolean;
  readonly add: (deployment: string, correlationId?: string) => void;
  readonly delete: (deployment: string, correlationId?: string) => void;
}

interface TurnIdentity {
  readonly scope: string;
  readonly turn: string;
}

interface RetainedReasoning {
  readonly reasoning: string;
  readonly assistant: ChatMessage;
  readonly callKeys: readonly string[];
  readonly bytes: number;
  ambiguous?: true;
  expiresAt: number;
  /** The turn that produced it: while that turn is open, the entry does not expire. */
  readonly owner?: TurnIdentity;
  /** Held for the current turn only: no setting asked for it and the deployment is not learned. */
  readonly turnOnly?: TurnIdentity;
}

function withoutReasoning(message: ChatMessage): ChatMessage {
  const { reasoningContent: _discarded, toolCalls, ...plain } = message;
  return {
    ...plain,
    ...((toolCalls?.length ?? 0) === 0
      ? {}
      : {
          toolCalls: toolCalls?.map(({ id, name, arguments: args }) => ({
            id,
            name,
            arguments: args,
          })),
        }),
  };
}

/** Conflicting successful reasoning for an identical payload is ambiguous and refused. */
function conflicts(
  previous: RetainedReasoning | undefined,
  reasoning: string,
): previous is RetainedReasoning {
  return (
    previous !== undefined && (previous.ambiguous === true || previous.reasoning !== reasoning)
  );
}

type HistoryMode = "required-with-tools" | "current-turn";

type HistoryState =
  | "restored"
  | "retained"
  | "unavailable"
  | "capacity-exceeded"
  /** The current turn's reasoning, for this instance. */
  | "learned"
  /** The reasoning of earlier turns: handed to `demands`, or held by this instance only. */
  | "learned-kept"
  | "learned-until-restart"
  | "unlearned"
  | "folded";

// The behaviour a deployment gets: what its provider entry says, which always wins, else what Keiko
// learned from the deployment's own rejections (#4351), else none.
function historyModeOf(
  provider: ModelProviderConfig,
  learned: ReadonlySet<string>,
  demands: ReasoningDemandStore,
  correlationId: string | undefined,
): HistoryMode | undefined {
  if (provider.reasoningHistory !== undefined) return provider.reasoningHistory;
  if (provider.reasoningContinuation !== undefined) return undefined;
  const deployment = toolCallingConfigurationFingerprint(provider);
  if (demands.has(deployment, correlationId)) return "required-with-tools";
  return learned.has(deployment) ? "current-turn" : undefined;
}

function demandsInMemory(): ReasoningDemandStore {
  const deployments = new Set<string>();
  return {
    has: (deployment) => deployments.has(deployment),
    add: (deployment): void => {
      deployments.add(deployment);
    },
    delete: (deployment): void => {
      deployments.delete(deployment);
    },
  };
}

function sent(
  retained: RetainedReasoning,
  request: GatewayCallRequest,
  provider: ModelProviderConfig,
): string {
  return redactContent(
    retained.reasoning,
    request.contentRedaction === "preserve" ? "preserve" : "redact",
    [provider.apiKey],
  );
}

function needsHistory(request: GatewayCallRequest, mode: HistoryMode | undefined): boolean {
  return mode !== undefined && request.toolCatalog !== undefined;
}

function needsMessage(
  request: GatewayCallRequest,
  mode: HistoryMode,
  message: ChatMessage,
  index: number,
): boolean {
  if (message.role !== "assistant") return false;
  if (mode !== "current-turn") return true;
  return !request.messages.slice(index + 1).some((entry) => entry.role === "user");
}

/** Context fitting may elide old tool results. Match the user and exact completed assistant. */
function historyKey(
  request: GatewayCallRequest,
  provider: ModelProviderConfig,
  messages: readonly ChatMessage[],
  end: number,
): string {
  let start = end;
  while (start > 0 && messages[start]?.role !== "user") start--;
  const user = messages[start];
  const assistant = messages[end];
  return sha256Hex(
    canonicalise([
      request.reasoningScope,
      toolCallingConfigurationFingerprint(provider),
      user?.role === "user" ? withoutReasoning(user) : null,
      assistant === undefined ? null : withoutReasoning(assistant),
    ]),
  );
}

function turnKey(
  request: GatewayCallRequest,
  provider: ModelProviderConfig,
  user: ChatMessage | undefined,
): string {
  return sha256Hex(
    canonicalise([
      request.reasoningScope,
      toolCallingConfigurationFingerprint(provider),
      user === undefined ? null : withoutReasoning(user),
    ]),
  );
}

function callKey(request: GatewayCallRequest, provider: ModelProviderConfig, id: string): string {
  return sha256Hex(
    canonicalise([request.reasoningScope, toolCallingConfigurationFingerprint(provider), id]),
  );
}

function sameCalls(candidate: ChatMessage, retained: ChatMessage): boolean {
  const expected = withoutReasoning(retained).toolCalls ?? [];
  return (withoutReasoning(candidate).toolCalls ?? []).every((call) =>
    expected.some((saved) => canonicalise(saved) === canonicalise(call)),
  );
}

function addAssistantCalls(
  message: ChatMessage,
  assistant: ChatMessage,
  calls: Set<string>,
): boolean {
  if (!sameCalls(message, assistant)) return false;
  if (message.content !== "" && message.content !== assistant.content) return false;
  for (const call of message.toolCalls ?? []) {
    if (calls.has(call.id)) return false;
    calls.add(call.id);
  }
  return true;
}

function addGroupMessage(
  message: ChatMessage,
  assistant: ChatMessage,
  calls: Set<string>,
  results: Map<string, ChatMessage>,
): boolean {
  if (message.role === "assistant") return addAssistantCalls(message, assistant, calls);
  if (message.role !== "tool" || message.toolCallId === undefined) return false;
  if (!calls.has(message.toolCallId) || results.has(message.toolCallId)) return false;
  results.set(message.toolCallId, message);
  return true;
}

/** Chat's durable tool transcript contains individual pairs. Reconstruct only an exact saved group. */
function restoreToolGroup(
  messages: readonly ChatMessage[],
  start: number,
  assistant: ChatMessage,
): { readonly messages: readonly ChatMessage[]; readonly end: number } | undefined {
  const expected = new Set(assistant.toolCalls?.map((call) => call.id));
  const calls = new Set<string>();
  const results = new Map<string, ChatMessage>();
  for (let index = start; index < messages.length; index++) {
    const message = messages[index];
    if (message === undefined || !addGroupMessage(message, assistant, calls, results))
      return undefined;
    if (results.size === expected.size) {
      const ordered = (assistant.toolCalls ?? []).flatMap((call) => {
        const result = results.get(call.id);
        return result === undefined ? [] : [result];
      });
      return { messages: [assistant, ...ordered], end: index };
    }
  }
  return undefined;
}

function completedAssistant(response: NormalizedResponse): ChatMessage {
  return withoutReasoning({
    role: "assistant",
    content: response.content,
    toolCalls: response.toolCalls,
  });
}

function completedForRetention(request: GatewayCallRequest, response: NormalizedResponse): boolean {
  return (
    request.reasoningScope !== undefined &&
    request.cancellationSignal?.aborted !== true &&
    (response.finishReason === "stop" || response.finishReason === "tool_calls")
  );
}

// No setting and nothing learned (#4351): a tool-calling response that carried reasoning is kept for
// this turn only, so that a provider which rejects the next round for want of it can be answered
// once. Nothing else is kept for such a deployment. The gateway ends the turn on a final answer, a
// failed or a cancelled call (`endTurn`). A turn that ends outside the gateway (a Chat round cap, a
// tool error with no further model call) makes no further request, so its entries go when a request
// with tools to the same deployment carries that turn as history (`endCarriedTurns`). Otherwise they are
// no longer used once REASONING_HISTORY_OPEN_TURN_MS and the idle time are over and go with the next
// cleanup (`prune`, which has no timer), by the entry and byte caps, or with the gateway; they are
// never persisted.
function keptForCurrentTurn(request: GatewayCallRequest, response: NormalizedResponse): boolean {
  return (
    request.toolCatalog !== undefined &&
    response.finishReason === "tool_calls" &&
    response.toolCalls.length > 0 &&
    (response.reasoning ?? "").trim().length > 0
  );
}

function retainable(
  request: GatewayCallRequest,
  mode: HistoryMode | undefined,
  response: NormalizedResponse,
): boolean {
  return (
    completedForRetention(request, response) &&
    (mode !== undefined || keptForCurrentTurn(request, response))
  );
}

/** Bounded protocol state only: completed responses, scoped to a caller-owned session and model.
 * Runtime-echoed reasoning is never trusted. No reasoning reaches disk, logs or exports; `demands` may
 * keep on disk which deployment wants its reasoning back. No model-name heuristics. */
export class GatewayReasoningHistory {
  private parent: GatewayReasoningHistory | undefined;
  private readonly entries = new Map<string, RetainedReasoning>();
  private readonly calls = new Map<string, Set<string>>();
  // Deployments that rejected a continuation for want of their reasoning and accepted it restored
  // (#4351): a content-free fact bound to this instance, so to the configuration generation. A
  // demand for EARLIER turns' reasoning is kept by `demands` instead.
  private readonly learned = new Set<string>();
  // A demand the rejection did not name: honoured by this instance, never written to `demands`.
  private readonly assumed = new Set<string>();
  // Deployments that completed an actual model call through this gateway generation (#4351): the
  // content-free fact the passive context-window probe is gated on. Same lifecycle as `learned`.
  private readonly served = new Set<string>();
  private bytes = 0;
  // Deployments that have sent reasoning through this generation: only for them, or where the
  // rejection names reasoning, is a rejected request worth repeating as text.
  private readonly reasoned = new Set<string>();
  // The turns still running, with the time of their last tool request; their reasoning does not expire
  // while they wait. A scope can hold several: a title, a compaction or a subagent calls beside it.
  private readonly openTurns = new Map<string, number>();
  // A folded request's original messages: keys are always taken from the original conversation.
  private readonly origins = new WeakMap<readonly ChatMessage[], readonly ChatMessage[]>();

  constructor(
    private readonly log: ModelGatewayLogSink,
    private readonly now: () => number,
    private readonly demands: ReasoningDemandStore = demandsInMemory(),
  ) {}

  private modeOf(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
  ): ReturnType<typeof historyModeOf> {
    if (this.assumed.has(toolCallingConfigurationFingerprint(provider)))
      return "required-with-tools";
    return historyModeOf(provider, this.learned, this.demands, request.logContext?.correlationId);
  }

  prepare(request: GatewayCallRequest, provider: ModelProviderConfig): GatewayCallRequest {
    const root = this.root();
    if (root !== this) return root.prepare(request, provider);
    const mode = this.modeOf(request, provider);
    if (mode === undefined) this.endCarriedTurns(request, provider);
    if (mode === undefined || !needsHistory(request, mode))
      return { ...request, messages: request.messages.map(withoutReasoning) };
    this.prune();
    return this.restored(request, provider, mode);
  }

  /**
   * Whether a rejected continuation can be answered once with the current turn's reasoning (#4351):
   * the deployment has no setting and nothing learned, and every assistant message of the current turn
   * has its own retained, unambiguous reasoning. Missing or ambiguous state is a no.
   */
  canRestoreCurrentTurn(request: GatewayCallRequest, provider: ModelProviderConfig): boolean {
    const root = this.root();
    if (root !== this) return root.canRestoreCurrentTurn(request, provider);
    if (this.modeOf(request, provider) !== undefined) return false;
    if (request.toolCatalog === undefined || request.reasoningScope === undefined) return false;
    this.prune();
    const restored = this.restore(request, provider, "current-turn");
    return restored.cut === 0 && restored.count > 0;
  }

  /** The request with the current turn's reasoning restored; the caller checked `canRestoreCurrentTurn`. */
  restoreCurrentTurn(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
  ): GatewayCallRequest {
    const root = this.root();
    if (root !== this) return root.restoreCurrentTurn(request, provider);
    return this.restored(request, provider, "current-turn");
  }

  /** The retry with the restored reasoning succeeded: this deployment wants it back (#4351). */
  learn(request: GatewayCallRequest, provider: ModelProviderConfig): void {
    const root = this.root();
    if (root !== this) {
      root.learn(request, provider);
      return;
    }
    this.learned.add(toolCallingConfigurationFingerprint(provider));
    this.record(request, "learned", 0, 0);
  }

  /**
   * Whether a rejected continuation that carried a LEARNED deployment's reasoning can be answered
   * once without it (#4351): the deployment has no setting, Keiko learned it wants reasoning back,
   * and the request really carries some. Anything else is a no.
   */
  canWithholdCurrentTurn(request: GatewayCallRequest, provider: ModelProviderConfig): boolean {
    const root = this.root();
    if (root !== this) return root.canWithholdCurrentTurn(request, provider);
    return (
      provider.reasoningHistory === undefined &&
      root.modeOf(request, provider) !== undefined &&
      request.toolCatalog !== undefined &&
      request.messages.some(
        (message) => message.role === "assistant" && message.reasoningContent !== undefined,
      )
    );
  }

  /** The request without any reasoning, as it goes to a deployment that does not take it back. */
  withholdReasoning(request: GatewayCallRequest): GatewayCallRequest {
    return { ...request, messages: request.messages.map(withoutReasoning) };
  }

  /** The retry without reasoning succeeded: the deployment no longer wants it (#4351). */
  unlearn(request: GatewayCallRequest, provider: ModelProviderConfig): void {
    const root = this.root();
    if (root !== this) {
      root.unlearn(request, provider);
      return;
    }
    const deployment = toolCallingConfigurationFingerprint(provider);
    const assumed = this.assumed.delete(deployment);
    const correlationId = request.logContext?.correlationId;
    const demanded = this.demands.has(deployment, correlationId) || assumed;
    this.demands.delete(deployment, correlationId);
    if (this.learned.delete(deployment) || demanded) this.record(request, "unlearned", 0, 0);
  }

  /**
   * Whether a rejected request can go on with its earlier steps told as text: nothing in it carries
   * reasoning, and it holds assistant messages the provider may have judged for lacking it.
   */
  canFold(request: GatewayCallRequest, provider: ModelProviderConfig, rejection: Error): boolean {
    return (
      (this.root().reasoned.has(toolCallingConfigurationFingerprint(provider)) ||
        namesReasoning(rejection)) &&
      provider.reasoningHistory === undefined &&
      provider.reasoningContinuation === undefined &&
      request.toolCatalog !== undefined &&
      request.messages.some((message) => message.role === "assistant") &&
      !request.messages.some((message) => message.reasoningContent !== undefined)
    );
  }

  fold(request: GatewayCallRequest): GatewayCallRequest {
    const root = this.root();
    if (root !== this) return root.fold(request);
    const messages = foldHistory(request.messages, request.messages.length);
    this.origins.set(messages, request.messages);
    this.record(request, "folded", request.messages.length, 0);
    return { ...request, messages };
  }

  /**
   * The folded retry succeeded. Where only earlier turns could have been the cause, the deployment
   * demands their reasoning too. It is remembered beyond a restart where the rejection names
   * reasoning, and otherwise for this instance only.
   */
  learnDemand(request: GatewayCallRequest, provider: ModelProviderConfig, rejection: Error): void {
    const root = this.root();
    if (root !== this) {
      root.learnDemand(request, provider, rejection);
      return;
    }
    // Folding also cures unrelated rejections; only one that names reasoning is persisted.
    if (!atStartOfLaterTurn(request.messages)) return;
    const deployment = toolCallingConfigurationFingerprint(provider);
    const kept = namesReasoning(rejection);
    if (kept) this.demands.add(deployment, request.logContext?.correlationId);
    else this.assumed.add(deployment);
    this.record(request, kept ? "learned-kept" : "learned-until-restart", 0, 0);
  }

  /**
   * The turn of this request has ENDED (a final answer, a failure or a cancellation): whatever was
   * kept for that turn alone is dropped (#4351). Deployments with a setting or learned keep their
   * own, longer-lived state; its idle time starts now.
   */
  endTurn(request: GatewayCallRequest, provider: ModelProviderConfig): void {
    const root = this.root();
    if (root !== this) {
      root.endTurn(request, provider);
      return;
    }
    const current = this.currentTurnOnly(request, provider);
    if (current === undefined) return;
    this.openTurns.delete(current.turn);
    for (const [key, entry] of this.entries) {
      if (entry.owner?.scope !== current.scope || entry.owner.turn !== current.turn) continue;
      // The idle time starts when the turn ends, not when this entry was written.
      if (entry.turnOnly === undefined) entry.expiresAt = this.now() + REASONING_HISTORY_TTL_MS;
      else this.remove(key);
    }
  }

  /** A call to this deployment completed through this gateway generation. */
  noteServed(provider: ModelProviderConfig): void {
    this.root().served.add(toolCallingConfigurationFingerprint(provider));
  }

  /** Whether a call to this deployment ever completed through this gateway generation. */
  hasServed(provider: ModelProviderConfig): boolean {
    return this.root().served.has(toolCallingConfigurationFingerprint(provider));
  }

  /** Whether Keiko learned that this deployment returns its reasoning on tool turns. */
  isLearned(provider: ModelProviderConfig, correlationId?: string): boolean {
    const deployment = toolCallingConfigurationFingerprint(provider);
    const root = this.root();
    return (
      root.learned.has(deployment) ||
      root.demands.has(deployment, correlationId) ||
      root.assumed.has(deployment)
    );
  }

  // The request with all required reasoning restored; where some is gone, with the steps up to the
  // last gap told as text.
  private restored(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    mode: HistoryMode,
  ): GatewayCallRequest {
    const { messages, cut, count, bytes } = this.restore(request, provider, mode);
    if (cut === 0) {
      this.record(request, "restored", count, bytes);
      return { ...request, messages };
    }
    const folded = foldHistory(messages, cut);
    this.origins.set(folded, request.messages);
    this.record(request, "folded", cut, bytes);
    return { ...request, messages: folded };
  }

  private restore(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    mode: HistoryMode,
  ): { messages: ChatMessage[]; cut: number; count: number; bytes: number } {
    const messages = this.restoreGroups(request, provider);
    let cut = 0;
    let count = 0;
    let bytes = 0;
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index];
      if (message === undefined || !needsMessage({ ...request, messages }, mode, message, index))
        continue;
      const retained = this.retainedFor(request, provider, messages, index);
      if (retained === undefined) {
        // What stands before the gap goes as text, so its reasoning is not sent.
        cut = endOfStep(messages, index);
        count = 0;
        bytes = 0;
        continue;
      }
      messages[index] = { ...message, reasoningContent: sent(retained, request, provider) };
      count++;
      bytes += Buffer.byteLength(retained.reasoning, "utf8");
    }
    return { messages, cut, count, bytes };
  }

  private retainedFor(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    messages: readonly ChatMessage[],
    index: number,
  ): RetainedReasoning | undefined {
    if (request.reasoningScope === undefined) return undefined;
    const key = historyKey(request, provider, messages, index);
    const retained = this.entries.get(key);
    if (retained === undefined || retained.ambiguous === true) return undefined;
    retained.expiresAt = this.now() + REASONING_HISTORY_TTL_MS;
    this.entries.delete(key);
    this.entries.set(key, retained);
    return retained;
  }

  remember(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    response: NormalizedResponse,
  ): void {
    const root = this.root();
    if (root !== this) {
      root.remember(request, provider, response);
      return;
    }
    const mode = this.modeOf(request, provider);
    this.noteResponse(request, provider, response);
    if (!retainable(request, mode, response)) return;
    const message = completedAssistant(response);
    const messages = [...this.original(request), message];
    const key = historyKey(request, provider, messages, messages.length - 1);
    const reasoning = redactContent(
      response.reasoning ?? "",
      request.contentRedaction === "preserve" ? "preserve" : "redact",
      [provider.apiKey],
    );
    const assistant = withoutReasoning(message);
    const bytes =
      Buffer.byteLength(reasoning, "utf8") + Buffer.byteLength(canonicalise(assistant), "utf8");
    this.prune();
    const turnOnly = this.turnOnlyFor(request, provider, mode);
    const owner = this.currentTurnOnly(request, provider);
    const previous = this.entries.get(key);
    if (conflicts(previous, reasoning)) {
      previous.ambiguous = true;
      this.record(request, "unavailable", 1, 0);
      return;
    }
    const callKeys = (assistant.toolCalls ?? []).map((call) => callKey(request, provider, call.id));
    const entry: RetainedReasoning = {
      reasoning,
      assistant,
      callKeys,
      bytes,
      expiresAt: this.now() + REASONING_HISTORY_TTL_MS,
      ...(owner === undefined ? {} : { owner }),
      ...(turnOnly === undefined ? {} : { turnOnly }),
    };
    const state = this.retain(key, entry);
    this.record(request, state, 1, Buffer.byteLength(reasoning, "utf8"));
  }

  private original(request: GatewayCallRequest): readonly ChatMessage[] {
    return this.origins.get(request.messages) ?? request.messages;
  }

  private noteResponse(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    response: NormalizedResponse,
  ): void {
    this.noteOpenTurn(request, provider, response);
    if ((response.reasoning ?? "") !== "")
      this.reasoned.add(toolCallingConfigurationFingerprint(provider));
  }

  /** A response that asks for tools leaves its turn open. */
  private noteOpenTurn(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    response: NormalizedResponse,
  ): void {
    const current = this.currentTurnOnly(request, provider);
    if (current === undefined) return;
    if (response.finishReason !== "tool_calls") this.openTurns.delete(current.turn);
    else this.openTurn(current);
  }

  private openTurn(current: TurnIdentity): void {
    this.openTurns.delete(current.turn);
    this.openTurns.set(current.turn, this.now());
    const [oldest] = this.openTurns.keys();
    if (this.openTurns.size > REASONING_HISTORY_MAX_ENTRIES && oldest !== undefined)
      this.openTurns.delete(oldest);
  }

  /** The turn an unconfigured deployment's reasoning is kept for. */
  private turnOnlyFor(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    mode: HistoryMode | undefined,
  ): { readonly scope: string; readonly turn: string } | undefined {
    return mode === undefined ? this.currentTurnOnly(request, provider) : undefined;
  }

  /** The scope and the running turn of a request: the turn's own user message, not an image of a step. */
  private currentTurnOnly(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
  ): { readonly scope: string; readonly turn: string } | undefined {
    if (request.reasoningScope === undefined) return undefined;
    const messages = this.original(request);
    return {
      scope: request.reasoningScope,
      turn: turnKey(request, provider, messages[requestIndex(messages)]),
    };
  }

  /**
   * A request that carries a turn as history ends that turn: what was kept for it alone is dropped. A
   * title, a compaction or a subagent call beside a waiting turn is no later turn of its conversation:
   * it offers no tools or carries nothing of that turn, whose reasoning stays.
   */
  private endCarriedTurns(request: GatewayCallRequest, provider: ModelProviderConfig): void {
    const current = this.currentTurnOnly(request, provider);
    if (current === undefined) return;
    const others = Array.from(this.entries.values()).filter(
      ({ turnOnly }) => turnOnly?.scope === current.scope && turnOnly.turn !== current.turn,
    );
    if (others.length === 0) return;
    const carried = this.carriedTurns(request, provider);
    const ended = new Set(
      others
        .filter(({ turnOnly, callKeys }) => {
          if (turnOnly === undefined || !this.turnStillOpen(turnOnly)) return true;
          return carried.has(turnOnly.turn) || callKeys.some((key) => carried.has(key));
        })
        .map(({ turnOnly }) => turnOnly?.turn),
    );
    for (const [key, entry] of this.entries)
      if (entry.turnOnly !== undefined && ended.has(entry.turnOnly.turn)) this.remove(key);
    for (const turn of ended) if (turn !== undefined) this.openTurns.delete(turn);
  }

  /** The turns before the running one that a request with tools carries, by user message and call. */
  private carriedTurns(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
  ): ReadonlySet<string> {
    if (request.toolCatalog === undefined) return new Set();
    const messages = this.original(request);
    const earlier = messages.slice(0, Math.max(requestIndex(messages), 0));
    return new Set(
      earlier.flatMap((message) =>
        message.role === "user"
          ? [turnKey(request, provider, message)]
          : (message.toolCalls ?? []).map((call) => callKey(request, provider, call.id)),
      ),
    );
  }

  private retain(key: string, entry: RetainedReasoning): "retained" | "capacity-exceeded" {
    const { bytes, callKeys } = entry;
    this.remove(key);
    if (bytes > REASONING_HISTORY_MAX_BYTES) {
      return "capacity-exceeded";
    }
    while (
      this.entries.size >= REASONING_HISTORY_MAX_ENTRIES ||
      this.bytes + bytes > REASONING_HISTORY_MAX_BYTES
    ) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
    this.entries.set(key, entry);
    for (const call of callKeys) {
      const keys = this.calls.get(call) ?? new Set<string>();
      keys.add(key);
      this.calls.set(call, keys);
    }
    this.bytes += bytes;
    return "retained";
  }

  /** Join same-generation refinements, including existing instances and their in-flight writers. */
  join(source: GatewayReasoningHistory): void {
    const target = this.root();
    const other = source.root();
    if (target === other) return;
    target.prune();
    other.prune();
    for (const [key, entry] of other.entries) target.mergeEntry(key, entry);
    for (const deployment of other.learned) target.learned.add(deployment);
    for (const deployment of other.served) target.served.add(deployment);
    for (const deployment of other.reasoned) target.reasoned.add(deployment);
    for (const deployment of other.assumed) target.assumed.add(deployment);
    for (const [turn, since] of other.openTurns)
      target.openTurns.set(turn, Math.max(since, target.openTurns.get(turn) ?? since));
    other.entries.clear();
    other.calls.clear();
    other.bytes = 0;
    other.parent = target;
  }

  private root(): GatewayReasoningHistory {
    if (this.parent === undefined) return this;
    this.parent = this.parent.root();
    return this.parent;
  }

  private mergeEntry(key: string, entry: RetainedReasoning): void {
    const previous = this.entries.get(key);
    if (previous !== undefined) {
      if (
        previous.ambiguous === true ||
        entry.ambiguous === true ||
        previous.reasoning !== entry.reasoning
      )
        previous.ambiguous = true;
      previous.expiresAt = Math.max(previous.expiresAt, entry.expiresAt);
    } else this.retain(key, entry);
  }

  private restoreGroups(request: GatewayCallRequest, provider: ModelProviderConfig): ChatMessage[] {
    const messages: ChatMessage[] = [];
    let index = 0;
    while (index < request.messages.length) {
      const message = request.messages[index];
      if (message === undefined) {
        index++;
        continue;
      }
      const group = this.restoreGroup(request, provider, index, message);
      if (group === undefined) {
        messages.push(withoutReasoning(message));
        index++;
      } else {
        messages.push(...group.messages);
        index = group.end + 1;
      }
    }
    return messages;
  }

  private restoreGroup(
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    index: number,
    message: ChatMessage,
  ): ReturnType<typeof restoreToolGroup> {
    const first = message.role === "assistant" ? message.toolCalls?.[0]?.id : undefined;
    if (first === undefined) return undefined;
    let restored: ReturnType<typeof restoreToolGroup>;
    for (const key of this.calls.get(callKey(request, provider, first)) ?? []) {
      const group = this.candidateGroup(key, request, provider, index);
      if (group === undefined) continue;
      if (restored !== undefined) return undefined;
      restored = group;
    }
    return restored;
  }

  private candidateGroup(
    key: string,
    request: GatewayCallRequest,
    provider: ModelProviderConfig,
    index: number,
  ): ReturnType<typeof restoreToolGroup> {
    const retained = this.entries.get(key);
    if (retained === undefined || retained.ambiguous === true) return undefined;
    const prefix = [...request.messages.slice(0, index), retained.assistant];
    if (key !== historyKey(request, provider, prefix, index)) return undefined;
    return restoreToolGroup(request.messages, index, retained.assistant);
  }

  private prune(): void {
    for (const [key, retained] of this.entries) {
      if (retained.expiresAt > this.now()) continue;
      if (!this.turnStillOpen(retained.owner)) this.remove(key);
    }
  }

  private turnStillOpen(owner: TurnIdentity | undefined): boolean {
    if (owner === undefined) return false;
    const since = this.openTurns.get(owner.turn);
    return since !== undefined && since + REASONING_HISTORY_OPEN_TURN_MS > this.now();
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    for (const call of entry?.callKeys ?? []) {
      const keys = this.calls.get(call);
      keys?.delete(key);
      if (keys?.size === 0) this.calls.delete(call);
    }
    this.bytes -= entry?.bytes ?? 0;
    this.entries.delete(key);
  }

  private record(
    request: GatewayCallRequest,
    state: HistoryState,
    messageCount: number,
    reasoningBytes: number,
  ): void {
    this.log.write(
      activityLogEvent(
        HISTORY_OPERATION,
        {
          correlationId: request.logContext?.correlationId ?? ACTIVITY_LOG_UNKNOWN_CORRELATION_ID,
        },
        { state, messageCount, reasoningBytes, completeness: "complete", loss: "none" },
      ),
    );
  }
}
