"use client";

import type { ReactNode } from "react";
import {
  liveCodingSessionSentenceKey,
  type LiveCodingSessionMemoryHold,
  type LiveCodingSessionSentenceKey,
} from "@/lib/live-coding-session";
import styles from "./MemoryDeletionStatus.module.css";

/** The class of the warning paragraph, for a surface that renders the sentence itself. */
export const LIVE_CODING_SESSION_WARNING_CLASS = styles.cmpWarning ?? "";

/**
 * The conditional warning after a confirmed deletion, shared by Chat and the Memory window
 * (#4698 review): a running Coding task that holds, or may hold, the deleted text can still use it
 * in its next model requests until its run ends, and the person can stop that task. It stands in
 * its own paragraph after the storage confirmation, in body text that follows the reader's size.
 */
export function LiveCodingSessionWarning({
  hold,
  many = false,
  translate,
}: {
  readonly hold: LiveCodingSessionMemoryHold | undefined;
  readonly many?: boolean;
  readonly translate: (key: LiveCodingSessionSentenceKey) => string;
}): ReactNode {
  const key = liveCodingSessionSentenceKey(hold, many);
  return key === undefined ? null : <p className={styles.cmpWarning}>{translate(key)}</p>;
}
