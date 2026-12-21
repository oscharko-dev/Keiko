"use client";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { useEffect, useState, type ReactNode } from "react";
import type { CodingWorkbenchRuntimeStateName } from "@oscharko-dev/keiko-contracts";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { runCanAwaitDecision } from "./codingWorkbenchRunFacts";
import styles from "./CodingWorkbenchProgress.module.css";

type CodingProgressState = "working" | "approval" | "question" | "paused" | "ready";

function codingProgressState(
  state: CodingWorkbenchRuntimeStateName | undefined,
  review: boolean,
  questions: number,
): CodingProgressState {
  if (!runCanAwaitDecision(state)) return runtimeProgressState(state);
  if (review || state === "awaiting-approval") return "approval";
  if (questions > 0) return "question";
  return runtimeProgressState(state);
}

function runtimeProgressState(
  state: CodingWorkbenchRuntimeStateName | undefined,
): CodingProgressState {
  if (state === "paused") return "paused";
  return state === "running" || state === "starting" || state === "stopping" ? "working" : "ready";
}

function focusDecision(id: string): void {
  const heading = document.getElementById(id);
  heading?.scrollIntoView({ block: "start" });
  heading?.focus({ preventScroll: true });
  reportCodingWorkbenchInteraction({ interaction: "pending-decision-focused" });
}

function progressDecisionId(status: CodingProgressState, review: boolean): string {
  if (review) return "changeset-review-title";
  return status === "question" ? "coding-workbench-question-prompt" : "permission-title";
}

function useDecisionInViewport(
  id: string,
  active: boolean,
  decisionKey: string | undefined,
): boolean {
  const [visible, setVisible] = useState<string | null>(null);
  useEffect(() => {
    const heading = active ? document.getElementById(id) : null;
    if (heading === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        setVisible(entry?.intersectionRatio === 1 ? id : null);
      },
      { threshold: 1 },
    );
    observer.observe(heading);
    return (): void => observer.disconnect();
  }, [active, decisionKey, id]);
  return active && visible === id;
}

export function CodingWorkbenchProgress({
  state,
  review,
  questions,
  starting,
  decisionKey,
}: {
  readonly state: CodingWorkbenchRuntimeStateName | undefined;
  readonly review: boolean;
  readonly questions: number;
  readonly starting: boolean;
  readonly decisionKey?: string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const wid = useWorkbenchDomId();
  const status = codingProgressState(starting ? "starting" : state, review, questions);
  // The decision of this Workbench, never the same-named one of another open Workbench (#4681).
  const decisionId = wid(progressDecisionId(status, review));
  const pending = status === "approval" || status === "question";
  const visible = useDecisionInViewport(decisionId, pending, decisionKey);
  useEffect(() => {
    reportCodingWorkbenchInteraction({ interaction: "progress-state", progressState: status });
  }, [status]);
  // #4586: the run status line above states the run's state, the decision included, and carries
  // the one working indicator; this adds only the way to an open decision further up the stream.
  if (!pending || visible) return null;
  return (
    <button
      type="button"
      className={styles.cmpAction}
      data-status={status}
      onClick={() => focusDecision(decisionId)}
    >
      {t(
        status === "question"
          ? "codingWorkbench.progress.answer"
          : "codingWorkbench.progress.review",
      )}
    </button>
  );
}
