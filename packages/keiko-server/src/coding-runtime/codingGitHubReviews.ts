import type { GitHubReviewConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
  gitHubReviewConfirmation,
  gitHubReviewEvent,
  publishGitHubReview,
  publishGitHubReviewReply,
  type GitHubReviewSubmitPorts,
  type GitHubReviewDraft,
  type GitHubReviewSubmitResult,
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
  readonly preview: (args: CatalogJsonObject) => GitHubReviewConfirmation | undefined;
  readonly authorize: (request: CodingGitHubNativeWrite) => boolean;
}

export interface CodingGitHubManagedContext extends ManagedMcpInvocationContext {
  readonly githubWrite?: CodingToolMutationConsumer;
}

interface Options {
  readonly store: UiStore;
  readonly transport: GitHubConnectionRuntime;
  readonly authority: CodingGitHubRunAuthority;
  readonly binding: CodingGitHubPodBinding;
  readonly current: () => boolean;
}

const REFUSED = { outcome: "refused", reason: "confirmation-required" } as const;
const MAX_GRANTS = 32;
interface Pending {
  readonly consumer: CodingToolMutationConsumer;
  readonly expiresAt: number;
  readonly turnRef: string;
}

function nativeWriteLive(options: Options): boolean {
  return (
    options.authority.signal?.aborted !== true &&
    options.current() &&
    options.authority.currentScopes("effect")?.includes("source-control.write") === true
  );
}

function visitDraft(
  drafts: ReturnType<typeof gitHubReviewDrafts>,
  args: CatalogJsonObject,
): GitHubReviewConfirmation | undefined {
  const { draftId, digest } = args;
  if (typeof draftId !== "string" || typeof digest !== "string") return undefined;
  const draft = drafts.find(draftId, digest);
  return draft === undefined
    ? undefined
    : gitHubReviewConfirmation(draft, gitHubReviewEvent(args.event) ?? "COMMENT");
}

function journalFor(
  options: Options,
  context: CodingGitHubManagedContext,
  operation: string,
): GitHubReviewSubmitPorts | undefined {
  const { binding, authority, store, transport } = options;
  const { runId } = authority;
  const consumer = context.githubWrite;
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
    failure: (error): void => {
      recordGitHubChatSourceError(undefined, runId, "authority", error);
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
    reply: async (reply): Promise<GitHubReviewSubmitResult> => {
      const ports = journalFor(options, context, GITHUB_REPLY_TO_REVIEW_COMMENT);
      if (ports === undefined) return REFUSED;
      const result = await publishGitHubReviewReply(ports, reply);
      recordGitHubReviewWorkflowOutcome(log, runId, "reply", result);
      return result;
    },
  };
}

export function createCodingGitHubReviews(options: Options): CodingGitHubReviewAdmission & {
  readonly consume: (
    tool: string,
    args: CatalogJsonObject,
  ) => CodingToolMutationConsumer | undefined;
  readonly session: (context: CodingGitHubManagedContext) => GitHubReviewToolSession;
} {
  const { runId } = options.authority;
  const drafts = gitHubReviewDrafts(
    options.store,
    `github-coding:${runId}`,
    sha256Hex(canonicalise(options.binding)),
  );
  const grants = new Map<string, Pending>();
  const preview = (args: CatalogJsonObject): GitHubReviewConfirmation | undefined =>
    nativeWriteLive(options) ? visitDraft(drafts, args) : undefined;
  return {
    preview,
    authorize: (request) => authorize(options, grants, request, preview),
    consume: (tool, args): CodingToolMutationConsumer | undefined => {
      const key = `${tool}:${sha256Hex(canonicalise(args))}`;
      const entry = grants.get(key);
      grants.delete(key);
      const currentTurn = options.store.codingHistory?.nativeTurn(runId);
      return entry !== undefined &&
        entry.turnRef === currentTurn?.turnRef &&
        entry.expiresAt > Date.now() &&
        nativeWriteLive(options)
        ? entry.consumer
        : undefined;
    },
    session: (context) => reviewTools(options, drafts, context),
  };
}

function authorize(
  options: Options,
  grants: Map<string, Pending>,
  request: CodingGitHubNativeWrite,
  preview: CodingGitHubReviewAdmission["preview"],
): boolean {
  if (!nativeWriteLive(options)) return false;
  const source = options.authority.currentInputAuthority?.();
  const turn = options.store.codingHistory?.nativeTurn(options.authority.runId);
  if (source === undefined || turn === undefined) return false;
  if (!confirmedTool(options, request, preview)) return false;
  const { sessionId, messageId, callId } = request;
  const argumentsDigest = sha256Hex(canonicalise(request.args));
  grants.set(`${request.toolName}:${argumentsDigest}`, {
    expiresAt: source.expiresAt,
    turnRef: turn.turnRef,
    consumer: {
      kind: "coding",
      runId: options.authority.runId,
      sessionId,
      messageId,
      callId,
      argumentsDigest,
    },
  });
  for (const key of grants.keys()) {
    if (grants.size <= MAX_GRANTS) break;
    grants.delete(key);
  }
  return true;
}

function confirmedTool(
  options: Options,
  request: CodingGitHubNativeWrite,
  preview: CodingGitHubReviewAdmission["preview"],
): boolean {
  if (request.toolName === GITHUB_REPLY_TO_REVIEW_COMMENT) return true;
  if (request.toolName !== GITHUB_SUBMIT_REVIEW) return false;
  const review = preview(request.args);
  if (review === undefined || sha256Hex(canonicalise(review)) !== request.reviewedDigest)
    return false;
  recordGitHubReviewWorkflow(options.transport.activityLog, options.authority.runId, {
    phase: "confirm",
    outcome: "completed",
    count: 1,
  });
  return true;
}
