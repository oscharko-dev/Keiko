"use client";

import type { ReactNode } from "react";
import { memo } from "react";
import { useTranslate } from "@/lib/i18n";
import { Icons } from "./Icons";
import { MAX_ZOOM, MIN_ZOOM } from "./hooks/useWorkspace";
import styles from "./Header.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const TileIcon = Icons.tile;
const SplitIcon = Icons.split;
const CascadeIcon = Icons.cascade;
const LockIcon = Icons.lock;
const UnlockIcon = Icons.unlock;
const ZoomOutIcon = Icons.zoomOut;
const FitIcon = Icons.expand;
const ZoomInIcon = Icons.zoomIn;

export type HeaderStatusTone = "ok" | "warn" | "danger";

/** The workspace camera's zoom and the actions that change it, shown at the header's right. */
export interface HeaderWorkspaceZoom {
  readonly zoom: number;
  readonly canFit: boolean;
  readonly onZoomTo: (zoom: number) => void;
  readonly onFit: () => void;
  readonly onReset: () => void;
}

interface HeaderProps {
  readonly notice?: ReactNode;
  readonly workspaceZoom: HeaderWorkspaceZoom;
  readonly layoutLocked: boolean;
  readonly onToggleLayoutLock: () => void;
  readonly onTileAll: () => void;
  readonly onSplitFront: () => void;
  readonly onCascade: () => void;
}

interface LayoutButtonProps {
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly label: string;
  readonly icon: typeof TileIcon;
}

function LayoutButton({ disabled, onClick, label, icon: Icon }: LayoutButtonProps): ReactNode {
  return (
    <button
      type="button"
      className={`hd-tool ui-tip ${styles.cmpHeaderTip}`}
      disabled={disabled}
      onClick={onClick}
      data-tip={label}
      aria-label={label}
    >
      <Icon size={16} />
    </button>
  );
}

// Step the view zoom by ±0.2, snapping onto 100% when a step would jump across
// it — after hitting the 30% floor the ±0.2 ladder is offset (30→50→70→90→110)
// and 100% would otherwise only be reachable via reset (audit C361).
function stepViewZoom(current: number, delta: number): number {
  const next = current + delta;
  if ((current < 1 && next > 1) || (current > 1 && next < 1)) return 1;
  return next;
}

function WorkspaceZoomTools({
  zoom,
  canFit,
  onZoomTo,
  onFit,
  onReset,
  layoutLocked,
}: HeaderWorkspaceZoom & { readonly layoutLocked: boolean }): ReactNode {
  const t = useTranslate();
  const percent = Math.round(zoom * 100);
  return (
    <fieldset className={styles.cmpZoomTools} aria-label={t("header.workspaceZoom")}>
      <LayoutButton
        disabled={layoutLocked || zoom <= MIN_ZOOM}
        onClick={() => onZoomTo(stepViewZoom(zoom, -0.2))}
        label={t("workspace.zoomOut")}
        icon={ZoomOutIcon}
      />
      <LayoutButton
        disabled={layoutLocked || !canFit}
        onClick={onFit}
        label={t("workspace.fitToWindows")}
        icon={FitIcon}
      />
      <button
        type="button"
        className={`hd-tool mono ui-tip ${styles.cmpHeaderTip} ${styles.cmpZoomPercent}`}
        disabled={layoutLocked}
        onClick={onReset}
        aria-label={t("workspace.zoomReset", { percent })}
        data-tip={t("workspace.reset")}
      >
        {percent}%
      </button>
      <LayoutButton
        disabled={layoutLocked || zoom >= MAX_ZOOM}
        onClick={() => onZoomTo(stepViewZoom(zoom, 0.2))}
        label={t("workspace.zoomIn")}
        icon={ZoomInIcon}
      />
    </fieldset>
  );
}

function HeaderTools({
  workspaceZoom,
  layoutLocked,
  onToggleLayoutLock,
  onTileAll,
  onSplitFront,
  onCascade,
}: Omit<HeaderProps, "notice">): ReactNode {
  const t = useTranslate();
  const label = t(layoutLocked ? "header.unlockLayout" : "header.lockLayout");
  const LayoutLockIcon = layoutLocked ? LockIcon : UnlockIcon;
  return (
    <div className={`hd-tools ${styles.cmpWindowTools}`}>
      <WorkspaceZoomTools {...workspaceZoom} layoutLocked={layoutLocked} />
      <button
        type="button"
        className={`hd-tool ui-tip ${styles.cmpHeaderTip} ${styles.cmpLayoutLock}`}
        onClick={onToggleLayoutLock}
        aria-pressed={layoutLocked}
        aria-label={t("header.lockLayout")}
        data-tip={label}
      >
        <LayoutLockIcon size={16} />
      </button>
      <LayoutButton
        disabled={layoutLocked}
        onClick={onTileAll}
        label={t("header.tileAll")}
        icon={TileIcon}
      />
      <LayoutButton
        disabled={layoutLocked}
        onClick={onSplitFront}
        label={t("header.splitFront")}
        icon={SplitIcon}
      />
      <LayoutButton
        disabled={layoutLocked}
        onClick={onCascade}
        label={t("header.cascade")}
        icon={CascadeIcon}
      />
    </div>
  );
}

function HeaderImpl(props: HeaderProps): ReactNode {
  return (
    <header className="header">
      <div className="hd-brand">
        {/* uiux-fix F013 C399 — alt="" : the visible wordmark right next to it already
            names the brand; alt="Keiko" made screen readers announce "Keiko Keiko"
            (same treatment as the footer logo). */}
        {/* eslint-disable-next-line @next/next/no-img-element -- design CSS sizes the raw SVG; next/image would inject a wrapper that breaks .hd-logo */}
        <img className="hd-logo" src="/keiko-logo.svg" alt="" />
        <span className="hd-wordmark">Keiko</span>
      </div>

      <div className={styles.cmpNoticeSlot}>{props.notice}</div>

      <HeaderTools {...props} />
    </header>
  );
}

export const Header = memo(HeaderImpl);
