"use client";

import type { ReactNode } from "react";
import { GitHubReviewConfirmation } from "../../GitHubReviewConfirmation";
import type {
  CodingWorkbenchNativeActionReview,
  CodingWorkbenchNativeGitHubThread,
  CodingWorkbenchNativeJiraNames,
  CodingWorkbenchNativeJiraWriteReview,
} from "@oscharko-dev/keiko-contracts";
import { JIRA_MANAGED_ACTION_TYPES } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  isCodingWorkbenchNativeEdit,
  isUnshownCodingWorkbenchNativeEdit,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { jiraActionFacts } from "../../jiraActionFacts";
import { DraftFields } from "../../JiraDraftPreview";
import { NO_JIRA_NAMES, type JiraNames } from "../../jiraNames";
import { jiraCallLabel } from "../../jira-tool-presentation";

import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import { cx } from "./codingWorkbenchLabels";
import { CodingWorkbenchNativeEditReview } from "./CodingWorkbenchNativeEditReview";
import { changedFileCount } from "./nativeEditDiff";
import styles from "./CodingWorkbenchWindow.module.css";

/**
 * The native permission the server gives every ask of a connected MCP server's tool, whatever the
 * tool is called: a local server's read is a `command-execution` ask, yet never a shell command.
 */
const MCP_PERMISSION = "mcp";

export function isMcpPermission(request: {
  readonly nativePermission?: string | undefined;
}): boolean {
  return request.nativePermission === MCP_PERMISSION;
}

const PERMISSION_MESSAGE_KEYS: Readonly<Record<string, CodingWorkbenchMessageKey>> = {
  shell: "codingWorkbench.approval.native.permission.shell",
  edit: "codingWorkbench.approval.native.permission.edit",
  write: "codingWorkbench.approval.native.permission.write",
  patch: "codingWorkbench.approval.native.permission.patch",
  webfetch: "codingWorkbench.approval.native.permission.webfetch",
  websearch: "codingWorkbench.approval.native.permission.websearch",
  execute: "codingWorkbench.approval.native.permission.execute",
  opencode_worktree_create: "codingWorkbench.approval.native.permission.worktree",
  opencode_worktree_remove: "codingWorkbench.approval.native.permission.worktreeRemove",
  opencode_schedule: "codingWorkbench.approval.native.permission.schedule",
  [MCP_PERMISSION]: "codingWorkbench.approval.native.permission.mcp",
};

// What Approve does depends on the permission: a command runs in the task workspace, web access leaves the machine (Full access only), and a Code Mode
// program (its text is the resource) runs in OpenCode's script sandbox, and a new worktree becomes
// a managed task workspace of its own (#3903 AC4). Every other permission keeps the generic wording.
const HELP_MESSAGE_KEYS: Readonly<Record<string, CodingWorkbenchMessageKey>> = {
  shell: "codingWorkbench.approval.native.help.shell",
  webfetch: "codingWorkbench.approval.native.help.internet",
  websearch: "codingWorkbench.approval.native.help.internet",
  execute: "codingWorkbench.approval.native.help.execute",
  opencode_worktree_create: "codingWorkbench.approval.native.help.worktree",
  opencode_worktree_remove: "codingWorkbench.approval.native.help.worktreeRemove",
  opencode_schedule: "codingWorkbench.approval.native.help.schedule",
  [MCP_PERMISSION]: "codingWorkbench.approval.native.help.mcp",
};

const NATIVE_LABEL_MESSAGE_KEYS: Readonly<Record<string, CodingWorkbenchMessageKey>> = {
  "native-shell": "codingWorkbench.approval.native.label.native-shell",
  "native-edit": "codingWorkbench.approval.native.label.native-edit",
  "native-egress": "codingWorkbench.approval.native.label.native-egress",
  "native-execute": "codingWorkbench.approval.native.label.native-execute",
  "native-read": "codingWorkbench.approval.native.label.native-read",
  "native-mcp": "codingWorkbench.approval.native.label.native-mcp",
  "native-schedule": "codingWorkbench.approval.native.label.native-schedule",
};

/**
 * The catalog key a free-form name maps to, or undefined. A permission or label is text from the
 * runtime: `constructor` or `toString` must not resolve to a member inherited from Object.
 */
function ownMessageKey(
  keys: Readonly<Record<string, CodingWorkbenchMessageKey>>,
  name: string,
): CodingWorkbenchMessageKey | undefined {
  return Object.hasOwn(keys, name) ? keys[name] : undefined;
}

/** The localized name of a native permission, which titles its approval card (#3907). */
export function nativePermissionLabel(permission: string, t: CodingWorkbenchTranslate): string {
  return t(
    ownMessageKey(PERMISSION_MESSAGE_KEYS, permission) ??
      "codingWorkbench.approval.native.permission.other",
  );
}

/**
 * The card's title: a Jira write is named as a Jira change, a GitHub review, reply or thread
 * resolution as Chat names it, any other MCP tool as an MCP action, the rest by its permission.
 */
export function nativeActionTitle(
  action: CodingWorkbenchNativeActionReview,
  t: CodingWorkbenchTranslate,
  mcp = false,
): string {
  if (action.jira !== undefined) return t("codingWorkbench.approval.native.permission.jira");
  if (action.githubReview !== undefined)
    return t(
      action.githubReview.replyTo === undefined
        ? "codingWorkbench.approval.native.permission.githubReview"
        : "codingWorkbench.approval.native.permission.githubReply",
    );
  if (action.githubThread !== undefined)
    return t("codingWorkbench.approval.native.permission.githubThread");
  if (action.changes !== undefined) {
    const count = changedFileCount(action.changes);
    return count === 1
      ? t("codingWorkbench.approval.native.edit.titleOne")
      : t("codingWorkbench.approval.native.edit.title", { count: String(count) });
  }
  return nativePermissionLabel(mcp ? MCP_PERMISSION : action.permission, t);
}

/** The localized name of a native policy ask's closed command label, or the label itself. */
export function nativeActionLabel(label: string, t: CodingWorkbenchTranslate): string {
  const key = ownMessageKey(NATIVE_LABEL_MESSAGE_KEYS, label);
  return key === undefined ? label : t(key);
}

/**
 * Whether a native ask's review names anything to approve. A command, path or address that is
 * empty or blank leaves the human nothing to decide about, so Approve must not be offered for it.
 */
export function nativeActionNamesResource(
  action: CodingWorkbenchNativeActionReview | undefined,
): boolean {
  if (action?.githubReview !== undefined) return true;
  // A file name is not a change: an edit is decided on the change itself or not at all.
  if (isCodingWorkbenchNativeEdit(action)) return !isUnshownCodingWorkbenchNativeEdit(action);
  return action?.resources.some((resource) => resource.trim().length > 0) ?? false;
}

/**
 * The native OpenCode action a pending approval would run (#3897): the agent's own command line,
 * URL or paths, shown so the human decides about the real action. Model-selected text rendered as
 * text, never markup; it rides the authenticated review channel only. Each resource keeps its line
 * breaks, and the list scrolls inside one bounded, keyboard-focusable block so a long command or
 * up to 64 paths cannot push Approve and Deny off the card. The card's heading already names the
 * permission (`nativePermissionLabel`), so the block repeats it only for an assistive technology.
 */
export function CodingWorkbenchNativeActionReview({
  action,
  mcp = false,
  t,
}: {
  readonly action: CodingWorkbenchNativeActionReview;
  /** The ask is a connected MCP server's tool (`isMcpPermission`). */
  readonly mcp?: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (action.githubReview !== undefined)
    return <GitHubReviewConfirmation review={action.githubReview} />;
  if (action.jira !== undefined) return <JiraWriteReview jira={action.jira} t={t} />;
  if (action.githubThread !== undefined)
    return <GitHubThreadResolution thread={action.githubThread} t={t} />;
  if (action.changes !== undefined)
    return <CodingWorkbenchNativeEditReview changes={action.changes} t={t} />;
  return <NativeResourceReview action={action} mcp={mcp} t={t} />;
}

// What the runtime asks an MCP tool with when the call names no resource of its own.
const ANY_RESOURCE = "*";

/**
 * What the ask is about: an MCP ask names its tool first, any other only what the agent named. A
 * shell ask is one command; a long one arrives cut at line breaks and is joined again.
 */
function reviewedResources(
  { permission, resources }: CodingWorkbenchNativeActionReview,
  mcp: boolean,
): readonly string[] {
  if (mcp)
    return [
      permission,
      ...resources.filter((entry) => entry !== ANY_RESOURCE && entry !== permission),
    ];
  return permission === "shell" && resources.length > 1 ? [resources.join("\n")] : resources;
}

function NativeResourceReview({
  action,
  mcp,
  t,
}: {
  readonly action: CodingWorkbenchNativeActionReview;
  readonly mcp: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const permission = mcp ? MCP_PERMISSION : action.permission;
  const help = ownMessageKey(HELP_MESSAGE_KEYS, permission);
  const resources = reviewedResources(action, mcp);
  return (
    <fieldset
      className={styles.approvalResearch}
      aria-label={t("codingWorkbench.approval.native.title")}
    >
      {ownMessageKey(PERMISSION_MESSAGE_KEYS, permission) === undefined && (
        <p className={styles.approvalResearchDetail}>{permission}</p>
      )}
      <NativeResources resources={resources} mcp={mcp} t={t} />
      {mcp || !isCodingWorkbenchNativeEdit(action) ? (
        <p className={styles.approvalResearchDetail}>
          {t(help ?? "codingWorkbench.approval.native.help")}
        </p>
      ) : null}
    </fieldset>
  );
}

/** What the action names, line by line, in one bounded block that the keyboard can scroll. */
function NativeResources({
  resources,
  mcp,
  t,
}: {
  readonly resources: readonly string[];
  readonly mcp: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (resources.length === 0)
    return (
      <p className={styles.approvalResearchDetail}>
        {t("codingWorkbench.approval.native.noResources")}
      </p>
    );
  return (
    <ul
      className={cx(styles["cmp-approval-commit-message"], styles.approvalChangedFiles)}
      aria-label={t(
        mcp
          ? "codingWorkbench.approval.native.mcpTool"
          : "codingWorkbench.approval.native.resources",
      )}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- bounded model-selected text must be keyboard-scrollable
      tabIndex={0}
    >
      {resources.map((resource, index) => (
        <li
          className={cx(styles.approvalChangedFile, styles["cmp-approval-native-resource"])}
          key={`${String(index)}:${resource}`}
        >
          {resource}
        </li>
      ))}
    </ul>
  );
}

/** The start of the thread's first comment, as plain text in one bounded, focusable block. */
function ThreadExcerpt({
  thread,
  t,
}: {
  readonly thread: CodingWorkbenchNativeGitHubThread;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (thread.excerpt === undefined) return null;
  return (
    <>
      <section
        className={cx(styles["cmp-approval-commit-message"], styles.approvalChangedFiles)}
        aria-label={t("codingWorkbench.approval.native.githubThread.excerpt")}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- bounded third-party text must be keyboard-scrollable
        tabIndex={0}
      >
        {thread.excerpt}
      </section>
      {thread.excerptTruncated === true ? (
        <p className={styles.approvalResearchDetail}>
          {t("codingWorkbench.approval.native.githubThread.excerptShortened")}
        </p>
      ) : null}
    </>
  );
}

/** The file, line and author of the thread, when Keiko could read them from GitHub. */
function threadLocationFacts(
  thread: CodingWorkbenchNativeGitHubThread,
  t: CodingWorkbenchTranslate,
): readonly { readonly id: string; readonly label: string; readonly value: string }[] {
  return [
    ...(thread.path === undefined
      ? []
      : [
          {
            id: "file",
            label: t("codingWorkbench.approval.native.githubThread.file"),
            value: thread.path,
          },
        ]),
    ...(thread.line === undefined || thread.line === null
      ? []
      : [
          {
            id: "line",
            label: t("codingWorkbench.approval.native.githubThread.line"),
            value: String(thread.line),
          },
        ]),
    ...(thread.author === undefined
      ? []
      : [
          {
            id: "author",
            label: t("codingWorkbench.approval.native.githubThread.author"),
            value: thread.author,
          },
        ]),
  ];
}

/**
 * A review thread the run would resolve, named as Chat names it: the repository, the pull request
 * and the thread, never the tool's operation name or its raw resource list (#4612).
 */
function GitHubThreadResolution({
  thread,
  t,
}: {
  readonly thread: CodingWorkbenchNativeGitHubThread;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const facts: readonly { readonly id: string; readonly label: string; readonly value: string }[] =
    [
      {
        id: "repository",
        label: t("codingWorkbench.approval.native.githubThread.repository"),
        value: thread.repository,
      },
      {
        id: "pull-request",
        label: t("codingWorkbench.approval.native.githubThread.pullRequest"),
        value: `#${String(thread.number)}`,
      },
      {
        id: "thread",
        label: t("codingWorkbench.approval.native.githubThread.thread"),
        value: thread.threadId,
      },
      ...threadLocationFacts(thread, t),
    ];
  return (
    <fieldset
      className={styles.approvalResearch}
      aria-label={t("codingWorkbench.approval.native.title")}
    >
      <dl className={styles.approvalFacts}>
        {facts.map(({ id, label, value }) => (
          <div className={styles.approvalFact} data-fact={id} key={id}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <ThreadExcerpt thread={thread} t={t} />
      <p className={styles.approvalResearchDetail}>
        {t("codingWorkbench.approval.native.help.githubThread")}
      </p>
    </fieldset>
  );
}

const WORKBENCH_NAMES_BINDING = "coding-workbench";

function namesOf(entries: CodingWorkbenchNativeJiraNames): ReadonlyMap<string, string> {
  return new Map(
    entries.map(([id, name]) => [JSON.stringify([WORKBENCH_NAMES_BINDING, id]), name]),
  );
}

function jiraNamesOf(jira: CodingWorkbenchNativeJiraWriteReview): JiraNames {
  return {
    ...NO_JIRA_NAMES,
    projects: namesOf(jira.names.projects),
    issueTypes: namesOf(jira.names.issueTypes),
    fields: namesOf(jira.names.fields),
    reviewed: jira.names.choices,
    binding: WORKBENCH_NAMES_BINDING,
  };
}

/** The facts a person decides on first: where the issue goes and what it is called. */
const LEADING_ARGUMENTS = ["projectId", "issueTypeId", "issueKey"] as const;

function leading(
  value: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Record<string, unknown> {
  return {
    ...Object.fromEntries(keys.filter((key) => key in value).map((key) => [key, value[key]])),
    ...value,
  };
}

/**
 * The call's arguments with the target and the summary first: the model sends them in any order,
 * and a long description must not push what the issue is called out of sight.
 */
function readableInput(
  input: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const ordered = leading(input, LEADING_ARGUMENTS);
  const { fields } = ordered;
  return typeof fields === "object" && fields !== null && !Array.isArray(fields)
    ? {
        ...ordered,
        fields: leading(fields as Readonly<Record<string, unknown>>, ["summary"]),
      }
    : ordered;
}

/**
 * A Jira write the run's Pod would make, read as the same named facts Chat's approval shows for it
 * (`jiraActionFacts`): the operation in words, the project and issue type by the names Jira gave
 * them, the summary and fields; never the tool's native name or its raw arguments (#4359).
 */
function JiraWriteReview({
  jira,
  t,
}: {
  readonly jira: CodingWorkbenchNativeJiraWriteReview;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const widget = useOptionalWidgetTranslate();
  const operation = Object.hasOwn(JIRA_MANAGED_ACTION_TYPES, jira.tool)
    ? (jira.tool as keyof typeof JIRA_MANAGED_ACTION_TYPES)
    : undefined;
  const facts = jiraActionFacts(
    readableInput(jira.input),
    true,
    widget,
    jiraNamesOf(jira),
    jira.tool,
  );
  return (
    <fieldset
      className={styles.approvalResearch}
      aria-label={t("codingWorkbench.approval.native.title")}
    >
      {operation === undefined ? null : (
        <p className={styles.approvalResearchDetail}>
          {widget(jiraCallLabel(operation, jira.input as Record<string, never>))}
        </p>
      )}
      <DraftFields fields={facts} />
      <p className={styles.approvalResearchDetail}>
        {t("codingWorkbench.approval.native.help.jira")}
      </p>
    </fieldset>
  );
}
