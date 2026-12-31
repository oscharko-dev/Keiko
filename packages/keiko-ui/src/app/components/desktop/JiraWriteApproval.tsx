"use client";
import { FileTypeIcon } from "./files/FileTypeIcon";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import type {
  ChatGitChangeKind,
  ChatGitWriteApprovalPreview,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import type { ChatToolExchange, ChatTurnState } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  GitHubPullTemplateAdvisory,
  GitHubRerunConfirmation,
  GitHubReleaseConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  decideJiraChatWriteApproval,
  getJiraChatWriteApproval,
  getJiraStagedDraft,
} from "@/lib/atlassian-connectors-api";
import {
  useOptionalWidgetTranslate as useTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";
import { formatBytes, formatCount } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { Icons } from "./Icons";
import { InlineMessage } from "./widgets/shared/InlineMessage";
import { followAfterRowInLiveRegion, revealRowInLiveRegion } from "@/lib/useFollowNewest";
import { jiraApprovalDispatch, type JiraApprovalDispatch } from "./jira-approval-dispatch";
import { jiraCallLabel } from "./jira-tool-presentation";
import { JiraAttachmentReview } from "./JiraAttachmentReview";
import { GITHUB_WRITE_LABELS } from "./github-result-view";
import { GitHubReviewConfirmation } from "./GitHubReviewConfirmation";
import { JiraDecisionActions } from "./JiraDecisionActions";
import { DraftFields, JiraDraftPreview } from "./JiraDraftPreview";
import { jiraActionFacts } from "./jiraActionFacts";
import { jiraDraftExcluded, jiraDraftTree } from "./jiraDraftTree";
import { JiraNamesContext, withApprovalProjects, type JiraNames } from "./jiraNames";
import { jiraNamesBinding } from "./jiraFieldChoices";
import { useJiraDecision } from "./useJiraDecision";
import { jiraConnectorFailureCode, jiraFailureKey } from "./jiraFailureText";
import { useFocusHandOver } from "./useFocusHandOver";
import { useStagedJiraDraft, type StagedJiraDraft } from "./useStagedJiraDraft";
import styles from "./JiraChatTools.module.css";

const APPROVAL_KEYS: Readonly<Record<ChatToolWriteApprovalView["state"], WidgetMessageKey>> = {
  pending: "chat.jira.writeApproval.pending",
  approved: "chat.jira.writeApproval.approved",
  claimed: "chat.jira.writeApproval.claimed",
  rejected: "chat.jira.writeApproval.rejected",
  expired: "chat.jira.writeApproval.expired",
  revoked: "chat.jira.writeApproval.revoked",
};
const GITHUB_APPROVAL_KEYS: Readonly<Record<ChatToolWriteApprovalView["state"], WidgetMessageKey>> =
  {
    pending: "githubReview.approvalWaiting",
    approved: "githubReview.approvalAccepted",
    claimed: "githubReview.approvalSending",
    rejected: "githubReview.approvalNotPublished",
    expired: "githubReview.approvalExpiredState",
    revoked: "githubReview.approvalRevokedState",
  };

function gitHubApproval(approval: ChatToolWriteApprovalView): boolean {
  return approval.kind === "mcp-chat-write" && approval.githubReview !== undefined;
}

function writeDecisionLabels(approval: ChatToolWriteApprovalView): {
  readonly approve: WidgetMessageKey;
  readonly reject: WidgetMessageKey;
} {
  if (approval.kind !== "mcp-chat-write" || approval.githubReview === undefined)
    return { approve: "chat.jira.writeApproval.allow", reject: "chat.jira.writeApproval.deny" };
  return {
    approve:
      approval.githubReview.replyTo === undefined
        ? "githubReview.publishReview"
        : "githubReview.publishReply",
    reject: "githubReview.declinePublication",
  };
}

interface ApprovalProps {
  readonly approval: ChatToolWriteApprovalView;
  readonly call: ChatToolExchange["call"];
  readonly turnState: ChatTurnState | undefined;
  /** The exchange's stored result; it decides whether the card may say nothing was changed. */
  readonly result?: ChatToolExchange["result"];
  readonly decide?: typeof decideJiraChatWriteApproval;
  readonly observe?: typeof getJiraChatWriteApproval;
  readonly loadDraft?: typeof getJiraStagedDraft;
}
function WriteApprovalActions({
  state,
  turnState,
  empty = false,
}: {
  readonly state: ReturnType<typeof useJiraDecision<ChatToolWriteApprovalView>>;
  readonly turnState: ChatTurnState | undefined;
  /** A draft with every item left out has nothing to approve; it can still be declined. */
  readonly empty?: boolean;
}): ReactNode {
  const t = useTranslate();
  const pending = state.view.state === "pending" && turnState === "pending";
  const labels = writeDecisionLabels(state.view);
  return (
    <>
      {state.failed ? (
        <p role="alert">{t(jiraFailureKey(state.failureCode, "chat.jira.writeApproval.failed"))}</p>
      ) : null}
      {pending ? (
        <JiraDecisionActions
          disabled={!state.verified || state.busy || state.uncertain}
          approveDisabled={empty}
          approve={t(labels.approve)}
          reject={t(labels.reject)}
          submit={state.submit}
        />
      ) : null}
      {state.uncertain ? (
        <button
          type="button"
          className="lk-btn"
          disabled={state.busy}
          onClick={() => {
            void state.refresh();
          }}
        >
          {t("chat.jira.writeApproval.refresh")}
        </button>
      ) : null}
    </>
  );
}
/**
 * What the human approves, read from the exact request as named facts - never as JSON. A readable
 * backlog draft is shown by its tree alone; a draft that cannot be laid out as a tree is shown
 * field by field under a note, so the approval still names everything it covers.
 */
function ActionDetails({
  args,
  managed,
  note,
  operation,
}: {
  readonly args: unknown;
  readonly managed: boolean;
  readonly note?: WidgetMessageKey;
  readonly operation?: string;
}): ReactNode {
  const t = useTranslate();
  const names = useContext(JiraNamesContext);
  // Not memoized: the translator keeps its identity while a late-loading catalog refreshes it.
  const facts = jiraActionFacts(args, managed, t, names, operation);
  return (
    <fieldset className={styles.cmpFactsGroup} aria-label={t("chat.jira.writeApproval.preview")}>
      {note === undefined ? null : <p className={styles.cmpDraftNote}>{t(note)}</p>}
      <DraftFields fields={facts} />
    </fieldset>
  );
}

/** The MCP server's own question before it writes: untrusted text, shown as text, never as markup. */
/** Past this length the question names how long it is; the person scrolls to read all of it. */
const LONG_SERVER_QUESTION = 1_000;
function ServerQuestion({ message }: { readonly message: string }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const label = t("chat.mcp.serverQuestion.label");
  const length =
    message.length > LONG_SERVER_QUESTION
      ? ` · ${t("markdownEditor.characters", { count: formatCount(message.length, locale) })}`
      : "";
  return (
    <div className={styles.cmpServerQuestion}>
      <p className={styles.cmpDraftNote}>
        {label}
        {length}
      </p>
      {/* Bounded so the buttons stay in view, however long the server's question is. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable question must be keyboard-focusable (axe scrollable-region-focusable) */}
      <section aria-label={label} tabIndex={0} className={styles.cmpServerQuestionText}>
        {message}
      </section>
    </div>
  );
}

function isDraft(approval: ChatToolWriteApprovalView): boolean {
  return approval.kind === "jira-chat-write" && approval.operation === "jira.draft";
}

/** What a backlog draft's deselection leaves out, dependents included (#4178). */
function useDraftSelection(
  approval: ChatToolWriteApprovalView,
  view: ChatToolWriteApprovalView,
  args: unknown,
  pending: readonly string[],
): {
  readonly tree: ReturnType<typeof jiraDraftTree>;
  readonly deselected: ReadonlySet<string>;
  readonly excluded: ReadonlySet<string>;
} {
  const draft = isDraft(approval);
  const tree = useMemo(() => (draft ? jiraDraftTree(args) : undefined), [draft, args]);
  // Once decided, the server's record of the deselection is what was approved.
  const decided = view.state !== "pending" && view.kind === "jira-chat-write";
  const recorded = view.kind === "jira-chat-write" ? view.excludedItemRefs : undefined;
  const deselected = useMemo(
    () => new Set(decided ? (recorded ?? []) : pending),
    [decided, recorded, pending],
  );
  const excluded = useMemo(() => jiraDraftExcluded(args, deselected), [args, deselected]);
  return { tree, deselected, excluded };
}

function useDeselection(): readonly [readonly string[], (ref: string) => void] {
  const [deselection, setDeselection] = useState<readonly string[]>([]);
  const toggle = useCallback((ref: string): void => {
    setDeselection((current) =>
      current.includes(ref) ? current.filter((entry) => entry !== ref) : [...current, ref],
    );
  }, []);
  return [deselection, toggle];
}

type McpWriteApproval = Extract<ChatToolWriteApprovalView, { readonly kind: "mcp-chat-write" }>;

function mcpApprovalTitleKey(approval: McpWriteApproval): WidgetMessageKey {
  if (approval.githubMutation !== undefined) return "githubChange.confirm";
  if (approval.githubReview !== undefined)
    return approval.githubReview.replyTo === undefined
      ? "githubReview.confirm"
      : "githubReview.confirmReply";
  if (approval.gitWrite !== undefined) return "chat.git.write.confirm";
  if (approval.serverConfirmation !== undefined) return "chat.mcp.serverQuestion.title";
  return "chat.mcp.writeApproval.title";
}

function approvalTitleKey(approval: ChatToolWriteApprovalView): WidgetMessageKey {
  return approval.kind === "mcp-chat-write"
    ? mcpApprovalTitleKey(approval)
    : "chat.jira.writeApproval.title";
}

function ApprovalHeader({
  approval,
  call,
}: {
  readonly approval: ChatToolWriteApprovalView;
  readonly call: ChatToolExchange["call"];
}): ReactNode {
  const t = useTranslate();
  return (
    <>
      {gitHubApproval(approval) ? (
        <h4>{t(approvalTitleKey(approval))}</h4>
      ) : (
        <strong>{t(approvalTitleKey(approval))}</strong>
      )}
      {approval.kind === "mcp-chat-write" && approval.githubReview !== undefined ? null : (
        <p>{approvalOperationLabel(approval, call, t)}</p>
      )}
    </>
  );
}

function approvalOperationLabel(
  approval: ChatToolWriteApprovalView,
  call: ChatToolExchange["call"],
  t: ReturnType<typeof useTranslate>,
): string {
  if (approval.kind === "mcp-chat-write" && approval.githubMutation !== undefined)
    return t(GITHUB_WRITE_LABELS[approval.githubMutation.operation]);
  if (approval.kind === "mcp-chat-write" && approval.gitWrite !== undefined)
    return t(`chat.git.write.${approval.gitWrite.operation}`);
  return approval.kind === "mcp-chat-write"
    ? approval.operation
    : t(jiraCallLabel(approval.operation, call.arguments));
}

/**
 * A decision waits on the human, who may have scrolled away while the turn worked: the card is shown
 * from its title, and the chat stays there until the human decided, then follows the turn again.
 */
function useRevealWhileDecidable(decidable: boolean): RefObject<HTMLElement | null> {
  const card = useRef<HTMLElement>(null);
  const revealed = useRef(false);
  useEffect(() => {
    const element = card.current;
    if (element === null) return;
    if (decidable) {
      revealed.current = true;
      if (!revealRowInLiveRegion(element) && typeof element.scrollIntoView === "function")
        element.scrollIntoView({ block: "start" });
    } else if (revealed.current) {
      revealed.current = false;
      followAfterRowInLiveRegion(element);
    }
  }, [decidable]);
  return card;
}

/** A staged draft that is not shown cannot be approved: the human would not see what it covers. */
function StagedDraftNote({
  staged,
  focusCard,
}: {
  readonly staged: Extract<StagedJiraDraft, { readonly status: "loading" | "unavailable" }>;
  readonly focusCard: () => void;
}): ReactNode {
  const t = useTranslate();
  if (staged.status === "loading")
    return <output className={styles.cmpDraftNote}>{t("chat.jira.draft.loading")}</output>;
  const { code, retry } = staged;
  const note = (
    <p role="alert" className={styles.cmpDraftNote}>
      {t(jiraFailureKey(jiraConnectorFailureCode(code), "chat.jira.draft.loadFailed"))}
    </p>
  );
  if (retry === undefined) return note;
  return (
    <>
      {note}
      <div className={styles.cmpActions}>
        <ReadDraftAgain retry={retry} focusCard={focusCard} />
      </div>
    </>
  );
}

/** Leaves with the failure it answers, or with the decision: the card takes the focus it holds. */
function ReadDraftAgain({
  retry,
  focusCard,
}: {
  readonly retry: () => void;
  readonly focusCard: () => void;
}): ReactNode {
  const t = useTranslate();
  const button = useFocusHandOver(focusCard);
  return (
    <button ref={button} type="button" className="lk-btn" onClick={retry}>
      {t("chat.connectors.reloadList")}
    </button>
  );
}

/** The draft's tree when it is readable as one, otherwise the request's facts. */
const ATTACHMENT_FILE_ARGS = new Set(["name", "source"]);
/** The file named by these arguments is shown once, as the server read it. */
function shownArgs(approval: ChatToolWriteApprovalView, args: unknown): unknown {
  if (approval.kind !== "jira-chat-write" || approval.attachment === undefined) return args;
  if (typeof args !== "object" || args === null) return args;
  return Object.fromEntries(Object.entries(args).filter(([key]) => !ATTACHMENT_FILE_ARGS.has(key)));
}

const GITHUB_ARGUMENT_LABELS: Readonly<Record<string, WidgetMessageKey>> = {
  repository: "githubChange.field.repository",
  number: "githubChange.field.number",
  title: "githubChange.field.title",
  body: "githubChange.field.body",
  state: "githubChange.field.state",
  labels: "githubChange.field.labels",
  assignees: "githubChange.field.assignees",
  reviewers: "githubChange.field.reviewers",
  removedLabels: "githubChange.field.removedLabels",
  removedAssignees: "githubChange.field.removedAssignees",
  removedMilestone: "githubChange.field.removedMilestone",
  removedMilestoneTitle: "githubChange.field.removedMilestoneTitle",
  teamReviewers: "githubChange.field.teamReviewers",
  milestone: "githubChange.field.milestone",
  branch: "githubChange.field.branch",
  head: "githubChange.field.head",
  base: "githubChange.field.base",
  draft: "githubChange.field.draft",
  commit: "githubChange.field.commit",
  threadId: "githubChange.field.threadId",
  strategy: "githubChange.field.strategy",
  baseRef: "githubChange.field.baseRef",
  baseSha: "githubChange.field.baseSha",
  openPullCount: "githubChange.field.openPullCount",
  headSha: "githubChange.field.headSha",
  tag: "githubChange.field.tag",
  target: "githubChange.field.target",
  prerelease: "githubChange.field.prerelease",
  tagExists: "githubChange.field.tagExists",
  bodyTruncated: "githubChange.field.bodyTruncated",
  assets: "githubChange.field.assets",
  becomesLatest: "githubChange.field.becomesLatest",
  pullTemplate: "githubChange.field.pullTemplate",
  runId: "githubChange.field.runId",
  workflow: "githubChange.field.workflow",
  event: "githubChange.field.event",
  attempt: "githubChange.field.attempt",
  notesGenerated: "githubChange.field.notesGenerated",
  releaseId: "githubChange.field.releaseId",
  id: "githubChange.field.releaseId",
};

/**
 * A yes-or-no fact reads as a word in the person's language, never as `true` or `false`, and a
 * release text that was not shortened says nothing about shortening.
 */
function readableGitHubFact(
  field: string,
  value: unknown,
  t: ReturnType<typeof useTranslate>,
): readonly [string, unknown][] {
  if (field === "bodyTruncated" && value !== true) return [];
  if (typeof value !== "boolean") return [[field, value]];
  return [[field, t(value ? "githubChange.value.yes" : "githubChange.value.no")]];
}

/** The files a publication makes downloadable, by name and size, with how many more it carries. */
function releaseAssetsText(
  release: GitHubReleaseConfirmation,
  t: ReturnType<typeof useTranslate>,
  locale: string,
): string {
  if (release.assetCount === 0) return t("githubChange.value.noAssets");
  const names = release.assets
    .map(({ name, size }) => `${name} (${formatBytes(size, locale)})`)
    .join(", ");
  const more = release.assetCount - release.assets.length;
  return more > 0 ? t("githubChange.value.assetsMore", { names, count: more }) : names;
}

/** A publication's facts, with its files as one readable line instead of a list of records. */
function releaseFacts(
  release: GitHubReleaseConfirmation | undefined,
  t: ReturnType<typeof useTranslate>,
  locale: string,
): Record<string, unknown> {
  if (release === undefined) return {};
  const { assets: _assets, assetCount: _count, ...facts } = release;
  return { ...facts, assets: releaseAssetsText(release, t, locale) };
}

/** The advisory about the pull request body as one plain sentence; it never blocks the creation. */
function pullTemplateFacts(
  advisory: GitHubPullTemplateAdvisory | undefined,
  t: ReturnType<typeof useTranslate>,
): Record<string, unknown> {
  if (advisory === undefined) return {};
  if (advisory.state === "headings-missing")
    return {
      pullTemplate: t("githubChange.value.pullTemplate.missing", { count: advisory.missingCount }),
    };
  return { pullTemplate: t(`githubChange.value.pullTemplate.${advisory.state}`) };
}

/** What a re-run runs again, as GitHub reported it for the preview; the commit reads as `headSha`. */
function rerunFacts(rerun: GitHubRerunConfirmation | undefined): Record<string, unknown> {
  if (rerun === undefined) return {};
  const { head, ...facts } = rerun;
  return { ...facts, headSha: head };
}

function GitHubChangeDetails({
  approval,
  args,
}: {
  readonly approval: NonNullable<
    Extract<ChatToolWriteApprovalView, { kind: "mcp-chat-write" }>["githubMutation"]
  >;
  readonly args: unknown;
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const values = args !== null && typeof args === "object" ? Object.entries(args) : [];
  const fields = Object.fromEntries(
    values.filter(([key]) => key !== "repository" && key !== "operation"),
  );
  const proposed = {
    repository: approval.repository,
    ...fields,
    ...approval.branchDeletion,
    ...approval.issueRemovals,
    ...approval.merge,
    ...releaseFacts(approval.release, t, locale),
    ...pullTemplateFacts(approval.pullTemplate, t),
    ...rerunFacts(approval.rerun),
    ...(approval.notesGenerated === true ? { notesGenerated: true } : {}),
  };
  const named = Object.fromEntries(
    Object.entries(proposed)
      .flatMap(([field, value]) => readableGitHubFact(field, value, t))
      .map(([field, value]) => {
        const label = Object.hasOwn(GITHUB_ARGUMENT_LABELS, field)
          ? GITHUB_ARGUMENT_LABELS[field]
          : undefined;
        return [label === undefined ? field : t(label), value];
      }),
  );
  return <ActionDetails args={named} managed={false} />;
}

function githubApprovalContent(
  approval: ChatToolWriteApprovalView,
  staged: StagedJiraDraft,
): ReactNode {
  if (approval.kind === "mcp-chat-write" && approval.githubReview !== undefined)
    return <GitHubReviewConfirmation review={approval.githubReview} />;
  if (
    approval.kind === "mcp-chat-write" &&
    approval.githubMutation !== undefined &&
    staged.status === "inline"
  )
    return <GitHubChangeDetails approval={approval.githubMutation} args={staged.args} />;
  return undefined;
}

function GitWriteFile({
  path,
  kind,
}: {
  readonly path: string;
  readonly kind: ChatGitChangeKind | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <li className={kind === "deleted" ? styles.cmpGitDeleted : undefined}>
      <FileTypeIcon name={path} size={14} inline />
      <code>{path}</code>
      {kind !== undefined && (
        <span className={styles.cmpGitChange}>{t(`chat.git.write.change.${kind}`)}</span>
      )}
    </li>
  );
}

function GitWriteFiles({ preview }: { readonly preview: ChatGitWriteApprovalPreview }): ReactNode {
  const t = useTranslate();
  return (
    <fieldset className={`${styles.cmpFactsGroup} ${styles.cmpGitFiles}`}>
      <legend>{t("chat.git.write.files", { count: preview.pathCount })}</legend>
      {preview.deletedCount !== undefined && (
        <p>
          {t("chat.git.write.changeTotals", {
            kept: preview.pathCount - preview.deletedCount,
            deleted: preview.deletedCount,
          })}
        </p>
      )}
      {/* Bounded so the message, branch and buttons stay in view. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- scrollable file list must be keyboard-focusable (axe scrollable-region-focusable) */}
      <section aria-label={t("chat.git.write.fileList")} tabIndex={0}>
        <ul>
          {preview.paths.map((path, index) => (
            <GitWriteFile key={path} path={path} kind={preview.changeKinds?.[index]} />
          ))}
        </ul>
      </section>
      {preview.paths.length < preview.pathCount && (
        <p>
          {t("chat.git.write.previewLimit", {
            shown: preview.paths.length,
            total: preview.pathCount,
          })}
        </p>
      )}
    </fieldset>
  );
}

const GIT_WRITE_FACTS = [
  "branch",
  "remote",
  "upstream",
  "destination",
  "startPoint",
  "revision",
  "strategy",
  "pullRequest",
] as const;
/** Git's own short form of a commit: enough to tell it apart, short enough to read at a glance. */
const SHORT_REVISION_CHARS = 12;

function gitFactText(
  preview: ChatGitWriteApprovalPreview,
  fact: (typeof GIT_WRITE_FACTS)[number],
  t: ReturnType<typeof useTranslate>,
): string | undefined {
  if (fact === "revision") return preview.revision?.slice(0, SHORT_REVISION_CHARS);
  if (fact === "pullRequest") return preview.pullRequest?.toString();
  if (fact === "strategy")
    return preview.strategy === undefined
      ? undefined
      : t(`chat.git.write.strategy.${preview.strategy}`);
  return preview[fact];
}

function GitWriteFacts({ preview }: { readonly preview: ChatGitWriteApprovalPreview }): ReactNode {
  const t = useTranslate();
  const facts = GIT_WRITE_FACTS.filter((fact) => preview[fact] !== undefined);
  if (facts.length === 0 && preview.message === undefined) return null;
  return (
    <dl className={styles.cmpDraftFields}>
      {facts.map((fact) => (
        <div key={fact}>
          <dt>{t(`chat.git.write.${fact}`)}</dt>
          <dd>
            <code className={styles.cmpDraftValue}>{gitFactText(preview, fact, t)}</code>
          </dd>
        </div>
      ))}
      {preview.message !== undefined && (
        <div>
          <dt>{t("chat.git.write.message")}</dt>
          <dd>
            <pre className={styles.cmpGitMessage}>{preview.message}</pre>
          </dd>
        </div>
      )}
    </dl>
  );
}

/**
 * What a repository-bound Chat Git write would change, exactly as the server bound it: the files a
 * stage, unstage or commit takes, and the branch, remote, revision and message it names.
 */
function GitWriteDetails({
  preview,
}: {
  readonly preview: ChatGitWriteApprovalPreview;
}): ReactNode {
  return (
    <>
      <GitWriteFacts preview={preview} />
      {preview.pathCount > 0 && <GitWriteFiles preview={preview} />}
    </>
  );
}

function ApprovalContent({
  approval,
  staged,
  draft,
  decidable,
  editable,
  toggle,
  focusCard,
}: {
  readonly approval: ChatToolWriteApprovalView;
  readonly focusCard: () => void;
  readonly staged: StagedJiraDraft;
  readonly draft: ReturnType<typeof useDraftSelection>;
  readonly decidable: boolean;
  readonly editable: boolean;
  readonly toggle: (ref: string) => void;
}): ReactNode {
  if (approval.kind === "mcp-chat-write" && approval.gitWrite !== undefined)
    return <GitWriteDetails preview={approval.gitWrite} />;
  const github = githubApprovalContent(approval, staged);
  if (github !== undefined) return github;
  // A settled draft is deleted; saying it cannot be approved any more would only confuse its outcome.
  if (staged.status === "unavailable" && !decidable) return null;
  if (staged.status === "loading" || staged.status === "unavailable")
    return <StagedDraftNote staged={staged} focusCard={focusCard} />;
  if (draft.tree !== undefined)
    return (
      <JiraDraftPreview
        tree={draft.tree}
        deselected={draft.deselected}
        excluded={draft.excluded}
        editable={editable}
        toggle={toggle}
      />
    );
  return <PlainApprovalDetails approval={approval} args={staged.args} />;
}

/** The proposed call's arguments, under the MCP server's own question when it asked one. */
function PlainApprovalDetails({
  approval,
  args,
}: {
  readonly approval: ChatToolWriteApprovalView;
  readonly args: Parameters<typeof shownArgs>[1];
}): ReactNode {
  const question =
    approval.kind === "mcp-chat-write" ? approval.serverConfirmation?.message : undefined;
  return (
    <>
      {question !== undefined && <ServerQuestion message={question} />}
      <ActionDetails
        args={shownArgs(approval, args)}
        managed={approval.kind === "jira-chat-write"}
        operation={approval.operation}
        {...(isDraft(approval) ? { note: "chat.jira.draft.unreadable" as const } : {})}
      />
    </>
  );
}

/** What is shown of the request, and whether the human can approve it as it is shown (#4178). */
function useDraftReview(
  approval: ChatToolWriteApprovalView,
  view: ChatToolWriteApprovalView,
  input: Pick<ApprovalProps, "call" | "loadDraft"> & { readonly deselection: readonly string[] },
): {
  readonly staged: StagedJiraDraft;
  readonly draft: ReturnType<typeof useDraftSelection>;
  readonly blocked: boolean;
} {
  const staged = useStagedJiraDraft({
    enabled: isDraft(approval),
    chatId: approval.chatId,
    args: input.call.arguments,
    load: input.loadDraft ?? getJiraStagedDraft,
  });
  const shown =
    staged.status === "loading" || staged.status === "unavailable" ? undefined : staged.args;
  const draft = useDraftSelection(approval, view, shown, input.deselection);
  // Nothing to approve: the items are not shown (yet) or the human left every one of them out.
  return {
    staged,
    draft,
    blocked: shown === undefined || draft.excluded.size === draft.tree?.refs.length,
  };
}

type ApprovalState = ChatToolWriteApprovalView["state"];
/** What a person does after an approval ended without their decision, or that it cannot be told. */
const APPROVAL_HINT_KEYS = {
  expired: "chat.jira.writeApproval.expiredHint",
  revoked: "chat.jira.writeApproval.revokedHint",
  unknown: "chat.jira.writeApproval.outcomeUnknownHint",
} as const;
const GITHUB_APPROVAL_HINT_KEYS = {
  expired: "githubReview.approvalExpired",
  revoked: "githubReview.approvalRevoked",
  unknown: "githubReview.approvalOutcomeUnknown",
} as const;
const GIT_APPROVAL_HINT_KEYS = {
  expired: "chat.git.approval.expiredHint",
  revoked: "chat.git.approval.revokedHint",
  unknown: "chat.git.approval.outcomeUnknownHint",
} as const;
/** A GitHub review or a local Git change names its own place; any other write names Jira. */
function approvalHintKeys(
  approval: ChatToolWriteApprovalView,
): Readonly<Record<"expired" | "revoked" | "unknown", WidgetMessageKey>> {
  if (approval.kind !== "mcp-chat-write") return APPROVAL_HINT_KEYS;
  if (approval.githubReview !== undefined) return GITHUB_APPROVAL_HINT_KEYS;
  return approval.gitWrite === undefined ? APPROVAL_HINT_KEYS : GIT_APPROVAL_HINT_KEYS;
}
/**
 * The state line never calls a write that may have run "expired": a lapsed clock turns a stored
 * approved or claimed approval into "expired" only where nothing proves that no write was sent.
 */
function labelState(
  view: ApprovalState,
  settled: ApprovalState,
  dispatch: JiraApprovalDispatch,
): ApprovalState {
  const mayHaveRun = settled === "approved" || settled === "claimed";
  return dispatch === "unknown" && view === "expired" && mayHaveRun ? settled : view;
}
function approvalHint(
  view: ApprovalState,
  dispatch: JiraApprovalDispatch,
  approval: ChatToolWriteApprovalView,
): WidgetMessageKey | undefined {
  if (view !== "expired" && view !== "revoked") return undefined;
  if (approval.kind === "mcp-chat-write" && approval.githubMutation !== undefined)
    return dispatch === "not-dispatched" ? "githubChange.noChange" : "githubChange.unknown";
  return approvalHintKeys(approval)[dispatch === "not-dispatched" ? view : "unknown"];
}
function approvalStatusKey(
  verified: boolean,
  state: ApprovalState,
  ended: boolean,
  github: boolean,
): WidgetMessageKey {
  if (!verified)
    return github ? "githubReview.approvalUnavailable" : "chat.jira.writeApproval.unavailable";
  const keys = github ? GITHUB_APPROVAL_KEYS : APPROVAL_KEYS;
  return keys[ended && state === "pending" ? "expired" : state];
}

/** The state line and the hint under it; both follow the same evidence of what was dispatched. */
function approvalPresentation(
  state: ReturnType<typeof useJiraDecision<ChatToolWriteApprovalView>>,
  result: ChatToolExchange["result"],
  turnState: ChatTurnState | undefined,
): { readonly status: WidgetMessageKey; readonly hint: WidgetMessageKey | undefined } {
  const ended = turnState !== undefined && turnState !== "pending";
  const dispatch = jiraApprovalDispatch({ approval: state.settled, result, turnState });
  const shown = labelState(state.view.state, state.settled.state, dispatch);
  // A turn that ended while the approval waited counts as lapsed, like the state line says.
  const lapsed = ended && state.view.state === "pending" ? "expired" : state.view.state;
  return {
    status: approvalStatusKey(state.verified, shown, ended, gitHubApproval(state.settled)),
    hint: state.verified && !state.busy ? approvalHint(lapsed, dispatch, state.settled) : undefined,
  };
}

/** The live status: the hint is announced and read with the state line it explains. */
function ApprovalStatus({
  busy,
  status,
  hint,
  approval,
}: {
  readonly busy: boolean;
  readonly approval: ChatToolWriteApprovalView;
  readonly status: WidgetMessageKey;
  readonly hint: WidgetMessageKey | undefined;
}): ReactNode {
  const t = useTranslate();
  const working = gitHubApproval(approval)
    ? "githubReview.approvalWorking"
    : "chat.jira.writeApproval.working";
  return (
    <output aria-live="polite">
      {t(busy ? working : status)}
      {hint === undefined ? null : <p>{t(hint)}</p>}
    </output>
  );
}

function useApprovalNames(approval: ChatToolWriteApprovalView): JiraNames {
  const names = useContext(JiraNamesContext);
  const binding = jiraNamesBinding(approval);
  const t = useTranslate();
  return useMemo(
    () => withApprovalProjects(names, binding, approval, t),
    [names, binding, approval, t],
  );
}

function useWriteApprovalDecision(
  approval: ChatToolWriteApprovalView,
  decide: NonNullable<ApprovalProps["decide"]>,
  observe: NonNullable<ApprovalProps["observe"]>,
  turnState: ApprovalProps["turnState"],
  deselection: readonly string[],
): ReturnType<typeof useJiraDecision<ChatToolWriteApprovalView>> {
  const refresh = useCallback(() => observe(approval.approvalId), [observe, approval.approvalId]);
  // A finished turn has no decision left to make, and its stored state is the whole story.
  const ended = turnState !== undefined && turnState !== "pending";
  return useJiraDecision({
    key: `${approval.approvalId}:${approval.actionDigest}`,
    current: approval,
    decide: (decision) =>
      isDraft(approval) ? decide(approval, decision, deselection) : decide(approval, decision),
    ...(ended ? {} : { observe: refresh }),
  });
}

/**
 * An earlier write of this kind went out unconfirmed, so this one may repeat it (#4905).
 * design-system/messages.html: "Waiting on you, or blocked until you act" is a Warning.
 */
function SentBeforeNotice({
  approval,
}: {
  readonly approval: ChatToolWriteApprovalView;
}): ReactNode {
  const t = useTranslate();
  if (approval.kind !== "jira-chat-write" || approval.sentBefore !== true) return null;
  const Alert = Icons.alert;
  return (
    <InlineMessage
      role="status"
      tone="warn"
      compact
      icon={<Alert size={16} />}
      title={t("chat.jira.writeApproval.sentBefore.title")}
      body={t("chat.jira.writeApproval.sentBefore.body")}
    />
  );
}

export function JiraWriteApproval({
  approval,
  call,
  turnState,
  result,
  decide = decideJiraChatWriteApproval,
  observe = getJiraChatWriteApproval,
  loadDraft,
}: ApprovalProps): ReactNode {
  const t = useTranslate();
  const [deselection, toggle] = useDeselection();
  const state = useWriteApprovalDecision(approval, decide, observe, turnState, deselection);
  const decidable = state.view.state === "pending" && turnState === "pending";
  const card = useRevealWhileDecidable(decidable);
  const { staged, draft, blocked } = useDraftReview(approval, state.view, {
    call,
    ...(loadDraft === undefined ? {} : { loadDraft }),
    deselection,
  });
  const { status, hint } = approvalPresentation(state, result, turnState);
  return (
    <JiraNamesContext.Provider value={useApprovalNames(approval)}>
      <section
        ref={card}
        tabIndex={-1}
        className={styles.cmpCard}
        aria-label={t(approvalTitleKey(approval))}
      >
        <ApprovalHeader approval={approval} call={call} />
        {decidable && <SentBeforeNotice approval={approval} />}
        <ApprovalContent
          approval={approval}
          staged={staged}
          draft={draft}
          decidable={decidable}
          editable={decidable && !state.busy}
          toggle={toggle}
          focusCard={() => card.current?.focus({ preventScroll: true })}
        />
        <JiraAttachmentReview approval={approval} />
        <ApprovalStatus busy={state.busy} status={status} hint={hint} approval={approval} />
        <WriteApprovalActions state={state} turnState={turnState} empty={blocked} />
      </section>
    </JiraNamesContext.Provider>
  );
}
