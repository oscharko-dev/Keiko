"use client";

import { useState, type ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useFocusHandOver } from "../../useFocusHandOver";
import { useReadAfterFailure } from "../../useReadAfterFailure";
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
      {reading ? <output>{t("githubPods.loading")}</output> : <p role="alert">{failure}</p>}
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
