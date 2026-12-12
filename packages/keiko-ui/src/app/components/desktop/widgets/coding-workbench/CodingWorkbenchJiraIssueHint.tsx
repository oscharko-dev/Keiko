"use client";

import type { ReactNode } from "react";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";

import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { JiraIssueSuggestion } from "./jiraIssueReference";
import styles from "./CodingWorkbenchIssueIntake.module.css";
import workbenchStyles from "./CodingWorkbenchWindow.module.css";

/**
 * Offers the Jira Pod that can read the issue the task names. Choosing it only selects the Pod for
 * the next start, exactly as the connector menu does; the server still decides what the run may
 * read, and nothing starts until the person starts the task.
 */
export function CodingWorkbenchJiraIssueHint({
  suggestion,
  onChoose,
}: {
  readonly suggestion: JiraIssueSuggestion | undefined;
  readonly onChoose: (podId: string) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (suggestion === undefined) return null;
  const { key, pod, fromLink } = suggestion;
  return (
    <div className={styles["cmp-issue-actions"]} data-testid="coding-workbench-jira-issue-hint">
      <p className={styles["cmp-issue-hint"]} role="status">
        {t("codingWorkbench.jiraIssue.hint", { key, pod: pod.name })}
      </p>
      <button
        type="button"
        className={workbenchStyles.button}
        onClick={() => {
          onChoose(pod.id);
          reportCodingWorkbenchInteraction({ interaction: "jira-issue-pod-chosen", fromLink });
        }}
      >
        {t("codingWorkbench.jiraIssue.use")}
      </button>
    </div>
  );
}
