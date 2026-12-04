import type { GitHubReviewConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
  gitHubReplyConfirmation,
  gitHubReviewConfirmation,
  gitHubReviewEvent,
  gitHubReviewReplyFromAccess,
  publishGitHubReview,
  publishGitHubReviewReply,
  readGitHubReviewReplyTarget,
  resolveGitHubReviewAccess,
  validateGitHubReviewPublication,
  type GitHubReadBinding,
  type GitHubReviewSubmitPorts,
  type GitHubReviewDraft,
  type GitHubReviewSubmitResult,
  type GitHubReviewSubmitFailure,
  type GitHubReviewToolSession,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { recordGitHubChatSourceError } from "../github/chatAuthority.js";
import {
  recordGitHubReviewStage,
  recordGitHubReviewWorkflow,
  recordGitHubReviewWorkflowOutcome,
} from "../github/reviewActivity.js";
import { gitHubReviewDrafts } from "../github/reviewDraftStore.js";
import { requestedReplyComment } from "../github/reviewIntent.js";
import { gitHubReviewJournal } from "../github/reviewJournal.js";
import type { GitHubConnectionRuntime } from "../github/wiring.js";
import type { CodingToolMutationConsumer } from "../store/chatToolMutationTypes.js";
import type { UiStore } from "../store/types.js";
import type { CodingGitHubPodBinding, CodingGitHubRunAuthority } from "./codingGitHubPodMcp.js";

export interface CodingGitHubNativeWrite {
  readonly toolName: string;
  readonly args: CatalogJsonObject;
  readonly sessionId: string;
  readonly messageId: string;
  readonly callId: string;
  readonly reviewedDigest?: string | undefined;
}

export interface CodingGitHubReviewAdmission {
  readonly preview: (
    tool: string,
    args: CatalogJsonObject,
    signal?: AbortSignal,
  ) => Promise<GitHubReviewConfirmation | { readonly reason: GitHubReviewSubmitFailure }>;
  readonly authorize: (request: CodingGitHubNativeWrite) => boolean;
}

export interface CodingGitHubManagedContext extends ManagedMcpInvocationContext {
  readonly githubWrite?: WriteGrant;
}

interface Options {
  readonly store: UiStore;
  readonly transport: GitHubConnectionRuntime;
  readonly authority: CodingGitHubRunAuthority;
  readonly binding: CodingGitHubPodBinding;
  readonly current: () => GitHubReadBinding | undefined;
}

const REFUSED = { outcome: "refused", reason: "confirmation-required" } as const;
const MAX_GRANTS = 32;
interface WriteGrant {
  readonly consumer: CodingToolMutationConsumer;
  readonly reviewedDigest?: string | undefined;
}
interface Pending extends WriteGrant {
  readonly expiresAt: number;
  readonly turnRef: string;
}

function nativeWriteLive(options: Options): boolean {
  return (
    options.authority.signal?.aborted !== true &&
    options.current() !== undefined &&
    options.authority.currentScopes("effect")?.includes("source-control.write") === true
  );
}

function findDraft(
  drafts: ReturnType<typeof gitHubReviewDrafts>,
  args: CatalogJsonObject,
): GitHubReviewDraft | undefined {
  const { draftId, digest } = args;
  if (typeof draftId !== "string" || typeof digest !== "string") return undefined;
  return drafts.find(draftId, digest);
}

function replyAllowed(options: Options, comment: unknown): boolean {
  const text = options.store.codingHistory?.currentNativeUserText(options.authority.runId);
  return (
    typeof comment === "number" && text !== undefined && requestedReplyComment(text) === comment
  );
}

function previewTransport(
  options: Options,
  signal: AbortSignal,
): Pick<GitHubReviewSubmitPorts, "read" | "current"> {
  const { binding, authority, transport } = options;
  const connection = { id: binding.connectionId, generation: binding.connectionGeneration };
  const current = (): boolean => !signal.aborted && nativeWriteLive(options);
  return {
    current,
    read: (query) =>
      transport.request(connection, query, { correlationId: authority.runId, signal, current }),
  };
}

type Preview = Awaited<ReturnType<CodingGitHubReviewAdmission["preview"]>>;

async function previewReply(
  options: Options,
  args: CatalogJsonObject,
  signal: AbortSignal,
): Promise<Preview> {
  if (!replyAllowed(options, args.comment)) return REFUSED;
  const ports = previewTransport(options, signal);
  const access = await resolveGitHubReviewAccess(
    {
      binding: options.current,
      request: (_binding, query) => ports.read(query),
    },
    GITHUB_REPLY_TO_REVIEW_COMMENT,
    args,
    {
      invocationId: options.authority.runId,
      correlationId: options.authority.runId,
      beforeEffect: ports.current,
      signal,
    },
  );
  if ("reason" in access) return access;
  if (access.pull.state === "closed") return { reason: "closed-pull-request" };
  const reply = gitHubReviewReplyFromAccess(access);
  if (reply === undefined) return { reason: "invalid-arguments" };
  const target = await readGitHubReviewReplyTarget(ports.read, reply);
  return "reason" in target ? target : gitHubReplyConfirmation(reply, target);
}

async function previewSubmission(
  options: Options,
  draft: GitHubReviewDraft,
  args: CatalogJsonObject,
  signal: AbortSignal,
): Promise<Preview> {
  const { read } = previewTransport(options, signal);
  const event = gitHubReviewEvent(args.event) ?? "COMMENT";
  const refusal = await validateGitHubReviewPublication(read, draft, event);
  return refusal === undefined ? gitHubReviewConfirmation(draft, event) : { reason: refusal };
}

function journalFor(
  options: Options,
  context: CodingGitHubManagedContext,
  operation: string,
): GitHubReviewSubmitPorts | undefined {
  const { binding, authority, store, transport } = options;
  const { runId } = authority;
  const consumer = context.githubWrite?.consumer;
  const turn = store.codingHistory?.nativeTurn(runId);
  const source = authority.currentInputAuthority?.();
  const journal = store.chatToolMutations;
  const write = transport.write;
  if (
    consumer === undefined ||
    turn === undefined ||
    source === undefined ||
    journal === undefined ||
    write === undefined
  )
    return undefined;
  const connection = { id: binding.connectionId, generation: binding.connectionGeneration };
  const current = (): boolean =>
    nativeWriteLive(options) && context.beforeEffect() && !context.signal.aborted;
  const request = { correlationId: runId, signal: context.signal, current };
  return {
    current,
    consume: current,
    read: (operation) => transport.request(connection, operation, request),
    write: (operation) => write(connection, operation, request),
    journal: gitHubReviewJournal(journal, {
      ...turn,
      consumer,
      actorId: source.principalDigest,
      authorityDigest: source.authority.envelopeDigest,
      configurationDigest: sha256Hex(canonicalise(binding)),
      correlationId: runId,
      toolName: operation,
      operation,
    }),
    failureLog: {
      record: (error): void => {
        recordGitHubChatSourceError(undefined, runId, "authority", error);
      },
    },
  };
}

function reviewTools(
  options: Options,
  drafts: ReturnType<typeof gitHubReviewDrafts>,
  context: CodingGitHubManagedContext,
): GitHubReviewToolSession {
  const log = options.transport.activityLog;
  const { runId } = options.authority;
  return {
    stage: (review, preview): GitHubReviewDraft | undefined => {
      const draft = drafts.stage(review);
      recordGitHubReviewStage(log, runId, draft !== undefined, preview.findings.length);
      return draft;
    },
    submit: async (id, digest, event = "COMMENT"): Promise<GitHubReviewSubmitResult> => {
      const ports = journalFor(options, context, GITHUB_SUBMIT_REVIEW);
      const draft = drafts.find(id, digest);
      if (ports === undefined || draft === undefined) return REFUSED;
      const result = await publishGitHubReview(ports, draft, event);
      recordGitHubReviewWorkflowOutcome(log, runId, "submit", result);
      return result;
    },
    reply: (reply) => nativeReply(options, context, reply),
  };
}

async function nativeReply(
  options: Options,
  context: CodingGitHubManagedContext,
  reply: Parameters<GitHubReviewToolSession["reply"]>[0],
): Promise<GitHubReviewSubmitResult> {
  const ports = journalFor(options, context, GITHUB_REPLY_TO_REVIEW_COMMENT);
  if (ports === undefined || !replyAllowed(options, reply.comment)) return REFUSED;
  const reviewed = context.githubWrite?.reviewedDigest;
  if (reviewed === undefined)
    return recordReply(options, await publishGitHubReviewReply(ports, reply));
  const target = await readGitHubReviewReplyTarget(ports.read, reply);
  if ("reason" in target)
    return recordReply(options, { outcome: "refused", reason: target.reason });
  if (sha256Hex(canonicalise(gitHubReplyConfirmation(reply, target))) !== reviewed)
    return recordReply(options, REFUSED);
  return recordReply(options, await publishGitHubReviewReply(ports, reply, target));
}

function recordReply(options: Options, result: GitHubReviewSubmitResult): GitHubReviewSubmitResult {
  recordGitHubReviewWorkflowOutcome(
    options.transport.activityLog,
    options.authority.runId,
    "reply",
    result,
  );
  return result;
}

export function createCodingGitHubReviews(options: Options): CodingGitHubReviewAdmission & {
  readonly consume: (tool: string, args: CatalogJsonObject) => WriteGrant | undefined;
  readonly session: (context: CodingGitHubManagedContext) => GitHubReviewToolSession;
} {
  const { runId } = options.authority;
  const drafts = gitHubReviewDrafts(
    options.store,
    `github-coding:${runId}`,
    sha256Hex(canonicalise(options.binding)),
  );
  const grants = new Map<string, Pending>();
  return {
    preview: (tool, args, signal = new AbortController().signal): Promise<Preview> => {
      if (!nativeWriteLive(options) || signal.aborted) return Promise.resolve(REFUSED);
      if (tool === GITHUB_REPLY_TO_REVIEW_COMMENT) return previewReply(options, args, signal);
      const draft = tool === GITHUB_SUBMIT_REVIEW ? findDraft(drafts, args) : undefined;
      return draft === undefined
        ? Promise.resolve(REFUSED)
        : previewSubmission(options, draft, args, signal);
    },
    authorize: (request) => authorize(options, grants, request, drafts),
    consume: (tool, args): WriteGrant | undefined => {
      const key = `${tool}:${sha256Hex(canonicalise(args))}`;
      const entry = grants.get(key);
      grants.delete(key);
      const currentTurn = options.store.codingHistory?.nativeTurn(runId);
      return entry !== undefined &&
        entry.turnRef === currentTurn?.turnRef &&
        entry.expiresAt > Date.now() &&
        nativeWriteLive(options)
        ? entry
        : undefined;
    },
    session: (context) => reviewTools(options, drafts, context),
  };
}

function authorize(
  options: Options,
  grants: Map<string, Pending>,
  request: CodingGitHubNativeWrite,
  drafts: ReturnType<typeof gitHubReviewDrafts>,
): boolean {
  if (!nativeWriteLive(options)) return false;
  const source = options.authority.currentInputAuthority?.();
  const turn = options.store.codingHistory?.nativeTurn(options.authority.runId);
  if (source === undefined || turn === undefined) return false;
  if (!confirmedTool(options, request, drafts)) return false;
  const { sessionId, messageId, callId } = request;
  const argumentsDigest = sha256Hex(canonicalise(request.args));
  return reserveNativeReview(grants, request.toolName, {
    expiresAt: source.expiresAt,
    turnRef: turn.turnRef,
    reviewedDigest: request.reviewedDigest,
    consumer: {
      kind: "coding",
      runId: options.authority.runId,
      sessionId,
      messageId,
      callId,
      argumentsDigest,
    },
  });
}

function reserveNativeReview(grants: Map<string, Pending>, tool: string, next: Pending): boolean {
  const key = `${tool}:${next.consumer.argumentsDigest}`;
  const pending = grants.get(key);
  if (pending?.turnRef === next.turnRef && pending.expiresAt > Date.now())
    return sameNativeReviewCall(pending, next);
  grants.set(key, next);
  for (const key of grants.keys()) {
    if (grants.size <= MAX_GRANTS) break;
    grants.delete(key);
  }
  return true;
}

function sameNativeReviewCall(pending: Pending, next: Pending): boolean {
  const left = pending.consumer;
  const right = next.consumer;
  return (
    left.sessionId === right.sessionId &&
    left.messageId === right.messageId &&
    left.callId === right.callId &&
    pending.reviewedDigest === next.reviewedDigest
  );
}

function confirmedTool(
  options: Options,
  request: CodingGitHubNativeWrite,
  drafts: ReturnType<typeof gitHubReviewDrafts>,
): boolean {
  if (request.toolName === GITHUB_REPLY_TO_REVIEW_COMMENT)
    return replyAllowed(options, request.args.comment);
  if (request.toolName !== GITHUB_SUBMIT_REVIEW) return false;
  const draft = findDraft(drafts, request.args);
  if (draft === undefined) return false;
  const review = gitHubReviewConfirmation(
    draft,
    gitHubReviewEvent(request.args.event) ?? "COMMENT",
  );
  if (sha256Hex(canonicalise(review)) !== request.reviewedDigest) return false;
  recordGitHubReviewWorkflow(options.transport.activityLog, options.authority.runId, {
    phase: "confirm",
    outcome: "completed",
    count: 1,
  });
  return true;
}
