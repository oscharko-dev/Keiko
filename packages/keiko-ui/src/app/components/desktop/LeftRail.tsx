"use client";

import type { ReactNode } from "react";
import { memo, useId } from "react";
import { useTranslate } from "@/lib/i18n";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import styles from "./LeftRail.module.css";
import { Icons, type IconName } from "./Icons";
import type { Theme } from "./hooks/useTheme";
import { isWindowTypeOffered } from "./windows/interfaceOffer";
import {
  useKnowledgePodsProcessing,
  type KnowledgePodsProcessing,
} from "./useKnowledgePodsProcessing";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const NewChatIcon = Icons.newChat;
const FilesIcon = Icons.files;
const CodingWorkbenchIcon = Icons.codingWorkbench;
const WaitingIcon = Icons.bell;
const MoonIcon = Icons.moon;
const SunIcon = Icons.sun;
const SettingsIcon = Icons.settings;

type RailToolId =
  | "chatHistory"
  | "codingHistory"
  | "memoria"
  | "quality"
  | "promptEnhancer"
  | "governedGit"
  | "editor"
  | "localKnowledge"
  | "figma";

interface RailTool {
  readonly id: RailToolId;
  readonly icon: IconName;
}

const PRIMARY: readonly RailTool[] = [
  { id: "chatHistory", icon: "archive" },
  { id: "codingHistory", icon: "codingHistory" },
];

// Epic #270 Quality Intelligence and Epic #1307 Prompt Enhancer open as singleton Workspace
// windows, not page routes. MemoriaViva is listed only while memory is in force, and a tool the
// interface does not offer is never listed (interfaceOffer.ts, #4846).
const SECONDARY: readonly RailTool[] = [
  { id: "memoria", icon: "brain" },
  { id: "quality", icon: "check" },
  { id: "promptEnhancer", icon: "spark" },
  { id: "governedGit", icon: "git" },
  { id: "editor", icon: "editor" },
  { id: "localKnowledge", icon: "localKnowledge" },
  { id: "figma", icon: "layers" },
];

function offeredSecondary(memoryAllowed: boolean): readonly RailTool[] {
  return SECONDARY.filter(
    (tool) => isWindowTypeOffered(tool.id) && (memoryAllowed || tool.id !== "memoria"),
  );
}

function railLabel(id: RailToolId, t: ReturnType<typeof useTranslate>): string {
  return id === "governedGit" ? "Git" : t(`rail.${id}`);
}

// The ring's circumference for r = 4.6 in a 12 x 12 box.
const RING_LENGTH = 2 * Math.PI * 4.6;
// Without a document total the ring still shows that something runs, as a short arc.
const RING_UNKNOWN_SHARE = 0.25;

/** A small accent ring on the Knowledge Pods tile while a pod is processed; no motion. */
function ProcessingRing({ share }: { readonly share: number | undefined }): ReactNode {
  const shown = Math.max(0.08, share ?? RING_UNKNOWN_SHARE);
  return (
    <svg className={styles.cmpRing} viewBox="0 0 12 12" aria-hidden="true" data-testid="rail-ring">
      <circle cx="6" cy="6" r="4.6" className={styles.cmpRingTrack} />
      <circle
        cx="6"
        cy="6"
        r="4.6"
        className={styles.cmpRingArc}
        strokeDasharray={RING_LENGTH}
        strokeDashoffset={RING_LENGTH * (1 - shown)}
      />
    </svg>
  );
}

function RailButton({
  tool,
  label,
  active,
  onClick,
  ring,
}: {
  readonly tool: RailTool;
  readonly label: string;
  readonly active: boolean;
  readonly onClick: () => void;
  /** Only for the Knowledge Pods tile while a pod is processed. */
  readonly ring?: KnowledgePodsProcessing | undefined;
}): ReactNode {
  const Icon = Icons[tool.icon];
  const processing = ring?.processing === true;
  return (
    <button
      type="button"
      className={processing ? `rail-btn ${styles.cmpRingHost}` : "rail-btn"}
      data-active={active ? "true" : "false"}
      data-side="left"
      aria-label={label}
      aria-pressed={active}
      data-tip={label}
      onClick={onClick}
    >
      <Icon size={19} />
      {processing ? <ProcessingRing share={ring.share} /> : null}
    </button>
  );
}

function SecondaryTools({
  memoryAllowed,
  openTools,
  onTool,
}: {
  readonly memoryAllowed: boolean;
  readonly openTools: ReadonlySet<string>;
  readonly onTool: (id: string) => void;
}): ReactNode {
  const t = useTranslate();
  const ring = useKnowledgePodsProcessing();
  return (
    <div className="rail-group">
      {offeredSecondary(memoryAllowed).map((tool) => {
        const knowledge = tool.id === "localKnowledge";
        const label = railLabel(tool.id, t);
        return (
          <RailButton
            key={tool.id}
            tool={tool}
            label={
              knowledge && ring.processing ? t("rail.localKnowledge.processing", { label }) : label
            }
            active={openTools.has(tool.id)}
            onClick={() => onTool(tool.id)}
            ring={knowledge ? ring : undefined}
          />
        );
      })}
    </div>
  );
}

/** How many windows of a capped type are open, against the parallel-session limit. */
export interface RailOpenCount {
  readonly open: number;
  readonly limit: number;
}

type CappedLauncher = "chat" | "coding";

// The count is a description, not part of the name: the button stays "New chat" / "Coding
// Workbench" for every reader, and a screen reader adds how many are open after it.
function openCountText(
  t: OptionalWidgetTranslate,
  kind: CappedLauncher,
  count: RailOpenCount,
  attention: string | undefined,
): string {
  const text = t(`rail.openCount.${kind}`, { count: count.open, limit: count.limit });
  const opened = count.open >= count.limit ? `${text}. ${t("rail.openCount.full")}` : text;
  return attention === undefined ? opened : `${opened}. ${attention}`;
}

interface CappedLauncherButtonProps {
  readonly kind: CappedLauncher;
  readonly label: string;
  readonly count: RailOpenCount;
  readonly attentionLabel?: string | undefined;
  readonly onClick: () => void;
  readonly children: ReactNode;
}

/**
 * A launcher for a window type capped at the parallel-session limit (owner decision 2026-12-12):
 * every click opens one more, and a badge says how many are open. The badge stays hidden while none
 * is open and turns to its "full" look once the limit is reached.
 */
function CappedLauncherButton({
  kind,
  label,
  count,
  attentionLabel,
  onClick,
  children,
}: CappedLauncherButtonProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const descriptionId = useId();
  const full = count.open >= count.limit;
  const showsCount = count.open > 0;
  const attention = showsCount ? attentionLabel : undefined;
  const description = openCountText(t, kind, count, attention);
  // The badge and the description sit beside the button, not inside it: text inside would count as
  // the button's visible label and no longer match its accessible name (WCAG 2.5.3, axe
  // label-content-name-mismatch). The slot positions the badge over the button's corner.
  return (
    <span className={styles.cmpCappedSlot}>
      <button
        type="button"
        className={`rail-new ${styles.cmpOutline}`}
        onClick={onClick}
        data-side="left"
        data-launcher={kind}
        data-open={showsCount ? "true" : "false"}
        data-full={full ? "true" : "false"}
        aria-label={label}
        aria-describedby={showsCount ? descriptionId : undefined}
        data-tip={showsCount ? `${label} · ${description}` : label}
      >
        {children}
      </button>
      {attention === undefined ? null : <span className={styles.cmpAttention} aria-hidden="true" />}
      {showsCount ? (
        <>
          <span className={styles.cmpBadge} data-full={full ? "true" : "false"} aria-hidden="true">
            {count.open}
          </span>
          <span id={descriptionId} className={styles.cmpDescription}>
            {description}
          </span>
        </>
      ) : null}
    </span>
  );
}

function WaitingWorkbenchButton({
  onClick,
}: {
  readonly onClick: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  if (onClick === undefined) return null;
  const label = t("rail.waitingWorkbench");
  return (
    <button
      type="button"
      className={`rail-btn ${styles.cmpWaiting}`}
      aria-label={label}
      data-tip={label}
      data-side="left"
      onClick={onClick}
    >
      <WaitingIcon size={18} />
    </button>
  );
}

interface RailLaunchersProps {
  readonly chatCount: RailOpenCount;
  readonly workbenchCount: RailOpenCount;
  readonly workbenchAttention?: string | undefined;
  readonly onWaitingWorkbench?: (() => void) | undefined;
  readonly onNewChat: () => void;
  readonly onNewWorkbench: () => void;
  readonly onOpenFiles: () => void;
}

function RailLaunchers({
  chatCount,
  workbenchCount,
  workbenchAttention,
  onWaitingWorkbench,
  onNewChat,
  onNewWorkbench,
  onOpenFiles,
}: RailLaunchersProps): ReactNode {
  const t = useTranslate();
  return (
    <>
      <div className={styles.cmpCappedGroup}>
        <CappedLauncherButton
          kind="chat"
          label={t("rail.newChat")}
          count={chatCount}
          onClick={onNewChat}
        >
          <NewChatIcon size={18} />
        </CappedLauncherButton>
        <CappedLauncherButton
          kind="coding"
          label={t("rail.coding")}
          count={workbenchCount}
          attentionLabel={workbenchAttention}
          onClick={onNewWorkbench}
        >
          <CodingWorkbenchIcon size={18} />
        </CappedLauncherButton>
        <WaitingWorkbenchButton onClick={onWaitingWorkbench} />
      </div>
      <button
        type="button"
        className={`rail-new ${styles.cmpOutline} ${styles.cmpUnlimited}`}
        onClick={onOpenFiles}
        data-side="left"
        aria-label={t("rail.files")}
        data-tip={t("rail.files")}
      >
        <FilesIcon size={18} />
      </button>
    </>
  );
}

function RailUtilities({
  theme,
  settingsOpen,
  onToggleTheme,
  onOpenSettings,
}: {
  readonly theme: Theme;
  readonly settingsOpen: boolean;
  readonly onToggleTheme: () => void;
  readonly onOpenSettings: () => void;
}): ReactNode {
  const t = useTranslate();
  const themeLabel = theme === "light" ? t("rail.darkMode") : t("rail.lightMode");

  return (
    <>
      {/* SH-01: aria-pressed reflects current state (true = light theme is active);
          the action label describes the next state — "Dark mode" when light, "Light
          mode" when dark — which is the standard WAI-ARIA APG toggle-button pattern. */}
      <button
        type="button"
        className="rail-btn"
        data-side="left"
        aria-label={themeLabel}
        aria-pressed={theme === "light"}
        data-tip={themeLabel}
        onClick={onToggleTheme}
      >
        {theme === "light" ? <MoonIcon size={19} /> : <SunIcon size={19} />}
      </button>
      <button
        type="button"
        className="rail-btn"
        data-side="left"
        data-active={settingsOpen ? "true" : "false"}
        aria-label={t("rail.settings")}
        aria-pressed={settingsOpen}
        data-tip={t("rail.settings")}
        onClick={onOpenSettings}
      >
        <SettingsIcon size={19} />
      </button>
    </>
  );
}

interface LeftRailProps extends RailLaunchersProps {
  readonly memoryAllowed: boolean;
  readonly openTools: ReadonlySet<string>;
  readonly onTool: (id: string) => void;
  readonly theme: Theme;
  readonly onToggleTheme: () => void;
}

function LeftRailImpl({
  memoryAllowed,
  openTools,
  onTool,
  theme,
  onToggleTheme,
  ...launchers
}: LeftRailProps): ReactNode {
  const t = useTranslate();
  return (
    <nav className="rail rail-left" aria-label={t("rail.primaryNavigation")}>
      <RailLaunchers {...launchers} />
      <div className="rail-div rail-div-launch" />
      <div className="rail-group">
        {PRIMARY.map((tool) => (
          <RailButton
            key={tool.id}
            tool={tool}
            label={railLabel(tool.id, t)}
            active={openTools.has(tool.id)}
            onClick={() => onTool(tool.id)}
          />
        ))}
      </div>
      <span className="spacer" />
      <SecondaryTools memoryAllowed={memoryAllowed} openTools={openTools} onTool={onTool} />
      <div className="rail-div" />
      <RailUtilities
        theme={theme}
        settingsOpen={openTools.has("settings")}
        onToggleTheme={onToggleTheme}
        onOpenSettings={() => onTool("settings")}
      />
    </nav>
  );
}

export const LeftRail = memo(LeftRailImpl);
