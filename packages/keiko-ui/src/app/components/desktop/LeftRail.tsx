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

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const NewChatIcon = Icons.newChat;
const FilesIcon = Icons.files;
const BrainIcon = Icons.brain;
const CheckIcon = Icons.check;
const SparkIcon = Icons.spark;
const CodingWorkbenchIcon = Icons.codingWorkbench;
const GitIcon = Icons.git;
const EditorIcon = Icons.editor;
const LocalKnowledgeIcon = Icons.localKnowledge;
const LayersIcon = Icons.layers;
const MoonIcon = Icons.moon;
const SunIcon = Icons.sun;
const SettingsIcon = Icons.settings;

interface RailTool {
  readonly id: "chatHistory" | "codingHistory";
  readonly icon: IconName;
}

const PRIMARY: readonly RailTool[] = [
  { id: "chatHistory", icon: "archive" },
  { id: "codingHistory", icon: "codingHistory" },
];

function RailButton({
  tool,
  label,
  active,
  onClick,
}: {
  readonly tool: RailTool;
  readonly label: string;
  readonly active: boolean;
  readonly onClick: () => void;
}): ReactNode {
  const Icon = Icons[tool.icon];
  return (
    <button
      type="button"
      className="rail-btn"
      data-active={active ? "true" : "false"}
      data-side="left"
      aria-label={label}
      aria-pressed={active}
      data-tip={label}
      onClick={onClick}
    >
      <Icon size={19} />
    </button>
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
): string {
  const text = t(`rail.openCount.${kind}`, { count: count.open, limit: count.limit });
  return count.open >= count.limit ? `${text}. ${t("rail.openCount.full")}` : text;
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
  onClick,
  children,
}: {
  readonly kind: CappedLauncher;
  readonly label: string;
  readonly count: RailOpenCount;
  readonly onClick: () => void;
  readonly children: ReactNode;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const descriptionId = useId();
  const full = count.open >= count.limit;
  const description = openCountText(t, kind, count);
  const showsCount = count.open > 0;
  // The badge and the description sit beside the button, not inside it: text inside would count as
  // the button's visible label and no longer match its accessible name (WCAG 2.5.3, axe
  // label-content-name-mismatch). The slot positions the badge over the button's corner.
  return (
    <span className={styles.cmpCappedSlot}>
      <button
        type="button"
        className="rail-new"
        onClick={onClick}
        data-side="left"
        data-launcher={kind}
        data-full={full ? "true" : "false"}
        aria-label={label}
        aria-describedby={showsCount ? descriptionId : undefined}
        data-tip={showsCount ? `${label} · ${description}` : label}
      >
        {children}
      </button>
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

function RailLaunchers({
  chatCount,
  workbenchCount,
  onNewChat,
  onNewWorkbench,
  onOpenFiles,
}: {
  readonly chatCount: RailOpenCount;
  readonly workbenchCount: RailOpenCount;
  readonly onNewChat: () => void;
  readonly onNewWorkbench: () => void;
  readonly onOpenFiles: () => void;
}): ReactNode {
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
          onClick={onNewWorkbench}
        >
          <CodingWorkbenchIcon size={18} />
        </CappedLauncherButton>
      </div>
      <button
        type="button"
        className={`rail-new ${styles.cmpUnlimited}`}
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

// Shown only while memory is in force: nothing in the interface switches it on (useMemoryAllowed).
function MemoriaRailButton({
  active,
  onTool,
}: {
  readonly active: boolean;
  readonly onTool: (id: string) => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <button
      type="button"
      className="rail-btn"
      data-active={active ? "true" : "false"}
      data-side="left"
      aria-label={t("rail.memoria")}
      aria-pressed={active}
      data-tip={t("rail.memoria")}
      onClick={() => onTool("memoria")}
    >
      <BrainIcon size={19} />
    </button>
  );
}

function LeftRailImpl({
  memoryAllowed,
  openTools,
  onTool,
  onNewChat,
  onNewWorkbench,
  onOpenFiles,
  chatCount,
  workbenchCount,
  theme,
  onToggleTheme,
}: {
  readonly memoryAllowed: boolean;
  readonly openTools: ReadonlySet<string>;
  readonly onTool: (id: string) => void;
  readonly onNewChat: () => void;
  readonly onNewWorkbench: () => void;
  readonly onOpenFiles: () => void;
  readonly chatCount: RailOpenCount;
  readonly workbenchCount: RailOpenCount;
  readonly theme: Theme;
  readonly onToggleTheme: () => void;
}): ReactNode {
  const t = useTranslate();
  const themeLabel = theme === "light" ? t("rail.darkMode") : t("rail.lightMode");

  return (
    <nav className="rail rail-left" aria-label={t("rail.primaryNavigation")}>
      <RailLaunchers
        chatCount={chatCount}
        workbenchCount={workbenchCount}
        onNewChat={onNewChat}
        onNewWorkbench={onNewWorkbench}
        onOpenFiles={onOpenFiles}
      />
      <div className="rail-div rail-div-launch" />
      <div className="rail-group">
        {PRIMARY.map((tool) => (
          <RailButton
            key={tool.id}
            tool={tool}
            label={t(`rail.${tool.id}`)}
            active={openTools.has(tool.id)}
            onClick={() => onTool(tool.id)}
          />
        ))}
      </div>
      <span className="spacer" />
      <div className="rail-group">
        {memoryAllowed ? (
          <MemoriaRailButton active={openTools.has("memoria")} onTool={onTool} />
        ) : null}
        {/* Epic #270 — Quality Intelligence opens as a singleton Workspace window (not a page route). */}
        <button
          type="button"
          className="rail-btn"
          data-side="left"
          data-active={openTools.has("quality") ? "true" : "false"}
          aria-label={t("rail.quality")}
          aria-pressed={openTools.has("quality")}
          data-tip={t("rail.quality")}
          onClick={() => onTool("quality")}
        >
          <CheckIcon size={19} />
        </button>
        {/* Epic #1307, Issue #1314 — Prompt Enhancer opens as a singleton Workspace tool window. */}
        <button
          type="button"
          className="rail-btn"
          data-side="left"
          data-active={openTools.has("promptEnhancer") ? "true" : "false"}
          aria-label={t("rail.promptEnhancer")}
          aria-pressed={openTools.has("promptEnhancer")}
          data-tip={t("rail.promptEnhancer")}
          onClick={() => onTool("promptEnhancer")}
        >
          <SparkIcon size={19} />
        </button>
        <button
          type="button"
          className="rail-btn"
          data-side="left"
          data-active={openTools.has("governedGit") ? "true" : "false"}
          aria-label="Git"
          aria-pressed={openTools.has("governedGit")}
          data-tip="Git"
          onClick={() => onTool("governedGit")}
        >
          <GitIcon size={19} />
        </button>
        <button
          type="button"
          className="rail-btn"
          data-side="left"
          data-active={openTools.has("editor") ? "true" : "false"}
          aria-label={t("rail.editor")}
          aria-pressed={openTools.has("editor")}
          data-tip={t("rail.editor")}
          onClick={() => onTool("editor")}
        >
          <EditorIcon size={19} />
        </button>
        <button
          type="button"
          className="rail-btn"
          data-side="left"
          data-active={openTools.has("localKnowledge") ? "true" : "false"}
          aria-label={t("rail.localKnowledge")}
          aria-pressed={openTools.has("localKnowledge")}
          data-tip={t("rail.localKnowledge")}
          onClick={() => onTool("localKnowledge")}
        >
          <LocalKnowledgeIcon size={19} />
        </button>
        <button
          type="button"
          className="rail-btn"
          data-side="left"
          data-active={openTools.has("figma") ? "true" : "false"}
          aria-label={t("rail.figma")}
          aria-pressed={openTools.has("figma")}
          data-tip={t("rail.figma")}
          onClick={() => onTool("figma")}
        >
          <LayersIcon size={19} />
        </button>
      </div>
      <div className="rail-div" />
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
        data-active={openTools.has("settings") ? "true" : "false"}
        aria-label={t("rail.settings")}
        aria-pressed={openTools.has("settings")}
        data-tip={t("rail.settings")}
        onClick={() => onTool("settings")}
      >
        <SettingsIcon size={19} />
      </button>
    </nav>
  );
}

export const LeftRail = memo(LeftRailImpl);
