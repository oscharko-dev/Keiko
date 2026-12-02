import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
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
}

function explicitPull(
  content: string,
  pod: ResolvedGitHubPod,
): GitHubCatalogContext["explicitPull"] {
  const found = new Map<string, NonNullable<ReturnType<typeof parseGitHubPullLink>>>();
  for (const [link] of content.matchAll(/https:\/\/[^\s<>()[\]"`]+/giu)) {
    const reference = parseGitHubPullLink(link.replace(/[,.!?;:]$/u, ""), pod.binding.endpoints);
    if (reference !== undefined && reference.number <= 2_147_483_647)
      found.set(`${reference.repository}#${String(reference.number)}`, reference);
  }
  return found.size === 1 ? found.values().next().value : undefined;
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
    return scopedGitHubSource(deps, modelId, signal, pod, managed, reference, sourceAuthority);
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

function scopedGitHubSource(
  deps: GitHubTurnDeps,
  modelId: string,
  signal: AbortSignal,
  pod: ResolvedGitHubPod,
  managed: GitHubChatSource["managed"],
  explicit: GitHubCatalogContext["explicitPull"],
  sourceAuthority: SourceAuthority,
): GitHubChatSource {
  let read = false;
  let active: ActiveGitHubSource | undefined;
  const prepare = (turn: AcceptedJiraChatTurn): Prepared | undefined => {
    if (signal.aborted) return undefined;
    const digest = githubChatSubjectDigest(deps.store.findChatById(turn.chatId), pod.pod);
    const prepared = sourceAuthority.prepare(deps, turn);
    return prepared.ok && prepared.envelope.subject.configurationDigest === digest
      ? prepared
      : undefined;
  };
  function accept(
    turn: AcceptedJiraChatTurn,
    prepared: Prepared,
    reference: EditorAgentGovernedAuthorityReference,
  ): void {
    const authority: Minted = { ...prepared, reference };
    const context: GitHubCatalogContext = {
      ...activeContext(deps, turn, authority, signal, pod, sourceAuthority),
      maxTextBytes: textAllowance(deps, modelId),
      explicitPull: explicit,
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
