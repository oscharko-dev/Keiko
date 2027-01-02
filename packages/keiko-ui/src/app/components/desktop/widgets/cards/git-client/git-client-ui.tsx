"use client";

import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import type { GitRepositoryStatusResponse } from "@/lib/types";

// Shared presentational primitives for the Git client staging + commit surface (Issue #1575,
// Epic #1571). Carried forward in behaviour from the removed GovernedGitFlowCard (contract §2
// "replace"): the status pill, the uppercase field label, the typed-code list, and the
// mutation-outcome banner. Every primitive conveys state through text + icon, never colour alone
// (WCAG 1.4.1); GitClient.module.css draws it on the design-system tokens (#4967). See
// ADR-0098 for the git-client window conventions.

import type { ReactNode } from "react";
import { Icons } from "../../../Icons";
import { InlineMessage } from "../../shared/InlineMessage";
import type { GitMutationOutcome } from "./git-client-seam";
import { Button } from "../../shared/Button";
import styles from "./GitClient.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const InfoIcon = Icons.info;
const CheckIcon = Icons.check;
const ErrorIcon = Icons.error;
const ClockIcon = Icons.clock;

export type PillTone = "neutral" | "accent" | "success" | "warning" | "danger" | "info";

export function hasRepositoryConflicts(status: GitRepositoryStatusResponse | null): boolean {
  return (
    status !== null &&
    (status.conflictedCount > 0 || status.changes.some((change) => change.conflicted))
  );
}

export interface BranchReadFailure {
  readonly message: string;
  readonly timedOut: boolean;
  /** A new read of the same thing is running; the failure stays until that one settled. */
  readonly busy: boolean;
}

/** The reads of the Git window that say so when they fail, named as Chat names them. */
export type GitReadName =
  "gitStatus" | "gitBranches" | "gitSummary" | "gitRemotes" | "gitHistory" | "gitDiff";

// What a busy Retry looks like on a surface that brings its own button; the shared Button has it.
const BUSY_RETRY_STYLE = { opacity: 0.6, cursor: "default" } as const;

/**
 * Retry of one failed read. It stays in place while the read runs, so the keyboard keeps its
 * focus, and its accessible name says which read it repeats.
 */
export function GitReadRetry({
  read,
  busy,
  onRetry,
  className,
}: {
  readonly read: GitReadName;
  readonly busy: boolean;
  readonly onRetry: () => void;
  /** Files and the Editor pass their own button style; the Git window uses the shared Button. */
  readonly className?: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const action =
    read === "gitRemotes" ? t("gitClientWindow.remotes.read") : t(`chat.processing.${read}`);
  return (
    <GitRetryButton
      label={t("gitDelivery.action.retry")}
      name={t("gitClientWindow.read.retryNamed", { read: action })}
      busy={busy}
      onRetry={onRetry}
      className={className}
    />
  );
}

export function GitRetryButton({
  label,
  name,
  busy,
  onRetry,
  className,
}: {
  readonly label: string;
  readonly name?: string | undefined;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly className?: string | undefined;
}): ReactNode {
  const retry = {
    "aria-label": name,
    "aria-disabled": busy || undefined,
    "aria-busy": busy || undefined,
    onClick: busy ? undefined : onRetry,
  };
  if (className === undefined) return <Button {...retry}>{label}</Button>;
  return (
    <button
      type="button"
      className={className}
      style={busy ? BUSY_RETRY_STYLE : undefined}
      {...retry}
    >
      {label}
    </button>
  );
}

/** A failed read, beside the place it should have filled (design-system/git-window.html#reads). */
export function GitReadNotice({
  read,
  message,
  note,
  timedOut,
  busy,
  onRetry,
}: {
  readonly read: GitReadName;
  /** Why it failed. A read that ran out of time says that instead. */
  readonly message?: string | undefined;
  /**
   * Set when nothing failed and the read is unavailable: a calm note with this second line. It
   * stays this component, so the retry keeps the keyboard focus when one kind turns into the other.
   */
  readonly note?: string | undefined;
  readonly timedOut: boolean;
  readonly busy: boolean;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const look = readNoticeLook(timedOut, note !== undefined);
  const failed = !timedOut && note === undefined;
  return (
    <InlineMessage
      compact
      // messages.html: what blocks is an alert, a calm hint is announced politely.
      role={failed ? "alert" : undefined}
      announce={!failed}
      tone={look.tone}
      icon={<look.Icon size={16} />}
      title={timedOut ? t("chat.git.reason.timedOut") : (message ?? "")}
      body={note}
      actions={<GitReadRetry read={read} busy={busy} onRetry={onRetry} />}
    />
  );
}

function readNoticeLook(
  timedOut: boolean,
  calm: boolean,
): { readonly tone: "hint" | "info" | "danger"; readonly Icon: typeof ClockIcon } {
  if (timedOut) return { tone: "hint", Icon: ClockIcon };
  return calm ? { tone: "info", Icon: InfoIcon } : { tone: "danger", Icon: ErrorIcon };
}

export function StatusPill({
  children,
  tone = "neutral",
}: {
  readonly children: ReactNode;
  readonly tone?: PillTone;
}): ReactNode {
  return (
    <span className={styles.cmpPill} data-tone={tone}>
      <span aria-hidden="true" className={styles.cmpPillDot} />
      {children}
    </span>
  );
}

// A labelled list of typed codes (quality warnings, message-policy violations, preflight findings).
// Renders nothing when empty so the policy preview stays compact.
export function CodeList({
  label,
  testid,
  items,
}: {
  readonly label: string;
  readonly testid: string;
  readonly items: readonly { readonly key: string; readonly text: string }[];
}): ReactNode {
  if (items.length === 0) return null;
  return (
    <div data-testid={testid}>
      <p className={styles.cmpFieldLabel}>{label}</p>
      <ul className={styles.cmpCodes}>
        {items.map((item) => (
          <li key={item.key}>
            <InfoIcon size={11} /> {item.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function outcomeTone(status: GitMutationOutcome["status"]): PillTone {
  if (status === "succeeded") return "success";
  if (status === "failed") return "danger";
  if (status === "blocked" || status === "approval-required" || status === "recovery-required")
    return "warning";
  return "neutral";
}

// Spoken urgency follows the outcome, independently of the card's visual tone.
function outcomeAnnouncementRole(status: GitMutationOutcome["status"]): "alert" | undefined {
  return status === "blocked" || status === "failed" ? "alert" : undefined;
}

// The local index and branch actions a concurrent Git operation on the same repository can refuse.
// A delivery or merge `conflict` is a different cause with its own recovery, so it never reads busy.
const LOCAL_REPOSITORY_ACTIONS = [
  "stage",
  "unstage",
  "commit",
  "branch-create",
  "branch-switch",
] as const;

function localRepositoryAction(
  kind: GitMutationOutcome["actionKind"],
): (typeof LOCAL_REPOSITORY_ACTIONS)[number] | undefined {
  return LOCAL_REPOSITORY_ACTIONS.find((action) => action === kind);
}

function branchRecovery(
  outcome: GitMutationOutcome,
): "branchName" | "branchExists" | "overwrite" | null {
  if (outcome.actionKind === "branch-switch" && outcome.executionErrorCode === "switch-overwrite")
    return "overwrite";
  if (outcome.actionKind !== "branch-create") return null;
  if (outcome.preflightFindingCodes?.includes("branch-already-exists")) return "branchExists";
  return outcome.executionErrorCode === "precondition-failed" ? "branchName" : null;
}

// #4444: the existing closed failure code identifies the recovery; never infer it from stderr. A
// local `conflict` is another Git operation on this repository (a held lock, a moved head or index),
// said in words because with parallel Workbenches it is an ordinary moment (owner decision
// 2026-12-12). A crash can leave such a lock behind for good, and Keiko releases only its own, so
// `locked` also says how the person ends it.
function failureRecovery(
  outcome: GitMutationOutcome,
): "branchName" | "branchExists" | "overwrite" | "signing" | "busy" | "undo" | "locked" | null {
  if (outcome.status === "blocked" && outcome.blockReason === "checkout-busy")
    return outcome.heldBy === "offered-undo" ? "undo" : "busy";
  if (outcome.status !== "recovery-required" && outcome.status !== "failed")
    return branchRecovery(outcome);
  if (outcome.actionKind === "commit" && outcome.executionErrorCode === "signature-failed")
    return "signing";
  const local = localRepositoryAction(outcome.actionKind) !== undefined;
  return local && outcome.executionErrorCode === "conflict" ? "locked" : branchRecovery(outcome);
}

const RECOVERY_TEXTS = {
  overwrite: ["chat.git.reason.switchOverwrite"],
  branchName: ["gitClientWindow.ui.checkBranchName"],
  branchExists: ["gitClientWindow.ui.branchExists"],
  signing: ["gitClientWindow.ui.commitSigningRecovery"],
  busy: ["gitClientWindow.ui.repositoryBusy"],
  undo: ["gitClientWindow.ui.offeredUndo"],
  locked: ["gitClientWindow.ui.repositoryBusy", "gitClientWindow.ui.leftoverLock"],
} as const;

/** Every typed reason, finding, approver and violation behind an outcome, each as one line. */
function outcomeCodes(
  outcome: GitMutationOutcome,
  recovery: ReturnType<typeof failureRecovery>,
  t: OptionalWidgetTranslate,
): readonly string[] {
  const { blockReason, executionErrorCode } = outcome;
  return [
    ...(blockReason !== undefined && recovery !== "busy" && recovery !== "undo"
      ? [t("gitClientWindow.outcome.code.reason", { code: blockReason })]
      : []),
    ...(outcome.preflightFindingCodes ?? []).map((code) =>
      t("gitClientWindow.outcome.code.preflight", { code }),
    ),
    ...(outcome.requiredApprovers ?? []).map((code) =>
      t("gitClientWindow.outcome.code.approver", { code }),
    ),
    ...(executionErrorCode !== undefined && recovery !== "signing" && recovery !== "overwrite"
      ? [t("gitClientWindow.outcome.code.error", { code: executionErrorCode })]
      : []),
    ...(outcome.messageViolations ?? []).map((code) => t(`commitComposer.violation.${code}`)),
  ];
}

// Renders the result of a stage / unstage / commit mutation (or a transport error). Shows the
// action kind + outcome label and every typed reason/finding/approver code as text.
export function MutationOutcome({
  outcome,
  error,
  testid = "git-outcome",
}: {
  readonly outcome: GitMutationOutcome | null;
  readonly error: string | null;
  readonly testid?: string;
}): ReactNode {
  const tUi = useOptionalWidgetTranslate();
  if (error !== null) {
    return (
      <div data-testid={testid} role="alert" className={styles.cmpCard} data-tone="danger">
        <StatusPill tone="danger">
          <InfoIcon size={11} /> {tUi("gitClientWindow.ui.error")}
        </StatusPill>
        <p className={`${styles.cmpText} ${styles.cmpTextStrong}`}>{error}</p>
      </div>
    );
  }
  if (outcome === null) return null;
  const tone = outcomeTone(outcome.status);
  const recovery = failureRecovery(outcome);
  const codes = outcomeCodes(outcome, recovery, tUi);
  const status = tUi(`gitClientWindow.outcome.status.${outcome.status}`);
  const action = localRepositoryAction(outcome.actionKind);
  return (
    // The banner is block-level structure (a pill, a headline, a code list), which <output> —
    // phrasing content — may not contain, so the container stays a plain <div>; a bare <div>
    // carries no role, so S6819 has nothing to rewrite. The live region is the concise headline
    // instead of the whole subtree. A failed or blocked action keeps its assertive announcement
    // through role="alert". The visual warning for a blocked action is independent of the role.
    // cmpCard declares display:flex, so the headline stays a blockified flex item.
    <div data-testid={testid} className={styles.cmpCard} data-outcome={tone}>
      <StatusPill tone={tone}>
        <CheckIcon size={11} /> {status}
      </StatusPill>
      <output
        data-testid={`${testid}-headline`}
        role={outcomeAnnouncementRole(outcome.status)}
        className={styles.cmpOutcomeHeadline}
      >
        {action === undefined
          ? outcome.actionKind
          : tUi(`gitClientWindow.outcome.action.${action}`)}
        : {status}
        {recovery === null ? null : RECOVERY_TEXTS[recovery].map((key) => ` ${tUi(key)}`)}
        {outcome.executionNote === "recorded-despite-late-error"
          ? ` ${tUi("gitClientWindow.ui.commitLateError")}`
          : null}
      </output>
      {codes.length > 0 ? (
        <ul className={styles.cmpCodes}>
          {codes.map((code) => (
            <li key={code}>{code}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
