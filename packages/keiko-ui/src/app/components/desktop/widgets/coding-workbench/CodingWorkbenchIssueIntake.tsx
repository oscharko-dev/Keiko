"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useGitHubIssueReaderAuthorization } from "../../hooks/useGitHubIssueReaderAuthorization";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { issueIntakeNoticeTones, workbenchNoticeMarks } from "./codingWorkbenchNotice";
import type { IssueIntakeState } from "./useCodingWorkbenchIssueIntake";
import styles from "./CodingWorkbenchIssueIntake.module.css";
import noticeStyles from "./CodingWorkbenchNotice.module.css";
import workbenchStyles from "./CodingWorkbenchWindow.module.css";

const ALERT_ID = "coding-workbench-issue-failure";
const ISSUE_GRANT_NOTICE_TONES = {
  conflict: "warning",
  "unknown-repository": "hint",
  hydrate: "error",
  persist: "error",
} as const;

export function CodingWorkbenchIssueIntake({
  state,
  onCancel,
  onRetry,
  repositoryPath,
}: {
  readonly state: IssueIntakeState;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly repositoryPath: string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (state.kind === "empty") return null;
  if (state.kind === "loading")
    return (
      <div className={styles["cmp-issue-actions"]}>
        <output>{t("codingWorkbench.issue.resolving")}</output>
        <button type="button" className={workbenchStyles.button} onClick={onCancel}>
          {t("codingWorkbench.issue.cancel")}
        </button>
      </div>
    );
  return <IssueIntakeFailure state={state} onRetry={onRetry} repositoryPath={repositoryPath} />;
}

function IssueIntakeFailure({
  state,
  onRetry,
  repositoryPath,
}: {
  readonly state: Extract<IssueIntakeState, { readonly kind: "failed" }>;
  readonly onRetry: () => void;
  readonly repositoryPath: string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  // Several Workbenches can be open at once, each with its own focused notice.
  const alertId = useWorkbenchDomId()(ALERT_ID);
  const alert = useRef<HTMLOutputElement>(null);
  useEffect(() => alert.current?.focus(), [state]);
  const tone = issueIntakeNoticeTones[state.failure];
  const Mark = workbenchNoticeMarks[tone];
  return (
    <div className={styles["cmp-issue-feedback"]}>
      <output
        id={alertId}
        ref={alert}
        role={tone === "error" ? "alert" : undefined}
        tabIndex={-1}
        className={`${noticeStyles.cmpNotice} ${styles["cmp-issue-alert"]}`}
        data-tone={tone}
        data-failure={state.failure}
        data-testid="coding-workbench-issue-alert"
      >
        <Mark size={16} aria-hidden="true" />
        <span>
          {t(`codingWorkbench.issue.error.${state.failure}`)}
          <IssueSupportId correlationId={state.correlationId} />
        </span>
      </output>
      <button type="button" className={workbenchStyles.button} onClick={onRetry}>
        {t("codingWorkbench.issue.retry")}
      </button>
      {state.failure === "auth-required" ? (
        <GitHubIssueAccessGrant repositoryPath={repositoryPath} alertId={alertId} />
      ) : null}
    </div>
  );
}

function IssueSupportId({
  correlationId,
}: {
  readonly correlationId: string | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return correlationId === undefined ? null : (
    <span className={styles["cmp-issue-support"]}>
      {t("codingWorkbench.issue.supportId", { correlationId })}
    </span>
  );
}

function IssueGrantError({
  failure,
}: {
  readonly failure: keyof typeof ISSUE_GRANT_NOTICE_TONES;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const tone = ISSUE_GRANT_NOTICE_TONES[failure];
  const Mark = workbenchNoticeMarks[tone];
  return (
    <output
      className={`${noticeStyles.cmpNotice} ${styles["cmp-issue-alert"]}`}
      data-tone={tone}
      role={tone === "error" ? "alert" : undefined}
      data-testid="coding-workbench-issue-grant-error"
    >
      <Mark size={16} aria-hidden="true" />
      {t(`codingWorkbench.githubAccess.error.${failure}`)}
    </output>
  );
}

function GitHubIssueAccessGrant({
  repositoryPath,
  alertId,
}: {
  readonly repositoryPath: string;
  readonly alertId: string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const path = repositoryPath.trim();
  const grant = useGitHubIssueReaderAuthorization(path === "" ? null : path);
  if (path === "" || grant.authorized) return null;
  return (
    <div className={styles["cmp-issue-actions"]} data-testid="coding-workbench-issue-grant">
      <button
        type="button"
        className={workbenchStyles.button}
        disabled={grant.pending}
        aria-describedby={alertId}
        onClick={() => grant.change(true)}
      >
        {t("codingWorkbench.issue.enableAccess")}
      </button>
      {grant.error === null ? null : <IssueGrantError failure={grant.error} />}
    </div>
  );
}
