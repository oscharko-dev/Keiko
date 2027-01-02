"use client";

import type { ReactNode } from "react";
import type { GitBranchListEntry } from "@/lib/api";

import {
  useOptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
} from "@/lib/optional-widget-i18n";
import { formatI18nMessage } from "@/lib/i18n";
import { useRepositoryMessages } from "./git-repository-i18n";
import type { GitRepositoryStatusResponse, ProjectWithAvailability } from "@/lib/types";
import { Icons } from "../../../Icons";
import KeikoSelect, { type KeikoSelectProps } from "../../../KeikoSelect";
import { unreadableLocation } from "../../../windows/listedRegistration";
import { BranchSelector } from "./BranchSelector";
import type { BranchReadFailure } from "./git-client-ui";
import { SyncControl, type GitSyncView } from "./SyncControl";
import type { SyncOutcomeView } from "./sync-outcome";
import { Button } from "../../shared/Button";
import styles from "./GitClient.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const FolderIcon = Icons.folder;
const BranchIcon = Icons.branch;
const CodeIcon = Icons.code;
const FilesIcon = Icons.files;
const PlusIcon = Icons.plus;
const ChatIcon = Icons.newChat;
const CloseIcon = Icons.close;

export interface RepositoryToolbarProps {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly selectedPath: string | null;
  readonly repositorySelectionLocked?: boolean | undefined;
  readonly branches: readonly GitBranchListEntry[];
  readonly branchesLoading: boolean;
  readonly branchesError: BranchReadFailure | null;
  readonly status: GitRepositoryStatusResponse | null;
  readonly branchBusy: boolean;
  readonly syncView: GitSyncView;
  readonly syncBusy: boolean;
  readonly syncOutcome: SyncOutcomeView | null;
  readonly syncError: string | null;
  // #3653: the raw repository-summary read failure, separate from `syncView` (which folds it into
  // a generic disabled "blocked" action indistinguishable from a structural block a retry could
  // never fix).
  readonly summaryError: string | null;
  readonly redirectedTo?: string | undefined;
  readonly summaryBusy: boolean;
  readonly onSelectRepository: (path: string) => void;
  readonly onSwitchBranch: (branchName: string, trigger: HTMLButtonElement) => void;
  readonly onCreateBranch: (trigger: HTMLButtonElement) => void;
  readonly onRetryBranches: () => void;
  readonly onRunSync: () => void;
  readonly onRetrySummary: () => void;
  readonly onOpenEditor?: ((root: string) => void) | undefined;
  readonly onOpenFiles?: ((root: string) => void) | undefined;
  /** Issue #3400 — opens the "Connect to Chat" dialog for the active repository comparison. */
  readonly onConnectToChat?: () => void;
  /** #3390 — opens the Add repository dialog from the connected toolbar's Repository menu. Until
   * this existed the dialog was reachable only from the connect panel, i.e. only while NO
   * repository was bound: an operator with one connected repository had no way to add another
   * local checkout the desktop had not registered yet. */
  readonly onAddRepository?: (() => void) | undefined;
  /** Closes the shown repository and returns the window to its start page. */
  readonly onCloseRepository?: (() => void) | undefined;
  /** Asks to take a repository of the menu off Keiko's list; its folder stays on disk. */
  readonly onRemoveRepository?: ((path: string) => void) | undefined;
}

/** The value of the Repository menu's one action entry. Every repository option's value is an
 * absolute path, so this sentinel can never collide with one. Module-private: the menu and its
 * handler are the only two readers. */
const ADD_REPOSITORY_OPTION = "__add-repository__";

type RepositorySection = KeikoSelectProps["sections"][number];

/** The Repository menu's action entry, present only when the toolbar can add a repository. */
interface AddRepositoryEntry {
  readonly label: string;
  readonly onSelect: () => void;
}

// The dialog this entry opens names itself from the optional widget catalog; the entry uses the
// SAME key so menu and dialog can never drift apart.
function useAddRepositoryEntry(
  onAddRepository: (() => void) | undefined,
): AddRepositoryEntry | undefined {
  const optionalT = useOptionalWidgetTranslate();
  return onAddRepository === undefined
    ? undefined
    : { label: optionalT("gitClientWindow.addRepository.title"), onSelect: onAddRepository };
}

function repositorySections(
  repositories: readonly ProjectWithAvailability[],
  addRepositoryLabel: string | undefined,
  selectedPath: string | null,
  repositorySelectionLocked: boolean,
  labels: RepositoryOptionLabels,
): RepositorySection[] {
  const sections: RepositorySection[] = [
    {
      options: repositories.map((repo) => ({
        value: repo.path,
        label: repo.name,
        description:
          repositorySelectionLocked && repo.path === selectedPath
            ? labels.boundWorkspace
            : repo.path,
        // A repository whose location Keiko cannot read cannot be opened (#4667).
        ...(unreadableLocation(repo) ? { disabled: true, badge: labels.unavailable } : {}),
        ...(labels.remove === undefined ? {} : { removeLabel: labels.remove(repo.name) }),
      })),
    },
  ];
  if (addRepositoryLabel !== undefined) {
    sections.push({ options: [{ value: ADD_REPOSITORY_OPTION, label: addRepositoryLabel }] });
  }
  return sections;
}

function currentBranchName(
  branches: readonly GitBranchListEntry[],
  status: GitRepositoryStatusResponse | null,
): string {
  const current = branches.find((branch) => branch.current);
  if (current !== undefined) return current.name;
  return status?.branch ?? "";
}

// Stacked toolbar cell: a small caps label over its interactive control. The cell shares the row
// with its neighbours and shortens its own text; in a narrow window the module moves it to another row.
function ToolbarCell({
  label,
  children,
  className,
}: {
  readonly label: string;
  readonly children: ReactNode;
  readonly className: string | undefined;
}): ReactNode {
  return (
    <div className={`${styles.cmpCell} ${className}`}>
      <span className={styles.cmpCellLabel}>{label}</span>
      {children}
    </div>
  );
}

interface ToolbarActionsProps {
  readonly selectedPath: string | null;
  readonly onOpenEditor: ((root: string) => void) | undefined;
  readonly onOpenFiles: ((root: string) => void) | undefined;
  readonly onConnectToChat: (() => void) | undefined;
  readonly connectToChatLabel: string;
  readonly onCloseRepository: (() => void) | undefined;
}

// One icon-only toolbar action button. Extracted so each of the three optional actions in
// ToolbarActions is a single call, keeping every function under the max-lines-per-function bar.
function ToolbarIconButton({
  label,
  icon,
  onClick,
}: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly onClick: () => void;
}): ReactNode {
  return (
    <Button iconOnly aria-label={label} title={label} onClick={onClick}>
      {icon}
    </Button>
  );
}

// Extracted from RepositoryToolbar so the parent stays under the complexity bar: each button is
// an independent optional action, gated only on its own callback being supplied.
function ToolbarActions({
  selectedPath,
  onOpenEditor,
  onOpenFiles,
  onConnectToChat,
  connectToChatLabel,
  onCloseRepository,
}: ToolbarActionsProps): ReactNode {
  const t = useTranslate();
  const messages = useRepositoryMessages();
  const actions = [onOpenEditor, onOpenFiles, onConnectToChat, onCloseRepository];
  if (actions.every((action) => action === undefined)) return null;
  return (
    <div className={styles.cmpActions}>
      {onConnectToChat !== undefined ? (
        <ToolbarIconButton
          label={connectToChatLabel}
          icon={<ChatIcon size={15} />}
          onClick={onConnectToChat}
        />
      ) : null}
      {onOpenEditor !== undefined ? (
        <ToolbarIconButton
          label={t("gitClientWindow.ui.openInEditor")}
          icon={<CodeIcon size={15} />}
          onClick={() => {
            if (selectedPath !== null) onOpenEditor(selectedPath);
          }}
        />
      ) : null}
      {onOpenFiles !== undefined ? (
        <ToolbarIconButton
          label={t("gitClientWindow.ui.openFiles")}
          icon={<FilesIcon size={15} />}
          onClick={() => {
            if (selectedPath !== null) onOpenFiles(selectedPath);
          }}
        />
      ) : null}
      {onCloseRepository !== undefined ? (
        <ToolbarIconButton
          label={messages["gitClientWindow.ui.closeRepository"]}
          icon={<CloseIcon size={15} />}
          onClick={onCloseRepository}
        />
      ) : null}
    </div>
  );
}

// The muted header shown until a repository is connected (body renders the Connect panel).
// Extracted so RepositoryToolbar itself stays under the max-lines-per-function bar.
function EmptyRepositoryToolbar({
  onOpenEditor,
}: {
  readonly onOpenEditor: ((root: string) => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <header
      className={`${styles.cmpToolbar} ${styles.cmpToolbarEmpty}`}
      aria-label={t("gitClientWindow.ui.repoToolbar")}
    >
      <span className={styles.cmpToolbarHint}>
        <FolderIcon size={16} />
        <span>{t("gitClientWindow.ui.selectRepository")}</span>
      </span>
      <span aria-hidden="true" className={styles.cmpToolbarDivider} />
      <span className={styles.cmpToolbarHint}>
        <BranchIcon size={16} />
        <span>{t("gitClientWindow.ui.noBranch")}</span>
      </span>
      {onOpenEditor !== undefined ? (
        <Button className={styles.cmpToolbarEnd} disabled>
          <CodeIcon size={15} /> {t("gitClientWindow.ui.openInEditor")}
        </Button>
      ) : null}
    </header>
  );
}

interface ConnectedToolbarCellsProps {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly selectedPath: string | null;
  readonly repositorySelectionLocked: boolean;
  readonly branches: readonly GitBranchListEntry[];
  readonly branchesLoading: boolean;
  readonly branchesError: BranchReadFailure | null;
  readonly status: GitRepositoryStatusResponse | null;
  readonly branchBusy: boolean;
  readonly branchValue: string;
  readonly syncView: GitSyncView;
  readonly syncBusy: boolean;
  readonly syncOutcome: SyncOutcomeView | null;
  readonly syncError: string | null;
  readonly summaryError: string | null;
  readonly redirectedTo?: string | undefined;
  readonly summaryBusy: boolean;
  readonly onSelectRepository: (path: string) => void;
  readonly addRepository: AddRepositoryEntry | undefined;
  readonly onRemoveRepository: ((path: string) => void) | undefined;
  readonly onSwitchBranch: (branchName: string, trigger: HTMLButtonElement) => void;
  readonly onCreateBranch: (trigger: HTMLButtonElement) => void;
  readonly onRetryBranches: () => void;
  readonly onRunSync: () => void;
  readonly onRetrySummary: () => void;
  readonly t: ReturnType<typeof useTranslate>;
}

// The Repository / Current branch / Sync cells of the connected toolbar. Extracted so
// RepositoryToolbar itself stays under the max-lines-per-function bar.
// The Repository picker cell. Extracted so ConnectedToolbarCells stays under the
// max-lines-per-function bar.
const REPOSITORY_TRIGGER_STYLE: NonNullable<KeikoSelectProps["triggerStyle"]> = {
  minWidth: 0,
  border: "none",
  padding: 0,
  height: "auto",
  font: "var(--weight-semibold) var(--text-body) var(--font-ui)",
  color: "var(--text-primary)",
};

interface RepositoryOptionLabels {
  readonly boundWorkspace: string;
  readonly unavailable: string;
  readonly remove: ((name: string) => string) | undefined;
}

function useRepositoryOptionLabels(canRemove: boolean): RepositoryOptionLabels {
  const t = useTranslate();
  const messages = useRepositoryMessages();
  return {
    boundWorkspace: t("gitClientWindow.ui.boundWorkspace"),
    unavailable: t("gitClientWindow.ui.repositoryUnavailable"),
    remove: canRemove
      ? (name: string): string =>
          formatI18nMessage(messages["gitClientWindow.ui.removeRepository"], { name })
      : undefined,
  };
}

function RepositoryCell({
  repositories,
  selectedPath,
  repositorySelectionLocked,
  addRepository,
  onSelectRepository,
  onRemoveRepository,
}: {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly selectedPath: string | null;
  readonly repositorySelectionLocked: boolean;
  readonly addRepository: AddRepositoryEntry | undefined;
  readonly onSelectRepository: (path: string) => void;
  readonly onRemoveRepository: ((path: string) => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  // The Repository menu is disabled in the locked state, so the "Add repository" option it
  // carries is unclickable there. Only put the option in the menu when the picker is enabled;
  // when locked, `LockedAddRepositoryButton` below exposes the action as a separate control that
  // stays clickable without changing the bound project.
  const menuAddRepositoryLabel = repositorySelectionLocked ? undefined : addRepository?.label;
  const labels = useRepositoryOptionLabels(onRemoveRepository !== undefined);
  return (
    <ToolbarCell label={t("gitClientWindow.ui.repository")} className={styles.cmpCellRepository}>
      <span className={styles.cmpCellRow}>
        <FolderIcon size={16} />
        <KeikoSelect
          value={selectedPath ?? ""}
          ariaLabel={t("gitClientWindow.ui.repository")}
          menuTitle={t("gitClientWindow.ui.repository")}
          placeholder={t("gitClientWindow.ui.selectRepository")}
          disabled={repositorySelectionLocked}
          triggerStyle={REPOSITORY_TRIGGER_STYLE}
          sections={repositorySections(
            repositories,
            menuAddRepositoryLabel,
            selectedPath,
            repositorySelectionLocked,
            labels,
          )}
          onValueChange={(value) => {
            if (value === ADD_REPOSITORY_OPTION) addRepository?.onSelect();
            else if (value !== selectedPath) onSelectRepository(value);
          }}
          onRemoveOption={onRemoveRepository}
        />
        {repositorySelectionLocked && addRepository !== undefined ? (
          <LockedAddRepositoryButton addRepository={addRepository} />
        ) : null}
      </span>
    </ToolbarCell>
  );
}

// A separate, always-clickable Add repository control for the locked-workspace state. It stays
// inside RepositoryCell so operators see the affordance next to the disabled picker, and its
// caller is expected to register the repository without reconnecting the current window —
// switching `selectedPath`/`projectPath` here would violate `lockedToActiveRoot`.
function LockedAddRepositoryButton({
  addRepository,
}: {
  readonly addRepository: AddRepositoryEntry;
}): ReactNode {
  return (
    <Button
      aria-label={addRepository.label}
      title={addRepository.label}
      iconOnly
      onClick={addRepository.onSelect}
    >
      <PlusIcon size={13} />
    </Button>
  );
}

function BranchCell({
  branches,
  branchesLoading,
  branchesError,
  status,
  branchBusy,
  branchValue,
  onSwitchBranch,
  onCreateBranch,
  onRetryBranches,
}: {
  readonly branches: readonly GitBranchListEntry[];
  readonly branchesLoading: boolean;
  readonly branchesError: BranchReadFailure | null;
  readonly status: GitRepositoryStatusResponse | null;
  readonly branchBusy: boolean;
  readonly branchValue: string;
  readonly onSwitchBranch: (branchName: string, trigger: HTMLButtonElement) => void;
  readonly onCreateBranch: (trigger: HTMLButtonElement) => void;
  readonly onRetryBranches: () => void;
}): ReactNode {
  const t = useTranslate();
  // New branch and a switch both need Git to be free of an unfinished merge, rebase, cherry-pick or revert.
  const operationReason =
    status?.operationInProgress === undefined
      ? undefined
      : t(`gitClientWindow.ui.operation.${status.operationInProgress}`);
  return (
    <ToolbarCell label={t("gitClientWindow.ui.currentBranch")} className={styles.cmpCellBranch}>
      <BranchSelector
        branches={branches}
        currentBranch={branchValue}
        loading={branchesLoading}
        disabled={status?.available === false}
        busy={branchBusy}
        branchesError={branchesError}
        onSwitchBranch={onSwitchBranch}
        onCreateBranch={onCreateBranch}
        createBlockedReason={operationReason}
        switchBlockedReason={operationReason}
        detachedWithCommit={status?.detached === true && status.headCommit !== undefined}
        onRetryBranches={onRetryBranches}
      />
    </ToolbarCell>
  );
}

function SyncCell({
  label,
  syncView,
  syncBusy,
  syncOutcome,
  syncError,
  summaryError,
  redirectedTo,
  summaryBusy,
  onRunSync,
  onRetrySummary,
}: {
  readonly label: string;
  readonly syncView: GitSyncView;
  readonly syncBusy: boolean;
  readonly syncOutcome: SyncOutcomeView | null;
  readonly syncError: string | null;
  readonly summaryError: string | null;
  readonly redirectedTo?: string | undefined;
  readonly summaryBusy: boolean;
  readonly onRunSync: () => void;
  readonly onRetrySummary: () => void;
}): ReactNode {
  return (
    <ToolbarCell label={label} className={styles.cmpCellSync}>
      <SyncControl
        view={syncView}
        busy={syncBusy}
        outcome={syncOutcome}
        error={syncError}
        summaryError={summaryError}
        redirectedTo={redirectedTo}
        summaryBusy={summaryBusy}
        onRun={onRunSync}
        onRetrySummary={onRetrySummary}
      />
    </ToolbarCell>
  );
}

function ConnectedToolbarCells(props: ConnectedToolbarCellsProps): ReactNode {
  return (
    <>
      <RepositoryCell
        repositories={props.repositories}
        selectedPath={props.selectedPath}
        repositorySelectionLocked={props.repositorySelectionLocked}
        addRepository={props.addRepository}
        onSelectRepository={props.onSelectRepository}
        onRemoveRepository={props.onRemoveRepository}
      />
      <BranchCell
        branches={props.branches}
        branchesLoading={props.branchesLoading}
        branchesError={props.branchesError}
        status={props.status}
        branchBusy={props.branchBusy}
        branchValue={props.branchValue}
        onSwitchBranch={props.onSwitchBranch}
        onCreateBranch={props.onCreateBranch}
        onRetryBranches={props.onRetryBranches}
      />
      <SyncCell
        label={props.t("gitClientWindow.toolbar.sync")}
        syncView={props.syncView}
        syncBusy={props.syncBusy}
        syncOutcome={props.syncOutcome}
        syncError={props.syncError}
        summaryError={props.summaryError}
        redirectedTo={props.redirectedTo}
        summaryBusy={props.summaryBusy}
        onRunSync={props.onRunSync}
        onRetrySummary={props.onRetrySummary}
      />
    </>
  );
}

interface ConnectedToolbarDerivedProps {
  readonly repositorySelectionLocked: boolean;
  readonly addRepository: AddRepositoryEntry | undefined;
  readonly branchValue: string;
  readonly t: ReturnType<typeof useTranslate>;
}

interface ConnectedRepositoryToolbarProps {
  readonly cells: ConnectedToolbarCellsProps;
  readonly actions: ToolbarActionsProps;
}

function connectedToolbarCellsProps(
  props: RepositoryToolbarProps,
  derived: ConnectedToolbarDerivedProps,
): ConnectedToolbarCellsProps {
  return {
    ...props,
    repositorySelectionLocked: derived.repositorySelectionLocked,
    branchValue: derived.branchValue,
    addRepository: derived.addRepository,
    onRemoveRepository: props.onRemoveRepository,
    t: derived.t,
  };
}

function toolbarActionsProps(
  props: RepositoryToolbarProps,
  connectToChatLabel: string,
): ToolbarActionsProps {
  return {
    selectedPath: props.selectedPath,
    onOpenEditor: props.onOpenEditor,
    onOpenFiles: props.onOpenFiles,
    onConnectToChat: props.onConnectToChat,
    connectToChatLabel,
    onCloseRepository: props.onCloseRepository,
  };
}

function ConnectedRepositoryToolbar({
  cells,
  actions,
}: ConnectedRepositoryToolbarProps): ReactNode {
  const t = useTranslate();
  return (
    <header className={styles.cmpToolbar} aria-label={t("gitClientWindow.ui.repoToolbar")}>
      <ConnectedToolbarCells {...cells} />
      <ToolbarActions {...actions} />
    </header>
  );
}

export function RepositoryToolbar(props: RepositoryToolbarProps): ReactNode {
  const t = useTranslate();
  const addRepository = useAddRepositoryEntry(props.onAddRepository);

  if (props.selectedPath === null)
    return <EmptyRepositoryToolbar onOpenEditor={props.onOpenEditor} />;

  const derived = {
    repositorySelectionLocked: props.repositorySelectionLocked ?? false,
    addRepository,
    branchValue: currentBranchName(props.branches, props.status),
    t,
  };

  return (
    <ConnectedRepositoryToolbar
      cells={connectedToolbarCellsProps(props, derived)}
      actions={toolbarActionsProps(props, t("gitChangeScope.connect.openButton"))}
    />
  );
}
