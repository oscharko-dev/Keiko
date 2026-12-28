// Inline styles of the Git window's shell (its two columns and the rows they become in a narrow
// window) and of the Git dialogs. They are a shrink-only compatibility exception
// (docs/design-system/governance.md): what stands inside the window is styled by
// GitClient.module.css, and every action button there and in the dialogs is the shared Button; the pull request
// and merge views keep their own (#4967).

import type { CSSProperties } from "react";

// ─── Shell ───────────────────────────────────────────────────────────────────────────────────────

export const WORKSPACE_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  minHeight: "100%",
  minWidth: 0,
  overflow: "hidden",
  background: "var(--card)",
  color: "var(--fg)",
};

// Two-column body: fixed-width left column + flexing diff pane on the editor background.
export const BODY_STYLE: CSSProperties = {
  flex: 1,
  display: "flex",
  minHeight: 0,
};

// Left column: enough room to scan a repository's changes, while the diff remains the dominant
// working surface at normal desktop widths.
export const SIDEBAR_STYLE: CSSProperties = {
  width: "min(312px, 42%)",
  flex: "none",
  display: "flex",
  flexDirection: "column",
  minWidth: 0,
  minHeight: 0,
  borderRight: "1px solid var(--line-soft)",
  background: "var(--card)",
};

export function sidebarStyle(width: number): CSSProperties {
  return {
    ...SIDEBAR_STYLE,
    width,
    maxWidth: "62%",
  };
}

export const SIDEBAR_RESIZER_STYLE: CSSProperties = {
  width: 8,
  height: "100%",
  flex: "none",
  margin: 0,
  padding: 0,
  border: 0,
  appearance: "none",
  cursor: "col-resize",
  touchAction: "none",
  background: "var(--surface)",
  boxShadow: "inset 1px 0 0 var(--line-soft), inset -1px 0 0 var(--line-soft)",
};

// Below the stacking width the two columns become two rows the body scrolls through, so each keeps
// the whole width and enough height to work in (design-system/git-window.html#narrow).
export const STACKED_BODY_STYLE: CSSProperties = {
  ...BODY_STYLE,
  flexDirection: "column",
  overflowY: "auto",
};

export const STACKED_SIDEBAR_STYLE: CSSProperties = {
  ...SIDEBAR_STYLE,
  width: "100%",
  height: "max(340px, 70%)",
  borderRight: "none",
  borderBottom: "1px solid var(--line-soft)",
};

export const STACKED_RIGHT_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: "none",
  height: "max(340px, 100%)",
};

export const PANE_STYLE: CSSProperties = {
  flex: 1,
  minWidth: 0,
  minHeight: 0,
  display: "flex",
  flexDirection: "column",
  background: "var(--ed-bg)",
};

// ─── Dialogs ─────────────────────────────────────────────────────────────────────────────────────

export function disabledStyle(disabled: boolean): CSSProperties {
  return disabled ? { opacity: "var(--opacity-disabled, 0.6)", cursor: "not-allowed" } : {};
}

export const SUBTLE_TEXT_STYLE: CSSProperties = {
  margin: 0,
  font: "var(--weight-regular) var(--text-body-sm) var(--font-ui)",
  color: "var(--text-secondary)",
};

export const INPUT_STYLE: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  minHeight: "var(--control-height)",
  padding: "0 var(--space-5)",
  border: "1px solid var(--input-border)",
  borderRadius: "var(--radius-control)",
  background: "var(--input-surface)",
  color: "var(--input-text)",
  font: "var(--weight-regular) var(--text-body-sm) var(--font-ui)",
};
