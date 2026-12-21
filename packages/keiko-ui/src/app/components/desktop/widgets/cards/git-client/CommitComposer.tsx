"use client";

// Commit composer (Issue #1575, Epic #1571 — "Git Window" redesign). Pinned beneath the changed-file
// list: a summary line, an optional description body, a live but secondary commit-policy preview, the
// commit action, and the PR/Merge flow row. All execution runs through the existing governed commit
// preview/execute routes via the injected seam.
//
// The commit button is gated by the single hard signal `messageValidation.ok` (a content-free,
// server-resolved policy result); quality warnings are advisory and never block. Visible product text
// says "Git" only (contract §7); styles compose existing globals.css tokens (ADR-0051). AI-suggestion
// affordances from the redesign render only when a genuine suggestion exists — never fabricated.
// See ADR-0098 for the git-client window conventions.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { CSSProperties, ReactNode } from "react";
import type {
  GitCommitMessageViolationCode,
  GitOperationInProgress,
} from "@oscharko-dev/keiko-contracts";
import { ApiError, type GitDeliveryCommitPreviewResponse } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { copyTextToClipboard } from "@/lib/clipboard";
import type { OptionalWidgetMessageKey } from "@/lib/i18n-messages.optional.en";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import { helpTarget } from "../../../help/helpTarget";
import { Icons } from "../../../Icons";
import { repositoryOfCommitDraftRevision } from "./commitDraftRevision";
import type { GitMutationOutcome } from "./git-client-seam";
import { CodeList, MutationOutcome, StatusPill } from "./git-client-ui";
import {
  COMMIT_HEADER_STYLE,
  COMMIT_PANEL_STYLE,
  COMMIT_WORKSPACE_DESCRIPTION_FIELD_STYLE,
  COMMIT_WORKSPACE_PANEL_STYLE,
  DESCRIPTION_FIELD_STYLE,
  disabledStyle,
  FLOW_ROW_STYLE,
  MONO_INLINE_STYLE,
  PREVIEW_STYLE,
  PRIMARY_BTN,
  SECONDARY_BTN,
  SUBTLE_TEXT_STYLE,
  summaryFieldStyle,
} from "./git-client-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const PullRequestIcon = Icons.pullRequest;
const MergeIcon = Icons.merge;
const CommitIcon = Icons.commit;
const BranchIcon = Icons.branch;

const PREVIEW_DEBOUNCE_MS = 400;
const InfoIcon = Icons.info;
const CheckIcon = Icons.check;
const SparkIcon = Icons.spark;
const CopyIcon = Icons.copy;

type CommitComposerLayout = "sidebar" | "workspace";

const DRAFT_REVIEW_STYLE = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 10,
  flexWrap: "wrap",
  padding: "10px 11px",
  borderRadius: 9,
  background: "color-mix(in oklch, var(--accent) 9%, var(--inset))",
  boxShadow: "inset 0 0 0 1px color-mix(in oklch, var(--accent) 34%, var(--line))",
} as const;

const DRAFT_SUGGESTION_STYLE = {
  ...DRAFT_REVIEW_STYLE,
  alignItems: "stretch",
  flexDirection: "column",
} as const;

interface CommitComposerProps {
  /** Non-empty when a repository is selected; the composer is inert otherwise. */
  readonly projectId: string | null;
  readonly branchName?: string | undefined;
  readonly stagedFileCount: number;
  readonly hasConflicts?: boolean;
  readonly busy: boolean;
  readonly stagingBusy?: boolean;
  readonly outcome: GitMutationOutcome | null;
  readonly error: string | null;
  readonly preview: GitDeliveryCommitPreviewResponse | null;
  readonly previewDraft: string | null;
  readonly previewRequestRevision?: number | null;
  readonly previewError: string | null;
  readonly previewRevision: number;
  readonly layout?: CommitComposerLayout | undefined;
  readonly onPreview: (messageDraft: string) => void;
  readonly draftController: CommitDraftController;
  readonly onCommit: (message: string) => void;
  readonly onCreateBranch?: ((trigger: HTMLButtonElement) => void) | undefined;
  /** An unfinished merge, rebase, cherry-pick or revert: Keiko commits only after it ends. */
  readonly operationInProgress?: GitOperationInProgress | undefined;
  readonly onCreatePullRequest?: (() => void) | undefined;
  readonly onMerge?: (() => void) | undefined;
}

/** Compose the git commit message from the subject line and the optional body. */
export function composeCommitMessage(summary: string, body: string): string {
  const subject = summary.trim();
  const detail = body.trim();
  return detail === "" ? subject : `${subject}\n\n${detail}`;
}

function useControlledComposerField(
  controlledValue: string | undefined,
  onControlledChange: ((value: string) => void) | undefined,
): readonly [string, (value: string) => void] {
  const [localValue, setLocalValue] = useState("");
  const value = controlledValue ?? localValue;
  const setValue = useCallback(
    (nextValue: string): void => {
      if (controlledValue === undefined) setLocalValue(nextValue);
      onControlledChange?.(nextValue);
    },
    [controlledValue, onControlledChange],
  );
  return [value, setValue];
}

interface CommitDraftParts {
  readonly summary: string;
  readonly body: string;
}

function splitCommitMessageDraft(message: string): CommitDraftParts {
  const lines = message.replace(/\r\n?/gu, "\n").trim().split("\n");
  return {
    summary: lines[0]?.trim() ?? "",
    body: lines.slice(1).join("\n").trim(),
  };
}

function commitHint(
  input: CommitComposerStateInput,
  hasRepository: boolean,
  hasStaged: boolean,
  subjectEmpty: boolean,
  preview: CommitComposerPreviewState,
): string {
  const { t } = input;
  if (input.operationInProgress !== undefined)
    return t(`gitClientWindow.ui.operation.${input.operationInProgress}`);
  if (input.hasConflicts) return t("gitClientWindow.ui.resolveConflicts");
  if (input.stagingBusy) return t("commitComposer.hint.waitStaging");
  if (!hasRepository) return t("commitComposer.hint.selectRepository");
  if (!hasStaged) return t("commitComposer.hint.stageChanges");
  if (subjectEmpty) return t("commitComposer.hint.enterSummary");
  if (preview.missingFreshPreview) return t("commitComposer.hint.waitPreview");
  if (preview.protectedBranchBlocked) return t("commitComposer.hint.createBranchForProtected");
  if (preview.policyBlocked) return t("commitComposer.hint.resolvePolicy");
  return t("commitComposer.hint.commitsStaged");
}

interface CommitFlowActionsProps {
  readonly hasRepository: boolean;
  readonly onCreatePullRequest: (() => void) | undefined;
  readonly onMerge: (() => void) | undefined;
  readonly t: OptionalWidgetTranslate;
}

const FLOW_ACTION_STYLE: CSSProperties = {
  ...SECONDARY_BTN,
  flex: "1 1 auto",
  minWidth: 0,
  maxWidth: "100%",
  whiteSpace: "normal",
  overflowWrap: "anywhere",
};

function CommitFlowActions({
  hasRepository,
  onCreatePullRequest,
  onMerge,
  t,
}: CommitFlowActionsProps): ReactNode {
  if (onCreatePullRequest === undefined && onMerge === undefined) return null;
  return (
    <div style={FLOW_ROW_STYLE}>
      {onCreatePullRequest !== undefined ? (
        <button
          type="button"
          style={{ ...FLOW_ACTION_STYLE, ...disabledStyle(!hasRepository) }}
          disabled={!hasRepository}
          onClick={onCreatePullRequest}
          {...helpTarget("commitComposer.action.createPullRequest")}
        >
          <span style={{ color: "var(--fg-dim)" }}>
            <PullRequestIcon size={16} />
          </span>
          {t("commitComposer.action.createPullRequest")}
        </button>
      ) : null}
      {onMerge !== undefined ? (
        <button
          type="button"
          style={{ ...FLOW_ACTION_STYLE, ...disabledStyle(!hasRepository) }}
          disabled={!hasRepository}
          onClick={onMerge}
          {...helpTarget("commitComposer.action.merge")}
        >
          <span style={{ color: "var(--fg-dim)" }}>
            <MergeIcon size={16} />
          </span>
          {t("commitComposer.action.merge")}
        </button>
      ) : null}
    </div>
  );
}

interface CommitDraftSuggestionProps {
  readonly preview: GitDeliveryCommitPreviewResponse;
  readonly onUse: (message: string) => void;
  readonly t: OptionalWidgetTranslate;
}

function CommitDraftText({
  message,
  t,
}: {
  readonly message: string;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  const { summary, body } = splitCommitMessageDraft(message);
  return (
    <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
      <div style={{ display: "grid", gap: 3 }}>
        <span style={{ ...SUBTLE_TEXT_STYLE, fontSize: 11 }}>
          {t("commitComposer.draft.subject")}
        </span>
        <strong data-testid="git-commit-draft-subject" style={{ overflowWrap: "anywhere" }}>
          {summary}
        </strong>
      </div>
      {body === "" ? null : (
        <div style={{ display: "grid", gap: 3 }}>
          <span style={{ ...SUBTLE_TEXT_STYLE, fontSize: 11 }}>
            {t("commitComposer.draft.body")}
          </span>
          <p
            data-testid="git-commit-draft-body"
            style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.5 }}
          >
            {body}
          </p>
        </div>
      )}
    </div>
  );
}

function CommitDraftSuggestion({ preview, onUse, t }: CommitDraftSuggestionProps): ReactNode {
  const { suggestedMessage } = preview;
  const summaryText = commitPreviewSummaryText(preview.summary, t);
  if (suggestedMessage === undefined) {
    return (
      <div data-testid="git-commit-draft" style={DRAFT_SUGGESTION_STYLE}>
        <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--fg)" }}>{summaryText}</p>
        <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12 }}>
          {t("commitComposer.draft.unavailable")}
        </p>
      </div>
    );
  }
  return (
    <fieldset
      data-testid="git-commit-draft"
      aria-label={t("commitComposer.draft.title")}
      style={{ ...DRAFT_SUGGESTION_STYLE, border: 0, margin: 0, minInlineSize: 0 }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <StatusPill tone="info">
          <SparkIcon size={11} /> {t("commitComposer.draft.title")}
        </StatusPill>
        <span style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12 }}>{summaryText}</span>
      </div>
      <CommitDraftText message={suggestedMessage} t={t} />
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <CopyCommitDraftAction message={suggestedMessage} t={t} />
        <button type="button" style={SECONDARY_BTN} onClick={() => onUse(suggestedMessage)}>
          <SparkIcon size={15} /> {t("commitComposer.action.useDraft")}
        </button>
      </div>
    </fieldset>
  );
}

function isProtectedBranchBlock(preview: GitDeliveryCommitPreviewResponse | null): boolean {
  return preview?.policyOutcome === "blocked" && preview.policyBlockReason === "protected-branch";
}

function isPolicyBlock(preview: GitDeliveryCommitPreviewResponse | null): boolean {
  return preview?.policyOutcome === "blocked";
}

function visibleWarnings(
  preview: GitDeliveryCommitPreviewResponse,
  t: OptionalWidgetTranslate,
): readonly { readonly key: string; readonly text: string }[] {
  return preview.intent.warnings
    .filter((warning) => warning !== "empty-body")
    .map((warning) => ({ key: warning, text: t(`commitComposer.warning.${warning}`) }));
}

function preflightFindingText(code: string, t: OptionalWidgetTranslate): string {
  if (code === "branch-protection-unavailable") {
    return t("commitComposer.preflight.branchProtectionUnavailable");
  }
  if (code === "signed-commits-required") {
    return t("commitComposer.preflight.signedCommitsRequired");
  }
  return code.replaceAll("-", " ");
}

function visiblePreflightFindings(
  preview: GitDeliveryCommitPreviewResponse,
  t: OptionalWidgetTranslate,
): readonly { readonly key: string; readonly text: string }[] {
  const hideRemoteProtectionRead = isProtectedBranchBlock(preview);
  return preview.preflightFindingCodes
    .filter((code) => !(hideRemoteProtectionRead && code === "branch-protection-unavailable"))
    .map((code) => ({ key: code, text: preflightFindingText(code, t) }));
}

interface CommitDraftReviewProps {
  readonly summary: string;
  readonly body: string;
  readonly t: OptionalWidgetTranslate;
}

type DraftCopyStatus = "copied" | "failed";

function copyStatusText(status: DraftCopyStatus, t: OptionalWidgetTranslate): string {
  if (status === "copied") return t("commitComposer.copy.copied");
  return t("commitComposer.copy.failed");
}

function CopyCommitDraftAction({
  message,
  t,
}: {
  readonly message: string;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  const [status, setStatus] = useState<DraftCopyStatus | null>(null);
  const copyDraft = (): void => {
    setStatus(null);
    void copyTextToClipboard(message, { restoreFocus: false }).then(
      () => setStatus("copied"),
      () => setStatus("failed"),
    );
  };
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
      <button
        type="button"
        style={SECONDARY_BTN}
        onClick={copyDraft}
        aria-label={t("commitComposer.action.copyDraft")}
        title={t("commitComposer.action.copyDraft")}
      >
        <CopyIcon size={15} /> {t("commitComposer.action.copyDraft")}
      </button>
      {status === null ? null : (
        <output
          role={status === "failed" ? "alert" : undefined}
          style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--fg-muted)" }}
        >
          {copyStatusText(status, t)}
        </output>
      )}
    </div>
  );
}

function CommitDraftReview({ summary, body, t }: CommitDraftReviewProps): ReactNode {
  const subject = summary.trim();
  const detail = body.trim();
  if (subject === "") return null;
  const message = composeCommitMessage(subject, detail);
  return (
    <div data-testid="git-commit-message-preview" style={DRAFT_REVIEW_STYLE}>
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 8,
          flexWrap: "wrap",
          minWidth: 0,
          flex: 1,
        }}
      >
        <StatusPill tone="info">
          <SparkIcon size={11} /> {t("commitComposer.draft.title")}
        </StatusPill>
      </div>
      <CopyCommitDraftAction message={message} t={t} />
    </div>
  );
}

const OperationInProgressContext = createContext<GitOperationInProgress | undefined>(undefined);

interface PrimaryCommitActionProps {
  readonly protectedBranchBlocked: boolean;
  readonly canOpenBranchDialog: boolean;
  readonly commitDisabled: boolean;
  readonly hintId: string;
  readonly commitLabel: string;
  readonly message: string;
  readonly onCommit: (message: string) => void;
  readonly onCreateBranch: ((trigger: HTMLButtonElement) => void) | undefined;
  readonly t: OptionalWidgetTranslate;
}

function PrimaryCommitAction({
  protectedBranchBlocked,
  canOpenBranchDialog,
  commitDisabled,
  hintId,
  commitLabel,
  message,
  onCommit,
  onCreateBranch,
  t,
}: PrimaryCommitActionProps): ReactNode {
  const operation = useContext(OperationInProgressContext);
  if (protectedBranchBlocked && operation === undefined) {
    return (
      <button
        type="button"
        style={{ ...PRIMARY_BTN, width: "100%", ...disabledStyle(!canOpenBranchDialog) }}
        disabled={!canOpenBranchDialog}
        aria-describedby={hintId}
        onClick={(event) => onCreateBranch?.(event.currentTarget)}
      >
        <BranchIcon size={16} /> {t("commitComposer.action.createBranchFirst")}
      </button>
    );
  }
  return (
    <button
      type="button"
      style={{
        ...PRIMARY_BTN,
        width: "100%",
        ...disabledStyle(commitDisabled || operation !== undefined),
      }}
      disabled={commitDisabled || operation !== undefined}
      aria-describedby={hintId}
      onClick={() => onCommit(message)}
    >
      <CommitIcon size={16} /> {commitLabel}
    </button>
  );
}

function DescriptionField({
  body,
  disabled,
  layout,
  onBodyChange,
  t,
}: {
  readonly body: string;
  readonly disabled: boolean;
  readonly layout: CommitComposerLayout;
  readonly onBodyChange: (value: string) => void;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  return (
    <textarea
      aria-label={t("commitComposer.field.description")}
      style={
        layout === "workspace" ? COMMIT_WORKSPACE_DESCRIPTION_FIELD_STYLE : DESCRIPTION_FIELD_STYLE
      }
      value={body}
      disabled={disabled}
      onChange={(e) => onBodyChange(e.target.value)}
      placeholder={t("commitComposer.field.descriptionPlaceholder")}
    />
  );
}

function CommitActionLayout({
  protectedBranchBlocked,
  action,
  description,
  draftGenerationAction,
}: {
  readonly protectedBranchBlocked: boolean;
  readonly action: ReactNode;
  readonly description: ReactNode;
  readonly draftGenerationAction: ReactNode;
}): ReactNode {
  if (protectedBranchBlocked) {
    return (
      <>
        {action}
        {description}
        {draftGenerationAction}
      </>
    );
  }
  return (
    <>
      {description}
      {draftGenerationAction}
      {action}
    </>
  );
}

function GenerateCommitDraftAction({
  state,
  draftGeneration,
  t,
}: {
  readonly state: CommitComposerState;
  readonly draftGeneration: DraftGenerationController;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  if (draftGeneration.generate === undefined) return null;
  const disabled =
    !state.hasRepository || !state.hasStaged || state.stagingBusy || draftGeneration.busy;
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <button
        type="button"
        style={{ ...SECONDARY_BTN, width: "100%", ...disabledStyle(disabled) }}
        disabled={disabled}
        aria-busy={draftGeneration.busy}
        onClick={draftGeneration.generate}
        {...helpTarget("commitComposer.action.generateDraft")}
      >
        <SparkIcon size={15} />
        {draftGeneration.busy
          ? t("commitComposer.action.generatingDraft")
          : t("commitComposer.action.generateDraft")}
      </button>
      <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 11.5, color: "var(--fg-faint)" }}>
        {t("commitComposer.draft.generateHint")}
      </p>
      <output
        className={draftGeneration.notice === null ? "rv-sr-only" : undefined}
        style={SUBTLE_TEXT_STYLE}
      >
        {draftGeneration.notice ?? draftGeneration.announcement}
      </output>
      {draftGeneration.error === null ? null : (
        <p role="alert" style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--danger)" }}>
          {draftGeneration.error}
        </p>
      )}
    </div>
  );
}

/**
 * The commit policy fails closed on a target it cannot name, so a detached HEAD meets the same
 * protected-branch block as a protected branch. The person reads what is actually true: no branch is
 * checked out here, and a new branch keeps the commit.
 */
function branchBlockCopy(
  branchName: string | undefined,
  t: OptionalWidgetTranslate,
  operation: GitOperationInProgress | undefined,
): { readonly title: string; readonly detail: string } {
  if (operation !== undefined) {
    return {
      title: t("commitComposer.preview.operationTitle"),
      detail: t(`gitClientWindow.ui.operation.${operation}`),
    };
  }
  if (branchName === undefined || branchName === "") {
    return {
      title: t("commitComposer.preview.noBranchTitle"),
      detail: t("commitComposer.preview.noBranchDetail"),
    };
  }
  return {
    title: t("commitComposer.preview.protectedBranchTitle"),
    detail: t("commitComposer.preview.protectedBranchDetail", { branch: branchName }),
  };
}

function PolicyBlockNotice({
  preview,
  branchName,
  t,
}: {
  readonly preview: GitDeliveryCommitPreviewResponse;
  readonly branchName: string | undefined;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  const operation = useContext(OperationInProgressContext);
  if (!isPolicyBlock(preview)) return null;
  if (preview.policyBlockReason === "protected-branch") {
    const copy = branchBlockCopy(branchName, t, operation);
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <StatusPill tone="warning">
          <BranchIcon size={11} /> {copy.title}
        </StatusPill>
        <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--fg)" }}>{copy.detail}</p>
      </div>
    );
  }
  return (
    <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--fg)" }}>
      {t("commitComposer.preview.policyBlocked")}
    </p>
  );
}

function CommitGateNotice({
  id,
  preview,
  branchName,
  t,
}: {
  readonly id: string;
  readonly preview: GitDeliveryCommitPreviewResponse | null;
  readonly branchName: string | undefined;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  const operation = useContext(OperationInProgressContext);
  if (!isProtectedBranchBlock(preview)) return null;
  const copy = branchBlockCopy(branchName, t, operation);
  return (
    <div
      id={id}
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        padding: "9px 10px",
        borderRadius: 9,
        background: "color-mix(in oklch, var(--warn) 11%, var(--inset))",
        boxShadow: "inset 0 0 0 1px color-mix(in oklch, var(--warn) 36%, var(--line))",
      }}
    >
      <span style={{ color: "var(--warn)", flex: "none", paddingTop: 1 }}>
        <BranchIcon size={14} />
      </span>
      <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--fg)", margin: 0 }}>
        <strong>{copy.title}.</strong> {copy.detail}
      </p>
    </div>
  );
}

interface CommitComposerStateInput {
  readonly projectId: string | null;
  readonly branchName: string | undefined;
  readonly stagedFileCount: number;
  readonly hasConflicts?: boolean;
  readonly operationInProgress?: GitOperationInProgress | undefined;
  readonly busy: boolean;
  readonly stagingBusy: boolean;
  readonly preview: GitDeliveryCommitPreviewResponse | null;
  readonly previewDraft: string | null;
  readonly previewFresh: boolean;
  readonly summary: string;
  readonly body: string;
  readonly onCreateBranch: ((trigger: HTMLButtonElement) => void) | undefined;
  readonly t: OptionalWidgetTranslate;
}

interface CommitComposerState {
  readonly hasRepository: boolean;
  readonly hasStaged: boolean;
  readonly stagingBusy: boolean;
  readonly message: string;
  readonly subjectEmpty: boolean;
  readonly emptyDraftPreview: GitDeliveryCommitPreviewResponse | null;
  readonly visiblePreview: GitDeliveryCommitPreviewResponse | null;
  readonly protectedBranchBlocked: boolean;
  readonly messageBlocked: boolean;
  readonly policyBlocked: boolean;
  readonly missingFreshPreview: boolean;
  readonly commitDisabled: boolean;
  readonly branchActionAvailable: boolean;
  readonly hint: string;
  readonly commitLabel: string;
}

interface CommitComposerPreviewState {
  readonly emptyDraftPreview: GitDeliveryCommitPreviewResponse | null;
  readonly visiblePreview: GitDeliveryCommitPreviewResponse | null;
  readonly protectedBranchBlocked: boolean;
  readonly messageBlocked: boolean;
  readonly policyBlocked: boolean;
  readonly missingFreshPreview: boolean;
}

function hasRepository(projectId: string | null): boolean {
  return projectId !== null && projectId !== "";
}

function emptyDraftPreviewFor(
  subjectEmpty: boolean,
  preview: GitDeliveryCommitPreviewResponse | null,
  previewDraft: string | null,
  previewFresh: boolean,
): GitDeliveryCommitPreviewResponse | null {
  if (!subjectEmpty || preview === null || previewDraft !== "" || !previewFresh) return null;
  return preview.suggestedMessage === undefined ? null : preview;
}

function visiblePreviewFor(
  subjectEmpty: boolean,
  preview: GitDeliveryCommitPreviewResponse | null,
  previewDraft: string | null,
  previewFresh: boolean,
  message: string,
): GitDeliveryCommitPreviewResponse | null {
  if (subjectEmpty || preview === null || previewDraft !== message || !previewFresh) return null;
  return preview;
}

function commitLabelFor(branchName: string | undefined, t: OptionalWidgetTranslate): string {
  if (branchName === undefined || branchName === "") return t("commitComposer.action.commit");
  return t("commitComposer.action.commitTo", { branch: branchName });
}

function commitDisabledFor(input: {
  readonly busy: boolean;
  readonly selectedRepository: boolean;
  readonly hasStaged: boolean;
  readonly subjectEmpty: boolean;
  readonly missingFreshPreview: boolean;
  readonly policyBlocked: boolean;
}): boolean {
  return (
    input.busy ||
    !input.selectedRepository ||
    !input.hasStaged ||
    input.subjectEmpty ||
    input.missingFreshPreview ||
    input.policyBlocked
  );
}

function commitComposerPreviewState(
  input: CommitComposerStateInput,
  subjectEmpty: boolean,
  hasStaged: boolean,
  message: string,
): CommitComposerPreviewState {
  const emptyDraftPreview = hasStaged
    ? emptyDraftPreviewFor(subjectEmpty, input.preview, input.previewDraft, input.previewFresh)
    : null;
  const visiblePreview = hasStaged
    ? visiblePreviewFor(
        subjectEmpty,
        input.preview,
        input.previewDraft,
        input.previewFresh,
        message,
      )
    : null;
  const protectedBranchBlocked = isProtectedBranchBlock(visiblePreview);
  const messageBlocked = visiblePreview !== null && !visiblePreview.messageValidation.ok;
  const policyBlocked =
    visiblePreview !== null && (messageBlocked || isPolicyBlock(visiblePreview));
  return {
    emptyDraftPreview,
    visiblePreview,
    protectedBranchBlocked,
    messageBlocked,
    policyBlocked,
    missingFreshPreview: !subjectEmpty && visiblePreview === null,
  };
}

function commitComposerState(input: CommitComposerStateInput): CommitComposerState {
  const message = composeCommitMessage(input.summary, input.body);
  const subjectEmpty = input.summary.trim() === "";
  const selectedRepository = hasRepository(input.projectId);
  const hasStaged = input.stagedFileCount > 0 && !input.hasConflicts;
  const previewState = commitComposerPreviewState(input, subjectEmpty, hasStaged, message);
  return {
    hasRepository: selectedRepository,
    hasStaged,
    stagingBusy: input.stagingBusy,
    message,
    subjectEmpty,
    emptyDraftPreview: previewState.emptyDraftPreview,
    visiblePreview: previewState.visiblePreview,
    protectedBranchBlocked: previewState.protectedBranchBlocked,
    messageBlocked: previewState.messageBlocked,
    policyBlocked: previewState.policyBlocked,
    missingFreshPreview: previewState.missingFreshPreview,
    commitDisabled: commitDisabledFor({
      busy: input.busy || input.stagingBusy,
      selectedRepository,
      hasStaged,
      subjectEmpty,
      missingFreshPreview: previewState.missingFreshPreview,
      policyBlocked: previewState.policyBlocked,
    }),
    branchActionAvailable:
      selectedRepository && !input.stagingBusy && input.onCreateBranch !== undefined,
    hint: commitHint(input, selectedRepository, hasStaged, subjectEmpty, previewState),
    commitLabel: commitLabelFor(input.branchName, input.t),
  };
}

function CommitDraftSuggestionSlot({
  preview,
  onUse,
  t,
}: {
  readonly preview: GitDeliveryCommitPreviewResponse | null;
  readonly onUse: (message: string) => void;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  if (preview === null) return null;
  return <CommitDraftSuggestion preview={preview} onUse={onUse} t={t} />;
}

function PreviewErrorBlock({
  previewError,
  onRetry,
  t,
}: {
  readonly previewError: string | null;
  readonly onRetry: () => void;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  if (previewError === null) return null;
  return (
    <div
      role="alert"
      style={{
        ...PREVIEW_STYLE,
        boxShadow: "inset 0 0 0 1px color-mix(in oklch, var(--danger) 48%, var(--line))",
      }}
    >
      <StatusPill tone="danger">
        <InfoIcon size={11} /> {t("commitComposer.preview.unavailable")}
      </StatusPill>
      <p style={SUBTLE_TEXT_STYLE}>{previewError}</p>
      {/* #3647: a transient preview failure otherwise never schedules another preview request —
          the debounce effect below only reruns on a message/revision change, none of which a
          plain retry click produces — so Commit could stay disabled indefinitely with no
          recovery action. */}
      <button type="button" style={{ ...SECONDARY_BTN, alignSelf: "flex-start" }} onClick={onRetry}>
        {t("commitComposer.preview.retry")}
      </button>
    </div>
  );
}

function CommitPolicyPreviewSlot({
  id,
  preview,
  branchName,
  t,
}: {
  readonly id: string;
  readonly preview: GitDeliveryCommitPreviewResponse | null;
  readonly branchName: string | undefined;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  if (preview === null) return null;
  if (isProtectedBranchBlock(preview)) return null;
  return <CommitPolicyPreview id={id} preview={preview} branchName={branchName} t={t} />;
}

function previewTone(blocked: boolean): "danger" | "success" {
  if (blocked) return "danger";
  return "success";
}

function previewStatusText(blocked: boolean, t: OptionalWidgetTranslate): string {
  if (blocked) return t("commitComposer.preview.policyActionNeeded");
  return t("commitComposer.preview.meetsPolicy");
}

function fileNoun(count: number, t: OptionalWidgetTranslate): string {
  if (count === 1) return t("commitComposer.preview.fileSingular");
  return t("commitComposer.preview.filePlural");
}

function areaNoun(count: number, t: OptionalWidgetTranslate): string {
  if (count === 1) return t("commitComposer.preview.areaSingular");
  return t("commitComposer.preview.areaPlural");
}

function commitPreviewSummaryText(
  summary: GitDeliveryCommitPreviewResponse["summary"],
  t: OptionalWidgetTranslate,
): string {
  return t("commitComposer.preview.summary", {
    files: summary.stagedFileCount,
    fileNoun: fileNoun(summary.stagedFileCount, t),
    areas: summary.areaCount,
    areaNoun: areaNoun(summary.areaCount, t),
    tests: summary.touchesTests ? t("commitComposer.preview.touchesTestsSuffix") : "",
  });
}

function messageViolationsFor(
  preview: GitDeliveryCommitPreviewResponse,
): readonly GitCommitMessageViolationCode[] {
  if (preview.messageValidation.ok) return [];
  return preview.messageValidation.violations;
}

function messageViolationItems(
  preview: GitDeliveryCommitPreviewResponse,
  t: OptionalWidgetTranslate,
): readonly { readonly key: string; readonly text: string }[] {
  return messageViolationsFor(preview).map((violation) => ({
    key: violation,
    text: t(`commitComposer.violation.${violation}`),
  }));
}

function SuggestedPrefixLine({
  prefix,
  t,
}: {
  readonly prefix: string | undefined;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  if (prefix === undefined) return null;
  return (
    <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--fg)" }}>
      {t("commitComposer.preview.suggestedPrefix")} <code style={MONO_INLINE_STYLE}>{prefix}</code>
    </p>
  );
}

interface CommitMessageFieldsProps {
  readonly state: CommitComposerState;
  readonly summary: string;
  readonly branchName: string | undefined;
  readonly hintId: string;
  readonly previewId: string;
  readonly onSummaryChange: (value: string) => void;
  readonly onApplyDraft: (message: string) => void;
  readonly t: OptionalWidgetTranslate;
}

function CommitMessageFields(props: CommitMessageFieldsProps): ReactNode {
  const { state, summary, branchName, hintId, previewId, onSummaryChange, onApplyDraft, t } = props;
  return (
    <>
      <CommitDraftSuggestionSlot preview={state.emptyDraftPreview} onUse={onApplyDraft} t={t} />
      <input
        type="text"
        aria-label={t("commitComposer.field.summary")}
        style={summaryFieldStyle(false)}
        value={summary}
        disabled={!state.hasRepository}
        aria-invalid={state.messageBlocked ? "true" : undefined}
        aria-describedby={state.policyBlocked && !state.protectedBranchBlocked ? previewId : hintId}
        onChange={(event) => onSummaryChange(event.target.value)}
        placeholder={t("commitComposer.field.summaryPlaceholder")}
        {...helpTarget("commitComposer.field.summary")}
      />
      {state.protectedBranchBlocked ? (
        <CommitGateNotice
          id={hintId}
          preview={state.visiblePreview}
          branchName={branchName}
          t={t}
        />
      ) : (
        <p
          id={hintId}
          role="status"
          aria-live="polite"
          style={{ ...SUBTLE_TEXT_STYLE, fontSize: 11.5, color: "var(--fg-faint)" }}
        >
          {state.hint}
        </p>
      )}
    </>
  );
}

interface CommitEditorActionsProps {
  readonly state: CommitComposerState;
  readonly body: string;
  readonly draftGeneration: DraftGenerationController;
  readonly layout: CommitComposerLayout;
  readonly hintId: string;
  readonly summary: string;
  readonly onBodyChange: (value: string) => void;
  readonly onCommit: (message: string) => void;
  readonly onCreateBranch: ((trigger: HTMLButtonElement) => void) | undefined;
  readonly onCreatePullRequest: (() => void) | undefined;
  readonly onMerge: (() => void) | undefined;
  readonly t: OptionalWidgetTranslate;
}

function CommitEditorActions(props: CommitEditorActionsProps): ReactNode {
  const { state, body, layout, hintId, summary, t } = props;
  return (
    <>
      <CommitActionLayout
        protectedBranchBlocked={state.protectedBranchBlocked}
        action={
          <PrimaryCommitAction
            protectedBranchBlocked={state.protectedBranchBlocked}
            canOpenBranchDialog={state.branchActionAvailable}
            commitDisabled={state.commitDisabled}
            hintId={hintId}
            commitLabel={state.commitLabel}
            message={state.message}
            onCommit={props.onCommit}
            onCreateBranch={props.onCreateBranch}
            t={t}
          />
        }
        draftGenerationAction={
          <GenerateCommitDraftAction state={state} draftGeneration={props.draftGeneration} t={t} />
        }
        description={
          <DescriptionField
            body={body}
            disabled={!state.hasRepository}
            layout={layout}
            onBodyChange={props.onBodyChange}
            t={t}
          />
        }
      />
      <CommitDraftReview summary={summary} body={body} t={t} />
      {state.protectedBranchBlocked ? null : (
        <CommitFlowActions
          hasRepository={state.hasRepository}
          onCreatePullRequest={props.onCreatePullRequest}
          onMerge={props.onMerge}
          t={t}
        />
      )}
    </>
  );
}

interface CommitFeedbackProps {
  readonly state: CommitComposerState;
  readonly previewError: string | null;
  readonly previewId: string;
  readonly branchName: string | undefined;
  readonly outcome: GitMutationOutcome | null;
  readonly error: string | null;
  readonly onRetryPreview: () => void;
  readonly t: OptionalWidgetTranslate;
}

function CommitFeedback(props: CommitFeedbackProps): ReactNode {
  return (
    <>
      <PreviewErrorBlock
        previewError={props.state.hasStaged ? props.previewError : null}
        onRetry={props.onRetryPreview}
        t={props.t}
      />
      <CommitPolicyPreviewSlot
        id={props.previewId}
        preview={props.state.visiblePreview}
        branchName={props.branchName}
        t={props.t}
      />
      <MutationOutcome outcome={props.outcome} error={props.error} testid="git-commit-outcome" />
    </>
  );
}

interface DraftGenerationController {
  readonly busy: boolean;
  readonly error: string | null;
  readonly notice: string | null;
  readonly announcement: string | null;
  readonly generate: (() => void) | undefined;
}

interface CommitComposerController {
  readonly state: CommitComposerState;
  readonly previewFresh: boolean;
  readonly summary: string;
  readonly body: string;
  readonly hintId: string;
  readonly previewId: string;
  readonly draftGeneration: DraftGenerationController;
  readonly setSummary: (value: string) => void;
  readonly setBody: (value: string) => void;
  readonly applyDraft: (message: string) => void;
}

interface AppliedCommitDraft {
  readonly message: string;
  readonly revision: string;
}

// A snapshot of the composer state at the moment `Generate with Keiko` was clicked. A late
// draft response must not overwrite fields the user edited or describe a changed staged set while
// the generation was in flight.
interface DraftGenerationToken {
  readonly summary: string;
  readonly body: string;
  readonly revision: string;
}

interface CommitDraftFields {
  readonly summary: string;
  readonly body: string;
  readonly setSummary: (value: string) => void;
  readonly setBody: (value: string) => void;
  readonly applyDraft: (message: string) => void;
}

// Draft-specific guidance for provider failures and worktree refusals.
const DRAFT_ERROR_MESSAGE_KEYS: Readonly<Partial<Record<string, OptionalWidgetMessageKey>>> = {
  GIT_DELIVERY_COMMIT_DRAFT_TIMED_OUT: "commitComposer.error.draftTimedOut",
  GIT_DELIVERY_COMMIT_DRAFT_OUTPUT_EXHAUSTED: "commitComposer.error.draftOutputExhausted",
  GIT_DELIVERY_COMMIT_DRAFT_REPOSITORY_ROOT_REQUIRED: "commitComposer.error.draftRepositoryRoot",
  GIT_DELIVERY_COMMIT_WORKTREE_UNAVAILABLE: "commitComposer.error.draftWorktreeUnavailable",
  GIT_DELIVERY_COMMIT_WORKSPACE_AUTHORITY_REVOKED: "commitComposer.error.draftAuthorityRevoked",
  GIT_DELIVERY_COMMIT_DRAFT_PATH_DENIED: "commitComposer.error.draftPathDenied",
  GIT_DELIVERY_COMMIT_DRAFT_NO_CHANGES: "commitComposer.error.draftNoChanges",
  GIT_DELIVERY_COMMIT_DRAFT_MODEL_UNAVAILABLE: "commitComposer.error.draftModelUnavailable",
  GIT_DELIVERY_COMMIT_DRAFT_CONTEXT_TOO_LARGE: "commitComposer.error.draftContextTooLarge",
  GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT: "commitComposer.error.draftInvalidOutput",
  GIT_DELIVERY_COMMIT_DRAFT_FAILED: "commitComposer.error.draftFailed",
};

function draftGenerationErrorText(error: unknown, t: OptionalWidgetTranslate): string {
  if (error instanceof ApiError) {
    const key = DRAFT_ERROR_MESSAGE_KEYS[error.code];
    if (key !== undefined) return t(key);
    // The server's own message for a code without bespoke text is a fixed, body-free sentence.
    if (error.message.trim() !== "") return error.message;
  }
  // Any other error carries arbitrary text (a provider or runtime message): never relay it.
  return t("commitComposer.error.draftFailed");
}

function clearStaleAppliedDraft(
  appliedDraft: AppliedCommitDraft | null,
  revision: string,
  currentMessage: string,
  clear: () => void,
): AppliedCommitDraft | null {
  if (appliedDraft === null || appliedDraft.revision === revision) {
    return appliedDraft;
  }
  if (appliedDraft.message === currentMessage) {
    clear();
    reportClientDiagnostic(
      "git-client: stale generated commit draft cleared (repository-revision-changed)",
    );
  }
  return null;
}

interface ClearStaleCommitDraftInput {
  readonly appliedDraftRef: { current: AppliedCommitDraft | null };
  readonly revision: string;
  readonly summary: string;
  readonly body: string;
  readonly setSummary: (value: string) => void;
  readonly setBody: (value: string) => void;
}

function useClearStaleCommitDraft({
  appliedDraftRef,
  revision,
  summary,
  body,
  setSummary,
  setBody,
}: ClearStaleCommitDraftInput): void {
  useEffect(() => {
    appliedDraftRef.current = clearStaleAppliedDraft(
      appliedDraftRef.current,
      revision,
      composeCommitMessage(summary, body),
      () => {
        setSummary("");
        setBody("");
      },
    );
  }, [appliedDraftRef, body, revision, setBody, setSummary, summary]);
}

function useCommitDraftFields(props: CommitDraftControllerInput): CommitDraftFields {
  const [summary, setSummary] = useControlledComposerField(
    props.summaryValue,
    props.onSummaryChange,
  );
  const [body, setBody] = useControlledComposerField(props.bodyValue, props.onBodyChange);
  const appliedDraftRef = useRef<AppliedCommitDraft | null>(null);
  const draftRevision = props.revision;
  useClearStaleCommitDraft({
    appliedDraftRef,
    revision: draftRevision,
    summary,
    body,
    setSummary,
    setBody,
  });
  const applyDraft = useCallback(
    (message: string): void => {
      const draft = splitCommitMessageDraft(message);
      setSummary(draft.summary);
      setBody(draft.body);
      // Store the normalized composed message so `clearStaleAppliedDraft` compares canonical
      // forms — a raw `message` with CRLF or trailing whitespace never equals the composer's
      // own `composeCommitMessage(summary, body)`, so a stale draft would linger past a
      // preview-revision bump.
      appliedDraftRef.current = {
        message: composeCommitMessage(draft.summary, draft.body),
        revision: draftRevision,
      };
    },
    [draftRevision, setBody, setSummary],
  );
  const updateSummary = useCallback(
    (value: string): void => {
      appliedDraftRef.current = null;
      setSummary(value);
    },
    [setSummary],
  );
  const updateBody = useCallback(
    (value: string): void => {
      appliedDraftRef.current = null;
      setBody(value);
    },
    [setBody],
  );
  return { summary, body, setSummary: updateSummary, setBody: updateBody, applyDraft };
}

function tokenMatches(a: DraftGenerationToken, b: DraftGenerationToken): boolean {
  return a.summary === b.summary && a.body === b.body && a.revision === b.revision;
}

const STAGED_DRAFT_DISCARDED_MESSAGE =
  "git-client: generated commit draft discarded (staged revision changed before response)";

type DraftGenerationState = {
  readonly revision: string;
} & (
  | { readonly kind: "pending"; readonly signal: AbortSignal }
  | { readonly kind: "notice" }
  | { readonly kind: "applied" }
  | { readonly kind: "error"; readonly message: string }
);

function useDraftRequest(
  revision: string,
  readToken: () => DraftGenerationToken,
): {
  current: AbortController | null;
} {
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    return (): void => {
      if (request.current === null) return;
      request.current.abort();
      request.current = null;
      if (readToken().revision !== revision) reportClientDiagnostic(STAGED_DRAFT_DISCARDED_MESSAGE);
    };
  }, [readToken, revision]);
  return request;
}

function settleDraft(
  message: string,
  start: DraftGenerationToken,
  current: DraftGenerationToken,
  applyDraft: (message: string) => void,
): DraftGenerationState {
  if (!tokenMatches(current, start)) {
    reportClientDiagnostic(
      "git-client: generated commit draft discarded (composer edited before response)",
    );
    return { kind: "notice", revision: current.revision };
  }
  applyDraft(message);
  reportClientDiagnostic("git-client: model commit draft applied from explicit action");
  return { kind: "applied", revision: current.revision };
}

function draftGenerationFeedback(
  state: DraftGenerationState | null,
  revision: string,
  t: OptionalWidgetTranslate,
): Omit<DraftGenerationController, "generate"> {
  const idle = { busy: false, error: null, notice: null, announcement: null };
  if (state === null) return idle;
  if (state.kind === "pending") {
    // A pending draft of another repository was aborted by the switch; the new repository has
    // nothing to say about it, not even after a switch back to it. Only a same-repository
    // revision change reports changed staging.
    const sameRepository =
      repositoryOfCommitDraftRevision(state.revision) === repositoryOfCommitDraftRevision(revision);
    if (!sameRepository) return idle;
    if (state.revision !== revision)
      return { ...idle, notice: t("commitComposer.draft.stagedChanged") };
    return state.signal.aborted ? idle : { ...idle, busy: true };
  }
  if (state.revision !== revision) return idle;
  switch (state.kind) {
    case "notice":
      return { ...idle, notice: t("commitComposer.draft.editsKept") };
    case "applied":
      return { ...idle, announcement: t("commitComposer.draft.applied") };
    case "error":
      return { ...idle, error: state.message };
  }
}

function useCommitDraftGeneration(
  onGenerateDraft: CommitDraftControllerInput["onGenerateDraft"],
  applyDraft: CommitDraftFields["applyDraft"],
  readToken: () => DraftGenerationToken,
  revision: string,
  t: OptionalWidgetTranslate,
): DraftGenerationController {
  const [state, setState] = useState<DraftGenerationState | null>(null);
  // A repository switch aborts the pending draft (useDraftRequest); drop it so no later revision of
  // its repository reports changed staging for a request the switch cancelled.
  if (
    state?.kind === "pending" &&
    repositoryOfCommitDraftRevision(state.revision) !== repositoryOfCommitDraftRevision(revision)
  ) {
    setState(null);
  }
  const request = useDraftRequest(revision, readToken);
  const generate = useCallback((): void => {
    if (onGenerateDraft === undefined || request.current !== null) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const start = readToken();
    setState({ kind: "pending", revision: start.revision, signal });
    void onGenerateDraft(signal).then(
      (message) => {
        if (signal.aborted) return;
        request.current = null;
        setState(settleDraft(message, start, readToken(), applyDraft));
      },
      (error: unknown) => {
        if (signal.aborted) return;
        request.current = null;
        setState(
          tokenMatches(readToken(), start)
            ? {
                kind: "error",
                revision: start.revision,
                message: draftGenerationErrorText(error, t),
              }
            : null,
        );
      },
    );
  }, [applyDraft, onGenerateDraft, readToken, request, t]);
  return {
    ...draftGenerationFeedback(state, revision, t),
    generate: onGenerateDraft === undefined ? undefined : generate,
  };
}

function useCommitPreviewRefresh(props: CommitComposerProps, state: CommitComposerState): void {
  const onPreviewRef = useRef(props.onPreview);
  onPreviewRef.current = props.onPreview;
  useEffect(() => {
    if (!state.hasRepository || !state.hasStaged) return;
    const delay = state.subjectEmpty ? 0 : PREVIEW_DEBOUNCE_MS;
    const handle = setTimeout(() => onPreviewRef.current(state.message), delay);
    return () => clearTimeout(handle);
  }, [
    props.previewRevision,
    state.hasRepository,
    state.hasStaged,
    state.message,
    state.subjectEmpty,
  ]);
}

// A stable reader that always returns the current composer and staged-revision token, so the late
// draft check inside `useCommitDraftGeneration` compares against fresh values (a stale closure
// would compare against the values captured when generation started and always match itself).
function useDraftGenerationTokenReader(
  fields: CommitDraftFields,
  revision: string,
): () => DraftGenerationToken {
  const tokenRef = useRef<DraftGenerationToken>({
    summary: fields.summary,
    body: fields.body,
    revision,
  });
  tokenRef.current = {
    summary: fields.summary,
    body: fields.body,
    revision,
  };
  return useCallback((): DraftGenerationToken => tokenRef.current, []);
}

interface CommitDraftControllerInput {
  readonly revision: string;
  readonly summaryValue?: string | undefined;
  readonly bodyValue?: string | undefined;
  readonly onSummaryChange?: ((value: string) => void) | undefined;
  readonly onBodyChange?: ((value: string) => void) | undefined;
  readonly onGenerateDraft?: ((signal: AbortSignal) => Promise<string>) | undefined;
}

interface CommitDraftController extends CommitDraftFields {
  readonly draftGeneration: DraftGenerationController;
}

/** Keep the draft and its pending request with their repository owner across pane changes. */
export function useCommitDraftController(
  props: CommitDraftControllerInput,
  t: OptionalWidgetTranslate,
): CommitDraftController {
  const fields = useCommitDraftFields(props);
  const revision = props.revision;
  const readToken = useDraftGenerationTokenReader(fields, revision);
  const draftGeneration = useCommitDraftGeneration(
    props.onGenerateDraft,
    fields.applyDraft,
    readToken,
    revision,
    t,
  );
  return { ...fields, draftGeneration };
}

function useCommitComposerController(
  props: CommitComposerProps,
  fields: CommitDraftController,
  t: OptionalWidgetTranslate,
): CommitComposerController {
  const previewFresh =
    (props.previewRequestRevision ?? props.previewRevision) === props.previewRevision;
  const baseId = useId();
  const hintId = `${baseId}-hint`;
  const previewId = `${baseId}-preview`;
  const state = commitComposerState({
    projectId: props.projectId,
    branchName: props.branchName,
    stagedFileCount: props.stagedFileCount,
    hasConflicts: props.hasConflicts ?? false,
    operationInProgress: props.operationInProgress,
    busy: props.busy,
    stagingBusy: props.stagingBusy === true,
    preview: props.preview,
    previewDraft: props.previewDraft,
    previewFresh,
    summary: fields.summary,
    body: fields.body,
    onCreateBranch: props.onCreateBranch,
    t,
  });
  useCommitPreviewRefresh(props, state);
  return {
    state,
    previewFresh,
    summary: fields.summary,
    body: fields.body,
    hintId,
    previewId,
    draftGeneration: fields.draftGeneration,
    setSummary: fields.setSummary,
    setBody: fields.setBody,
    applyDraft: fields.applyDraft,
  };
}

function CommitComposerContents({
  props,
  controller,
  t,
}: {
  readonly props: CommitComposerProps;
  readonly controller: CommitComposerController;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  return (
    <>
      <CommitMessageFields
        state={controller.state}
        summary={controller.summary}
        branchName={props.branchName}
        hintId={controller.hintId}
        previewId={controller.previewId}
        onSummaryChange={controller.setSummary}
        onApplyDraft={controller.applyDraft}
        t={t}
      />
      <CommitEditorActions
        state={controller.state}
        body={controller.body}
        draftGeneration={controller.draftGeneration}
        layout={props.layout ?? "sidebar"}
        hintId={controller.hintId}
        summary={controller.summary}
        onBodyChange={controller.setBody}
        onCommit={props.onCommit}
        onCreateBranch={props.onCreateBranch}
        onCreatePullRequest={props.onCreatePullRequest}
        onMerge={props.onMerge}
        t={t}
      />
      <CommitFeedback
        state={controller.state}
        previewError={controller.previewFresh ? props.previewError : null}
        previewId={controller.previewId}
        branchName={props.branchName}
        outcome={props.outcome}
        error={props.error}
        onRetryPreview={() => props.onPreview(controller.state.message)}
        t={t}
      />
    </>
  );
}

export function CommitComposer(props: CommitComposerProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const controller = useCommitComposerController(props, props.draftController, t);
  return (
    <OperationInProgressContext.Provider value={props.operationInProgress}>
      <section
        style={props.layout === "workspace" ? COMMIT_WORKSPACE_PANEL_STYLE : COMMIT_PANEL_STYLE}
        aria-label={t("commitComposer.action.commit")}
      >
        <header style={COMMIT_HEADER_STYLE}>
          <h3 style={{ margin: 0, font: "inherit" }}>{t("commitComposer.action.commit")}</h3>
        </header>
        <CommitComposerContents props={props} controller={controller} t={t} />
      </section>
    </OperationInProgressContext.Provider>
  );
}

// Secondary policy preview: the change summary, optional scaffolding suggestion, soft suggestions,
// hard policy violations, and preflight checks — present but subordinate to the commit flow. All
// inputs are content-free typed codes/counts.
function CommitPolicyPreview({
  id,
  preview,
  branchName,
  t,
}: {
  readonly id: string;
  readonly preview: GitDeliveryCommitPreviewResponse;
  readonly branchName: string | undefined;
  readonly t: OptionalWidgetTranslate;
}): ReactNode {
  const blocked = !preview.messageValidation.ok || isPolicyBlock(preview);
  const { summary, intent } = preview;
  return (
    <div
      id={id}
      data-testid="git-commit-preview"
      role={blocked ? "alert" : "status"}
      aria-live={blocked ? undefined : "polite"}
      style={PREVIEW_STYLE}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <StatusPill tone={previewTone(blocked)}>
          <CheckIcon size={11} /> {previewStatusText(blocked, t)}
        </StatusPill>
        <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, color: "var(--fg)" }}>
          {commitPreviewSummaryText(summary, t)}
        </p>
      </div>
      <SuggestedPrefixLine prefix={intent.suggestedSubjectPrefix} t={t} />
      <PolicyBlockNotice preview={preview} branchName={branchName} t={t} />
      <CodeList
        label={t("commitComposer.preview.messageViolations")}
        testid="git-commit-violations"
        items={messageViolationItems(preview, t)}
      />
      <CodeList
        label={t("commitComposer.preview.qualityWarnings")}
        testid="git-commit-warnings"
        items={visibleWarnings(preview, t)}
      />
      <CodeList
        label={t("commitComposer.preview.preflightFindings")}
        testid="git-commit-findings"
        items={visiblePreflightFindings(preview, t)}
      />
    </div>
  );
}
