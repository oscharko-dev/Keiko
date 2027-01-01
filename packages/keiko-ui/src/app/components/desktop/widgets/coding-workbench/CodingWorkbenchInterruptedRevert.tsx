"use client";

import type { ReactNode } from "react";
import type {
  CodingWorkbenchRuntimeInterruptedFiles,
  CodingWorkbenchRuntimeInterruptedRevert,
  CodingWorkbenchRuntimeInterruptedRevertAction,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { DisclosureSummary } from "../shared/DisclosureSummary";
import { InlineMessage } from "../shared/InlineMessage";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { CodingWorkbenchTurnFiles, type TurnChanges } from "./CodingWorkbenchTurnFiles";
import styles from "./CodingWorkbenchRevert.module.css";

const AlertIcon = Icons.alert;
const GROUPS = ["outstanding", "byHand", "unclear", "written"] as const;

// Only names stand here; the changes list beside it opens the files.
const NOTHING_TO_OPEN: TurnChanges = { status: "idle", files: [], totalFiles: 0 };

export interface InterruptedRevertNoticeProps {
  readonly interrupted: CodingWorkbenchRuntimeInterruptedRevert;
  readonly busy: boolean;
  readonly onAnswer: (action: CodingWorkbenchRuntimeInterruptedRevertAction) => void;
}

/** Whether files still wait for somebody. Without one, only Git's staging is left to look at. */
export function interruptedFilesOpen({
  outstanding,
  byHand,
  unclear,
}: CodingWorkbenchRuntimeInterruptedRevert): boolean {
  return outstanding.count + byHand.count + unclear.count > 0;
}

function noticedFiles(interrupted: CodingWorkbenchRuntimeInterruptedRevert): number {
  return GROUPS.reduce((count, group) => count + interrupted[group].count, 0);
}

function progressText(
  interrupted: CodingWorkbenchRuntimeInterruptedRevert,
  t: CodingWorkbenchTranslate,
): string {
  const { action, written } = interrupted;
  const total = noticedFiles(interrupted);
  // An undo of staging alone has no files to speak of.
  if (total === 0) return "";
  return interruptedFilesOpen(interrupted)
    ? t(`codingWorkbench.revert.interrupted.${action}.text`, { written: written.count, total })
    : t(`codingWorkbench.revert.interrupted.${action}.filesDone.text`);
}

/** What happened, how far it came, what the person has to look at, and what stays as it is. */
function interruptedText(
  interrupted: CodingWorkbenchRuntimeInterruptedRevert,
  t: CodingWorkbenchTranslate,
): string {
  const { action, byHand, unclear, staged } = interrupted;
  return [
    progressText(interrupted, t),
    byHand.count > 0 ? t("codingWorkbench.revert.interrupted.byHand", { count: byHand.count }) : "",
    unclear.count > 0
      ? t("codingWorkbench.revert.interrupted.unclear", { count: unclear.count })
      : "",
    staged === true ? t(`codingWorkbench.revert.interrupted.${action}.staged`) : "",
  ]
    .filter((sentence) => sentence !== "")
    .join(" ");
}

function FinishButton({
  action,
  busy,
  onAnswer,
}: Pick<InterruptedRevertNoticeProps, "busy" | "onAnswer"> &
  Pick<CodingWorkbenchRuntimeInterruptedRevert, "action">): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <Button size="sm" variant="primary" working={busy} onClick={() => onAnswer(action)}>
      {t(
        busy
          ? "codingWorkbench.revert.busy"
          : `codingWorkbench.revert.interrupted.${action}.finish`,
      )}
    </Button>
  );
}

/**
 * An Undo or Restore that Keiko's own end cut off (design-system/messages.html#undo-interrupted).
 * One button finishes the files that still show the old state; nobody is asked again, because the
 * person already confirmed this very write. What only the person can settle stays named until they
 * close the notice.
 */
export function InterruptedRevertNotice({
  interrupted,
  busy,
  onAnswer,
}: InterruptedRevertNoticeProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { action } = interrupted;
  return (
    <section
      className={styles.cmpRevert}
      data-wide="true"
      aria-label={t("codingWorkbench.revert.region")}
    >
      <InlineMessage
        tone="warn"
        compact
        announce
        icon={<AlertIcon size={18} />}
        title={t(
          interruptedFilesOpen(interrupted)
            ? `codingWorkbench.revert.interrupted.${action}.title`
            : `codingWorkbench.revert.interrupted.${action}.filesDone.title`,
        )}
        body={interruptedText(interrupted, t)}
        actions={
          interrupted.outstanding.count > 0 ? (
            <FinishButton action={action} busy={busy} onAnswer={onAnswer} />
          ) : undefined
        }
        {...(busy
          ? {}
          : {
              close: {
                label: t("codingWorkbench.revert.interrupted.close"),
                onClose: (): void => onAnswer("dismiss"),
              },
            })}
      >
        {noticedFiles(interrupted) > 0 ? <InterruptedFileList interrupted={interrupted} /> : null}
      </InlineMessage>
    </section>
  );
}

function InterruptedFileList({
  interrupted,
}: Pick<InterruptedRevertNoticeProps, "interrupted">): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <details className={styles.cmpRevertFiles}>
      <DisclosureSummary>{t("codingWorkbench.revert.interrupted.files")}</DisclosureSummary>
      {GROUPS.map((group) => (
        <InterruptedFiles key={group} group={group} files={interrupted[group]} />
      ))}
    </details>
  );
}

function InterruptedFiles({
  group,
  files,
}: {
  readonly group: (typeof GROUPS)[number];
  readonly files: CodingWorkbenchRuntimeInterruptedFiles;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { count, paths } = files;
  if (count === 0) return null;
  return (
    <div>
      <p className={styles.cmpRevertFilesTitle}>
        {t(`codingWorkbench.revert.interrupted.files.${group}`, { count })}
      </p>
      <CodingWorkbenchTurnFiles
        list={{ kind: "request", files: paths.map((path) => ({ path })), count }}
        changes={NOTHING_TO_OPEN}
        onOpen={() => undefined}
      />
    </div>
  );
}
