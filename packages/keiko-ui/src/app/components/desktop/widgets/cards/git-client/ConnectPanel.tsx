"use client";

// Connect panel (Epic #1571 — "Git Window" redesign empty state). Replaces the two-column body
// when no repository is connected: an icon medallion, a short prompt, the Connect / Clone actions,
// a Recent-repositories list, and a calm agent hint. Repository selection here transitions the
// window into the connected Changes view. Styles compose existing globals.css tokens (ADR-0051).
// See ADR-0098 for the git-client window conventions.

import { useId, type ReactNode } from "react";

import {
  useOptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
} from "@/lib/optional-widget-i18n";
import type { ProjectWithAvailability } from "@/lib/types";
import { unreadableLocation } from "../../../windows/listedRegistration";
import { helpTarget } from "../../../help/helpTarget";
import { Icons } from "../../../Icons";
import { NATIVE_BLOCK_STYLE } from "../../../native-element-styles";
import {
  AGENT_HINT_STYLE,
  CONNECT_COLUMN_STYLE,
  CONNECT_MEDALLION_STYLE,
  CONNECT_SUBTITLE_STYLE,
  CONNECT_TITLE_STYLE,
  CONNECT_WRAP_STYLE,
  MONO_PATH_STYLE,
  PRIMARY_BTN,
  RECENT_LABEL_STYLE,
  RECENT_MEDALLION_STYLE,
  recentRowStyle,
  SECONDARY_BTN,
  SUBTLE_TEXT_STYLE,
} from "./git-client-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const FolderIcon = Icons.folder;
const ChevronRIcon = Icons.chevronR;
const BranchIcon = Icons.branch;
const LinkIcon = Icons.link;
const SparkIcon = Icons.spark;

interface ConnectPanelProps {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onSelect: (path: string) => void;
  readonly onConnect: () => void;
  readonly onClone: () => void;
  // #3652: a transient repository-list failure previously had no way back short of an unrelated
  // re-pair or a successful add-repository flow, stranding the normal selection path.
  readonly onRetry: () => void;
}

interface RecentRepositoriesProps {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onSelect: (path: string) => void;
  readonly onRetry: () => void;
}

interface RepositoryErrorNoticeProps {
  readonly error: string;
  readonly onRetry: () => void;
}

/**
 * A repository failure with its retry: the window connects a repository whose switch failed again
 * and reloads the list after any other failure. The connected view shows it too (#4103 F2), so a
 * failure never hides behind the repository the window still shows.
 */
export function RepositoryErrorNotice({ error, onRetry }: RepositoryErrorNoticeProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 8 }}>
      <p role="alert" style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12, margin: 0 }}>
        {error}
      </p>
      <button type="button" style={SECONDARY_BTN} onClick={onRetry}>
        {t("gitDelivery.action.retry")}
      </button>
    </div>
  );
}

const UNAVAILABLE_BADGE_STYLE = {
  flex: "none",
  fontSize: 11,
  fontWeight: 600,
  color: "var(--fg-muted)",
  border: "1px solid var(--line-soft)",
  borderRadius: 999,
  padding: "1px 8px",
} as const;

/**
 * A repository whose location Keiko cannot read right now. It cannot be opened, so it reads as
 * unavailable and says where it is removed instead of failing when chosen (#4667).
 */
function UnavailableRepositoryRow({ repo }: { readonly repo: ProjectWithAvailability }): ReactNode {
  const t = useOptionalWidgetTranslate();
  // Not the path: a path with a space would split into two id references.
  const noteId = useId();
  return (
    <button
      type="button"
      aria-disabled="true"
      aria-describedby={noteId}
      style={{ ...recentRowStyle(false), cursor: "default" }}
      title={repo.path}
    >
      <span aria-hidden="true" style={{ ...RECENT_MEDALLION_STYLE, opacity: 0.6 }}>
        <FolderIcon size={16} />
      </span>
      <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
        <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--fg-muted)" }}>
          {repo.name}
        </span>
        <span style={MONO_PATH_STYLE}>{repo.path}</span>
        <span id={noteId} style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12 }}>
          {t("gitClientWindow.ui.repositoryUnreadableNote")}
        </span>
      </span>
      <span style={UNAVAILABLE_BADGE_STYLE}>{t("gitClientWindow.ui.repositoryUnavailable")}</span>
    </button>
  );
}

function AvailableRepositoryRow({
  repo,
  onSelect,
}: {
  readonly repo: ProjectWithAvailability;
  readonly onSelect: (path: string) => void;
}): ReactNode {
  return (
    <button
      type="button"
      style={recentRowStyle(false)}
      title={repo.path}
      onClick={() => onSelect(repo.path)}
    >
      <span aria-hidden="true" style={RECENT_MEDALLION_STYLE}>
        <FolderIcon size={16} />
      </span>
      <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0, flex: 1 }}>
        <span style={{ fontSize: 13.5, fontWeight: 600, color: "var(--fg)" }}>{repo.name}</span>
        <span style={MONO_PATH_STYLE}>{repo.path}</span>
      </span>
      <span aria-hidden="true" style={{ color: "var(--fg-faint)" }}>
        <ChevronRIcon size={15} />
      </span>
    </button>
  );
}

const REPOSITORY_LIST_STYLE = {
  listStyle: "none",
  margin: 0,
  padding: 0,
  display: "flex",
  flexDirection: "column",
  gap: 8,
} as const;

function RepositoryList({
  repositories,
  onSelect,
}: Pick<RecentRepositoriesProps, "repositories" | "onSelect">): ReactNode {
  return (
    <ul style={REPOSITORY_LIST_STYLE}>
      {repositories.map((repo) => (
        <li key={repo.path}>
          {unreadableLocation(repo) ? (
            <UnavailableRepositoryRow repo={repo} />
          ) : (
            <AvailableRepositoryRow repo={repo} onSelect={onSelect} />
          )}
        </li>
      ))}
    </ul>
  );
}

function RecentRepositories({
  repositories,
  loading,
  error,
  onSelect,
  onRetry,
}: RecentRepositoriesProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (error !== null) {
    const notice = <RepositoryErrorNotice error={error} onRetry={onRetry} />;
    // #4103: a refused or failed repository leaves the loaded list usable, so it stays below the
    // notice and the person can choose another repository; a failed list load leaves no list.
    if (repositories.length === 0) return notice;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {notice}
        <RepositoryList repositories={repositories} onSelect={onSelect} />
      </div>
    );
  }
  if (loading && repositories.length === 0) {
    return (
      <output style={{ ...NATIVE_BLOCK_STYLE, ...SUBTLE_TEXT_STYLE, fontSize: 12 }}>
        {t("gitClientWindow.ui.loadingRepos")}
      </output>
    );
  }
  if (repositories.length === 0) {
    return (
      <p style={{ ...SUBTLE_TEXT_STYLE, fontSize: 12 }}>{t("gitClientWindow.ui.noReposYet")}</p>
    );
  }
  return <RepositoryList repositories={repositories} onSelect={onSelect} />;
}

export function ConnectPanel({
  repositories,
  loading,
  error,
  onSelect,
  onConnect,
  onClone,
  onRetry,
}: ConnectPanelProps): ReactNode {
  const tUi = useTranslate();
  const t = useTranslate();
  return (
    <div style={CONNECT_WRAP_STYLE}>
      <div style={CONNECT_COLUMN_STYLE}>
        <div aria-hidden="true" style={CONNECT_MEDALLION_STYLE}>
          <BranchIcon size={28} />
        </div>
        <h2 style={CONNECT_TITLE_STYLE}>{t("gitClientWindow.ui.noRepoConnected")}</h2>
        <p style={CONNECT_SUBTITLE_STYLE}>{t("gitClientWindow.ui.connectHint")}</p>

        <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 22 }}>
          <button
            type="button"
            style={PRIMARY_BTN}
            onClick={onConnect}
            {...helpTarget("gitClientWindow.ui.connectRepo")}
          >
            <FolderIcon size={16} /> {t("gitClientWindow.ui.connectRepo")}
          </button>
          <button
            type="button"
            style={SECONDARY_BTN}
            onClick={onClone}
            {...helpTarget("gitClientWindow.ui.cloneFromUrl")}
          >
            <LinkIcon size={15} /> {t("gitClientWindow.ui.cloneFromUrl")}
          </button>
        </div>

        <div style={{ width: "100%", marginTop: 34, textAlign: "left" }}>
          <div style={RECENT_LABEL_STYLE}>{tUi("gitClientWindow.ui.recent")}</div>
          <RecentRepositories
            repositories={repositories}
            loading={loading}
            error={error}
            onSelect={onSelect}
            onRetry={onRetry}
          />
        </div>

        <div style={AGENT_HINT_STYLE}>
          <span
            aria-hidden="true"
            style={{ display: "inline-flex", color: "var(--accent-text)", marginTop: 1 }}
          >
            <SparkIcon size={14} />
          </span>
          <span style={{ fontSize: 12, color: "var(--fg-muted)", lineHeight: 1.55 }}>
            {t("gitClientWindow.connect.stagedDraftHint")}
          </span>
        </div>
      </div>
    </div>
  );
}
