"use client";

import { useState, type KeyboardEvent, type ReactNode } from "react";
import type { AvailableCodingSafeActivityFeed } from "@oscharko-dev/keiko-contracts";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { ViewerDialog } from "../../modals/ViewerDialog";
import { Button } from "../shared/Button";
import { isReadOnlyWorkspaceTool } from "./codingWorkbenchChangesSignal";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchTranscriptFind.module.css";

function isStopShortcut(event: KeyboardEvent<HTMLDivElement>, composerId: string): boolean {
  const { target } = event;
  return (
    event.key === "Escape" &&
    !event.defaultPrevented &&
    !event.repeat &&
    !event.nativeEvent.isComposing &&
    target instanceof HTMLElement &&
    event.currentTarget.contains(target) &&
    !target.closest("section[data-state]")?.querySelector("dialog[open]") &&
    (target.id === composerId || target.matches('[role="log"]'))
  );
}

export function useWorkbenchStopShortcut({
  runId,
  feed,
  onStop,
}: {
  readonly runId: string | undefined;
  readonly feed: AvailableCodingSafeActivityFeed | null;
  readonly onStop: () => void;
}): {
  readonly confirmation: ReactNode;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
} {
  const composerId = useWorkbenchDomId()("coding-workbench-task-intent");
  const [confirming, setConfirming] = useState<string | undefined>();
  const close = (): void => setConfirming(undefined);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (runId === undefined || !isStopShortcut(event, composerId)) return;
    event.preventDefault();
    // A subagent, a Git call, a check or a connected tool can write as well as the editor and the
    // shell can, and a tool added later is not known at all: only a known reader stops unasked.
    const couldBeWriting =
      feed?.runId !== runId ||
      feed.turns
        .at(-1)
        ?.tools.some((tool) => tool.state === "running" && !isReadOnlyWorkspaceTool(tool.tool));
    if (couldBeWriting) setConfirming(runId);
    else onStop();
  };
  const confirmation =
    runId !== undefined && confirming === runId ? (
      <StopConfirmation
        stop={() => {
          close();
          onStop();
        }}
        cancel={close}
      />
    ) : null;
  return { confirmation, onKeyDown };
}

function StopConfirmation({
  stop,
  cancel,
}: {
  readonly stop: () => void;
  readonly cancel: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <ViewerDialog
      title={t("codingWorkbench.controls.stop")}
      closeLabel={t("codingWorkbench.shortcuts.cancelStop")}
      onClose={cancel}
      compact
    >
      <div className={styles.cmpStopConfirmation}>
        <p>{t("codingWorkbench.shortcuts.confirmStop")}</p>
        <Button onClick={cancel}>{t("codingWorkbench.shortcuts.cancelStop")}</Button>
        <Button variant="primary" onClick={stop}>
          {t("codingWorkbench.controls.stop")}
        </Button>
      </div>
    </ViewerDialog>
  );
}
