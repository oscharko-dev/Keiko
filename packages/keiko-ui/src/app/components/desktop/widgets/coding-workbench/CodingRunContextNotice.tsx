"use client";
import type { ReactNode, Ref } from "react";
import type {
  CodingWorkbenchFreshSessionReason,
  CodingWorkbenchRuntimeSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { Icons } from "../../Icons";
import styles from "./CodingHistory.module.css";
import statusStyles from "./CodingWorkbenchRunStatus.module.css";

const InfoIcon = Icons.info;

type NoticeKey = Parameters<CodingWorkbenchTranslate>[0];

const FRESH_SESSION_KEYS = {
  "previous-session-not-kept": "codingWorkbench.runContext.freshSession.previous-session-not-kept",
  "wake-predecessor-fenced": "codingWorkbench.runContext.freshSession.wake-predecessor-fenced",
  "runtime-changed": "codingWorkbench.runContext.freshSession.runtime-changed",
  "workspace-changed": "codingWorkbench.runContext.freshSession.workspace-changed",
  "previous-session-unusable": "codingWorkbench.runContext.freshSession.previous-session-unusable",
  "memory-changed": "codingWorkbench.runContext.freshSession.memory-changed",
  "model-keeps-no-history": "codingWorkbench.runContext.freshSession.model-keeps-no-history",
} as const satisfies Record<CodingWorkbenchFreshSessionReason, NoticeKey>;

/** The sentence that says why the run started a fresh session, or none when it continued. */
export function freshSessionNoticeKey(
  reason: CodingWorkbenchFreshSessionReason | undefined,
): NoticeKey | undefined {
  return reason === undefined ? undefined : FRESH_SESSION_KEYS[reason];
}

/**
 * The fresh-session reason of the run on display: only the run of the task the Workbench shows
 * speaks about that task's session, never a run of another task.
 */
type FreshSessionNoticeFields = Pick<
  CodingWorkbenchRuntimeSnapshot,
  "freshSessionReason" | "freshSessionHistoryDispatched"
>;

export function freshSessionNoticeOnDisplay(
  snapshot:
    | (FreshSessionNoticeFields & Pick<CodingWorkbenchRuntimeSnapshot, "conversationId">)
    | null
    | undefined,
  shownTaskId: string | undefined,
): FreshSessionNoticeFields | undefined {
  if (snapshot?.freshSessionReason === undefined) return undefined;
  if (shownTaskId === undefined || snapshot.conversationId !== shownTaskId) return undefined;
  return {
    freshSessionReason: snapshot.freshSessionReason,
    freshSessionHistoryDispatched: snapshot.freshSessionHistoryDispatched,
  };
}

/**
 * One calm notice that the context a run works from changed: it informs, names why and what stays,
 * and asks nothing of the person. Never an alert: nothing failed, the run goes on. Every such
 * notice (a fresh session, a forgotten memory) uses this one component.
 */
function ContextNoticeContent({ text }: { readonly text: string }): ReactNode {
  return (
    <>
      <InfoIcon />
      <span className={styles.cmpRunContextNoticeText}>{text}</span>
    </>
  );
}

export function CodingRunContextNotice({
  text,
  announcementOnly = false,
}: {
  readonly text: string | undefined;
  readonly announcementOnly?: boolean;
}): ReactNode {
  const hidden = announcementOnly || text === undefined;
  return (
    <output
      className={hidden ? "sr-only" : styles.cmpRunContextNotice}
      aria-live="polite"
      aria-atomic="true"
    >
      {hidden ? text : <ContextNoticeContent text={text} />}
    </output>
  );
}

/** Use the same receipt-based wording for the standing announcer and the transcript explanation. */
export function FreshSessionNotice({
  reason,
  historyDispatched,
  transcript,
}: {
  readonly reason: CodingWorkbenchFreshSessionReason | undefined;
  readonly historyDispatched?: true | undefined;
  readonly transcript?: {
    readonly id: string;
    readonly noticeRef: Ref<HTMLParagraphElement>;
  };
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const key = freshSessionNoticeKey(reason);
  const history =
    historyDispatched === true
      ? "codingWorkbench.runContext.freshSession.historyDispatched"
      : "codingWorkbench.runContext.freshSession.historyAvailable";
  const text =
    key === undefined
      ? undefined
      : [t(key), t(history), t("codingWorkbench.runContext.freshSession.workspaceKept")].join(" ");
  if (transcript === undefined) return <CodingRunContextNotice text={text} announcementOnly />;
  return text === undefined ? null : (
    <p
      id={transcript.id}
      ref={transcript.noticeRef}
      tabIndex={-1}
      aria-live="off"
      className={styles.cmpRunContextNotice}
    >
      <ContextNoticeContent text={text} />
    </p>
  );
}

/** A short reason beside the composer with a keyboard-reachable jump to the full explanation. */
export function FreshSessionJump({
  reason,
  noticeId,
  onJump,
}: {
  readonly reason: CodingWorkbenchFreshSessionReason | undefined;
  readonly noticeId: string;
  readonly onJump: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return reason === undefined ? null : (
    <button
      type="button"
      className={styles.cmpFreshSessionJump}
      aria-controls={noticeId}
      onClick={onJump}
    >
      {t(`codingWorkbench.runContext.freshSessionShort.${reason}`)}
    </button>
  );
}

export function IncompleteRestorationNotice(): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <p
      role="alert"
      className={statusStyles.cmpRunStatusNote}
      data-testid="coding-runtime-rollback-incomplete"
    >
      {t("codingWorkbench.activity.editRefusal.EDIT_ROLLBACK_INCOMPLETE")}
    </p>
  );
}
