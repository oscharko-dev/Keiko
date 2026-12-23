"use client";

import { useMemo, useState, type ReactNode } from "react";
import type {
  CodingWorkbenchNativeActionChange,
  GitEditorDiffFile,
} from "@oscharko-dev/keiko-contracts";

import { Icons } from "../../Icons";
import { VIEWER_SCROLL_REGION, ViewerDialog } from "../../modals/ViewerDialog";
import type { DiffViewLabels } from "../cards/shared/diffView";
import { diffLabels } from "./CodingWorkbenchChanges";
import { CodingWorkbenchDiffFiles } from "./CodingWorkbenchWindowedDiff";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { nativeEditDiffFile } from "./nativeEditDiff";
import styles from "./CodingWorkbenchWindow.module.css";

const DiffIcon = Icons.diff;

function editLabels(t: CodingWorkbenchTranslate): DiffViewLabels {
  return {
    ...diffLabels(t),
    noLines: t("codingWorkbench.approval.native.edit.noLines"),
    fileState: (status) =>
      status === "added" || status === "deleted"
        ? t(`codingWorkbench.approval.native.edit.${status}`)
        : undefined,
  };
}

/**
 * The exact change a pending edit would write, whole and file by file, in the shared diff view
 * (design-system/coding-workbench-frame.html, decisions). It belongs to a decision, so its lines are
 * read only; the large view shows the same change and holds no answers.
 */
export function CodingWorkbenchNativeEditReview({
  changes,
  t,
}: {
  readonly changes: readonly CodingWorkbenchNativeActionChange[];
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const files = useMemo(() => changes.map(nativeEditDiffFile), [changes]);
  const labels = useMemo(() => editLabels(t), [t]);
  const [large, setLarge] = useState(false);
  const title = t("codingWorkbench.approval.native.edit.region");
  return (
    <fieldset
      className={styles.approvalResearch}
      aria-label={t("codingWorkbench.approval.native.title")}
    >
      <section
        className={styles["cmp-approval-edit-diff"]}
        aria-label={title}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long change must be keyboard-scrollable
        tabIndex={0}
      >
        <EditDiff files={files} labels={labels} idPrefix="coding-workbench-native-edit" />
      </section>
      <EditNotes masked={changes.some(({ masked }) => masked === true)} t={t} />
      <button
        type="button"
        className={styles.button}
        aria-haspopup="dialog"
        onClick={() => setLarge(true)}
      >
        {t("codingWorkbench.approval.native.edit.open")}
      </button>
      {large ? (
        <LargeEditView
          title={title}
          files={files}
          labels={labels}
          close={() => setLarge(false)}
          t={t}
        />
      ) : null}
    </fieldset>
  );
}

function EditNotes({
  masked,
  t,
}: {
  readonly masked: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <>
      {masked ? (
        <p className={styles.approvalResearchDetail}>
          {t("codingWorkbench.approval.native.edit.masked")}
        </p>
      ) : null}
      <p className={styles.approvalResearchDetail}>
        {t("codingWorkbench.approval.native.edit.help")}
      </p>
    </>
  );
}

/** The same change in the shared reading window; the decision stays in the card. */
function LargeEditView({
  title,
  files,
  labels,
  close,
  t,
}: {
  readonly title: string;
  readonly files: readonly GitEditorDiffFile[];
  readonly labels: DiffViewLabels;
  readonly close: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <ViewerDialog
      title={title}
      icon={<DiffIcon size={16} aria-hidden="true" />}
      closeLabel={t("codingWorkbench.approval.native.edit.close")}
      onClose={close}
      testId="coding-workbench-native-edit-viewer"
    >
      <section
        {...VIEWER_SCROLL_REGION}
        className={styles.cmpReviewViewerBody}
        aria-label={title}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the change must be keyboard-scrollable
        tabIndex={0}
      >
        <EditDiff files={files} labels={labels} idPrefix="coding-workbench-native-edit-large" />
      </section>
    </ViewerDialog>
  );
}

function EditDiff({
  files,
  labels,
  idPrefix,
}: {
  readonly files: readonly GitEditorDiffFile[];
  readonly labels: DiffViewLabels;
  readonly idPrefix: string;
}): ReactNode {
  return (
    <div className="rv-body">
      <CodingWorkbenchDiffFiles
        surface="changeset-review"
        files={files}
        idPrefix={idPrefix}
        labels={labels}
        readOnly
      />
    </div>
  );
}
