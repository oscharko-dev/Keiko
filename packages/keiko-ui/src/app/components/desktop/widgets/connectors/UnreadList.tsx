"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useFocusHandOver } from "../../useFocusHandOver";
import { useReadAfterFailure } from "../../useReadAfterFailure";
import { ConnectorMessage } from "./ConnectorMessage";
import { Button } from "../shared/Button";
import styles from "./connectors.module.css";

/** What a pod section shows about a list that could not be read. */
export interface UnreadListState {
  readonly failed: boolean;
  /** Read again after a failure: Retry stays in place, inert, until the list has settled. */
  readonly reading: boolean;
  /** A failure was shown, so the overview's group stays to say what the next read found. */
  readonly spoke: boolean;
}

/** `failed` counts only while nothing is being read. */
export function useUnreadList(list: {
  readonly loading: boolean;
  readonly failed: boolean;
}): UnreadListState {
  const failed = list.failed && !list.loading;
  const reading = useReadAfterFailure({ loading: list.loading, failed });
  const [spoke, setSpoke] = useState(false);
  if (failed && !spoke) setSpoke(true);
  return { failed, reading, spoke };
}

/**
 * What a pod section tells the overview: how many pods it shows, or why it cannot say yet. A list
 * that is `reading` for the first time is hidden in the overview, so the overview says that it
 * loads; a `failed` one speaks in its own group, also while Retry reads it again. An empty list
 * being checked again keeps the visible empty state while the spoken total waits.
 */
export type PodCount = number | "reading" | "failed" | "refreshing-empty";

/** Reports the section's pod count. An empty total needs a finished, successful read. */
export function useReportedPodCount({
  shown,
  read,
  unread,
  onPodCount,
}: {
  readonly shown: number;
  /** The read of the pod list itself. */
  readonly read: { readonly loading: boolean; readonly failed: boolean };
  readonly unread: UnreadListState;
  readonly onPodCount: ((count: PodCount) => void) | undefined;
}): void {
  // A refresh keeps what the last finished read said, so a known empty list does not flicker.
  const [known, setKnown] = useState(false);
  if (!read.loading && known === read.failed) setKnown(!read.failed);
  const pending: PodCount = unread.failed || unread.reading ? "failed" : "reading";
  const knownEmpty: PodCount = read.loading ? "refreshing-empty" : 0;
  const emptyCount = known ? knownEmpty : pending;
  const count: PodCount = shown > 0 ? shown : emptyCount;
  useEffect(() => {
    onPodCount?.(count);
  }, [count, onPodCount]);
}

/** A list that could not be read: why, or that it is being read again, and the read again. */
export function UnreadList({
  failure,
  reading,
  focusPanel,
  onRetry,
}: {
  readonly failure: string;
  readonly reading: boolean;
  readonly focusPanel: () => void;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  // Retry leaves once the list was read: the panel takes the focus it held.
  const retry = useFocusHandOver(focusPanel);
  return (
    <div className={`acx-actions ${styles.cmpPodUnread}`}>
      {reading ? (
        <output>{t("githubPods.loading")}</output>
      ) : (
        <ConnectorMessage tone="danger">{failure}</ConnectorMessage>
      )}
      <Button
        ref={retry}
        variant="ghost"
        aria-disabled={reading || undefined}
        onClick={reading ? undefined : onRetry}
      >
        {t("githubPods.retry")}
      </Button>
    </div>
  );
}
