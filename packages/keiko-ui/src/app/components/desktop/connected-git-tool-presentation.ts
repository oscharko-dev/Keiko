import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import {
  CHAT_GIT_WRITE_OPERATIONS,
  type ChatGitWriteOperation,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";
import type { JiraOutcomeFact } from "./jira-agile-presentation";
import type { JiraToolOutcomeView } from "./jira-tool-outcome";

// How the Chat shows the model's Git look-ups and changes in the repository connected to it: the
// step label, the card labels, the state of a change and one plain sentence for a change Git did
// not make. A completed look-up earns no card; the answer carries what it found.

/**
 * The tools' identities as a transcript carries them. The server declares them
 * (`keiko-server/src/gitDelivery/chatGitRead.ts`, `chatGitWrite.ts`, `connectedFolderToolName.ts`)
 * and the UI cannot import the server, so they are restated here;
 * `connected-git-tool-presentation.test.ts` pins every value against that source.
 */
export const CONNECTED_GIT_READ_TOOL_ALIAS = "git_read";
export const CONNECTED_GIT_WRITE_TOOL_ALIAS = "git_write";
export const CONNECTED_GIT_READ_TOOL_ID = "keiko.git.read";
export const CONNECTED_GIT_WRITE_TOOL_ID = "keiko.git.write";
export const CONNECTED_GIT_TOOL_CONTRACT_VERSION = 1;

const READ_VIEWS = [
  "status",
  "summary",
  "branches",
  "remotes",
  "history",
  "diff",
  "blame",
] as const;
type ReadView = (typeof READ_VIEWS)[number];

const READ_STEP_LABELS = {
  status: "chat.processing.gitStatus",
  summary: "chat.processing.gitSummary",
  branches: "chat.processing.gitBranches",
  remotes: "chat.processing.gitRemotes",
  history: "chat.processing.gitHistory",
  diff: "chat.processing.gitDiff",
  blame: "chat.processing.gitBlame",
} as const satisfies Readonly<Record<ReadView, WidgetMessageKey>>;

const WRITE_LABELS = {
  "git.stage": "chat.git.write.git.stage",
  "git.unstage": "chat.git.write.git.unstage",
  "git.commit": "chat.git.write.git.commit",
  "git.branch-create": "chat.git.write.git.branch-create",
  "git.branch-switch": "chat.git.write.git.branch-switch",
  "git.fetch": "chat.git.write.git.fetch",
  "git.pull": "chat.git.write.git.pull",
  "git.pr-checkout": "chat.git.write.git.pr-checkout",
  "git.push": "chat.git.write.git.push",
  "git.init": "chat.git.write.git.init",
} as const satisfies Readonly<Record<ChatGitWriteOperation, WidgetMessageKey>>;

type GitTool = "read" | "write";
type UnknownRecord = Readonly<Record<string, unknown>>;
interface NamedExchange {
  readonly call: Pick<ChatToolExchange["call"], "name" | "arguments">;
  readonly result?: ChatToolExchange["result"];
}

const TOOLS: ReadonlyMap<string, { readonly tool: GitTool; readonly id: string }> = new Map([
  [CONNECTED_GIT_READ_TOOL_ALIAS, { tool: "read", id: CONNECTED_GIT_READ_TOOL_ID }],
  [CONNECTED_GIT_WRITE_TOOL_ALIAS, { tool: "write", id: CONNECTED_GIT_WRITE_TOOL_ID }],
]);

/**
 * Which Git tool a call is: the alias names it while a call has no result yet, and for a result
 * that names no tool. A result that names another tool (an MCP tool that merely carries the alias)
 * is not a Git call.
 */
export function connectedGitTool(exchange: NamedExchange): GitTool | undefined {
  const known = TOOLS.get(exchange.call.name);
  if (known === undefined) return undefined;
  const ref = exchange.result?.toolRef;
  if (ref === undefined || ref === null) return known.tool;
  return ref.canonicalId === known.id && ref.contractVersion === CONNECTED_GIT_TOOL_CONTRACT_VERSION
    ? known.tool
    : undefined;
}

function record(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}
function writeOperation(value: unknown): ChatGitWriteOperation | undefined {
  return CHAT_GIT_WRITE_OPERATIONS.find((operation) => operation === value);
}
function readView(value: unknown): ReadView | undefined {
  return READ_VIEWS.find((view) => view === value);
}

export interface ConnectedGitToolLabels {
  readonly label: WidgetMessageKey;
  readonly details: WidgetMessageKey;
}

/** The card labels of a Git call: the change it makes, or a look-up; undefined for any other. */
export function connectedGitToolLabels(
  exchange: NamedExchange,
): ConnectedGitToolLabels | undefined {
  const tool = connectedGitTool(exchange);
  if (tool === undefined) return undefined;
  const operation =
    tool === "write" ? writeOperation(exchange.call.arguments.operation) : undefined;
  const fallback = tool === "write" ? "chat.git.write.tool" : "chat.git.read.tool";
  return {
    label: operation === undefined ? fallback : WRITE_LABELS[operation],
    details: "chat.git.details",
  };
}

/** What one Git call does, in the progress list: check the status, commit, push, … */
export function connectedGitStepLabel(exchange: NamedExchange): WidgetMessageKey | undefined {
  const tool = connectedGitTool(exchange);
  if (tool === "read") {
    const view = readView(exchange.call.arguments.view);
    return view === undefined ? "chat.git.read.tool" : READ_STEP_LABELS[view];
  }
  return tool === "write" ? connectedGitToolLabels(exchange)?.label : undefined;
}

/** The tool's own closed result, when the canonical tool reported one. */
function gitData(exchange: ChatToolExchange): UnknownRecord | undefined {
  const { result } = exchange;
  if (result === undefined || result.toolRef === null || connectedGitTool(exchange) === undefined)
    return undefined;
  return record(result.data);
}

/** Each sentence and the closed reasons it answers. */
type ReasonGroups = Partial<Readonly<Record<WidgetMessageKey, readonly string[]>>>;

/**
 * One sentence per refusal a person can act on, each with the closed reasons it answers (the
 * Chat's, the plan's, the sync owner's and the Git Delivery kernel's). Any other reason reads as
 * the general sentence; the model's answer may say more.
 */
const REASON_GROUPS = {
  "chat.git.reason.protectedBranch": ["protected-branch", "branch-protection", "protected-ref"],
  "chat.git.reason.nothingStaged": ["nothing-staged", "nothing-staged-to-commit"],
  "chat.git.reason.noChangesToStage": ["no-changes-to-stage"],
  "chat.git.reason.nothingToUnstage": ["nothing-staged-to-unstage"],
  "chat.git.reason.someUnchanged": ["some-paths-unchanged"],
  "chat.git.reason.someNotStaged": ["some-paths-not-staged"],
  "chat.git.reason.takesUnnamed": ["takes-unnamed-changes"],
  "chat.git.reason.pathNotFound": ["path-not-found"],
  "chat.git.reason.messagePolicy": ["message-policy"],
  "chat.git.reason.conflictMarkers": ["unresolved-conflict-markers"],
  "chat.git.reason.branchExists": ["branch-exists", "branch-already-exists"],
  "chat.git.reason.branchMissing": ["switch-target-missing"],
  "chat.git.reason.branchCreatedNotSwitched": ["branch-created-switch-failed"],
  "chat.git.reason.noCommitYet": ["unborn-head"],
  "chat.git.reason.noBranch": ["detached-head", "source-branch-not-checked-out"],
  "chat.git.reason.noRemote": ["no-remote", "remote-alias-missing"],
  "chat.git.reason.noUpstream": ["no-upstream", "no-upstream-configured"],
  "chat.git.reason.nothingToPush": ["nothing-to-push"],
  "chat.git.reason.sendingSwitchedOff": ["sending-switched-off"],
  "chat.git.reason.uncommittedChanges": [
    "dirty-worktree",
    "untracked-files-impacted",
    "dirty-worktree-impacts-recovery",
  ],
  // Changes on both sides that do not apply cleanly: a diverged remote or conflicting branches.
  "chat.git.reason.diverged": ["not-fast-forward", "conflicts"],
  // A local race (a branch ref moved while Git worked, a held ref lock), not a diverged remote.
  "chat.git.reason.branchChanged": ["conflict"],
  "gitClientWindow.ui.repositoryBusy": ["checkout-busy"],
  "chat.git.reason.pullFirst": ["non-fast-forward", "fetch-first"],
  "chat.git.reason.permissionDenied": ["permission-denied"],
  "chat.git.reason.operationInProgress": ["operation-in-progress"],
  "chat.git.reason.mergeInProgress": ["merge-in-progress"],
  "chat.git.reason.rebaseInProgress": ["rebase-in-progress"],
  "chat.git.reason.cherryPickInProgress": ["cherry-pick-in-progress"],
  "chat.git.reason.revertInProgress": ["revert-in-progress"],
  "chat.git.reason.startPointNotFound": ["start-point-not-found"],
  "chat.git.reason.pullConflicts": ["pull-conflicts"],
  "chat.git.reason.pullAbortFailed": ["pull-abort-failed"],
  "chat.git.reason.pullRequestNotFound": ["pull-request-not-found"],
  "chat.git.reason.ignoredFileOverwrite": ["ignored-file-overwrite"],
  "chat.git.reason.upstreamBranchMissing": ["upstream-branch-missing"],
  "chat.git.reason.signIn": ["auth-failed", "not-authorized"],
  "chat.git.reason.githubConnection": ["github-connection-required"],
  "chat.git.reason.hostKey": ["untrusted-host-key"],
  "chat.git.reason.certificate": ["certificate-not-trusted"],
  "chat.git.reason.repositoryNotFound": ["repository-not-found"],
  "chat.git.reason.remoteUnreachable": [
    "remote-unavailable",
    "remote-unreachable",
    "network-failure",
  ],
  "chat.git.reason.transportUnusable": ["transport-unavailable"],
  "chat.git.reason.signInWaiting": ["sign-in-waiting"],
  "chat.git.reason.noAnswer": ["no-answer"],
  "chat.git.reason.timedOut": ["timeout", "timed-out"],
  "chat.git.reason.checkoutTimedOut": ["checkout-timed-out"],
  "chat.git.reason.changedSinceReview": [
    "changed-since-review",
    "head-hash-mismatch",
    "verified-commit-drifted",
  ],
  "chat.git.reason.switchOverwrite": ["switch-overwrite"],
  // The default for every non-zero Git exit: Git refused, the repository did not move on its own.
  "chat.git.reason.gitRefused": ["precondition-failed"],
  "chat.git.reason.alreadyInitialized": ["already-initialized"],
  // More changed paths than one review holds, or more changed content than one read holds.
  "chat.git.reason.tooMuchChanged": ["output-truncated"],
  "chat.git.reason.unrepresentablePath": ["unrepresentable-path"],
  "chat.git.reason.destinationTooLong": ["destination-too-long"],
  "chat.git.reason.destinationAmbiguous": ["destination-ambiguous"],
  "chat.git.reason.destinationNotAllowed": ["destination-not-allowed"],
  "chat.git.reason.protectedPathsStaged": ["protected-paths-staged"],
  "chat.git.reason.unresolvedConflicts": ["unresolved-conflicts"],
  "chat.git.reason.intentToAdd": ["intent-to-add-staged"],
  "chat.git.reason.baseBranchMissing": ["base-branch-missing"],
  "chat.git.reason.signatureFailed": ["signature-failed"],
  "chat.git.reason.remoteRejected": ["provider-rejected"],
  "chat.git.reason.gitMissing": ["git-missing"],
  "chat.git.reason.unsafeRepository": ["unsafe-repository"],
  "chat.git.reason.turnStopped": ["turn-aborted"],
  "chat.git.reason.repositoryUnavailable": ["repository-unavailable", "folder-unavailable"],
  "chat.git.reason.notAllowed": [
    "authority-denied",
    "authority-unavailable",
    "session-unavailable",
  ],
  "chat.git.reason.invalidRequest": [
    "invalid-arguments",
    "invalid-request",
    "no-operation-to-abort",
    "recovery-target-unset",
  ],
  // A failed run may have changed the repository, so these say Keiko cannot tell and where to look;
  // before Git ran (blocked, refused) they read as `chat.git.reason.notRun` instead.
  "chat.git.reason.other": [
    "internal",
    "internal-error",
    "git-error",
    "unavailable",
    "preflight-block",
    "execution-failure",
    "execution-failed",
    "provider-failure",
    "recovery-required",
    "other",
  ],
  "chat.git.reason.newApproval": [
    "approval-required",
    "approvals-missing",
    "approver-not-authorized",
    "approval-expired",
  ],
  "chat.git.reason.policy": [
    "policy-block",
    "risk-class-ceiling",
    "policy-pack-blocked",
    "no-applicable-rule",
    "provider-policy",
    "provider-capability-absent",
    "checks-failing",
    "merge-queue-position",
  ],
} as const satisfies ReasonGroups;

/** The look-up refusals, grouped the same way. */
const READ_GROUPS = {
  "chat.git.reason.readNotAllowed": ["authority-denied"],
  "chat.git.reason.invalidView": ["invalid-request"],
  "chat.git.reason.pathDenied": ["path-denied"],
  "chat.git.reason.repositoryUnavailable": ["unavailable"],
  "chat.git.reason.tooLarge": ["result-too-large"],
  "chat.git.reason.timedOut": ["timed-out"],
} as const satisfies ReasonGroups;

function sentencesByReason<K extends WidgetMessageKey>(
  groups: Readonly<Record<K, readonly string[]>>,
): ReadonlyMap<string, K> {
  const sentences = Object.keys(groups).filter((key): key is K => Object.hasOwn(groups, key));
  return new Map(
    sentences.flatMap((sentence) => groups[sentence].map((reason) => [reason, sentence] as const)),
  );
}

const REASON_SENTENCES = sentencesByReason(REASON_GROUPS);
const READ_SENTENCES = sentencesByReason(READ_GROUPS);

// A run that failed while Git worked may have changed the repository: its cut-off output or a
// stopped answer no longer reads as the refusal before the card that the same reason names.
const FAILED_RUN_SENTENCES: ReadonlyMap<string, WidgetMessageKey> = new Map([
  ["output-truncated", "chat.git.reason.answerCutOff"],
  ["turn-aborted", "chat.git.reason.other"],
]);

/**
 * The sentence a change's reason has for its outcome, undefined when only the fallback would read.
 * Only a failed run may have changed the repository; a blocked or refused change never ran, so it
 * never reads as "Keiko cannot tell".
 */
export function gitWriteReasonSentence(
  reason: string,
  outcome: string,
): WidgetMessageKey | undefined {
  if (outcome === "failed") return FAILED_RUN_SENTENCES.get(reason) ?? REASON_SENTENCES.get(reason);
  const sentence = REASON_SENTENCES.get(reason);
  return sentence === "chat.git.reason.other" ? "chat.git.reason.notRun" : sentence;
}

function fallbackSentence(outcome: string): WidgetMessageKey {
  return outcome === "failed" ? "chat.git.reason.other" : "chat.git.reason.notRun";
}

const WRITE_STATES: ReadonlyMap<string, WidgetMessageKey> = new Map([
  ["completed", "chat.git.state.done"],
  ["blocked", "chat.git.state.notChanged"],
  ["refused", "chat.git.state.notChanged"],
  ["approval-refused", "chat.git.state.notApproved"],
  ["failed", "chat.git.state.failed"],
]);

function writeOutcome(data: UnknownRecord | undefined): string | undefined {
  const outcome = data?.outcome;
  return typeof outcome === "string" && WRITE_STATES.has(outcome) ? outcome : undefined;
}

/**
 * The state line of a Git change: done, not changed, not approved or failed. A look-up keeps the
 * shared states, so a completed one reads as progress and earns no card.
 */
export function connectedGitToolState(exchange: ChatToolExchange): WidgetMessageKey | undefined {
  if (connectedGitTool(exchange) !== "write") return undefined;
  const data = gitData(exchange);
  const outcome = writeOutcome(data);
  if (outcome === undefined) return undefined;
  return unusableApproval(data, outcome) ? "chat.git.state.notChanged" : WRITE_STATES.get(outcome);
}

/**
 * The person approved, yet Keiko could no longer use that approval: the decision card says
 * "approved", so the change's own card says why nothing changed.
 */
function unusableApproval(data: UnknownRecord | undefined, outcome: string): boolean {
  return outcome === "approval-refused" && data?.reason === "authority-denied";
}

const NO_OUTCOME: JiraToolOutcomeView = {
  items: [],
  returnedCount: undefined,
  total: undefined,
  unreadableCount: 0,
  stagedCount: undefined,
  unresolvedCount: undefined,
  problems: [],
  rules: [],
  templateNotices: [],
  validation: undefined,
  itemValidations: [],
  hiddenProblemCount: 0,
  overflow: "disclosure",
  unlistedItemCount: 0,
  failure: undefined,
};

function positiveCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function completedView(data: UnknownRecord, filesListed: boolean): JiraToolOutcomeView {
  const facts: JiraOutcomeFact[] =
    positiveCount(data.pathCount) && !filesListed
      ? [{ label: "chat.git.outcome.files", value: String(data.pathCount) }]
      : [];
  const labels: WidgetMessageKey[] =
    data.reason === "up-to-date" ? ["chat.git.outcome.upToDate"] : [];
  return { ...NO_OUTCOME, facts, labels };
}

function writeView(
  data: UnknownRecord,
  outcome: string,
  filesListed: boolean,
): JiraToolOutcomeView {
  if (outcome === "completed") return completedView(data, filesListed);
  // The decision card above already says the person declined or the approval lapsed.
  if (outcome === "approval-refused" && !unusableApproval(data, outcome)) return NO_OUTCOME;
  const reason =
    typeof data.reason === "string" ? gitWriteReasonSentence(data.reason, outcome) : undefined;
  return { ...NO_OUTCOME, failure: reason ?? fallbackSentence(outcome) };
}

function readOutcomeView(data: UnknownRecord): JiraToolOutcomeView {
  if (data.outcome === "observed" || data.outcome === "cancelled") return NO_OUTCOME;
  const cause = data.outcome === "refused" ? data.reason : data.outcome;
  const sentence = typeof cause === "string" ? READ_SENTENCES.get(cause) : undefined;
  return { ...NO_OUTCOME, failure: sentence ?? "chat.git.reason.readFailed" };
}

/**
 * A Git call as a person reads it: a change's files and the one sentence of a refusal, or a
 * look-up's refusal. What a look-up returned is repository text for the model, never shown here.
 */
export function connectedGitToolOutcomeView(
  exchange: ChatToolExchange,
): JiraToolOutcomeView | undefined {
  const data = gitData(exchange);
  if (data === undefined) return undefined;
  if (connectedGitTool(exchange) === "read") return readOutcomeView(data);
  const outcome = writeOutcome(data);
  return outcome === undefined ? undefined : writeView(data, outcome, filesListed(exchange));
}

/** The decision card above already lists the files a change took, so its result names none. */
function filesListed(exchange: ChatToolExchange): boolean {
  const { approval } = exchange;
  return approval?.kind === "mcp-chat-write" && (approval.gitWrite?.pathCount ?? 0) > 0;
}
