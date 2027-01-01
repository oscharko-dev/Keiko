"use client";

import type { ReactNode } from "react";
import type {
  CodingWorkbenchRuntimeInterruptedFiles,
  CodingWorkbenchRuntimeInterruptedRevert,
  CodingWorkbenchRuntimeRevertAction,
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
const GROUPS = ["outstanding", "unclear", "written"] as const;

// Only names stand here; the changes list beside it opens the files.
const NOTHING_TO_OPEN: TurnChanges = { status: "idle", files: [], totalFiles: 0 };

export interface InterruptedRevertNoticeProps {
  readonly interrupted: CodingWorkbenchRuntimeInterruptedRevert;
  readonly busy: boolean;
  readonly onFinish: (action: CodingWorkbenchRuntimeRevertAction) => void;
}

/** What happened, how far it came, what the person has to look at, and what stays as it is. */
function interruptedText(
  {
    action,
    written,
    outstanding,
    unclear,
    canFinish,
    staged,
  }: InterruptedRevertNoticeProps["interrupted"],
  t: CodingWorkbenchTranslate,
): string {
  const total = written.count + outstanding.count + unclear.count;
  return [
    t(`codingWorkbench.revert.interrupted.${action}.text`, { written: written.count, total }),
    unclear.count > 0
      ? t("codingWorkbench.revert.interrupted.unclear", { count: unclear.count })
      : "",
    outstanding.count > 0 && !canFinish ? t("codingWorkbench.revert.interrupted.manual") : "",
    staged === true ? t("codingWorkbench.revert.interrupted.staged") : "",
  ]
    .filter((sentence) => sentence !== "")
    .join(" ");
}

/**
 * An Undo or Restore that Keiko's own end cut off (design-system/messages.html#undo-interrupted).
 * One button finishes the files that still show the old state; nobody is asked again, because the
 * person already confirmed this very write.
 */
export function InterruptedRevertNotice({
  interrupted,
  busy,
  onFinish,
}: InterruptedRevertNoticeProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { action, canFinish } = interrupted;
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
        title={t(`codingWorkbench.revert.interrupted.${action}.title`)}
        body={interruptedText(interrupted, t)}
        actions={
          canFinish ? (
            <Button size="sm" variant="primary" working={busy} onClick={() => onFinish(action)}>
              {t(
                busy
                  ? "codingWorkbench.revert.busy"
                  : `codingWorkbench.revert.interrupted.${action}.finish`,
              )}
            </Button>
          ) : undefined
        }
      >
        <details className={styles.cmpRevertFiles}>
          <DisclosureSummary>{t("codingWorkbench.revert.interrupted.files")}</DisclosureSummary>
          {GROUPS.map((group) => (
            <InterruptedFiles key={group} group={group} files={interrupted[group]} />
          ))}
        </details>
      </InlineMessage>
    </section>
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
