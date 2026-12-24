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
  CodingWorkbenchRuntimeRevertAction,
  CodingWorkbenchRuntimeRevertState,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import windowStyles from "./CodingWorkbenchWindow.module.css";
import styles from "./CodingWorkbenchRevert.module.css";

const InfoIcon = Icons.info;

export interface CodingWorkbenchRevertBarProps {
  /** Counts of the newest turn or of the staged undo; `null` when the run offers no undo. */
  readonly revert: CodingWorkbenchRuntimeRevertState | null;
  /** The observed run revision and worktree refresh this confirmation describes. */
  readonly scope?: string | undefined;
  /** A runtime mutation is in flight: the control waits instead of racing it. */
  readonly busy: boolean;
  /**
   * The in-flight mutation is this bar's own undo or restore (default: any `busy` one). Another
   * mutation, a new turn's start for one, only waits the control and never reads "Applying…".
   */
  readonly applying?: boolean;
  readonly onRevert: (action: CodingWorkbenchRuntimeRevertAction) => void;
  /** The last send was refused as an invalid intent; while a revert is unsettled this is why. */
  readonly sendRefused?: boolean;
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
    <section className={styles.cmpRevert} aria-label={t("codingWorkbench.revert.region")}>
      <p role="alert" className={styles.cmpRevertSummary}>
        {t("codingWorkbench.revert.unsettled")}
        {sendRefused ? ` ${t("codingWorkbench.revert.unsettled.sendRefused")}` : ""}
      </p>
    </section>
  );
}

// Where the server offers no Undo for a turn that changed files (design-system/messages.html#mapping).
function UndoUnavailableNotice(): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <InlineMessage
      tone="info"
      compact
      announce
      icon={<InfoIcon size={18} />}
      title={t("codingWorkbench.revert.unavailable.sandbox")}
    />
  );
}

/**
 * Undo last turn / Restore changes (B3, S04). One action is offered at a time: Restore while an
 * undo is staged, Undo otherwise. Each asks for a confirmation first, because both rewrite
 * workspace files; the confirmation is keyboard-operable (focus lands on Cancel, Escape cancels and
 * returns to the control). The outcome arrives as the run's next revision, which re-reads the
 * counts; a refused request is reported by the Workbench's standing action alert.
 */
export function CodingWorkbenchRevertBar({
  sendRefused,
  ...row
}: CodingWorkbenchRevertBarProps): ReactNode {
  if (row.revert?.unavailable === "windows-sandbox") return <UndoUnavailableNotice />;
  // Nothing is offered while the files settle neither state: the notice names the two ways out.
  return row.revert?.unsettled === true ? (
    <UnsettledNotice sendRefused={sendRefused === true} />
  ) : (
    <RevertRow {...row} />
  );
}

function RevertRow({
  revert,
  scope,
  busy,
  applying = busy,
  onRevert,
}: Omit<CodingWorkbenchRevertBarProps, "sendRefused">): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const action: CodingWorkbenchRuntimeRevertAction = revert?.staged === true ? "restore" : "undo";
  const confirmation = useRevertConfirmation(action, scope, revert !== null, busy);
  const { open } = confirmation;
  if (revert === null || !isRevertRowShown(revert, applying || open !== null)) return null;
  return (
    <section className={styles.cmpRevert} aria-label={t("codingWorkbench.revert.region")}>
      <output className={styles.cmpRevertSummary}>
        {applying ? t("codingWorkbench.revert.busy") : summaryText(revert, t)}
      </output>
      {open === null ? (
        <RevertTrigger
          action={action}
          blocked={busy || !hasRevertTarget(revert)}
          confirmation={confirmation}
          t={t}
        />
      ) : (
        <RevertConfirmation
          action={open}
          busy={busy}
          onConfirm={() => {
            confirmation.close();
            onRevert(open);
          }}
          onCancel={confirmation.close}
          t={t}
        />
      )}
    </section>
  );
}

/** Not natively disabled: a short refresh would drop the focus a person has here. */
function RevertTrigger({
  action,
  blocked,
  confirmation,
  t,
}: {
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly blocked: boolean;
  readonly confirmation: RevertConfirmationState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <button
      ref={confirmation.triggerRef}
      className={windowStyles.button}
      type="button"
      aria-disabled={blocked}
      onClick={blocked ? undefined : confirmation.ask}
    >
      {t(TRIGGER_KEYS[action])}
    </button>
  );
}

const TRIGGER_KEYS = {
  undo: "codingWorkbench.revert.undo",
  restore: "codingWorkbench.revert.restore",
} as const satisfies Record<CodingWorkbenchRuntimeRevertAction, CodingWorkbenchMessageKey>;

const CONFIRMATION_KEYS = {
  undo: {
    text: "codingWorkbench.revert.undo.confirm",
    action: "codingWorkbench.revert.undo.confirmAction",
  },
  restore: {
    text: "codingWorkbench.revert.restore.confirm",
    action: "codingWorkbench.revert.restore.confirmAction",
  },
} as const satisfies Record<
  CodingWorkbenchRuntimeRevertAction,
  Record<"text" | "action", CodingWorkbenchMessageKey>
>;

interface RevertConfirmationProps {
  readonly action: CodingWorkbenchRuntimeRevertAction;
  readonly busy: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
  readonly t: CodingWorkbenchTranslate;
}

function RevertConfirmation({
  action,
  busy,
  onConfirm,
  onCancel,
  t,
}: RevertConfirmationProps): ReactNode {
  const textId = useId();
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
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape cancels from any control inside the group; the buttons are the interactive elements.
    <fieldset className={styles.cmpRevertConfirm} aria-labelledby={textId} onKeyDown={onKeyDown}>
      <p id={textId} className={styles.cmpRevertConfirmText}>
        {t(CONFIRMATION_KEYS[action].text)}
      </p>
      <div className={styles.cmpRevertActions}>
        <button ref={cancelRef} className={windowStyles.button} type="button" onClick={onCancel}>
          {t("codingWorkbench.revert.cancel")}
        </button>
        <button
          className={`${windowStyles.button} ${windowStyles.buttonPrimary}`}
          type="button"
          disabled={busy}
          onClick={onConfirm}
        >
          {t(CONFIRMATION_KEYS[action].action)}
        </button>
      </div>
    </fieldset>
  );
}
