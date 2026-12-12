import { ESCAPED_LINE_BREAKS } from "../connector-document-validation.js";
import type {
  CatalogJsonObject,
  CatalogJsonValue,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
  ManagedMcpToolDeclaration,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  GITHUB_REVIEW_BODY_MAX,
  GITHUB_REVIEW_EVENTS,
  GITHUB_REVIEW_INLINE_MAX,
  isGitHubReviewBody,
  type GitHubReviewLanguage,
  type GitHubReviewEvent,
  type GitHubReviewInlineComment,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { createToolDescriptor, createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { GITHUB_READ_INPUT_FIELDS, GITHUB_READ_REPOSITORY } from "./registry.js";
import { isGitHubReadRefusal } from "./refusals.js";
import type { GitHubReadProviderOptions } from "./provider.js";
import {
  gitHubReviewContentDigest,
  gitHubReviewReplyBody,
  reviewDraftBody,
  GITHUB_REVIEW_RISKS_INPUT,
  readGitHubReviewRisks,
  type GitHubReviewContent,
  type GitHubReviewDraftBody,
} from "./reviewBody.js";
import { countedDelta, type GitHubReviewDelta } from "./reviewSince.js";
import { readGitHubReviewFacts, type GitHubReviewFacts } from "./reviewFacts.js";
import {
  gitHubJsonObject,
  resolveGitHubReviewAccess,
  type GitHubReviewAccess,
} from "./reviewPull.js";
import { validateGitHubReviewAnchors } from "./reviewAnchors.js";
import type { GitHubReviewReply } from "./reviewReply.js";
import type {
  GitHubReviewDraft,
  GitHubReviewSubmitFailure,
  GitHubReviewSubmitResult,
} from "./reviewPublication.js";
import type { StagedGitHubReview } from "./reviewDraftStore.js";
import { effectiveReviewLanguage, GITHUB_REVIEW_LANGUAGE_INPUT } from "./reviewSummaryTool.js";
import {
  GITHUB_TEMPLATE_NAME_INPUT,
  reviewTemplatesForPull,
  templateNotice,
  type GitHubTemplateSourceOptions,
} from "./reviewTemplateTool.js";
import { GITHUB_REVIEW_FINDINGS_MAX } from "./reviewTemplateCheck.js";
import type {
  GitHubReviewTargetState,
  GitHubReviewTurnState,
  GitHubTemplateNotice,
} from "./reviewTurnState.js";
import type { GitHubReviewTemplateCandidate } from "./reviewTemplates.js";

export const GITHUB_STAGE_REVIEW = "github.stage-review";
export const GITHUB_SUBMIT_REVIEW = "github.submit-review";
export const GITHUB_REPLY_TO_REVIEW_COMMENT = "github.reply-to-review-comment";

type Stage = Omit<GitHubReviewDraft, "id">;
type DraftBodyRefusal = Extract<ReturnType<typeof reviewDraftBody>, { readonly reason: unknown }>;
/** Every closed reason a stage request can be refused for before a draft is stored. */
type GitHubReviewStageRefusal =
  GitHubReviewSubmitFailure | "template-not-selected" | DraftBodyRefusal["reason"];
export interface GitHubReviewToolSession {
  readonly stage: (review: Stage, body: GitHubReviewDraftBody) => StagedGitHubReview | undefined;
  /** Reports a refused stage request; `count` is the inline comment count it carried. */
  readonly stageRefused?: (reason: GitHubReviewStageRefusal, count: number) => void;
  readonly submit: (
    id: string,
    digest: string,
    event: GitHubReviewEvent | undefined,
    argumentsDigest: string,
  ) => Promise<GitHubReviewSubmitResult>;
  readonly reply: (
    reply: GitHubReviewReply,
    argumentsDigest: string,
  ) => Promise<GitHubReviewSubmitResult>;
}

const TEXT = { type: "string", maxLength: GITHUB_REVIEW_BODY_MAX } as const;
const KEY = { type: "string", maxLength: 120 } as const;
const COUNT = { type: "integer", minimum: 0 } as const;
const ID = { type: "string", maxLength: 64 } as const;

function object(
  properties: Readonly<Record<string, CatalogJsonObject>>,
  required: readonly string[],
): CatalogJsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

const COMMENT = object(
  {
    path: { type: "string", maxLength: 1024 },
    line: { ...COUNT, minimum: 1 },
    side: { type: "string", enum: ["LEFT", "RIGHT"] },
    body: TEXT,
    startLine: { ...COUNT, minimum: 1 },
    startSide: { type: "string", enum: ["LEFT", "RIGHT"] },
  },
  ["path", "line", "side", "body"],
);
const SECTIONS = {
  type: "array",
  items: object({ heading: KEY, text: TEXT }, ["heading", "text"]),
} as const;
const TARGET = {
  number: GITHUB_READ_INPUT_FIELDS.number,
  repository: GITHUB_READ_REPOSITORY,
} as const;
const STAGE_INPUT = object(
  {
    ...TARGET,
    template: GITHUB_TEMPLATE_NAME_INPUT,
    language: GITHUB_REVIEW_LANGUAGE_INPUT,
    summary: TEXT,
    details: TEXT,
    sections: SECTIONS,
    risks: GITHUB_REVIEW_RISKS_INPUT,
    // Stage enforces this after schema validation so the tool can explain its local limit.
    comments: {
      type: "array",
      items: COMMENT,
      description: `Keiko can verify up to ${String(GITHUB_REVIEW_INLINE_MAX)} inline comments.`,
    },
  },
  ["number", "summary"],
);
const SUBMIT_INPUT = object(
  { draftId: ID, digest: ID, event: { type: "string", enum: GITHUB_REVIEW_EVENTS } },
  ["draftId", "digest"],
);
const REPLY_INPUT = object({ ...TARGET, comment: { ...COUNT, minimum: 1 }, body: TEXT }, [
  "number",
  "comment",
  "body",
]);

const ISSUE = object({ kind: KEY, heading: KEY }, ["kind"]);
const RESULT = object(
  {
    operation: KEY,
    outcome: { type: "string", enum: ["staged", "published", "observed", "refused"] },
    reason: KEY,
    message: TEXT,
    reviewId: COUNT,
    url: TEXT,
    reconciled: { type: "boolean" },
    revisionState: { type: "string", enum: ["current", "superseded", "unverified"] },
    journalStatus: { type: "string", enum: ["unavailable"] },
    matchingEffectObserved: { type: "boolean" },
    changedCommits: COUNT,
    changedFiles: COUNT,
    changedFilesAtLeast: { type: "boolean" },
    changedHistoryRewritten: { type: "boolean" },
    changedBehindBy: COUNT,
    changedTooLarge: { type: "boolean" },
    draftId: ID,
    replacedDraftId: ID,
    digest: ID,
    repository: GITHUB_READ_REPOSITORY,
    number: COUNT,
    head: ID,
    body: TEXT,
    factBlock: TEXT,
    findings: { type: "array", maxItems: GITHUB_REVIEW_FINDINGS_MAX, items: ISSUE },
    maximum: COUNT,
    omittedRisks: COUNT,
    omitted: object(
      {
        untemplatedSections: COUNT,
        templatedDetails: COUNT,
        unknownSections: COUNT,
        duplicateSections: COUNT,
      },
      [],
    ),
  },
  ["operation", "outcome"],
);

function declaration(
  name: string,
  description: string,
  argumentsSchema: CatalogJsonObject,
  risk: "read" | "write",
): ManagedMcpToolDeclaration {
  return {
    name,
    title: description,
    risk,
    descriptor: createToolDescriptor({
      toolRef: createToolRef(`keiko.${name.replaceAll("-", ".")}`, 1),
      description,
      inputSchema: argumentsSchema,
      resultSchema: RESULT,
      effects: ["connector-access"],
      actionMapping: [{ action: name, effects: ["connector-access"] }],
      policyReferences: ["adr-0128", "adr-0138"],
      handlerRequirement: { id: name, contractVersion: 1 },
      bounds: {
        maxArgumentBytes: 240_000,
        maxResultBytes: 240_000,
        maxResultCount: 1,
        maxDurationMs: 480_000,
      },
      idempotency: "server-key-required",
      cancellation: "before-effect",
    }),
  };
}

export const GITHUB_REVIEW_WORKFLOW = [
  declaration(
    GITHUB_STAGE_REVIEW,
    "Stage a Keiko review draft. Before staging with a template, read it with the GitHub review-templates operation.",
    STAGE_INPUT,
    "read",
  ),
  declaration(
    GITHUB_SUBMIT_REVIEW,
    "Ask the person to confirm publication of one staged GitHub review. Use the existing draft id and digest.",
    SUBMIT_INPUT,
    "write",
  ),
  declaration(
    GITHUB_REPLY_TO_REVIEW_COMMENT,
    "Reply to a specific GitHub review comment when the person asks for that reply.",
    REPLY_INPUT,
    "write",
  ),
] as const;

const READ_MESSAGES: Readonly<Record<string, string>> = {
  "confirmation-required": "Confirm the exact review in Keiko before publication.",
  "confirmation-declined": "The review was declined. Keiko did not publish it.",
  "confirmation-declined-earlier":
    "Not shown: the person declined this same publication earlier in this turn. Keiko did not publish it; they can ask for it in a new message.",
  "confirmation-unavailable":
    "Keiko cannot show a confirmation in this session. Open the review again.",
  "confirmation-conflict":
    "Another approval is waiting for this action. Finish it before retrying.",
  "approval-expired": "The confirmation expired. Review the current draft again.",
  "approval-stale": "The selected turn or its authority changed. Review the current draft again.",
  "storage-unavailable":
    "Keiko could not record the review safely. Check local storage before retrying.",
  "turn-blocked":
    "Another write in this turn is still running or unverified. Check its result on GitHub before asking again.",
  "turn-capacity": "This turn has reached its write limit. Start a new turn for this review.",
  "identity-conflict":
    "The saved action no longer matches this request. Open the current draft and ask again.",
  "review-already-pending":
    "You already have a pending review on GitHub. Finish or discard it there, then try again.",
  "review-already-published": "GitHub already has this exact review on the staged revision.",
  "reply-already-published": "GitHub already has this reply from your account on this comment.",
  "reply-already-attempted": "Keiko already attempted a reply to this comment in this turn.",
  "own-pull-request":
    "GitHub does not let you approve or request changes on your own pull request. You can publish a comment instead.",
  "closed-pull-request":
    "GitHub closed this pull request. Open it again before submitting a review.",
  "inline-anchor-invalid":
    "An inline comment cannot be placed on this revision. Update its file or line and stage the review again.",
  "inline-file-without-diff":
    "GitHub has no diff for this file (it is binary or too large, only renamed or changed in mode, or empty), so a comment cannot be placed on a line. Put the remark in the review text instead and stage the review again.",
  "pull-request-changed":
    "The pull request changed. Leave it as is, or read the new revision and prepare a fresh draft for your confirmation.",
  "outcome-unknown":
    "Keiko could not verify the outcome. This draft stays locked, and staging the same text again stays locked too. Check on GitHub. If nothing arrived, prepare a new draft whose text differs from this one (change at least one sentence).",
  "review-rejected":
    "GitHub rejected the review. Check its current state, your permissions, and any inline comments before preparing a new review.",
  "reply-target-unavailable":
    "Use a top-level review comment on this pull request as the reply target.",
  "missing-permission":
    "Give the GitHub Pod's token permission to write pull requests, then verify the connection again.",
  "access-forbidden":
    "This GitHub account cannot submit this review. Check the Pod's pull request permissions.",
  "primary-rate-limit":
    "GitHub's request limit is exhausted. Wait for the limit to reset before checking again.",
  "secondary-rate-limit": "GitHub asked Keiko to slow down. Wait before checking again.",
  "escaped-line-breaks": ESCAPED_LINE_BREAKS,
  "empty-summary": "Explain the change in a short summary before staging the review.",
  "too-long":
    "The review exceeds GitHub's body limit. Shorten it and stage it again before confirming.",
  "keiko-limit": `Keiko can verify and show up to ${String(GITHUB_REVIEW_INLINE_MAX)} inline comments in one review. Split the draft into smaller reviews.`,
  "invalid-arguments": "Use the declared fields to prepare the review.",
  "template-not-selected":
    "Read the template by exact name, or ask the person to proceed without a template.",
};

export function gitHubReviewWorkflowMessage(reason: GitHubReviewSubmitFailure): string {
  return (
    READ_MESSAGES[reason] ??
    "Keiko could not prepare this GitHub action. Check the pull request and try again."
  );
}

function refusal(operation: string, reason: string): ManagedMcpToolResult {
  return {
    isError: true,
    data: {
      operation,
      outcome: "refused",
      reason,
      ...(reason === "keiko-limit" ? { maximum: GITHUB_REVIEW_INLINE_MAX } : {}),
      message:
        READ_MESSAGES[reason] ??
        "Check the GitHub Pod and pull request. Keiko could not complete this operation.",
    },
  };
}

function rows(value: CatalogJsonValue | undefined): readonly Readonly<Record<string, unknown>>[] {
  return Array.isArray(value)
    ? value.flatMap((item) => {
        const row = gitHubJsonObject(item);
        return row === undefined ? [] : [row];
      })
    : [];
}

/**
 * A range runs from `startLine` to `line`. Without a start side it starts on the comment's own
 * side, as a person reads "lines 4 to 9" of one diff side; a start side without a start line is
 * dropped, so a lone half never silently turns a range into a single-line comment. A start line equal
 * to the line is a single-line comment.
 */
function inlineRange(
  startLine: unknown,
  startSide: unknown,
  line: number,
  side: "LEFT" | "RIGHT",
): Pick<GitHubReviewInlineComment, "startLine" | "startSide"> {
  if (typeof startLine !== "number") return {};
  // A range that starts where it ends, on the comment's own side, is one line, not a range.
  if (startLine === line && (startSide === undefined || startSide === side)) return {};
  return { startLine, startSide: startSide === "LEFT" || startSide === "RIGHT" ? startSide : side };
}

function content(args: CatalogJsonObject): GitHubReviewContent {
  const sections = rows(args.sections).flatMap(({ heading, text }) =>
    typeof heading === "string" && typeof text === "string" ? [{ heading, text }] : [],
  );
  const risks = readGitHubReviewRisks(args.risks);
  const comments: GitHubReviewInlineComment[] = rows(args.comments).flatMap(
    ({ path, line, side, body, startLine, startSide }) =>
      typeof path === "string" &&
      typeof line === "number" &&
      (side === "LEFT" || side === "RIGHT") &&
      typeof body === "string"
        ? [{ path, line, side, body, ...inlineRange(startLine, startSide, line, side) }]
        : [],
  );
  return {
    summary: typeof args.summary === "string" ? args.summary : "",
    ...(typeof args.details === "string" ? { details: args.details } : {}),
    sections,
    risks,
    comments,
  };
}

async function stageReview<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  turn: GitHubReviewTurnState,
  session: GitHubReviewToolSession,
  args: CatalogJsonObject,
  context: Context,
): Promise<ManagedMcpToolResult> {
  const refused = (reason: GitHubReviewStageRefusal): ManagedMcpToolResult =>
    stageRefusal(session, args, reason);
  const access = await resolveGitHubReviewAccess(options, GITHUB_STAGE_REVIEW, args, context);
  if ("reason" in access) return refused(access.reason);
  const state = turn.target(options.reviewSnapshotOwner?.(context), access);
  const source = options.reviewTemplates?.(context);
  const selection =
    options.explicitReviewTemplates === true && source !== undefined
      ? await explicitStageTemplate(access, source)
      : await stageTemplate(access, state, source);
  if ("reason" in selection) return refused(selection.reason);
  const facts = await readGitHubReviewFacts(access.read, access.binding, access.pull);
  if ("reason" in facts) return refused(facts.reason);
  const language = effectiveReviewLanguage(options, context, access.args.language);
  return stageBody(session, access, context, facts, { ...selection, language });
}

function stageRefusal(
  session: GitHubReviewToolSession,
  args: CatalogJsonObject,
  reason: GitHubReviewStageRefusal,
): ManagedMcpToolResult {
  session.stageRefused?.(reason, rows(args.comments).length);
  return refusal(GITHUB_STAGE_REVIEW, reason);
}

interface DraftTemplateSelection {
  readonly template: GitHubReviewTemplateCandidate | undefined;
  readonly notice: GitHubTemplateNotice | null;
}

async function explicitStageTemplate(
  { read, binding, pull, args }: GitHubReviewAccess,
  source: GitHubTemplateSourceOptions,
): Promise<
  DraftTemplateSelection | { readonly reason: GitHubReviewSubmitFailure | "template-not-selected" }
> {
  const name = typeof args.template === "string" ? args.template : undefined;
  const selected = await reviewTemplatesForPull(read, binding, pull, source, name);
  const notice = templateNotice(selected);
  if (name === undefined) return { template: undefined, notice };
  if (notice !== null)
    return { reason: isGitHubReadRefusal(notice) ? notice : "template-not-selected" };
  const template = selected.templates[0];
  return template === undefined ? { reason: "template-not-selected" } : { template, notice };
}

async function stageTemplate(
  access: GitHubReviewAccess,
  state: GitHubReviewTargetState | undefined,
  source: GitHubTemplateSourceOptions | undefined,
): Promise<
  DraftTemplateSelection | { readonly reason: GitHubReviewSubmitFailure | "template-not-selected" }
> {
  const notice = await stageTemplateNotice(access, state, source);
  const name = access.args.template;
  if (typeof name !== "string") return { template: undefined, notice };
  if (notice !== null) {
    return isGitHubReadRefusal(notice) ? { reason: notice } : { template: undefined, notice };
  }
  const offered = state?.offered(name);
  if (offered !== undefined) return { template: offered, notice };
  source?.observe?.({
    phase: "select",
    source: "none",
    outcome: "advisory",
    count: 0,
    reason: "template-not-selected",
  });
  return { reason: "template-not-selected" };
}

async function stageTemplateNotice(
  { read, binding, pull }: GitHubReviewAccess,
  state: GitHubReviewTargetState | undefined,
  source: GitHubTemplateSourceOptions | undefined,
): Promise<GitHubTemplateNotice | null> {
  if (state?.templateNotice !== undefined) return state.templateNotice;
  return source === undefined
    ? null
    : templateNotice(await reviewTemplatesForPull(read, binding, pull, source));
}

async function stageBody(
  session: GitHubReviewToolSession,
  access: GitHubReviewAccess,
  context: ManagedMcpInvocationContext,
  facts: GitHubReviewFacts,
  selection: DraftTemplateSelection & { readonly language: GitHubReviewLanguage },
): Promise<ManagedMcpToolResult> {
  const { args, pull } = access;
  const input = content(args);
  const draft = reviewDraftBody({
    head: pull.snapshot.head,
    facts,
    language: selection.language,
    input,
    ...(selection.template === undefined ? {} : { template: selection.template }),
    ...(selection.notice === null ? {} : { templateNotice: selection.notice }),
  });
  if ("reason" in draft) return stageRefusal(session, args, draft.reason);
  const invalid = await validateGitHubReviewAnchors(access.read, draft.comments, pull);
  if (invalid !== undefined) return stageRefusal(session, args, invalid);
  if (!context.beforeEffect()) return stageRefusal(session, args, "authorization-changed");
  return persistDraft(session, access, draft, facts.url);
}

function persistDraft(
  session: GitHubReviewToolSession,
  access: GitHubReviewAccess,
  draft: GitHubReviewDraftBody,
  pullUrl: string,
): ManagedMcpToolResult {
  const { pull, binding } = access;
  const stored = session.stage(
    {
      repository: pull.repository,
      number: pull.number,
      head: pull.snapshot.head,
      base: { sha: pull.snapshot.base, ref: pull.branch },
      body: draft.body,
      comments: draft.comments,
      digest: gitHubReviewContentDigest(draft.body, draft.comments),
      accountId: binding.accountId,
      pullUrl,
      instance: binding.endpoints.restUrl,
    },
    draft,
  );
  if (stored === undefined) return refusal(GITHUB_STAGE_REVIEW, "github-response-unavailable");
  return {
    data: {
      operation: GITHUB_STAGE_REVIEW,
      outcome: "staged",
      draftId: stored.id,
      ...(stored.replacedDraftId === undefined ? {} : { replacedDraftId: stored.replacedDraftId }),
      digest: stored.digest,
      body: stored.body,
      number: stored.number,
      repository: `${stored.repository.owner}/${stored.repository.name}`,
      head: stored.head,
      factBlock: draft.factBlock,
      findings: draft.findings.map((finding) => ({ ...finding })),
      omittedRisks: draft.omittedRisks,
      omitted: { ...draft.omitted },
    },
  };
}

function counted(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function headMovedMessage(delta: GitHubReviewDelta): string {
  const base = READ_MESSAGES["pull-request-changed"] ?? "";
  const counts = countedDelta(delta);
  if (counts !== undefined) {
    const files = `${counts.filesAtLeast ? "at least " : ""}${counted(counts.files, "file")}`;
    return `${base} Since the staged revision: ${counted(counts.commits, "commit")} and ${files} changed.`;
  }
  // No count is given for either: a rewritten branch lists nothing of what was removed, and a
  // change over GitHub's response size is not read.
  return delta.rewritten
    ? `${base} The branch history was rewritten since the staged revision: ${counted(delta.behindBy, "commit")} of the reviewed line are no longer on the branch, so no count of changes is given.`
    : `${base} The change since the staged revision is too large to count.`;
}

/** Keiko-computed counts since the staged head; the message names them so the person knows what
 * to look at before preparing a fresh draft. */
function headMovedFacts(delta: GitHubReviewDelta): CatalogJsonObject {
  const counts = countedDelta(delta);
  return {
    ...(counts === undefined
      ? {}
      : {
          changedCommits: counts.commits,
          changedFiles: counts.files,
          ...(counts.filesAtLeast ? { changedFilesAtLeast: true } : {}),
        }),
    ...(delta.rewritten ? { changedHistoryRewritten: true, changedBehindBy: delta.behindBy } : {}),
    ...("tooLarge" in delta && delta.tooLarge ? { changedTooLarge: true } : {}),
    message: headMovedMessage(delta),
  };
}

/** A refused review as a person reads it: with the head-moved counts when Keiko computed them. */
export function gitHubReviewRefusalMessage(
  reason: GitHubReviewSubmitFailure,
  headDelta?: GitHubReviewDelta,
): string {
  return headDelta === undefined
    ? gitHubReviewWorkflowMessage(reason)
    : headMovedMessage(headDelta);
}

function submissionResult(
  operation: string,
  result: GitHubReviewSubmitResult,
): ManagedMcpToolResult {
  if (result.outcome !== "refused") return { data: { operation, ...result } };
  const failure = refusal(operation, result.reason);
  return {
    ...failure,
    data: {
      ...failure.data,
      ...(result.url === undefined ? {} : { url: result.url }),
      ...(result.matchingEffectObserved === true ? { matchingEffectObserved: true } : {}),
      ...(result.headDelta === undefined ? {} : headMovedFacts(result.headDelta)),
    },
  };
}

async function runWorkflow<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  turn: GitHubReviewTurnState,
  name: string,
  args: CatalogJsonObject,
  context: Context,
): Promise<ManagedMcpToolResult> {
  const session = options.reviewSession?.(context);
  if (session === undefined || !context.beforeEffect())
    return refusal(name, "confirmation-required");
  if (name === GITHUB_STAGE_REVIEW) return stageReview(options, turn, session, args, context);
  if (name === GITHUB_SUBMIT_REVIEW) return submitWorkflow(session, args);
  return replyWorkflow(options, session, args, context);
}

async function submitWorkflow(
  session: GitHubReviewToolSession,
  args: CatalogJsonObject,
): Promise<ManagedMcpToolResult> {
  if (typeof args.draftId !== "string" || typeof args.digest !== "string")
    return refusal(GITHUB_SUBMIT_REVIEW, "invalid-arguments");
  return submissionResult(
    GITHUB_SUBMIT_REVIEW,
    await session.submit(
      args.draftId,
      args.digest,
      gitHubReviewEvent(args.event),
      sha256Hex(canonicalise(args)),
    ),
  );
}

async function replyWorkflow<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  session: GitHubReviewToolSession,
  args: CatalogJsonObject,
  context: Context,
): Promise<ManagedMcpToolResult> {
  const name = GITHUB_REPLY_TO_REVIEW_COMMENT;
  const access = await resolveGitHubReviewAccess(
    options,
    GITHUB_REPLY_TO_REVIEW_COMMENT,
    args,
    context,
  );
  if ("reason" in access) return refusal(name, access.reason);
  const reply = gitHubReviewReplyFromAccess(access);
  return reply === undefined
    ? refusal(name, "invalid-arguments")
    : submissionResult(name, await session.reply(reply, sha256Hex(canonicalise(args))));
}

export function gitHubReviewReplyFromAccess(
  access: GitHubReviewAccess,
): GitHubReviewReply | undefined {
  const { comment, body } = access.args;
  if (
    typeof comment !== "number" ||
    !Number.isSafeInteger(comment) ||
    comment < 1 ||
    typeof body !== "string"
  )
    return undefined;
  const normalized = gitHubReviewReplyBody(body);
  return isGitHubReviewBody(normalized) ? { access, comment, body: normalized } : undefined;
}

export function gitHubReviewEvent(value: unknown): GitHubReviewEvent | undefined {
  return value === "APPROVE" || value === "COMMENT" || value === "REQUEST_CHANGES"
    ? value
    : undefined;
}

export function createGitHubReviewWorkflowTools<Context extends ManagedMcpInvocationContext>(
  options: GitHubReadProviderOptions<Context>,
  turn: GitHubReviewTurnState,
): readonly ManagedMcpTool<Context>[] {
  return GITHUB_REVIEW_WORKFLOW.map((definition) => ({
    ...definition,
    execute: (args, context) => runWorkflow(options, turn, definition.name, args, context),
  }));
}
