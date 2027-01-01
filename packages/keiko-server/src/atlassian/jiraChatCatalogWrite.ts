import {
  JIRA_MUTATION_OPERATIONS,
  isJiraAvatarUploadOperation,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { ToolAuthorityAvailability } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-bridge";
import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import type {
  JiraChatAdmissionOptions,
  JiraChatCatalogAction,
  JiraChatCatalogContext,
} from "./jiraChatCatalogConsumer.js";
import type {
  ChatWriteApprovalClaim,
  ChatWriteApprovalEntry,
  JiraChatWriteActionIdentity,
} from "./chatWriteApprovalState.js";
import { sameWriteAction } from "./chatWriteApprovalState.js";
import { isCurrentJiraOperationBinding } from "./jiraProviderComposition.js";
import { jiraOperationActionDigest } from "@oscharko-dev/keiko-connectors/jira-operation-registry";
import { resolveCurrentJiraChatAuthority } from "./jiraChatAuthority.js";
import { chatApprovalContinuationIsLive } from "../chat-approval-continuation-state.js";
import {
  isCurrentJiraChatWriteApproval,
  requestJiraChatWriteApproval,
  jiraChatWriteDisposition,
} from "./jiraChatWriteApproval.js";

const DENIED = { ok: false, reason: "authority-invalid" } as const;
const REVIEW = { ok: false, reason: "approval-required" } as const;
const ALLOWED = { ok: true } as const;

export function jiraChatWriteAction(
  action: JiraChatCatalogAction,
): JiraChatWriteActionIdentity | undefined {
  const operation = JIRA_MUTATION_OPERATIONS.find((value) => value === action.tool);
  return operation === undefined ||
    !isCurrentJiraOperationBinding(action.tool, action.operationBinding)
    ? undefined
    : {
        invocationId: action.actionId,
        operation,
        actionDigest: jiraOperationActionDigest(
          operation,
          action.argumentsDigest,
          action.operationBinding,
          action.sourceDigest,
          action.humanInputRevision,
        ),
      };
}

interface CurrentWrite {
  readonly context: JiraChatCatalogContext;
  readonly identity: JiraChatWriteActionIdentity;
  readonly current: Extract<ReturnType<typeof resolveCurrentJiraChatAuthority>, { ok: true }>;
  readonly registry: NonNullable<
    JiraChatAdmissionOptions["deps"]["atlassianActionApprovalRegistry"]
  >;
  readonly policy: ReturnType<typeof jiraChatWriteDisposition>;
  readonly entry: ChatWriteApprovalEntry | undefined;
  readonly nowIso: string;
}
function continuationIsLive(
  options: JiraChatAdmissionOptions,
  context: JiraChatCatalogContext,
): boolean {
  return (
    context.userMessageId === undefined ||
    chatApprovalContinuationIsLive(options.deps.store, context.userMessageId)
  );
}
function sentBefore(
  options: JiraChatAdmissionOptions,
  context: JiraChatCatalogContext,
  identity: JiraChatWriteActionIdentity,
  podId: string,
): boolean {
  const { operation, actionDigest } = identity;
  const turnRef =
    context.userMessageId === undefined
      ? undefined
      : options.deps.store.findMessageById(context.userMessageId)?.canonicalTurnRef;
  return (
    turnRef !== undefined &&
    options.deps.store.chatToolMutations?.unconfirmedEarlierWrite({
      chatId: context.chatId,
      operation,
      actionDigest,
      podId,
      turnRef,
    }) === true
  );
}
function currentWrite(
  options: JiraChatAdmissionOptions,
  action: JiraChatCatalogAction,
): CurrentWrite | undefined {
  const context = options.context();
  if (!continuationIsLive(options, context)) return undefined;
  const identity = jiraChatWriteAction(action);
  const nowIso = new Date(options.now()).toISOString();
  const current = resolveCurrentJiraChatAuthority(
    options.deps,
    context.chatId,
    context.authorityReference,
    nowIso,
    context.correlationId,
  );
  const registry = options.deps.atlassianActionApprovalRegistry;
  if (!current.ok || identity === undefined || registry === undefined || context.signal.aborted)
    return undefined;
  const policy = jiraChatWriteDisposition(identity.operation, current.envelope, {
    reciprocalLink: options.reciprocalLink === true,
    sentBefore: sentBefore(options, context, identity, current.envelope.subject.podId),
    createsAnyway: options.createsAnyway?.(action) === true,
  });
  const entry = registry.findChatWriteApproval(
    current.envelope.subject,
    context.authorityReference,
    identity.invocationId,
    context.correlationId,
  );
  if (!continuationIsLive(options, context)) return undefined;
  return { context, identity, current, registry, policy, entry, nowIso };
}

function currentEntry(
  options: JiraChatAdmissionOptions,
  facts: CurrentWrite,
): ChatWriteApprovalEntry | undefined {
  const entry = facts.entry;
  return entry !== undefined &&
    sameWriteAction(entry.approval, facts.identity) &&
    isCurrentJiraChatWriteApproval(
      options.deps,
      entry,
      facts.nowIso,
      facts.context.correlationId,
    ) &&
    continuationIsLive(options, facts.context)
    ? entry
    : undefined;
}

export function jiraChatWritePermission(
  options: JiraChatAdmissionOptions,
  action: JiraChatCatalogAction,
  claim?: ChatWriteApprovalClaim,
): ToolAuthorityAvailability {
  const facts = currentWrite(options, action);
  if (facts === undefined) return DENIED;
  if (facts.policy === "allowed") return ALLOWED;
  if (facts.policy !== "review-required") return DENIED;
  if (facts.entry === undefined) return REVIEW;
  const entry = currentEntry(options, facts);
  if (entry === undefined) return DENIED;
  if (entry.approval.state === "pending") return REVIEW;
  if (entry.approval.state === "approved") return ALLOWED;
  return claim !== undefined &&
    facts.registry.isChatWriteClaimCurrent(
      claim,
      facts.current.envelope.subject,
      facts.context.authorityReference,
      facts.identity,
      facts.context.correlationId,
    )
    ? ALLOWED
    : DENIED;
}

/**
 * An attachment is approved only with the file the human can see: its name, size and digest as
 * read now. A file that cannot be reviewed gets no approval at all (#4176).
 */
async function reviewedIdentity(
  options: JiraChatAdmissionOptions,
  action: JiraChatCatalogAction,
  identity: JiraChatWriteActionIdentity,
): Promise<JiraChatWriteActionIdentity | undefined> {
  if (
    identity.operation !== "jira.attach" &&
    identity.operation !== "jira.upload-email-template-pack" &&
    !isJiraAvatarUploadOperation(identity.operation)
  )
    return identity;
  const attachment = await options.attachmentPreview?.(action);
  return attachment === undefined ? undefined : { ...identity, attachment };
}

/**
 * The reviewed identity, plus what the approval names by Jira's own words: the projects by key and
 * name (F09) and a status change by its transition's name and target status (R04). Display only.
 */
export async function withApprovalNames(
  options: JiraChatAdmissionOptions,
  action: JiraChatCatalogAction,
  identity: JiraChatWriteActionIdentity,
): Promise<JiraChatWriteActionIdentity> {
  // Together, inside the one window they share: the card is never held back by three reads in a row.
  const [projects, transition, fields] = await Promise.all([
    options.projectPreview?.(action),
    options.transitionPreview?.(action),
    options.fieldNamesPreview?.(action),
  ]);
  const choices = options.choicePreview?.(action);
  return {
    ...identity,
    ...(choices === undefined ? {} : { choices }),
    ...(projects === undefined ? {} : { projects }),
    ...(transition === undefined ? {} : { transition }),
    ...(fields === undefined ? {} : { fields }),
  };
}

/**
 * What happened to the write approval a person was asked for: it ran out before anyone decided
 * (`expired`, so the model and the card say so instead of "declined"), or nothing special. An
 * approval that is merely gone, after a reset or a shutdown, is never reported as expired.
 */
export type CatalogWriteApprovalWait = "expired" | undefined;

export async function requestCatalogWriteApproval(
  options: JiraChatAdmissionOptions,
  action: JiraChatCatalogAction,
): Promise<CatalogWriteApprovalWait> {
  const context = options.context();
  const requested = await requestedApproval(options, action, context);
  if (requested === undefined) return undefined;
  await options.requestWriteConsent?.(requested, context.signal);
  return options.deps.atlassianActionApprovalRegistry?.chatWriteApprovalExpired(
    requested.approvalId,
    context.correlationId,
  ) === true
    ? "expired"
    : undefined;
}

/** Why this write asks a person even where the mode would send it without asking. */
function confirmationMarks(
  options: JiraChatAdmissionOptions,
  context: JiraChatCatalogContext,
  action: JiraChatCatalogAction,
  identity: JiraChatWriteActionIdentity,
  podId: string,
): Pick<JiraChatWriteActionIdentity, "reciprocalLink" | "sentBefore" | "createsAnyway"> {
  return {
    ...(options.createsAnyway?.(action) === true ? { createsAnyway: true } : {}),
    ...(options.reciprocalLink && identity.operation === "jira.upsert-remote-link"
      ? { reciprocalLink: true }
      : {}),
    ...(sentBefore(options, context, identity, podId) ? { sentBefore: true } : {}),
  };
}

/** The approval a person must decide, if this write needs one. */
async function requestedApproval(
  options: JiraChatAdmissionOptions,
  action: JiraChatCatalogAction,
  context: JiraChatCatalogContext,
): Promise<ChatToolWriteApprovalView | undefined> {
  const identity = jiraChatWriteAction(action);
  if (identity === undefined || options.reviewableWrite?.(action) !== true) return undefined;
  const reviewed = await reviewedIdentity(options, action, identity);
  if (reviewed === undefined) return undefined;
  const current = resolveCurrentJiraChatAuthority(
    options.deps,
    context.chatId,
    context.authorityReference,
    new Date(options.now()).toISOString(),
    context.correlationId,
  );
  if (!current.ok) return undefined;
  const result = requestJiraChatWriteApproval(
    options.deps,
    context.chatId,
    context.authorityReference,
    {
      ...(await withApprovalNames(options, action, reviewed)),
      ...confirmationMarks(options, context, action, identity, current.envelope.subject.podId),
    },
    new Date(options.now()).toISOString(),
    context.correlationId,
    identity.operation === "jira.draft" ? options.draftItemRefs?.(action) : undefined,
  );
  return result.kind === "review-required" ? result.approval : undefined;
}

export function claimJiraChatWrite(
  options: JiraChatAdmissionOptions,
  action: JiraChatCatalogAction,
): { readonly ok: true; readonly claim?: ChatWriteApprovalClaim } | { readonly ok: false } {
  const facts = currentWrite(options, action);
  if (facts === undefined) return { ok: false };
  if (facts.policy === "allowed") return { ok: true };
  const entry = currentEntry(options, facts);
  if (facts.policy !== "review-required" || entry === undefined) return { ok: false };
  return facts.registry.claimChatWriteApproval(
    entry.approval.approvalId,
    facts.current.envelope.subject,
    facts.context.authorityReference,
    facts.identity,
    facts.context.correlationId,
  );
}
