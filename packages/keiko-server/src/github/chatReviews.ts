import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type {
  ChatToolAuthorityEnvelope,
  ChatToolWriteApprovalView,
  EditorAgentGovernedAuthorityReference,
  GitHubChatToolAuthoritySubject,
} from "@oscharko-dev/keiko-contracts";
import type {
  GitHubEverydayWriteOperation,
  GitHubReviewConfirmation,
  GitHubReviewEvent,
  GitHubReviewLanguage,
  GitHubReviewPublicationChoice,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
  gitHubReviewEffectKey,
  checkGitHubReviewJournal,
  gitHubReviewReplyBodyDigest,
  gitHubReviewReplyTargetKey,
  gitHubReviewConfirmation,
  gitHubReplyConfirmation,
  publishGitHubReview,
  publishGitHubReviewReply,
  validateGitHubReviewPublicationResult,
  validateGitHubReviewReplyPublication,
  type GitHubEverydayWriteInput,
  type GitHubReviewDraft,
  type StagedGitHubReview,
  type GitHubReviewSubmitFailure,
  type GitHubReviewSubmitResult,
  type GitHubReviewSubmitPorts,
  type GitHubReviewToolSession,
} from "@oscharko-dev/keiko-connectors/github-provider";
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
import { executeChatGitHubWrite } from "./chatEverydayWrites.js";
import { createCardlessRerunLimit, exactGitHubWriteEffect } from "./chatWriteEffect.js";
import {
  gitHubMutationApprovalDigest,
  gitHubReviewApprovalDigest,
} from "./reviewApprovalDigest.js";
import {
  recordGitHubReviewStageRefusal,
  recordGitHubReviewStage,
  recordGitHubReviewWorkflow,
  recordGitHubReviewWorkflowOutcome,
} from "./reviewActivity.js";
import { gitHubReviewDrafts } from "./reviewDraftStore.js";
import {
  requestedChatReplyComment,
  requestsGitHubChange,
  requestedReplyComment,
  requestedReviewEvent,
} from "./reviewIntent.js";
import { gitHubReviewJournal } from "./reviewJournal.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";

interface ChatReviewOptions {
  readonly deps: UiHandlerDeps;
  readonly message: ChatMessage;
  readonly effectiveMode: ChatToolAuthorityEnvelope["effectiveMode"];
  readonly subject: GitHubChatToolAuthoritySubject;
  readonly authority: EditorAgentGovernedAuthorityReference;
  readonly pod: ResolvedGitHubPod;
  readonly correlationId: string;
  readonly current: () => boolean;
  readonly consent: () => GitHubWaitForConsent | undefined;
  readonly reviewLanguage?: GitHubReviewLanguage | undefined;
  readonly publicationChoice?: GitHubReviewPublicationChoice | undefined;
}

export type GitHubPublicationAction =
  | { readonly kind: "message"; readonly content: string }
  | {
      readonly kind: "submit";
      readonly choice: GitHubReviewPublicationChoice;
      readonly language: GitHubReviewLanguage;
    };

export interface GitHubChatReviews {
  readonly write?: (
    input: GitHubEverydayWriteInput,
    actionId: string,
    signal: AbortSignal,
    beforeEffect: () => boolean,
  ) => Promise<ManagedMcpToolResult>;
  readonly forInvocation: (
    actionId: string,
    signal: AbortSignal,
    beforeEffect: () => boolean,
  ) => GitHubReviewToolSession;
  readonly guidance: () => string | undefined;
  readonly publication?: () => GitHubPublicationAction | undefined;
  readonly allows: (operation: string) => boolean;
}

type ReviewOperation =
  | typeof GITHUB_SUBMIT_REVIEW
  | typeof GITHUB_REPLY_TO_REVIEW_COMMENT
  | GitHubEverydayWriteOperation;
function writeIdentity(
  invocationId: string,
  operation: ReviewOperation,
  argumentsDigest: string,
  githubReview: GitHubReviewConfirmation,
): GitHubReviewWriteIdentity {
  return {
    invocationId,
    operation,
    githubReview,
    actionDigest: gitHubReviewApprovalDigest(operation, argumentsDigest, githubReview),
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
): Promise<ConfirmationDecision> {
  const { deps, subject, authority, correlationId } = options;
  const registry = deps.atlassianActionApprovalRegistry;
  if (registry === undefined) return { reason: "confirmation-unavailable" };
  if (!options.current() || signal.aborted) return { reason: "approval-stale" };
  const decision = requestGitHubReviewApproval(
    deps,
    subject.chatId,
    authority,
    action,
    new Date().toISOString(),
    correlationId,
  );
  if (decision.kind === "allowed") return allowedWriteGuard(options, action);
  if (decision.kind === "denied" || decision.kind === "claimed")
    return { reason: "approval-stale" };
  if (decision.kind === "review-required") {
    const wait = options.consent();
    if (wait === undefined) {
      registry.revokeChatWriteApproval(decision.approval.approvalId, correlationId);
      return { reason: "confirmation-unavailable" };
    }
    await wait(decision.approval, signal);
  }
  return settledConfirmationGuard(options, registry, action, decision.approval);
}

function allowedWriteGuard(
  options: ChatReviewOptions,
  action: GitHubReviewWriteIdentity,
): ConfirmationDecision {
  const text = options.message.content;
  if (action.githubMutation !== undefined)
    return { current: options.current, consume: options.current };
  const target = action.githubReview.replyTo;
  return target !== undefined && requestedReplyComment(text, true) === target.id
    ? { current: options.current, consume: options.current }
    : { reason: "confirmation-required" };
}

function settledConfirmationGuard(
  options: ChatReviewOptions,
  registry: Registry,
  action: GitHubReviewWriteIdentity,
  approval: ChatToolWriteApprovalView,
): ConfirmationDecision {
  const guard = confirmationGuard(options, registry, action, approval);
  if (guard.current()) return guard;
  const retained = registry.getChatWriteApproval(approval.approvalId, options.correlationId);
  return inactiveConfirmation(retained?.approval.state);
}

function inactiveConfirmation(
  state: ChatToolWriteApprovalView["state"] | undefined,
): ConfirmationDecision {
  if (state === "rejected") return { reason: "confirmation-declined" };
  return {
    reason: state === "expired" || state === undefined ? "approval-expired" : "approval-stale",
  };
}

function newJournal(
  options: ChatReviewOptions,
  operation: ReviewOperation,
  issueStateDecision?: {
    readonly priorChatId: string;
    readonly priorTurnRef: string;
    readonly effect: string;
  },
): ReturnType<typeof gitHubReviewJournal> | undefined {
  const { deps, message, subject, authority, correlationId } = options;
  const store = deps.store.chatToolMutations;
  if (store === undefined || message.canonicalTurnRef === undefined) return undefined;
  return gitHubReviewJournal(store, {
    ...(issueStateDecision === undefined ? {} : { issueStateDecision }),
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
const DECLINED = "confirmation-declined";
// Refused without a card: the person declined the same change earlier in this turn.
const DECLINED_EARLIER = "confirmation-declined-earlier";
const DECLINED_EARLIER_REVIEW = { outcome: "refused", reason: DECLINED_EARLIER } as const;
const reviewDeclined = (result: GitHubReviewSubmitResult): boolean =>
  result.outcome === "refused" && result.reason === DECLINED;
type Drafts = ReturnType<typeof gitHubReviewDrafts>;

type WriteGuard = Pick<GitHubReviewSubmitPorts, "current" | "consume">;
type ConfirmationDecision = WriteGuard | { readonly reason: GitHubReviewSubmitFailure };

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
    failureLog: {
      record: (error): void => {
        recordGitHubChatSourceError(deps.diagnostics, correlationId, "write", error);
      },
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

function writeTransportRefusal(options: ChatReviewOptions): GitHubReviewSubmitResult {
  const reason =
    options.deps.store.chatToolMutations === undefined ||
    options.message.canonicalTurnRef === undefined
      ? "storage-unavailable"
      : "authorization-changed";
  return { outcome: "refused", reason };
}

async function submitGuard(
  options: ChatReviewOptions,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  invocationId: string,
  signal: AbortSignal,
  argumentsDigest: string,
): Promise<ConfirmationDecision> {
  const action = writeIdentity(
    invocationId,
    GITHUB_SUBMIT_REVIEW,
    argumentsDigest,
    gitHubReviewConfirmation(draft, event),
  );
  const guard = await takeApproval(options, action, signal);
  const log = options.deps.githubConnections?.activityLog;
  if (!("reason" in guard) && log !== undefined)
    recordGitHubReviewWorkflow(log, options.correlationId, {
      phase: "confirm",
      outcome: "completed",
      count: 1,
    });
  return guard;
}

async function observeReview(
  options: ChatReviewOptions,
  drafts: Drafts,
  ports: ChatReviewTransport,
  draft: GitHubReviewDraft,
  event: GitHubReviewEvent,
  key: string,
): Promise<GitHubReviewSubmitResult> {
  const readOnly = guardedWritePorts(ports, { current: options.current, consume: () => false });
  const result = await publishGitHubReview(readOnly, draft, event);
  if (
    result.outcome === "observed" &&
    result.journalStatus === undefined &&
    ports.journal.owns(key)
  )
    drafts.complete(draft.id);
  return reportWorkflow(options, "readback", result);
}

function publicationEvent(
  options: ChatReviewOptions,
  id: string,
  digest: string,
): GitHubReviewEvent | undefined {
  const choice = options.publicationChoice;
  if (choice === undefined) return requestedReviewEvent(options.message.content);
  return choice.draftId === id && choice.digest === digest ? choice.event : undefined;
}

async function submitReview(
  options: ChatReviewOptions,
  drafts: Drafts,
  invocationId: string,
  signal: AbortSignal,
  id: string,
  digest: string,
  argumentsDigest: string,
): Promise<GitHubReviewSubmitResult> {
  const ports = chatWritePorts(options, GITHUB_SUBMIT_REVIEW, signal);
  const draft = drafts.read(id, digest);
  const event = publicationEvent(options, id, digest);
  if (draft === undefined || event === undefined)
    return reportWorkflow(options, "confirm", NOT_CONFIRMED);
  if (ports === undefined)
    return reportWorkflow(options, "confirm", writeTransportRefusal(options));
  const key = gitHubReviewEffectKey(draft, event);
  if (ports.journal.state(key) !== "fresh")
    return observeReview(options, drafts, ports, draft, event, key);
  const journal = checkGitHubReviewJournal(ports, key);
  if (journal !== undefined)
    return reportWorkflow(options, "confirm", { outcome: "refused", reason: journal });
  const invalid = await validateGitHubReviewPublicationResult(ports.read, draft, event);
  if (invalid !== undefined) return reportWorkflow(options, "confirm", invalid);
  const guard = await submitGuard(options, draft, event, invocationId, signal, argumentsDigest);
  if ("reason" in guard)
    return reportWorkflow(options, "confirm", { outcome: "refused", reason: guard.reason });
  const result = await publishGitHubReview(guardedWritePorts(ports, guard), draft, event);
  if (result.outcome === "published" && result.journalStatus === undefined) drafts.complete(id);
  return reportWorkflow(options, "submit", result);
}

type Reply = Parameters<GitHubReviewToolSession["reply"]>[0];

async function replyReview(
  options: ChatReviewOptions,
  invocationId: string,
  signal: AbortSignal,
  reply: Reply,
  argumentsDigest: string,
): Promise<GitHubReviewSubmitResult> {
  const ports = chatWritePorts(options, GITHUB_REPLY_TO_REVIEW_COMMENT, signal);
  if (
    requestedChatReplyComment(options.message.content, options.effectiveMode) !== reply.comment ||
    reply.body.length === 0
  )
    return reportWorkflow(options, "reply", NOT_CONFIRMED);
  if (ports === undefined) return reportWorkflow(options, "reply", writeTransportRefusal(options));
  const key = gitHubReviewReplyTargetKey(reply);
  const bodyDigest = gitHubReviewReplyBodyDigest(reply);
  if (ports.journal.state(key, bodyDigest) !== "fresh") {
    const readOnly = guardedWritePorts(ports, { current: options.current, consume: () => false });
    const result = await publishGitHubReviewReply(readOnly, reply);
    return reportWorkflow(options, "readback", result);
  }
  const blocked = checkGitHubReviewJournal(ports, key, bodyDigest);
  const target =
    blocked === undefined
      ? await validateGitHubReviewReplyPublication(ports.read, reply)
      : { reason: blocked };
  if ("reason" in target)
    return reportWorkflow(options, "reply", { outcome: "refused", reason: target.reason });
  const action = writeIdentity(
    invocationId,
    GITHUB_REPLY_TO_REVIEW_COMMENT,
    argumentsDigest,
    gitHubReplyConfirmation(reply, target),
  );
  const guard = await takeApproval(options, action, signal);
  if ("reason" in guard)
    return reportWorkflow(options, "confirm", { outcome: "refused", reason: guard.reason });
  const result = await publishGitHubReviewReply(guardedWritePorts(ports, guard), reply, target);
  return reportWorkflow(options, "reply", result);
}

function reviewGuidance(options: ChatReviewOptions, current: GitHubReviewDraft): string {
  const { correlationId } = options;
  const log = options.deps.githubConnections?.activityLog;
  if (log !== undefined)
    recordGitHubReviewWorkflow(log, correlationId, {
      phase: "name",
      outcome: "completed",
      count: 1,
    });
  return `A review draft is open for ${current.repository.owner}/${current.repository.name} #${String(current.number)}. The person can choose how to publish from the draft card. Keep answers free of internal tool names and identifiers.`;
}

function publicationAction(
  options: ChatReviewOptions,
  drafts: Drafts,
): GitHubPublicationAction | undefined {
  const selected = options.publicationChoice;
  const event = selected?.event ?? requestedReviewEvent(options.message.content);
  if (event === undefined) return undefined;
  const language = options.reviewLanguage ?? "en";
  const draft =
    selected === undefined ? drafts.latest() : drafts.read(selected.draftId, selected.digest);
  if (draft !== undefined)
    return { kind: "submit", choice: { draftId: draft.id, digest: draft.digest, event }, language };
  reportWorkflow(options, "confirm", NOT_CONFIRMED);
  return { kind: "message", content: publicationDraftMissing(language, selected !== undefined) };
}

function publicationDraftMissing(language: GitHubReviewLanguage, selected: boolean): string {
  if (selected) {
    return language === "de"
      ? "Dieser Review-Entwurf ist nicht mehr verfügbar. Soll ich einen neuen vorbereiten?"
      : "This review draft is no longer available. Would you like me to prepare a new one?";
  }
  return language === "de"
    ? "Es gibt noch keinen Review-Entwurf. Soll ich einen vorbereiten?"
    : "There is no review draft yet. Would you like me to prepare one?";
}

function allowsReviewOperation(
  options: ChatReviewOptions,
  drafts: Drafts,
  operation: string,
): boolean {
  const text = options.message.content;
  if (operation === "github.stage-review") return true;
  if (operation === GITHUB_SUBMIT_REVIEW) {
    const choice = options.publicationChoice;
    return choice === undefined
      ? requestedReviewEvent(text) !== undefined && drafts.latest() !== undefined
      : drafts.read(choice.draftId, choice.digest) !== undefined;
  }
  return (
    operation === GITHUB_REPLY_TO_REVIEW_COMMENT &&
    requestedChatReplyComment(text, options.effectiveMode) !== undefined
  );
}

const DECLINED_CHANGE_MESSAGE =
  "The person declined this change, so nothing was changed. Do not ask for it again in this turn; tell the person it was not done.";
const DECLINED_EARLIER_MESSAGE =
  "Not shown: the person declined this same change earlier in this turn, so nothing was changed. Do not ask for it again in this turn; tell the person it was not done and that they can ask for it in a new message.";

/** One exact change: its kind, repository and the digest of every argument it carries. */
type WriteTarget = readonly [operation: string, repositoryId: number, argumentsDigest: string];

/**
 * A person's decline stands for the rest of the turn: the exact same change is refused without a
 * second card, whichever tool invocation asks. Any other change, on that item or another, and the
 * same kind of change with other details, still gets its own card.
 */
type TurnDeclines = <T>(
  target: WriteTarget | undefined,
  run: () => Promise<T>,
  declined: (result: T) => boolean,
  refuse: () => T,
) => Promise<T>;

function turnDeclines(): TurnDeclines {
  const targets = new Set<string>();
  return async (target, run, declined, refuse) => {
    const key = target === undefined ? undefined : JSON.stringify(target);
    if (key !== undefined && targets.has(key)) return refuse();
    const result = await run();
    if (key !== undefined && declined(result)) targets.add(key);
    return result;
  };
}

function changeTarget(input: GitHubEverydayWriteInput): WriteTarget {
  return [input.operation, input.repository.id, input.argumentsDigest];
}

function declinedChange(
  input: GitHubEverydayWriteInput,
  reason: typeof DECLINED | typeof DECLINED_EARLIER,
): ManagedMcpToolResult {
  return {
    isError: true,
    data: {
      outcome: "refused",
      operation: input.operation,
      reason,
      message: reason === DECLINED ? DECLINED_CHANGE_MESSAGE : DECLINED_EARLIER_MESSAGE,
    },
  };
}

function everydayWrite(
  options: ChatReviewOptions,
  declines: TurnDeclines,
): NonNullable<GitHubChatReviews["write"]> {
  const write = writeOnce(options);
  return async (input, invocationId, signal, beforeEffect) => {
    const declined = (result: ManagedMcpToolResult): boolean => result.data.reason === DECLINED;
    const result = await declines(
      changeTarget(input),
      () => write(input, invocationId, signal, beforeEffect),
      declined,
      () => declinedChange(input, DECLINED_EARLIER),
    );
    return declined(result) ? declinedChange(input, DECLINED) : result;
  };
}

function writeOnce(options: ChatReviewOptions): NonNullable<GitHubChatReviews["write"]> {
  const cardlessRerun = createCardlessRerunLimit();
  return async (input, invocationId, signal, beforeEffect) => {
    const text = options.message.content;
    if (!requestsGitHubChange(text))
      return {
        isError: true,
        data: { outcome: "refused", operation: input.operation, reason: "confirmation-required" },
      };
    const current = (): boolean => options.current() && beforeEffect() && !signal.aborted;
    const invocation = { ...options, current };
    const ports = chatWritePorts(invocation, input.operation, signal);
    const store = options.deps.store.chatToolMutations;
    if (ports === undefined || store === undefined)
      return {
        isError: true,
        data: {
          outcome: "refused",
          operation: input.operation,
          reason: "confirmation-unavailable",
        },
      };
    return await executeChatGitHubWrite(input, {
      failureLog: ports.failureLog,
      issueDecisionJournal: (decision) => newJournal(invocation, input.operation, decision),
      text,
      store,
      journal: ports.journal,
      read: ports.read,
      write: ports.write,
      confirm: (githubMutation, requireDecision) =>
        takeApproval(
          invocation,
          {
            invocationId,
            operation: input.operation,
            githubMutation,
            ...(requireDecision !== true &&
            exactGitHubWriteEffect(text, input) &&
            cardlessRerun(input)
              ? {}
              : { githubEffectAmbiguous: true }),
            actionDigest: gitHubMutationApprovalDigest(input.argumentsDigest, githubMutation),
          },
          signal,
        ),
    });
  };
}

interface ReviewTurn {
  readonly options: ChatReviewOptions;
  readonly drafts: Drafts;
  readonly declines: TurnDeclines;
}

function reviewToolSession(
  { options, drafts, declines }: ReviewTurn,
  actionId: string,
  signal: AbortSignal,
  guard: () => boolean,
): GitHubReviewToolSession {
  const { correlationId } = options;
  const log = options.deps.githubConnections?.activityLog;
  const invocation = {
    ...options,
    current: (): boolean => options.current() && guard() && !signal.aborted,
  };
  return {
    stageRefused: (reason, count): void => {
      if (log !== undefined) recordGitHubReviewStageRefusal(log, correlationId, reason, count);
    },
    stage: (review, body): StagedGitHubReview | undefined => {
      const result = drafts.stage(review);
      if (log !== undefined)
        recordGitHubReviewStage(
          log,
          correlationId,
          result !== undefined,
          body,
          result?.replacedDraftId === undefined ? 0 : 1,
        );
      return result;
    },
    submit: (id, digest, _event, argumentsDigest): Promise<GitHubReviewSubmitResult> => {
      const draft = drafts.read(id, digest);
      return declines(
        draft === undefined
          ? undefined
          : [GITHUB_SUBMIT_REVIEW, draft.repository.id, argumentsDigest],
        () => submitReview(invocation, drafts, actionId, signal, id, digest, argumentsDigest),
        reviewDeclined,
        () => reportWorkflow(invocation, "confirm", DECLINED_EARLIER_REVIEW),
      );
    },
    reply: (reply, argumentsDigest): Promise<GitHubReviewSubmitResult> => {
      return declines(
        [GITHUB_REPLY_TO_REVIEW_COMMENT, reply.access.pull.repository.id, argumentsDigest],
        () => replyReview(invocation, actionId, signal, reply, argumentsDigest),
        reviewDeclined,
        () => reportWorkflow(invocation, "reply", DECLINED_EARLIER_REVIEW),
      );
    },
  };
}

export function createGitHubChatReviews(options: ChatReviewOptions): GitHubChatReviews {
  const { deps, subject } = options;
  const drafts = gitHubReviewDrafts(
    deps.store,
    `github-chat:${subject.chatId}`,
    subject.configurationDigest,
  );
  const declines = turnDeclines();
  return {
    write: everydayWrite(options, declines),
    publication: () => publicationAction(options, drafts),
    allows: (operation) =>
      operation === "github.write"
        ? requestsGitHubChange(options.message.content)
        : allowsReviewOperation(options, drafts, operation),
    guidance: (): string | undefined => {
      const current = drafts.latest();
      return current === undefined ? undefined : reviewGuidance(options, current);
    },
    forInvocation: (actionId, signal, guard): GitHubReviewToolSession =>
      reviewToolSession({ options, drafts, declines }, actionId, signal, guard),
  };
}
