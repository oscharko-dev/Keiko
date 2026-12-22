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

import type { ReactNode } from "react";
import { Icons } from "../../../Icons";
import { STATUS_LABEL, violationLabel } from "./git-client-seam";
import type { GitMutationOutcome } from "./git-client-seam";
import { PREVIEW_STYLE, SECONDARY_BTN, SUBTLE_TEXT_STYLE } from "./git-client-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const InfoIcon = Icons.info;
const CheckIcon = Icons.check;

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
}

export function GitReadTimeout({
  onRetry,
  label,
}: {
  readonly onRetry: () => void;
  readonly label?: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <div
      style={{
        ...SUBTLE_TEXT_STYLE,
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: 8,
      }}
    >
      {label === undefined ? null : <span>{label}</span>}
      <output>{t("chat.git.reason.timedOut")}</output>
      <button type="button" style={SECONDARY_BTN} onClick={onRetry}>
        {t("gitDelivery.action.retry")}
      </button>
    </div>
  );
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
