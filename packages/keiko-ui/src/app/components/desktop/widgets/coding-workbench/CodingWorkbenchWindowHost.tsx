"use client";

import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import type {
  ClientCodingWorkbenchActivationTrigger,
  ClientCodingWorkbenchRepositorySource,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import {
  activationTriggerOf,
  reportCodingWorkbenchInteraction,
  reportCodingWorkbenchRepositoryResolved,
} from "@/lib/coding-workbench-interaction";
import {
  useOptionalActiveWorkspace,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";
import type { WindowCfgRecord, WindowRenderContext } from "../../windows/WindowsRegistry";
import { CodingWorkbenchWindow, type CodingWorkbenchGitTarget } from "./CodingWorkbenchWindow";
import { useWindowTaskSeed } from "./codingWorkbenchTaskSeed";
import { CodingWorkbenchSlotScope } from "./CodingWorkbenchSlotScope";
import {
  codingRepositorySelectionPatch,
  codingWindowSlot,
  NEW_WORKBENCH_CFG_KEY,
} from "../../hooks/codingWorkbenchSlots";
import {
  useGitRepositoryCatalog,
  WorkbenchRepositoryCatalog,
  type WorkbenchExecutionLocation,
} from "./CodingWorkbenchRepositorySelector";
import { repositoryRegistration } from "./codingWorkbenchRepositoryAvailability";
import {
  followedWorktree,
  workPlacesAfter,
  workPlacesOf,
  workPlacesPatch,
  workPlacesRefused,
  workPlacesWithTask,
} from "./workbenchWorkPlace";
import {
  ConnectorWindowsProvider,
  useWorkspaceConnectorWindows,
} from "../../connector-windows-context";

type WorkbenchCatalog = ReturnType<typeof useGitRepositoryCatalog>;
type CatalogSelection = NonNullable<WorkbenchCatalog["selection"]>;
type RegistrationStatus = ComponentProps<typeof CodingWorkbenchWindow>["registrationStatus"];

function pinnedAliasOf(
  cfg: WindowCfgRecord,
  repositoryPath: string | undefined,
): string | undefined {
  const binding = cfg.repositoryAliasBinding;
  return repositoryPath !== undefined &&
    Array.isArray(binding) &&
    binding[1] === repositoryPath &&
    (binding[0] === cfg.repositoryPath || binding[1] === cfg.repositoryPath)
    ? binding[0]
    : undefined;
}

/**
 * Keeps a repository the window worked in as its own. A place to work chosen for another one ends
 * here: a choice saved without its repository would otherwise count for the new one.
 */
function pinRepository(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
  repositoryPath: string,
  verifiedAlias?: string,
): void {
  const foreignLocation =
    cfg.executionLocation !== undefined &&
    (cfg.executionLocationRoot ?? cfg.repositoryPath) !== repositoryPath;
  const alias = verifiedAlias ?? pinnedAliasOf(cfg, repositoryPath);
  context.updateCfg({
    repositoryPath: alias ?? repositoryPath,
    ...(alias === undefined && cfg.repositoryAliasBinding === undefined
      ? {}
      : {
          repositoryAliasBinding: alias === undefined ? undefined : [alias, repositoryPath],
        }),
    repositoryPinned: true,
    ...(foreignLocation ? { executionLocation: undefined, executionLocationRoot: undefined } : {}),
  });
}

function openGit(context: WindowRenderContext, target: CodingWorkbenchGitTarget): void {
  const { root, binding, repositoryDialog, descriptionReview } = target;
  if (root !== null && descriptionReview !== undefined) {
    context.openWindow("governedPullRequest", {
      projectPath: root,
      descriptionOwnerAndRepo: descriptionReview.ownerAndRepo,
      descriptionPrNumber: descriptionReview.prNumber,
      descriptionProposalId: descriptionReview.proposalId,
      descriptionSnapshotDigest: descriptionReview.snapshotDigest,
    });
    return;
  }
  context.openWindow(
    "governedGit",
    repositoryDialog === undefined && root === null
      ? undefined
      : {
          ...(root === null ? {} : { projectPath: root }),
          ...(binding === "repository" ? { rootBinding: "coding-repository" } : {}),
          ...(repositoryDialog === undefined
            ? {}
            : { repositoryDialog, repositoryReturnWindow: context.windowId }),
        },
  );
}

// #E review: a chosen target branch is meaningful only for the repository it was chosen against.
// `context.updateCfg` merges its patch into the existing cfg, so a caller that changes
// `repositoryPath` without also naming `targetBranch` (Coding History's `onOpen`/`onNew`,
// CodingHistoryPanel.tsx) leaves a foreign branch in place. Fixed at the owning layer instead of at
// each caller: the branch is stored alongside the root it was chosen for, and is only ever handed
// to the window when that root still matches the one currently resolved — so ANY path that changes
// the repository, present or future, drops a foreign branch for free.
function resolvedTargetBranch(
  cfg: WindowCfgRecord,
  root: string | null | undefined,
): string | undefined {
  const targetBranch = typeof cfg.targetBranch === "string" ? cfg.targetBranch : undefined;
  const targetBranchRoot =
    typeof cfg.targetBranchRoot === "string" ? cfg.targetBranchRoot : undefined;
  if (
    targetBranch === undefined ||
    root === null ||
    root === undefined ||
    targetBranchRoot !== root
  )
    return undefined;
  return targetBranch;
}

// A branch is stored with the repository it was chosen for (#E). A window that shows the active
// binding's repository has no root of its own; without one the pick was stored for no repository
// and `resolvedTargetBranch` dropped it, so the branch control did nothing (#4491). The pick now
// pins the repository the window shows.
function branchSelectionPatch(
  cfg: WindowCfgRecord,
  branch: string,
  root: string | null | undefined,
  shownRoot: string | null,
): WindowCfgRecord {
  if (root !== null && root !== undefined) return { targetBranch: branch, targetBranchRoot: root };
  if (shownRoot === null) return { targetBranch: branch, targetBranchRoot: undefined };
  return {
    repositoryPath: shownRoot,
    targetBranch: branch,
    targetBranchRoot: shownRoot,
    repositoryPinned: undefined,
    // An older layout's Local named no repository. Naming one now is no choice of Local for it.
    ...(cfg.executionLocation === "local" && cfg.executionLocationRoot === undefined
      ? { executionLocation: undefined }
      : {}),
  };
}

function isHistoryRestore(selection: string | undefined): boolean {
  return selection !== undefined && !selection.startsWith("new:");
}

// A task from the history worked somewhere before this window opened it. A workspace that opens with
// it says where; without one the window asks (#4931).
function handledHistoryPatch(cfg: WindowCfgRecord, restoringHistory: boolean): WindowCfgRecord {
  const { repositoryPath } = cfg;
  return {
    historySelection: undefined,
    ...(restoringHistory
      ? {
          ...(typeof repositoryPath === "string"
            ? workPlacesPatch(workPlacesWithTask(workPlacesOf(cfg), repositoryPath))
            : {}),
          executionLocation: undefined,
          executionLocationRoot: undefined,
          targetBranch: undefined,
          targetBranchRoot: undefined,
        }
      : {}),
  };
}

// Existing windows may have no repositoryPath yet. Seed them once from the shell, then keep their
// own selection independent of subsequent Chat or Git context changes. The decision waits for the
// first render that knows the shell's state: a restored layout mounts this window on first paint,
// before the shell's project has loaded, and deciding then left the window without a repository
// for good. A window that meets an active task-workspace binding first never seeds.
//
// #4271: the decision also waits for the task-workspace state's first answer. Until then a null
// binding means "not read yet", not "unbound": seeding the shell's project in that window bound
// that folder in place of the active task workspace whenever the project loaded first. A failed
// read decides nothing either; the next successful read does. A binding that is present was read,
// so it decides at once. Without a provider (no task workspaces on this surface) there is nothing
// to wait for.
function activeBindingKnown(workspace: ActiveWorkspaceApi | null): boolean {
  // No provider reads as `undefined`, which is not null: known.
  return workspace?.activeBinding !== null || (!workspace.loading && !workspace.readFailed);
}

function shellSeed(context: WindowRenderContext): { readonly root: string | null } | null {
  if (context.activeBinding !== null) return { root: null };
  return typeof context.selectedRoot === "string" ? { root: context.selectedRoot } : null;
}

// What a window that forgot its repository decided: none, and the shell's own is not asked again.
const FORGOTTEN_SEED = { root: null } as const;

function useShellSeedRoot(
  context: WindowRenderContext,
  cfgRoot: string | undefined,
): { readonly root: string | null | undefined; readonly forget: () => void } {
  const workspace = useOptionalActiveWorkspace();
  const seed = useRef<{ readonly root: string | null } | null>(null);
  // A removed repository must not come back through the seed that once named it.
  const [forgotten, setForgotten] = useState(false);
  if (seed.current === null && cfgRoot === undefined && activeBindingKnown(workspace))
    seed.current = shellSeed(context);
  const decided = forgotten ? FORGOTTEN_SEED : seed.current;
  const reported = useRef(false);
  useEffect((): void => {
    if (decided === null || reported.current) return;
    reported.current = true;
    reportCodingWorkbenchInteraction(
      { interaction: decided.root === null ? "repository-seed-skipped" : "repository-seeded" },
      newClientCorrelationId(),
    );
  }, [decided]);
  return { root: decided?.root, forget: (): void => setForgotten(true) };
}

function repositorySourceOf(
  cfgRoot: string | undefined,
  seedRoot: string | null | undefined,
): ClientCodingWorkbenchRepositorySource | undefined {
  if (cfgRoot !== undefined) return "window";
  if (seedRoot === undefined) return undefined;
  return seedRoot === null ? "none" : "shell";
}

// #4068: record once per mounted window where its repository came from, as soon as that is
// settled. A restored window that silently fell back to the shell's folder was the gap that kept a
// wrong-repository start unexplained; later picks are the person's own and are not reported.
function useRepositorySourceReport(
  source: ClientCodingWorkbenchRepositorySource | undefined,
): void {
  const reported = useRef(false);
  useEffect(() => {
    if (reported.current || source === undefined) return;
    reported.current = true;
    reportCodingWorkbenchRepositoryResolved(source);
  }, [source]);
}

// A pinned repository keeps the window's identity while the workspace is gone or unreadable. It is
// not a selection: once another window moved the active workspace elsewhere, this window follows it
// instead of binding its own pin back, which two such windows would do forever.
function ownRepositoryRoot(
  cfg: WindowCfgRecord,
  cfgRoot: string | undefined,
  active: WorkspaceInstance | null,
): string | undefined {
  const movedOn = active !== null && active.repositoryRoot !== cfgRoot;
  return cfg.repositoryPinned === true && movedOn ? undefined : cfgRoot;
}

interface RepositoryRegistrationRead {
  readonly root: string | undefined;
  readonly registrationPath: string | undefined;
  readonly registrationStatus: RegistrationStatus;
  readonly catalog: WorkbenchCatalog;
}

function expectedRepositoryRoot(
  cfg: WindowCfgRecord,
  registeredPath: string | undefined,
): string | undefined {
  const binding = cfg.repositoryAliasBinding;
  return Array.isArray(binding) && binding[0] === registeredPath && typeof binding[1] === "string"
    ? binding[1]
    : undefined;
}

function registrationStatusOf(
  catalog: WorkbenchCatalog,
  registeredPath: string | undefined,
  hasAlias: boolean,
  available: boolean | undefined,
  drifted: boolean,
): RegistrationStatus {
  if (registeredPath !== undefined && catalog.loading && (!catalog.read || hasAlias))
    return "pending";
  if (available === false || (catalog.error && hasAlias) || drifted) return "unavailable";
  return undefined;
}

/** Layouts retain the chosen registration and its proven root. A new target requires a new pick. */
function useRepositoryRegistration(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
  registeredPath: string | undefined,
): RepositoryRegistrationRead {
  const catalog = useGitRepositoryCatalog(registeredPath);
  const registration =
    registeredPath === undefined
      ? undefined
      : repositoryRegistration(catalog.repositories, registeredPath);
  const verified = registration?.workspaceRoot;
  const expected = expectedRepositoryRoot(cfg, registeredPath);
  // New and older layouts use the same live catalog. Keep a linked path associated with the root
  // the manifest proved, even when a read later finds the link missing or changed.
  const remember = useEffectEvent((): void => {
    if (
      expected !== undefined ||
      registeredPath === undefined ||
      verified === undefined ||
      verified === registeredPath ||
      cfg.repositoryPath !== registeredPath ||
      registration?.path !== registeredPath
    )
      return;
    context.updateCfg({ repositoryAliasBinding: [registeredPath, verified] });
  });
  useEffect(() => remember(), [expected, registeredPath, verified]);
  const resolvedAlias = verified !== undefined && verified !== registeredPath;
  const registrationStatus = registrationStatusOf(
    catalog,
    registeredPath,
    resolvedAlias || expected !== undefined,
    registration?.workspaceAvailable,
    expected !== undefined && verified !== expected,
  );
  useEffect(() => {
    if (registrationStatus === "unavailable" && expected !== undefined) {
      reportCodingWorkbenchInteraction({ interaction: "repository-alias-unavailable" });
    } else if (resolvedAlias && registrationStatus === undefined) {
      reportCodingWorkbenchInteraction({ interaction: "repository-alias-verified" });
    }
  }, [expected, registeredPath, registrationStatus, resolvedAlias]);
  return {
    root: expected ?? verified,
    registrationPath: registration?.path ?? registeredPath,
    registrationStatus,
    catalog,
  };
}

function displayedRepositoryRoots(
  cfg: WindowCfgRecord,
  savedRoot: string | undefined,
  canonical: string | undefined,
  seed: string | null | undefined,
  active: WorkspaceInstance | null,
): {
  readonly root: string | undefined;
  readonly shownRoot: string | undefined;
  readonly source: ReturnType<typeof repositorySourceOf>;
} {
  const own = ownRepositoryRoot(
    cfg,
    savedRoot === undefined ? undefined : (canonical ?? savedRoot),
    active,
  );
  const seedRoot = active === null && savedRoot === undefined ? (canonical ?? seed) : null;
  const root = own ?? seedRoot ?? undefined;
  return {
    root,
    shownRoot: root ?? active?.repositoryRoot,
    source: repositorySourceOf(own, seedRoot),
  };
}

function activeRegistrationAlias(
  registration: string | undefined,
  root: string | undefined,
  status: RegistrationStatus,
): string | undefined {
  return status === undefined && root !== registration ? registration : undefined;
}

interface WindowRepositoryRead extends Omit<RepositoryRegistrationRead, "registrationPath"> {
  readonly registeredPath: string | undefined;
  /** The repository on screen, including the workspace it follows. */
  readonly shownRoot: string | undefined;
  readonly following: boolean;
  readonly activationTrigger: ClientCodingWorkbenchActivationTrigger | undefined;
  readonly forgetRepository: () => void;
}

/**
 * The repository the window shows and where it came from. A window without a repository of its own
 * follows the active workspace: once a workspace is active the shell's seed never overrides it, so
 * the seed can only bind a folder when nothing is active (U-3). `repositoryPinned` marks a
 * repository a run or a followed worktree pinned into the window, which an explicit selection
 * clears.
 */
function useWindowRepository(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
): WindowRepositoryRead {
  const workspace = useOptionalActiveWorkspace();
  const cfgRoot = typeof cfg.repositoryPath === "string" ? cfg.repositoryPath : undefined;
  const { root: decidedSeed, forget: forgetSeed } = useShellSeedRoot(context, cfgRoot);
  const active = workspace?.activeInstance ?? null;
  const registeredPath = pinnedAliasOf(cfg, cfgRoot) ?? cfgRoot ?? decidedSeed ?? undefined;
  const {
    root: canonical,
    registrationPath,
    registrationStatus,
    catalog,
  } = useRepositoryRegistration(cfg, context, registeredPath);
  const { root, shownRoot, source } = displayedRepositoryRoots(
    cfg,
    cfgRoot,
    canonical,
    decidedSeed,
    active,
  );
  useRepositorySourceReport(repositorySourceOf(cfgRoot, decidedSeed));
  const alias = activeRegistrationAlias(registrationPath, canonical, registrationStatus);
  const followedPin = useFollowedRepositoryPin(cfg, context, active, canonical, alias);
  const registeredRootShown = canonical === shownRoot;
  return {
    root,
    registeredPath: registeredRootShown ? registrationPath : undefined,
    catalog,
    registrationStatus: root === undefined && !registeredRootShown ? undefined : registrationStatus,
    shownRoot,
    following: active !== null,
    activationTrigger: activationTriggerOf(source, cfg.repositoryPinned === true),
    forgetRepository: (): void => {
      forgetSeed();
      followedPin.forget();
    },
  };
}

// An older layout named no repository with the choice. It belongs to the window's own, unless a run
// brought that one into the window: then nobody knows which one was meant.
function locationChosenFor(cfg: WindowCfgRecord): WindowCfgRecord[string] {
  const ownRoot = cfg.repositoryPinned === true ? undefined : cfg.repositoryPath;
  return cfg.executionLocationRoot ?? ownRoot;
}

// Where to work is chosen for one repository, like the branch. A window that follows the active
// workspace into another repository must not carry "Local" along: that would open the person's own
// folder there unasked (#4931). A choice saved without its repository belongs to the window's own.
function selectedLocationOf(
  cfg: WindowCfgRecord,
  shownRoot: string | undefined,
  following: boolean,
  restoringHistory: boolean,
): WorkbenchExecutionLocation | undefined {
  const { executionLocation } = cfg;
  if (restoringHistory) return undefined;
  const chosenFor = locationChosenFor(cfg);
  // "Worktree" chosen before the window had a repository stays with the workspace it follows. An older
  // window without one shows the folder Keiko was started from, and the choice was not made for that.
  if (executionLocation === "worktree" && chosenFor === undefined)
    return following || workPlacesOf(cfg).complete ? executionLocation : undefined;
  if (chosenFor !== shownRoot) return undefined;
  return executionLocation === "local" || executionLocation === "worktree"
    ? executionLocation
    : undefined;
}

/** Keep feature navigation inside the Workbench's existing observed lazy-load boundary. */
export function CodingWorkbenchWindowHost({
  cfg,
  context,
}: {
  readonly cfg: WindowCfgRecord;
  readonly context: WindowRenderContext;
}): ReactNode {
  return (
    <CodingWorkbenchSlotScope slot={codingWindowSlot({ cfg })} windowId={context.windowId}>
      <CodingWorkbenchSlotWindow cfg={cfg} context={context} />
    </CodingWorkbenchSlotScope>
  );
}

// A window that only follows the active workspace has no repository of its own. Once that is a
// worktree the window keeps its repository, as a run does: when the worktree is gone it asks there,
// instead of taking the shell's folder for its own after a reload (#4931). A repository the person
// removed from the window does not return through the workspace that still held it.
function useFollowedRepositoryPin(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
  active: WorkspaceInstance | null,
  canonical: string | undefined,
  alias: string | undefined,
): { readonly forget: () => void } {
  const removedFrom = useRef<string | undefined>(undefined);
  const workspaceId = active?.workspaceId;
  const follows = cfg.repositoryPath === undefined || cfg.repositoryPinned === true;
  const followed =
    follows && active !== null && active.executionLocation !== "local"
      ? active.repositoryRoot
      : undefined;
  const pin = useEffectEvent((): void => {
    if (
      followed === undefined ||
      followed === cfg.repositoryPath ||
      (followed === canonical && cfg.repositoryPath === alias && alias !== undefined)
    )
      return;
    if (removedFrom.current === workspaceId) return;
    pinRepository(cfg, context, followed, followed === canonical ? alias : undefined);
    // Written with the pin: the window never keeps a worktree's repository without knowing it.
    context.updateCfg(
      workPlacesPatch(
        workPlacesAfter(workPlacesOf(cfg), followed, "worktree", followedWorktree(active)),
      ),
    );
  });
  useEffect(() => {
    pin();
  }, [followed, workspaceId, cfg.repositoryPath, alias, canonical]);
  return {
    forget: (): void => {
      removedFrom.current = workspaceId;
    },
  };
}

type RepositoryMemoryProps = Pick<
  ComponentProps<typeof CodingWorkbenchWindow>,
  | "workPlaces"
  | "onRecordWorkPlace"
  | "onPlaceRefused"
  | "onHistorySelectionHandled"
  | "onPinRepository"
  | "onSelectLocation"
>;

/** What the window keeps about the repository on screen, each stored with that repository. */
function repositoryMemoryProps(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
  shownRoot: string | undefined,
  restoringHistory: boolean,
  verifiedAlias: string | undefined,
): RepositoryMemoryProps {
  return {
    onPinRepository: (repositoryPath): void => {
      pinRepository(
        cfg,
        context,
        repositoryPath,
        repositoryPath === shownRoot ? verifiedAlias : undefined,
      );
    },
    onSelectLocation: (executionLocation): void => {
      const chosenLocal = executionLocation === "local" && shownRoot !== undefined;
      context.updateCfg({
        executionLocation,
        executionLocationRoot: shownRoot,
        ...(chosenLocal
          ? workPlacesPatch(workPlacesAfter(workPlacesOf(cfg), shownRoot, "local"))
          : {}),
      });
    },
    onHistorySelectionHandled: (): void => {
      context.updateCfg(handledHistoryPatch(cfg, restoringHistory));
    },
    workPlaces: workPlacesOf(cfg),
    onRecordWorkPlace: (record): void => {
      context.updateCfg(workPlacesPatch(record));
    },
    // The server knows better than a choice of Local this window saved earlier. "Worktree" stays
    // chosen when the worktree is gone: the window asks for the next one.
    onPlaceRefused: (root, place): void => {
      context.updateCfg({
        ...workPlacesPatch(workPlacesRefused(workPlacesOf(cfg), root, place)),
        ...(place === "local" && locationChosenFor(cfg) === root
          ? { executionLocation: undefined, executionLocationRoot: undefined }
          : {}),
      });
    },
  };
}

// The windows a Workbench opens beside itself: Coding History, a further Workbench, Settings.
function windowNavigation(context: WindowRenderContext): {
  readonly onOpenHistory: () => void;
  readonly onOpenWorkbench: () => void;
  readonly onOpenSettings: () => void;
} {
  return {
    onOpenHistory: () => context.openWindow("codingHistory"),
    onOpenWorkbench: () => context.openWindow("coding", { [NEW_WORKBENCH_CFG_KEY]: true }),
    onOpenSettings: () => context.openWindow("settings", { initialTab: "models" }),
  };
}

function previousPlacePatch(cfg: WindowCfgRecord, instance: WorkspaceInstance): WindowCfgRecord {
  const { repositoryRoot: root } = instance;
  const alias = pinnedAliasOf(cfg, root);
  const location = instance.executionLocation === "local" ? "local" : "worktree";
  const checkoutBranch = location === "local" ? instance.taskBranch : instance.baseBranch;
  const branch = instance.workspaceKind === "folder" ? undefined : checkoutBranch;
  const choices = canonicalRepositoryChoices(cfg, alias, root);
  const places = workPlacesAfter(workPlacesOf(choices), root, location, followedWorktree(instance));
  return {
    ...codingRepositorySelectionPatch(alias ?? root),
    repositoryAliasBinding: alias === undefined ? undefined : [alias, root],
    ...workPlacesPatch(places),
    targetBranch: branch,
    targetBranchRoot: branch === undefined ? undefined : root,
    executionLocation: location,
    executionLocationRoot: root,
  };
}

// A new task's worktree that is not bound yet, held in the window so a reload keeps Start held.
function newPlaceMemory(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
): {
  readonly savedNewPlace: string | undefined;
  readonly onSaveNewPlace: (pendingTaskPlace: string | undefined) => void;
  readonly onKeepPreviousPlace: (instance: WorkspaceInstance) => void;
} {
  return {
    savedNewPlace: typeof cfg.pendingTaskPlace === "string" ? cfg.pendingTaskPlace : undefined,
    onSaveNewPlace: (pendingTaskPlace): void => context.updateCfg({ pendingTaskPlace }),
    onKeepPreviousPlace: (instance): void => context.updateCfg(previousPlacePatch(cfg, instance)),
  };
}

function canonicalRepositoryChoices(
  cfg: WindowCfgRecord,
  registeredPath: string | undefined,
  root: string | undefined,
): WindowCfgRecord {
  if (root === undefined || registeredPath === undefined || registeredPath === root) return cfg;
  const resolved = (path: WindowCfgRecord[string]): WindowCfgRecord[string] =>
    path === registeredPath ? root : path;
  const places = workPlacesOf(cfg);
  const roots = (entries: readonly string[]): readonly string[] => [
    ...new Set(entries.map((path) => (path === registeredPath ? root : path))),
  ];
  return {
    ...cfg,
    repositoryPath: resolved(cfg.repositoryPath),
    targetBranchRoot: resolved(cfg.targetBranchRoot),
    executionLocationRoot: resolved(cfg.executionLocationRoot),
    ...workPlacesPatch({
      ...places,
      worktreeRoots: roots(places.worktreeRoots),
      localRoots: roots(places.localRoots),
      openRoots: roots(places.openRoots),
      worktreeTasks: places.worktreeTasks?.map((entry) =>
        entry.root === registeredPath ? { ...entry, root } : entry,
      ),
    }),
  };
}

interface WindowRepositorySelection {
  readonly cfg: WindowCfgRecord;
  readonly choices: WindowCfgRecord;
  readonly context: WindowRenderContext;
  readonly repository: WindowRepositoryRead;
  readonly selection: CatalogSelection | undefined;
}

function keepSelectedRegistration(
  window: WindowRepositorySelection,
  repositoryPath: string,
): boolean {
  const { cfg, context, repository, selection } = window;
  if (selection?.root !== repositoryPath || selection.registration === repositoryPath) return false;
  if (
    cfg.repositoryPath !== selection.registration &&
    repository.registrationStatus === undefined
  ) {
    context.updateCfg({
      repositoryPath: selection.registration,
      repositoryAliasBinding: [selection.registration, repositoryPath],
    });
  }
  return true;
}

function selectWindowRepository(window: WindowRepositorySelection, repositoryPath: string): void {
  const { cfg, choices, context, repository } = window;
  if (repositoryPath === "") repository.forgetRepository();
  // Setup and history return the physical path. The picker uses the registration.
  if (keepSelectedRegistration(window, repositoryPath)) return;
  const project = repositoryRegistration(repository.catalog.repositories, repositoryPath);
  const selected = project?.path ?? repositoryPath;
  const alias =
    project?.workspaceRoot === repositoryPath && selected !== repositoryPath
      ? [selected, repositoryPath]
      : undefined;
  context.updateCfg({
    ...(choices === cfg ? {} : workPlacesPatch(workPlacesOf(choices))),
    ...codingRepositorySelectionPatch(selected),
    repositoryAliasBinding: alias,
  });
  repository.catalog.reload();
}

type RepositoryWindowProps = RepositoryMemoryProps &
  Pick<
    ComponentProps<typeof CodingWorkbenchWindow>,
    | "activationTrigger"
    | "selectedRoot"
    | "registrationStatus"
    | "registeredRepository"
    | "selectedBranch"
    | "selectedLocation"
    | "onSelectRepository"
    | "onSelectBranch"
  >;

function useWorkbenchRepositoryProps(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
  historySelection: string | undefined,
): { readonly catalog: WorkbenchCatalog; readonly props: RepositoryWindowProps } {
  const repository = useWindowRepository(cfg, context);
  const { root, shownRoot, following, registeredPath, registrationStatus } = repository;
  const choices = canonicalRepositoryChoices(cfg, registeredPath, root);
  const restoring = isHistoryRestore(historySelection);
  const selection =
    registeredPath !== undefined && shownRoot !== undefined
      ? { registration: registeredPath, root: shownRoot }
      : undefined;
  const acceptReconnect = useAcceptRepositoryReconnect(selection, choices, context);
  const catalog =
    selection === undefined
      ? repository.catalog
      : { ...repository.catalog, selection, acceptReconnect };
  return {
    catalog,
    props: {
      activationTrigger: repository.activationTrigger,
      selectedRoot: root,
      registrationStatus,
      registeredRepository: registeredPath,
      selectedBranch: restoring ? undefined : resolvedTargetBranch(choices, root),
      selectedLocation: selectedLocationOf(choices, shownRoot, following, restoring),
      ...repositoryMemoryProps(
        choices,
        context,
        shownRoot,
        restoring,
        activeRegistrationAlias(registeredPath, shownRoot, registrationStatus),
      ),
      onSelectRepository: (path): void => {
        selectWindowRepository({ cfg, choices, context, repository, selection }, path);
      },
      onSelectBranch: (branch, displayedRoot): void => {
        context.updateCfg(branchSelectionPatch(cfg, branch, root, displayedRoot));
      },
    },
  };
}

function CodingWorkbenchSlotWindow({
  cfg,
  context,
}: {
  readonly cfg: WindowCfgRecord;
  readonly context: WindowRenderContext;
}): ReactNode {
  const historySelection =
    typeof cfg.historySelection === "string" ? cfg.historySelection : undefined;
  const { catalog, props } = useWorkbenchRepositoryProps(cfg, context, historySelection);
  const connectorWindows = useWorkspaceConnectorWindows(context.openWindow);
  const taskSeed = useWindowTaskSeed(cfg, context);
  return (
    <WorkbenchRepositoryCatalog.Provider value={catalog}>
      <ConnectorWindowsProvider value={connectorWindows}>
        <CodingWorkbenchWindow
          {...props}
          {...newPlaceMemory(cfg, context)}
          draftKey={context.windowId}
          windowFrontmost={context.windowFrontmost}
          historySelection={historySelection}
          heldDraftTaskId={
            typeof cfg.heldDraftTaskId === "string" ? cfg.heldDraftTaskId : undefined
          }
          onDraftHoldChange={(heldDraftTaskId): void => context.updateCfg({ heldDraftTaskId })}
          {...windowNavigation(context)}
          leftRun={typeof cfg.leftRunId === "string" ? cfg.leftRunId : undefined}
          onLeftRun={(leftRunId) => context.updateCfg({ leftRunId })}
          onOpenGit={(target) => openGit(context, target)}
          onOpenEditorFile={context.openEditorFile}
          taskSeed={taskSeed.seed}
          onTaskSeedHandled={taskSeed.handled}
        />
      </ConnectorWindowsProvider>
    </WorkbenchRepositoryCatalog.Provider>
  );
}

function useAcceptRepositoryReconnect(
  selection: CatalogSelection | undefined,
  choices: WindowCfgRecord,
  context: WindowRenderContext,
): (registration: string, previousRoot: string, workspaceRoot: string) => boolean {
  const current = useRef({ selection, choices, updateCfg: context.updateCfg });
  current.current = { selection, choices, updateCfg: context.updateCfg };
  return (registration, previousRoot, workspaceRoot): boolean => {
    const latest = current.current;
    if (
      latest.selection?.registration !== registration ||
      latest.selection.root !== previousRoot ||
      workspaceRoot === previousRoot
    )
      return false;
    latest.updateCfg({
      ...workPlacesPatch(workPlacesOf(latest.choices)),
      ...codingRepositorySelectionPatch(registration),
      repositoryAliasBinding:
        workspaceRoot === registration ? undefined : [registration, workspaceRoot],
    });
    return true;
  };
}
