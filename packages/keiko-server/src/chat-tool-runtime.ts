import { unreadGitHubPodNotice } from "./github/chatSourceNotice.js";
import type { GitHubChatReviewRequest } from "./github/reviewIntent.js";
import { chatKnowledgeScopes } from "./requirement-inventory.js";
import { createKnowledgeChatToolTurn } from "./knowledge-chat-turn.js";
import {
  createConnectedFolderChatToolTurn,
  type ConnectedFolderToolSourceAdmission,
} from "./connected-folder-chat-turn.js";
import type { UiHandlerDeps } from "./deps.js";
import type { Chat, ChatMessage } from "./store/index.js";
import type { ChatToolTurnPort } from "./chat-tool-turn.js";
import type { ChatToolTurnCancelReason } from "./chat-tool-turn-ending.js";
import { createJiraChatToolTurn } from "./atlassian/jiraChatToolTurn.js";
import { createMcpChatToolTurn } from "./mcp/mcpChatToolTurn.js";
import { createChatSourcesToolTurn } from "./chat-tool-sources-turn.js";
import { createAskHumanChatTurn } from "./ask-human/chat-turn.js";
import { prepareChatAskHuman } from "./ask-human/chat-supplement.js";
import { correlationIdOrUnknown } from "./correlation.js";
import { chatTurnDeadlineSignal } from "./chat-tool-turn-deadline.js";
import { openTraceSession } from "./requirement-trace.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import {
  chatRetainsGitHubObservations,
  prepareGitHubChatSource,
  GitHubChatToolTurn,
} from "./github/chatTurn.js";
export type { ChatToolTurnPort } from "./chat-tool-turn.js";

/** Sources only the calling route can admit; a route that names none keeps its behaviour. */
export interface ChatToolTurnSources extends GitHubChatReviewRequest {
  /** The grounded route's admission of the Chat's one connected folder for the folder tool. */
  readonly connectedFolder?: ConnectedFolderToolSourceAdmission | undefined;
  /** The Chat asks Pods alone, which the route searches itself: a model without tools can answer. */
  readonly searchesKnowledge?: boolean | undefined;
  readonly onUnavailableGitHubPod?: () => void;
}

// Whether earlier GitHub content is before the model is decided from the stored history alone, so
// it also holds once the GitHub Pod was unbound and no GitHub source exists for the turn.
function scopeGitHubTurn(
  deps: UiHandlerDeps,
  message: ChatMessage,
  github: Awaited<ReturnType<typeof prepareGitHubChatSource>>,
  chat: Chat | undefined,
  sources: ChatToolTurnSources | undefined,
): UiHandlerDeps {
  if (github === undefined && chat?.githubPodBinding !== undefined) {
    sources?.onUnavailableGitHubPod?.();
  }
  const guarded = {
    ...deps,
    chatRetainsGitHubObservations:
      github?.retainsObservations ?? chatRetainsGitHubObservations(deps.store, message),
  };
  return github === undefined ? guarded : { ...guarded, chatGitHubSupplement: github };
}

/** Both normal and grounded Chat enter the same bounded orchestration before model work. */
export async function createChatToolTurn(
  deps: UiHandlerDeps,
  modelId: string,
  message: ChatMessage,
  signal: AbortSignal,
  correlationId: string | undefined,
  sources?: ChatToolTurnSources,
): Promise<ChatToolTurnPort | undefined> {
  const chat = deps.store.findChatById(message.chatId);
  const github = await prepareGitHubChatSource(
    deps,
    modelId,
    message,
    signal,
    correlationId,
    sources,
  );
  const prepared = scopeGitHubTurn(deps, message, github, chat, sources);
  const turnDeps = withChatInformation(prepared, message);
  if (chat?.jiraPodBinding === undefined) {
    const turn = await createUnboundChatToolTurn(
      turnDeps,
      modelId,
      message,
      signal,
      correlationId,
      sources,
    );
    const standalone = { ...deps, chatAskHumanSupplement: turnDeps.chatAskHumanSupplement };
    return (
      turn ??
      standaloneGitHubTurn(github, standalone, message, correlationId) ??
      createAskHumanChatTurn(prepared, modelId, message, signal, correlationId)
    );
  }
  const mcp = await deps.mcpChatCatalog?.get(
    correlationIdOrUnknown(correlationId),
    chat.mcpServers,
    signal,
  );
  return mcp === undefined
    ? createJiraChatToolTurn(turnDeps, modelId, message, signal, correlationId, (context) =>
        openTraceSession(deps, {
          chatId: context.chatId,
          userMessageId: context.userMessageId,
          correlationId: context.correlationId,
        }),
      )
    : createChatSourcesToolTurn(turnDeps, modelId, message, signal, correlationId, mcp);
}
function withChatInformation(deps: UiHandlerDeps, message: ChatMessage): UiHandlerDeps {
  const source = prepareChatAskHuman(deps, message);
  return source === undefined ? deps : { ...deps, chatAskHumanSupplement: source };
}

function standaloneGitHubTurn(
  github: Awaited<ReturnType<typeof prepareGitHubChatSource>>,
  deps: UiHandlerDeps,
  message: ChatMessage,
  correlationId: string | undefined,
): ChatToolTurnPort | undefined {
  if (github === undefined) return undefined;
  const active = github.activateStandalone({
    chatId: message.chatId,
    userMessageId: message.id,
    startedAtMs: message.timestamp,
    nowMs: Date.now(),
    correlationId: correlationIdOrUnknown(correlationId),
  });
  return active === undefined
    ? undefined
    : new GitHubChatToolTurn(active, deps, message, github.managed);
}

async function createUnboundChatToolTurn(
  deps: UiHandlerDeps,
  modelId: string,
  message: ChatMessage,
  signal: AbortSignal,
  correlationId: string | undefined,
  sources: ChatToolTurnSources | undefined,
): Promise<ChatToolTurnPort | undefined> {
  const chat = deps.store.findChatById(message.chatId);
  if (chatKnowledgeScopes(chat).length === 0) {
    // A Chat with a configured MCP catalog keeps its MCP turn; without one, a Chat connected to
    // exactly one folder gets the folder tool, and every other Chat gets no tool turn, as before.
    const mcpTurn = await createMcpChatToolTurn(deps, modelId, message, signal, correlationId);
    return (
      mcpTurn ??
      createConnectedFolderChatToolTurn(
        deps,
        modelId,
        message,
        signal,
        correlationId,
        sources?.connectedFolder,
      )
    );
  }
  const mcp = await deps.mcpChatCatalog?.get(
    correlationIdOrUnknown(correlationId),
    chat?.mcpServers,
    signal,
  );
  return mcp === undefined
    ? createKnowledgeChatToolTurn(
        deps,
        modelId,
        message,
        signal,
        correlationId,
        sources?.searchesKnowledge === true,
      )
    : createChatSourcesToolTurn(deps, modelId, message, signal, correlationId, mcp, "knowledge");
}
interface ScopedChatToolTurn {
  readonly toolTurn: ChatToolTurnPort | undefined;
  readonly deps: UiHandlerDeps;
}

export async function prepareScopedChatToolTurn(
  ...[deps, modelId, message, signal, correlationId, sources]: Parameters<typeof createChatToolTurn>
): Promise<ScopedChatToolTurn> {
  let notice: string | undefined;
  const toolTurn = await createChatToolTurn(deps, modelId, message, signal, correlationId, {
    ...sources,
    onUnavailableGitHubPod: () => {
      notice = unreadGitHubPodNotice(sources?.uiLanguage, message.content);
    },
  });
  const scoped = scopeChatToolTurn(deps, toolTurn);
  return {
    toolTurn,
    deps: notice === undefined ? scoped : { ...scoped, chatGitHubUnavailableNotice: notice },
  };
}

function scopeChatToolTurn(deps: UiHandlerDeps, turn: ChatToolTurnPort | undefined): UiHandlerDeps {
  if (turn === undefined) return deps;
  return {
    ...deps,
    chatToolTurn: turn,
    modelPortFactory: (id): ReturnType<UiHandlerDeps["modelPortFactory"]> => {
      const model = deps.modelPortFactory(id);
      return model === undefined ? undefined : turn.meter(model);
    },
  };
}

type CancellableTurn = Pick<
  ChatToolTurnPort,
  "signal" | "deadlineAtMs" | "answersAtDeadline" | "answersAfterScopeChange"
> & {
  /** Records why the turn ended without an answer of its own; runs in an abort listener, never throws. */
  readonly recordEnding?: (reason: ChatToolTurnCancelReason) => void;
  /** Whether a reason is the turn's own deadline, by identity; a port without it is told by class. */
  readonly isDeadlineReason?: (reason: unknown) => boolean;
  /** Runs once when the turn has finished: the listeners on the request signal are then removed. */
  readonly onFinished?: (listener: () => void) => void;
};

/** A turn that cannot tell its deadline by identity is told by the class of the timeout reason. */
function deadlineReason(turn: CancellableTurn, reason: unknown): boolean {
  if (turn.isDeadlineReason !== undefined) return turn.isDeadlineReason(reason);
  return reason instanceof DOMException && reason.name === "TimeoutError";
}
/** The closed body-free diagnostic for a turn state an abort listener could not read or record. */
function reportStateUnreadable(error: unknown, correlationId: string | undefined): void {
  emitServerDiagnostic(
    undefined,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "chat.tool-turn.state-unreadable",
      source: "chat-tool-runtime",
      error,
      redact: () => "server-operation-failed",
    }),
  );
}

/**
 * Runs inside an abort listener, where a throw is uncaught and ends the process, and possibly long
 * after the request settled: a turn whose state cannot be read has no answer to give. `cause` is the
 * reason of the signal that fired first for this decision.
 */
function turnAnswers(
  signal: AbortSignal,
  turn: CancellableTurn,
  cause: unknown,
  correlationId: string | undefined,
): boolean {
  try {
    const deadlineOnly = !signal.aborted && deadlineReason(turn, cause);
    return turn.answersAfterScopeChange || (deadlineOnly && turn.answersAtDeadline);
  } catch (error) {
    reportStateUnreadable(error, correlationId);
    return false;
  }
}

/**
 * The cancellation signal for work that follows an accepted tool turn (#4175). A human stop or an
 * authority revocation cancels at once. The turn's deadline cancels too, except when the turn
 * already settled an exchange: it then answers from its transcript, and that deterministic answer
 * must reach the human instead of a cancellation, like the answer of a turn that a change of the
 * Chat's scope ended after a write. The deadline still bounds every provider dispatch through the
 * turn's own signal and the synthesis grants.
 */
export function chatToolTurnCancellationSignal(
  signal: AbortSignal,
  turn: CancellableTurn,
  correlationId: string | undefined,
): AbortSignal {
  const controller = new AbortController();
  // One closed line says why the turn ended without an answer of its own, once, with the abort; a
  // recording never throws inside an abort listener.
  const cancel = (reason: unknown, ending?: ChatToolTurnCancelReason): void => {
    if (controller.signal.aborted) return;
    try {
      if (ending !== undefined) turn.recordEnding?.(ending);
    } catch (error) {
      // A recording that fails must not stop the cancellation, nor throw inside an abort listener.
      reportStateUnreadable(error, correlationId);
    }
    controller.abort(reason);
  };
  // The first cause to fire decides: a person's stop that fired first cancels with its own reason; a
  // deadline that fired first answers from the transcript, and a stop that follows it cancels only
  // the delivery to that request, never the receipt the transcript already holds.
  const onTurnAbort = (source: AbortSignal): void => {
    if (turnAnswers(signal, turn, source.reason, correlationId)) return;
    cancel(source.reason, deadlineReason(turn, source.reason) ? "deadline-cancelled" : undefined);
  };
  const deadline = chatTurnDeadlineSignal(Math.max(0, turn.deadlineAtMs - Date.now()));
  const onRequestAbort = (): void => {
    cancel(signal.reason, "request-aborted");
  };
  const onTurnSignalAbort = (): void => {
    onTurnAbort(turn.signal);
  };
  const onDeadlineAbort = (): void => {
    onTurnAbort(deadline);
  };
  // Once the turn has finished, or the delivery is cancelled, nothing may react to a later abort.
  const detach = (): void => {
    signal.removeEventListener("abort", onRequestAbort);
    turn.signal.removeEventListener("abort", onTurnSignalAbort);
    deadline.removeEventListener("abort", onDeadlineAbort);
  };
  signal.addEventListener("abort", onRequestAbort, { once: true });
  turn.signal.addEventListener("abort", onTurnSignalAbort, { once: true });
  deadline.addEventListener("abort", onDeadlineAbort, { once: true });
  turn.onFinished?.(detach);
  controller.signal.addEventListener("abort", detach, { once: true });
  if (signal.aborted) onRequestAbort();
  else if (turn.signal.aborted) onTurnAbort(turn.signal);
  return controller.signal;
}
