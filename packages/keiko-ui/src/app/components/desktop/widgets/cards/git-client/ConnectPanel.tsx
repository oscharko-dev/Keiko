"use client";

// Connect panel (Epic #1571 — "Git Window" redesign empty state). Replaces the two-column body
// when no repository is connected: an icon medallion, a short prompt, the Connect / Clone actions,
// a Recent-repositories list, and a calm agent hint. Repository selection here transitions the
// window into the connected Changes view. Styles compose existing globals.css tokens (ADR-0051).
// See ADR-0098 for the git-client window conventions.

import { useId, type ReactNode, type Ref } from "react";

import {
  useOptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
} from "@/lib/optional-widget-i18n";
import { formatI18nMessage } from "@/lib/i18n";
import { useRepositoryMessages } from "./git-repository-i18n";
import type { ProjectWithAvailability } from "@/lib/types";
import { unreadableLocation } from "../../../windows/listedRegistration";
import { Icons } from "../../../Icons";
import { Button } from "../../shared/Button";
import styles from "./GitClient.module.css";
import { GitRetryButton } from "./git-client-ui";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const FolderIcon = Icons.folder;
const ChevronRIcon = Icons.chevronR;
const BranchIcon = Icons.branch;
const LinkIcon = Icons.link;
const SparkIcon = Icons.spark;
const CloseIcon = Icons.close;

interface ConnectPanelProps {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onSelect: (path: string) => void;
  readonly onConnect: () => void;
  readonly onClone: () => void;
  /** Asks to take a repository off Keiko's list; its folder stays on disk. */
  readonly onRemove: (path: string) => void;
  /** Takes the focus when the window returns here after its repository was closed or removed. */
  readonly headingRef?: Ref<HTMLHeadingElement> | undefined;
  // #3652: a transient repository-list failure previously had no way back short of an unrelated
  // re-pair or a successful add-repository flow, stranding the normal selection path.
  readonly onRetry: () => void;
}

interface RecentRepositoriesProps {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onSelect: (path: string) => void;
  readonly onRemove: (path: string) => void;
  readonly onRetry: () => void;
}

interface RepositoryErrorNoticeProps {
  readonly error: string;
  readonly busy: boolean;
  readonly onRetry: () => void;
}

/**
 * A repository failure with its retry: the window connects a repository whose switch failed again
 * and reloads the list after any other failure. The connected view shows it too (#4103 F2), so a
 * failure never hides behind the repository the window still shows.
 */
export function RepositoryErrorNotice({
  error,
  busy,
  onRetry,
}: RepositoryErrorNoticeProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <div className={styles.cmpStack}>
      <p role="alert" className={`${styles.cmpText} ${styles.cmpTextStrong}`}>
        {error}
      </p>
      <GitRetryButton label={t("gitDelivery.action.retry")} busy={busy} onRetry={onRetry} />
    </div>
  );
}

/**
 * A repository whose location Keiko cannot read right now. It cannot be opened, so it reads as
 * unavailable and says where it is removed instead of failing when chosen (#4667).
 */
function UnavailableRepositoryRow({ repo }: { readonly repo: ProjectWithAvailability }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const messages = useRepositoryMessages();
  // Not the path: a path with a space would split into two id references.
  const noteId = useId();
  return (
    <button
      type="button"
      aria-disabled="true"
      aria-describedby={noteId}
      className={styles.cmpRepository}
      title={repo.path}
    >
      <span aria-hidden="true" className={styles.cmpRepositoryIcon}>
        <FolderIcon size={16} />
      </span>
      <span className={styles.cmpRepositoryText}>
        <span className={styles.cmpRepositoryName}>{repo.name}</span>
        <span className={styles.cmpRepositoryPath}>{repo.path}</span>
        <span id={noteId} className={`${styles.cmpText} ${styles.cmpTextSmall}`}>
          {messages["gitClientWindow.ui.repositoryUnavailableHelp"]}
        </span>
      </span>
      <span className={styles.cmpUnavailable}>{t("gitClientWindow.ui.repositoryUnavailable")}</span>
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
      className={styles.cmpRepository}
      title={repo.path}
      onClick={() => onSelect(repo.path)}
    >
      <span aria-hidden="true" className={styles.cmpRepositoryIcon}>
        <FolderIcon size={16} />
      </span>
      <span className={styles.cmpRepositoryText}>
        <span className={styles.cmpRepositoryName}>{repo.name}</span>
        <span className={styles.cmpRepositoryPath}>{repo.path}</span>
      </span>
      <ChevronRIcon size={15} />
    </button>
  );
}

// Beside the row's own button, not inside it: a button cannot hold another one.
function RemoveRepositoryButton({
  repo,
  onRemove,
}: {
  readonly repo: ProjectWithAvailability;
  readonly onRemove: (path: string) => void;
}): ReactNode {
  const messages = useRepositoryMessages();
  const label = formatI18nMessage(messages["gitClientWindow.ui.removeRepository"], {
    name: repo.name,
  });
  return (
    <Button
      iconOnly
      size="sm"
      variant="quiet-destructive"
      className={styles.cmpRepositoryRemove}
      aria-label={label}
      title={label}
      onClick={() => onRemove(repo.path)}
    >
      <CloseIcon size={13} />
    </Button>
  );
}

function RepositoryList({
  repositories,
  onSelect,
  onRemove,
}: Pick<RecentRepositoriesProps, "repositories" | "onSelect" | "onRemove">): ReactNode {
  return (
    <ul className={`${styles.cmpList} ${styles.cmpRepositories}`}>
      {repositories.map((repo) => (
        <li key={repo.path} className={styles.cmpRepositoryItem}>
          {unreadableLocation(repo) ? (
            <UnavailableRepositoryRow repo={repo} />
          ) : (
            <AvailableRepositoryRow repo={repo} onSelect={onSelect} />
          )}
          <RemoveRepositoryButton repo={repo} onRemove={onRemove} />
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
  onRemove,
  onRetry,
}: RecentRepositoriesProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (error !== null) {
    // #4103: a refused or failed repository leaves the loaded list usable, so it stays below the
    // notice and the person can choose another repository; a failed list load leaves no list.
    return (
      <div className={styles.cmpStackWide}>
        <RepositoryErrorNotice error={error} busy={loading} onRetry={onRetry} />
        {repositories.length > 0 ? (
          <RepositoryList repositories={repositories} onSelect={onSelect} onRemove={onRemove} />
        ) : null}
      </div>
    );
  }
  if (loading && repositories.length === 0) {
    return <output className={styles.cmpText}>{t("gitClientWindow.ui.loadingRepos")}</output>;
  }
  if (repositories.length === 0) {
    return <p className={styles.cmpText}>{t("gitClientWindow.ui.noReposYet")}</p>;
  }
  return <RepositoryList repositories={repositories} onSelect={onSelect} onRemove={onRemove} />;
}

export function ConnectPanel({
  repositories,
  loading,
  error,
  onSelect,
  onConnect,
  onClone,
  onRemove,
  headingRef,
  onRetry,
}: ConnectPanelProps): ReactNode {
  const tUi = useTranslate();
  const t = useTranslate();
  return (
    <div className={styles.cmpConnect}>
      <div className={styles.cmpConnectColumn}>
        <div aria-hidden="true" className={styles.cmpMedallion}>
          <BranchIcon size={28} />
        </div>
        <h2 ref={headingRef} tabIndex={-1} className={styles.cmpConnectTitle}>
          {t("gitClientWindow.ui.noRepoConnected")}
        </h2>
        <p className={styles.cmpConnectHint}>{t("gitClientWindow.ui.connectHint")}</p>

        <div className={styles.cmpConnectActions}>
          <Button variant="primary" onClick={onConnect}>
            <FolderIcon size={16} /> {t("gitClientWindow.ui.connectRepo")}
          </Button>
          <Button onClick={onClone}>
            <LinkIcon size={15} /> {t("gitClientWindow.ui.cloneFromUrl")}
          </Button>
        </div>

        <div className={styles.cmpRecent}>
          <div className={styles.cmpFieldLabel}>{tUi("gitClientWindow.ui.recent")}</div>
          <RecentRepositories
            repositories={repositories}
            loading={loading}
            error={error}
            onSelect={onSelect}
            onRemove={onRemove}
            onRetry={onRetry}
          />
        </div>

        <div className={styles.cmpAgentHint}>
          <SparkIcon size={14} />
          <span>{t("gitClientWindow.connect.stagedDraftHint")}</span>
        </div>
      </div>
    </div>
  );
}
