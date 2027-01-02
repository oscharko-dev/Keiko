"use client";

import { memo, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import type {
  CodingWorkbenchNativeActionChange,
  GitEditorDiffFile,
} from "@oscharko-dev/keiko-contracts";

import { Icons } from "../../Icons";
import { VIEWER_SCROLL_REGION, ViewerDialog } from "../../modals/ViewerDialog";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import type { DiffViewLabels } from "../cards/shared/diffView";
import { diffLabels } from "./CodingWorkbenchChanges";
import { BesideDecisionCard } from "./CodingWorkbenchDecisionAnswers";
import { CodingWorkbenchDiffFiles } from "./CodingWorkbenchWindowedDiff";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { changedFileCount, nativeEditDiffFile } from "./nativeEditDiff";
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

function helpKey(
  changes: readonly CodingWorkbenchNativeActionChange[],
): "codingWorkbench.approval.native.edit.helpOne" | "codingWorkbench.approval.native.edit.help" {
  return changedFileCount(changes) === 1
    ? "codingWorkbench.approval.native.edit.helpOne"
    : "codingWorkbench.approval.native.edit.help";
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
  const openButton = useRef<HTMLButtonElement>(null);
  // Several Workbenches can show a decision at once: the headings' ids are this Workbench's own.
  const domId = useWorkbenchDomId();
  const idPrefix = domId("coding-workbench-native-edit");
  // The question can be answered elsewhere while the large view is open; its card is then gone.
  const composerId = domId("coding-workbench-task-intent");
  const masked = changes.some((change) => change.masked === true);
  const title = t("codingWorkbench.approval.native.edit.region");
  return (
    <fieldset
      className={styles["cmp-approval-edit"]}
      aria-label={t("codingWorkbench.approval.native.title")}
    >
      <EditHead masked={masked} open={() => setLarge(true)} openButton={openButton} t={t} />
      <section
        className={styles["cmp-approval-edit-diff"]}
        aria-label={title}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a long change must be keyboard-scrollable
        tabIndex={0}
      >
        <EditDiff files={files} labels={labels} idPrefix={idPrefix} />
      </section>
      <p className={styles.approvalResearchDetail}>{t(helpKey(changes))}</p>
      {large ? (
        <LargeEditView
          title={title}
          files={files}
          labels={labels}
          idPrefix={`${idPrefix}-large`}
          masked={masked}
          close={() => setLarge(false)}
          returnFocus={() => openButton.current ?? document.getElementById(composerId)}
          t={t}
        />
      ) : null}
    </fieldset>
  );
}

/** What to know before reading the change, and the way to read it large, also in a small window. */
function EditHead({
  masked,
  open,
  openButton,
  t,
}: {
  readonly masked: boolean;
  readonly open: () => void;
  readonly openButton: Ref<HTMLButtonElement>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <div className={styles["cmp-approval-edit-head"]}>
      {masked ? <p>{t("codingWorkbench.approval.native.edit.masked")}</p> : null}
      <button
        ref={openButton}
        className={styles["cmp-approval-edit-open"]}
        type="button"
        aria-haspopup="dialog"
        onClick={open}
      >
        {t("codingWorkbench.approval.native.edit.open")}
      </button>
    </div>
  );
}

/** The same change in the shared reading window; the decision stays in the card. */
function LargeEditView({
  title,
  files,
  labels,
  idPrefix,
  masked,
  close,
  returnFocus,
  t,
}: {
  readonly title: string;
  readonly files: readonly GitEditorDiffFile[];
  readonly labels: DiffViewLabels;
  readonly idPrefix: string;
  readonly masked: boolean;
  readonly close: () => void;
  readonly returnFocus: () => HTMLElement | null;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <BesideDecisionCard>
      <ViewerDialog
        title={title}
        icon={<DiffIcon size={16} aria-hidden="true" />}
        closeLabel={t("codingWorkbench.approval.native.edit.close")}
        onClose={close}
        returnFocusFallback={returnFocus}
        testId="coding-workbench-native-edit-viewer"
      >
        <section
          {...VIEWER_SCROLL_REGION}
          className={styles.cmpReviewViewerBody}
          aria-label={title}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the change must be keyboard-scrollable
          tabIndex={0}
        >
          {masked ? (
            <p className={styles["cmp-approval-edit-masked"]}>
              {t("codingWorkbench.approval.native.edit.masked")}
            </p>
          ) : null}
          <EditDiff files={files} labels={labels} idPrefix={idPrefix} />
        </section>
      </ViewerDialog>
    </BesideDecisionCard>
  );
}

// Opening the large view must not lay out a long change in the card a second time.
const EditDiff = memo(function EditDiff({
  files,
  labels,
  idPrefix,
}: {
  readonly files: readonly GitEditorDiffFile[];
  readonly labels: DiffViewLabels;
  readonly idPrefix: string;
}): ReactNode {
  return (
    <div className={`rv-body ${styles["cmp-approval-edit-files"] ?? ""}`}>
      <CodingWorkbenchDiffFiles
        surface="approval-diff"
        files={files}
        idPrefix={idPrefix}
        labels={labels}
        readOnly
      />
    </div>
  );
});
