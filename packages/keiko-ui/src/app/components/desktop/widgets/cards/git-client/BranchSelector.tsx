"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type { GitBranchListEntry } from "@/lib/api";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "../../../Icons";
import {
  COMPACT_BTN,
  INPUT_STYLE,
  LIST_STYLE,
  MENU_STYLE,
  REPO_OPTION_SELECTED_STYLE,
  REPO_OPTION_STYLE,
  SECONDARY_BTN,
  SUBTLE_TEXT_STYLE,
  disabledStyle,
} from "./git-client-styles";
import { GitReadRetry, type BranchReadFailure } from "./git-client-ui";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const BranchIcon = Icons.branch;
const PlusIcon = Icons.plus;
const HEADER_ACCENT_ICON_STYLE = { color: "var(--text-accent)" } satisfies CSSProperties;

interface BranchSelectorProps {
  readonly branches: readonly GitBranchListEntry[];
  readonly currentBranch: string;
  readonly loading: boolean;
  readonly disabled: boolean;
  readonly busy: boolean;
  // #3651: a rejected branch-list read used to be mapped to an empty array and disable switching
  // and New branch as though the repository simply had no branches, with no explanation and no
  // way back short of an unrelated repository invalidation or reopening the window.
  readonly branchesError: BranchReadFailure | null;
  readonly onSwitchBranch: (branchName: string, trigger: HTMLButtonElement) => void;
  readonly onCreateBranch: (trigger: HTMLButtonElement) => void;
  /** Why New branch cannot be used right now (an unfinished Git operation); the button says so. */
  readonly createBlockedReason?: string | undefined;
  /** Why switching branches cannot be used right now (an unfinished Git operation); the trigger says so. */
  readonly switchBlockedReason?: string | undefined;
  readonly onRetryBranches: () => void;
  /**
   * HEAD is detached and has a commit (a `clone --branch <tag>` checkout), so a branch can start
   * there even when the repository lists no local branch.
   */
  readonly detachedWithCommit?: boolean | undefined;
}

function branchMatches(branch: GitBranchListEntry, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return true;
  return branch.name.toLowerCase().includes(needle);
}

function branchTriggerLabel(
  currentBranch: string,
  loading: boolean,
  t: ReturnType<typeof useOptionalWidgetTranslate>,
): string {
  if (currentBranch.length > 0) return currentBranch;
  return loading ? t("gitClientWindow.ui.loadingBranches") : t("gitClientWindow.ui.noBranch");
}

const BRANCH_OPTION_NAME_STYLE = {
  display: "inline-block",
  maxWidth: "calc(100% - 56px)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  verticalAlign: "bottom",
} as const;

export function BranchSelector({
  branches,
  currentBranch,
  loading,
  disabled,
  busy,
  branchesError,
  onSwitchBranch,
  onCreateBranch,
  createBlockedReason,
  switchBlockedReason,
  onRetryBranches,
  detachedWithCommit = false,
}: BranchSelectorProps): ReactNode {
  const switchBlocked = switchBlockedReason !== undefined;
  const nothingToStartFrom = branches.length === 0 && !detachedWithCommit;
  const t = useOptionalWidgetTranslate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const menuId = useId();
  const searchId = useId();
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const filtered = useMemo(
    () => branches.filter((branch) => branchMatches(branch, query)),
    [branches, query],
  );

  const toggleOpen = (): void => {
    if (disabled || loading || branches.length === 0 || switchBlocked) return;
    setOpen((value) => !value);
  };

  const close = (restoreFocus = false): void => {
    setOpen(false);
    setQuery("");
    if (restoreFocus) queueMicrotask(() => triggerRef.current?.focus());
  };

  const moveFocus = (index: number): void => {
    const clamped = Math.max(0, Math.min(index, filtered.length - 1));
    optionRefs.current[clamped]?.focus();
  };

  const onOptionKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveFocus(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveFocus(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(filtered.length - 1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      close(true);
    } else if (event.key === "Tab") {
      // Tabbing out of either edge of the option list dismisses the popup (mirrors
      // KeikoSelect). Shift+Tab off the first option and Tab off the last option both
      // leave the menu; close without stealing focus so the browser's own Tab order
      // carries focus onward to the neighbouring toolbar control.
      const first = index === 0 && event.shiftKey;
      const last = index === filtered.length - 1 && !event.shiftKey;
      if (first || last) close(false);
    }
  };

  const triggerLabel = branchTriggerLabel(currentBranch, loading, t);

  useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  // Dismiss the popup when the user clicks outside the selector or the window loses focus
  // (mirrors KeikoSelect). These are pointer/blur paths, not keyboard, so focus is left where
  // the user put it rather than yanked back to the trigger.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (wrapRef.current !== null && target instanceof Node && wrapRef.current.contains(target)) {
        return;
      }
      close(false);
    };
    const onWindowBlur = (): void => close(false);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [open]);

  // #3651: render the failure and a retry action in place of the switch/New controls instead of
  // silently presenting an empty branch list (which disabled both with no explanation).
  if (branchesError !== null) {
    return (
      <div style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <output
          role={branchesError.timedOut ? undefined : "alert"}
          title={branchesError.message}
          style={{
            ...SUBTLE_TEXT_STYLE,
            color: branchesError.timedOut ? "var(--fg-muted)" : "var(--danger)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {branchesError.message}
        </output>
        <GitReadRetry read="gitBranches" busy={branchesError.busy} onRetry={onRetryBranches} />
      </div>
    );
  }

  return (
    <div
      ref={wrapRef}
      style={{
        position: "relative",
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        minWidth: 0,
        maxWidth: "100%",
      }}
    >
      <button
        ref={triggerRef}
        type="button"
        aria-label={t("gitClientWindow.ui.branchTrigger", { branch: triggerLabel })}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        disabled={disabled || loading || branches.length === 0 || switchBlocked}
        // A name longer than the button ends with an ellipsis; the title carries it whole.
        title={switchBlockedReason ?? triggerLabel}
        style={{
          ...SECONDARY_BTN,
          minWidth: "min(168px, 100%)",
          flex: "0 1 auto",
          ...disabledStyle(disabled || loading || switchBlocked),
        }}
        onClick={toggleOpen}
      >
        <BranchIcon size={12} style={HEADER_ACCENT_ICON_STYLE} />
        <span className="mono" style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
          {triggerLabel}
        </span>
      </button>
      <button
        type="button"
        disabled={
          disabled || loading || nothingToStartFrom || busy || createBlockedReason !== undefined
        }
        title={createBlockedReason}
        style={{
          ...COMPACT_BTN,
          ...disabledStyle(disabled || loading || busy || createBlockedReason !== undefined),
        }}
        onClick={(event) => onCreateBranch(event.currentTarget)}
      >
        <PlusIcon size={11} style={HEADER_ACCENT_ICON_STYLE} /> {t("gitClientWindow.ui.newBranch")}
      </button>
      {open ? (
        <div style={MENU_STYLE}>
          <label
            htmlFor={searchId}
            style={{
              display: "block",
              marginBottom: 6,
              font: "600 11px var(--font-ui)",
              color: "var(--fg-faint)",
              textTransform: "uppercase",
            }}
          >
            {t("gitClientWindow.ui.searchBranches")}
          </label>
          <input
            ref={searchRef}
            id={searchId}
            type="search"
            value={query}
            aria-label={t("gitClientWindow.ui.searchBranches")}
            style={{ ...INPUT_STYLE, marginBottom: 10 }}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") close(true);
              if (event.key === "ArrowDown") {
                event.preventDefault();
                moveFocus(0);
              }
              // Tab out of the search field dismisses the popup and lets the browser move focus
              // to the next control in document order (pointer/keyboard-out path — no focus grab).
              if (event.key === "Tab") close(false);
            }}
          />
          <div
            id={menuId}
            role="menu"
            aria-label={t("gitClientWindow.ui.branches")}
            style={{ ...LIST_STYLE, maxHeight: 260, padding: 0 }}
          >
            {filtered.length === 0 ? (
              <p style={{ ...SUBTLE_TEXT_STYLE, padding: 12 }}>
                {t("gitClientWindow.ui.noMatchingBranches")}
              </p>
            ) : (
              filtered.map((branch, index) => {
                const selected = branch.name === currentBranch || branch.current;
                return (
                  <button
                    key={branch.name}
                    ref={(node) => {
                      optionRefs.current[index] = node;
                    }}
                    type="button"
                    role="menuitemradio"
                    aria-checked={selected}
                    disabled={busy || switchBlocked}
                    style={{
                      ...REPO_OPTION_STYLE,
                      ...(selected ? REPO_OPTION_SELECTED_STYLE : {}),
                      ...disabledStyle(busy || switchBlocked),
                    }}
                    onClick={() => {
                      const trigger = triggerRef.current;
                      if (!selected && trigger !== null) onSwitchBranch(branch.name, trigger);
                      close(true);
                    }}
                    onKeyDown={(event) => onOptionKeyDown(event, index)}
                  >
                    <span className="mono" style={BRANCH_OPTION_NAME_STYLE} title={branch.name}>
                      {branch.name}
                    </span>
                    {selected ? (
                      <span style={{ float: "right", font: "400 11px var(--font-ui)" }}>
                        current
                      </span>
                    ) : null}
                  </button>
                );
              })
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
