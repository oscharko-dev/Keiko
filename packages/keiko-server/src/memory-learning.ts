// #4213: Keiko learns from natural conversation later, in passes, instead of after every message.
// A pass starts after a period without Chat activity, when the person opens another Chat, and at
// the next start for anything left over. It never starts while an answer runs, and new foreground
// Chat work cancels it; the provider request is aborted with it. Each Chat keeps only how far it
// has been learned: the text stays in the Chat's own messages, and a turn written while memory was
// off carries no mark and is never learned.

import {
  contextWithMessageSurface,
  requestMemorySurface,
  storedMemorySurface,
} from "./memory-source-surface.js";
import { randomUUID } from "node:crypto";
import type { ConversationId, ProjectId, WorkspaceId } from "@oscharko-dev/keiko-contracts/memory";
import type {
  ConversationMemoryRequestWire,
  GroundedAnswer,
} from "@oscharko-dev/keiko-contracts/bff-wire";

import type { UiHandlerDeps } from "./deps.js";
import type { UiStore } from "./store/index.js";
import type {
  ChatMemoryLearningStore,
  MemoryLearningMark,
  MemoryLearningPosition,
  PendingLearningChat,
  PendingLearningMessage,
} from "./store/chatMemoryLearning.js";
import { chatForegroundActive, onChatForegroundChange } from "./chat-turn-serializer.js";
import {
  LOCAL_CONVERSATION_MEMORY_USER_ID,
  type ConversationMemoryRuntimeContext,
} from "./memory-conversation-context.js";
import {
  askLearningWindow,
  learnStoredTurn,
  mayLearnInWindow,
  type StoredLearningTurn,
  type StoredTurnLearning,
  type StoredWindowTurn,
} from "./memory-salience.js";
import { memoryLearningState, memoryTurnMayBeNoted } from "./memory-enablement.js";
import {
  erasedByLaterForget,
  replayPendingForget,
  type PendingForgetInput,
} from "./memory-learning-forget.js";
import {
  explicitStatementKind,
  MAX_WINDOW_TEXT_CHARS,
  MAX_WINDOW_TURNS,
  windowTextChars,
  type LearnedItem,
  type SalienceWindowAnswer,
} from "@oscharko-dev/keiko-memory-capture";
import {
  emptyLearningPassTally,
  logLearningPassSettled,
  logLearningPassStarted,
  type LearningPassTally,
  type MemoryLearningPassOutcome,
  type MemoryLearningTrigger,
} from "./memory-learning-log.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";

const IDLE_MS_ENV = "KEIKO_MEMORY_LEARNING_IDLE_MS";
// Measured, not guessed: see docs/memory/memoria-viva-learning-passes.md. Between 15 and 60 seconds
// the share of passes the next message cancels stays the same; the shortest pause learns most turns
// before the person writes again.
export const DEFAULT_MEMORY_LEARNING_IDLE_MS = 15_000;
const MAX_IDLE_MS = 3_600_000;
// Bounds per pass; the remainder is learned by the next pass. They bound work, not text size, so a
// model with a larger window learns the same turns.
const MAX_CHATS_PER_PASS = 8;
const MAX_TURNS_PER_CHAT_PASS = 16;
const PENDING_PAGE = 64;
const CONTINUATION_DELAY_MS = 1_000;
// Opening Chats in quick succession, or reading one again, starts one pass, not one per read.
const CHAT_CHANGE_DELAY_MS = 1_000;
const STARTUP_DELAY_MS = 5_000;
const FIRST_RETRY_MS = 60_000;
const MAX_RETRY_MS = 1_800_000;
// A turn that keeps failing for a reason other than the model is learned no more after this many
// attempts, so one broken turn cannot hold back the rest of its Chat.
const DEFAULT_MAX_FAILED_PASSES = 3;

function failedPassLimit(deps: UiHandlerDeps): number {
  const value = Number(deps.env.KEIKO_MEMORY_LEARNING_MAX_FAILED_PASSES);
  return Number.isSafeInteger(value) && value > 0 ? value : DEFAULT_MAX_FAILED_PASSES;
}

interface LearningTurn {
  readonly user: PendingLearningMessage;
  readonly assistantText: string;
  /** The turn's correlation: its first answer's id, which the turn's other evidence carries. */
  readonly correlationId: string;
  readonly end: MemoryLearningPosition;
}

interface TurnPlan {
  /** Rows before the first person's message, which nothing is learned from. */
  readonly leadingEnd?: MemoryLearningPosition | undefined;
  readonly turns: readonly LearningTurn[];
}

// A person's message and the answers after it, up to their next message.
function turnAt(
  user: PendingLearningMessage,
  rows: readonly PendingLearningMessage[],
  index: number,
): {
  readonly turn: Omit<LearningTurn, "end"> & { readonly answered: boolean };
  readonly next: number;
} {
  const following = rows.slice(index + 1);
  const span = following.findIndex((row) => row.role === "user");
  const body = span === -1 ? following : following.slice(0, span);
  const answers = body.filter((row) => row.role === "assistant");
  return {
    turn: {
      user,
      assistantText: answers.map((row) => row.content).join("\n\n"),
      correlationId: answers[0]?.id ?? user.id,
      answered: answers.length > 0,
    },
    next: index + 1 + body.length,
  };
}

// A pass never runs while a Chat turn is in flight, so every stored turn is complete, answered or
// not: an answer that failed or was removed leaves the person's words to learn. Only the last turn
// of a full page may continue on the next page; it waits for that page, unless the page holds nothing
// else, so an oversized turn cannot hold the Chat back.
export function planLearningTurns(
  rows: readonly PendingLearningMessage[],
  pageFull: boolean,
): TurnPlan {
  const firstUser = rows.findIndex((row) => row.role === "user");
  const leading = firstUser === -1 ? rows : rows.slice(0, firstUser);
  const leadingEnd = leading.at(-1)?.position;
  const turns: LearningTurn[] = [];
  let index = firstUser === -1 ? rows.length : firstUser;
  for (let user = rows[index]; user !== undefined; user = rows[index]) {
    const { turn, next } = turnAt(user, rows, index);
    const complete = next < rows.length || !pageFull || index === firstUser;
    const last = rows[next - 1];
    if (!complete || last === undefined) break;
    turns.push({
      user: turn.user,
      assistantText: turn.assistantText,
      correlationId: turn.correlationId,
      end: last.position,
    });
    index = next;
  }
  return { leadingEnd, turns };
}

function isForgetStatement(content: string | undefined): boolean {
  return content !== undefined && explicitStatementKind(content) === "forget";
}

// Cheap first: a turn with memory on is noted; an opted-out one only when it is a Forget.
function mayBeNoted(deps: UiHandlerDeps, memoryOn: boolean, messageId: string): boolean {
  return memoryOn || isForgetStatement(deps.store.findMessageById(messageId)?.content);
}

function memoryContextOfChat(chat: {
  readonly id: string;
  readonly projectPath: string;
}): ConversationMemoryRuntimeContext {
  return {
    userId: LOCAL_CONVERSATION_MEMORY_USER_ID,
    workspaceId: chat.projectPath as WorkspaceId,
    projectId: chat.projectPath as ProjectId,
    conversationId: chat.id as ConversationId,
  };
}

function readIdleMs(deps: UiHandlerDeps): number {
  const raw = deps.env[IDLE_MS_ENV]?.trim();
  if (raw === undefined || raw.length === 0) return DEFAULT_MEMORY_LEARNING_IDLE_MS;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= MAX_IDLE_MS
    ? parsed
    : DEFAULT_MEMORY_LEARNING_IDLE_MS;
}

type SettledTurn = "done" | "learned" | "released-after-failures";
type TurnResult = ChatPassOutcome | SettledTurn;

function canAdvance(outcome: TurnResult): outcome is SettledTurn {
  return outcome === "done" || outcome === "learned" || outcome === "released-after-failures";
}

type ChatPassOutcome = "done" | "operator-parked" | "cancelled" | "unavailable";

// What waited when the pass read a Chat: its planned turns and how long the oldest had waited until
// then (#4844). A message time is written by the store but a client can set it, so the age is
// clamped to a whole number of milliseconds the log can hold.
function noteBacklog(
  tally: LearningPassTally,
  turns: readonly LearningTurn[],
  nowMs: number = Date.now(),
): void {
  tally.backlogTurnCount += turns.length;
  const oldest = turns[0]?.user.position.timestamp;
  if (oldest === undefined) return;
  const age = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.round(nowMs - oldest)));
  tally.oldestBacklogAgeMs = Math.max(tally.oldestBacklogAgeMs ?? 0, age);
}

function countMemoryOffTurn(tally: LearningPassTally): "done" {
  tally.memoryOffTurnCount += 1;
  return "done";
}

// A turn whose learning was switched off is settled. While the person's setting cannot be read,
// the turn stays pending: a fault is not their decision to switch memory off.
function memorySwitchOutcome(
  deps: UiHandlerDeps,
  turn: LearningTurn,
  tally: LearningPassTally,
): ChatPassOutcome | undefined {
  if (turn.user.learningSuppressed === true) return countMemoryOffTurn(tally);
  const state = memoryLearningState(deps);
  if (state === "on") return undefined;
  if (state === "off") return countMemoryOffTurn(tally);
  if (state === "operator-invalid") return "operator-parked";
  tally.failedTurnCount += 1;
  return "unavailable";
}

function replayLearningErasure(
  deps: UiHandlerDeps,
  input: PendingForgetInput,
  tally: LearningPassTally,
): "done" | "unavailable" | undefined {
  const forget = replayPendingForget(deps, input);
  if (forget === undefined) return undefined;
  tally.forgottenPendingCount += forget.forgotten;
  // A failed privacy-critical action stays pending until the audit and vault can commit it.
  if (forget.failed) {
    tally.failedTurnCount += 1;
    return "unavailable";
  }
  tally.skippedTurnCount += 1;
  return "done";
}

interface TurnScope {
  readonly context: ConversationMemoryRuntimeContext;
  readonly signal: AbortSignal;
  readonly tally: LearningPassTally;
  readonly passId: string;
}

// The window a Chat's turns are read in (#4844): one learner call answered for these turns, which
// each turn then learns from in Chat order. It lives for one Chat of one pass.
interface OpenWindow {
  readonly turnIds: readonly string[];
  readonly answer: SalienceWindowAnswer;
  readonly learned: Map<number, LearnedItem>;
}

interface ChatWindows {
  current?: OpenWindow;
}

// Whether a waiting turn may be read in the same learner call as the turn before it: its memory is
// on and learning, and it would reach the model on its own.
function mayJoinWindow(
  deps: UiHandlerDeps,
  turn: LearningTurn,
  stored: StoredLearningTurn,
): boolean {
  return (
    turn.user.mark !== undefined &&
    turn.user.learningSuppressed !== true &&
    mayLearnInWindow(deps, stored)
  );
}

interface RunningPass {
  readonly controller: AbortController;
  cancelledAt?: number;
}

interface PendingChatScan {
  readonly after: PendingLearningChat | undefined;
  readonly hadUnavailable: boolean;
}

/** Records that a turn was written with memory on, so a later pass learns it. */
export interface MemoryLearningMarkRequest extends MemoryLearningMark {
  readonly messageId: string;
  /** The turn's own memory request was on. A turn that opted out is noted only as an erasure. */
  readonly learning?: boolean;
}

interface CommittedMemoryTurn {
  readonly memory: Pick<ConversationMemoryRequestWire, "enabled" | "surface" | "mode"> | undefined;
  readonly sourceMessageId?: string | undefined;
  readonly attachments?: readonly unknown[];
  readonly documentContext?: readonly unknown[];
  readonly groundingKind?: GroundedAnswer["groundingKind"] | undefined;
}

/** Uses the admitted binding and committed user message to mark a turn for a later pass. */
export function markCommittedTurnForLearning(
  deps: UiHandlerDeps,
  request: CommittedMemoryTurn,
  context: ConversationMemoryRuntimeContext,
  correlationId: string,
): void {
  const { memory, sourceMessageId } = request;
  // A turn that opted out of memory is still noted when it is a Forget: the person's erasure acts
  // in every mode, and the runtime keeps it out of learning (#4698).
  if (deps.memoryVault === undefined || sourceMessageId === undefined) return;
  if (!mayBeNoted(deps, memory?.enabled === true, sourceMessageId)) return;
  const source = contextWithMessageSurface(context, deps.store, sourceMessageId);
  memoryLearningRuntime(deps).noteTurn(
    {
      messageId: sourceMessageId,
      learning: memory?.enabled === true,
      surface: memory?.surface ?? "desktop",
      mode: memory?.mode,
      sourceSurface: requestMemorySurface(request, source.sourceSurface),
    },
    correlationId,
  );
}

export class MemoryLearningRuntime {
  private readonly idleMs: number;
  private timer: NodeJS.Timeout | undefined;
  private timerTrigger: MemoryLearningTrigger = "inactivity";
  private timerParent: string | undefined;
  private timerDueAt = 0;
  // A trigger that arrived while a pass was still running; the pass runs it when it has settled.
  private missedTrigger = false;
  private running: RunningPass | undefined;
  private retryMs = FIRST_RETRY_MS;
  private operatorBacklogParked = false;
  // Keep the erasure-only page separate from the durable ordinary learning position.
  private readonly parkedErasurePages = new Map<string, MemoryLearningPosition>();
  // An active scan can be interrupted on its first page, before it has a continuation key.
  private pendingChatScan: PendingChatScan | undefined;
  // A bounded Chat pass made progress but left rows behind. Drain these healthy continuations
  // fairly after the current Chat page tour, before applying unavailable Chats' retry backoff.
  private readonly readyChats = new Set<string>();
  private retryAfterContinuations = false;
  private disposed = false;
  private openedChatId: string | undefined;
  // The last turn noted since a pass claimed the runtime; that pass learns it, so it clears it.
  private notedTurnCorrelation: string | undefined;
  private readonly unsubscribe: () => void;

  constructor(private deps: UiHandlerDeps) {
    this.idleMs = readIdleMs(deps);
    this.unsubscribe = onChatForegroundChange(deps, (active) => {
      if (active) this.cancelRunning();
      // Chat work restarts the pause; a waiting backoff is kept.
      else if (this.hasLearningStore()) this.arm("inactivity", this.pauseParent());
    });
  }

  /** The newest deps own the store and model ports; the runtime is shared per store. */
  rebind(deps: UiHandlerDeps): void {
    const wasInvalid = this.deps.memoryOperatorSwitch === "invalid";
    this.deps = deps;
    if (wasInvalid && deps.memoryOperatorSwitch !== "invalid") {
      this.operatorBacklogParked = false;
      this.parkedErasurePages.clear();
      this.arm("inactivity");
    }
  }

  /** A turn was committed: learning waits until the person has paused. */
  noteTurn(mark: MemoryLearningMarkRequest, correlationId: string): void {
    const store = this.deps.store.memoryLearning;
    if (store === undefined || this.disposed) return;
    // An unreadable setting still marks the turn: the pass learns it once the setting is readable.
    // An operator value that is not on (off, or invalid) marks nothing new for learning: the person
    // was told that memory is off for this turn. What waited before an invalid value keeps waiting.
    // A Forget is noted whatever the switch says, kept out of learning, so the pass still erases what
    // it names among the turns waiting before it (#4698).
    const { messageId, learning = true, ...source } = mark;
    const message = this.deps.store.findMessageById(messageId);
    const use = {
      learning: learning && memoryTurnMayBeNoted(this.deps),
      erasure: isForgetStatement(message?.content),
    };
    if (!use.learning && !use.erasure) return;
    if (!store.markMessage(messageId, source, use)) return;
    if (use.erasure) this.wakePendingErasure(message);
    this.notedTurnCorrelation = correlationId;
    this.arm("inactivity", correlationId);
  }

  private wakePendingErasure(message: ReturnType<UiStore["findMessageById"]>): void {
    if (message === undefined || this.deps.memoryOperatorSwitch !== "invalid") return;
    const { chatId } = message;
    this.operatorBacklogParked = false;
    this.parkedErasurePages.delete(chatId);
    // A pass already visiting the queue may have passed this Chat's older position.
    if (
      this.running !== undefined ||
      this.pendingChatScan !== undefined ||
      this.readyChats.size > 0
    ) {
      this.readyChats.add(chatId);
    }
  }

  /**
   * The person opened a Chat. Opening another one than before is a moment to learn what was said
   * in the previous one; reading the same Chat again is not.
   */
  noteChatOpened(chatId: string, correlationId: string | undefined): void {
    const previous = this.openedChatId;
    this.openedChatId = chatId;
    if (this.disposed || !this.hasLearningStore()) return;
    if (previous === undefined || previous === chatId) return;
    this.schedule(CHAT_CHANGE_DELAY_MS, "chat-change", correlationId);
  }

  /** At start, anything left over from before is learned once the server has settled. */
  start(): void {
    if (this.disposed || !this.hasLearningStore()) return;
    if (memoryLearningState(this.deps) === "off")
      this.deps.store.memoryLearning?.suppressPendingLearning();
    this.schedule(STARTUP_DELAY_MS, "startup", undefined);
  }

  /** The store has already blocked the pending marks. Interrupt the running provider call. */
  stopLearning(correlationId: string): void {
    this.cancelRunning();
    if (this.hasLearningStore()) this.arm("inactivity", correlationId);
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.cancelRunning();
    this.unsubscribe();
  }

  private hasLearningStore(): boolean {
    return this.deps.store.memoryLearning !== undefined && this.deps.memoryVault !== undefined;
  }

  // The pause after Chat work belongs to the turn it noted, else to what the waiting timer holds.
  private pauseParent(): string | undefined {
    if (this.notedTurnCorrelation !== undefined) return this.notedTurnCorrelation;
    return this.timer === undefined ? undefined : this.timerParent;
  }

  private arm(trigger: MemoryLearningTrigger, parent?: string): void {
    this.schedule(this.idleMs, trigger, parent);
  }

  // One timer holds the next pass. A new pause after Chat work restarts the wait; a waiting backoff is
  // kept, so neither a Chat change nor another trigger runs a pass against an unavailable model
  // early; otherwise the earliest due trigger wins.
  private schedule(
    delayMs: number,
    trigger: MemoryLearningTrigger,
    parent: string | undefined,
  ): void {
    if (this.operatorBacklogParked) return;
    const dueAt = performance.now() + delayMs;
    if (this.timer !== undefined && !this.replacesTimer(trigger, dueAt)) return;
    this.clearTimer();
    this.timerTrigger = trigger;
    this.timerParent = parent;
    this.timerDueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runPass(this.timerTrigger, this.timerParent);
    }, delayMs);
    this.timer.unref();
  }

  private replacesTimer(trigger: MemoryLearningTrigger, dueAt: number): boolean {
    if (this.timerTrigger === "retry") return trigger === "retry";
    return trigger === "inactivity" || dueAt < this.timerDueAt;
  }

  private clearTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private cancelRunning(): void {
    const running = this.running;
    if (running === undefined || running.controller.signal.aborted) return;
    running.cancelledAt = performance.now();
    running.controller.abort("foreground-chat-work");
  }

  /** Runs one pass now, if nothing else is running. Returns how it ended, or undefined. */
  async runPass(
    trigger: MemoryLearningTrigger,
    parent: string | undefined,
  ): Promise<MemoryLearningPassOutcome | undefined> {
    const store = this.deps.store.memoryLearning;
    if (
      this.disposed ||
      this.operatorBacklogParked ||
      store === undefined ||
      this.deps.memoryVault === undefined
    )
      return undefined;
    if (this.running !== undefined) {
      this.missedTrigger = true;
      return undefined;
    }
    // Foreground work re-arms the pass when it settles.
    if (chatForegroundActive(this.deps)) return undefined;
    const running: RunningPass = { controller: new AbortController() };
    this.running = running;
    this.notedTurnCorrelation = undefined;
    const ids = { passId: randomUUID(), parentCorrelationId: parent };
    try {
      return await this.runClaimedPass(store, running, trigger, ids);
    } finally {
      this.running = undefined;
    }
  }

  private async runClaimedPass(
    store: ChatMemoryLearningStore,
    running: RunningPass,
    trigger: MemoryLearningTrigger,
    ids: { readonly passId: string; readonly parentCorrelationId: string | undefined },
  ): Promise<MemoryLearningPassOutcome | undefined> {
    const startedAt = performance.now();
    const tally = emptyLearningPassTally(failedPassLimit(this.deps));
    let settled: { outcome: MemoryLearningPassOutcome; pendingChatCount: number };
    let nextPage: PendingLearningChat | undefined;
    try {
      const page = this.readPassChats(store, trigger);
      const { chats } = page;
      if (chats.length === 0) {
        this.finishEmptyChatPage(store, ids.passId);
        return undefined;
      }
      nextPage = page.nextPage;
      logLearningPassStarted(ids, { trigger, chatCount: chats.length });
      const outcome = await this.learnChats(
        store,
        chats,
        running.controller.signal,
        tally,
        ids.passId,
      );
      settled = {
        outcome: this.passOutcome(outcome, running),
        // Chats left without progress wait for new work instead of a continuation loop.
        pendingChatCount:
          outcome === "operator-parked" || (tally.turnCount === 0 && this.readyChats.size === 0)
            ? 0
            : store.listChatsWithPending(MAX_CHATS_PER_PASS).length,
      };
    } catch (error: unknown) {
      reportLearningPassFailure(this.deps, ids.passId, error);
      settled = { outcome: "failed", pendingChatCount: 0 };
    }
    logLearningPassSettled(ids, {
      trigger,
      ...settled,
      tally,
      durationMs: performance.now() - startedAt,
      ...(running.cancelledAt === undefined
        ? {}
        : { cancelLatencyMs: performance.now() - running.cancelledAt }),
    });
    this.afterPass(settled.outcome, settled.pendingChatCount, ids.passId, nextPage);
    return settled.outcome;
  }

  private readPassChats(
    store: ChatMemoryLearningStore,
    trigger: MemoryLearningTrigger,
  ): {
    readonly chats: readonly string[];
    readonly nextPage?: PendingLearningChat | undefined;
  } {
    // A retry must reach the failed erasure instead of considering just the Chats now ready.
    const retryingErasure = trigger === "retry" && this.parkedErasurePages.size > 0;
    if (!retryingErasure && this.pendingChatScan === undefined && this.readyChats.size > 0) {
      return { chats: this.readyChatBatch() };
    }
    const waiting = store.listPendingChats(MAX_CHATS_PER_PASS + 1, this.pendingChatScan?.after);
    if (this.pendingChatScan === undefined && waiting.length > 0) {
      this.pendingChatScan = { after: undefined, hadUnavailable: false };
    }
    return {
      chats: waiting.slice(0, MAX_CHATS_PER_PASS).map(({ chatId }) => chatId),
      nextPage:
        waiting.length > MAX_CHATS_PER_PASS ? waiting.at(MAX_CHATS_PER_PASS - 1) : undefined,
    };
  }

  private readyChatBatch(): readonly string[] {
    const chats: string[] = [];
    for (const chatId of this.readyChats) {
      chats.push(chatId);
      if (chats.length === MAX_CHATS_PER_PASS) break;
    }
    return chats;
  }

  private finishEmptyChatPage(store: ChatMemoryLearningStore, passId: string): void {
    // Other work may have cleared the remaining Chats since the prior page.
    if (this.pendingChatScan !== undefined) {
      this.afterPass("completed", store.listChatsWithPending(MAX_CHATS_PER_PASS).length, passId);
    } else {
      this.parkOperatorBacklog(this.missedTrigger);
    }
  }

  private parkOperatorBacklog(missed: boolean): boolean {
    if (
      this.deps.memoryOperatorSwitch !== "invalid" ||
      missed ||
      this.notedTurnCorrelation !== undefined
    ) {
      return false;
    }
    this.operatorBacklogParked = true;
    this.clearTimer();
    return true;
  }

  private passOutcome(outcome: ChatPassOutcome, running: RunningPass): MemoryLearningPassOutcome {
    if (running.controller.signal.aborted || outcome === "cancelled") return "cancelled";
    return outcome === "done" ? "completed" : outcome;
  }

  private afterPass(
    outcome: MemoryLearningPassOutcome,
    pendingChatCount: number,
    passId: string,
    nextPage?: PendingLearningChat,
  ): void {
    if (this.disposed) return;
    const missed = this.missedTrigger;
    this.missedTrigger = false;
    if (this.finishChatPage(outcome, nextPage)) {
      this.schedule(this.retryMs, "retry", passId);
      this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
      return;
    }
    if (
      outcome !== "cancelled" &&
      (this.pendingChatScan !== undefined || this.readyChats.size > 0)
    ) {
      this.schedule(CONTINUATION_DELAY_MS, "continuation", passId);
      return;
    }
    this.afterCompletedTour(outcome, pendingChatCount, passId, missed);
  }

  private afterCompletedTour(
    outcome: MemoryLearningPassOutcome,
    pendingChatCount: number,
    passId: string,
    missed: boolean,
  ): void {
    this.retryMs = FIRST_RETRY_MS;
    if (outcome !== "cancelled" && this.parkOperatorBacklog(missed)) return;
    if (outcome === "completed" && pendingChatCount > 0) {
      this.schedule(CONTINUATION_DELAY_MS, "continuation", passId);
    } else if (outcome === "cancelled" || missed) {
      // A cancelled pass, or a trigger that came while this one ran, resumes after the next pause.
      this.arm("inactivity", passId);
    }
  }

  private finishChatPage(
    outcome: MemoryLearningPassOutcome,
    nextPage: PendingLearningChat | undefined,
  ): boolean {
    // Keep the last completed scan key until the interrupted page has been visited in full.
    if (outcome === "cancelled") return false;
    if (outcome === "failed") {
      this.pendingChatScan = undefined;
      this.retryAfterContinuations = false;
      return true;
    }
    const hadUnavailable =
      this.retryAfterContinuations ||
      this.pendingChatScan?.hadUnavailable === true ||
      outcome === "unavailable";
    this.pendingChatScan = nextPage === undefined ? undefined : { after: nextPage, hadUnavailable };
    const hasReadyChats = this.readyChats.size > 0;
    this.retryAfterContinuations = hadUnavailable && hasReadyChats;
    return hadUnavailable && nextPage === undefined && !hasReadyChats;
  }

  // One Chat after the other: a single-slot local model serves one learning call at a time.
  private async learnChats(
    store: ChatMemoryLearningStore,
    chats: readonly string[],
    signal: AbortSignal,
    tally: LearningPassTally,
    passId: string,
  ): Promise<ChatPassOutcome> {
    const [chatId, ...rest] = chats;
    if (chatId === undefined) return "done";
    if (signal.aborted) return "cancelled";
    tally.chatCount += 1;
    const outcome = await this.learnChat(store, chatId, signal, tally, passId);
    if (outcome === "cancelled") return "cancelled";
    const remaining = await this.learnChats(store, rest, signal, tally, passId);
    if (remaining === "cancelled") return remaining;
    if (outcome === "unavailable" || remaining === "unavailable") return "unavailable";
    return outcome === "operator-parked" ? outcome : remaining;
  }

  private async learnChat(
    store: ChatMemoryLearningStore,
    chatId: string,
    signal: AbortSignal,
    tally: LearningPassTally,
    passId: string,
  ): Promise<ChatPassOutcome> {
    this.readyChats.delete(chatId);
    const chat = this.deps.store.findChatById(chatId);
    // A deleted Chat took its messages and its position with it; nothing of it is learned.
    if (chat === undefined) {
      this.parkedErasurePages.delete(chatId);
      return "done";
    }
    const scope = { context: memoryContextOfChat(chat), signal, tally, passId };
    const after = this.parkedErasurePages.get(chatId);
    return after === undefined
      ? this.learnPendingChat(store, chat, scope)
      : this.replayParkedErasures(store, chatId, after, scope);
  }

  private async learnPendingChat(
    store: ChatMemoryLearningStore,
    chat: { readonly id: string; readonly selectedModel: string },
    scope: TurnScope,
  ): Promise<ChatPassOutcome> {
    const rows = store.listPending(chat.id, PENDING_PAGE);
    const plan = planLearningTurns(rows, rows.length === PENDING_PAGE);
    if (plan.leadingEnd !== undefined) store.advance(chat.id, plan.leadingEnd);
    noteBacklog(scope.tally, plan.turns);
    const turns = plan.turns.slice(0, MAX_TURNS_PER_CHAT_PASS);
    const outcome = await this.learnTurns(store, chat, turns, scope);
    if (outcome === "operator-parked" && this.deps.memoryOperatorSwitch === "invalid") {
      const after = store.readPosition(chat.id) ?? turns[0]?.user.position;
      if (after !== undefined) return this.replayParkedErasures(store, chat.id, after, scope);
    }
    if (outcome === "done") {
      this.queueOrdinaryContinuation(store, chat.id, plan, rows.length === PENDING_PAGE);
    }
    return outcome;
  }

  private queueOrdinaryContinuation(
    store: ChatMemoryLearningStore,
    chatId: string,
    plan: TurnPlan,
    pageFull: boolean,
  ): void {
    const bounded = pageFull || plan.turns.length > MAX_TURNS_PER_CHAT_PASS;
    const advanced = plan.leadingEnd !== undefined || plan.turns.length > 0;
    if (bounded && advanced && store.hasPendingMarkedUser(chatId)) this.readyChats.add(chatId);
  }

  private replayParkedErasures(
    store: ChatMemoryLearningStore,
    chatId: string,
    after: MemoryLearningPosition,
    { context, signal, tally, passId }: TurnScope,
  ): ChatPassOutcome {
    const page = store.listPendingErasures(chatId, after, MAX_TURNS_PER_CHAT_PASS + 1);
    let cursor = after;
    for (const row of page.slice(0, MAX_TURNS_PER_CHAT_PASS)) {
      if (signal.aborted) {
        this.parkedErasurePages.set(chatId, cursor);
        return "cancelled";
      }
      tally.turnCount += 1;
      const outcome = replayLearningErasure(
        this.deps,
        {
          statement: { ...row, role: "user" },
          context,
          correlationId: passId,
        },
        tally,
      );
      if (outcome === "unavailable") {
        this.parkedErasurePages.set(chatId, cursor);
        return outcome;
      }
      cursor = row.position;
    }
    if (page.length > MAX_TURNS_PER_CHAT_PASS) {
      this.parkedErasurePages.set(chatId, cursor);
      this.readyChats.add(chatId);
    } else {
      this.parkedErasurePages.delete(chatId);
    }
    // Retain every erasure mark until ordinary learning passes it, including successful replays.
    return "operator-parked";
  }

  // Turns are learned in Chat order, and the position moves past each one only once it is learned.
  private async learnTurns(
    store: ChatMemoryLearningStore,
    chat: { readonly id: string; readonly selectedModel: string },
    turns: readonly LearningTurn[],
    scope: TurnScope,
    windows: ChatWindows = {},
  ): Promise<ChatPassOutcome> {
    const [turn, ...rest] = turns;
    if (turn === undefined) return "done";
    if (scope.signal.aborted) return "cancelled";
    const outcome = await this.learnWindowHead(turn, rest, chat.selectedModel, scope, windows);
    if (!canAdvance(outcome)) return outcome;
    this.commitTurn(store, chat.id, turn, outcome, scope.tally);
    // The siblings of a partially attributed call have already been visited in this pass.
    if (
      outcome === "released-after-failures" &&
      windows.current?.turnIds[0] === turn.user.id &&
      windows.current.turnIds.length > 1
    )
      return "unavailable";
    return this.learnTurns(store, chat, rest, scope, windows);
  }

  private commitTurn(
    store: ChatMemoryLearningStore,
    chatId: string,
    turn: LearningTurn,
    outcome: SettledTurn,
    tally: LearningPassTally,
  ): void {
    store.advance(chatId, turn.end);
    if (outcome === "learned") tally.learnedTurnCount += 1;
    if (outcome === "released-after-failures") {
      tally.releasedTurnCount += 1;
      tally.releaseOutcome = outcome;
    }
    // A failed cursor write must leave the retry budget intact across restart.
    const vault = this.deps.memoryVault;
    if (vault !== undefined && vault.learningFailureCount(turn.user.id) > 0) {
      vault.clearLearningFailures(turn.user.id);
    }
  }

  // A partial answer still owns the model call for every member. Settle each member through the
  // normal checks before retrying the opening turn, without moving any cursor in between.
  private async learnWindowHead(
    turn: LearningTurn,
    rest: readonly LearningTurn[],
    modelId: string,
    scope: TurnScope,
    windows: ChatWindows,
  ): Promise<TurnResult> {
    const outcome = await this.learnTurn(turn, rest, modelId, scope, windows);
    if (outcome !== "learned") return outcome;
    const window = windows.current;
    if (window?.turnIds[0] !== turn.user.id || window.answer.unattributedCount === 0)
      return outcome;
    for (const member of rest.slice(0, window.turnIds.length - 1)) {
      if (scope.signal.aborted) return "cancelled";
      const other = await this.learnTurn(member, [], modelId, scope, windows);
      if (other !== "done" && other !== "learned")
        return other === "released-after-failures" ? "unavailable" : other;
    }
    return this.settleFailedTurn(turn, scope.tally);
  }

  // The turn as the learner reads it, under its memory mark.
  private storedTurn(
    turn: LearningTurn,
    mark: NonNullable<PendingLearningMessage["mark"]>,
    modelId: string,
    scope: TurnScope,
  ): StoredLearningTurn {
    const { context, passId } = scope;
    return {
      request: {
        content: turn.user.content,
        sourceMessageId: turn.user.id,
        memory: { enabled: true, ...(mark.mode === undefined ? {} : { mode: mark.mode }) },
      },
      context,
      modelId,
      assistantText: turn.assistantText,
      surface: mark.surface,
      sourceSurface: mark.sourceSurface ?? storedMemorySurface(this.deps.store, mark.surface, turn),
      correlationId: turn.correlationId,
      parentCorrelationId: passId,
      sourcePosition: turn.user.position,
    };
  }

  // The turns after this one that its learner call also reads: consecutive, each one that would
  // reach the model on its own, within the window's turn and text bounds.
  private windowMembers(
    first: StoredLearningTurn,
    following: readonly LearningTurn[],
    modelId: string,
    scope: TurnScope,
  ): [StoredLearningTurn, ...StoredLearningTurn[]] {
    const members: [StoredLearningTurn, ...StoredLearningTurn[]] = [first];
    let chars = windowTextChars({
      userText: first.request.content,
      assistantText: first.assistantText,
    });
    for (const turn of following) {
      if (members.length >= MAX_WINDOW_TURNS || turn.user.mark === undefined) break;
      if (this.failuresOf(turn) > 0) break;
      const stored = this.storedTurn(turn, turn.user.mark, modelId, scope);
      chars += windowTextChars({ userText: turn.user.content, assistantText: turn.assistantText });
      if (chars > MAX_WINDOW_TEXT_CHARS || !mayJoinWindow(this.deps, turn, stored)) break;
      members.push(stored);
    }
    return members;
  }

  // The window this turn learns from: the open one that holds it, or a new one asked for now.
  private async windowFor(
    turn: LearningTurn,
    stored: StoredLearningTurn,
    following: readonly LearningTurn[],
    scope: TurnScope,
    windows: ChatWindows,
  ): Promise<StoredWindowTurn | "unavailable" | "failed" | "cancelled" | undefined> {
    if (!mayLearnInWindow(this.deps, stored)) return undefined;
    const open = windows.current;
    const index = open?.turnIds.indexOf(turn.user.id) ?? -1;
    if (open !== undefined && index !== -1) {
      return { answer: open.answer, index, learned: open.learned };
    }
    // A turn whose window failed is asked alone next: a model that cannot attribute items to turns
    // still learns it, and a turn that breaks every answer no longer holds its neighbours back.
    const members: readonly [StoredLearningTurn, ...StoredLearningTurn[]] =
      this.failuresOf(turn) > 0
        ? [stored]
        : this.windowMembers(stored, following, stored.modelId, scope);
    scope.tally.learnerCallCount += 1;
    const ask = await askLearningWindow(this.deps, members, scope.signal);
    if (ask.kind !== "asked") return ask.kind;
    const learned = new Map<number, LearnedItem>();
    windows.current = {
      turnIds: members.map((member) => member.request.sourceMessageId ?? ""),
      answer: ask.answer,
      learned,
    };
    return { answer: ask.answer, index: 0, learned };
  }

  private async learnTurn(
    turn: LearningTurn,
    following: readonly LearningTurn[],
    modelId: string,
    scope: TurnScope,
    windows: ChatWindows,
  ): Promise<TurnResult> {
    const { context, signal, tally } = scope;
    tally.turnCount += 1;
    const mark = turn.user.mark;
    if (mark === undefined) return countMemoryOffTurn(tally);
    const forget = replayLearningErasure(
      this.deps,
      {
        statement: turn.user,
        context,
        correlationId: turn.correlationId,
      },
      tally,
    );
    if (forget !== undefined) return forget;
    const switchedOff = memorySwitchOutcome(this.deps, turn, tally);
    if (switchedOff !== undefined) return switchedOff;
    if (this.failuresOf(turn) >= tally.maxFailedPasses) return "released-after-failures";
    const stored = {
      ...this.storedTurn(turn, mark, modelId, scope),
      erasedLater: erasedByLaterForget(this.deps, { context, position: turn.user.position }),
    };
    const window = await this.windowFor(turn, stored, following, scope, windows);
    if (window === "failed") return this.settleFailedTurn(turn, tally);
    if (typeof window === "string") return window;
    const learning = await learnStoredTurn(this.deps, stored, signal, window);
    return this.settleTurn(turn, learning, tally);
  }

  private settleTurn(
    turn: LearningTurn,
    learning: StoredTurnLearning,
    tally: LearningPassTally,
  ): TurnResult {
    switch (learning.outcome) {
      case "learned":
        tally.actionCount += learning.actions.length;
        return "learned";
      case "skipped":
        tally.skippedTurnCount += 1;
        return "done";
      case "cancelled":
        return "cancelled";
      case "unavailable":
        return "unavailable";
      case "failed":
        return this.settleFailedTurn(turn, tally);
    }
  }

  private failuresOf(turn: LearningTurn): number {
    const vault = this.deps.memoryVault;
    if (vault === undefined) throw new Error("Missing learning vault");
    return vault.learningFailureCount(turn.user.id);
  }

  // Erasure, operator, cancellation and gateway outcomes settle before this path.
  private settleFailedTurn(turn: LearningTurn, tally: LearningPassTally): TurnResult {
    tally.failedTurnCount += 1;
    const attempts = this.deps.memoryVault?.recordLearningFailure(turn.user.id);
    if (attempts === undefined || attempts < tally.maxFailedPasses) return "unavailable";
    return "released-after-failures";
  }
}

// A pass that failed as a whole, not one of its turns: the runtime stays usable and retries later.
function reportLearningPassFailure(deps: UiHandlerDeps, passId: string, error: unknown): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: passId,
      operation: "memory.learn.pass",
      source: "memory-learning.runPass",
      error,
      redact: (message) => String(deps.redactor(message)),
    }),
  );
}

const runtimes = new WeakMap<UiStore, MemoryLearningRuntime>();

/** The learning runtime of this store, created on first use. */
export function memoryLearningRuntime(deps: UiHandlerDeps): MemoryLearningRuntime {
  const existing = runtimes.get(deps.store);
  if (existing !== undefined) {
    existing.rebind(deps);
    return existing;
  }
  const created = new MemoryLearningRuntime(deps);
  runtimes.set(deps.store, created);
  return created;
}

export function stopPendingMemoryLearning(deps: UiHandlerDeps, correlationId: string): void {
  runtimes.get(deps.store)?.stopLearning(correlationId);
}

/** Ends the store's learning runtime, if one was created. */
export function disposeMemoryLearningRuntime(deps: Pick<UiHandlerDeps, "store">): void {
  runtimes.get(deps.store)?.dispose();
  runtimes.delete(deps.store);
}
