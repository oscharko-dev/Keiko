import type { CodingWorkbenchNativeGitHubThread } from "@oscharko-dev/keiko-contracts";
import type { GitHubReviewConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
  checkGitHubReviewJournal,
  type GitHubEverydayWriteInput,
  resolveGitHubRepository,
  gitHubReplyConfirmation,
  gitHubReviewConfirmation,
  gitHubReviewEffectKey,
  gitHubReviewEvent,
  gitHubReviewReplyFromAccess,
  gitHubReviewReplyTargetKey,
  gitHubReviewReplyBodyDigest,
  publishGitHubReview,
  publishGitHubReviewReply,
  readGitHubReviewReplyTarget,
  describeGitHubThread,
  resolveGitHubReviewAccess,
  validateGitHubReviewPublicationResult,
  validateGitHubReviewReplyPublication,
  type GitHubReadBinding,
  type GitHubReviewSubmitPorts,
  type GitHubReviewDraft,
  type StagedGitHubReview,
  type GitHubReviewSubmitResult,
  type GitHubReviewDelta,
  type GitHubReviewSubmitFailure,
  type GitHubReviewToolSession,
  type GitHubThreadTarget,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { recordGitHubChatSourceError } from "../github/chatAuthority.js";
import {
  recordGitHubReviewStageRefusal,
  recordGitHubReviewStage,
  recordGitHubReviewWorkflow,
  recordGitHubReviewWorkflowOutcome,
} from "../github/reviewActivity.js";
import { gitHubReviewDrafts } from "../github/reviewDraftStore.js";
import { gitHubNativeReviewDigest } from "../github/reviewApprovalDigest.js";
import { executeChatGitHubWrite } from "../github/chatEverydayWrites.js";
import { requestedReplyComment } from "../github/reviewIntent.js";
import { gitHubReviewJournal } from "../github/reviewJournal.js";
import type { GitHubConnectionRuntime } from "../github/wiring.js";
import type { CodingToolMutationConsumer } from "../store/chatToolMutationTypes.js";
import type { UiStore } from "../store/types.js";
import type { CodingGitHubPodBinding, CodingGitHubRunAuthority } from "./codingGitHubPodMcp.js";
import type { CodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";

import { sameGitHubNativeCall, type GitHubNativeCall } from "./codingGitHubNativeCall.js";

export interface CodingGitHubNativeWrite extends GitHubNativeCall {
  readonly toolName: string;
  readonly args: CatalogJsonObject;
  readonly proof?: CodingGitHubReviewProof | undefined;
}

export interface CodingGitHubReviewProof {
  readonly digest: string;
  readonly turnRef: string;
}

interface ThreadPreview {
  readonly proof: CodingGitHubReviewProof;
  readonly resources: readonly string[];
  /** The same target as named facts, so the approval card reads like Chat's (#4612). */
  readonly thread: CodingWorkbenchNativeGitHubThread;
}
/**
 * What describing a thread yields: its target, the closed reason GitHub could not show it, or
 * nothing when the run holds no live binding for it.
 */
export type CodingGitHubThreadDescription =
  GitHubThreadTarget | { readonly reason: GitHubReviewSubmitFailure } | undefined;

export interface CodingGitHubReviewAdmission {
  readonly previewThread?: (args: CatalogJsonObject) => ThreadPreview | undefined;
  /** The thread's file, line and opening comment, read from GitHub so the approval names them. */
  readonly describeThread?: (
    args: CatalogJsonObject,
    signal: AbortSignal,
  ) => Promise<CodingGitHubThreadDescription>;
  readonly preview: (
    tool: string,
    args: CatalogJsonObject,
    signal?: AbortSignal,
  ) => Promise<
    { readonly confirmation: GitHubReviewConfirmation; readonly turnRef: string } | PreviewRefusal
  >;
  readonly authorize: (request: CodingGitHubNativeWrite) => boolean;
}

export interface CodingGitHubManagedContext extends ManagedMcpInvocationContext {
  readonly githubNativeCall?: GitHubNativeCall;
  readonly githubWrite?: WriteGrant;
}

interface Options {
  readonly store: UiStore;
  readonly snapshots?: Pick<CodingRuntimeSnapshotStore, "get"> | undefined;
  readonly transport: GitHubConnectionRuntime;
  readonly authority: CodingGitHubRunAuthority;
  readonly binding: CodingGitHubPodBinding;
  readonly current: () => GitHubReadBinding | undefined;
}

const REFUSED = { outcome: "refused", reason: "confirmation-required" } as const;
const MAX_GRANTS = 32;
const APPROVAL_TTL_MS = 5 * 60_000;
interface WriteGrant {
  readonly consumer: CodingToolMutationConsumer;
  readonly reviewedDigest?: string | undefined;
  readonly expiresAt: number;
  readonly turnRef: string;
}

function currentTurn(
  options: Options,
): ReturnType<NonNullable<UiStore["codingHistory"]>["nativeTurn"]> {
  return options.store.codingHistory?.nativeTurn(options.authority.runId);
}

function currentGrant(options: Options, grant: WriteGrant): boolean {
  return (
    grant.expiresAt > Date.now() &&
    grant.turnRef === currentTurn(options)?.turnRef &&
    nativeWriteLive(options)
  );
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
  return drafts.read(draftId, digest);
}

function replyAllowed(options: Options, comment: unknown, bareCommand = false): boolean {
  const text = options.store.codingHistory?.currentNativeUserText(options.authority.runId);
  return (
    typeof comment === "number" &&
    text !== undefined &&
    requestedReplyComment(text, bareCommand) === comment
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

/** A refusal keeps the counts Keiko computed when the pull request's head moved. */
interface PreviewRefusal {
  readonly reason: GitHubReviewSubmitFailure;
  readonly headDelta?: GitHubReviewDelta;
}
type PreviewTarget = GitHubReviewConfirmation | PreviewRefusal;

function codingReviewJournal(
  options: Options,
  operation: string,
  consumer?: CodingToolMutationConsumer,
): Pick<GitHubReviewSubmitPorts, "journal" | "failureLog"> | undefined {
  const { binding, authority, store } = options;
  const { runId } = authority;
  const turn = currentTurn(options);
  const source = authority.currentInputAuthority?.();
  const snapshot = options.snapshots?.get(runId);
  const journal = store.chatToolMutations;
  if (
    turn === undefined ||
    source === undefined ||
    snapshot?.operatorDigest !== source.principalDigest ||
    journal === undefined
  )
    return undefined;
  return {
    journal: gitHubReviewJournal(journal, {
      ...turn,
      ...(consumer === undefined ? {} : { consumer }),
      actorId: snapshot.operatorDigest,
      authorityDigest: snapshot.authorityDigest,
      configurationDigest: sha256Hex(canonicalise(binding)),
      correlationId: runId,
      toolName: operation,
      operation,
    }),
    failureLog: {
      record: (error): void => {
        recordGitHubChatSourceError(undefined, runId, "write", error);
      },
    },
  };
}

async function nativeJournalRefusal(
  options: Options,
  operation: string,
  key: string,
  transport: ReturnType<typeof previewTransport>,
  readback: (ports: GitHubReviewSubmitPorts) => Promise<GitHubReviewSubmitResult>,
  bodyDigest?: string,
): Promise<GitHubReviewSubmitFailure | undefined> {
  const journal = codingReviewJournal(options, operation);
  if (journal === undefined) return nativePortsFailure(options);
  const state = journal.journal.state(key, bodyDigest);
  if (state === "fresh") return checkGitHubReviewJournal(journal, key, bodyDigest);
  if (state === "rejected") return "review-rejected";
  if (state === "not-dispatched") return "confirmation-required";
  const result = await readback({
    ...transport,
    ...journal,
    consume: () => false,
    write: () => Promise.reject(new Error("GitHub review readback cannot dispatch")),
  });
  const reply = operation === GITHUB_REPLY_TO_REVIEW_COMMENT;
  recordGitHubReviewWorkflowOutcome(
    options.transport.activityLog,
    options.authority.runId,
    "readback",
    result,
  );
  if (result.outcome === "refused") return result.reason;
  return reply ? "reply-already-published" : "review-already-published";
}

async function previewReply(
  options: Options,
  args: CatalogJsonObject,
  signal: AbortSignal,
): Promise<PreviewTarget> {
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
  const reply = gitHubReviewReplyFromAccess(access);
  if (reply === undefined) return { reason: "invalid-arguments" };
  const blocked = await nativeJournalRefusal(
    options,
    GITHUB_REPLY_TO_REVIEW_COMMENT,
    gitHubReviewReplyTargetKey(reply),
    ports,
    (readOnly) => publishGitHubReviewReply(readOnly, reply),
    gitHubReviewReplyBodyDigest(reply),
  );
  if (blocked !== undefined) return { reason: blocked };
  const target = await validateGitHubReviewReplyPublication(ports.read, reply);
  return "reason" in target ? target : gitHubReplyConfirmation(reply, target);
}

async function previewSubmission(
  options: Options,
  draft: GitHubReviewDraft,
  args: CatalogJsonObject,
  signal: AbortSignal,
): Promise<PreviewTarget> {
  const preview = previewTransport(options, signal);
  const event = gitHubReviewEvent(args.event) ?? "COMMENT";
  const journalRefusal = await nativeJournalRefusal(
    options,
    GITHUB_SUBMIT_REVIEW,
    gitHubReviewEffectKey(draft, event),
    preview,
    (readOnly) => publishGitHubReview(readOnly, draft, event),
  );
  if (journalRefusal !== undefined) return { reason: journalRefusal };
  const refused = await validateGitHubReviewPublicationResult(preview.read, draft, event);
  if (refused === undefined) return gitHubReviewConfirmation(draft, event);
  const { reason, headDelta } = refused;
  return headDelta === undefined ? { reason } : { reason, headDelta };
}

function journalFor(
  options: Options,
  context: CodingGitHubManagedContext,
  operation: string,
): GitHubReviewSubmitPorts | undefined {
  const { binding, authority, transport } = options;
  const { runId } = authority;
  const grant = context.githubWrite;
  const journal = codingReviewJournal(options, operation, grant?.consumer);
  const write = transport.write;
  if (
    grant === undefined ||
    !currentGrant(options, grant) ||
    journal === undefined ||
    write === undefined
  )
    return undefined;
  const connection = { id: binding.connectionId, generation: binding.connectionGeneration };
  const current = (): boolean =>
    currentGrant(options, grant) && context.beforeEffect() && !context.signal.aborted;
  const request = { correlationId: runId, signal: context.signal, current };
  return {
    current,
    consume: current,
    read: (operation) => transport.request(connection, operation, request),
    write: (operation) => write(connection, operation, request),
    ...journal,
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
    stageRefused: (reason, count): void => {
      recordGitHubReviewStageRefusal(log, runId, reason, count);
    },
    stage: (review, preview): StagedGitHubReview | undefined => {
      const draft = drafts.stage(review);
      recordGitHubReviewStage(
        log,
        runId,
        draft !== undefined,
        preview,
        draft?.replacedDraftId === undefined ? 0 : 1,
      );
      return draft;
    },
    submit: async (id, digest, event = "COMMENT"): Promise<GitHubReviewSubmitResult> => {
      const ports = journalFor(options, context, GITHUB_SUBMIT_REVIEW);
      const draft = drafts.read(id, digest);
      if (ports === undefined || draft === undefined)
        return recordNativeRefusal(
          options,
          "submit",
          draft === undefined ? "confirmation-required" : nativePortsFailure(options),
        );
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
  const reviewed = context.githubWrite?.reviewedDigest;
  if (!replyAllowed(options, reply.comment, reviewed === undefined))
    return recordNativeRefusal(options, "reply", "confirmation-required");
  if (ports === undefined)
    return recordNativeRefusal(options, "reply", nativePortsFailure(options));
  if (reviewed === undefined)
    return recordReply(options, await publishGitHubReviewReply(ports, reply));
  const target = await readGitHubReviewReplyTarget(ports.read, reply);
  if ("reason" in target)
    return recordReply(options, { outcome: "refused", reason: target.reason });
  if (gitHubNativeReviewDigest(gitHubReplyConfirmation(reply, target)) !== reviewed)
    return recordNativeRefusal(options, "reply", "approval-stale");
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

function nativePortsFailure(options: Options): "storage-unavailable" | "approval-stale" {
  return options.store.chatToolMutations === undefined ? "storage-unavailable" : "approval-stale";
}

function recordNativeRefusal(
  options: Options,
  phase: "confirm" | "submit" | "reply",
  reason: GitHubReviewSubmitFailure,
): GitHubReviewSubmitResult {
  const result = { outcome: "refused", reason } as const;
  recordGitHubReviewWorkflowOutcome(
    options.transport.activityLog,
    options.authority.runId,
    phase,
    result,
  );
  return result;
}

async function previewNativeReview(
  options: Options,
  drafts: ReturnType<typeof gitHubReviewDrafts>,
  tool: string,
  args: CatalogJsonObject,
  signal: AbortSignal,
): ReturnType<CodingGitHubReviewAdmission["preview"]> {
  const turn = currentTurn(options);
  if (!nativeWriteLive(options) || signal.aborted || turn === undefined) return REFUSED;
  let confirmation: PreviewTarget = REFUSED;
  if (tool === GITHUB_REPLY_TO_REVIEW_COMMENT) {
    confirmation = await previewReply(options, args, signal);
  } else if (tool === GITHUB_SUBMIT_REVIEW) {
    const draft = findDraft(drafts, args);
    if (draft !== undefined) confirmation = await previewSubmission(options, draft, args, signal);
  }
  if ("reason" in confirmation) {
    recordNativeRefusal(options, "confirm", confirmation.reason);
    return confirmation;
  }
  if (turn.turnRef !== currentTurn(options)?.turnRef) {
    recordNativeRefusal(options, "confirm", "approval-stale");
    return { reason: "approval-stale" };
  }
  return { confirmation, turnRef: turn.turnRef };
}

function isPullNumber(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647
  );
}

function previewThread(options: Options, args: CatalogJsonObject): ThreadPreview | undefined {
  const binding = options.current();
  const turn = currentTurn(options);
  if (!binding || !turn || !nativeWriteLive(options)) return undefined;
  const repo = resolveGitHubRepository(binding.scope, args.repository);
  const number = args.number;
  const thread = args.threadId;
  if (!repo || !isPullNumber(number)) return undefined;
  if (typeof thread !== "string" || !/^[A-Za-z0-9_+=/-]{1,256}$/u.test(thread)) return undefined;
  if (!Object.keys(args).every((key) => ["repository", "number", "threadId"].includes(key)))
    return undefined;
  const digest = sha256Hex(
    canonicalise({
      tool: "github.resolve-thread",
      args,
      repositoryId: repo.id,
      binding: options.binding,
    }),
  );
  return {
    proof: { digest, turnRef: turn.turnRef },
    resources: [
      "github.resolve-thread",
      repo.owner + "/" + repo.name + "#" + String(number),
      thread,
    ],
    thread: { repository: repo.owner + "/" + repo.name, number, threadId: thread },
  };
}

async function describeThread(
  options: Options,
  args: CatalogJsonObject,
  signal: AbortSignal,
): Promise<CodingGitHubThreadDescription> {
  const binding = options.current();
  const repo =
    binding === undefined ? undefined : resolveGitHubRepository(binding.scope, args.repository);
  const { number, threadId } = args;
  if (!repo || !isPullNumber(number) || typeof threadId !== "string") return undefined;
  const described = await describeGitHubThread(
    previewTransport(options, signal).read,
    repo,
    number,
    threadId,
  );
  // The cause stays on the Activity Log's workflow line; an aborted run is not a failed read.
  if ("reason" in described && !signal.aborted)
    recordNativeRefusal(options, "confirm", described.reason);
  return described;
}

function resolveThread(
  options: Options,
  input: GitHubEverydayWriteInput,
  context: CodingGitHubManagedContext,
): Promise<ManagedMcpToolResult> {
  const preview = previewThread(options, input.arguments);
  const ports = journalFor(options, context, "github.resolve-thread");
  const store = options.store.chatToolMutations;
  if (
    !ports ||
    !preview ||
    !store ||
    preview.proof.digest !== context.githubWrite?.reviewedDigest ||
    input.operation !== "github.resolve-thread"
  )
    return Promise.resolve({ isError: true, data: REFUSED });
  return executeChatGitHubWrite(input, {
    requireThreadReply: true,
    failureLog: ports.failureLog,
    text: "",
    journal: ports.journal,
    store,
    read: ports.read,
    write: (query) => ports.write(query),
    confirm: () => Promise.resolve(ports),
  });
}

export function createCodingGitHubReviews(options: Options): CodingGitHubReviewAdmission & {
  readonly previewThread: (args: CatalogJsonObject) => ThreadPreview | undefined;
  readonly describeThread: (
    args: CatalogJsonObject,
    signal: AbortSignal,
  ) => Promise<CodingGitHubThreadDescription>;
  readonly resolveThread: (
    input: GitHubEverydayWriteInput,
    context: CodingGitHubManagedContext,
  ) => Promise<ManagedMcpToolResult>;
  readonly consume: (
    tool: string,
    args: CatalogJsonObject,
    identity: GitHubNativeCall | undefined,
  ) => WriteGrant | undefined;
  readonly session: (context: CodingGitHubManagedContext) => GitHubReviewToolSession;
} {
  const { runId } = options.authority;
  const drafts = gitHubReviewDrafts(
    options.store,
    `github-coding:${runId}`,
    sha256Hex(canonicalise(options.binding)),
  );
  const grants = new Map<string, WriteGrant>();
  return {
    resolveThread: (input, context) => resolveThread(options, input, context),
    previewThread: (args) => previewThread(options, args),
    describeThread: (args, signal) => describeThread(options, args, signal),
    preview: (tool, args, signal = new AbortController().signal) =>
      previewNativeReview(options, drafts, tool, args, signal),
    authorize: (request) => authorize(options, grants, request, drafts),
    consume: (tool, args, identity) => consumeGrant(options, grants, tool, args, identity),
    session: (context) => reviewTools(options, drafts, context),
  };
}

function consumeGrant(
  options: Options,
  grants: Map<string, WriteGrant>,
  tool: string,
  args: CatalogJsonObject,
  identity: GitHubNativeCall | undefined,
): WriteGrant | undefined {
  const digest = sha256Hex(canonicalise(args));
  const key = `${tool}:${digest}`;
  const entry = grants.get(key);
  if (
    entry !== undefined &&
    (identity === undefined || !sameGitHubNativeCall(entry.consumer, identity))
  ) {
    recordNativeRefusal(options, "confirm", "confirmation-conflict");
    return undefined;
  }
  if (entry?.consumer.argumentsDigest === digest && currentGrant(options, entry)) {
    grants.delete(key);
    return entry;
  }
  const timing =
    entry !== undefined && entry.expiresAt <= Date.now() ? "approval-expired" : "approval-stale";
  const reason = entry === undefined ? "confirmation-required" : timing;
  recordNativeRefusal(options, "confirm", reason);
  return undefined;
}

function authorize(
  options: Options,
  grants: Map<string, WriteGrant>,
  request: CodingGitHubNativeWrite,
  drafts: ReturnType<typeof gitHubReviewDrafts>,
): boolean {
  const reason = authorizeRefusal(options, request, drafts);
  if (reason !== undefined) {
    recordNativeRefusal(options, "confirm", reason);
    return false;
  }
  const source = options.authority.currentInputAuthority?.();
  const turn = currentTurn(options);
  if (source === undefined || turn === undefined) return false;
  const { sessionId, messageId, callId } = request;
  const argumentsDigest = sha256Hex(canonicalise(request.args));
  const reserved = reserveNativeReview(grants, request.toolName, {
    expiresAt: Math.min(source.expiresAt, Date.now() + APPROVAL_TTL_MS),
    turnRef: turn.turnRef,
    reviewedDigest: request.proof?.digest,
    consumer: {
      kind: "coding",
      runId: options.authority.runId,
      sessionId,
      messageId,
      callId,
      argumentsDigest,
    },
  });
  if (!reserved) recordNativeRefusal(options, "confirm", "confirmation-conflict");
  else if (request.proof !== undefined)
    recordGitHubReviewWorkflow(options.transport.activityLog, options.authority.runId, {
      phase: "confirm",
      outcome: "completed",
      count: 1,
    });
  return reserved;
}

function authorizeRefusal(
  options: Options,
  request: CodingGitHubNativeWrite,
  drafts: ReturnType<typeof gitHubReviewDrafts>,
): GitHubReviewSubmitFailure | undefined {
  if (!nativeWriteLive(options)) return "authorization-changed";
  if (options.store.chatToolMutations === undefined) return "storage-unavailable";
  if (request.proof !== undefined && request.proof.turnRef !== currentTurn(options)?.turnRef)
    return "approval-stale";
  return confirmedTool(options, request, drafts) ? undefined : "confirmation-required";
}

function reserveNativeReview(
  grants: Map<string, WriteGrant>,
  tool: string,
  next: WriteGrant,
): boolean {
  const key = `${tool}:${next.consumer.argumentsDigest}`;
  const pending = grants.get(key);
  if (pending?.turnRef === next.turnRef && pending.expiresAt > Date.now())
    if (
      !sameGitHubNativeCall(pending.consumer, next.consumer) ||
      pending.reviewedDigest !== next.reviewedDigest
    )
      return false;
  grants.delete(key);
  grants.set(key, next);
  for (const key of grants.keys()) {
    if (grants.size <= MAX_GRANTS) break;
    grants.delete(key);
  }
  return true;
}

function confirmedTool(
  options: Options,
  request: CodingGitHubNativeWrite,
  drafts: ReturnType<typeof gitHubReviewDrafts>,
): boolean {
  if (request.toolName === "github.resolve-thread")
    return (
      request.proof !== undefined &&
      previewThread(options, request.args)?.proof.digest === request.proof.digest
    );
  if (request.toolName === GITHUB_REPLY_TO_REVIEW_COMMENT)
    return replyAllowed(options, request.args.comment, request.proof === undefined);
  if (request.toolName !== GITHUB_SUBMIT_REVIEW) return false;
  const draft = findDraft(drafts, request.args);
  if (draft === undefined) return false;
  const review = gitHubReviewConfirmation(
    draft,
    gitHubReviewEvent(request.args.event) ?? "COMMENT",
  );
  return gitHubNativeReviewDigest(review) === request.proof?.digest;
}
