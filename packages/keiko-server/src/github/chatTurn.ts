import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { parseGitHubPullLink } from "@oscharko-dev/keiko-connectors/github-provider";
import type { ChatMessage } from "../store/index.js";
import type { UiHandlerDeps } from "../deps.js";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import type { AcceptedJiraChatTurn } from "../atlassian/jiraChatAuthority.js";
import { chatApprovalContinuationIsLive } from "../chat-approval-continuation-state.js";
import { admitChatToolModelCall } from "../chat-tool-approvals.js";
import { bindChatToolCatalog, ChatToolTurn, chatModelSupportsTools } from "../chat-tool-turn.js";
import { chatTurnDeadlineSignal } from "../chat-tool-turn-deadline.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { ManagedProviderCatalog } from "../tool-catalog/managedProviderCatalog.js";
import type { GitHubCatalogConsumer, GitHubCatalogContext } from "./chatCatalogRuntime.js";
import {
  GITHUB_CHAT_GUIDANCE,
  githubCatalogAdmission,
  githubCatalogConsumer,
} from "./chatCatalogRuntime.js";
import {
  createGitHubChatAuthority,
  githubChatSubjectDigest,
  recordGitHubChatSourceError,
} from "./chatAuthority.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";

type GitHubTurnDeps = Pick<
  UiHandlerDeps,
  | "diagnostics"
  | "githubPods"
  | "githubChatCatalog"
  | "gatewayConfig"
  | "contextProfileForModel"
  | "contextProfile"
  | "store"
  | "serverPrincipal"
  | "agentAuthorityRegistry"
  | "autonomousDeliveryDeploymentCeiling"
  | "chatToolTurnBudget"
>;

type SourceAuthority = ReturnType<typeof createGitHubChatAuthority>;
type Minted = Extract<ReturnType<SourceAuthority["mint"]>, { ok: true }>;
type Prepared = Extract<ReturnType<SourceAuthority["prepare"]>, { ok: true }>;
interface ActiveGitHubSource {
  readonly context: GitHubCatalogContext;
  readonly authority: Minted;
  readonly sourceAuthority: SourceAuthority;
}
export interface GitHubChatSource {
  readonly managed: ManagedProviderCatalog<GitHubCatalogConsumer>;
  readonly prepare: (turn: AcceptedJiraChatTurn) => Prepared | undefined;
  readonly accept: (
    turn: AcceptedJiraChatTurn,
    prepared: Prepared,
    reference: EditorAgentGovernedAuthorityReference,
  ) => void;
  readonly active: () => ActiveGitHubSource | undefined;
  readonly activateStandalone: (turn: AcceptedJiraChatTurn) => ActiveGitHubSource | undefined;
  readonly hasRead: () => boolean;
  /**
   * The chat's stored history holds a GitHub read from an earlier turn. The conversation projection
   * re-supplies those results to the model as untrusted observations, so they count like a read in
   * this turn: no write is offered or admitted on their strength.
   */
  readonly retainsObservations: () => boolean;
}

/** Any stored GitHub result counts, also one the bounded window or a summary may have reduced. */
function holdsGitHubObservation(message: ChatMessage): boolean {
  return (
    message.toolTranscript?.exchanges.some(
      (exchange) => exchange.result?.toolRef?.canonicalId.startsWith("keiko.github.") === true,
    ) === true
  );
}

/** True while an earlier message of the Chat holds a GitHub result; the current one is excluded. */
export function chatRetainsGitHubObservations(
  store: Pick<GitHubTurnDeps["store"], "listMessages">,
  message: Pick<ChatMessage, "id" | "chatId">,
): boolean {
  return store
    .listMessages(message.chatId)
    .some((entry) => entry.id !== message.id && holdsGitHubObservation(entry));
}

const URL_TEXT = /https:\/\/[^\s<>()[\]"`]+/giu;
// A Markdown link and its label are one reference to the linked pull request.
// Bounded and without nested brackets, so the match cannot backtrack over a long message.
const MARKDOWN_LINK = /\[[^\][]{0,512}\]\(https:\/\/[^\s)]{1,2048}\)/giu;
const SLUG_TEXT = /\b[a-z0-9][a-z0-9-]*\/[a-z0-9._-]+\b/giu;

function wholeWord(prose: string, word: string): boolean {
  const escaped = word.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  return new RegExp(`(?<![a-z0-9._-])${escaped}(?![a-z0-9._-])`, "iu").test(prose);
}

/**
 * The message names a second target with the linked number: the number on its own ("#7", "PR 7")
 * together with another repository, by slug or by the name of another repository of the Pod.
 * A caption or a link label that only repeats the linked number is the same reference.
 */
function namesDistinctTarget(
  content: string,
  linked: { readonly repository: string; readonly number: number },
  pod: ResolvedGitHubPod,
): boolean {
  const prose = content.replaceAll(MARKDOWN_LINK, " ").replaceAll(URL_TEXT, " ");
  const reference = new RegExp(
    String.raw`(?:#|\b(?:pr|pull(?:[\s-]+request)?)\s*#?\s*)${String(linked.number)}\b`,
    "iu",
  );
  if (!reference.test(prose)) return false;
  const linkedSlug = linked.repository.toLowerCase();
  const slugs = (prose.match(SLUG_TEXT) ?? []).map((slug) => slug.toLowerCase());
  if (slugs.some((slug) => slug !== linkedSlug)) return true;
  return pod.pod.repositories.some(
    ({ owner, name }) => `${owner}/${name}`.toLowerCase() !== linkedSlug && wholeWord(prose, name),
  );
}

function explicitPull(
  content: string,
  pod: ResolvedGitHubPod,
): GitHubCatalogContext["explicitPull"] {
  const found = new Map<string, NonNullable<ReturnType<typeof parseGitHubPullLink>>>();
  for (const [link] of content.matchAll(URL_TEXT)) {
    const reference = parseGitHubPullLink(link.replace(/[,.!?;:]$/u, ""), pod.binding.endpoints);
    if (reference !== undefined && reference.number <= 2_147_483_647)
      found.set(`${reference.repository}#${String(reference.number)}`, reference);
  }
  const [only] = found.values();
  if (found.size !== 1 || only === undefined) return undefined;
  // The link is the only place the message names this pull request, so a read of that number is
  // about the linked repository whatever repository the model fills in.
  return { ...only, exclusive: !namesDistinctTarget(content, only, pod) };
}

// What a result card puts into its follow-up message: the server-minted invocation of the stored
// read and the page it continues. An invocation id names exactly one exchange of the Chat; a
// provider's tool-call id does not.
const CONTINUATION =
  /\[github-continue:([A-Za-z0-9-]{1,64}):(page|cursor)=([A-Za-z0-9_+/=-]{1,512})\]/u;
const MAX_CONTINUATION_DEPTH = 100;

type Continuation = NonNullable<GitHubCatalogContext["continuation"]>;
type StoredExchange = NonNullable<ChatMessage["toolTranscript"]>["exchanges"][number];

function continuationPointer(
  data: Readonly<Record<string, unknown>>,
  kind: string,
  value: string,
): CatalogJsonObject | undefined {
  if (kind === "cursor") return data.nextCursor === value ? { cursor: value } : undefined;
  return String(data.nextPage) === value && typeof data.nextPage === "number"
    ? { page: data.nextPage }
    : undefined;
}

/** The flat scalar arguments of a stored call; a read has no other kind. */
function storedArguments(call: StoredExchange["call"]): CatalogJsonObject {
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(call.arguments)) {
    if (key === "operation") continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      kept[key] = value;
  }
  return kept;
}

function resultRecord(exchange: StoredExchange): Readonly<Record<string, unknown>> | undefined {
  const result = exchange.result;
  const github = result?.toolRef?.canonicalId.startsWith("keiko.github.") === true;
  const data = result?.data;
  if (result?.status !== "completed" || !github) return undefined;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  return data as Readonly<Record<string, unknown>>;
}

/**
 * The arguments the provider used for a stored read. When the read was itself a continuation, the
 * model's stored call may lack what the server restored, so the arguments are those of the
 * continuation its message asked for; otherwise they are the stored call's own.
 */
function effectiveArguments(
  history: readonly ChatMessage[],
  owner: ChatMessage,
  exchange: StoredExchange,
  operation: string,
  depth: number,
): CatalogJsonObject {
  const restored =
    depth < MAX_CONTINUATION_DEPTH ? continuationIn(history, owner, depth + 1) : undefined;
  return restored?.operation === operation ? restored.arguments : storedArguments(exchange.call);
}

// Only a completed GitHub read that itself offered this page or cursor can be continued.
function continuationFrom(
  history: readonly ChatMessage[],
  owner: ChatMessage,
  exchange: StoredExchange,
  target: { readonly kind: string; readonly value: string; readonly depth: number },
): Continuation | undefined {
  const data = resultRecord(exchange);
  const pointer =
    data === undefined ? undefined : continuationPointer(data, target.kind, target.value);
  if (data === undefined || pointer === undefined) return undefined;
  const { operation, repository } = data;
  if (typeof operation !== "string" || typeof repository !== "string") return undefined;
  const prior = effectiveArguments(history, owner, exchange, operation, target.depth);
  return { operation, arguments: { ...prior, repository, ...pointer } };
}

/** The read a message continues: the one exchange of an earlier message with that invocation. */
function continuationIn(
  history: readonly ChatMessage[],
  message: ChatMessage,
  depth: number,
): Continuation | undefined {
  const [, invocationId, kind, value] = CONTINUATION.exec(message.content) ?? [];
  if (invocationId === undefined || kind === undefined || value === undefined) return undefined;
  const earlier = history.slice(
    0,
    Math.max(
      0,
      history.findIndex(({ id }) => id === message.id),
    ),
  );
  for (const owner of earlier) {
    const exchange = owner.toolTranscript?.exchanges.find(
      ({ result }) => result?.invocationId === invocationId,
    );
    if (exchange !== undefined)
      return continuationFrom(earlier, owner, exchange, { kind, value, depth });
  }
  return undefined;
}

function continuationOf(deps: GitHubTurnDeps, message: ChatMessage): Continuation | undefined {
  const stored = deps.store.listMessages(message.chatId);
  const history = stored.some(({ id }) => id === message.id) ? stored : [...stored, message];
  return continuationIn(history, message, 0);
}

function currentPod(deps: GitHubTurnDeps, chatId: string): ResolvedGitHubPod | undefined {
  const chat = deps.store.findChatById(chatId);
  const podId = chat?.githubPodBinding?.podId;
  const actor = localConnectorPodOwnerDigest(deps);
  if (podId === undefined || actor === undefined) return undefined;
  const pod = deps.githubPods?.get(actor, podId);
  return pod === undefined ? undefined : deps.githubPods?.resolve(actor, pod.id, pod.generation);
}

function activeContext(
  deps: GitHubTurnDeps,
  turn: AcceptedJiraChatTurn,
  authority: Minted,
  signal: AbortSignal,
  pod: ResolvedGitHubPod,
  sourceAuthority: SourceAuthority,
): Pick<
  GitHubCatalogContext,
  | "current"
  | "runId"
  | "correlationId"
  | "authority"
  | "authorityExpiresAt"
  | "deadlineAt"
  | "signal"
  | "pod"
> {
  const { envelope, reference } = authority;
  return {
    runId: envelope.runId,
    correlationId: turn.correlationId,
    authority: reference.envelopeDigest,
    authorityExpiresAt: envelope.expiresAt,
    deadlineAt: envelope.expiresAt,
    signal: AbortSignal.any([
      signal,
      chatTurnDeadlineSignal(Date.parse(envelope.expiresAt) - Date.now()),
    ]),
    pod,
    current: () =>
      !signal.aborted &&
      chatApprovalContinuationIsLive(deps.store, turn.userMessageId) &&
      sourceAuthority.resolve(
        deps,
        turn.chatId,
        reference,
        new Date().toISOString(),
        turn.correlationId,
      ).ok,
  };
}

function textAllowance(deps: GitHubTurnDeps, modelId: string): number {
  const profile = deps.contextProfileForModel?.(modelId) ?? deps.contextProfile;
  return Math.min(48_000, Math.floor((profile?.effectiveInputBudget ?? 8192) / 3));
}

/** Prepare the projection; register the GitHub scope only once the real source turn is accepted. */
export async function prepareGitHubChatSource(
  deps: GitHubTurnDeps,
  modelId: string,
  message: ChatMessage,
  signal: AbortSignal,
  correlationId: string | undefined,
): Promise<GitHubChatSource | undefined> {
  if (deps.githubChatCatalog === undefined || !chatModelSupportsTools(deps, modelId))
    return undefined;
  try {
    const pod = currentPod(deps, message.chatId);
    if (pod === undefined) return undefined;
    const managed = await deps.githubChatCatalog.get();
    const reference = explicitPull(message.content, pod);
    const sourceAuthority = createGitHubChatAuthority(
      deps.diagnostics,
      correlationIdOrUnknown(correlationId),
    );
    const retained = (): boolean => chatRetainsGitHubObservations(deps.store, message);
    const targets = {
      explicit: reference,
      continuation: continuationOf(deps, message),
      retainsObservations: retained,
    };
    return scopedGitHubSource(deps, modelId, signal, pod, managed, targets, sourceAuthority);
  } catch (error) {
    recordGitHubChatSourceError(
      deps.diagnostics,
      correlationIdOrUnknown(correlationId),
      "prepare",
      error,
    );
    return undefined;
  }
}

function registerStandaloneGitHub(
  deps: GitHubTurnDeps,
  turn: AcceptedJiraChatTurn,
  prepared: Prepared,
): EditorAgentGovernedAuthorityReference | undefined {
  const registration = deps.agentAuthorityRegistry?.registerChat(
    prepared.envelope,
    prepared.envelope.deploymentCeiling,
    new Date(turn.nowMs).toISOString(),
    turn.correlationId,
  );
  return registration?.ok === true ? registration.authorityRef : undefined;
}

function preparedAuthority(
  deps: GitHubTurnDeps,
  turn: AcceptedJiraChatTurn,
  pod: ResolvedGitHubPod,
  sourceAuthority: SourceAuthority,
): Prepared | undefined {
  const digest = githubChatSubjectDigest(deps.store.findChatById(turn.chatId), pod.pod);
  const prepared = sourceAuthority.prepare(deps, turn);
  return prepared.ok && prepared.envelope.subject.configurationDigest === digest
    ? prepared
    : undefined;
}

/** What one turn's message and the chat's history establish before the model is asked. */
interface TurnFacts extends Pick<GitHubChatSource, "retainsObservations"> {
  readonly explicit: GitHubCatalogContext["explicitPull"];
  readonly continuation: GitHubCatalogContext["continuation"];
}

function scopedGitHubSource(
  deps: GitHubTurnDeps,
  modelId: string,
  signal: AbortSignal,
  pod: ResolvedGitHubPod,
  managed: GitHubChatSource["managed"],
  targets: TurnFacts,
  sourceAuthority: SourceAuthority,
): GitHubChatSource {
  let read = false;
  let active: ActiveGitHubSource | undefined;
  const prepare = (turn: AcceptedJiraChatTurn): Prepared | undefined =>
    signal.aborted ? undefined : preparedAuthority(deps, turn, pod, sourceAuthority);
  function accept(
    turn: AcceptedJiraChatTurn,
    prepared: Prepared,
    reference: EditorAgentGovernedAuthorityReference,
  ): void {
    const authority: Minted = { ...prepared, reference };
    const context: GitHubCatalogContext = {
      ...activeContext(deps, turn, authority, signal, pod, sourceAuthority),
      maxTextBytes: textAllowance(deps, modelId),
      explicitPull: targets.explicit,
      continuation: targets.continuation,
      observeRead: (): void => {
        read = true;
      },
    };
    active = { context, authority, sourceAuthority };
  }
  return {
    managed,
    prepare,
    accept,
    active: () => active,
    activateStandalone: (turn): ActiveGitHubSource | undefined => {
      const prepared = prepare(turn);
      if (prepared === undefined) return undefined;
      const reference = registerStandaloneGitHub(deps, turn, prepared);
      if (reference !== undefined) accept(turn, prepared, reference);
      return active;
    },
    hasRead: () => read,
    retainsObservations: targets.retainsObservations,
  };
}

export class GitHubChatToolTurn extends ChatToolTurn<GitHubCatalogContext> {
  constructor(
    private readonly github: ActiveGitHubSource,
    private readonly deps: UiHandlerDeps,
    message: ChatMessage,
    managed: GitHubChatSource["managed"],
  ) {
    const { context, authority } = github;
    super({
      deps,
      message,
      managed,
      context,
      correlationId: context.correlationId,
      budget: authority.envelope.budget,
      guidance: GITHUB_CHAT_GUIDANCE,
      bind: (current, budgetPort, invocationRegistry) =>
        bindChatToolCatalog<GitHubCatalogConsumer>({
          deps,
          managed,
          context: current,
          consumerPort: githubCatalogConsumer,
          admission: githubCatalogAdmission(current),
          budgetPort,
          invocationRegistry,
        }),
    });
  }

  protected override admitAuthorityModelCall(): boolean {
    const { context, authority, sourceAuthority } = this.github;
    return (
      context.current() &&
      admitChatToolModelCall(
        {
          deps: this.deps,
          authority,
          correlationId: context.correlationId,
          message: { chatId: authority.envelope.subject.chatId },
        },
        sourceAuthority.reserve,
      )
    );
  }

  protected override observedMutation(): undefined {
    return undefined;
  }
}
