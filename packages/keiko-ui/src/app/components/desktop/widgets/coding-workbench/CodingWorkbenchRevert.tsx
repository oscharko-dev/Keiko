"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  CodingWorkbenchRuntimeInterruptedRevertAction,
  CodingWorkbenchRuntimeRevertAction,
  CodingWorkbenchRuntimeRevertState,
  CodingWorkbenchRuntimeRevertUnavailable,
  CodingWorkbenchRuntimeRevertRunUnavailable,
  CodingWorkbenchRuntimeUnattributedFiles,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import {
  CodingWorkbenchTurnFiles,
  type TurnChanges,
  type TurnFileSelection,
} from "./CodingWorkbenchTurnFiles";
import { InterruptedRevertNotice } from "./CodingWorkbenchInterruptedRevert";
import styles from "./CodingWorkbenchRevert.module.css";

export interface CodingWorkbenchRevertBarProps {
  /** Counts of the newest turn or of the staged undo; `null` when the run offers no undo. */
  readonly revert: CodingWorkbenchRuntimeRevertState | null;
  /** The observed run revision and worktree refresh this confirmation describes. */
  readonly scope?: string | undefined;
  /** The run has ended: nothing is stopped, and the next request makes an undo final. */
  readonly settled?: boolean;
  /** The result card around it already names the files, so the row is only its quiet last action. */
  readonly inCard?: boolean;
  /** A runtime mutation is in flight: the control waits instead of racing it. */
  readonly busy: boolean;
  /**
   * The in-flight mutation is this bar's own undo or restore (default: any `busy` one). Another
   * mutation, a new turn's start for one, only waits the control and never reads "Applying…".
   */
  readonly applying?: boolean;
  readonly onRevert: (
    action: CodingWorkbenchRuntimeInterruptedRevertAction,
    includePaths?: readonly string[],
  ) => void;
  /** The last send was refused as an invalid intent; while a revert is unsettled this is why. */
  readonly sendRefused?: boolean;
  /** The reason Undo ended for this run, shown beside changed files. */
  readonly unavailable?: CodingWorkbenchRuntimeRevertRunUnavailable | undefined;
}

// What an undo of an index-only turn did, said as it happened: the paths it put back, and the
// outcome for the rest, so a partial or refused index undo never reads like a complete one.
function stagedIndexSummary(
  revert: CodingWorkbenchRuntimeRevertState,
  t: CodingWorkbenchTranslate,
): string {
  const outcome = revert.index;
  if (outcome === undefined || outcome === "restored")
    return t("codingWorkbench.revert.staged.index");
  const count = revert.indexPathCount ?? 0;
  const outcomeText = t(`codingWorkbench.revert.index.${outcome}` as const);
  if (count === 0) return `${t("codingWorkbench.revert.staged.index.none")} ${outcomeText}`;
  const undone = t(
    count === 1
      ? "codingWorkbench.revert.staged.index.partial.one"
      : "codingWorkbench.revert.staged.index.partial",
    { count },
  );
  return `${undone} ${outcomeText}`;
}

// A turn that only changed the Git index has no file to count; the index paths stand for it.
function indexOnlySummary(
  revert: CodingWorkbenchRuntimeRevertState,
  t: CodingWorkbenchTranslate,
): string | undefined {
  if (revert.fileCount !== 0) return undefined;
  if (revert.staged) return stagedIndexSummary(revert, t);
  const count = revert.indexPathCount ?? 0;
  if (count === 0)
    return revert.indexIncomplete === true
      ? t("codingWorkbench.revert.summary.index.incomplete")
      : undefined;
  return t(
    count === 1
      ? "codingWorkbench.revert.summary.index.one"
      : "codingWorkbench.revert.summary.index",
    { count },
  );
}

function summaryText(
  revert: CodingWorkbenchRuntimeRevertState,
  settled: boolean,
  t: CodingWorkbenchTranslate,
): string {
  if (revert.restoreUnavailable === true) {
    const details = [t("codingWorkbench.revert.staged.restoreUnavailable")];
    if (revert.index !== undefined) details.push(t(`codingWorkbench.revert.index.${revert.index}`));
    if (!settled) details.push(t("codingWorkbench.revert.staged.keepUndo"));
    return details.join(" ");
  }
  const done = turnSummary(revert, t);
  if (!revert.staged) return done;
  const next = t(`codingWorkbench.revert.staged.${phaseOf(settled)}`);
  return `${done} ${next}`;
}

/** The result card says which files changed, but not what an undo did, nor that only Git moved. */
function rowText(
  revert: CodingWorkbenchRuntimeRevertState,
  { applying, inCard, settled }: Readonly<Record<"applying" | "inCard" | "settled", boolean>>,
  t: CodingWorkbenchTranslate,
): string {
  if (applying) return t("codingWorkbench.revert.busy");
  const cardSaysIt = inCard && !revert.staged && revert.fileCount > 0;
  return cardSaysIt ? "" : summaryText(revert, settled, t);
}

/** How long an undo can be taken back depends on whether the run is still open. */
function phaseOf(settled: boolean): "settled" | "live" {
  return settled ? "settled" : "live";
}

function turnSummary(
  revert: CodingWorkbenchRuntimeRevertState,
  t: CodingWorkbenchTranslate,
): string {
  const indexOnly = indexOnlySummary(revert, t);
  if (indexOnly !== undefined) return indexOnly;
  const values = {
    count: revert.fileCount,
    additions: revert.additions,
    deletions: revert.deletions,
  };
  if (revert.staged) {
    const undone = t(
      revert.fileCount === 1
        ? "codingWorkbench.revert.staged.one"
        : "codingWorkbench.revert.staged",
      values,
    );
    // What the undo did to the paths the turn staged is said right beside the undo itself.
    if (revert.index === undefined) return undone;
    const indexKey = `codingWorkbench.revert.index.${revert.index}` as const;
    return `${undone} ${t(indexKey)}`;
  }
  return t(
    revert.fileCount === 1
      ? "codingWorkbench.revert.summary.one"
      : "codingWorkbench.revert.summary",
    values,
  );
}

// Nothing to undo or restore is noise, not a control: the row appears once there is something to
// act on. The bar still stays while a mutation is in flight or a confirmation is open.
function hasRevertTarget(revert: CodingWorkbenchRuntimeRevertState): boolean {
  return (
    revert.staged ||
    revert.fileCount > 0 ||
    (revert.indexPathCount ?? 0) > 0 ||
    revert.indexIncomplete === true
  );
}

function isRevertRowShown(revert: CodingWorkbenchRuntimeRevertState, engaged: boolean): boolean {
  return engaged || hasRevertTarget(revert);
}

interface RevertConfirmationState {
  /** The action whose confirmation is open, or `null`. */
  readonly open: CodingWorkbenchRuntimeRevertAction | null;
  readonly ask: () => void;
  readonly close: () => void;
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
}

// The confirmation describes one observed undo target, even when a new turn offers the same verb.
function useRevertConfirmation(
  action: CodingWorkbenchRuntimeRevertAction,
  scope: string | undefined,
  targetReady: boolean,
  busy: boolean,
): RevertConfirmationState {
  const [confirming, setConfirming] = useState<{
    readonly action: CodingWorkbenchRuntimeRevertAction;
    readonly scope: string | undefined;
  } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<"no" | "always" | "if-lost">("no");
  const open =
    targetReady && confirming?.action === action && confirming.scope === scope ? action : null;
  useEffect(() => {
    if (confirming !== null && open === null) {
      // Nobody asked for this: focus returns only when it went down with the confirmation.
      returnFocus.current = "if-lost";
      setConfirming(null);
    }
    if (returnFocus.current === "no" || open !== null || busy || !targetReady) return;
    const wanted = returnFocus.current === "always" || document.activeElement === document.body;
    returnFocus.current = "no";
    if (wanted) triggerRef.current?.focus();
  }, [confirming, open, busy, targetReady]);
  return {
    open,
    ask: (): void => setConfirming({ action, scope }),
    close: (): void => {
      returnFocus.current = "always";
      setConfirming(null);
    },
    triggerRef,
  };
}

function UnsettledNotice({ sendRefused }: { readonly sendRefused: boolean }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <section
      className={styles.cmpRevert}
      data-wide="true"
      aria-label={t("codingWorkbench.revert.region")}
    >
      <p role="alert" className={styles.cmpRevertSummary}>
        {t("codingWorkbench.revert.unsettled")}
        {sendRefused ? ` ${t("codingWorkbench.revert.unsettled.sendRefused")}` : ""}
      </p>
    </section>
  );
}

type UndoReason =
  CodingWorkbenchRuntimeRevertRunUnavailable | CodingWorkbenchRuntimeRevertUnavailable;

function UndoUnavailableNotice({
  reason,
  busy,
  onRevert,
}: Pick<CodingWorkbenchRevertBarProps, "busy" | "onRevert"> & {
  readonly reason: UndoReason;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const damaged = reason === "undo-record-damaged";
  const NoticeIcon = damaged ? Icons.alert : Icons.info;
  const singleLine =
    reason === "windows" || reason === "keiko-restarted" || reason === "run-stopped";
  return (
    <section
      className={styles.cmpRevert}
      data-wide="true"
      aria-label={t("codingWorkbench.revert.region")}
    >
      <InlineMessage
        tone={damaged ? "warn" : "info"}
        compact
        announce
        {...(damaged && !busy
          ? {
              close: {
                label: t("codingWorkbench.revert.interrupted.close"),
                onClose: (): void => onRevert("dismiss"),
              },
            }
          : {})}
        icon={<NoticeIcon size={18} />}
        title={
          damaged
            ? t("codingWorkbench.revert.damaged.title")
            : singleLine
              ? t(`codingWorkbench.revert.unavailable.${reason}`)
              : t("codingWorkbench.revert.unavailable.title")
        }
        body={singleLine ? undefined : t(`codingWorkbench.revert.unavailable.${reason}`)}
      />
    </section>
  );
}

function undoUnavailableReason(
  revert: CodingWorkbenchRuntimeRevertState | null,
  unavailable: CodingWorkbenchRuntimeRevertRunUnavailable | undefined,
): UndoReason | undefined {
  if (revert?.interrupted !== undefined) return undefined;
  return revert === null ? unavailable : revert.unavailable;
}

/**
 * Undo last request / Restore changes (B3, S04). One action is offered at a time: Restore while an
 * undo is staged, Undo otherwise. Each asks for a confirmation first, because both rewrite
 * workspace files; the confirmation is keyboard-operable (focus lands on Cancel, Escape cancels and
 * returns to the control). The outcome arrives as the run's next revision, which re-reads the
 * counts; a refused request is reported by the Workbench's standing action alert.
 */
export function CodingWorkbenchRevertBar({
  sendRefused,
  unavailable,
  ...row
}: CodingWorkbenchRevertBarProps): ReactNode {
  const reason = undoUnavailableReason(row.revert, unavailable);
  if (reason !== undefined)
    return <UndoUnavailableNotice reason={reason} busy={row.busy} onRevert={row.onRevert} />;
  if (row.revert?.interrupted !== undefined)
    return (
      <InterruptedRevertNotice
        interrupted={row.revert.interrupted}
        busy={row.busy}
        onAnswer={row.onRevert}
      />
    );
  // Nothing is offered while the files settle neither state: the notice names the two ways out.
  return row.revert?.unsettled === true ? (
    <UnsettledNotice sendRefused={sendRefused === true} />
  ) : (
    <RevertRow
      {...row}
      action={row.revert?.staged === true ? "restore" : "undo"}
      canAct={row.revert !== null && row.revert.restoreUnavailable !== true}
    />
  );
}

function RevertRow({
  revert,
  scope,
  settled = false,
  inCard = false,
  busy,
  applying = busy,
  onRevert,
  canAct,
  action,
}: Omit<CodingWorkbenchRevertBarProps, "sendRefused" | "unavailable"> & {
  readonly canAct: boolean;
  readonly action: CodingWorkbenchRuntimeRevertAction;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const confirmation = useRevertConfirmation(action, scope, canAct, busy);
  const engaged = applying || confirmation.open !== null;
  if (revert === null || !isRevertRowShown(revert, engaged)) return null;
  const summary = rowText(revert, { applying, inCard, settled }, t);
  return (
    <section
      className={styles.cmpRevert}
      data-wide={summary !== "" || engaged}
      aria-label={t("codingWorkbench.revert.region")}
    >
      <output className={styles.cmpRevertSummary}>{summary}</output>
      {canAct ? (
        <RevertControl
          action={action}
          revert={revert}
          settled={settled}
          inCard={inCard}
          busy={busy}
          confirmation={confirmation}
          onRevert={onRevert}
        />
      ) : null}
    </section>
  );
}

function RevertControl({
  action,
  revert,
  settled,
  inCard,
  busy,
  confirmation,
  onRevert,
}: {
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly revert: CodingWorkbenchRuntimeRevertState;
  readonly settled: boolean;
  readonly inCard: boolean;
  readonly busy: boolean;
  readonly confirmation: RevertConfirmationState;
  readonly onRevert: CodingWorkbenchRevertBarProps["onRevert"];
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { open, close } = confirmation;
  if (open === null)
    return (
      <RevertTrigger
        action={action}
        quiet={inCard && action === "undo"}
        blocked={busy || !hasRevertTarget(revert)}
        confirmation={confirmation}
        t={t}
      />
    );
  return (
    <RevertConfirmation
      key={JSON.stringify(revert.unattributed?.paths)}
      action={open}
      text={confirmationText(open, revert, settled, t)}
      unattributed={open === "undo" ? revert.unattributed : undefined}
      busy={busy}
      requiresChoice={revert.fileCount === revert.unattributed?.count}
      onConfirm={(paths) => {
        close();
        if (paths.length > 0) onRevert(open, paths);
        else onRevert(open);
      }}
      onCancel={close}
      t={t}
    />
  );
}

/** Not natively disabled: a short refresh would drop the focus a person has here. */
function RevertTrigger({
  action,
  quiet,
  blocked,
  confirmation,
  t,
}: {
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly quiet: boolean;
  readonly blocked: boolean;
  readonly confirmation: RevertConfirmationState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <Button
      ref={confirmation.triggerRef}
      variant={quiet ? "ghost" : "default"}
      aria-label={t(TRIGGER_KEYS[action].name)}
      aria-disabled={blocked}
      onClick={blocked ? undefined : confirmation.ask}
    >
      {t(TRIGGER_KEYS[action].label)}
    </Button>
  );
}

const TRIGGER_KEYS = {
  undo: { label: "codingWorkbench.revert.undo.short", name: "codingWorkbench.revert.undo" },
  restore: { label: "codingWorkbench.revert.restore", name: "codingWorkbench.revert.restore" },
} as const satisfies Record<
  CodingWorkbenchRuntimeRevertAction,
  Record<"label" | "name", CodingWorkbenchMessageKey>
>;

function undoLead(
  { fileCount }: CodingWorkbenchRuntimeRevertState,
  t: CodingWorkbenchTranslate,
): string {
  if (fileCount === 0) return t("codingWorkbench.revert.undo.confirm.index");
  return fileCount === 1
    ? t("codingWorkbench.revert.undo.confirm.one")
    : t("codingWorkbench.revert.undo.confirm", { count: fileCount });
}

function confirmationText(
  action: CodingWorkbenchRuntimeRevertAction,
  revert: CodingWorkbenchRuntimeRevertState,
  settled: boolean,
  t: CodingWorkbenchTranslate,
): string {
  if (action === "restore") return t("codingWorkbench.revert.restore.confirm");
  const lead =
    revert.unattributed === undefined
      ? undoLead(revert, t)
      : t("codingWorkbench.revert.undo.selection");
  // No promise of a Restore beside files Keiko may not be able to restore.
  if (revert.unattributed !== undefined)
    return settled ? lead : `${lead} ${t("codingWorkbench.revert.undo.confirm.stops")}`;
  const next = t(`codingWorkbench.revert.undo.confirm.${phaseOf(settled)}`);
  return `${lead} ${next}`;
}

// The question only names the files; the lists around it open them.
const NOTHING_TO_OPEN: TurnChanges = { status: "idle", files: [], totalFiles: 0 };

/** Only an explicit choice on this confirmation can include an uncertain path. */
function UnattributedFiles({
  selection,
  files,
  textId,
  listId,
}: {
  readonly selection: TurnFileSelection;
  readonly files: CodingWorkbenchRuntimeUnattributedFiles;
  readonly textId: string;
  readonly listId: string;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const { count, paths } = files;
  return (
    <div className={styles.cmpRevertUnattributed}>
      <p id={textId} className={styles.cmpRevertConfirmText}>
        {t("codingWorkbench.revert.undo.unattributed")}
      </p>
      <div id={listId}>
        {paths.length === 0 ? (
          t("codingWorkbench.turnSummary.files.unlisted", { count })
        ) : (
          <CodingWorkbenchTurnFiles
            selection={selection}
            list={{ kind: "request", files: paths.map((path) => ({ path })), count }}
            changes={NOTHING_TO_OPEN}
            onOpen={() => undefined}
          />
        )}
      </div>
    </div>
  );
}

interface RevertConfirmationProps {
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly text: string;
  readonly unattributed: CodingWorkbenchRuntimeUnattributedFiles | undefined;
  readonly busy: boolean;
  readonly requiresChoice: boolean;
  readonly onConfirm: (paths: readonly string[]) => void;
  readonly onCancel: () => void;
  readonly t: CodingWorkbenchTranslate;
}

function useRevertSelection(onCancel: () => void): {
  readonly paths: readonly string[];
  readonly toggle: (path: string) => void;
  readonly cancelRef: RefObject<HTMLButtonElement | null>;
  readonly onKeyDown: (event: KeyboardEvent<HTMLFieldSetElement>) => void;
} {
  const [paths, setPaths] = useState<readonly string[]>([]);
  function toggle(path: string): void {
    setPaths((previous) =>
      previous.includes(path) ? previous.filter((file) => file !== path) : [...previous, path],
    );
  }
  const cancelRef = useRef<HTMLButtonElement>(null);
  // The safe choice takes focus, so a stray Enter or Space never rewrites the workspace.
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLFieldSetElement>): void => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    onCancel();
  };
  return { paths, toggle, cancelRef, onKeyDown };
}

function RevertConfirmation({
  action,
  text,
  unattributed,
  busy,
  requiresChoice,
  onConfirm,
  onCancel,
  t,
}: RevertConfirmationProps): ReactNode {
  const textId = useId();
  const namedId = useId();
  const listId = useId();
  const named = unattributed !== undefined;
  const { paths, toggle, cancelRef, onKeyDown } = useRevertSelection(onCancel);
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape cancels from any control inside the group; the buttons are the interactive elements.
    <fieldset
      className={styles.cmpRevertConfirm}
      aria-labelledby={named ? `${textId} ${namedId}` : textId}
      aria-describedby={named ? listId : undefined}
      onKeyDown={onKeyDown}
    >
      <p id={textId} className={styles.cmpRevertConfirmText}>
        {text} {action === "undo" ? t("codingWorkbench.revert.sessionOnly") : null}
      </p>
      {named ? (
        <UnattributedFiles
          selection={{ paths, toggle }}
          files={unattributed}
          textId={namedId}
          listId={listId}
        />
      ) : null}
      <div className={styles.cmpRevertActions}>
        <Button ref={cancelRef} onClick={onCancel}>
          {t("codingWorkbench.revert.cancel")}
        </Button>
        <Button
          disabled={busy || (requiresChoice && paths.length === 0)}
          onClick={() => onConfirm(paths)}
        >
          {t(`codingWorkbench.revert.${action}.confirmAction`)}
        </Button>
      </div>
    </fieldset>
  );
}
