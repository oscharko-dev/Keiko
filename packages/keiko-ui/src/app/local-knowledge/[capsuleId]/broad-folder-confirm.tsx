"use client";

// The one question before a broad folder enters a pod (design-system/knowledge-pods.html#create):
// a whole top-level folder (home, Desktop, Documents, a drive) or a folder with very many files is
// added only once the person saw how many files it holds. A calm, neutral hint, never red: nothing
// failed, the person only confirms what they picked. Cancel takes the focus, so Return never adds a
// whole Desktop by accident. Used by Add documents and by Change folder alike.

import { useEffect, useRef, type ReactNode } from "react";
import type { LocalKnowledgeSourceConfirmation } from "@oscharko-dev/keiko-contracts";
import { Icons } from "@/app/components/desktop/Icons";
import type { I18nTranslate } from "../local-knowledge-i18n";
import podRowStyles from "../pod-row.module.css";

const FolderIcon = Icons.folder;

/** The last segment of a folder path, as the person knows it from the dialog. */
export function folderNameOf(path: string): string {
  // A plain scan, not a trailing-separator regex: linear on any input.
  let end = path.length;
  while (end > 0 && (path[end - 1] === "/" || path[end - 1] === "\\")) end -= 1;
  const trimmed = path.slice(0, end);
  const name = trimmed.slice(Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\")) + 1);
  return name === "" ? path : name;
}

function broadFolderTitle(
  folder: string,
  confirmation: LocalKnowledgeSourceConfirmation,
  t: I18nTranslate,
): string {
  return t(
    confirmation.reason === "location"
      ? "localKnowledge.add.broad.title.location"
      : "localKnowledge.add.broad.title.count",
    { folder },
  );
}

function broadFolderText(confirmation: LocalKnowledgeSourceConfirmation, t: I18nTranslate): string {
  // A walk that stopped before its first file (a folder too large to read quickly) has no count.
  if (confirmation.capped && confirmation.fileCount === 0) {
    return t("localKnowledge.add.broad.text.unknown");
  }
  return t(
    confirmation.capped
      ? "localKnowledge.add.broad.text.more"
      : "localKnowledge.add.broad.text.exact",
    { count: confirmation.fileCount },
  );
}

export interface BroadFolderConfirmProps {
  readonly folderPath: string;
  /** The open question, or null when nothing waits for an answer. */
  readonly confirmation: LocalKnowledgeSourceConfirmation | null;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly t: I18nTranslate;
}

export function BroadFolderConfirm(props: BroadFolderConfirmProps): ReactNode {
  if (props.confirmation === null) return null;
  return <BroadFolderQuestion {...props} confirmation={props.confirmation} />;
}

function BroadFolderQuestion(
  props: BroadFolderConfirmProps & { readonly confirmation: LocalKnowledgeSourceConfirmation },
): ReactNode {
  const { confirmation, t } = props;
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus({ preventScroll: true });
  }, [confirmation]);
  const title = broadFolderTitle(folderNameOf(props.folderPath), confirmation, t);
  return (
    <section className={podRowStyles.cmpMsg} aria-label={title} data-docs-wide="true">
      <span className={podRowStyles.cmpMsgIcon} aria-hidden="true">
        <FolderIcon size={16} />
      </span>
      <div className={podRowStyles.cmpMsgBody}>
        <p className={podRowStyles.cmpMsgTitle}>{title}</p>
        <p className={podRowStyles.cmpMsgText}>{broadFolderText(confirmation, t)}</p>
        <div className={podRowStyles.cmpMsgActions}>
          <button
            ref={cancelRef}
            type="button"
            className="lk-btn lk-btn-ghost"
            disabled={props.busy}
            onClick={props.onCancel}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            className="lk-btn lk-btn-ghost"
            disabled={props.busy}
            aria-busy={props.busy}
            onClick={props.onConfirm}
          >
            {t("localKnowledge.add.broad.confirm")}
          </button>
        </div>
      </div>
    </section>
  );
}
