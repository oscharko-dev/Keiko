"use client";

import { useState, type ReactNode } from "react";
import type { AvailableCodingSafeActivityFeed } from "@oscharko-dev/keiko-contracts";

import { Icons } from "../../Icons";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchWindow.module.css";

/**
 * The identities of the rows a feed shows: its messages and its tool calls. A count could not tell
 * an arrival from the eviction of an old turn in the same update; identities can.
 */
export function feedRowKeys(feed: AvailableCodingSafeActivityFeed | null): readonly string[] {
  const keys: string[] = [];
  for (const turn of feed?.turns ?? []) {
    for (const message of turn.messages) keys.push(`message:${message.messageId}`);
    for (const tool of turn.tools) keys.push(`tool:${tool.callId}`);
  }
  return keys;
}

/**
 * The way back to the newest activity once the reader scrolled up and the stream stopped following
 * it, with the number of rows that arrived since, however many old rows the feed let go meanwhile. It sits at the stream's lower edge; its own text
 * stays out of the log's announcements, so a growing count never interrupts a screen reader.
 */
function jumpLabel(fresh: number, t: CodingWorkbenchTranslate): string {
  if (fresh === 0) return t("codingWorkbench.stream.jumpToLatest");
  if (fresh === 1) return t("codingWorkbench.stream.jumpToLatestNew.one");
  return t("codingWorkbench.stream.jumpToLatestNew", { count: fresh });
}

const LatestMark = Icons.chevron;

export function JumpToLatest({
  paused,
  rowKeys,
  onJump,
  t,
}: {
  readonly paused: boolean;
  readonly rowKeys: readonly string[];
  readonly onJump: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  // The rows shown when following paused, kept as derived state so a resume forgets them.
  const [since, setSince] = useState<ReadonlySet<string> | null>(null);
  if (paused && since === null) setSince(new Set(rowKeys));
  if (!paused && since !== null) setSince(null);
  if (!paused || since === null) return null;
  const fresh = rowKeys.reduce((count, rowKey) => (since.has(rowKey) ? count : count + 1), 0);
  return (
    <div className={styles.cmpJumpToLatest} aria-live="off">
      <button type="button" className={styles.button} onClick={onJump}>
        <LatestMark size={16} aria-hidden="true" />
        {jumpLabel(fresh, t)}
      </button>
    </div>
  );
}
