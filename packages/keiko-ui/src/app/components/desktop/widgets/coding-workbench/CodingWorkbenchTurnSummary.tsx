"use client";

import { useId, type ReactNode } from "react";
import type {
  CodingWorkbenchRuntimeGitOutcome,
  CodingWorkbenchRuntimeRevertState,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { Button } from "../shared/Button";
import { formatRunDuration } from "./codingWorkbenchRunFacts";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type { MissedStep } from "./codingWorkbenchMissedSteps";
import type { TurnFacts } from "./codingWorkbenchTurnFacts";
import {
  CodingWorkbenchTurnFiles,
  LineCounts,
  type TurnChanges,
  type TurnFileList,
} from "./CodingWorkbenchTurnFiles";
import {
  CodingWorkbenchTurnLines,
  DraftButton,
  linesOfferDraft,
  type TurnDrafts,
} from "./CodingWorkbenchTurnLines";
import { CodingWorkbenchTurnGit } from "./CodingWorkbenchTurnGit";
import styles from "./CodingWorkbenchTurnSummary.module.css";

export interface TurnSummaryProps {
  readonly facts: TurnFacts;
  readonly missed: readonly MissedStep[];
  /** The person, or Keiko's own shutdown, ended the run before the request was done. */
  readonly stopped: boolean;
  readonly list: TurnFileList;
  readonly revert: CodingWorkbenchRuntimeRevertState | null;
  /** What Git holds after the turn; `null` where there is no Git or nothing to state. */
  readonly git?: CodingWorkbenchRuntimeGitOutcome | null;
  readonly changes: TurnChanges;
  /** Opens the review, on one file when its row was chosen. */
  readonly onReview: (path?: string) => void;
  /** There are changes to commit, and the checkout is the one on screen. */
  readonly canPrepareCommit: boolean;
  /** Writes a request into the message field; absent while the checkout takes none. */
  readonly onDraft: ((request: string) => void) | undefined;
  readonly onOpenGit: (() => void) | undefined;
  /** The message field holds text of the person's own, so no request can be drafted into it. */
  readonly draftBlocked: boolean;
  /** The run worked in the person's own checkout: its commit is prepared in the Git window. */
  readonly commitOpensGit: boolean;
  /** The undo of the last request, quiet at the end of the actions. */
  readonly undo: ReactNode;
}

function cardTitle({ kind, count }: TurnFileList, t: CodingWorkbenchTranslate): string {
  if (kind === "undone") return t("codingWorkbench.turnSummary.undone");
  if (kind === "none") return t("codingWorkbench.turnSummary.title");
  const key = kind === "open" ? "open" : "files";
  return count === 1
    ? t(`codingWorkbench.turnSummary.${key}.one`)
    : t(`codingWorkbench.turnSummary.${key}`, { count });
}

function TurnHeader({
  list,
  revert,
  durationMs,
  stopped,
}: Pick<TurnSummaryProps, "list" | "revert" | "stopped"> & {
  readonly durationMs: number | null;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const duration = durationMs === null ? undefined : formatRunDuration(durationMs, t);
  return (
    <header className={styles.cmpTurnHeader}>
      <h3>{cardTitle(list, t)}</h3>
      {revert === null || list.kind !== "request" ? null : (
        <LineCounts additions={revert.additions} deletions={revert.deletions} />
      )}
      {duration === undefined ? null : (
        <span className={styles.cmpTurnDuration}>
          {stopped ? t("codingWorkbench.turnSummary.stoppedAfter", { duration }) : duration}
        </span>
      )}
    </header>
  );
}

/**
 * The request that repairs what the run ended on: it comes before reviewing a broken result. After
 * an undo there is nothing to repair; restoring the changes is the way on.
 */
function repairRequest(
  { failure, checks }: TurnFacts,
  undone: boolean,
  t: CodingWorkbenchTranslate,
): { readonly label: string; readonly request: string } | undefined {
  if (undone) return undefined;
  if (failure !== undefined)
    return {
      label: t("codingWorkbench.turnSummary.retry"),
      request: t("codingWorkbench.turnSummary.retryPrompt.run"),
    };
  return checks.some(({ failed }) => failed > 0)
    ? {
        label: t("codingWorkbench.turnSummary.fix"),
        request: t("codingWorkbench.turnSummary.fixPrompt"),
      }
    : undefined;
}

function PrepareCommit({
  canPrepareCommit,
  commitOpensGit,
  onOpenGit,
  drafts,
}: Pick<TurnSummaryProps, "canPrepareCommit" | "commitOpensGit" | "onOpenGit"> & {
  readonly drafts: TurnDrafts | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (!canPrepareCommit) return null;
  const label = t("codingWorkbench.turnSummary.prepareCommit");
  if (commitOpensGit)
    return onOpenGit === undefined ? null : <Button onClick={onOpenGit}>{label}</Button>;
  return drafts === undefined ? null : (
    <DraftButton drafts={drafts} request={t("codingWorkbench.turnSummary.prepareCommitPrompt")}>
      {label}
    </DraftButton>
  );
}

/** One filled button, the next step; the others stay beside it, and the undo ends the row. */
function TurnActions({
  facts,
  undone,
  changes,
  onReview,
  drafts,
  undo,
  ...commit
}: Pick<
  TurnSummaryProps,
  "facts" | "changes" | "onReview" | "canPrepareCommit" | "commitOpensGit" | "onOpenGit" | "undo"
> & {
  readonly undone: boolean;
  readonly drafts: TurnDrafts | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const repair = drafts === undefined ? undefined : repairRequest(facts, undone, t);
  const reviewable = changes.status === "ready" && changes.files.length > 0;
  return (
    <div className={styles.cmpTurnActions}>
      {repair === undefined || drafts === undefined ? null : (
        <DraftButton variant="primary" drafts={drafts} request={repair.request}>
          {repair.label}
        </DraftButton>
      )}
      {reviewable ? (
        <Button
          variant={repair === undefined && !undone ? "primary" : "default"}
          onClick={() => {
            onReview();
          }}
        >
          {t("codingWorkbench.turnSummary.review")}
        </Button>
      ) : null}
      <PrepareCommit {...commit} drafts={drafts} />
      {undo}
    </div>
  );
}

/** Whether the card shows an action that would write into the message field. */
function offersDraft(
  { facts, missed, canPrepareCommit, commitOpensGit }: TurnSummaryProps,
  undone: boolean,
): boolean {
  if (canPrepareCommit && !commitOpensGit) return true;
  if (undone) return false;
  return (
    facts.failure !== undefined ||
    facts.checks.some(({ failed }) => failed > 0) ||
    linesOfferDraft(missed, facts.checks)
  );
}

/**
 * How the request ended: what changed, what was checked, what did not happen, and the one next step
 * (design-system/coding-workbench-frame.html#turn).
 */
export function CodingWorkbenchTurnSummary(props: TurnSummaryProps): ReactNode {
  const { facts, missed, stopped, list, revert, changes, onReview, onDraft, onOpenGit } = props;
  const t = useCodingWorkbenchTranslate();
  const blockedId = useId();
  const undone = list.kind === "undone";
  // The files a passed check vouched for are gone after an undo.
  const checks = facts.checks.filter(({ failed, unchecked }) => !undone || failed + unchecked > 0);
  const drafts: TurnDrafts | undefined =
    onDraft === undefined
      ? undefined
      : { insert: onDraft, blockedId: props.draftBlocked ? blockedId : undefined };
  return (
    <section className={styles.cmpTurnSummary} aria-label={t("codingWorkbench.turnSummary.title")}>
      <TurnHeader list={list} revert={revert} durationMs={facts.durationMs} stopped={stopped} />
      <CodingWorkbenchTurnFiles list={list} changes={changes} onOpen={onReview} />
      <CodingWorkbenchTurnGit
        git={props.git}
        commitMissed={missed.some(({ step }) => step === "commit")}
        countsOpen={list.kind === "open"}
      />
      <CodingWorkbenchTurnLines
        failure={facts.failure}
        missed={missed}
        checks={checks}
        drafts={undone ? undefined : drafts}
        onOpenGit={undone ? undefined : onOpenGit}
      />
      <TurnActions
        facts={facts}
        undone={undone}
        changes={changes}
        onReview={onReview}
        canPrepareCommit={props.canPrepareCommit}
        commitOpensGit={props.commitOpensGit}
        onOpenGit={onOpenGit}
        drafts={drafts}
        undo={props.undo}
      />
      {drafts?.blockedId !== undefined && offersDraft(props, undone) ? (
        <p id={blockedId} className={styles.cmpTurnHint}>
          {t("codingWorkbench.turnSummary.draftBlocked")}
        </p>
      ) : null}
    </section>
  );
}
