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
  locked,
  onChoose,
}: {
  readonly suggestion: JiraIssueSuggestion | undefined;
  /** The start's configuration holds still, as the connector menu does: choosing is unavailable. */
  readonly locked: boolean;
  readonly onChoose: (podId: string) => boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (suggestion === undefined) return null;
  const { key, pod } = suggestion;
  return (
    <div className={styles["cmp-issue-actions"]} data-testid="coding-workbench-jira-issue-hint">
      <output className={styles["cmp-issue-hint"]}>
        {t("codingWorkbench.jiraIssue.hint", { key, pod: pod.name })}
      </output>
      <button
        type="button"
        className={workbenchStyles.button}
        disabled={locked}
        onClick={() => {
          if (onChoose(pod.id)) {
            reportCodingWorkbenchInteraction({ interaction: "jira-issue-pod-chosen" });
          }
        }}
      >
        {t("codingWorkbench.jiraIssue.use")}
      </button>
    </div>
  );
}
