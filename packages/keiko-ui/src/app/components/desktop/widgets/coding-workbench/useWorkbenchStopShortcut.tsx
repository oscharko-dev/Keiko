"use client";

import { useState, type KeyboardEvent, type ReactNode } from "react";
import type { AvailableCodingSafeActivityFeed } from "@oscharko-dev/keiko-contracts";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import { ViewerDialog } from "../../modals/ViewerDialog";
import { Button } from "../shared/Button";
import { isFileChangeTool } from "./codingWorkbenchToolSubject";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchTranscriptFind.module.css";

// The governed editor and shell commands can write. The shell's name says nothing about whether
// a specific command writes, so a live shell call always asks before Escape stops it.
const POTENTIALLY_WRITING_TOOLS: ReadonlySet<string> = new Set([
  "keiko_changeset_edit",
  "execute",
  "shell",
  "bash",
]);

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
    const couldBeWriting =
      feed?.runId !== runId ||
      feed.turns
        .at(-1)
        ?.tools.some(
          (tool) =>
            tool.state === "running" &&
            (isFileChangeTool(tool) || POTENTIALLY_WRITING_TOOLS.has(tool.tool)),
        );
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
