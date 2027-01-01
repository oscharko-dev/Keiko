"use client";

import type { ReactNode } from "react";
import type { KnowledgeDocumentPassage } from "@oscharko-dev/keiko-contracts";
import { useLocalKnowledgeTranslate as useTranslate } from "@/app/local-knowledge/local-knowledge-i18n";
import { ViewerDialog, VIEWER_SCROLL_REGION, viewerActionClassName } from "./modals/ViewerDialog";
import styles from "./CitationPassageDialog.module.css";

export function CitationPassageDialog({
  preview,
  onClose,
  onDownload,
}: {
  readonly preview: KnowledgeDocumentPassage;
  readonly onClose: () => void;
  readonly onDownload: () => void;
}): ReactNode {
  const t = useTranslate();
  const location = [
    preview.section,
    preview.page === undefined
      ? undefined
      : t("localKnowledge.sources.page", { page: preview.page }),
    preview.sheet,
    preview.row === undefined ? undefined : t("localKnowledge.sources.row", { row: preview.row }),
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <ViewerDialog
      title={preview.name}
      closeLabel={t("localKnowledge.sources.close")}
      onClose={onClose}
      footer={
        preview.originalAvailable ? (
          <button type="button" className={viewerActionClassName} onClick={onDownload}>
            {t("localKnowledge.sources.original")}
          </button>
        ) : (
          t("localKnowledge.sources.large")
        )
      }
    >
      <section
        aria-label={t("localKnowledge.sources.preview")}
        {...VIEWER_SCROLL_REGION}
        className={styles.cmpPassage}
        tabIndex={-1}
      >
        <strong>{location || t("localKnowledge.sources.unknown")}</strong>
        <p>{preview.passage}</p>
      </section>
    </ViewerDialog>
  );
}
