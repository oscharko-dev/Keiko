import type {
  ChatToolWriteApprovalView,
  EditorAgentGovernedAuthorityReference,
  GitHubChatToolAuthoritySubject,
} from "@oscharko-dev/keiko-contracts";
import type { GitHubReviewEvent } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_STAGE_REVIEW,
  GITHUB_SUBMIT_REVIEW,
  gitHubReviewEffectKey,
  gitHubReviewConfirmation,
  publishGitHubReview,
  publishGitHubReviewReply,
  type GitHubReviewDraft,
  type GitHubReviewSubmitResult,
  type GitHubReviewSubmitPorts,
  type GitHubReviewToolSession,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import type { ChatWriteApprovalClaim } from "../atlassian/chatWriteApprovalState.js";
import type { UiHandlerDeps } from "../deps.js";
import type { ChatMessage } from "../store/index.js";
import { recordGitHubChatSourceError } from "./chatAuthority.js";
import {
  isCurrentGitHubReviewApproval,
  requestGitHubReviewApproval,
  type GitHubReviewWriteIdentity,
  type GitHubWaitForConsent,
} from "./reviewApproval.js";
import {
  recordGitHubReviewStage,
  recordGitHubReviewWorkflow,
  recordGitHubReviewWorkflowOutcome,
} from "./reviewActivity.js";
import { gitHubReviewDrafts } from "./reviewDraftStore.js";
import { gitHubReviewJournal } from "./reviewJournal.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";

interface ChatReviewOptions {
  readonly deps: UiHandlerDeps;
  readonly message: ChatMessage;
  readonly subject: GitHubChatToolAuthoritySubject;
  readonly authority: EditorAgentGovernedAuthorityReference;
  readonly pod: ResolvedGitHubPod;
  readonly correlationId: string;
  readonly current: () => boolean;
  readonly consent: () => GitHubWaitForConsent | undefined;
}

export interface GitHubChatReviews {
  readonly forInvocation: (
    actionId: string,
    signal: AbortSignal,
    beforeEffect: () => boolean,
  ) => GitHubReviewToolSession;
  readonly guidance: () => string | undefined;
  readonly allows: (operation: string) => boolean;
}

type ReviewOperation = typeof GITHUB_SUBMIT_REVIEW | typeof GITHUB_REPLY_TO_REVIEW_COMMENT;
type Effect = Pick<
  GitHubReviewDraft,
  "body" | "head" | "repository" | "number" | "digest" | "comments"
>;

function requestedReviewEvent(text: string): GitHubReviewEvent | undefined {
  if (
    !/^\s*(?:(?:please|can you|could you|bitte|kannst du)\s+){0,2}(?:publish|submit|post|approve|request changes|comment|veröffentliche|sende|genehmige|gib|fordere|kommentiere)\b/iu.test(
      text,
    )
  )
    return undefined;
  if (
    /(?:\brequest(?:s|ed)? changes\b|\bchange request\b|änderungswünsche?|änderungen anfordern|fordere.*änderungen)/iu.test(
      text,
    )
  )
    return "REQUEST_CHANGES";
  if (/\b(?:approve|approval|genehmige|freigeben|freigabe|gib.*frei)\b/iu.test(text))
    return "APPROVE";
  return "COMMENT";
}

function writeIdentity(
  invocationId: string,
  operation: ReviewOperation,
  effect: Effect,
  event: GitHubReviewEvent,
  replyTo?: number,
): GitHubReviewWriteIdentity {
  const githubReview = gitHubReviewConfirmation(effect, event, replyTo);
  return {
    invocationId,
    operation,
    githubReview,
    actionDigest: sha256Hex(
      canonicalise({ operation, repositoryId: effect.repository.id, githubReview }),
    ),
  };
}

type Registry = NonNullable<UiHandlerDeps["atlassianActionApprovalRegistry"]>;

function confirmationGuard(
  options: ChatReviewOptions,
  registry: Registry,
  action: GitHubReviewWriteIdentity,
  view: ChatToolWriteApprovalView,
): { readonly current: () => boolean; readonly consume: () => boolean } {
  const { subject, authority, correlationId } = options;
  const id = view.approvalId;
  let claim: ChatWriteApprovalClaim | undefined;
  const current = (): boolean => {
    if (!options.current()) return false;
    const entry = registry.getChatWriteApproval(id, correlationId);
    if (
      entry === undefined ||
      !isCurrentGitHubReviewApproval(options.deps, entry, new Date().toISOString(), correlationId)
    )
      return false;
    return claim === undefined
      ? entry.approval.state === "approved"
      : registry.isChatWriteClaimCurrent(claim, subject, authority, action, correlationId);
  };
  return {
    current,
    consume: (): boolean => {
      if (!current() || claim !== undefined) return false;
      const result = registry.claimChatWriteApproval(id, subject, authority, action, correlationId);
      if (!result.ok) return false;
      claim = result.claim;
      return true;
    },
  };
}

async function takeApproval(
  options: ChatReviewOptions,
  action: GitHubReviewWriteIdentity,
  signal: AbortSignal,
): Promise<ReturnType<typeof confirmationGuard> | undefined> {
  const { deps, subject, authority, correlationId } = options;
  const registry = deps.atlassianActionApprovalRegistry;
  if (registry === undefined || !options.current() || signal.aborted) return undefined;
  const decision = requestGitHubReviewApproval(
    deps,
    subject.chatId,
    authority,
    action,
    new Date().toISOString(),
    correlationId,
  );
  if (decision.kind === "allowed") return { current: options.current, consume: options.current };
  if (decision.kind === "denied" || decision.kind === "claimed") return undefined;
  if (decision.kind === "review-required") {
    const wait = options.consent();
    if (wait === undefined) {
      registry.revokeChatWriteApproval(decision.approval.approvalId, correlationId);
      return undefined;
    }
    await wait(decision.approval, signal);
  }
  const guard = confirmationGuard(options, registry, action, decision.approval);
  return guard.current() ? guard : undefined;
}

function newJournal(
  options: ChatReviewOptions,
  operation: ReviewOperation,
): ReturnType<typeof gitHubReviewJournal> | undefined {
  const { deps, message, subject, authority, correlationId } = options;
  const store = deps.store.chatToolMutations;
  if (store === undefined || message.canonicalTurnRef === undefined) return undefined;
  return gitHubReviewJournal(store, {
    chatId: message.chatId,
    userMessageId: message.id,
    turnRef: message.canonicalTurnRef,
    actorId: subject.actorDigest,
    configurationDigest: subject.configurationDigest,
    authorityDigest: authority.envelopeDigest,
    correlationId,
    toolName: operation,
    operation,
  });
}

function reportWorkflow(
  options: ChatReviewOptions,
  phase: Parameters<typeof recordGitHubReviewWorkflowOutcome>[2],
  result: GitHubReviewSubmitResult,
): GitHubReviewSubmitResult {
  const log = options.deps.githubConnections?.activityLog;
  if (log !== undefined)
    recordGitHubReviewWorkflowOutcome(log, options.correlationId, phase, result);
  return result;
}

const NOT_CONFIRMED = { outcome: "refused", reason: "confirmation-required" } as const;
type Drafts = ReturnType<typeof gitHubReviewDrafts>;

type WriteGuard = Pick<GitHubReviewSubmitPorts, "current" | "consume">;

interface ChatReviewTransport extends Omit<GitHubReviewSubmitPorts, keyof WriteGuard | "write"> {
  readonly write: (
    request: Parameters<GitHubReviewSubmitPorts["write"]>[0],
    current: () => boolean,
  ) => ReturnType<GitHubReviewSubmitPorts["write"]>;
}

function chatWritePorts(
  options: ChatReviewOptions,
  operation: ReviewOperation,
  signal: AbortSignal,
): ChatReviewTransport | undefined {
  const { deps, pod, correlationId } = options;
  const runtime = deps.githubConnections;
  const journal = newJournal(options, operation);
  if (runtime?.write === undefined || journal === undefined || !options.current()) return undefined;
  const send = runtime.write;
  const request = { correlationId, signal, current: options.current };
  return {
    read: (query) => runtime.request(pod.pod.connection, query, request),
    write: (query, current) => send(pod.pod.connection, query, { ...request, current }),
    journal,
    failure: (error): void => {
      recordGitHubChatSourceError(deps.diagnostics, correlationId, "authority", error);
    },
  };
}

function guardedWritePorts(ports: ChatReviewTransport, guard: WriteGuard): GitHubReviewSubmitPorts {
  return {
    ...ports,
    ...guard,
    write: (request) => ports.write(request, guard.current),
  };
}

async function submitGuard(
  options: ChatReviewOptions,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  invocationId: string,
  signal: AbortSignal,
  journal: GitHubReviewSubmitPorts["journal"],
): Promise<WriteGuard | undefined> {
  if (journal.attempted(gitHubReviewEffectKey(draft, event)))
    return { current: options.current, consume: (): boolean => false };
  const action = writeIdentity(invocationId, GITHUB_SUBMIT_REVIEW, draft, event);
  const guard = await takeApproval(options, action, signal);
  const log = options.deps.githubConnections?.activityLog;
  if (guard !== undefined && log !== undefined)
    recordGitHubReviewWorkflow(log, options.correlationId, {
      phase: "confirm",
      outcome: "completed",
      count: 1,
    });
  return guard;
}

async function submitReview(
  options: ChatReviewOptions,
  drafts: Drafts,
  invocationId: string,
  signal: AbortSignal,
  id: string,
  digest: string,
): Promise<GitHubReviewSubmitResult> {
  const ports = chatWritePorts(options, GITHUB_SUBMIT_REVIEW, signal);
  const draft = drafts.find(id, digest);
  const event = requestedReviewEvent(options.message.content);
  if (draft === undefined || event === undefined || ports === undefined)
    return reportWorkflow(options, "confirm", NOT_CONFIRMED);
  const guard = await submitGuard(options, draft, event, invocationId, signal, ports.journal);
  if (guard === undefined) return reportWorkflow(options, "confirm", NOT_CONFIRMED);
  const result = await publishGitHubReview(guardedWritePorts(ports, guard), draft, event);
  if (result.outcome === "published") drafts.complete(id);
  return reportWorkflow(options, "submit", result);
}

type Reply = Parameters<GitHubReviewToolSession["reply"]>[0];

function hasReplyIntent(content: string): boolean {
  return /^\s*(?:(?:please|can you|could you|bitte|kannst du)\s+){0,2}(?:reply|antworte|antworten)\b/iu.test(
    content,
  );
}

function requestedReply(content: string, id: number): boolean {
  return hasReplyIntent(content) && content.match(/\d+/gu)?.includes(String(id)) === true;
}

async function replyReview(
  options: ChatReviewOptions,
  invocationId: string,
  signal: AbortSignal,
  reply: Reply,
): Promise<GitHubReviewSubmitResult> {
  const ports = chatWritePorts(options, GITHUB_REPLY_TO_REVIEW_COMMENT, signal);
  const { pull } = reply.access;
  if (
    ports === undefined ||
    !requestedReply(options.message.content, reply.comment) ||
    reply.body.length === 0
  )
    return reportWorkflow(options, "reply", NOT_CONFIRMED);
  if (pull.state === "closed")
    return reportWorkflow(options, "reply", { outcome: "refused", reason: "closed-pull-request" });
  const head = pull.snapshot.head;
  const action = writeIdentity(
    invocationId,
    GITHUB_REPLY_TO_REVIEW_COMMENT,
    {
      repository: pull.repository,
      number: pull.number,
      head,
      body: reply.body,
      comments: [],
      digest: sha256Hex(reply.body),
    },
    "COMMENT",
    reply.comment,
  );
  const guard = await takeApproval(options, action, signal);
  if (guard === undefined) return reportWorkflow(options, "reply", NOT_CONFIRMED);
  const result = await publishGitHubReviewReply(guardedWritePorts(ports, guard), reply);
  return reportWorkflow(options, "reply", result);
}

export function createGitHubChatReviews(options: ChatReviewOptions): GitHubChatReviews {
  const { deps, subject, correlationId } = options;
  const drafts = gitHubReviewDrafts(
    deps.store,
    `github-chat:${subject.chatId}`,
    subject.configurationDigest,
  );
  const log = deps.githubConnections?.activityLog;
  return {
    allows: (operation): boolean => {
      const text = options.message.content;
      if (operation === GITHUB_STAGE_REVIEW)
        return /\b(?:draft|stage|prepare|entwurf|entwirf|bereite|verfasse)\b/iu.test(text);
      if (operation === GITHUB_SUBMIT_REVIEW)
        return requestedReviewEvent(text) !== undefined && drafts.latest() !== undefined;
      return operation === GITHUB_REPLY_TO_REVIEW_COMMENT && hasReplyIntent(text);
    },
    guidance: (): string | undefined => {
      const current = drafts.latest();
      if (current === undefined) return undefined;
      if (log !== undefined)
        recordGitHubReviewWorkflow(log, correlationId, {
          phase: "name",
          outcome: "completed",
          count: 1,
        });
      return `The open GitHub review draft is ${current.id} with digest ${current.digest}. Use these exact values if the person asks to publish it.`;
    },
    forInvocation: (actionId, signal, guard): GitHubReviewToolSession => {
      const invocation = {
        ...options,
        current: (): boolean => options.current() && guard() && !signal.aborted,
      };
      return {
        stage: (review, body): GitHubReviewDraft | undefined => {
          const result = drafts.stage(review);
          if (log !== undefined)
            recordGitHubReviewStage(log, correlationId, result !== undefined, body.findings.length);
          return result;
        },
        submit: (id, digest): Promise<GitHubReviewSubmitResult> =>
          submitReview(invocation, drafts, actionId, signal, id, digest),
        reply: (reply): Promise<GitHubReviewSubmitResult> =>
          replyReview(invocation, actionId, signal, reply),
      };
    },
  };
}
