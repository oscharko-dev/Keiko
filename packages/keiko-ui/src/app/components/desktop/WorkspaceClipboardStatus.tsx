"use client";

import type { ReactNode } from "react";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import type {
  WorkspaceClipboardCaptureResult,
  WorkspaceClipboardPasteResult,
} from "./hooks/useWorkspace.types";
import clipboardStatusStyles from "./WorkspaceClipboardStatus.module.css";

export type WorkspaceClipboardOutcome =
  | { readonly action: "copy" | "cut"; readonly result: WorkspaceClipboardCaptureResult }
  | { readonly action: "paste"; readonly result: WorkspaceClipboardPasteResult };

export interface WorkspaceClipboardStatusState {
  readonly outcome: WorkspaceClipboardOutcome;
  readonly nonce: number;
}

function describeClipboardCaptureBase(
  t: I18nTranslate,
  action: "copy" | "cut",
  captured: number,
): string {
  if (action === "copy") {
    return captured === 1
      ? t("workspace.clipboard.copied.one")
      : t("workspace.clipboard.copied.many", { count: captured });
  }
  return captured === 1
    ? t("workspace.clipboard.cut.one")
    : t("workspace.clipboard.cut.many", { count: captured });
}

// Issue #2150 follow-up — every copy/cut outcome gets a user-visible reason.
// ADR-0123 D5 skips windows that cannot be duplicated (singleton, keyed, and
// minimized/maximized descriptors); before this, that skip was a silent no-op
// indistinguishable from a broken feature.
// The reason clause for the windows a capture did not take. `skipped` and
// `overflow` are separate counts on purpose: a window that CANNOT be duplicated
// and one that merely exceeded the per-copy cap need different wording, because
// calling an over-cap window "not duplicable" states something untrue.
function describeClipboardRemainder(
  t: I18nTranslate,
  result: WorkspaceClipboardCaptureResult,
): string | null {
  // A selection can hit BOTH at once — more eligible windows than the per-copy
  // cap, plus windows that are not duplicable at all. Announcing only one would
  // hide a reason the user needs (ADR-0123 D8).
  const clauses: string[] = [];
  if (result.overflow > 0) {
    clauses.push(
      result.overflow === 1
        ? t("workspace.clipboard.overflow.one")
        : t("workspace.clipboard.overflow.many", { count: result.overflow }),
    );
  }
  if (result.skipped > 0) {
    clauses.push(
      result.skipped === 1
        ? t("workspace.clipboard.skipped.one")
        : t("workspace.clipboard.skipped.many", { count: result.skipped }),
    );
  }
  return clauses.length === 0 ? null : clauses.join(" · ");
}

function describeClipboardCapture(
  t: I18nTranslate,
  action: "copy" | "cut",
  result: WorkspaceClipboardCaptureResult,
): string {
  // ADR-0123 D6 — every command reports its outcome, including the empty ones.
  // Returning nothing here would restore the silent shortcut this whole change
  // exists to remove, just for the cases where the user is most confused.
  if (result.captured === 0) {
    return result.skipped > 0
      ? t("workspace.clipboard.noneEligible")
      : t("workspace.clipboard.noSelection");
  }
  const base = describeClipboardCaptureBase(t, action, result.captured);
  const remainder = describeClipboardRemainder(t, result);
  return remainder === null ? base : `${base} · ${remainder}`;
}

function describePaste(t: I18nTranslate, result: WorkspaceClipboardPasteResult): string {
  if (result.pasted === 0) {
    return result.limitReached
      ? t("workspace.clipboard.workspaceFull")
      : t("workspace.clipboard.nothingToPaste");
  }
  return result.pasted === 1
    ? t("workspace.clipboard.pasted.one")
    : t("workspace.clipboard.pasted.many", { count: result.pasted });
}

function describeOutcome(t: I18nTranslate, outcome: WorkspaceClipboardOutcome): string {
  return outcome.action === "paste"
    ? describePaste(t, outcome.result)
    : describeClipboardCapture(t, outcome.action, outcome.result);
}

// Issue #2150 follow-up — visible, assistive-technology-announced outcome for
// the selection clipboard commands. role="status" carries the aria-live
// announcement; the visible pill answers the reported "pressed Ctrl+C and
// nothing happened" experience.
export function WorkspaceClipboardStatusView({
  status,
}: {
  readonly status: WorkspaceClipboardStatusState | null;
}): ReactNode {
  const t = useTranslate();
  return (
    <p
      // The nonce is keyed here, not just carried in state: two consecutive
      // identical announcements (e.g. "1 window copied" twice in a row) would
      // otherwise leave the live region's text content unchanged, and a
      // screen reader only re-announces on an actual DOM mutation — an
      // unread `nonce` field does nothing on its own. Keying on it forces a
      // fresh node every time, so the announcement always fires.
      key={status?.nonce ?? 0}
      className={clipboardStatusStyles["cmp-clipboard-status"]}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="workspace-clipboard-status"
      data-visible={status === null ? "false" : "true"}
    >
      {status === null ? "" : describeOutcome(t, status.outcome)}
    </p>
  );
}
