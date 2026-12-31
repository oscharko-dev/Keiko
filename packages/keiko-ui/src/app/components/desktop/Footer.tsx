"use client";

import { memo, useEffect, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import styles from "./Footer.module.css";
import type { BackendHealth } from "./hooks/useBackendHealth";
import { Icons } from "./Icons";
import { localizedWindowInstanceTitle, WIN_TYPES } from "./windows/WindowsRegistry";
import { subText } from "./windows/connectionUtils";
import type { WorkbenchAttention } from "./context/WsContext";
import type { AppWindow } from "./windows/types";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const TileIcon = Icons.tile;
const BellIcon = Icons.bell;

// S3358 — the window-palette card's state label has three distinct states.
function windowStateLabel(win: AppWindow, t: I18nTranslate): string {
  if (win.minimized === true) return t("footer.minimized");
  if (win.max) return t("footer.fullscreen");
  return t("footer.visible");
}

function installedVersionLabel(backendHealth: BackendHealth, t: I18nTranslate): string {
  if (backendHealth.state === "loaded") return backendHealth.health.version;
  return backendHealth.state === "loading"
    ? t("footer.versionLoading")
    : t("footer.versionUnavailable");
}

function memoryStatus(health: BackendHealth, t: I18nTranslate): ReactNode {
  if (health.state !== "loaded" || health.health.memory?.readiness !== "withheld") return null;
  const reason =
    health.health.memory.reason === "vault-migration-failed"
      ? "memory.readiness.migrationFailed"
      : "memory.readiness.unreadable";
  return (
    <span className="ft-seg" title={t(reason)}>
      {t("memory.readiness.withheld")}
    </span>
  );
}

interface FooterProps {
  readonly winCount: number;
  readonly windows: readonly AppWindow[];
  readonly waitingWorkbenches?: readonly WorkbenchAttention[];
  readonly windowPaletteOpen: boolean;
  readonly onToggleWindowPalette: () => void;
  readonly onSelectWindow: (id: string) => void;
  readonly onCloseWindowPalette: () => void;
  readonly statusRef?: (node: HTMLElement | null) => void;
  readonly backendHealth: BackendHealth;
}

function FooterImpl({
  winCount,
  windows,
  waitingWorkbenches = [],
  windowPaletteOpen,
  onToggleWindowPalette,
  onSelectWindow,
  onCloseWindowPalette,
  statusRef,
  backendHealth,
}: FooterProps): ReactNode {
  const t = useTranslate();
  const windowPaletteRef = useRef<HTMLSpanElement | null>(null);
  const windowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const windowPanelRef = useRef<HTMLDivElement | null>(null);
  const installedVersion = installedVersionLabel(backendHealth, t);
  const attention = waitingWorkbenches.find(({ windowId }) => windowId !== undefined)?.message;
  const windowLabel =
    winCount === 1
      ? t("footer.windowSingular", { count: winCount })
      : t("footer.windowPlural", { count: winCount });
  const sortedWindows = useMemo(() => [...windows].sort((a, b) => b.z - a.z), [windows]);

  useEffect(() => {
    if (!windowPaletteOpen) return;
    if (winCount === 0) {
      onCloseWindowPalette();
      return;
    }
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (
        target instanceof Node &&
        windowPaletteRef.current !== null &&
        !windowPaletteRef.current.contains(target)
      ) {
        onCloseWindowPalette();
      }
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        // GEN-UI-FOCUS-011 — Escape closes the palette AND returns focus to the trigger button
        // (the Escape→trigger focus return of the other desktop popovers), so a keyboard user is
        // never stranded on a removed palette element after dismissal.
        onCloseWindowPalette();
        windowTriggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [onCloseWindowPalette, winCount, windowPaletteOpen]);

  // GEN-UI-FOCUS-011 — when the palette opens, move focus into it (first window card, or the group
  // container as a fallback) so keyboard users land on the freshly revealed controls instead of
  // staying on the trigger with the panel invisible to their focus.
  useEffect(() => {
    if (!windowPaletteOpen || winCount === 0) return;
    const panel = windowPanelRef.current;
    if (panel === null) return;
    const firstCard = panel.querySelector<HTMLElement>(".ft-window-card");
    (firstCard ?? panel).focus();
  }, [windowPaletteOpen, winCount]);

  return (
    // SH-02: tabIndex={-1} is intentional — this footer is a programmatic focus target
    // for the Alt+S "jump to status region" shortcut (AppShell dispatchShortcut
    // "focus-status"). It must NOT be in the natural tab order; tabIndex={-1} is correct.
    // A :focus-visible indicator is provided via CSS (see CSS_NEEDED in the a11y audit).
    <footer
      ref={statusRef}
      className={`footer mono ${styles.cmpFooter}`}
      tabIndex={-1}
      aria-label={t("footer.status")}
      aria-live="polite"
    >
      <span
        className={`ft-brand ${styles.cmpBrand}`}
        aria-label={t("footer.version", { version: installedVersion })}
      >
        Keiko | {installedVersion}
      </span>
      {memoryStatus(backendHealth, t)}
      <span className={`ft-window-wrap ${styles.cmpWindows}`} ref={windowPaletteRef}>
        <button
          ref={windowTriggerRef}
          type="button"
          className="ft-seg ft-accent ft-window-trigger"
          aria-atomic="true"
          aria-describedby={attention === undefined ? undefined : "footer-window-attention"}
          aria-expanded={windowPaletteOpen}
          aria-controls="footer-window-palette"
          disabled={winCount === 0}
          onClick={onToggleWindowPalette}
        >
          <TileIcon size={13} /> {windowLabel}
          {attention === undefined ? null : <BellIcon size={13} aria-hidden="true" />}
        </button>
        {attention === undefined ? null : (
          <span hidden id="footer-window-attention">
            {attention}
          </span>
        )}
        {windowPaletteOpen && winCount > 0 ? (
          <section
            ref={windowPanelRef}
            id="footer-window-palette"
            className="ft-window-palette"
            aria-label={t("footer.openWindows")}
            // GEN-UI-FOCUS-011 — focusable fallback target so focus can move into the palette on open
            // even when no window card exists to receive it.
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WCAG 2.4.3 focus target for the open palette
            tabIndex={-1}
          >
            <div className="ft-window-palette-head">{t("footer.openWindows")}</div>
            <div className="ft-window-list">
              {sortedWindows.map((win) => {
                const def = WIN_TYPES[win.type];
                const windowTitle = localizedWindowInstanceTitle(t, win);
                const Icon = Icons[def.icon];
                const sub = subText(win.type, win.cfg);
                const stateLabel = windowStateLabel(win, t);
                const actionLabel =
                  win.minimized === true ? t("footer.restore") : t("footer.focus");
                const request = waitingWorkbenches.find(({ windowId }) => windowId === win.id);
                const actionSuffix = sub !== null ? ` - ${sub}` : "";
                return (
                  <button
                    key={win.id}
                    type="button"
                    className="ft-window-card"
                    data-minimized={win.minimized === true ? "true" : "false"}
                    aria-label={t("footer.windowAction", {
                      action: actionLabel,
                      title: windowTitle,
                      suffix: request ? `${actionSuffix} · ${request.message}` : actionSuffix,
                    })}
                    onClick={() => onSelectWindow(win.id)}
                  >
                    <span
                      className="ft-window-icon"
                      style={{ color: def.accent === true ? "var(--accent)" : undefined }}
                    >
                      <Icon size={14} />
                    </span>
                    <span className="ft-window-copy">
                      <span className="ft-window-title">{windowTitle}</span>
                      <span className="ft-window-sub" title={sub ?? stateLabel}>
                        {sub ?? stateLabel}
                      </span>
                      {request && <span className="ft-window-sub">{request.message}</span>}
                    </span>
                    <span className="ft-window-state">{stateLabel}</span>
                  </button>
                );
              })}
            </div>
          </section>
        ) : null}
      </span>
    </footer>
  );
}

export const Footer = memo(FooterImpl);
