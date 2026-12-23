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
  WORK_PLACES_RECORDED_CFG_KEY,
} from "../../hooks/codingWorkbenchSlots";
import type { WorkbenchExecutionLocation } from "./CodingWorkbenchRepositorySelector";
import {
  workPlacesAfter,
  workPlacesRefused,
  workPlacesWithTask,
  type WorkPlaceRecord,
} from "./workbenchWorkPlace";
import {
  ConnectorWindowsProvider,
  useWorkspaceConnectorWindows,
} from "../../connector-windows-context";

/** What the window's configuration says about where it worked; no entry is no statement (#4931). */
function workPlacesOf(cfg: WindowCfgRecord): WorkPlaceRecord {
  const { followedWorktreeRoots, localWorkRoots, openWorkRoots } = cfg;
  return {
    // Without its list of worktrees the record has a gap, whatever its mark says.
    complete: cfg[WORK_PLACES_RECORDED_CFG_KEY] === true && Array.isArray(followedWorktreeRoots),
    worktreeRoots: Array.isArray(followedWorktreeRoots) ? followedWorktreeRoots : [],
    localRoots: Array.isArray(localWorkRoots) ? localWorkRoots : [],
    openRoots: Array.isArray(openWorkRoots) ? openWorkRoots : [],
  };
}

function workPlacesPatch(record: WorkPlaceRecord): WindowCfgRecord {
  return {
    [WORK_PLACES_RECORDED_CFG_KEY]: record.complete ? true : undefined,
    followedWorktreeRoots: record.worktreeRoots,
    localWorkRoots: record.localRoots,
    openWorkRoots: record.openRoots,
  };
}

/**
 * Keeps a repository the window worked in as its own. A place to work chosen for another one ends
 * here: a choice saved without its repository would otherwise count for the new one.
 */
function pinRepository(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
  repositoryPath: string,
): void {
  const foreignLocation =
    cfg.executionLocation !== undefined &&
    (cfg.executionLocationRoot ?? cfg.repositoryPath) !== repositoryPath;
  context.updateCfg({
    repositoryPath,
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
): {
  readonly root: string | undefined;
  /** The repository on screen: the window's own, or the one of the workspace it follows. */
  readonly shownRoot: string | undefined;
  /** A workspace is active in the window's slot. */
  readonly following: boolean;
  readonly activationTrigger: ClientCodingWorkbenchActivationTrigger | undefined;
  /** Ends the window's repository for good: it returns to its setup, whatever seeded it. */
  readonly forgetRepository: () => void;
} {
  const workspace = useOptionalActiveWorkspace();
  const cfgRoot = typeof cfg.repositoryPath === "string" ? cfg.repositoryPath : undefined;
  const { root: decidedSeed, forget: forgetSeed } = useShellSeedRoot(context, cfgRoot);
  const active = workspace?.activeInstance ?? null;
  const ownRoot = ownRepositoryRoot(cfg, cfgRoot, active);
  const seedRoot = active === null ? decidedSeed : null;
  useRepositorySourceReport(repositorySourceOf(cfgRoot, decidedSeed));
  const source = repositorySourceOf(ownRoot, seedRoot);
  const root = ownRoot ?? seedRoot ?? undefined;
  const followedPin = useFollowedRepositoryPin(cfg, context, active);
  return {
    root,
    shownRoot: root ?? active?.repositoryRoot,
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
    <CodingWorkbenchSlotScope slot={codingWindowSlot({ cfg })}>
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
): { readonly forget: () => void } {
  const removedFrom = useRef<string | undefined>(undefined);
  const workspaceId = active?.workspaceId;
  const follows = cfg.repositoryPath === undefined || cfg.repositoryPinned === true;
  const followed =
    follows && active !== null && active.executionLocation !== "local"
      ? active.repositoryRoot
      : undefined;
  const pin = useEffectEvent((): void => {
    if (followed === undefined || followed === cfg.repositoryPath) return;
    if (removedFrom.current === workspaceId) return;
    pinRepository(cfg, context, followed);
    // Written with the pin: the window never keeps a worktree's repository without knowing it.
    context.updateCfg(workPlacesPatch(workPlacesAfter(workPlacesOf(cfg), followed, "worktree")));
  });
  useEffect(() => {
    pin();
  }, [followed, workspaceId, cfg.repositoryPath]);
  return {
    forget: (): void => {
      removedFrom.current = workspaceId;
    },
  };
}

/** What the window keeps about the repository on screen, each stored with that repository. */
function repositoryMemoryProps(
  cfg: WindowCfgRecord,
  context: WindowRenderContext,
  shownRoot: string | undefined,
  restoringHistory: boolean,
): Pick<
  ComponentProps<typeof CodingWorkbenchWindow>,
  | "workPlaces"
  | "onRecordWorkPlace"
  | "onOwnFolderRefused"
  | "onHistorySelectionHandled"
  | "onPinRepository"
  | "onSelectLocation"
> {
  return {
    onPinRepository: (repositoryPath): void => {
      pinRepository(cfg, context, repositoryPath);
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
    // The server knows better than a choice this window saved earlier.
    onOwnFolderRefused: (root): void => {
      context.updateCfg({
        ...workPlacesPatch(workPlacesRefused(workPlacesOf(cfg), root)),
        ...(locationChosenFor(cfg) === root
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

function CodingWorkbenchSlotWindow({
  cfg,
  context,
}: {
  readonly cfg: WindowCfgRecord;
  readonly context: WindowRenderContext;
}): ReactNode {
  const { root, shownRoot, following, activationTrigger, forgetRepository } = useWindowRepository(
    cfg,
    context,
  );
  const historySelection =
    typeof cfg.historySelection === "string" ? cfg.historySelection : undefined;
  const restoringHistory = isHistoryRestore(historySelection);
  const targetBranch = restoringHistory ? undefined : resolvedTargetBranch(cfg, root);
  const selectedLocation = selectedLocationOf(cfg, shownRoot, following, restoringHistory);
  const connectorWindows = useWorkspaceConnectorWindows(context.openWindow);
  const taskSeed = useWindowTaskSeed(cfg, context);
  return (
    <ConnectorWindowsProvider value={connectorWindows}>
      <CodingWorkbenchWindow
        draftKey={context.windowId}
        windowFrontmost={context.windowFrontmost}
        historySelection={historySelection}
        heldDraftTaskId={typeof cfg.heldDraftTaskId === "string" ? cfg.heldDraftTaskId : undefined}
        onDraftHoldChange={(heldDraftTaskId): void => context.updateCfg({ heldDraftTaskId })}
        {...windowNavigation(context)}
        leftRun={typeof cfg.leftRunId === "string" ? cfg.leftRunId : undefined}
        onLeftRun={(leftRunId) => context.updateCfg({ leftRunId })}
        activationTrigger={activationTrigger}
        selectedRoot={root ?? undefined}
        selectedBranch={targetBranch}
        selectedLocation={selectedLocation}
        {...repositoryMemoryProps(cfg, context, shownRoot, restoringHistory)}
        onSelectRepository={(repositoryPath) => {
          // #A review: a selection is local window state until Start, not a failure — routine
          // diagnostics were removed here (they showed up server-side as warn-level client
          // failures for an ordinary pick). The run-start request already carries the bound
          // repository and target branch for the operation that actually matters.
          // An empty path is the removal of the window's repository: no repository at all, never a
          // repository named "" that later runs and branch picks would carry along.
          if (repositoryPath === "") forgetRepository();
          context.updateCfg(codingRepositorySelectionPatch(repositoryPath));
        }}
        onSelectBranch={(branch, shownRoot) => {
          context.updateCfg(branchSelectionPatch(cfg, branch, root, shownRoot));
        }}
        onOpenGit={(target) => openGit(context, target)}
        onOpenEditorFile={context.openEditorFile}
        taskSeed={taskSeed.seed}
        onTaskSeedHandled={taskSeed.handled}
      />
    </ConnectorWindowsProvider>
  );
}
