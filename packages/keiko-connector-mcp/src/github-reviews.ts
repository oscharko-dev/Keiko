import {
  GITHUB_REPLY_TO_REVIEW_COMMENT,
  GITHUB_SUBMIT_REVIEW,
  checkGitHubReviewJournal,
  createGitHubReviewDrafts,
  gitHubReplyConfirmation,
  gitHubMutationApprovalDigest,
  gitHubReviewApprovalDigest,
  gitHubReviewConfirmation,
  gitHubReviewEffectKey,
  gitHubReviewReplyBodyDigest,
  gitHubReviewReplyTargetKey,
  publishGitHubReview,
  publishGitHubReviewReply,
  validateGitHubReviewPublicationResult,
  validateGitHubReviewReplyPublication,
  type GitHubReadProviderOptions,
  type GitHubReviewSubmitFailure,
  type GitHubReviewSubmitPorts,
  type GitHubReviewSubmitResult,
  type GitHubReviewToolSession,
} from "@oscharko-dev/keiko-connectors/github-provider";
import {
  executeConfirmedGitHubWrite,
  gitHubReviewJournal,
  type ChatToolMutationStore,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import type {
  GitHubEverydayWriteOperation,
  GitHubReviewConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ConnectorMcpInvocation } from "@oscharko-dev/keiko-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { ApplicationPorts } from "./application.js";
import type { GitHubConfig } from "./config.js";
import type { GitHubHttp } from "./github-http.js";
import { recordStandalone } from "./activity.js";
import { persistedDrafts } from "./drafts.js";

type WriteGuard = Pick<GitHubReviewSubmitPorts, "current" | "consume">;
type Operation =
  | typeof GITHUB_SUBMIT_REVIEW
  | typeof GITHUB_REPLY_TO_REVIEW_COMMENT
  | GitHubEverydayWriteOperation;
type Everyday = NonNullable<GitHubReadProviderOptions<ConnectorMcpInvocation>["everydayWrite"]>;
type Drafts = ReturnType<typeof createGitHubReviewDrafts>;
type Transport = (operation: Operation, guard: WriteGuard) => GitHubReviewSubmitPorts;

const LABELS = {
  COMMENT: "Comment",
  APPROVE: "Approve",
  REQUEST_CHANGES: "Request changes",
} as const;

/** Where an inline comment sits; a range that crosses versions names the side of both ends. */
function inlineSpan(comment: GitHubReviewConfirmation["comments"][number]): string {
  const { side, line, startLine, startSide } = comment;
  if (startLine === undefined) return `${side} line ${String(line)}`;
  if (startSide !== undefined && startSide !== side)
    return `${startSide} line ${String(startLine)} to ${side} line ${String(line)}`;
  return `${side} lines ${String(startLine)} to ${String(line)}`;
}

export function confirmationText(review: GitHubReviewConfirmation): string {
  const action =
    review.replyTo === undefined
      ? LABELS[review.event]
      : `Reply to review comment #${String(review.replyTo.id)} on ${review.replyTo.path}`;
  const body = [
    action,
    `Pull request ${review.repository} #${String(review.number)}`,
    `Head ${review.head}`,
    ...(review.base === undefined ? [] : [`Base ${review.base.ref} at ${review.base.sha}`]),
    "",
    "Exact text to publish",
    review.body,
  ];
  for (const comment of review.comments)
    body.push("", `${comment.path} · ${inlineSpan(comment)}`, comment.body);
  return body.join("\n");
}

function refused(reason: GitHubReviewSubmitFailure): GitHubReviewSubmitResult {
  return { outcome: "refused", reason };
}

async function reviewGuard(
  context: ConnectorMcpInvocation,
  operation: Operation,
  argumentsDigest: string,
  review: GitHubReviewConfirmation,
): Promise<WriteGuard | { readonly reason: GitHubReviewSubmitFailure }> {
  return confirmationGuard(
    context,
    gitHubReviewApprovalDigest(operation, argumentsDigest, review),
    confirmationText(review),
  );
}

async function confirmationGuard(
  context: ConnectorMcpInvocation,
  digest: string,
  message: string,
): Promise<WriteGuard | { readonly reason: GitHubReviewSubmitFailure }> {
  const decision = await context.confirm({ digest, message });
  switch (decision.decision) {
    case "accepted":
      return decision;
    case "declined":
      return { reason: "confirmation-declined" };
    case "unsupported":
      return { reason: "confirmation-unavailable" };
    case "invalid":
      return { reason: "confirmation-required" };
  }
}

function submit(
  context: ConnectorMcpInvocation,
  drafts: Drafts,
  transport: Transport,
): GitHubReviewToolSession["submit"] {
  return async (id, digest, event, argumentsDigest) => {
    const draft = drafts.read(id, digest);
    if (draft === undefined || event === undefined) return refused("confirmation-required");
    const ports = transport(GITHUB_SUBMIT_REVIEW, {
      current: context.beforeEffect,
      consume: () => false,
    });
    const key = gitHubReviewEffectKey(draft, event);
    if (ports.journal.state(key) !== "fresh") return publishGitHubReview(ports, draft, event);
    const journal = checkGitHubReviewJournal(ports, key);
    if (journal !== undefined) return refused(journal);
    const invalid = await validateGitHubReviewPublicationResult(ports.read, draft, event);
    if (invalid !== undefined) return invalid;
    const guard = await reviewGuard(
      context,
      GITHUB_SUBMIT_REVIEW,
      argumentsDigest,
      gitHubReviewConfirmation(draft, event),
    );
    if ("reason" in guard) return refused(guard.reason);
    const result = await publishGitHubReview(transport(GITHUB_SUBMIT_REVIEW, guard), draft, event);
    if (result.outcome === "published" && result.journalStatus === undefined) drafts.complete(id);
    return result;
  };
}

function reply(
  context: ConnectorMcpInvocation,
  transport: Transport,
): GitHubReviewToolSession["reply"] {
  return async (draft, argumentsDigest) => {
    const ports = transport(GITHUB_REPLY_TO_REVIEW_COMMENT, {
      current: context.beforeEffect,
      consume: () => false,
    });
    const key = gitHubReviewReplyTargetKey(draft);
    const digest = gitHubReviewReplyBodyDigest(draft);
    if (ports.journal.state(key, digest) !== "fresh") return publishGitHubReviewReply(ports, draft);
    const blocked = checkGitHubReviewJournal(ports, key, digest);
    if (blocked !== undefined) return refused(blocked);
    const target = await validateGitHubReviewReplyPublication(ports.read, draft);
    if ("reason" in target) return refused(target.reason);
    const guard = await reviewGuard(
      context,
      GITHUB_REPLY_TO_REVIEW_COMMENT,
      argumentsDigest,
      gitHubReplyConfirmation(draft, target),
    );
    return "reason" in guard
      ? refused(guard.reason)
      : publishGitHubReviewReply(transport(GITHUB_REPLY_TO_REVIEW_COMMENT, guard), draft);
  };
}

function everydayWrite(
  app: ApplicationPorts,
  http: GitHubHttp,
  store: ChatToolMutationStore,
  portFor: (context: ConnectorMcpInvocation) => Transport,
): Everyday {
  return (input, context) => {
    if (context.supportsConfirmation === false)
      return Promise.resolve({
        isError: true,
        data: { outcome: "refused", reason: "confirmation-unavailable" },
      });
    const ports = portFor(context)(input.operation, {
      current: context.beforeEffect,
      consume: () => false,
    });
    return executeConfirmedGitHubWrite(input, {
      store,
      journal: ports.journal,
      read: ports.read,
      failureLog: ports.failureLog,
      write: (query, current) => http.write(context, current)(query),
      confirm: (preview) => {
        const message = JSON.stringify({ change: preview, arguments: input.arguments }, null, 2);
        app.credential.assertNoCredential(message);
        return confirmationGuard(
          context,
          gitHubMutationApprovalDigest(input.argumentsDigest, preview),
          message,
        );
      },
    });
  };
}

export function gitHubPublications(
  config: GitHubConfig,
  app: ApplicationPorts,
  http: GitHubHttp,
): {
  readonly reviewSession: (context: ConnectorMcpInvocation) => GitHubReviewToolSession;
  readonly everydayWrite: Everyday;
} {
  const options = { instance: config.url, actor: http.binding.accountId };
  const actor = sha256Hex(canonicalise(options));
  const binding = sha256Hex(canonicalise([options, config.scope]));
  const { state, credential } = app;
  const drafts = createGitHubReviewDrafts(persistedDrafts(state.db), actor, binding);
  const shared = state.journal((row) => config.writesEnabled && row.chatId === actor);
  const transport =
    (context: ConnectorMcpInvocation): Transport =>
    (operation, guard) => ({
      ...guard,
      read: http.read(context),
      write: http.write(context, guard.current),
      journal: gitHubReviewJournal(shared, {
        chatId: actor,
        actorId: actor,
        userMessageId: context.invocationId,
        turnRef: context.invocationId,
        authorityDigest: binding,
        configurationDigest: binding,
        correlationId: context.correlationId,
        toolName: operation,
        operation,
      }),
      failureLog: {
        record: (): void => {
          recordStandalone(state.log, "github", context.correlationId, "mutation", "failed");
        },
      },
    });
  return {
    everydayWrite: everydayWrite(app, http, shared, transport),
    reviewSession: (context): GitHubReviewToolSession => ({
      stage: (review): ReturnType<Drafts["stage"]> => {
        credential.assertNoCredential(JSON.stringify(review));
        return drafts.stage(review);
      },
      submit: submit(context, drafts, transport(context)),
      reply: reply(context, transport(context)),
    }),
  };
}
