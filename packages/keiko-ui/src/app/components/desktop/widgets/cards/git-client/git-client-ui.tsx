"use client";

import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { GitRepositoryStatusResponse } from "@/lib/types";

// Shared presentational primitives for the Git client staging + commit surface (Issue #1575,
// Epic #1571). Carried forward in behaviour from the removed GovernedGitFlowCard (contract §2
// "replace"): the status pill, the uppercase field label, the typed-code list, and the
// mutation-outcome banner. Every primitive conveys state through text + icon, never colour alone
// (WCAG 1.4.1), and styles compose existing globals.css tokens via inline styles (ADR-0051). The
// "Git Window" redesign migrated the palette to the design-system tokens (--ok/--warn/--danger/
// --info, --fg*, --inset, --line). See ADR-0098 for the git-client window conventions.

import type { CSSProperties, ReactNode } from "react";
import { Icons } from "../../../Icons";
import { InlineMessage } from "../../shared/InlineMessage";
import { STATUS_LABEL, violationLabel } from "./git-client-seam";
import type { GitMutationOutcome } from "./git-client-seam";
import { PREVIEW_STYLE, SECONDARY_BTN, SUBTLE_TEXT_STYLE } from "./git-client-styles";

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

function toneColor(tone: PillTone): string {
  switch (tone) {
    case "success":
      return "var(--ok)";
    case "warning":
      return "var(--warn)";
    case "danger":
      return "var(--danger)";
    case "info":
      return "var(--info)";
    case "accent":
      return "var(--accent-text)";
    case "neutral":
      return "var(--fg-muted)";
  }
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

function retryStyle(className: string | undefined, busy: boolean): CSSProperties | undefined {
  const base = className === undefined ? SECONDARY_BTN : undefined;
  return busy ? { ...base, opacity: 0.6, cursor: "default" } : base;
}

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
  /** A surface with its own button style passes it; the busy look then comes from that style. */
  readonly className?: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <GitRetryButton
      label={t("gitDelivery.action.retry")}
      name={t("gitClientWindow.read.retryNamed", { read: t(`chat.processing.${read}`) })}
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
  style,
}: {
  readonly label: string;
  readonly name?: string | undefined;
  readonly busy: boolean;
  readonly onRetry: () => void;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
}): ReactNode {
  return (
    <button
      type="button"
      className={className}
      style={{ ...retryStyle(className, busy), ...style }}
      aria-label={name}
      aria-disabled={busy || undefined}
      aria-busy={busy || undefined}
      onClick={busy ? undefined : onRetry}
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
  const color = toneColor(tone);
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        width: "fit-content",
        padding: "3px 10px",
        borderRadius: 999,
        border: `1px solid color-mix(in oklch, ${color} 42%, transparent)`,
        background:
          tone === "neutral" ? "var(--inset)" : `color-mix(in oklch, ${color} 12%, transparent)`,
        color,
        font: "600 11px var(--font-ui)",
        whiteSpace: "nowrap",
      }}
    >
      <span
        aria-hidden="true"
        style={{ width: 6, height: 6, borderRadius: "50%", background: "currentColor" }}
      />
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
      <p
        style={{
          margin: "0 0 6px",
          font: "600 11px var(--font-ui)",
          color: "var(--fg-faint)",
          textTransform: "uppercase",
          letterSpacing: "0.03em",
        }}
      >
        {label}
      </p>
      <ul style={{ margin: 0, paddingLeft: 18, font: "400 12px var(--font-ui)" }}>
        {items.map((item) => (
          <li key={item.key} style={{ color: "var(--fg)", lineHeight: 1.5 }}>
            <InfoIcon size={11} /> {item.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

function outcomeTone(status: GitMutationOutcome["status"]): PillTone {
  if (status === "succeeded") return "success";
  if (status === "approval-required" || status === "recovery-required") return "warning";
  if (status === "blocked" || status === "failed") return "danger";
  return "neutral";
}

export function outcomeRingColor(tone: PillTone): string {
  let color: string;
  switch (tone) {
    case "success":
      color = "color-mix(in oklch, var(--ok) 42%, var(--line))";
      break;
    case "warning":
      color = "color-mix(in oklch, var(--warn) 42%, var(--line))";
      break;
    case "danger":
      color = "color-mix(in oklch, var(--danger) 42%, var(--line))";
      break;
    default:
      color = "var(--line)";
  }
  return color;
}

// The local index and branch actions a concurrent Git operation on the same repository can refuse.
// A delivery or merge `conflict` is a different cause with its own recovery, so it never reads busy.
const LOCAL_REPOSITORY_ACTIONS: ReadonlySet<string> = new Set([
  "stage",
  "unstage",
  "commit",
  "branch-create",
  "branch-switch",
]);

// #4444: the existing closed failure code identifies the recovery; never infer it from stderr. A
// local `conflict` is another Git operation on this repository (a held lock, a moved head or index),
// said in words because with parallel Workbenches it is an ordinary moment (owner decision
// 2026-12-12).
function failureRecovery(outcome: GitMutationOutcome): "signing" | "busy" | null {
  if (outcome.status === "blocked" && outcome.blockReason === "checkout-busy") return "busy";
  if (outcome.status !== "recovery-required" && outcome.status !== "failed") return null;
  if (outcome.actionKind === "commit" && outcome.executionErrorCode === "signature-failed")
    return "signing";
  const local = LOCAL_REPOSITORY_ACTIONS.has(outcome.actionKind);
  return local && outcome.executionErrorCode === "conflict" ? "busy" : null;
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
      <div
        data-testid={testid}
        role="alert"
        style={{
          ...PREVIEW_STYLE,
          boxShadow: "inset 0 0 0 1px color-mix(in oklch, var(--danger) 48%, var(--line))",
          background: "color-mix(in oklch, var(--danger) 10%, var(--inset))",
        }}
      >
        <StatusPill tone="danger">
          <InfoIcon size={11} /> {tUi("gitClientWindow.ui.error")}
        </StatusPill>
        <p style={{ ...SUBTLE_TEXT_STYLE, color: "var(--fg)" }}>{error}</p>
      </div>
    );
  }
  if (outcome === null) return null;
  const tone = outcomeTone(outcome.status);
  const recovery = failureRecovery(outcome);
  const signingFailure = recovery === "signing";
  const codes: readonly string[] = [
    ...(outcome.blockReason !== undefined && recovery !== "busy"
      ? [`reason: ${outcome.blockReason}`]
      : []),
    ...(outcome.preflightFindingCodes ?? []).map((c) => `preflight: ${c}`),
    ...(outcome.requiredApprovers ?? []).map((a) => `approver: ${a}`),
    ...(outcome.executionErrorCode !== undefined && !signingFailure
      ? [`error: ${outcome.executionErrorCode}`]
      : []),
    ...(outcome.messageViolations ?? []).map((v) => violationLabel(v)),
  ];
  const ringColor = outcomeRingColor(tone);
  return (
    // The banner is block-level structure (a pill, a headline, a code list), which <output> —
    // phrasing content — may not contain, so the container stays a plain <div>; a bare <div>
    // carries no role, so S6819 has nothing to rewrite. The live region is the concise headline
    // instead of the whole subtree: that <output> owns role="status" natively, and a danger
    // outcome still overrides the role to "alert" so it keeps its assertive announcement.
    // PREVIEW_STYLE declares display:flex, so the headline stays a blockified flex item.
    <div
      data-testid={testid}
      style={{ ...PREVIEW_STYLE, boxShadow: `inset 0 0 0 1px ${ringColor}` }}
    >
      <StatusPill tone={tone}>
        <CheckIcon size={11} /> {STATUS_LABEL[outcome.status]}
      </StatusPill>
      <output
        data-testid={`${testid}-headline`}
        role={tone === "danger" ? "alert" : undefined}
        style={{ margin: 0, font: "600 13px var(--font-ui)", color: "var(--fg)" }}
      >
        {outcome.actionKind}: {STATUS_LABEL[outcome.status]}
        {signingFailure ? ` ${tUi("gitClientWindow.ui.commitSigningRecovery")}` : null}
        {recovery === "busy" ? ` ${tUi("gitClientWindow.ui.repositoryBusy")}` : null}
        {outcome.executionNote === "recorded-despite-late-error"
          ? ` ${tUi("gitClientWindow.ui.commitLateError")}`
          : null}
      </output>
      {codes.length > 0 ? (
        <ul style={{ margin: 0, paddingLeft: 18, font: "400 11px var(--font-ui)" }}>
          {codes.map((code) => (
            <li key={code} style={{ color: "var(--fg-muted)", lineHeight: 1.5 }}>
              {code}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
