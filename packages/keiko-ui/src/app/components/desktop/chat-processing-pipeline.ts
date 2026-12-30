import {
  CHAT_TOOL_BATCH_TOOL_NAME,
  type ChatToolExchange,
  type ChatToolTranscript,
  type ChatTurnState,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";
import { gitHubPublicationLabel, jiraToolLabel, jiraToolState } from "./jira-tool-presentation";
import {
  gitHubResultTitle,
  isGitHubCatalogLookup,
  isGitHubToolExchange,
} from "./github-result-view";
import { isDocumentSearch, knowledgeSearchStop } from "./knowledge-tool-failure";
import { batchStepCount } from "./jira-tool-progress";
import { connectedFolderStepLabel } from "./connected-folder-tool-presentation";
import { connectedGitStepLabel } from "./connected-git-tool-presentation";

export type ChatProcessingState =
  | "stopped"
  | "done"
  | "active"
  | "upcoming"
  | "approval"
  | "input"
  | "failed"
  | "cancelled"
  | "attention"
  | "partial"
  | "blocked"
  | "not-published";

export interface ChatProcessingStep {
  readonly id: string;
  readonly searchNumber?: number;
  readonly label: WidgetMessageKey;
  readonly state: ChatProcessingState;
  readonly toolName?: string;
  readonly githubResult?: {
    readonly args: ChatToolExchange["call"]["arguments"];
    readonly result: NonNullable<ChatToolExchange["result"]>["data"];
  };
  /** A counted progress such as `24/131`, shown beside the label while a call counts its work. */
  readonly progress?: string;
}

export const CHAT_PROCESSING_STATE_LABELS: Readonly<Record<ChatProcessingState, WidgetMessageKey>> =
  {
    stopped: "chat.knowledge.search.stopped",
    done: "chat.processing.done",
    active: "chat.processing.active",
    upcoming: "chat.processing.upcoming",
    approval: "chat.processing.approval",
    input: "chat.processing.input",
    failed: "chat.processing.failed",
    cancelled: "chat.processing.cancelled",
    partial: "chat.processing.partial",
    attention: "chat.processing.attention",
    blocked: "chat.processing.blocked",
    "not-published": "githubReview.notPublished",
  };

function approvalState(
  exchange: ChatToolExchange,
  turnState: ChatTurnState | undefined,
): ChatProcessingState | undefined {
  if (exchange.result !== undefined || exchange.mutationOutcome !== undefined) return undefined;
  switch (exchange.approval?.state) {
    case "pending":
      return turnState === "pending" ? "approval" : "blocked";
    case "rejected":
    case "expired":
    case "revoked":
      return "blocked";
    default:
      return undefined;
  }
}

/**
 * The outcome states of the write catalogs. One without a step below fails the typecheck; it would
 * otherwise fall back to the transport status and contradict its card. An MCP write stopped before
 * it started, with no recorded outcome, reads "Not performed" on its card and takes its step from
 * the call's status.
 */
type SettledWriteState = Exclude<
  Extract<WidgetMessageKey, `chat.${"jira" | "mcp"}.write.${string}` | `chat.git.state.${string}`>,
  `${string}Help` | `${string}.pending`
>;
const SETTLED_WRITE_STATES: Readonly<Record<SettledWriteState, ChatProcessingState>> = {
  "chat.jira.write.succeeded": "done",
  // Jira already holds what was asked for: nothing failed and nothing is left to do.
  "chat.jira.write.unchanged": "done",
  "chat.mcp.write.succeeded": "done",
  "chat.jira.write.partial": "partial",
  "chat.jira.write.unconfirmed": "attention",
  "chat.mcp.write.unconfirmed": "attention",
  "chat.jira.write.unknown": "attention",
  "chat.mcp.write.unknown": "attention",
  "chat.jira.write.notDispatched": "blocked",
  "chat.mcp.write.notDispatched": "blocked",
  "chat.jira.write.rejected": "blocked",
  "chat.mcp.write.rejected": "blocked",
  // A no to the server's question does not prove the server wrote nothing: its effect stays unknown.
  "chat.mcp.write.serverDeclined": "attention",
  // A connected-folder Git change carries its own closed outcome (#4615).
  "chat.git.state.done": "done",
  "chat.git.state.notChanged": "blocked",
  "chat.git.state.notApproved": "blocked",
  "chat.git.state.failed": "failed",
};
const MUTATION_STATES: Partial<Readonly<Record<WidgetMessageKey, ChatProcessingState>>> =
  SETTLED_WRITE_STATES;

/**
 * The catalog marks a call as started before its handler may reach the server, so a refused, failed
 * or cancelled call that never started sent nothing: its own status says how it ended.
 */
function endedBeforeEffect(result: ChatToolExchange["result"]): boolean {
  return result !== undefined && result.status !== "completed" && !result.effectStarted;
}

function mutationState(
  exchange: ChatToolExchange,
  turnState: ChatTurnState | undefined,
): ChatProcessingState | undefined {
  // Remote-effect knowledge wins over an interrupted transport envelope.
  const state = jiraToolState(exchange, turnState);
  const outcome = MUTATION_STATES[state];
  if (outcome !== undefined) return outcome;
  if (
    state === "chat.jira.write.pending" ||
    state === "chat.mcp.write.pending" ||
    (exchange.approval?.kind === "mcp-chat-write" && !endedBeforeEffect(exchange.result))
  )
    return turnState === "pending" && exchange.result === undefined ? "active" : "attention";
  return undefined;
}

const PAUSED_INPUT_STATES: ReadonlySet<string | undefined> = new Set([
  "awaiting-input",
  "cancelled",
  "expired",
]);
function humanInputState(
  exchange: ChatToolExchange,
  turnState: ChatTurnState | undefined,
): ChatProcessingState | undefined {
  if (exchange.result !== undefined || exchange.mutationOutcome !== undefined) return undefined;
  const state = exchange.humanInput?.state;
  if (!PAUSED_INPUT_STATES.has(state)) return undefined;
  if (turnState === "cancelled" || turnState === "failed") return turnState;
  if (state === "cancelled") return "cancelled";
  return state === "awaiting-input" && turnState === "pending" ? "input" : "blocked";
}

function gitHubPublicationState(
  exchange: ChatToolExchange,
  turnState: ChatTurnState | undefined,
): ChatProcessingState {
  const data = exchange.result?.data;
  if (
    exchange.result?.status === "completed" &&
    data !== null &&
    typeof data === "object" &&
    "outcome" in data &&
    (data.outcome === "published" || data.outcome === "observed")
  )
    return "done";
  return mutationState(exchange, turnState) ?? "attention";
}

function githubChangeState(exchange: ChatToolExchange): ChatProcessingState | undefined {
  const result = exchange.result;
  if (result === undefined) return undefined;
  if (result.status === "cancelled") return "cancelled";
  const data = result.data;
  if (data === null || typeof data !== "object" || !("outcome" in data)) return "attention";
  if (data.outcome === "completed" && result.status === "completed") return "done";
  if ("reason" in data && data.reason === "outcome-unknown") return "attention";
  return "blocked";
}

function gitHubApprovalStepState(
  exchange: ChatToolExchange,
  turnState: ChatTurnState | undefined,
): ChatProcessingState | undefined {
  const { approval } = exchange;
  if (approval?.kind !== "mcp-chat-write") return undefined;
  if (approval.githubMutation !== undefined) return githubChangeState(exchange);
  if (approval.githubReview === undefined) return undefined;
  if (jiraToolState(exchange, turnState) === "githubReview.notPublished") return "not-published";
  return approval.state === "pending" ? undefined : gitHubPublicationState(exchange, turnState);
}

const TOOL_RESULT_STATES: Readonly<
  Record<NonNullable<ChatToolExchange["result"]>["status"], ChatProcessingState>
> = {
  completed: "done",
  denied: "blocked",
  cancelled: "cancelled",
  failed: "failed",
  timeout: "failed",
  invalid: "failed",
  busy: "failed",
};

function exchangeState(
  exchange: ChatToolExchange,
  turnState: ChatTurnState | undefined,
): ChatProcessingState {
  const governedState =
    gitHubApprovalStepState(exchange, turnState) ??
    humanInputState(exchange, turnState) ??
    approvalState(exchange, turnState) ??
    mutationState(exchange, turnState);
  if (governedState !== undefined) return governedState;
  if (exchange.result !== undefined) return TOOL_RESULT_STATES[exchange.result.status];
  if (turnState === "pending") return "active";
  return turnState === "cancelled" ? "cancelled" : "attention";
}

const RESPONSE_STATES: Readonly<Record<ChatTurnState, ChatProcessingState>> = {
  pending: "upcoming",
  completed: "done",
  failed: "failed",
  cancelled: "cancelled",
};

const REQUIREMENTS_VIEWS = new Map<string, WidgetMessageKey>([
  ["documents", "chat.processing.documents"],
  ["change-queries", "chat.processing.changeQueries"],
  ["changes", "chat.processing.changes"],
]);
const DOCUMENT_VIEWS = new Map<string, WidgetMessageKey>([
  ["read", "chat.processing.source"],
  ["search", "chat.processing.search"],
  ["retrieve", "chat.processing.retrieve"],
]);

function exchangeLabel(exchange: ChatToolExchange): WidgetMessageKey {
  const github = isGitHubToolExchange(exchange);
  const title = github ? gitHubResultTitle(exchange) : undefined;
  if (title === "githubReview.verifiedPrevious" || title === "githubReview.verifiedPreviousReply")
    return title;
  const publication = gitHubPublicationLabel(exchange);
  if (publication !== undefined) return publication;
  if (isGitHubCatalogLookup(exchange))
    return exchange.result?.status === "completed"
      ? "githubResults.catalogChecked"
      : "githubResults.catalogChecking";
  return github ? (title ?? "githubResults.read") : configuredExchangeLabel(exchange);
}

/** A look-up in the Chat's connected folder, or a Git look-up or change in its repository. */
function connectedSourceStepLabel(exchange: ChatToolExchange): WidgetMessageKey | undefined {
  return connectedFolderStepLabel(exchange) ?? connectedGitStepLabel(exchange);
}

function configuredExchangeLabel(exchange: ChatToolExchange): WidgetMessageKey {
  const view = exchange.call.arguments.view;
  const viewKey = typeof view === "string" ? view : "";
  if (exchange.call.name === "knowledge_requirements")
    return REQUIREMENTS_VIEWS.get(viewKey) ?? "chat.processing.requirements";
  if (exchange.call.name === "knowledge_documents")
    return DOCUMENT_VIEWS.get(viewKey) ?? "chat.processing.documents";
  if (exchange.call.name === "knowledge_review") return "chat.processing.review";
  const source = connectedSourceStepLabel(exchange);
  if (source !== undefined) return source;
  if (exchange.call.name === CHAT_TOOL_BATCH_TOOL_NAME) return "chat.processing.draftBatch";
  return exchange.call.name.startsWith("mcp_") ? "chat.mcp.tool" : jiraToolLabel(exchange);
}

function needsContinuation(
  exchanges: readonly ChatToolExchange[],
  steps: readonly ChatProcessingStep[],
  turnState: ChatTurnState | undefined,
): boolean {
  return (
    turnState === "pending" &&
    !steps.some(
      (step) => step.state === "active" || step.state === "approval" || step.state === "input",
    ) &&
    !exchanges.some((exchange) => humanInputState(exchange, turnState) !== undefined)
  );
}

function githubReadKey(exchange: ChatToolExchange): string | undefined {
  const tool = exchange.result?.toolRef?.canonicalId ?? exchange.call.name;
  if (tool !== "keiko.github.read" && tool !== "github_read") return undefined;
  const { repository, owner, number } = exchange.call.arguments;
  return JSON.stringify([repository, owner, number]);
}

function correctedGitHubRead(exchange: ChatToolExchange): boolean {
  const result = exchange.result;
  if (result?.status === "invalid") return result.reason === "invalid-arguments";
  if (result?.status !== "failed") return false;
  const data = result.data;
  const reason =
    data !== null && typeof data === "object" && "reason" in data ? data.reason : undefined;
  return reason === "unknown-operation" || reason === "invalid-arguments";
}

function visibleExchanges(exchanges: readonly ChatToolExchange[]): readonly ChatToolExchange[] {
  const successful = new Set<string>();
  const visible = exchanges.toReversed().filter((exchange) => {
    const key = githubReadKey(exchange);
    if (key === undefined) return true;
    if (exchange.result?.status === "completed") successful.add(key);
    return !successful.has(key) || !correctedGitHubRead(exchange);
  });
  return visible.reverse();
}

/** Only observed calls and the turn lifecycle become steps; a draft never implies a Jira write. */
// While a decision is open, what would run next is shown as still to come.
function heldState(
  state: ChatProcessingState,
  waitingForDecision: boolean | undefined,
): ChatProcessingState {
  return waitingForDecision && state === "active" ? "upcoming" : state;
}

export function chatProcessingSteps(
  transcript: ChatToolTranscript | undefined,
  turnState: ChatTurnState | undefined,
  showPending: boolean,
  waitingForDecision?: boolean,
): readonly ChatProcessingStep[] {
  const exchanges = visibleExchanges(transcript?.exchanges ?? []);
  if (exchanges.length === 0 && !(showPending && turnState === "pending")) return [];
  let searchNumber = 0;
  const steps: ChatProcessingStep[] = [
    { id: "request", label: "chat.processing.request", state: "done" },
    ...exchanges.map((exchange): ChatProcessingStep => {
      const stop = knowledgeSearchStop(exchange);
      const state = stop === undefined ? exchangeState(exchange, turnState) : "stopped";
      const search = isDocumentSearch(exchange);
      if (search) searchNumber += 1;
      const progress = batchStepCount(exchange);
      return {
        ...(progress === undefined ? {} : { progress }),
        id: `tool:${exchange.call.id}`,
        label: stop ?? exchangeLabel(exchange),
        ...(search ? { searchNumber } : {}),
        toolName: exchange.call.name,
        ...(isGitHubCatalogLookup(exchange) && exchange.result?.status === "completed"
          ? { githubResult: { args: exchange.call.arguments, result: exchange.result.data } }
          : {}),
        state: heldState(state, waitingForDecision),
      };
    }),
  ];
  if (needsContinuation(exchanges, steps, turnState))
    steps.push(
      waitingForDecision
        ? { id: "decision", label: "chat.processing.approval", state: "approval" }
        : { id: "continuing", label: "chat.processing.continuing", state: "active" },
    );
  if (turnState !== undefined)
    steps.push({
      id: "response",
      label: "chat.processing.response",
      state: RESPONSE_STATES[turnState],
    });
  return steps;
}
