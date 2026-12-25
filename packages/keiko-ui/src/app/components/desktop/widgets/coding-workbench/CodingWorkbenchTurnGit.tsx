"use client";

import type { ReactNode } from "react";
import type { CodingWorkbenchRuntimeGitOutcome } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchTurnSummary.module.css";

/** A turn that committed or wrote nothing gets no line; what Git could not say is always said. */
export function turnGitLineShown(
  git: CodingWorkbenchRuntimeGitOutcome | null | undefined,
): boolean {
  if (git === null || git === undefined) return false;
  return git.state !== "read" || git.changed;
}

/** Git's own answer, as a plain fact: what was committed and what is still uncommitted. */
export function CodingWorkbenchTurnGit({
  git,
  commitMissed,
  countsOpen,
}: {
  readonly git: CodingWorkbenchRuntimeGitOutcome | null | undefined;
  /** The card already names the commit that did not happen, with its reason. */
  readonly commitMissed: boolean;
  /** The card already lists and counts the open changes. */
  readonly countsOpen: boolean;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (!git || !turnGitLineShown(git)) return null;
  if (git.state === "unreadable")
    return <p className={styles.cmpTurnGit}>{t("codingWorkbench.turnSummary.git.unreadable")}</p>;
  const { commit } = git;
  const parts = [
    ...(commit === undefined && commitMissed ? [] : [commitText(commit, t)]),
    ...(countsOpen ? [] : uncommittedText(git, t)),
  ];
  if (parts.length === 0) return null;
  return <p className={styles.cmpTurnGit}>{parts.join(" · ")}</p>;
}

function commitText(
  commit: { readonly sha: string; readonly branch?: string } | undefined,
  t: CodingWorkbenchTranslate,
): string {
  if (commit === undefined) return t("codingWorkbench.turnSummary.git.noCommit");
  const { sha, branch } = commit;
  return branch === undefined
    ? t("codingWorkbench.turnSummary.git.commit", { sha })
    : t("codingWorkbench.turnSummary.git.commitOnBranch", { sha, branch });
}

function uncommittedText(
  git: Exclude<CodingWorkbenchRuntimeGitOutcome, { readonly state: "unreadable" }>,
  t: CodingWorkbenchTranslate,
): readonly string[] {
  if (git.state === "uncounted") return [t("codingWorkbench.turnSummary.git.uncounted")];
  const { uncommittedCount: count, uncommittedBeforeCount: before } = git;
  if (count === 0) return [];
  const files =
    count === 1
      ? t("codingWorkbench.turnSummary.git.uncommitted.one")
      : t("codingWorkbench.turnSummary.git.uncommitted", { count });
  return before === 0
    ? [files]
    : [`${files}, ${t("codingWorkbench.turnSummary.git.uncommittedBefore", { count: before })}`];
}
