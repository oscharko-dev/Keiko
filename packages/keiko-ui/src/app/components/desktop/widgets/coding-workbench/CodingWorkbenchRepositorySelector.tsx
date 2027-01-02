"use client";

import { notifyGitRepositoryStateInvalidated } from "../cards/git-repository-state-events";
import { WorkbenchPickers } from "./workbenchSetupStep";
import { useHeldNotice } from "./codingWorkbenchPairingHold";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import type { ProjectWithAvailability } from "@/lib/types";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { Icons } from "../../Icons";
import KeikoSelect, { type KeikoSelectProps } from "../../KeikoSelect";
import {
  useRepositoryBranchState,
  type RepositoryBranchState,
} from "../../hooks/useRepositoryBranchState";
import { selectableRepositories } from "./codingWorkbenchRepositories";
import {
  locallyAvailable,
  needsReconnect,
  repositoryRegistration,
} from "./codingWorkbenchRepositoryAvailability";
import { useRepositoryReconnect, type ReconnectOrigin } from "./useRepositoryReconnect";
import { subscribeProjectRemoved } from "../../hooks/useChatSession";
import { restoreModalTriggerFocus } from "../../hooks/useModalInteractionLock";
import { useOptionalActiveWorkspace } from "../../context/ActiveWorkspaceContext";
import { useOptionalAnnouncer } from "../../context/AnnouncerContext";
import { useOptionalChatSessionCatalog } from "../../context/ChatSessionContext";
import {
  endSessionOfRemovedProject,
  RepositoryRemoveDialog,
  reportRepositoryRemovalFollowUpFailure,
  repositoryRemoveOption,
  useRepositoryRemoval,
  type RepositoryRemoval,
} from "./CodingWorkbenchRepositoryRemove";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { RetryMessage } from "./CodingWorkbenchChanges";
import {
  RepositoryAddDialog,
  repositoryAddOptions,
  useRepositoryAddition,
} from "./CodingWorkbenchRepositoryAdd";
import styles from "./CodingWorkbenchWindow.module.css";
import { PlaceMore } from "./CodingWorkbenchPlaceMore";

interface CatalogState {
  readonly repositories: readonly ProjectWithAvailability[];
  readonly loading: boolean;
  /** A read has succeeded: only then does a missing folder mean that it is not listed. */
  readonly read: boolean;
  readonly error: boolean;
  readonly reload: () => void;
  readonly selection?: { readonly root: string; readonly registration: string };
  readonly acceptReconnect?: (
    registration: string,
    previousRoot: string,
    workspaceRoot: string,
  ) => boolean;
}

// #C review: body-free, but closed — the class of failure, the originating request's correlation
// id (when the caught error carries one) and bounded frame evidence, never raw content.
function reportCatalogFailure(error: unknown): void {
  const correlationId = correlationIdOf(error);
  reportClientDiagnostic("[keiko] coding workbench repository catalog unavailable", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    ...(correlationId === undefined ? {} : { correlationId }),
  });
}

// `refreshKey` reloads the catalog when the Workbench learns a folder's workspace came back (#4491),
// so a recovered repository no longer reads as unavailable until the window is reopened.
export const WorkbenchRepositoryCatalog = createContext<CatalogState | null>(null);

export function useGitRepositoryCatalog(
  refreshKey: string | undefined,
  enabled = true,
): CatalogState {
  const [repositories, setRepositories] = useState<readonly ProjectWithAvailability[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [read, setRead] = useState(false);
  const request = useRef(0);
  // A list refused without a connected browser is read again once the window has a session.
  const sessions = useCodingAppSessionRedemptions();
  const reload = useCallback((): void => {
    const sequence = ++request.current;
    setLoading(true);
    void selectableRepositories().then(
      (projects) => {
        if (request.current !== sequence) return;
        setRepositories(projects);
        setRead(true);
        setError(false);
        setLoading(false);
      },
      (error: unknown) => {
        if (request.current !== sequence) return;
        setError(true);
        setLoading(false);
        reportCatalogFailure(error);
      },
    );
  }, []);
  useEffect(() => {
    if (!enabled) return;
    reload();
    const onFocus = (): void => reload();
    window.addEventListener("focus", onFocus);
    return (): void => {
      request.current += 1;
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, reload, refreshKey, sessions]);
  return { repositories, loading, read, error, reload };
}

// The folder name of a POSIX or a Windows path, ignoring trailing separators (#3630): the last
// non-empty segment, found by a plain scan rather than a backtracking trailing-separator pattern.
export function repositoryName(root: string): string {
  const parts = root.split(/[\\/]/u);
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const part = parts[index];
    if (part !== undefined && part.length > 0) return part;
  }
  return root;
}

const FolderIcon = Icons.folder;
const BranchIcon = Icons.branch;

type SelectorPlacement = "composer" | "setup";
export type WorkbenchExecutionLocation = "local" | "worktree";

interface RepositoryOption {
  readonly value: string;
  readonly label: string;
  /** The full path under the name, like the Git window's picker: two folders can share a name. */
  readonly description?: string;
  readonly disabled?: boolean;
  readonly badge?: string;
}

// U-16: a folder that exists but changed since it was added stays enabled — choosing it reconnects
// it. A folder that is gone, or that the read surface refuses, carries its plain badge, and choosing
// it offers to remove the registration: nothing else can be done with it, and a moved folder's old
// entry would otherwise stay in the list for good (#4666).
function registeredOption(
  project: ProjectWithAvailability,
  t: CodingWorkbenchTranslate,
): RepositoryOption {
  const base = {
    value: project.path,
    label: project.name || repositoryName(project.path),
    description: project.path,
  };
  if (locallyAvailable(project)) return base;
  if (needsReconnect(project)) {
    return { ...base, description: t("codingWorkbench.repository.changedReason") };
  }
  // Choosing this row opens the removal question, so the row says so (it is read aloud with it).
  return {
    ...base,
    description: t("codingWorkbench.repository.removeOptionHint", { path: project.path }),
    badge: t("codingWorkbench.repository.unavailable"),
  };
}

/** A registered repository that cannot be worked in because its folder is gone. */
function unavailableRegistration(catalog: CatalogState, path: string): boolean {
  const project = repositoryRegistration(catalog.repositories, path);
  return project !== undefined && !locallyAvailable(project) && !needsReconnect(project);
}

function repositoryOptions(
  catalog: CatalogState,
  root: string | null,
  t: CodingWorkbenchTranslate,
): readonly RepositoryOption[] {
  const registered = catalog.repositories.map((project) => registeredOption(project, t));
  if (root === null || registered.some((project) => project.value === root)) return registered;
  const own = { value: root, label: repositoryName(root), description: root };
  if (!catalog.read) return [own, ...registered];
  const unavailable = { disabled: true, badge: t("codingWorkbench.repository.unavailable") };
  return [{ ...own, ...unavailable }, ...registered];
}

/**
 * What the workspace controls wait for. While Keiko reads, opens or switches the workspace (`true`),
 * an open list stays usable: the window takes a new choice at any time and sends it after the request
 * it replaces. While the history changes, such as at a run's start, no choice may come in between.
 */
export type WorkspaceWait = boolean | "changing";

/** Workspace lists stay open and usable while the workspace is being read. */
function WorkspaceContextSelect({
  busy,
  ...props
}: Omit<KeikoSelectProps, "busy"> & { readonly busy: WorkspaceWait }): ReactNode {
  return <KeikoSelect {...props} busy={busy !== false} stayOpenWhileBusy={busy !== "changing"} />;
}

// The trigger of a chip: the setup form's field, or the composer's compact chip that hugs its
// label and shortens it only in a tight row. The title always says the whole name, on hover and as
// the control's description.
function chipTrigger(
  placement: SelectorPlacement,
  name: string,
): {
  readonly triggerClassName: string | undefined;
  readonly triggerPartClassNames: KeikoSelectProps["triggerPartClassNames"];
  readonly triggerTitle: string;
  readonly menuPlacement: "up";
  readonly showMenuHeader: false;
} {
  return {
    menuPlacement: "up",
    showMenuHeader: false,
    triggerClassName: placement === "setup" ? styles.cmpSetupSelectorTrigger : "cmp-model-select",
    triggerPartClassNames: {
      copy: styles.cmpPlaceChipCopy ?? "",
      caret: styles.cmpPlaceChipCaret ?? "",
    },
    triggerTitle: name,
  };
}

interface RepositoryChipProps {
  readonly root: string | null;
  readonly locked: boolean;
  readonly busy: WorkspaceWait;
  readonly catalog: CatalogState;
  readonly onSelect: (root: string) => void;
  readonly removal: RepositoryRemoval;
  readonly t: CodingWorkbenchTranslate;
  readonly placement: SelectorPlacement;
}

function selectedRegistrationPath(catalog: CatalogState, root: string | null): string | null {
  if (root === null) return null;
  if (catalog.selection?.root === root) return catalog.selection.registration;
  return repositoryRegistration(catalog.repositories, root)?.path ?? root;
}

function useRepositoryPicker(): Exclude<KeikoSelectProps["openRef"], undefined> {
  return useContext(WorkbenchPickers)?.repository ?? null;
}

function RepositoryMenu({
  root,
  locked,
  busy,
  catalog,
  onSelect,
  t,
  placement,
}: RepositoryChipProps): ReactNode {
  const repository = useRepositoryPicker();
  const picked = selectedRegistrationPath(catalog, root);
  const registration =
    picked === null ? undefined : repositoryRegistration(catalog.repositories, picked);
  const options = repositoryOptions(catalog, picked, t);
  const removable = !locked && registration !== undefined;
  const selected = options.find((option) => option.value === picked);
  const label =
    selected?.label ??
    t(catalog.loading ? "codingWorkbench.repository.loading" : "codingWorkbench.repository.none");
  return (
    <WorkspaceContextSelect
      openRef={repository}
      value={picked ?? ""}
      sections={[
        { options },
        {
          options: [...repositoryAddOptions(t), ...(removable ? [repositoryRemoveOption(t)] : [])],
        },
      ]}
      onValueChange={onSelect}
      onOpen={catalog.reload}
      busy={busy}
      menuStatus={
        catalog.loading && !catalog.read ? t("codingWorkbench.repository.loading") : undefined
      }
      disabled={locked}
      placeholder={label}
      ariaLabel={t("codingWorkbench.repository.choose")}
      leadingVisual={<FolderIcon size={15} aria-hidden="true" />}
      {...chipTrigger(placement, label)}
      showTriggerDescription={false}
      menuPopoverMinWidth={280}
      searchPlaceholder={t("codingWorkbench.repository.search")}
      searchEmptyLabel={t("codingWorkbench.repository.noMatches")}
    />
  );
}

// Set when the removed repository was the window's own: the window returns to its setup view, whose
// repository field mounts new, and the person's focus (which sat in the field that is gone) goes
// there instead of dropping to the page. Only focus that did drop moves: a field that mounts later,
// while the person types somewhere else, never takes it (#4667).
let focusPickerOnNextMount = false;

function focusDroppedToPage(): boolean {
  const active = document.activeElement;
  return active === null || active === document.body;
}

// The menu's last two entries clone a repository or open a folder (#4616); what they add is
// selected at once, and the catalog reloads so it appears with its name.
function RepositoryChip(props: RepositoryChipProps): ReactNode {
  const { catalog, onSelect, placement, removal, t } = props;
  const addition = useRepositoryAddition(t);
  const chip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focusPickerOnNextMount) return;
    focusPickerOnNextMount = false;
    if (!focusDroppedToPage()) return;
    // The new field may be locked for a moment while the active binding is read again; a plain
    // focus() on it would leave the person on the page. The restoration waits until it is enabled.
    const field = chip.current?.querySelector<HTMLElement>('[role="combobox"]');
    if (field !== null && field !== undefined) restoreModalTriggerFocus(field);
  }, []);
  return (
    <SelectorField
      placement={placement}
      label={t("codingWorkbench.repository.label")}
      fieldRef={chip}
    >
      <RepositoryMenu
        {...props}
        onSelect={(value): void => {
          if (addition.start(value) || removal.start(value)) return;
          // The selected repository too: its help says to choose it in this list to remove it (#4667).
          if (unavailableRegistration(catalog, value)) removal.startFor(value);
          else onSelect(value);
        }}
      />
      <RepositoryAddDialog
        addition={addition}
        onAdded={(path): void => {
          catalog.reload();
          onSelect(path);
        }}
      />
    </SelectorField>
  );
}

function repositoryNameIn(catalog: CatalogState, path: string): string {
  const listed = repositoryRegistration(catalog.repositories, path)?.name;
  return listed === undefined || listed === "" ? repositoryName(path) : listed;
}

// Every Workbench handles the removal notification, including the window that removed the project.
// Each reloads its catalog and binding; a matching window returns to setup with no selected root.
function useSelectorRemoval(
  root: string | null,
  catalog: CatalogState,
  onSelect: (root: string) => void,
  t: CodingWorkbenchTranslate,
): RepositoryRemoval {
  const refreshBinding = useOptionalActiveWorkspace()?.refresh;
  const announcer = useOptionalAnnouncer();
  const session = useOptionalChatSessionCatalog();
  const { reload } = catalog;
  useEffect(
    () =>
      subscribeProjectRemoved((removed) => {
        try {
          reload();
          void refreshBinding?.().catch(reportRepositoryRemovalFollowUpFailure);
          if (removed === root) onSelect("");
        } catch (error) {
          reportRepositoryRemovalFollowUpFailure(error);
        }
      }),
    [onSelect, refreshBinding, reload, root],
  );
  return useRepositoryRemoval(root, (removed): void => {
    const name = repositoryNameIn(catalog, removed);
    if (removed === root) focusPickerOnNextMount = true;
    endSessionOfRemovedProject(session, removed);
    announcer.announce(t("codingWorkbench.repository.removed", { name }));
  });
}

// The current branch first, then every other local branch. #I review: a stored branch that is
// not (or no longer) in the loaded list is marked the same way an unregistered root is — disabled,
// with the "unavailable" badge — rather than shown as an ordinary selectable option. `loaded` gates
// this: while the list is still loading or unreadable, an absent match says nothing yet.
export function branchOptions(
  current: string,
  branches: readonly { readonly name: string }[],
  loaded: boolean,
  unavailableBadge: string,
): readonly RepositoryOption[] {
  const rest = branches
    .filter((entry) => entry.name !== current)
    .map((entry) => ({ value: entry.name, label: entry.name }));
  if (current === "") return rest;
  const missing = loaded && !branches.some((entry) => entry.name === current);
  return [
    {
      value: current,
      label: current,
      ...(missing ? { disabled: true, badge: unavailableBadge } : {}),
    },
    ...rest,
  ];
}

// The branch read failed, or answered that Git cannot serve this root: a rejected read sets `error`,
// while an ordinary folder answers HTTP 200 with `available: false` (PR #3625 review).
function branchReadUnavailable(branchState: RepositoryBranchState): boolean {
  return branchState.error !== null || branchState.response?.available === false;
}

/** What the chip says: a new worktree starts from the branch, a checkout already stands on it. */
function branchChipLabel(
  current: string,
  fresh: boolean,
  t: CodingWorkbenchTranslate,
): string | undefined {
  if (!fresh || current === "") return undefined;
  return t("codingWorkbench.composer.place.fromBranch", { branch: current });
}

function BranchChip({
  root,
  branch,
  fresh,
  locked,
  busy,
  branchState,
  onSelect,
  t,
  placement,
}: {
  readonly root: string | null;
  readonly branch: string | null;
  readonly fresh: boolean;
  readonly locked: boolean;
  readonly busy: WorkspaceWait;
  readonly branchState: RepositoryBranchState;
  readonly onSelect: (branch: string) => void;
  readonly t: CodingWorkbenchTranslate;
  readonly placement: SelectorPlacement;
}): ReactNode {
  const current = branch ?? branchState.currentBranch ?? "";
  const unreadable = branchReadUnavailable(branchState);
  const options = branchOptions(
    current,
    branchState.branches,
    !unreadable && !branchState.loading,
    t("codingWorkbench.repository.unavailable"),
  );
  const label = current || t("codingWorkbench.repository.noBranch");
  return (
    <WorkspaceContextSelect
      value={current}
      sections={[{ options }]}
      onValueChange={onSelect}
      busy={busy || branchState.loading}
      disabled={locked || root === null || unreadable || options.length === 0}
      placeholder={label}
      triggerLabel={branchChipLabel(current, fresh, t)}
      ariaLabel={t("codingWorkbench.repository.chooseBranch")}
      leadingVisual={<BranchIcon size={15} aria-hidden="true" />}
      {...chipTrigger(placement, label)}
      menuPopoverMinWidth={340}
      menuPopoverMaxHeight={280}
      searchPlaceholder={t("codingWorkbench.repository.searchBranch")}
      searchEmptyLabel={t("codingWorkbench.repository.noBranchMatches")}
      mono
    />
  );
}

const LOCATION_LABEL_KEYS = {
  local: "codingWorkbench.repository.locationLocal",
  worktree: "codingWorkbench.repository.locationWorktree",
} as const satisfies Record<WorkbenchExecutionLocation, Parameters<CodingWorkbenchTranslate>[0]>;

const ALL_LOCATIONS: readonly WorkbenchExecutionLocation[] = ["local", "worktree"];

// #4068: only the locations the runtime can confine are offered; absent, both are.
function LocationChip({
  location,
  offered = ALL_LOCATIONS,
  locked,
  busy,
  onSelect,
  t,
  placement,
}: {
  readonly location: WorkbenchExecutionLocation | null;
  readonly offered?: readonly WorkbenchExecutionLocation[] | undefined;
  readonly locked: boolean;
  readonly busy: WorkspaceWait;
  readonly onSelect: (location: WorkbenchExecutionLocation) => void;
  readonly t: CodingWorkbenchTranslate;
  readonly placement: SelectorPlacement;
}): ReactNode {
  const LocationIcon = Icons.terminal;
  const options = ALL_LOCATIONS.filter(
    (candidate) => candidate === location || offered.includes(candidate),
  ).map((value) => ({ value, label: t(LOCATION_LABEL_KEYS[value]) }));
  const name = t(
    location === null
      ? "codingWorkbench.repository.startPlaceTitle"
      : LOCATION_LABEL_KEYS[location],
  );
  return (
    <WorkspaceContextSelect
      value={location ?? ""}
      sections={[{ options }]}
      onValueChange={(value): void => onSelect(value === "worktree" ? "worktree" : "local")}
      busy={busy}
      disabled={locked || options.length < 2}
      ariaLabel={t("codingWorkbench.repository.locationLabel")}
      leadingVisual={<LocationIcon size={15} aria-hidden="true" />}
      {...chipTrigger(placement, name)}
      menuPopoverMinWidth={260}
    />
  );
}

// A registered folder that still exists but whose workspace connection no longer matches the
// directory behind it (a repository deleted and cloned again at the same path): the person can
// reconnect it in one step, so the notice offers that instead of only naming the problem.
function repositoryReconnectable(root: string | null, catalog: CatalogState): boolean {
  if (root === null || catalog.loading || catalog.error) return false;
  const selected = repositoryRegistration(catalog.repositories, root);
  return selected !== undefined && selected.available && selected.workspaceAvailable === false;
}

type UnavailableHelpKey =
  | "codingWorkbench.repository.unavailableHelp"
  | "codingWorkbench.repository.changedHelp"
  | "codingWorkbench.repository.unregisteredHelp";

// One help per cause, each naming only the ways out that are really offered: a folder that changed
// has a Reconnect button, a folder that is gone can be removed from the list, a folder that is not
// registered can only be added again.
function unavailableHelpKey(
  root: string | null,
  catalog: CatalogState,
): UnavailableHelpKey | undefined {
  if (root === null || !repositoryUnavailable(root, catalog)) return undefined;
  const selected = repositoryRegistration(catalog.repositories, root);
  if (selected === undefined) return "codingWorkbench.repository.unregisteredHelp";
  return needsReconnect(selected)
    ? "codingWorkbench.repository.changedHelp"
    : "codingWorkbench.repository.unavailableHelp";
}

function repositoryUnavailable(root: string | null, catalog: CatalogState): boolean {
  if (root === null || catalog.loading || catalog.error) return false;
  const selected = repositoryRegistration(catalog.repositories, root);
  return selected === undefined || !locallyAvailable(selected);
}

// #B review: a registered, workspace-available root that is not (or no longer) a Git repository —
// `repositoryUnavailable` above says nothing about this, since it only checks catalog membership.
// The branch read IS the signal: a rejected read, or a resolved one that says Git cannot serve this
// root (`branchReadUnavailable`). Gated the same way the branch chip locks itself (never while already flagged
// unavailable, or while either read is still settling), so the two notices stay mutually exclusive.
function repositoryBranchUnavailable(
  root: string | null,
  unavailable: boolean,
  catalog: CatalogState,
  branchState: RepositoryBranchState,
): boolean {
  return (
    root !== null &&
    !unavailable &&
    !catalog.loading &&
    !catalog.error &&
    !branchState.loading &&
    !branchState.ordinaryFolder &&
    branchReadUnavailable(branchState)
  );
}

// A registered folder the branch read answered as an ordinary folder (not a Git repository). It is
// no failure: the Workbench works in it without a branch (owner decision 2026-10-30), so it gets a
// non-blocking hint, no "Open Git" escape and no alert.
function repositoryFolderMode(
  root: string | null,
  unavailable: boolean,
  catalog: CatalogState,
  branchState: RepositoryBranchState,
): boolean {
  return (
    root !== null &&
    !unavailable &&
    !catalog.loading &&
    !catalog.error &&
    branchState.ordinaryFolder
  );
}

function SelectorField({
  placement,
  label,
  fieldRef,
  chip,
  children,
}: {
  readonly placement: SelectorPlacement;
  readonly label: string;
  readonly fieldRef?: Ref<HTMLDivElement>;
  readonly chip?: "branch" | "location";
  readonly children: ReactNode;
}): ReactNode {
  return (
    <div
      ref={fieldRef}
      data-chip={chip}
      className={
        placement === "setup"
          ? styles.cmpSetupSelectorField
          : `cmp-model ${styles.cmpRepositorySelectorChip}`
      }
    >
      {placement === "setup" ? <span>{label}</span> : null}
      {children}
    </div>
  );
}

// The help for a repository Git no longer lists, for a folder the server's read surface excludes
// (#3873 F1: a policy decision the Git window names as `DENIED`, never a missing Git repository), or
// for a folder whose Git status could not be read.
function selectorNoticeKey(
  unavailableHelp: UnavailableHelpKey | undefined,
  branchUnavailable: boolean,
  branchDenied: boolean,
  unsafe: boolean,
): Parameters<CodingWorkbenchTranslate>[0] | undefined {
  if (unavailableHelp !== undefined) return unavailableHelp;
  if (branchDenied) return "codingWorkbench.repository.deniedHelp";
  if (unsafe) return "codingWorkbench.repository.locationUnsafe";
  if (branchUnavailable) return "codingWorkbench.repository.gitUnavailableHelp";
  return undefined;
}

function FailedReadNotice({
  message,
  onRetry,
  t,
}: {
  readonly message: "loadError" | "gitCommandFailed";
  readonly onRetry: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <RetryMessage
      text={t(`codingWorkbench.repository.${message}`)}
      className={styles.cmpRepositorySelectorNotice}
      role="alert"
      tone="danger"
      retry={{ label: t("codingWorkbench.repository.retryLoad"), onRetry }}
    />
  );
}

// #D review: a catalog-error notice with a way back. The repository menu stays open-able on
// `catalog.error` so its Clone repository… and Open folder… entries stay reachable (#4616) and its
// `onOpen={catalog.reload}` retries, and the notice offers an explicit Retry too. Reuses the one retry
// affordance the Workbench already has (`RetryMessage`, CodingWorkbenchChanges.tsx) instead of a
// second copy of "message plus button".
function SelectorNotice({
  unavailableHelp,
  branchUnavailable,
  branchDenied,
  unsafe,
  retryFailedRead,
  folderMode,
  folderUnsupported,
  gitMissing,
  catalogError,
  onRetryCatalog,
  t,
}: {
  readonly unavailableHelp: UnavailableHelpKey | undefined;
  readonly branchUnavailable: boolean;
  readonly branchDenied: boolean;
  readonly unsafe: boolean;
  readonly retryFailedRead: (() => void) | undefined;
  readonly folderMode: boolean;
  // #4068: the runtime confines no work in place, so this ordinary folder cannot run here.
  readonly folderUnsupported: boolean;
  readonly gitMissing: boolean;
  readonly catalogError: boolean;
  readonly onRetryCatalog: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  // Without a connection the list cannot be read; the one connection notice says what to do.
  const held = useHeldNotice("checkout", catalogError);
  if (held) return null;
  if (catalogError) return <FailedReadNotice message="loadError" onRetry={onRetryCatalog} t={t} />;
  if (retryFailedRead !== undefined)
    return <FailedReadNotice message="gitCommandFailed" onRetry={retryFailedRead} t={t} />;
  if (folderMode)
    return <FolderNotice unsupported={folderUnsupported} gitMissing={gitMissing} t={t} />;
  const key = selectorNoticeKey(unavailableHelp, branchUnavailable, branchDenied, unsafe);
  if (key === undefined) return null;
  return (
    <p className={styles.cmpRepositorySelectorNotice} role="alert">
      {t(key)}
    </p>
  );
}

/** Without Git nobody can say that this is no repository, so the text names what is missing. */
export function folderUnsupportedKey(gitMissing: boolean): Parameters<CodingWorkbenchTranslate>[0] {
  return gitMissing
    ? "codingWorkbench.repository.folderModeUnsupportedNoGit"
    : "codingWorkbench.repository.folderModeUnsupported";
}

// An ordinary folder works in place; #4068: where the runtime confines no work in place, it says
// that the folder cannot run here instead.
function FolderNotice({
  unsupported,
  gitMissing,
  t,
}: {
  readonly unsupported: boolean;
  readonly gitMissing: boolean;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return unsupported ? (
    <p
      className={styles.cmpRepositorySelectorNotice}
      role="alert"
      data-testid="coding-workbench-folder-unsupported"
    >
      {t(folderUnsupportedKey(gitMissing))}
    </p>
  ) : (
    <RepositorySetupHint testId="coding-workbench-folder-hint">
      {t(
        gitMissing
          ? "codingWorkbench.repository.folderModeHintNoGit"
          : "codingWorkbench.repository.folderModeHint",
      )}
    </RepositorySetupHint>
  );
}

// No project yet (nothing was chosen, and nothing refused is offered as a default): one plain
// sentence and one button that leads to choosing a folder (#4371).
function GitEscape({
  noProject,
  onOpenGit,
  t,
}: {
  readonly noProject: boolean;
  readonly onOpenGit: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <button type="button" className={styles.cmpRepositorySelectorGit} onClick={onOpenGit}>
      {t(
        noProject ? "codingWorkbench.repository.chooseFolder" : "codingWorkbench.repository.manage",
      )}
    </button>
  );
}

function RepositorySetupHint({
  testId,
  children,
}: {
  readonly testId: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <output className={styles.cmpRepositorySelectorNotice} data-testid={testId} data-tone="hint">
      <FolderIcon size={14} aria-hidden="true" />
      {children}
    </output>
  );
}

// The way back when the catalog failed, the repository left Git, or a registered folder never
// was a Git repository (#B review): open Git from the setup form, and say what happened.
interface SelectorRecoveryProps {
  readonly placement: SelectorPlacement;
  readonly root: string | null;
  readonly unavailable: boolean;
  readonly unavailableHelp: UnavailableHelpKey | undefined;
  readonly branchUnavailable: boolean;
  readonly branchDenied: boolean;
  readonly unsafe: boolean;
  readonly retryFailedRead: (() => void) | undefined;
  readonly folderMode: boolean;
  readonly folderUnsupported: boolean;
  readonly gitMissing: boolean;
  readonly catalogError: boolean;
  readonly onOpenGit: () => void;
  readonly onRetryCatalog: () => void;
  readonly t: CodingWorkbenchTranslate;
}

function SelectorRecovery({
  placement,
  root,
  unavailable,
  unavailableHelp,
  branchUnavailable,
  branchDenied,
  unsafe,
  retryFailedRead,
  folderMode,
  folderUnsupported,
  gitMissing,
  catalogError,
  onOpenGit,
  onRetryCatalog,
  t,
}: SelectorRecoveryProps): ReactNode {
  const noProject = placement === "setup" && root === null && !catalogError;
  const showGit =
    placement === "setup" && (root === null || unavailable || branchUnavailable || catalogError);
  return (
    <>
      {showGit ? <GitEscape noProject={noProject} onOpenGit={onOpenGit} t={t} /> : null}
      {noProject ? (
        <RepositorySetupHint testId="coding-workbench-no-project">
          {t("codingWorkbench.repository.noProject")}
        </RepositorySetupHint>
      ) : null}
      <SelectorNotice
        unavailableHelp={unavailableHelp}
        branchUnavailable={branchUnavailable}
        branchDenied={branchDenied}
        unsafe={unsafe}
        retryFailedRead={retryFailedRead}
        folderMode={folderMode}
        folderUnsupported={folderUnsupported}
        gitMissing={gitMissing}
        catalogError={catalogError}
        onRetryCatalog={onRetryCatalog}
        t={t}
      />
    </>
  );
}

interface RepositorySelectorState {
  readonly catalog: CatalogState;
  readonly removal: RepositoryRemoval;
  readonly unavailable: boolean;
  readonly unavailableHelp: UnavailableHelpKey | undefined;
  readonly branchLocked: boolean;
  readonly branchState: RepositoryBranchState;
  readonly branchUnavailable: boolean;
  // #3873 F1: the branch read was refused as an access decision, not answered by Git.
  readonly branchDenied: boolean;
  // The root is an ordinary folder: no branch, no Git features, but fully usable.
  readonly folderMode: boolean;
  // #4068: ...unless the runtime confines no work in place.
  readonly folderUnsupported: boolean;
  readonly reconnectable: boolean;
  // U-16: choosing a changed folder reconnects it first; the failure stays visible.
  readonly choose: (root: string) => void;
  readonly reconnectFailed: boolean;
  readonly reconnectFailedFrom: ReconnectOrigin | null;
  // The folder the failed reconnect tried, which the person may remove instead.
  readonly reconnectFailedPath: string | null;
  // The Reconnect button: reconnects the selected folder and tells the window, never re-selects it.
  readonly reconnectSelected: (root: string) => void;
  // U-44: a reconnect is running; the repository field stays locked until it lands.
  readonly reconnecting: boolean;
}

function useSelectorCatalog(catalogRefreshKey: string | undefined): CatalogState {
  const shared = useContext(WorkbenchRepositoryCatalog);
  const standalone = useGitRepositoryCatalog(catalogRefreshKey, shared === null);
  const sharedReload = shared?.reload;
  useEffect(() => {
    if (catalogRefreshKey !== undefined) sharedReload?.();
  }, [catalogRefreshKey, sharedReload]);
  return shared ?? standalone;
}

function useSelectorBranch(
  root: string | null,
  locked: boolean,
  unavailable: boolean,
  catalog: CatalogState,
  offered: CodingWorkbenchRepositorySelectorProps["offeredLocations"],
): Pick<
  RepositorySelectorState,
  | "branchLocked"
  | "branchState"
  | "branchUnavailable"
  | "branchDenied"
  | "folderMode"
  | "folderUnsupported"
> {
  const branchLocked = locked || unavailable;
  const branchState = useRepositoryBranchState(branchLocked ? null : root);
  const branchUnavailable = repositoryBranchUnavailable(root, unavailable, catalog, branchState);
  const branchDenied = branchUnavailable && branchState.denied;
  const folderMode = repositoryFolderMode(root, unavailable, catalog, branchState);
  const folderUnsupported = folderMode && offered !== undefined && !offered.includes("local");
  return {
    branchLocked,
    branchState,
    branchUnavailable,
    branchDenied,
    folderMode,
    folderUnsupported,
  };
}

function useRepositorySelectorState(
  root: string | null,
  locked: boolean,
  {
    offeredLocations,
    catalogRefreshKey,
    onSelect,
    onReconnected,
  }: CodingWorkbenchRepositorySelectorProps,
  t: CodingWorkbenchTranslate,
): RepositorySelectorState {
  const catalog = useSelectorCatalog(catalogRefreshKey);
  const registeredRoot = selectedRegistrationPath(catalog, root);
  const removal = useSelectorRemoval(registeredRoot, catalog, onSelect, t);
  const reconnect = useRepositoryReconnect(
    catalog.repositories,
    catalog.reload,
    onSelect,
    (registration, workspaceRoot): void => {
      if (
        root === null ||
        workspaceRoot === undefined ||
        catalog.acceptReconnect?.(registration, root, workspaceRoot) !== true
      )
        onReconnected?.();
    },
  );
  const unavailable = repositoryUnavailable(registeredRoot, catalog);
  const branch = useSelectorBranch(root, locked, unavailable, catalog, offeredLocations);
  return {
    catalog,
    removal,
    unavailable,
    unavailableHelp: unavailableHelpKey(registeredRoot, catalog),
    ...branch,
    reconnectable: repositoryReconnectable(registeredRoot, catalog),
    choose: reconnect.choose,
    reconnectSelected: (path): void => reconnect.reconnectSelected(registeredRoot ?? path),
    reconnectFailed: reconnect.failed,
    reconnectFailedFrom: reconnect.failedFrom,
    reconnectFailedPath: reconnect.failedPath,
    reconnecting: reconnect.reconnecting,
  };
}

interface CodingWorkbenchRepositorySelectorProps {
  readonly root: string | null;
  readonly branch: string | null;
  readonly locked: boolean;
  /** Temporary binding work leaves the repository control focusable. */
  readonly busy?: WorkspaceWait;
  readonly onSelect: (root: string) => void;
  readonly onSelectBranch: (branch: string) => void;
  /** Null while the person has not said where to work. */
  readonly location: WorkbenchExecutionLocation | null;
  /**
   * The window treats the root as an ordinary folder. It decides, not this control's own reads: they
   * may still be under way or have failed, and a worktree offered here would be the folder itself.
   */
  readonly folder?: boolean;
  /** The locations the runtime can confine (#4068); absent, both are offered. */
  readonly offeredLocations?: readonly WorkbenchExecutionLocation[] | undefined;
  readonly onSelectLocation: (location: WorkbenchExecutionLocation) => void;
  readonly onOpenGit: () => void;
  readonly placement?: SelectorPlacement;
  /** A change reloads the repository catalog (the folder's workspace availability moved). */
  readonly catalogRefreshKey?: string | undefined;
  /** The person reconnected the selected repository: the window binds it again. */
  readonly onReconnected?: (() => void) | undefined;
}

function LocationSelectorField({
  location,
  offered,
  locked,
  busy,
  onSelect,
  placement,
  t,
}: {
  readonly location: WorkbenchExecutionLocation | null;
  readonly offered: readonly WorkbenchExecutionLocation[] | undefined;
  readonly locked: boolean;
  readonly busy: WorkspaceWait;
  readonly onSelect: (location: WorkbenchExecutionLocation) => void;
  readonly placement: SelectorPlacement;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <SelectorField
      chip="location"
      placement={placement}
      label={t("codingWorkbench.repository.locationLabel")}
    >
      <LocationChip
        location={location}
        offered={offered}
        locked={locked}
        busy={busy}
        onSelect={onSelect}
        t={t}
        placement={placement}
      />
    </SelectorField>
  );
}

function BranchSelectorField({
  root,
  branch,
  fresh,
  locked,
  busy,
  state,
  onSelect,
  placement,
  t,
}: {
  readonly root: string | null;
  readonly branch: string | null;
  readonly fresh: boolean;
  readonly locked: boolean;
  readonly busy: WorkspaceWait;
  readonly state: RepositoryBranchState;
  readonly onSelect: (branch: string) => void;
  readonly placement: SelectorPlacement;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <SelectorField
      placement={placement}
      label={t("codingWorkbench.repository.branchLabel")}
      chip="branch"
    >
      <BranchChip
        root={root}
        branch={branch}
        fresh={fresh}
        locked={locked}
        busy={busy}
        branchState={state}
        onSelect={onSelect}
        t={t}
        placement={placement}
      />
    </SelectorField>
  );
}

// One click re-connects the registered folder through the shared reconnect hook (the same route the
// Git window uses): the connection is proven afresh by the server, never assumed. The hook owns the
// deadline, the diagnostics and the failure notice; a refusal says so in plain words.
function ReconnectAction({
  root,
  state,
  t,
}: {
  readonly root: string;
  readonly state: RepositorySelectorState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <button
      type="button"
      className={styles.cmpRepositorySelectorGit}
      disabled={state.reconnecting}
      onClick={() => {
        state.reconnectSelected(root);
      }}
      data-testid="coding-workbench-reconnect"
    >
      {t("codingWorkbench.repository.reconnect")}
    </button>
  );
}

function SelectorRecoveryForState({
  root,
  state,
  placement,
  onOpenGit,
  t,
}: {
  readonly root: string | null;
  readonly state: RepositorySelectorState;
  readonly placement: SelectorPlacement;
  readonly onOpenGit: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <>
      <SelectorRecoveryNotice
        root={root}
        state={state}
        placement={placement}
        onOpenGit={onOpenGit}
        t={t}
      />
      {root !== null && state.reconnectable ? (
        <ReconnectAction root={root} state={state} t={t} />
      ) : null}
      <ReconnectNotice
        failed={state.reconnectFailed}
        reconnecting={state.reconnecting}
        failedFrom={state.reconnectFailedFrom}
        onRemove={
          state.reconnectFailedPath === null
            ? undefined
            : (): void => {
                if (state.reconnectFailedPath !== null) {
                  state.removal.startFor(state.reconnectFailedPath);
                }
              }
        }
        t={t}
      />
    </>
  );
}

function SelectorRecoveryNotice({
  root,
  state,
  placement,
  onOpenGit,
  t,
}: {
  readonly root: string | null;
  readonly state: RepositorySelectorState;
  readonly placement: SelectorPlacement;
  readonly onOpenGit: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <SelectorRecovery
      placement={placement}
      root={root}
      unavailable={state.unavailable}
      unavailableHelp={state.unavailableHelp}
      branchUnavailable={state.branchUnavailable}
      branchDenied={state.branchDenied}
      retryFailedRead={
        root !== null && state.branchUnavailable && state.branchState.gitRefusal === "git-error"
          ? (): void => notifyGitRepositoryStateInvalidated(root)
          : undefined
      }
      unsafe={state.branchUnavailable && state.branchState.gitRefusal === "unsafe-repository"}
      folderMode={state.folderMode}
      folderUnsupported={state.folderUnsupported}
      gitMissing={state.branchState.gitMissing}
      catalogError={state.catalog.error}
      onOpenGit={onOpenGit}
      onRetryCatalog={state.catalog.reload}
      t={t}
    />
  );
}

function RepositorySelectorField({
  root,
  locked,
  busy,
  state,
  onSelect,
  placement,
  t,
}: {
  readonly root: string | null;
  readonly locked: boolean;
  readonly busy: WorkspaceWait;
  readonly state: RepositorySelectorState;
  readonly onSelect: (root: string) => void;
  readonly placement: SelectorPlacement;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <>
      <RepositoryChip
        root={root}
        locked={locked}
        busy={busy || state.reconnecting}
        catalog={state.catalog}
        onSelect={onSelect}
        removal={state.removal}
        t={t}
        placement={placement}
      />
      <SelectorRemoveDialog removal={state.removal} catalog={state.catalog} t={t} />
    </>
  );
}

function ReconnectNotice({
  failed,
  reconnecting,
  failedFrom,
  onRemove,
  t,
}: {
  readonly failed: boolean;
  readonly reconnecting: boolean;
  // The failure names the Git route only when the Reconnect button started the attempt.
  readonly failedFrom: ReconnectOrigin | null;
  // A folder that cannot be reconnected can be removed instead of staying a dead entry.
  readonly onRemove: (() => void) | undefined;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  // The status region stays mounted and empty, so a screen reader announces the text swapped in.
  return (
    <>
      <output className={styles.cmpRepositorySelectorNotice}>
        {reconnecting ? t("codingWorkbench.repository.reconnecting") : null}
      </output>
      {failed ? (
        <p className={styles.cmpRepositorySelectorNotice} role="alert">
          {t(
            failedFrom === "button"
              ? "codingWorkbench.repository.reconnectFailed"
              : "codingWorkbench.repository.reconnectChoiceFailed",
          )}
        </p>
      ) : null}
      {failed && onRemove !== undefined ? (
        <button type="button" className={styles.cmpRepositorySelectorGit} onClick={onRemove}>
          {t("codingWorkbench.repository.removeAction")}
        </button>
      ) : null}
    </>
  );
}

// The location follows the repository: it waits for a reconnect, and an ordinary folder has none.
function locationLocked(
  locked: boolean,
  root: string | null,
  state: RepositorySelectorState,
  folder: boolean,
): boolean {
  return locked || state.reconnecting || root === null || folder;
}

function SelectorRemoveDialog({
  removal,
  catalog,
  t,
}: {
  readonly removal: RepositoryRemoval;
  readonly catalog: CatalogState;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <RepositoryRemoveDialog
      removal={removal}
      nameOf={(path): string => repositoryNameIn(catalog, path)}
      isUnavailable={(path): boolean => unavailableRegistration(catalog, path)}
      t={t}
    />
  );
}

/** An ordinary folder has one place. An open question there names none, unless nothing is open. */
function shownLocation(
  location: CodingWorkbenchRepositorySelectorProps["location"],
  inFolder: boolean,
  unsupported: boolean,
): CodingWorkbenchRepositorySelectorProps["location"] {
  return inFolder && (location !== null || unsupported) ? "local" : location;
}

/** The branch: in the strip above the composer, and behind its "…" once the strip is narrow. */
function BranchPlace({
  props,
  state,
  busy,
  t,
}: {
  readonly props: CodingWorkbenchRepositorySelectorProps;
  readonly state: RepositorySelectorState;
  readonly busy: WorkspaceWait;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const { root, branch, locked, placement = "composer" } = props;
  const field = (as: SelectorPlacement): ReactNode => (
    <BranchSelectorField
      root={root}
      branch={branch}
      fresh={placement === "composer" && props.location === "worktree"}
      locked={state.branchLocked || state.reconnecting}
      busy={busy}
      state={state.branchState}
      onSelect={props.onSelectBranch}
      t={t}
      placement={as}
    />
  );
  if (placement === "setup") return field("setup");
  const checkout = state.branchState.currentBranch;
  const chosen = branch !== null && checkout !== null && branch !== checkout ? branch : undefined;
  return (
    <>
      {field("composer")}
      <PlaceMore chosen={chosen} onOpenGit={locked ? props.onOpenGit : undefined}>
        {field("setup")}
      </PlaceMore>
    </>
  );
}

export function CodingWorkbenchRepositorySelector(
  props: CodingWorkbenchRepositorySelectorProps,
): ReactNode {
  const { root, locked, busy = false, placement = "composer", folder = false } = props;
  const t = useCodingWorkbenchTranslate();
  const state = useRepositorySelectorState(root, locked, props, t);
  const inFolder = folder || state.folderMode;
  return (
    <div className={placement === "setup" ? styles.cmpSetupSelector : styles.cmpRepositorySelector}>
      <div className={styles.cmpRepositorySelectorPlace}>
        <LocationSelectorField
          location={shownLocation(props.location, inFolder, state.folderUnsupported)}
          offered={props.offeredLocations}
          locked={locationLocked(locked, root, state, inFolder)}
          busy={busy}
          onSelect={props.onSelectLocation}
          t={t}
          placement={placement}
        />
        <RepositorySelectorField
          root={root}
          locked={locked}
          busy={busy}
          state={state}
          onSelect={state.choose}
          t={t}
          placement={placement}
        />
        <BranchPlace props={props} state={state} busy={busy} t={t} />
      </div>
      <SelectorRecoveryForState
        placement={placement}
        root={root}
        state={state}
        onOpenGit={props.onOpenGit}
        t={t}
      />
    </div>
  );
}
