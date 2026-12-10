import { canonicalise } from "./canonical-json.js";
import {
  isGitHubEverydayWriteOperation,
  isGitHubMutationConfirmation,
  isGitHubReviewConfirmation,
  type GitHubMutationConfirmation,
  type GitHubReviewConfirmation,
} from "./github-connectors.js";
import {
  JIRA_MUTATION_OPERATIONS,
  isJiraApprovalNamedIds,
  isJiraApprovalProjects,
  isJiraApprovalTransition,
  isJiraAttachmentPreview,
  isJiraAvatarUploadOperation,
  isJiraDraftRef,
  type JiraApprovalNamedId,
  type JiraApprovalProject,
  type JiraApprovalTransition,
  type JiraAttachmentPreview,
  type JiraMutationOperation,
} from "./jira-tool-execution.js";
import { isChatJiraPodId } from "./bff-wire.js";
import { exactKeys, isRecord } from "./contract-validation-primitives.js";
import { containsBidiOrZeroWidth } from "./text-safety.js";
import { isSafeGitRefName } from "./git-repository.js";
import { isRootRelativeFileIdentifier } from "./editor-workspace-path.js";
import { CODING_RUNTIME_GIT_MAX_STAGE_PATHS } from "./coding-runtime-git.js";
import { CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS } from "./coding-workbench-runtime-approval-review.js";
import {
  invalid,
  result,
  validateSafeId,
  validateStrictUtcInstant,
} from "./coding-workbench-runtime-api-validation.js";
import {
  isCodingWorkbenchMode,
  resolveEffectiveCodingWorkbenchMode,
  type CodingWorkbenchBudget,
  type CodingWorkbenchMode,
  type CodingWorkbenchValidationResult,
} from "./coding-workbench.js";

/** Private server facts. A model or browser cannot choose the actor or either generation. */
export interface JiraChatToolAuthoritySubject {
  readonly kind?: never;
  readonly configurationDigest?: never;
  readonly actorDigest: string;
  readonly chatId: string;
  readonly podId: string;
  readonly bindingGeneration: number;
  readonly authenticationGeneration: number;
}

/** A subject bound to one server-derived configuration digest; no Jira Pod fact ever applies. */
interface DigestBoundChatToolAuthoritySubject<Kind extends string> {
  readonly kind: Kind;
  readonly actorDigest: string;
  readonly chatId: string;
  readonly configurationDigest: string;
  readonly podId?: never;
  readonly bindingGeneration?: never;
  readonly authenticationGeneration?: never;
}
export type McpChatToolAuthoritySubject = DigestBoundChatToolAuthoritySubject<"configured-mcp">;
/** Local Knowledge selection is separate from external MCP configuration and Jira credentials. */
export type KnowledgeChatToolAuthoritySubject =
  DigestBoundChatToolAuthoritySubject<"knowledge-pods">;
/**
 * A folder a person connected to the Chat, read locally. The digest binds the Chat's current
 * server-issued grounding scope, so a changed folder scope never reuses a retained authority.
 */
export type ConnectedFolderChatToolAuthoritySubject =
  DigestBoundChatToolAuthoritySubject<"connected-folder">;
/** A registered worktree attached as a whole folder, identified by its Chat scope digest. */
export type ConnectedRepositoryChatToolAuthoritySubject =
  DigestBoundChatToolAuthoritySubject<"connected-repository">;
/** A server-owned GitHub Pod generation and Chat selection bound as one digest. */
export type GitHubChatToolAuthoritySubject = DigestBoundChatToolAuthoritySubject<"github-pod">;
export type ChatToolAuthoritySubject =
  | JiraChatToolAuthoritySubject
  | McpChatToolAuthoritySubject
  | KnowledgeChatToolAuthoritySubject
  | ConnectedFolderChatToolAuthoritySubject
  | ConnectedRepositoryChatToolAuthoritySubject
  | GitHubChatToolAuthoritySubject;

/** Ordinary Chat authority binds the selected source and the accepted mode. */
export interface ChatToolAuthorityEnvelope {
  readonly schemaVersion: "1";
  readonly kind: "chat-tool-authority";
  readonly runId: string;
  readonly subject: ChatToolAuthoritySubject;
  readonly requestedMode: CodingWorkbenchMode;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly effectiveMode: CodingWorkbenchMode;
  readonly actionClasses:
    readonly ["connector-access"] | readonly ["connector-access", "network-egress"];
  readonly connectorScopes: readonly (
    | "issue-tracker.read"
    | "issue-tracker.write"
    | "issue-tracker.admin"
    | "mcp.tools"
    | "knowledge.read"
    | "folder.read"
    | "source-control.read"
    | "source-control.write"
  )[];
  readonly budget: CodingWorkbenchBudget & { readonly maxPatchBytes: 0 };
  readonly expiresAt: string;
  /** Digest of server-validated human acceptance; never a model-supplied approval. */
  readonly approvalProofDigest: string;
}

/** Shared ceiling for a Chat tool turn and the descriptors admitted within it. */
export const CHAT_TOOL_TURN_RUNTIME_MS_MAX = 480 * 60_000;

const MCP_SUBJECT_KEYS = ["kind", "actorDigest", "chatId", "configurationDigest"] as const;
/** Local sources: read on this device, no network egress, no consent grant and no write approval. */
const LOCAL_SUBJECT_SCOPES: ReadonlyMap<unknown, string> = new Map([
  ["knowledge-pods", "knowledge.read"],
  ["connected-folder", "folder.read"],
]);
function localSubjectScope(subject: unknown): string | undefined {
  return isRecord(subject) ? LOCAL_SUBJECT_SCOPES.get(subject.kind) : undefined;
}
/** Subjects identified by one server-derived configuration digest instead of Jira generations. */
function isDigestSubject(value: Record<string, unknown>): boolean {
  return (
    value.kind === "configured-mcp" ||
    value.kind === "github-pod" ||
    value.kind === "connected-repository" ||
    LOCAL_SUBJECT_SCOPES.has(value.kind)
  );
}
const SUBJECT_KEYS = [
  "actorDigest",
  "chatId",
  "podId",
  "bindingGeneration",
  "authenticationGeneration",
] as const;
const ENVELOPE_KEYS = [
  "schemaVersion",
  "kind",
  "runId",
  "subject",
  "requestedMode",
  "deploymentCeiling",
  "effectiveMode",
  "actionClasses",
  "connectorScopes",
  "budget",
  "expiresAt",
  "approvalProofDigest",
] as const;
const BUDGET_KEYS = ["maxRuntimeMs", "maxToolCalls", "maxPatchBytes"] as const;
// Envelopes minted before the cumulative prompt-token allowance was removed (#4346) may still carry
// this key: it is accepted while it keeps its old shape (a positive safe integer), never required
// and never enforced.
const LEGACY_BUDGET_KEY = "maxPromptTokens";
const CONNECTOR_SCOPES = new Set([
  "issue-tracker.read",
  "issue-tracker.write",
  "issue-tracker.admin",
]);

function validateKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  errors: string[],
  path = "chatAuthority",
): void {
  // The shared key checker names unknown keys. This boundary returns only closed diagnostics.
  if (exactKeys(value, keys, path).length > 0) errors.push(`${path} has unknown fields`);
  if (keys.some((key) => !Object.hasOwn(value, key))) errors.push(`${path} has missing own fields`);
}

function validateDigest(value: unknown, path: string, errors: string[]): void {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    errors.push(`${path} must be a SHA-256 digest`);
}

function positiveCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function validateChatToolAuthoritySubject(
  value: unknown,
): CodingWorkbenchValidationResult<ChatToolAuthoritySubject> {
  if (!isRecord(value)) return invalid("chatAuthority.subject must be an object");
  const errors: string[] = [];
  validateKeys(value, isDigestSubject(value) ? MCP_SUBJECT_KEYS : SUBJECT_KEYS, errors);
  validateDigest(value.actorDigest, "chatAuthority.subject.actorDigest", errors);
  validateSafeId(value.chatId, "chatAuthority.subject.chatId", errors, 128);
  if (isDigestSubject(value)) {
    validateDigest(value.configurationDigest, "chatAuthority.subject.configurationDigest", errors);
    return result(value, errors);
  }
  if (!isChatJiraPodId(value.podId)) errors.push("chatAuthority.subject.podId is invalid");
  for (const key of ["bindingGeneration", "authenticationGeneration"]) {
    if (!positiveCount(value[key]))
      errors.push(`chatAuthority.subject.${key} must be a positive safe integer`);
  }
  return result(value, errors);
}

function validateModes(value: Record<string, unknown>, errors: string[]): void {
  for (const key of ["requestedMode", "deploymentCeiling", "effectiveMode"]) {
    if (!isCodingWorkbenchMode(value[key])) errors.push(`chatAuthority.${key} is invalid`);
  }
  if (
    value.effectiveMode !==
    resolveEffectiveCodingWorkbenchMode(value.requestedMode, value.deploymentCeiling)
  ) {
    errors.push("chatAuthority.effectiveMode must match the shared mode ceiling");
  }
}

function scopesFor(subject: unknown): ReadonlySet<string> {
  const local = localSubjectScope(subject);
  if (local !== undefined) return new Set([local]);
  if (isRecord(subject) && subject.kind === "github-pod")
    return new Set(["source-control.read", "source-control.write"]);
  if (isRecord(subject) && subject.kind === "connected-repository")
    return new Set(["folder.read", "source-control.write"]);
  return isRecord(subject) && subject.kind === "configured-mcp"
    ? new Set(["mcp.tools"])
    : CONNECTOR_SCOPES;
}
/** The one rule for a subject's action classes: a local source carries no network egress. */
export function chatToolAuthorityActionClasses(
  subject: unknown,
): ChatToolAuthorityEnvelope["actionClasses"] {
  return localSubjectScope(subject) === undefined
    ? ["connector-access", "network-egress"]
    : ["connector-access"];
}
function validActionClasses(subject: unknown, actions: unknown): boolean {
  if (!Array.isArray(actions)) return false;
  const expected: readonly string[] = chatToolAuthorityActionClasses(subject);
  return (
    actions.length === expected.length &&
    expected.every((action, index) => actions[index] === action)
  );
}
function validateCapabilities(value: Record<string, unknown>, errors: string[]): void {
  if (!validActionClasses(value.subject, value.actionClasses))
    errors.push("chatAuthority.actionClasses must match its local or connected subject");
  const scopes: unknown = value.connectorScopes;
  const allowed = scopesFor(value.subject);
  if (
    !Array.isArray(scopes) ||
    scopes.length < 1 ||
    scopes.length > allowed.size ||
    !scopes.every((scope: unknown) => typeof scope === "string" && allowed.has(scope)) ||
    new Set(scopes).size !== scopes.length
  ) {
    errors.push("chatAuthority.connectorScopes must contain distinct scopes for its subject");
  }
}

function legacyBudgetKeys(budget: Record<string, unknown>): readonly string[] {
  return Object.hasOwn(budget, LEGACY_BUDGET_KEY) ? [LEGACY_BUDGET_KEY] : [];
}

function validateBudget(value: unknown, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push("chatAuthority.budget must be an object");
    return;
  }
  validateKeys(
    Object.fromEntries(Object.entries(value).filter(([key]) => key !== LEGACY_BUDGET_KEY)),
    BUDGET_KEYS,
    errors,
  );
  for (const key of ["maxRuntimeMs", "maxToolCalls", ...legacyBudgetKeys(value)]) {
    if (!positiveCount(value[key]))
      errors.push(`chatAuthority.budget.${key} must be a positive safe integer`);
  }
  if (value.maxPatchBytes !== 0) errors.push("chatAuthority.budget.maxPatchBytes must be zero");
}

export function validateChatToolAuthorityEnvelope(
  value: unknown,
): CodingWorkbenchValidationResult<ChatToolAuthorityEnvelope> {
  if (!isRecord(value)) return invalid("chatAuthority must be an object");
  const errors: string[] = [];
  validateKeys(value, ENVELOPE_KEYS, errors);
  if (value.schemaVersion !== "1" || value.kind !== "chat-tool-authority") {
    errors.push("chatAuthority kind or schemaVersion is invalid");
  }
  validateSafeId(value.runId, "chatAuthority.runId", errors, 128);
  const subject = validateChatToolAuthoritySubject(value.subject);
  if (!subject.ok) errors.push(...subject.errors);
  validateModes(value, errors);
  validateCapabilities(value, errors);
  validateBudget(value.budget, errors);
  validateStrictUtcInstant(value.expiresAt, "chatAuthority.expiresAt", errors);
  validateDigest(value.approvalProofDigest, "chatAuthority.approvalProofDigest", errors);
  return result(value, errors);
}

export const CHAT_TOOL_READ_GRANT_STATES = [
  "pending",
  "granted",
  "rejected",
  "expired",
  "revoked",
] as const;
export type ChatToolReadGrantState = (typeof CHAT_TOOL_READ_GRANT_STATES)[number];
export const CHAT_TOOL_READ_DISCLOSURE_VERSION = "jira-chat-read-v1";
export const MCP_CHAT_READ_DISCLOSURE_VERSION = "mcp-chat-read-v1";
type ReadDisclosureVersion =
  typeof CHAT_TOOL_READ_DISCLOSURE_VERSION | typeof MCP_CHAT_READ_DISCLOSURE_VERSION;

interface ChatToolReadGrantFacts {
  readonly schemaVersion: "1";
  readonly kind: "jira-chat-read-grant" | "mcp-chat-read-grant";
  readonly grantId: string;
  readonly subject: JiraChatToolAuthoritySubject | McpChatToolAuthoritySubject;
  /** Consent covers model transmission and retention in this conversation, not writes or import. */
  readonly disclosureVersion: ReadDisclosureVersion;
  readonly requestedAt: number;
  readonly expiresAt: number;
}

/** Private server record. Browser projections must omit actor facts and acceptance evidence. */
export type ChatToolReadGrant = ChatToolReadGrantFacts &
  (
    | { readonly state: "pending" | "rejected"; readonly consentProofDigest: null }
    | { readonly state: "granted"; readonly consentProofDigest: string }
    | { readonly state: "expired" | "revoked"; readonly consentProofDigest: string | null }
  );

/** Public consent card; private actor, authority and acceptance evidence remain server-owned. */
export interface JiraChatToolReadGrantView {
  readonly kind: "jira-chat-read";
  readonly configurationDigest?: never;
  readonly grantId: string;
  readonly chatId: string;
  readonly podId: string;
  readonly bindingGeneration: number;
  readonly authenticationGeneration: number;
  readonly state: ChatToolReadGrantState;
  readonly disclosureVersion: ReadDisclosureVersion;
  readonly requestedAt: number;
  readonly expiresAt: number;
}

export interface McpChatToolReadGrantView {
  readonly kind: "mcp-chat-read";
  readonly grantId: string;
  readonly chatId: string;
  readonly configurationDigest: string;
  readonly podId?: never;
  readonly bindingGeneration?: never;
  readonly authenticationGeneration?: never;
  readonly state: ChatToolReadGrantState;
  readonly disclosureVersion: typeof MCP_CHAT_READ_DISCLOSURE_VERSION;
  readonly requestedAt: number;
  readonly expiresAt: number;
}
export type ChatToolReadGrantView = JiraChatToolReadGrantView | McpChatToolReadGrantView;

const READ_GRANT_KEYS = [
  "schemaVersion",
  "kind",
  "grantId",
  "subject",
  "disclosureVersion",
  "requestedAt",
  "expiresAt",
  "state",
  "consentProofDigest",
] as const;
const READ_GRANT_STATES: ReadonlySet<unknown> = new Set(CHAT_TOOL_READ_GRANT_STATES);

function validateReadGrantState(value: Record<string, unknown>, errors: string[]): void {
  if (!READ_GRANT_STATES.has(value.state)) errors.push("chatReadGrant.state is invalid");
  if (value.state === "granted" || value.consentProofDigest !== null)
    validateDigest(value.consentProofDigest, "chatReadGrant.consentProofDigest", errors);
  if (
    (value.state === "pending" || value.state === "rejected") &&
    value.consentProofDigest !== null
  )
    errors.push("chatReadGrant has unexpected acceptance evidence");
}

function readGrantFamily(subject: unknown): { kind: string; disclosure: ReadDisclosureVersion } {
  return isRecord(subject) && subject.kind === "configured-mcp"
    ? { kind: "mcp-chat-read-grant", disclosure: MCP_CHAT_READ_DISCLOSURE_VERSION }
    : { kind: "jira-chat-read-grant", disclosure: CHAT_TOOL_READ_DISCLOSURE_VERSION };
}
function validateReadGrantSubject(value: unknown, errors: string[]): void {
  if (localSubjectScope(value) !== undefined || (isRecord(value) && value.kind === "github-pod"))
    errors.push("chatReadGrant.subject is invalid");
  const subject = validateChatToolAuthoritySubject(value);
  if (!subject.ok) errors.push(...subject.errors);
}
/** Structural validation does not establish consent or extend its lifetime. */
export function validateChatToolReadGrant(
  value: unknown,
): CodingWorkbenchValidationResult<ChatToolReadGrant> {
  if (!isRecord(value)) return invalid("chatReadGrant must be an object");
  const errors: string[] = [];
  validateKeys(value, READ_GRANT_KEYS, errors, "chatReadGrant");
  const family = readGrantFamily(value.subject);
  validateReadGrantSubject(value.subject, errors);
  if (value.schemaVersion !== "1" || value.kind !== family.kind)
    errors.push("chatReadGrant kind or schemaVersion is invalid");
  validateSafeId(value.grantId, "chatReadGrant.grantId", errors, 128);
  if (value.disclosureVersion !== family.disclosure)
    errors.push("chatReadGrant.disclosureVersion is invalid");
  if (
    !positiveCount(value.requestedAt) ||
    !positiveCount(value.expiresAt) ||
    value.expiresAt <= value.requestedAt
  )
    errors.push("chatReadGrant lifetime is invalid");
  validateReadGrantState(value, errors);
  return result(value, errors);
}

export const CHAT_TOOL_WRITE_APPROVAL_STATES = [
  "pending",
  "approved",
  "claimed",
  "rejected",
  "expired",
  "revoked",
] as const;
export type ChatToolWriteApprovalState = (typeof CHAT_TOOL_WRITE_APPROVAL_STATES)[number];

/** The corresponding stored tool call owns the redacted action preview; private authority stays server-side. */
export interface JiraChatToolWriteApprovalView {
  readonly kind: "jira-chat-write";
  readonly configurationDigest?: never;
  readonly approvalId: string;
  readonly chatId: string;
  readonly podId: string;
  readonly bindingGeneration: number;
  readonly authenticationGeneration: number;
  readonly invocationId: string;
  readonly operation: JiraMutationOperation;
  readonly actionDigest: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly state: ChatToolWriteApprovalState;
  /** Draft items the human deselected when approving a `jira.draft` (#4178). */
  readonly excludedItemRefs?: readonly string[];
  /**
   * The file a `jira.attach` approval covers, read by the server when the approval was requested:
   * name, size and digest, never content. The upload is refused if the file no longer matches (#4176).
   */
  readonly attachment?: JiraAttachmentPreview;
  /**
   * The projects the action targets, by key and name, read by the server when the approval was
   * requested so that every card names them, the first of a Chat included. A project Jira did not
   * answer is listed by its reference alone; the card never invents a name.
   */
  readonly projects?: readonly JiraApprovalProject[];
  /**
   * The status change a `jira.transition` approval covers, by the transition's name and target status
   * as Jira's list for the issue answered when the approval was requested; the reference alone when it
   * could not be read. Display only, never identity.
   */
  readonly transition?: JiraApprovalTransition;
  /**
   * The names Jira gives this person for the fields the call carries (a Jira field id such as
   * `customfield_10112`), read by the server when the approval was requested. Display only.
   */
  readonly fields?: readonly JiraApprovalNamedId[];
}
export const CHAT_GIT_WRITE_OPERATIONS = [
  "git.stage",
  "git.unstage",
  "git.commit",
  "git.branch-create",
  "git.branch-switch",
  "git.fetch",
  "git.pull",
  "git.pr-checkout",
  "git.push",
  "git.init",
] as const;
export type ChatGitWriteOperation = (typeof CHAT_GIT_WRITE_OPERATIONS)[number];
/** The longest commit message a repository-bound Chat may propose and show for approval. */
export const CHAT_GIT_COMMIT_MESSAGE_MAX_CHARS = 4_096;

/**
 * What a repository-bound Chat Git write would do, shown for the person's decision. Index changes
 * list their paths; a commit shows its exact message; a branch, sync or push names its branch,
 * remote and the exact commit. Display only: `effectDigest` binds the executed command.
 */
/** How a commit changes one staged file. */
export type ChatGitChangeKind = "added" | "modified" | "deleted";

export interface ChatGitWriteApprovalPreview {
  readonly operation: ChatGitWriteOperation;
  readonly paths: readonly string[];
  readonly pathCount: number;
  /** A commit's change to each listed path, in the order of `paths`. */
  readonly changeKinds?: readonly ChatGitChangeKind[];
  /** How many of all the paths a commit takes it deletes, listed or not. */
  readonly deletedCount?: number;
  readonly branch?: string;
  readonly remote?: string;
  /** The remote-tracking branch a pull brings in (`origin/main`), as the branch tracks it. */
  readonly upstream?: string;
  /** Where a push, fetch or pull goes: each URL's host and path, never a user name or password. */
  readonly destination?: string;
  readonly revision?: string;
  /** What a new branch starts at, as the person named it: a branch, remote-tracking branch or commit. */
  readonly startPoint?: string;
  /** How a pull joins a diverged branch; absent for a pull that only fast-forwards. */
  readonly strategy?: ChatGitPullStrategy;
  /** The pull request a `git.pr-checkout` brings into a local branch. */
  readonly pullRequest?: number;
  readonly message?: string;
  readonly effectDigest: string;
}

/** How `git.pull` joins a branch that has diverged from its upstream. */
export const CHAT_GIT_PULL_STRATEGIES = ["rebase", "merge"] as const;
export type ChatGitPullStrategy = (typeof CHAT_GIT_PULL_STRATEGIES)[number];

export function isChatGitPullStrategy(value: unknown): value is ChatGitPullStrategy {
  return CHAT_GIT_PULL_STRATEGIES.includes(value as ChatGitPullStrategy);
}

/** The largest pull request number a Chat may name: a signed 32-bit integer, as hosts number them. */
export const CHAT_GIT_PULL_REQUEST_MAX = 2_147_483_647;

export function isChatGitPullRequestNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 1 &&
    value <= CHAT_GIT_PULL_REQUEST_MAX
  );
}

/**
 * A start point a Chat may name for a new branch: a branch, a remote-tracking branch or a commit,
 * never an option, a full ref, a revision expression or a range.
 */
export function isChatGitStartPoint(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    // HEAD and Git's other pseudo-refs (FETCH_HEAD, ORIG_HEAD, MERGE_HEAD, …) name no branch.
    !/^[A-Z_]*HEAD$/u.test(value) &&
    !value.startsWith("refs/") &&
    !value.startsWith("-") &&
    isSafeGitRefName(value)
  );
}

/** The longest push destination a Git write preview shows. */
export const CHAT_GIT_DESTINATION_MAX_CHARS = 512;

// Characters that would hide, reorder or imitate part of a text: controls, format characters, lone
// surrogates, the default-ignorable characters (variation selectors, the combining grapheme joiner
// and the Hangul fillers among them) and the blank Braille pattern, which renders as nothing. A
// name also hides behind every separator but the space; a commit message is prose, so its line
// breaks, tabs and the spaces of its language are text.
const HIDDEN = String.raw`\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800`;
const HIDDEN_NAME_CHARACTER = new RegExp(String.raw`(?! )[${HIDDEN}\p{Z}]`, "u");
const HIDDEN_MESSAGE_CHARACTER = new RegExp(String.raw`(?![\n\t])[${HIDDEN}\p{Zl}\p{Zp}]`, "u");
// A literal replacement character is marked as well, so every mark names the one character it
// stands for and two different texts never read alike.
const MARKED_NAME_CHARACTERS = new RegExp(String.raw`(?! )[${HIDDEN}\p{Z}\uFFFD]`, "gu");
const MARKED_MESSAGE_CHARACTERS = new RegExp(
  String.raw`(?![\n\t])[${HIDDEN}\p{Zl}\p{Zp}\uFFFD]`,
  "gu",
);
/** The longest mark of one character: a replacement mark and "[U+10FFFF]". */
export const CHAT_GIT_MARK_MAX_CHARS = 11;

/** How a card shows one character it must not render: a replacement mark and its code point. */
export function markedCharacter(character: string): string {
  const codePoint = (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0");
  return `\uFFFD[U+${codePoint}]`;
}

/** A name with every character that would hide, reorder or imitate it shown as its mark. */
export function withHiddenCharactersMarked(text: string): string {
  return text.replace(MARKED_NAME_CHARACTERS, (character) => markedCharacter(character));
}

/** A commit message with every character that would hide or reorder it shown as its mark. */
export function messageWithHiddenCharactersMarked(text: string): string {
  return text.replace(MARKED_MESSAGE_CHARACTERS, (character) => markedCharacter(character));
}

/** Whether a name still holds a character a card must not render. */
export function hasHiddenNameCharacter(text: string): boolean {
  return HIDDEN_NAME_CHARACTER.test(text);
}

/** A path a card shows as it is: contained in the folder and free of hidden characters. */
function isShownPath(path: unknown): boolean {
  return (
    typeof path === "string" && isRootRelativeFileIdentifier(path) && !hasHiddenNameCharacter(path)
  );
}

const CHAT_GIT_WRITE_OPERATION_SET: ReadonlySet<unknown> = new Set(CHAT_GIT_WRITE_OPERATIONS);
export function isChatGitWriteOperation(value: unknown): value is ChatGitWriteOperation {
  return CHAT_GIT_WRITE_OPERATION_SET.has(value);
}

/** A Git remote name a Chat may name: no option, path or URL form. */
export function isChatGitRemoteName(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u.test(value);
}

export function isChatGitBranchName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 255 &&
    value !== "HEAD" &&
    !value.startsWith("-") &&
    !value.startsWith("refs/") &&
    isSafeGitRefName(value)
  );
}

/**
 * The longest server question a card shows, as large as an external call's whole result: a GitHub
 * review confirmation carries the exact review text and every inline comment. Only a question past
 * this memory bound is declined before it reaches a card.
 */
export const MCP_SERVER_CONFIRMATION_MESSAGE_MAX = 1_048_576;
/**
 * The question an external MCP server asked before it writes (an MCP elicitation). Untrusted plain
 * text, credential floor applied; the card shows it as text, never as markup.
 */
export interface McpServerConfirmationPreview {
  readonly message: string;
}
export function isMcpServerConfirmationPreview(
  value: unknown,
): value is McpServerConfirmationPreview {
  if (!isRecord(value)) return false;
  const message = value.message;
  return (
    Object.keys(value).length === 1 &&
    typeof message === "string" &&
    message.trim().length > 0 &&
    message.length <= MCP_SERVER_CONFIRMATION_MESSAGE_MAX &&
    !containsBidiOrZeroWidth(message)
  );
}
export interface McpChatToolWriteApprovalView {
  readonly kind: "mcp-chat-write";
  readonly approvalId: string;
  readonly chatId: string;
  readonly configurationDigest: string;
  readonly podId?: never;
  readonly bindingGeneration?: never;
  readonly authenticationGeneration?: never;
  readonly invocationId: string;
  readonly operation: string;
  readonly actionDigest: string;
  readonly requestedAt: number;
  readonly expiresAt: number;
  readonly state: ChatToolWriteApprovalState;
  readonly githubReview?: GitHubReviewConfirmation;
  readonly githubMutation?: GitHubMutationConfirmation;
  readonly gitWrite?: ChatGitWriteApprovalPreview;
  /** Present only on the card an external server's confirmation request opened, in every mode. */
  readonly serverConfirmation?: McpServerConfirmationPreview;
  /** A GitHub confirmation withdrawn while still pending cannot have dispatched a write. */
  readonly revokedBeforeClaim?: true;
}
export type ChatToolWriteApprovalView =
  JiraChatToolWriteApprovalView | McpChatToolWriteApprovalView;

const SERVER_QUESTION_AFTER: ReadonlySet<ChatToolWriteApprovalState> = new Set([
  "approved",
  "claimed",
]);

/**
 * ADR-0181 D2: an external MCP server may ask the person during a call the person already approved.
 * The card then moves once from that approved call to the server's pending question about the
 * very same action; approving the call never answers the server, and nothing else replaces a card.
 * The server's transcript and the Chat's live stream apply this one rule.
 */
export function isServerQuestionAfterApprovedCall(
  previous: ChatToolWriteApprovalView,
  next: ChatToolWriteApprovalView,
): boolean {
  if (previous.kind !== "mcp-chat-write" || next.kind !== "mcp-chat-write") return false;
  return (
    previous.serverConfirmation === undefined &&
    next.serverConfirmation !== undefined &&
    // The transcript may still show the decision when the guard has already claimed it.
    SERVER_QUESTION_AFTER.has(previous.state) &&
    next.state === "pending" &&
    isFreshQuestionCard(previous, next) &&
    isSameCall(previous, next)
  );
}

type McpWriteApprovalView = Extract<ChatToolWriteApprovalView, { kind: "mcp-chat-write" }>;

/** The question is a card of its own: its own id, a digest that also covers its text, a later life. */
function isFreshQuestionCard(previous: McpWriteApprovalView, next: McpWriteApprovalView): boolean {
  return (
    next.approvalId !== previous.approvalId &&
    next.actionDigest !== previous.actionDigest &&
    next.requestedAt >= previous.requestedAt &&
    next.expiresAt > next.requestedAt
  );
}

/** Everything else the person approved is the same: the server asks about that very action. */
function isSameCall(previous: McpWriteApprovalView, next: McpWriteApprovalView): boolean {
  const {
    serverConfirmation: _question,
    approvalId: _nextId,
    actionDigest: _nextDigest,
    requestedAt: _nextAt,
    expiresAt: _nextUntil,
    state: _nextState,
    ...question
  } = next;
  const {
    approvalId: _id,
    actionDigest: _digest,
    requestedAt: _at,
    expiresAt: _until,
    state: _state,
    ...call
  } = previous;
  return canonicalise(question) === canonicalise(call);
}

export interface ChatToolWriteApprovalDecision {
  readonly decision: "approve" | "reject";
  readonly actionDigest: string;
  /** Draft items to leave out of an approved `jira.draft`; their dependents follow (#4178). */
  readonly excludedItemRefs?: readonly string[];
}
function validateExcludedItemRefs(value: unknown, path: string, errors: string[]): void {
  if (!Array.isArray(value) || !value.every(isJiraDraftRef) || new Set(value).size !== value.length)
    errors.push(`${path} is invalid`);
}
const WRITE_APPROVAL_KEYS = [
  "kind",
  "approvalId",
  "chatId",
  "podId",
  "bindingGeneration",
  "authenticationGeneration",
  "invocationId",
  "operation",
  "actionDigest",
  "requestedAt",
  "expiresAt",
  "state",
] as const;
const JIRA_APPROVAL_SUBJECT_KEYS = new Set([
  "podId",
  "bindingGeneration",
  "authenticationGeneration",
]);
const MCP_WRITE_APPROVAL_KEYS = [
  ...WRITE_APPROVAL_KEYS.filter((key) => !JIRA_APPROVAL_SUBJECT_KEYS.has(key)),
  "configurationDigest",
];
const WRITE_APPROVAL_STATES: ReadonlySet<unknown> = new Set(CHAT_TOOL_WRITE_APPROVAL_STATES);
const WRITE_OPERATIONS: ReadonlySet<unknown> = new Set(JIRA_MUTATION_OPERATIONS);

function validateWriteApprovalLifetime(value: Record<string, unknown>, errors: string[]): void {
  const keys =
    value.kind === "mcp-chat-write"
      ? ["requestedAt", "expiresAt"]
      : ["bindingGeneration", "authenticationGeneration", "requestedAt", "expiresAt"];
  for (const key of keys)
    if (!positiveCount(value[key])) errors.push(`chatWriteApproval.${key} is invalid`);
  if (
    typeof value.expiresAt === "number" &&
    typeof value.requestedAt === "number" &&
    value.expiresAt <= value.requestedAt
  )
    errors.push("chatWriteApproval lifetime is invalid");
}

function validateWriteApprovalSubject(value: Record<string, unknown>, errors: string[]): void {
  if (value.kind === "mcp-chat-write") {
    validateDigest(value.configurationDigest, "chatWriteApproval.configurationDigest", errors);
    validateSafeId(value.operation, "chatWriteApproval.operation", errors, 256);
  } else {
    if (!isChatJiraPodId(value.podId)) errors.push("chatWriteApproval.podId is invalid");
    if (!WRITE_OPERATIONS.has(value.operation))
      errors.push("chatWriteApproval.operation is invalid");
  }
}
function uploadWriteApproval(value: Record<string, unknown>): boolean {
  return (
    value.operation === "jira.upload-email-template-pack" ||
    (typeof value.operation === "string" && isJiraAvatarUploadOperation(value.operation))
  );
}
function validateWriteApprovalAttachment(value: Record<string, unknown>, errors: string[]): void {
  if (!isJiraAttachmentPreview(value.attachment))
    errors.push("chatWriteApproval.attachment is invalid");
  if (value.operation !== "jira.attach" && !uploadWriteApproval(value))
    errors.push("chatWriteApproval.operation is invalid");
}
const JIRA_OPTIONAL_APPROVAL_KEYS = [
  "excludedItemRefs",
  "attachment",
  "projects",
  "transition",
  "fields",
] as const;
function validateWriteApprovalOptionals(value: Record<string, unknown>, errors: string[]): void {
  if (Object.hasOwn(value, "excludedItemRefs")) {
    validateExcludedItemRefs(value.excludedItemRefs, "chatWriteApproval.excludedItemRefs", errors);
    if (value.operation !== "jira.draft") errors.push("chatWriteApproval.operation is invalid");
  }
  if (Object.hasOwn(value, "attachment")) validateWriteApprovalAttachment(value, errors);
  if (Object.hasOwn(value, "projects") && !isJiraApprovalProjects(value.projects))
    errors.push("chatWriteApproval.projects is invalid");
  validateWriteApprovalNames(value, errors);
}
/** The display names the server read for the card: the fields of the call and a transition's names. */
function validateWriteApprovalNames(value: Record<string, unknown>, errors: string[]): void {
  if (Object.hasOwn(value, "fields") && !isJiraApprovalNamedIds(value.fields))
    errors.push("chatWriteApproval.fields is invalid");
  if (!Object.hasOwn(value, "transition")) return;
  if (!isJiraApprovalTransition(value.transition))
    errors.push("chatWriteApproval.transition is invalid");
  if (value.operation !== "jira.transition") errors.push("chatWriteApproval.operation is invalid");
}
const GITHUB_REVIEW_APPROVAL_OPERATIONS = new Set<unknown>([
  "github.submit-review",
  "github.reply-to-review-comment",
]);
function validateMcpWriteApprovalKeys(value: Record<string, unknown>, errors: string[]): void {
  if (isChatGitWriteOperation(value.operation)) {
    validateKeys(value, [...MCP_WRITE_APPROVAL_KEYS, "gitWrite"], errors, "chatWriteApproval");
    if (!isGitWriteApprovalPreview(value.gitWrite) || value.gitWrite.operation !== value.operation)
      errors.push("chatWriteApproval.gitWrite is invalid");
    return;
  }
  const github = GITHUB_REVIEW_APPROVAL_OPERATIONS.has(value.operation);
  const mutation = isGitHubEverydayWriteOperation(value.operation);
  if (value.operation === "github.write")
    errors.push("chatWriteApproval requires a concrete GitHub operation");
  if (!github && !mutation) {
    validateServerConfirmationKeys(value, errors);
    return;
  }
  validateGitHubWriteApprovalPreview(value, mutation, errors);
}

/** A configured server's card may carry the server's own question, and nothing else. */
function validateServerConfirmationKeys(value: Record<string, unknown>, errors: string[]): void {
  if (!Object.hasOwn(value, "serverConfirmation")) {
    validateKeys(value, MCP_WRITE_APPROVAL_KEYS, errors, "chatWriteApproval");
    return;
  }
  validateKeys(
    value,
    [...MCP_WRITE_APPROVAL_KEYS, "serverConfirmation"],
    errors,
    "chatWriteApproval",
  );
  if (!isMcpServerConfirmationPreview(value.serverConfirmation))
    errors.push("chatWriteApproval.serverConfirmation is invalid");
}

type GitWritePreviewDetailKey =
  | "branch"
  | "remote"
  | "upstream"
  | "destination"
  | "revision"
  | "startPoint"
  | "strategy"
  | "pullRequest"
  | "message"
  | "changeKinds"
  | "deletedCount";

const GIT_WRITE_PREVIEW_DETAIL_KEYS: Readonly<
  Record<ChatGitWriteOperation, readonly GitWritePreviewDetailKey[]>
> = {
  "git.stage": [],
  "git.unstage": [],
  "git.commit": ["branch", "message", "changeKinds", "deletedCount"],
  "git.branch-create": ["branch", "revision", "startPoint"],
  "git.branch-switch": ["branch"],
  "git.fetch": ["remote", "destination"],
  "git.pull": ["branch", "remote", "upstream", "destination", "strategy"],
  "git.pr-checkout": ["branch", "remote", "destination", "pullRequest"],
  "git.push": ["branch", "remote", "destination", "revision"],
  "git.init": ["branch"],
};

// A commit shows what it takes from the index: every staged path up to the review bound, less any
// the credential floor would alter, and the count of all of them.
function isCommitPreviewPaths(paths: unknown, pathCount: unknown): boolean {
  return (
    positiveCount(pathCount) &&
    Array.isArray(paths) &&
    paths.length <= Math.min(pathCount, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS) &&
    paths.every(isShownPath)
  );
}

function isIndexPreviewPaths(paths: unknown, pathCount: unknown): boolean {
  return (
    positiveCount(pathCount) &&
    pathCount <= CODING_RUNTIME_GIT_MAX_STAGE_PATHS &&
    Array.isArray(paths) &&
    paths.length === Math.min(pathCount, CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS) &&
    paths.every(isShownPath)
  );
}

function isGitWritePreviewPaths(
  operation: ChatGitWriteOperation,
  paths: unknown,
  pathCount: unknown,
): boolean {
  if (operation === "git.commit") return isCommitPreviewPaths(paths, pathCount);
  if (operation === "git.stage" || operation === "git.unstage")
    return isIndexPreviewPaths(paths, pathCount);
  return pathCount === 0 && Array.isArray(paths) && paths.length === 0;
}

// A commit card always shows its message, and a push, fetch or pull card always names where the
// operation goes.
const GIT_WRITE_PREVIEW_REQUIRED_KEYS: Partial<Record<ChatGitWriteOperation, readonly string[]>> = {
  "git.commit": ["message", "changeKinds", "deletedCount"],
  "git.fetch": ["destination"],
  "git.pull": ["destination"],
  "git.pr-checkout": ["destination", "branch", "pullRequest"],
  "git.push": ["destination"],
};

const CHAT_GIT_CHANGE_KINDS: ReadonlySet<unknown> = new Set(["added", "modified", "deleted"]);

// A commit card marks every listed path and counts every deletion, so a person sees that a commit
// removes a file even when it is past the listed bound.
function isCommitPreviewChanges(value: Readonly<Record<string, unknown>>): boolean {
  const { paths, pathCount, changeKinds, deletedCount } = value;
  if (!Array.isArray(paths) || !Array.isArray(changeKinds)) return false;
  if (typeof pathCount !== "number" || !Number.isSafeInteger(deletedCount)) return false;
  const listedDeleted = changeKinds.filter((kind) => kind === "deleted").length;
  return (
    changeKinds.length === paths.length &&
    changeKinds.every((kind) => CHAT_GIT_CHANGE_KINDS.has(kind)) &&
    (deletedCount as number) >= listedDeleted &&
    (deletedCount as number) <= pathCount - (paths.length - listedDeleted)
  );
}

/** One line of visible text within the bound, so the card names the destination as it is. */
function isPushDestination(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= CHAT_GIT_DESTINATION_MAX_CHARS &&
    !hasHiddenNameCharacter(value)
  );
}

/**
 * The remote-tracking branch a pull card shows, as the repository names it (`origin/feature/prüfung`):
 * bounded display text without hidden characters, never an option or a full ref.
 */
function isUpstreamDisplayName(value: unknown): boolean {
  return (
    isPushDestination(value) &&
    typeof value === "string" &&
    !value.startsWith("-") &&
    !value.startsWith("refs/")
  );
}

function isPreviewCommitMessage(value: unknown): boolean {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= CHAT_GIT_COMMIT_MESSAGE_MAX_CHARS * CHAT_GIT_MARK_MAX_CHARS &&
    !HIDDEN_MESSAGE_CHARACTER.test(value)
  );
}

const GIT_WRITE_PREVIEW_DETAIL_CHECKS: Readonly<
  Record<GitWritePreviewDetailKey, (value: unknown) => boolean>
> = {
  branch: isChatGitBranchName,
  remote: isChatGitRemoteName,
  upstream: isUpstreamDisplayName,
  destination: isPushDestination,
  revision: (value) => typeof value === "string" && /^[a-f0-9]{40,64}$/u.test(value),
  startPoint: isChatGitStartPoint,
  strategy: isChatGitPullStrategy,
  pullRequest: isChatGitPullRequestNumber,
  message: isPreviewCommitMessage,
  // Checked together with the paths they describe by `isCommitPreviewChanges`.
  changeKinds: () => true,
  deletedCount: () => true,
};

// Exactly the keys the operation's card shows, and every one its card must show.
function hasGitWritePreviewKeys(
  value: Readonly<Record<string, unknown>>,
  operation: ChatGitWriteOperation,
): boolean {
  const details = GIT_WRITE_PREVIEW_DETAIL_KEYS[operation];
  const allowed = new Set<string>(["operation", "paths", "pathCount", "effectDigest", ...details]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return false;
  const required = GIT_WRITE_PREVIEW_REQUIRED_KEYS[operation] ?? [];
  return required.every((key) => Object.hasOwn(value, key));
}

function isGitWriteApprovalPreview(value: unknown): value is ChatGitWriteApprovalPreview {
  if (!isRecord(value) || !isChatGitWriteOperation(value.operation)) return false;
  const { operation } = value;
  if (!hasGitWritePreviewKeys(value, operation)) return false;
  return (
    typeof value.effectDigest === "string" &&
    /^[a-f0-9]{64}$/u.test(value.effectDigest) &&
    isGitWritePreviewPaths(operation, value.paths, value.pathCount) &&
    (operation !== "git.commit" || isCommitPreviewChanges(value)) &&
    GIT_WRITE_PREVIEW_DETAIL_KEYS[operation].every(
      (key) => !Object.hasOwn(value, key) || previewDetailCheck(operation, key)(value[key]),
    )
  );
}

// A pull names the branch the checkout is on as the repository states it, so its card shows that
// name as display text (`feature/prüfung`); every other operation shows a ref the model typed.
function previewDetailCheck(
  operation: ChatGitWriteOperation,
  key: GitWritePreviewDetailKey,
): (value: unknown) => boolean {
  return operation === "git.pull" && key === "branch"
    ? isPushDestination
    : GIT_WRITE_PREVIEW_DETAIL_CHECKS[key];
}

/** A GitHub review or everyday write approval carries exactly one matching preview. */
function validateGitHubWriteApprovalPreview(
  value: Record<string, unknown>,
  mutation: boolean,
  errors: string[],
): void {
  const preview = mutation ? "githubMutation" : "githubReview";
  const keys = [...MCP_WRITE_APPROVAL_KEYS, preview];
  const revokedBeforeClaim = Object.hasOwn(value, "revokedBeforeClaim");
  validateKeys(
    value,
    revokedBeforeClaim ? [...keys, "revokedBeforeClaim"] : keys,
    errors,
    "chatWriteApproval",
  );
  const valid = mutation
    ? isGitHubMutationConfirmation(value.githubMutation) &&
      value.githubMutation.operation === value.operation
    : isGitHubReviewConfirmation(value.githubReview);
  if (!valid) errors.push(`chatWriteApproval.${preview} is invalid`);
  if (revokedBeforeClaim && (value.revokedBeforeClaim !== true || value.state !== "revoked"))
    errors.push("chatWriteApproval.revokedBeforeClaim is invalid");
}

function validateJiraWriteApprovalKeys(value: Record<string, unknown>, errors: string[]): void {
  if (!Object.hasOwn(value, "attachment") && uploadWriteApproval(value))
    errors.push("chatWriteApproval.attachment is required");
  validateKeys(
    value,
    [
      ...WRITE_APPROVAL_KEYS,
      ...JIRA_OPTIONAL_APPROVAL_KEYS.filter((key) => Object.hasOwn(value, key)),
    ],
    errors,
    "chatWriteApproval",
  );
  validateWriteApprovalOptionals(value, errors);
}

export function validateChatToolWriteApprovalView(
  value: unknown,
): CodingWorkbenchValidationResult<ChatToolWriteApprovalView> {
  if (!isRecord(value)) return invalid("chatWriteApproval must be an object");
  const errors: string[] = [];
  const mcp = value.kind === "mcp-chat-write";
  if (mcp) {
    validateMcpWriteApprovalKeys(value, errors);
  } else {
    validateJiraWriteApprovalKeys(value, errors);
    if (value.kind !== "jira-chat-write") errors.push("chatWriteApproval.kind is invalid");
  }
  for (const key of ["approvalId", "chatId", "invocationId"])
    validateSafeId(value[key], `chatWriteApproval.${key}`, errors, 128);
  validateWriteApprovalSubject(value, errors);
  validateWriteApprovalLifetime(value, errors);
  if (!WRITE_APPROVAL_STATES.has(value.state)) errors.push("chatWriteApproval.state is invalid");
  validateDigest(value.actionDigest, "chatWriteApproval.actionDigest", errors);
  return result(value, errors);
}
export function validateChatToolWriteApprovalDecision(
  value: unknown,
): CodingWorkbenchValidationResult<ChatToolWriteApprovalDecision> {
  if (!isRecord(value)) return invalid("chatWriteDecision must be an object");
  const errors: string[] = [];
  const excluded = Object.hasOwn(value, "excludedItemRefs");
  validateKeys(
    value,
    excluded ? ["decision", "actionDigest", "excludedItemRefs"] : ["decision", "actionDigest"],
    errors,
    "chatWriteDecision",
  );
  if (value.decision !== "approve" && value.decision !== "reject")
    errors.push("chatWriteDecision.decision is invalid");
  if (excluded) {
    validateExcludedItemRefs(value.excludedItemRefs, "chatWriteDecision.excludedItemRefs", errors);
    if (value.decision !== "approve") errors.push("chatWriteDecision.decision is invalid");
  }
  validateDigest(value.actionDigest, "chatWriteDecision.actionDigest", errors);
  return result(value, errors);
}
