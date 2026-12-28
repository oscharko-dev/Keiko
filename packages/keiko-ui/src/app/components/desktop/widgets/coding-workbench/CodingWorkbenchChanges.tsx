/* eslint-disable jsx-a11y/no-noninteractive-tabindex -- The virtualized file list and diff are named keyboard-scrollable regions. */
"use client";

import { useWorkbenchDomId, useWorkbenchSlot } from "@/lib/workbench-slot";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
  type UIEvent,
} from "react";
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
import { ViewerFileJump } from "../../modals/ViewerFileJump";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { GitReadNotice } from "../cards/git-client/git-client-ui";
import {
  CodingWorkbenchLineCommentProvider,
  type AddLineReference,
} from "./codingWorkbenchLineComment";
import {
  WorkbenchReviewHandoff,
  type useWorkbenchReviewHandoff,
} from "./codingWorkbenchReviewHandoff";
import { PaneResizer } from "../shared/PaneResizer";
import {
  CHANGES_SPLIT_LARGE_STEP,
  CHANGES_SPLIT_MAX,
  CHANGES_SPLIT_MIN,
  CHANGES_SPLIT_PROPERTY,
  CHANGES_SPLIT_STEP,
  useChangesSplit,
} from "./useChangesSplit";
import { FileOfFolder } from "./CodingWorkbenchTurnFiles";
import styles from "./CodingWorkbenchWindow.module.css";

const VIRTUAL_THRESHOLD = 80;
const VISIBLE_ROWS = 24;
const OVERSCAN_ROWS = 6;
const ROW_HEIGHT = 54;
const CheckIcon = Icons.check;
const DiffIcon = Icons.diff;
const InfoIcon = Icons.info;
const ErrorIcon = Icons.error;
type DiffViewerReturnFocus = () => HTMLElement | null;

function ReviewDraftActions({
  references,
  addReferences,
  clear,
}: {
  readonly references: readonly string[];
  readonly addReferences: () => void;
  readonly clear: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <div className={styles.cmpReviewFooter}>
      <Button variant="ghost" onClick={clear}>
        {t("codingWorkbench.changes.clearReferences")}
      </Button>
      <Button onClick={addReferences}>
        {t("codingWorkbench.changes.addReferences", { count: references.length })}
      </Button>
    </div>
  );
}

// #3610 (W11): "1 changed file", never "1 changed files".
function changedFilesText(count: number, t: CodingWorkbenchTranslate, total = count): string {
  if (total > count) return t("codingWorkbench.changes.changedFilesShowing", { count, total });
  return count === 1
    ? t("codingWorkbench.changes.changedFiles.one")
    : t("codingWorkbench.changes.changedFiles", { count });
}

/**
 * Whether the list has given way to another place that shows the same files. One that was open, or
 * held the focus, at that moment stays, and it is decided once: a list that went as soon as the
 * focus left it would move the button the person is about to press.
 */
function useGivesWay(
  listedElsewhere: boolean,
  hidden: boolean,
  disclosure: RefObject<HTMLDetailsElement | null>,
): boolean {
  const [gaveWay, setGaveWay] = useState(listedElsewhere);
  const decidedFor = useRef<boolean | undefined>(undefined);
  useLayoutEffect(() => {
    // A hidden list is not mounted, so nothing says yet whether it is in use: decide once it is back.
    if (hidden || decidedFor.current === listedElsewhere) return;
    decidedFor.current = listedElsewhere;
    const list = disclosure.current;
    const inUse = list !== null && (list.open || list.contains(document.activeElement));
    setGaveWay(listedElsewhere && !inUse);
  }, [listedElsewhere, hidden, disclosure]);
  return listedElsewhere && gaveWay;
}

/**
 * #4586 (owner): no "0 changed files" card that opens to say nothing. A revision without changes
 * shows no card; the run's status line and answer say what the run did.
 */
function hasChangesToShow({ status, files, truncated }: UseCodingWorkbenchChangesResult): boolean {
  if (status === "idle" || status === "loading") return false;
  return status !== "ready" || files.length > 0 || truncated;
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
  hidden = false,
  listedElsewhere = false,
  focusFallback,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly pairing: CodingWorkbenchPairingState;
  /** The review shows the same list; the card gives way to it and comes back as it was left. */
  readonly hidden?: boolean;
  /**
   * The result card lists these files now. A list the person has open, or stands on, stays: a run
   * may end while they read a diff.
   */
  readonly listedElsewhere?: boolean;
  readonly focusFallback?: DiffViewerReturnFocus;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const disclosure = useRef<HTMLDetailsElement>(null);
  const [expanded, setExpanded] = useState(false);
  const gaveWay = useGivesWay(listedElsewhere, hidden, disclosure);
  if (hidden || gaveWay || !hasChangesToShow(changes)) return null;
  // Said openly: a card to open would hide the one thing there is to know.
  if (changes.status === "no-repository") return <NoRepositoryNotice t={t} />;
  const returnFocus = (): HTMLElement | null =>
    disclosure.current?.querySelector("summary") ?? focusFallback?.() ?? null;
  return (
    <details
      ref={disclosure}
      className={styles.cmpChangesDisclosure}
      open={expanded}
      onToggle={(event) => {
        // A card that comes back open toggles on its own; only a person's toggle is an interaction.
        if (event.currentTarget.open === expanded) return;
        setExpanded(event.currentTarget.open);
        reportClientDiagnostic("[keiko] coding workbench changes disclosure toggled");
      }}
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

interface ReviewReferences {
  readonly items: readonly string[];
  readonly collect: AddLineReference;
  readonly clear: () => void;
}

const NO_REFERENCES: readonly string[] = [];

/**
 * The lines marked in a review, kept for as long as the window shows the same work: closing the
 * review to look something up must not throw them away. They live outside the review for that.
 */
function useReviewReferences(scope: string): ReviewReferences {
  const [marked, setMarked] = useState({ scope, items: NO_REFERENCES });
  const items = marked.scope === scope ? marked.items : NO_REFERENCES;
  return {
    items,
    collect: (reference): void =>
      setMarked((current) => {
        const known = current.scope === scope ? current.items : NO_REFERENCES;
        return { scope, items: known.includes(reference) ? known : [...known, reference] };
      }),
    clear: (): void => setMarked({ scope, items: NO_REFERENCES }),
  };
}

interface CodingWorkbenchReviewProps {
  readonly references: ReviewReferences;
  readonly onClose: () => void;
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly pairing: CodingWorkbenchPairingState;
  readonly returnFocus: DiffViewerReturnFocus;
  /** Hands the marked lines to the composer; null while no composer can take them. */
  readonly addReferences: (() => void) | null;
}

function CodingWorkbenchReview({
  references,
  onClose,
  changes,
  pairing,
  returnFocus,
  addReferences,
}: CodingWorkbenchReviewProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const title = t("codingWorkbench.changes.title");
  const footer =
    references.items.length > 0 && addReferences ? (
      <ReviewDraftActions
        references={references.items}
        addReferences={addReferences}
        clear={references.clear}
      />
    ) : null;
  return (
    <ViewerDialog
      title={title}
      icon={<DiffIcon size={16} aria-hidden="true" />}
      closeLabel={t("codingWorkbench.changes.diff.close")}
      onClose={onClose}
      returnFocusFallback={returnFocus}
      testId="coding-workbench-review"
      footer={footer}
    >
      <section
        {...VIEWER_SCROLL_REGION}
        className={styles.cmpReviewViewerBody}
        aria-label={title}
        tabIndex={0}
      >
        <CodingWorkbenchLineCommentProvider value={addReferences ? references.collect : null}>
          <ChangesContent
            changes={changes}
            pairing={pairing}
            t={t}
            returnFocus={returnFocus}
            inReview
          />
        </CodingWorkbenchLineCommentProvider>
      </section>
    </ViewerDialog>
  );
}

interface WorkbenchReviewLayerProps {
  /** What the review shows; marked lines belong to it and wait until they are handed over. */
  readonly scope: string;
  readonly open: boolean;
  readonly pairing: CodingWorkbenchPairingState;
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly close: () => void;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly addLineReference: AddLineReference | null;
  readonly handoff: ReturnType<typeof useWorkbenchReviewHandoff>;
}

export function WorkbenchReviewLayer({
  scope,
  open,
  pairing,
  changes,
  close,
  returnFocus,
  addLineReference,
  handoff,
}: WorkbenchReviewLayerProps): ReactNode {
  const references = useReviewReferences(scope);
  // The composer that takes the lines is the one there once the review has closed.
  const deliver = useRef<() => void>(() => undefined);
  useEffect(() => {
    deliver.current = (): void => {
      if (addLineReference === null || references.items.length === 0) return;
      addLineReference(references.items.join("\n"));
      references.clear();
    };
  });
  if (!open) return null;
  return (
    <WorkbenchReviewHandoff.Provider value={handoff}>
      <CodingWorkbenchReview
        references={references}
        changes={changes}
        pairing={pairing}
        onClose={close}
        returnFocus={returnFocus}
        addReferences={
          addLineReference === null ? null : (): void => handoff(() => deliver.current())
        }
      />
    </WorkbenchReviewHandoff.Provider>
  );
}

const UNPAIRED_CAUSES: ReadonlySet<UseCodingWorkbenchChangesResult["status"]> = new Set([
  "binding-lost",
  "unavailable",
]);

// The changes list could not be read. "Unavailable" is not a failure: Keiko may not read this
// workspace, so it is a calm note.
function ChangesReadNotice({
  changes,
  t,
}: {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const unavailable = changes.status === "unavailable";
  return (
    <GitReadNotice
      read="gitStatus"
      message={t(
        unavailable ? "codingWorkbench.changes.unavailable" : "codingWorkbench.changes.error",
      )}
      note={unavailable ? t("codingWorkbench.changes.unavailableLine") : undefined}
      timedOut={changes.timedOut === true}
      busy={changes.retrying === true}
      onRetry={changes.retry}
    />
  );
}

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
  // the browser is connected again. The deny decision itself stays server-side and
  // content-free (ADR-0141 D6). An unpaired window cannot read its workspace binding either
  // (#4673), so a binding that went missing while unpaired names the same cause. An ERROR result
  // is a transport/validation failure that CAN recover on its own, so it keeps the retry control
  // even while unpaired (#2843 review).
  if (pairing === "unpaired" && UNPAIRED_CAUSES.has(changes.status)) {
    return <ChangesMessage role="status" text={t("codingWorkbench.changes.unpaired")} />;
  }
  if (changes.status === "no-repository") return <NoRepositoryNotice t={t} />;
  if (changes.status === "binding-lost") {
    return <ChangesMessage role="alert" text={t("codingWorkbench.changes.bindingLost")} />;
  }
  // A failed read looks and retries as in the Git window (design-system/git-window.html#reads).
  if (changes.status === "unavailable" || changes.status === "error") {
    return <ChangesReadNotice changes={changes} t={t} />;
  }
  return <ReadyChanges changes={changes} t={t} returnFocus={returnFocus} inReview={inReview} />;
}

/** A folder without Git is a normal place to work, so this is a calm hint and offers no retry. */
function NoRepositoryNotice({ t }: { readonly t: CodingWorkbenchTranslate }): ReactNode {
  return (
    <InlineMessage
      tone="hint"
      compact
      announce
      data-own-card
      icon={<InfoIcon size={18} />}
      title={t("codingWorkbench.changes.noRepositoryTitle")}
      body={t("codingWorkbench.changes.noRepositoryBody")}
    />
  );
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
 * A bounded message with the control that recovers it: the Coding Workbench's retry affordance for
 * its detail channels and notices, so an a11y, focus or wording fix lands once instead of drifting
 * between copies (#3381 review). The run-changes panel uses the shared inline message instead.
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

interface ChangesLayoutProps {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly inReview: boolean | undefined;
}

/**
 * The changed files list and the selected diff share a resizable row. At narrow widths the
 * panes stack and the divider is hidden.
 */
function ChangesLayout(props: ChangesLayoutProps): ReactNode {
  const { changes, t, returnFocus, inReview } = props;
  const wid = useWorkbenchDomId();
  const split = useChangesSplit(useWorkbenchSlot());
  const filesId = wid("coding-workbench-changed-files-pane");
  const { diff, viewed, selectPath } = useReviewFileNavigation(changes, inReview === true);
  return (
    <div
      className={styles.changesLayout}
      data-review={inReview}
      style={{ [CHANGES_SPLIT_PROPERTY]: `${String(split.share)}%` } as CSSProperties}
    >
      {inReview ? <ReviewFilePicker changes={changes} selectPath={selectPath} t={t} /> : null}
      <ChangedFileList
        changes={changes}
        t={t}
        id={filesId}
        viewed={viewed}
        selectPath={selectPath}
      />
      <ChangesPaneDivider
        split={split}
        filesId={filesId}
        label={t("codingWorkbench.changes.resize")}
      />
      <SelectedDiff
        key={changes.selectedPath}
        changes={changes}
        t={t}
        returnFocus={returnFocus}
        inReview={inReview}
        regionRef={diff}
      />
    </div>
  );
}

function ReviewFilePicker({
  changes,
  selectPath,
  t,
}: Pick<ChangesLayoutProps, "changes" | "t"> & {
  readonly selectPath: (path: string) => void;
}): ReactNode {
  const activeIndex = changes.files.findIndex((file) => file.path === changes.selectedPath);
  return (
    <ViewerFileJump
      key={`jump:${changes.selectedPath ?? ""}`}
      files={changes.files}
      activeIndex={activeIndex}
      className={styles.cmpReviewFileJump}
      // The list with its title gives way to this picker when narrow, so a shortened list says
      // so here as well.
      label={
        changes.totalFiles > changes.files.length
          ? changedFilesText(changes.files.length, t, changes.totalFiles)
          : t("codingWorkbench.changes.filePicker")
      }
      submitLabel={t("codingWorkbench.changes.goToFile")}
      onJump={(index): void => {
        const file = changes.files[index];
        if (file !== undefined) selectPath(file.path);
      }}
    />
  );
}

function ChangesPaneDivider({
  split,
  filesId,
  label,
}: {
  readonly split: ReturnType<typeof useChangesSplit>;
  readonly filesId: string;
  readonly label: string;
}): ReactNode {
  return (
    <PaneResizer
      orientation="vertical"
      className={styles.cmpChangesResizer}
      label={label}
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
  );
}

interface ViewedMarks {
  readonly files: readonly GitChangedFile[] | null;
  readonly paths: ReadonlySet<string>;
}

const NO_PATHS: ReadonlySet<string> = new Set();

function useReviewFileNavigation(
  changes: UseCodingWorkbenchChangesResult,
  active: boolean,
): {
  readonly diff: RefObject<HTMLElement | null>;
  readonly viewed: ReadonlySet<string>;
  readonly selectPath: (path: string) => void;
} {
  const diff = useRef<HTMLElement>(null);
  // Every new list says the worktree may have moved, and it names no file's content: a mark made
  // against an earlier list could cover a change nobody has seen, so it does not outlive its list.
  const [marks, setMarks] = useState<ViewedMarks>({ files: null, paths: NO_PATHS });
  const [request, setRequest] = useState<string | null>(null);
  const { files, selectedPath, diffStatus, diffRefreshing } = changes;
  const viewed = marks.files === files ? marks.paths : NO_PATHS;
  useEffect(() => {
    if (!active || selectedPath === null || diffStatus !== "ready") return;
    // While the diff is read again the pane still shows the content from before the new list.
    if (diffRefreshing === true) return;
    setMarks((previous) => {
      const paths = previous.files === files ? previous.paths : NO_PATHS;
      return paths.has(selectedPath)
        ? previous
        : { files, paths: new Set([...paths, selectedPath]) };
    });
  }, [active, files, selectedPath, diffStatus, diffRefreshing]);
  useLayoutEffect(() => {
    if (request === null || request !== selectedPath) return;
    diff.current?.focus({ preventScroll: true });
    diff.current?.scrollIntoView?.({ block: "nearest" });
    setRequest(null);
  }, [request, selectedPath]);
  return {
    diff,
    viewed,
    selectPath: (path): void => {
      if (active) setRequest(path);
      changes.selectPath(path);
    },
  };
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

interface ChangedFileListProps {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly id: string;
  readonly viewed: ReadonlySet<string>;
  readonly selectPath: (path: string) => void;
}

function ChangedFileList(props: ChangedFileListProps): ReactNode {
  const { changes, t, id, viewed, selectPath } = props;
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
          <ChangedFileButton
            key={file.path}
            file={file}
            changes={changes}
            t={t}
            viewed={viewed.has(file.path)}
            selectPath={selectPath}
          />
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
  viewed,
  selectPath,
}: {
  readonly file: GitChangedFile;
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly viewed: boolean;
  readonly selectPath: (path: string) => void;
}): ReactNode {
  const selected = changes.selectedPath === file.path;
  return (
    <li className={styles.changesFileItem}>
      <button
        className={styles.changesFileButton}
        type="button"
        aria-pressed={selected}
        onClick={() => selectPath(file.path)}
      >
        <span className={styles.changesPath}>
          <FileOfFolder path={file.path} />
        </span>
        <span className={styles.cmpReviewFileMeta}>
          <span className={styles.changesFileState}>{changedFileState(file, t)}</span>
          {viewed ? (
            <span className={styles.cmpViewedFile} title={t("codingWorkbench.changes.viewed")}>
              <CheckIcon size={14} aria-hidden="true" />
              <span className="sr-only">{t("codingWorkbench.changes.viewed")}</span>
            </span>
          ) : null}
        </span>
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

interface SelectedDiffProps {
  readonly changes: UseCodingWorkbenchChangesResult;
  readonly t: CodingWorkbenchTranslate;
  readonly returnFocus: DiffViewerReturnFocus;
  readonly inReview: boolean | undefined;
  readonly regionRef: RefObject<HTMLElement | null>;
}

function SelectedDiff(props: SelectedDiffProps): ReactNode {
  const { changes, t, returnFocus, inReview, regionRef } = props;
  const labels = useMemo(() => diffLabels(t), [t]);
  const [viewerOpen, setViewerOpen] = useState(false);
  const path = changes.selectedPath;
  const canOpen =
    !inReview &&
    path !== null &&
    changes.diffStatus === "ready" &&
    changes.diff?.files.length === 1;
  const regionLabel =
    inReview && path !== null
      ? t("codingWorkbench.changes.diff.fileRegion", { path })
      : t("codingWorkbench.changes.diff.region");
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
        ref={regionRef}
        className={`${styles.changesDiff} review`}
        aria-label={regionLabel}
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
      <GitReadNotice
        read="gitDiff"
        message={t("codingWorkbench.changes.diff.error")}
        timedOut={changes.diffTimedOut === true}
        busy={changes.diffRetrying === true}
        onRetry={changes.retryDiff}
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
