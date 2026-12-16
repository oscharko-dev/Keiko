"use client";
import type { ReactNode } from "react";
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
export function freshSessionReasonOnDisplay(
  snapshot:
    | Pick<CodingWorkbenchRuntimeSnapshot, "freshSessionReason" | "conversationId">
    | null
    | undefined,
  shownTaskId: string | undefined,
): CodingWorkbenchFreshSessionReason | undefined {
  if (snapshot === null || snapshot === undefined) return undefined;
  if (shownTaskId === undefined || snapshot.conversationId !== shownTaskId) return undefined;
  return snapshot.freshSessionReason;
}

/**
 * One calm notice that the context a run works from changed: it informs, names why and what stays,
 * and asks nothing of the person. Never an alert: nothing failed, the run goes on. Every such
 * notice (a fresh session, a forgotten memory) uses this one component.
 */
export function CodingRunContextNotice({ text }: { readonly text: string | undefined }): ReactNode {
  return (
    <output
      className={text === undefined ? "sr-only" : styles.cmpRunContextNotice}
      aria-live="polite"
      aria-atomic="true"
    >
      {text === undefined ? null : (
        <>
          <InfoIcon />
          <span className={styles.cmpRunContextNoticeText}>{text}</span>
        </>
      )}
    </output>
  );
}

/** The run's fresh-session notice, when the server reported one for it. */
export function FreshSessionNotice({
  reason,
}: {
  readonly reason: CodingWorkbenchFreshSessionReason | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const key = freshSessionNoticeKey(reason);
  return <CodingRunContextNotice text={key === undefined ? undefined : t(key)} />;
}
