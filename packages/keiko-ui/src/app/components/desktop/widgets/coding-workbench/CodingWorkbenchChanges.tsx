/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- The virtualized file list and diff are named keyboard-scrollable regions. */
"use client";

import { useWorkbenchDomId, useWorkbenchSlot } from "@/lib/workbench-slot";
import { useMemo, useRef, useState, type CSSProperties, type ReactNode, type UIEvent } from "react";
import type { GitChangedFile } from "@oscharko-dev/keiko-contracts";

import type { UseCodingWorkbenchChangesResult } from "@/lib/useCodingWorkbenchChanges";
import type { CodingWorkbenchPairingState } from "@/lib/coding-workbench-live-state";
import type { DiffViewLabels } from "../cards/shared/diffView";
import { CodingWorkbenchDiffFiles } from "./CodingWorkbenchWindowedDiff";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { DisclosureChevron } from "./CodingWorkbenchDisclosureChevron";
import { Icons } from "../../Icons";
import { VIEWER_SCROLL_REGION, ViewerDialog } from "../../modals/ViewerDialog";
import { PaneResizer } from "../shared/PaneResizer";
import {
  CHANGES_SPLIT_LARGE_STEP,
  CHANGES_SPLIT_MAX,
  CHANGES_SPLIT_MIN,
  CHANGES_SPLIT_PROPERTY,
  CHANGES_SPLIT_STEP,
  useChangesSplit,
} from "./useChangesSplit";
import styles from "./CodingWorkbenchWindow.module.css";

const VIRTUAL_THRESHOLD = 80;
const VISIBLE_ROWS = 24;
const OVERSCAN_ROWS = 6;
const ROW_HEIGHT = 54;
const DiffIcon = Icons.diff;
const InfoIcon = Icons.info;
const ErrorIcon = Icons.error;
type DiffViewerReturnFocus = () => HTMLElement | null;

// #3610 (W11): "1 changed file", never "1 changed files".
function changedFilesText(count: number, t: CodingWorkbenchTranslate, total = count): string {
  if (total > count) return t("codingWorkbench.changes.changedFilesShowing", { count, total });
  return count === 1
    ? t("codingWorkbench.changes.changedFiles.one")
    : t("codingWorkbench.changes.changedFiles", { count });
}

/**
 * The Changes disclosure over a result its caller already owns. The Workbench window reads the
 * run's changes once (`useCodingWorkbenchChanges`) and feeds the same result to this list and to
 * its journey summary, instead of mounting a second hook that reads the same git status again.
 * `pairing` is the window's server-confirmed pairing dimension (release-audit F-08): the run root
 * always lives under the managed task-workspace area, which is readable only through a
 * launcher-paired app session (ADR-0141), so a read denial in a confirmed-unpaired window names
 * that condition.
 */
export function CodingWorkbenchChangesView({
  changes,
  pairing,
  focusFallback,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly pairing: CodingWorkbenchPairingState;
  readonly focusFallback?: DiffViewerReturnFocus;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const disclosure = useRef<HTMLDetailsElement>(null);
  if (changes.status === "idle" || changes.status === "loading") return null;
  // #4586 (owner): no "0 changed files" card that opens to say nothing. A revision without changes
  // shows no card; the run's status line and answer say what the run did.
  if (changes.status === "ready" && changes.files.length === 0 && !changes.truncated) return null;
  const returnFocus = (): HTMLElement | null =>
    disclosure.current?.querySelector("summary") ?? focusFallback?.() ?? null;
  return (
    <details
      ref={disclosure}
      className={styles.cmpChangesDisclosure}
      onToggle={() => reportClientDiagnostic("[keiko] coding workbench changes disclosure toggled")}
    >
      <summary className={styles.cmpActivitySummary}>
        {changes.status === "ready"
          ? changedFilesText(changes.files.length, t, changes.totalFiles)
          : t("codingWorkbench.changes.title")}
        <DisclosureChevron />
      </summary>
      <div className={styles.cmpChangesContent}>
        <ChangesContent changes={changes} pairing={pairing} t={t} returnFocus={returnFocus} />
      </div>
    </details>
  );
}

export function CodingWorkbenchReview({
  onClose,
  changes,
  pairing,
  returnFocus,
}: {
  readonly onClose: () => void;
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly pairing: CodingWorkbenchPairingState;
  readonly returnFocus: DiffViewerReturnFocus;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const title = t("codingWorkbench.changes.title");
  return (
    <ViewerDialog
      title={title}
      icon={<DiffIcon size={16} aria-hidden="true" />}
      closeLabel={t("codingWorkbench.changes.diff.close")}
      onClose={onClose}
      returnFocusFallback={returnFocus}
      testId="coding-workbench-review"
    >
      <section
        {...VIEWER_SCROLL_REGION}
        className={styles.cmpReviewViewerBody}
        aria-label={title}
        tabIndex={0}
      >
        <ChangesContent
          changes={changes}
          pairing={pairing}
          t={t}
          returnFocus={returnFocus}
          inReview
        />
      </section>
    </ViewerDialog>
  );
}

const UNPAIRED_CAUSES: ReadonlySet<UseCodingWorkbenchChangesResult["status"]> = new Set([
  "binding-lost",
  "unavailable",
]);

function ChangesContent({
  changes,
  pairing,
  t,
  returnFocus,
  inReview,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly pairing: CodingWorkbenchPairingState;
  readonly t: CodingWorkbenchTranslate;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly inReview?: boolean | undefined;
}): ReactNode {
  if (changes.status === "idle") return <ChangesMessage text={t("codingWorkbench.changes.idle")} />;
  if (changes.status === "loading") {
    return <ChangesMessage role="status" text={t("codingWorkbench.changes.loading")} />;
  }
  // F-08: an UNAVAILABLE read while the window is confirmed unpaired has one real cause — the
  // missing paired session — so name it instead of the ambiguous denial; retry cannot help until
  // the window is re-opened through the launcher. The deny decision itself stays server-side and
  // content-free (ADR-0141 D6). An unpaired window cannot read its workspace binding either
  // (#4673), so a binding that went missing while unpaired names the same cause. An ERROR result
  // is a transport/validation failure that CAN recover on its own, so it keeps the retry control
  // even while unpaired (#2843 review).
  if (pairing === "unpaired" && UNPAIRED_CAUSES.has(changes.status)) {
    return <ChangesMessage role="status" text={t("codingWorkbench.changes.unpaired")} />;
  }
  if (changes.status === "binding-lost") {
    return <ChangesMessage role="alert" text={t("codingWorkbench.changes.bindingLost")} />;
  }
  if (changes.status === "unavailable" || changes.status === "error") {
    const text = t(
      changes.status === "unavailable"
        ? "codingWorkbench.changes.unavailable"
        : "codingWorkbench.changes.error",
    );
    return (
      <RetryMessage
        text={text}
        className={styles.changesMessage}
        role="alert"
        tone={changes.status === "unavailable" ? "info" : "danger"}
        retry={{ label: t("codingWorkbench.changes.retry"), onRetry: changes.retry }}
      />
    );
  }
  return <ReadyChanges changes={changes} t={t} returnFocus={returnFocus} inReview={inReview} />;
}

function ChangesMessage({
  text,
  role,
}: {
  readonly text: string;
  readonly role?: "status" | "alert" | undefined;
}): ReactNode {
  return (
    <p className={styles.changesMessage} role={role} data-tone="info">
      <InfoIcon size={16} aria-hidden="true" />
      {text}
    </p>
  );
}

/**
 * A bounded message with the control that recovers it. The ONE retry affordance of the Coding
 * Workbench: the run-changes panel and both approval detail channels in `CodingWorkbenchWindow`
 * render it, so an a11y, focus or wording fix lands once instead of drifting between two copies
 * (#3381 review — the window's `RetryableDetailMessage` was a second copy of this markup).
 *
 * `retry` is absent when the state carries no recovery: a read still in flight is not a failure and
 * gets no control, and the message then renders as the plain paragraph its container styles.
 */
export interface RetryMessageProps {
  readonly text: string;
  // The container class of the surface this message belongs to. Typed like React's own
  // `className`, because a CSS-module lookup is `string | undefined` under noUncheckedIndexedAccess.
  readonly className: string | undefined;
  readonly role?: "alert" | undefined;
  readonly tone?: "info" | "danger";
  readonly retry?:
    | {
        readonly label: string;
        readonly onRetry: () => void;
        /** Disables the control while the retry it triggers is in flight (#F review). */
        readonly disabled?: boolean;
      }
    | undefined;
}

export function RetryMessage({ text, className, role, tone, retry }: RetryMessageProps): ReactNode {
  if (retry === undefined) return <p className={className}>{text}</p>;
  const Mark = tone === "danger" ? ErrorIcon : InfoIcon;
  return (
    <div className={className} role={role} data-tone={tone}>
      <p>
        {tone === undefined ? null : <Mark size={14} aria-hidden="true" />}
        {text}
      </p>
      <button
        className={styles.button}
        type="button"
        disabled={retry.disabled === true}
        onClick={retry.onRetry}
      >
        {retry.label}
      </button>
    </div>
  );
}

function ReadyChanges({
  changes,
  t,
  returnFocus,
  inReview,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly inReview: boolean | undefined;
}): ReactNode {
  return (
    <>
      <p className={styles.changesRevision} role="status" aria-live="polite">
        {t("codingWorkbench.changes.asOf", { head: changes.head ?? "HEAD" })}
      </p>
      {changes.truncated && changes.totalFiles <= changes.files.length ? (
        <output className={styles.changesNotice}>
          {t("codingWorkbench.changes.filesTruncated")}
        </output>
      ) : null}
      {changes.files.length === 0 ? (
        <ChangesMessage text={t("codingWorkbench.changes.empty")} />
      ) : (
        <ChangesLayout changes={changes} t={t} returnFocus={returnFocus} inReview={inReview} />
      )}
    </>
  );
}

/**
 * The changed files list and the selected diff side by side, split by a divider the person drags or
 * moves with the arrow keys (#4869). Both panes stretch to one row, so the section has one bottom
 * edge; a narrow Workbench stacks them and hides the divider.
 */
function ChangesLayout({
  changes,
  t,
  returnFocus,
  inReview,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly inReview: boolean | undefined;
}): ReactNode {
  const wid = useWorkbenchDomId();
  const split = useChangesSplit(useWorkbenchSlot());
  const filesId = wid("coding-workbench-changed-files-pane");
  return (
    <div
      className={styles.changesLayout}
      style={{ [CHANGES_SPLIT_PROPERTY]: `${String(split.share)}%` } as CSSProperties}
    >
      <ChangedFileList changes={changes} t={t} id={filesId} />
      <PaneResizer
        orientation="vertical"
        className={styles.cmpChangesResizer}
        label={t("codingWorkbench.changes.resize")}
        value={split.share}
        min={CHANGES_SPLIT_MIN}
        max={CHANGES_SPLIT_MAX}
        step={CHANGES_SPLIT_STEP}
        largeStep={CHANGES_SPLIT_LARGE_STEP}
        controls={filesId}
        onDragMove={split.onDragMove}
        onDragEnd={split.onDragEnd}
        onStep={split.onStep}
      />
      <SelectedDiff
        key={changes.selectedPath}
        changes={changes}
        t={t}
        returnFocus={returnFocus}
        inReview={inReview}
      />
    </div>
  );
}

interface FileWindow {
  readonly virtual: boolean;
  readonly start: number;
  readonly visible: readonly GitChangedFile[];
  readonly end: number;
  readonly onScroll: (event: UIEvent<HTMLUListElement>) => void;
}

function useFileWindow(files: readonly GitChangedFile[]): FileWindow {
  const [scrollTop, setScrollTop] = useState(0);
  const virtual = files.length > VIRTUAL_THRESHOLD;
  const maxStart = Math.max(0, files.length - VISIBLE_ROWS);
  const start = virtual
    ? Math.min(Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN_ROWS), maxStart)
    : 0;
  const visible = virtual ? files.slice(start, start + VISIBLE_ROWS) : files;
  const onScroll = (event: UIEvent<HTMLUListElement>): void =>
    setScrollTop(event.currentTarget.scrollTop);
  return { virtual, start, visible, end: start + visible.length, onScroll };
}

function ChangedFileList({
  changes,
  t,
  id,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly id: string;
}): ReactNode {
  const wid = useWorkbenchDomId();
  const window = useFileWindow(changes.files);
  return (
    <div className={styles.changesFiles} id={id}>
      <p className={styles.changesPaneTitle} id={wid("coding-workbench-changed-files-title")}>
        {changedFilesText(changes.files.length, t, changes.totalFiles)}
      </p>
      {window.virtual ? (
        <p className={styles.helpText} id={wid("coding-workbench-changes-list-help")}>
          {t("codingWorkbench.changes.virtualInstructions")}
        </p>
      ) : null}
      <ul
        className={styles.changesFileList}
        aria-labelledby={wid("coding-workbench-changed-files-title")}
        aria-describedby={window.virtual ? wid("coding-workbench-changes-list-help") : undefined}
        tabIndex={window.virtual ? 0 : undefined}
        onScroll={window.onScroll}
      >
        {window.virtual && window.start > 0 ? (
          <FileSpacer size={window.start * ROW_HEIGHT} />
        ) : null}
        {window.visible.map((file) => (
          <ChangedFileButton key={file.path} file={file} changes={changes} t={t} />
        ))}
        {window.virtual && window.end < changes.files.length ? (
          <FileSpacer size={(changes.files.length - window.end) * ROW_HEIGHT} />
        ) : null}
      </ul>
    </div>
  );
}

function FileSpacer({ size }: { readonly size: number }): ReactNode {
  return <li className={styles.changesSpacer} style={{ blockSize: size }} aria-hidden="true" />;
}

function ChangedFileButton({
  file,
  changes,
  t,
}: {
  readonly file: GitChangedFile;
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const selected = changes.selectedPath === file.path;
  return (
    <li className={styles.changesFileItem}>
      <button
        className={styles.changesFileButton}
        type="button"
        aria-pressed={selected}
        onClick={() => changes.selectPath(file.path)}
      >
        <span className={styles.changesPath} title={file.path}>
          {file.path}
        </span>
        <span className={styles.changesFileState}>{changedFileState(file, t)}</span>
      </button>
    </li>
  );
}

function changedFileState(file: GitChangedFile, t: CodingWorkbenchTranslate): string {
  if (file.conflicted) return t("codingWorkbench.changes.fileState.conflicted");
  if (file.untracked) return t("codingWorkbench.changes.fileState.untracked");
  if (file.staged && file.unstaged) return t("codingWorkbench.changes.fileState.stagedAndUnstaged");
  if (file.staged) return t("codingWorkbench.changes.fileState.staged");
  return t("codingWorkbench.changes.fileState.unstaged");
}

export function diffLabels(t: CodingWorkbenchTranslate): DiffViewLabels {
  return {
    addedLine: t("codingWorkbench.changes.diff.addedLine"),
    deletedLine: t("codingWorkbench.changes.diff.deletedLine"),
    contextLine: t("codingWorkbench.changes.diff.contextLine"),
    metadataLine: t("codingWorkbench.changes.diff.metadataLine"),
    hunkHeader: t("codingWorkbench.changes.diff.hunkHeader"),
    hunkTruncated: t("codingWorkbench.changes.diff.hunkTruncated"),
    fileTruncated: t("codingWorkbench.changes.diff.fileTruncated"),
    binaryFile: t("codingWorkbench.changes.diff.binaryFile"),
    previousPath: (path) => t("codingWorkbench.changes.diff.previousPath", { path }),
    elevatedReview: t("codingWorkbench.changes.diff.elevatedReview"),
  };
}

function SelectedDiff({
  changes,
  t,
  returnFocus,
  inReview,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly inReview: boolean | undefined;
}): ReactNode {
  const labels = useMemo(() => diffLabels(t), [t]);
  const [viewerOpen, setViewerOpen] = useState(false);
  const path = changes.selectedPath;
  const canOpen =
    !inReview &&
    path !== null &&
    changes.diffStatus === "ready" &&
    changes.diff?.files.length === 1;
  return (
    <div className={styles.changesDiffPane}>
      <div className={styles.cmpDiffHeader}>
        <p className={styles.changesPaneTitle}>{t("codingWorkbench.changes.diff.title")}</p>
        {canOpen ? (
          <OpenDiffViewer
            label={t("codingWorkbench.changes.diff.open")}
            onOpen={() => setViewerOpen(true)}
          />
        ) : null}
      </div>
      <section
        className={`${styles.changesDiff} review`}
        aria-label={t("codingWorkbench.changes.diff.region")}
        tabIndex={0}
      >
        <DiffContent changes={changes} labels={labels} t={t} />
      </section>
      {viewerOpen && path !== null ? (
        <SelectedDiffViewer
          path={path}
          changes={changes}
          labels={labels}
          t={t}
          returnFocus={returnFocus}
          onClose={() => setViewerOpen(false)}
        />
      ) : null}
    </div>
  );
}

function OpenDiffViewer({
  label,
  onOpen,
}: {
  readonly label: string;
  readonly onOpen: () => void;
}): ReactNode {
  return (
    <button
      type="button"
      className={styles.button}
      aria-haspopup="dialog"
      onClick={() => {
        reportClientDiagnostic("[keiko] coding workbench file diff viewer opened");
        onOpen();
      }}
    >
      {label}
    </button>
  );
}

function SelectedDiffViewer({
  path,
  changes,
  labels,
  t,
  returnFocus,
  onClose,
}: {
  readonly path: string;
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly labels: DiffViewLabels;
  readonly t: CodingWorkbenchTranslate;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly onClose: () => void;
}): ReactNode {
  return (
    <ViewerDialog
      title={path}
      icon={<DiffIcon size={16} aria-hidden="true" />}
      meta={t("codingWorkbench.changes.diff.title")}
      closeLabel={t("codingWorkbench.changes.diff.close")}
      onClose={onClose}
      returnFocusFallback={returnFocus}
      testId="coding-workbench-diff-viewer"
    >
      <section
        {...VIEWER_SCROLL_REGION}
        className={styles.cmpDiffViewerBody}
        aria-label={t("codingWorkbench.changes.diff.region")}
        tabIndex={0}
      >
        <DiffContent changes={changes} labels={labels} t={t} inViewer />
      </section>
    </ViewerDialog>
  );
}

function DiffContent({
  changes,
  labels,
  t,
  inViewer = false,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly labels: DiffViewLabels;
  readonly t: CodingWorkbenchTranslate;
  readonly inViewer?: boolean;
}): ReactNode {
  if (changes.diffStatus === "loading") {
    return <ChangesMessage role="status" text={t("codingWorkbench.changes.diff.loading")} />;
  }
  if (changes.diffStatus === "error") {
    return (
      <RetryMessage
        text={t("codingWorkbench.changes.diff.error")}
        className={styles.changesMessage}
        role="alert"
        tone="danger"
        retry={{ label: t("codingWorkbench.changes.diff.retry"), onRetry: changes.retryDiff }}
      />
    );
  }
  if (changes.diffStatus === "empty" || changes.diff === null) {
    return <ChangesMessage text={t("codingWorkbench.changes.diff.empty")} />;
  }
  return (
    <div className="rv-body">
      {changes.diffTruncated ? (
        <output className="rv-truncated">{t("codingWorkbench.changes.diff.truncated")}</output>
      ) : null}
      <CodingWorkbenchDiffFiles
        surface="run-changes"
        files={changes.diff.files}
        idPrefix={inViewer ? "coding-workbench-viewer-file" : "coding-workbench-change-file"}
        labels={labels}
        readOnly={inViewer}
      />
    </div>
  );
}
