"use client";
import { FileTypeIcon } from "./files/FileTypeIcon";
import { formatCount } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import type { ReactNode } from "react";
import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import styles from "./JiraAttachmentReview.module.css";

/**
 * The file a `jira.attach` approval covers, as the server read it when the approval was requested:
 * its name and size, never its content. The server holds the digest and refuses the upload if the
 * file no longer matches, so this is exactly what the human approves.
 */
export function JiraAttachmentReview({
  approval,
}: {
  readonly approval: ChatToolWriteApprovalView;
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  if (approval.kind !== "jira-chat-write" || approval.attachment === undefined) return null;
  const { name, sizeBytes } = approval.attachment;
  return (
    <ul className={styles.cmpFacts} aria-label={t("chat.jira.writeApproval.preview")}>
      <li>
        <FileTypeIcon name={name} size={14} inline />
        {name}
      </li>
      <li>{`${formatCount(sizeBytes, locale)} B`}</li>
    </ul>
  );
}
