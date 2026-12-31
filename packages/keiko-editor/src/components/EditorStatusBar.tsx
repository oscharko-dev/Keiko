"use client";

/**
 * `EditorStatusBar` — the editor's compact, accessible status strip (Issue #1205).
 *
 * Presentational and host-agnostic: it renders a fully-derived {@link EditorStatusBarViewModel} (the
 * host computes it with {@link import("./status-bar.js").deriveEditorStatusBar}). It owns no state and
 * imports no Monaco, so it stays node-renderable and reusable outside `keiko-ui` (ADR-0042 D1).
 *
 * Accessibility contract (Acceptance Criteria 3 & 5): the visible fields are a labelled `group` read
 * on demand by assistive tech as the user navigates. Two visually-hidden live regions announce
 * changes — a polite `status` region for meaningful non-critical state (`liveSummary`: save progress,
 * diagnostics, run state) and an assertive `alert` region for critical state (`alertSummary`: a failed
 * or conflicting save). The cursor — which changes on every keystroke — is in neither region.
 */
import { Fragment, type ReactElement, type ReactNode } from "react";

import type { EditorStatusBarViewModel, EditorStatusTone } from "./status-bar.js";

export interface EditorStatusBarProps {
  readonly viewModel: EditorStatusBarViewModel;
  /** The host's control beside the run field, such as closing an outcome that stays. */
  readonly runAction?: ReactNode;
}

const TONE_CLASS: Readonly<Record<EditorStatusTone, string>> = {
  default: "",
  accent: "ed-sb-accent",
  warn: "ed-sb-warn",
  error: "ed-sb-error",
};

// The browser frames and indents a fieldset; the bar draws its own line on top (`.ed-statusbar`).
const PLAIN_FIELDSET = {
  margin: 0,
  minInlineSize: 0,
  borderInline: 0,
  borderBlockEnd: 0,
} as const;

// An outcome that stays leads the bar with its control; a narrow editor shortens its text only.
function displayOrder(
  { fields }: EditorStatusBarViewModel,
  runStays: boolean,
): EditorStatusBarViewModel["fields"] {
  if (!runStays) return fields;
  return [...fields].sort((a, b) => Number(b.id === "run") - Number(a.id === "run"));
}

export function EditorStatusBar({ viewModel, runAction }: EditorStatusBarProps): ReactElement {
  return (
    <fieldset
      className="ed-statusbar"
      style={PLAIN_FIELDSET}
      aria-label={viewModel.name}
      data-testid="editor-status-bar"
      tabIndex={-1}
    >
      {displayOrder(viewModel, runAction !== undefined && runAction !== null).map((field) => {
        const toneClass = TONE_CLASS[field.tone];
        return (
          <Fragment key={field.id}>
            <span
              className={toneClass.length > 0 ? `ed-sb-field ${toneClass}` : "ed-sb-field"}
              data-field={field.id}
              aria-label={field.ariaLabel}
              title={field.ariaLabel}
            >
              {field.label}
            </span>
            {field.id === "run" ? runAction : null}
          </Fragment>
        );
      })}
      <span
        className="ed-sb-live"
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="editor-status-bar-live"
      >
        {viewModel.liveSummary}
      </span>
      <span
        className="ed-sb-live"
        role="alert"
        aria-live="assertive"
        aria-atomic="true"
        data-testid="editor-status-bar-alert"
      >
        {viewModel.alertSummary}
      </span>
    </fieldset>
  );
}
