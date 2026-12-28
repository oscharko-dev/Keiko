"use client";

// The window bodies that resolve a repository root. Loaded by the registry (widgets/index.tsx) with
// the first such window, so none of this is in the first load.
import { useEffect, useMemo, type ReactNode } from "react";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { clientOnlyComponent } from "@/lib/client-only-component";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { codingRepositorySelectionPatch } from "../hooks/codingWorkbenchSlots";
import { useWorkspaceManifest } from "../hooks/useWorkspaceManifest";
import { isManagedTaskWorktreePath } from "../windows/managedTaskWorktreePath";
import type { WindowCfgValue } from "../windows/types";
import type { WindowCfgRecord, WindowRenderContext } from "../windows/WindowsRegistry";
import { workspaceRootTargets } from "../workspaceRootTargets";
import { isRepositoryClosed } from "./cards/git-client/closed-repository";
import { BoundRootTarget, type BoundRootSurfaceType } from "./BoundRootTarget";
import { gitObjectId } from "./gitObjectId";
import { ManagedTaskWorkspaceGate } from "./ManagedTaskWorkspaceGate";
import { bool, num, resolveBoundRoot, str } from "./windowCfg";
import { windowChunkFallback, windowChunks } from "./windowChunks";

const {
  SearchPanel,
  ProblemsPanel,
  DebugPanelSessionHost,
  FilesWindowSessionHost,
  GitClientWindow,
  GovernedPullRequestCard,
} = windowChunks({
  SearchPanel: () => import("./panels/SearchPanel"),
  ProblemsPanel: () => import("./panels/ProblemsPanel"),
  DebugPanelSessionHost: () => import("./DebugPanelSessionHost"),
  FilesWindowSessionHost: () => import("./SelectionAwareWorkspaceHosts"),
  GitClientWindow: () => import("./cards/git-client/GitClientWindow"),
  GovernedPullRequestCard: () => import("./cards/GovernedPullRequestCard"),
});

// The editor open path renders without Suspense (D12 B4, #4673).
const EditorWindowSessionHost = clientOnlyComponent(
  () => import("./SelectionAwareWorkspaceHosts").then((mod) => mod.EditorWindowSessionHost),
  { loading: windowChunkFallback },
);

interface RepositoryWindowProps {
  readonly cfg: WindowCfgRecord;
  readonly ctx: WindowRenderContext;
}

const CODING_REPOSITORY_BINDING = "coding-repository";

function displayNameFromRoot(root: string | null | undefined): string | undefined {
  if (root === null || root === undefined) return undefined;
  let segment = "";
  for (const part of root.split(/[\\/]/u)) {
    if (part.length > 0) segment = part;
  }
  return segment.length > 0 ? segment : root;
}

function isCodingRepositoryBinding(
  cfg: Record<string, unknown>,
  configuredRoot: string | undefined,
): boolean {
  return configuredRoot !== undefined && str(cfg, "rootBinding") === CODING_REPOSITORY_BINDING;
}

function isNonEmptyRoot(root: string | undefined): root is string {
  return root !== undefined && root.length > 0;
}

function hasManagedTaskWorkspaceDrift(
  cfg: Record<string, unknown>,
  configuredRoot: string | undefined,
): boolean {
  const resolvedRoot = str(cfg, "resolvedRoot");
  return (
    isNonEmptyRoot(configuredRoot) &&
    !isManagedTaskWorktreePath(configuredRoot) &&
    isManagedTaskWorktreePath(resolvedRoot)
  );
}

function shouldUseConfiguredRepositoryRoot(
  cfg: Record<string, unknown>,
  configuredRoot: string | undefined,
  activeRoot: string | null,
): boolean {
  if (isCodingRepositoryBinding(cfg, configuredRoot)) return true;
  // #3506 review — `hasManagedTaskWorkspaceDrift` compares cfg.resolvedRoot (the root the Files
  // widget last reported through onActiveFileChange) against cfg.root. When an active task
  // binding is present, `resolveBoundRoot` returned ctx.activeRoot, so FilesWidget correctly
  // persisted THAT as resolvedRoot. Treating this expected difference as drift pins the window
  // to the repository via PersistRepositoryRootBinding and permanently disables the
  // active-root override for the surface. Only apply the drift repair when no active binding is
  // in effect (ctx.activeRoot === null) — the explicit `coding-repository` binding above stays
  // untouched.
  if (activeRoot !== null) return false;
  return hasManagedTaskWorkspaceDrift(cfg, configuredRoot);
}

// A closed repository leaves the window on its start page: the fallback would only reopen it.
function gitRootContext(
  cfg: WindowCfgRecord,
  ctx: WindowRenderContext,
  configuredRoot: string | undefined,
): WindowRenderContext {
  if (!isRepositoryClosed(cfg, configuredRoot)) return ctx;
  return { ...ctx, selectedRoot: null, linkedRoot: null };
}

function gitRepositoryRoot(
  cfg: Record<string, unknown>,
  ctx: Pick<WindowRenderContext, "selectedRoot" | "linkedRoot">,
  configuredRoot: string | undefined,
): string | undefined {
  if (isCodingRepositoryBinding(cfg, configuredRoot)) return configuredRoot;
  if (isNonEmptyRoot(configuredRoot) && !isManagedTaskWorktreePath(configuredRoot)) {
    return configuredRoot;
  }
  const contextRoot = ctx.selectedRoot ?? ctx.linkedRoot ?? undefined;
  return isManagedTaskWorktreePath(contextRoot) ? undefined : contextRoot;
}

function PersistRepositoryRootBinding({
  cfg,
  ctx,
  root,
  rootKey,
}: {
  readonly cfg: Record<string, unknown>;
  readonly ctx: WindowRenderContext;
  readonly root: string | undefined;
  readonly rootKey: "projectPath" | "root";
}): null {
  const needsRepair =
    root !== undefined &&
    root.length > 0 &&
    !isManagedTaskWorktreePath(root) &&
    (str(cfg, rootKey) !== root || str(cfg, "rootBinding") !== CODING_REPOSITORY_BINDING);
  useEffect((): void => {
    if (!needsRepair || root === undefined) return;
    const patch: Record<string, WindowCfgValue> = {
      [rootKey]: root,
      rootBinding: CODING_REPOSITORY_BINDING,
    };
    ctx.updateCfg(patch);
  }, [ctx, needsRepair, root, rootKey]);
  return null;
}

function codingRepositoryCfg(root: string): Record<string, WindowCfgValue> {
  return { root, rootBinding: CODING_REPOSITORY_BINDING };
}

function completeRepositoryConnection(
  cfg: Record<string, unknown>,
  ctx: WindowRenderContext,
  root: string,
): void {
  const returnWindow = str(cfg, "repositoryReturnWindow");
  if (!returnWindow) return;
  // Only the window that asked for the folder takes it; the line records that, body-free (#4371).
  reportCodingWorkbenchInteraction(
    { interaction: "repository-returned" },
    newClientCorrelationId(),
  );
  // Merged: the window keeps its slot, its held draft and the worktrees it has to ask about.
  ctx.updateWindowCfg(returnWindow, codingRepositorySelectionPatch(root));
  ctx.focusWindow(returnWindow);
  ctx.updateCfg({ repositoryReturnWindow: "" });
}

function boundRootFallback({
  ctx,
  configuredRoot,
  honorConfiguredRoot,
  ignoreActiveRoot,
}: {
  readonly ctx: Pick<WindowRenderContext, "activeRoot" | "selectedRoot" | "linkedRoot">;
  readonly configuredRoot: string | undefined;
  readonly honorConfiguredRoot: boolean;
  readonly ignoreActiveRoot: boolean;
}): string | undefined {
  if (honorConfiguredRoot && configuredRoot !== undefined) return configuredRoot;
  if (ignoreActiveRoot) return configuredRoot ?? ctx.selectedRoot ?? ctx.linkedRoot ?? undefined;
  return resolveBoundRoot(ctx, configuredRoot);
}

// Issue #2619 — `surface` replaces the free-text label: it selects the window's entry in
// BOUND_ROOT_SURFACES, which carries both the display label and whether the window may follow the
// focused root (ADR-0147 D1). One key, so the label and the governance class cannot drift apart.
function BoundRootSurface({
  ctx,
  configuredRoot,
  surface,
  onSelect,
  children,
  honorConfiguredRoot = false,
  ignoreActiveRoot = false,
}: {
  readonly ctx: WindowRenderContext;
  readonly configuredRoot: string | undefined;
  readonly surface: BoundRootSurfaceType;
  readonly onSelect: (root: string) => void;
  readonly children: (root: string | undefined) => ReactNode;
  readonly honorConfiguredRoot?: boolean;
  readonly ignoreActiveRoot?: boolean;
}): ReactNode {
  const fallbackRoot = boundRootFallback({
    ctx,
    configuredRoot,
    honorConfiguredRoot,
    ignoreActiveRoot,
  });
  return (
    <BoundRootTarget
      fallbackRoot={fallbackRoot}
      configuredRoot={configuredRoot}
      lockedToActiveRoot={!honorConfiguredRoot && !ignoreActiveRoot && ctx.activeBinding !== null}
      surface={surface}
      onSelect={onSelect}
    >
      {children}
    </BoundRootTarget>
  );
}

function SearchPanelSessionHost({
  cfg,
  ctx,
}: {
  readonly cfg: Record<string, unknown>;
  readonly ctx: WindowRenderContext;
}): ReactNode {
  const root = ctx.activeRoot ?? str(cfg, "root") ?? ctx.linkedRoot ?? undefined;
  const workspace = useWorkspaceManifest(root);
  const roots = useMemo(
    () => workspaceRootTargets(root, workspace.manifest),
    [root, workspace.manifest],
  );
  return <SearchPanel root={root} roots={roots} openEditorFile={ctx.openEditorFile} />;
}

function problemsWindow({ cfg, ctx }: RepositoryWindowProps): ReactNode {
  const configuredRoot = str(cfg, "projectPath");
  return (
    <BoundRootSurface
      ctx={ctx}
      configuredRoot={configuredRoot}
      surface="problems"
      onSelect={(root) => ctx.updateCfg({ projectPath: root })}
    >
      {(root) => <ProblemsPanel root={root ?? ""} openEditorFile={ctx.openEditorFile} />}
    </BoundRootSurface>
  );
}

function debugWindow({ cfg, ctx }: RepositoryWindowProps): ReactNode {
  const configuredRoot = str(cfg, "projectPath");
  return (
    <BoundRootSurface
      ctx={ctx}
      configuredRoot={configuredRoot}
      surface="debug"
      onSelect={(root) => ctx.updateCfg({ projectPath: root })}
    >
      {(root) => <DebugPanelSessionHost cfg={cfg} ctx={ctx} root={root} />}
    </BoundRootSurface>
  );
}

function filesWindow({ cfg, ctx }: RepositoryWindowProps): ReactNode {
  const configuredRoot = str(cfg, "root");
  const honorConfiguredRoot = shouldUseConfiguredRepositoryRoot(
    cfg,
    configuredRoot,
    ctx.activeRoot,
  );
  const root = honorConfiguredRoot ? configuredRoot : resolveBoundRoot(ctx, configuredRoot);
  return (
    <>
      {honorConfiguredRoot ? (
        <PersistRepositoryRootBinding cfg={cfg} ctx={ctx} root={configuredRoot} rootKey="root" />
      ) : null}
      <FilesWindowSessionHost cfg={cfg} ctx={ctx} root={root} />
    </>
  );
}

function editorWindow({ cfg, ctx }: RepositoryWindowProps): ReactNode {
  const configuredRoot = str(cfg, "root");
  const honorConfiguredRoot = shouldUseConfiguredRepositoryRoot(
    cfg,
    configuredRoot,
    ctx.activeRoot,
  );
  const root = honorConfiguredRoot ? configuredRoot : resolveBoundRoot(ctx, configuredRoot);
  return (
    <>
      {honorConfiguredRoot ? (
        <PersistRepositoryRootBinding cfg={cfg} ctx={ctx} root={configuredRoot} rootKey="root" />
      ) : null}
      <EditorWindowSessionHost cfg={cfg} ctx={ctx} root={root} />
    </>
  );
}

// Epic #1571, Issue #1574 — Git client window shell. The selected repository root acts as the
// projectId. Read it from cfg (projectPath / workspaceRoot) and fall back to the global selected
// repository; an empty state renders when none is available. The shell persists the selected
// repository via ctx.updateCfg and presents the governed Pull Request and Merge controls.
function governedGitWindow({ cfg, ctx }: RepositoryWindowProps): ReactNode {
  const configuredRoot = str(cfg, "projectPath") ?? str(cfg, "workspaceRoot");
  // Product rule (2026-09-15): Git is the repository's central control surface. A concrete
  // repository root is authoritative per window, and the global selected repository is the fallback.
  // The active task worktree is an internal run detail; it must not replace repository truth.
  const rootCtx = gitRootContext(cfg, ctx, configuredRoot);
  const repositoryRoot = gitRepositoryRoot(cfg, rootCtx, configuredRoot);
  const honorConfiguredRoot = isNonEmptyRoot(repositoryRoot);
  const initialCommit = gitObjectId(str(cfg, "commit"));
  const initialPath = str(cfg, "path");
  const dialog = str(cfg, "repositoryDialog");
  const initialRepositoryDialog = dialog === "clone" || dialog === "open" ? dialog : undefined;
  const lockedRepositoryLabel = displayNameFromRoot(repositoryRoot ?? ctx.selectedRoot);
  return (
    <BoundRootSurface
      ctx={rootCtx}
      configuredRoot={repositoryRoot ?? configuredRoot}
      surface="governedGit"
      onSelect={(root) => ctx.updateCfg({ projectPath: root })}
      honorConfiguredRoot={honorConfiguredRoot}
      ignoreActiveRoot
    >
      {(projectId) => (
        <ManagedTaskWorkspaceGate ctx={ctx} root={projectId}>
          {honorConfiguredRoot ? (
            <PersistRepositoryRootBinding
              cfg={cfg}
              ctx={ctx}
              root={repositoryRoot}
              rootKey="projectPath"
            />
          ) : null}
          <GitClientWindow
            windowId={ctx.windowId}
            key={projectId ?? ""}
            projectId={projectId}
            lockedToActiveRoot={false}
            lockedRepositoryLabel={lockedRepositoryLabel}
            initialPath={initialPath}
            initialCommit={initialCommit}
            initialRepositoryDialog={initialRepositoryDialog}
            connectHandedOffRepository={bool(cfg, "connectRepository") === true}
            onRepositoryConnected={(root: string) => completeRepositoryConnection(cfg, ctx, root)}
            onOpenFiles={(root: string) => ctx.openWindow("files", codingRepositoryCfg(root))}
            onOpenEditor={(root: string) => ctx.openWindow("editor", codingRepositoryCfg(root))}
            onOpenEditorFile={ctx.openEditorFile}
            updateCfg={(patch: Record<string, WindowCfgValue>) => ctx.updateCfg(patch)}
          />
        </ManagedTaskWorkspaceGate>
      )}
    </BoundRootSurface>
  );
}

// Epic #470, Issue #477 — Governed GitHub pull request command center. The active project root acts as
// the projectId; the published head branch is carried in cfg from the Publish section.
function governedPullRequestWindow({ cfg, ctx }: RepositoryWindowProps): ReactNode {
  const configuredRoot = str(cfg, "projectPath") ?? str(cfg, "workspaceRoot");
  const headBranchName = str(cfg, "headBranchName") ?? undefined;
  const descriptionOwnerAndRepo = str(cfg, "descriptionOwnerAndRepo");
  const descriptionPrNumber = num(cfg, "descriptionPrNumber");
  const descriptionProposalId = str(cfg, "descriptionProposalId");
  const descriptionSnapshotDigest = str(cfg, "descriptionSnapshotDigest");
  const descriptionProposal =
    descriptionOwnerAndRepo === undefined ||
    descriptionPrNumber === undefined ||
    descriptionProposalId === undefined ||
    descriptionSnapshotDigest === undefined
      ? undefined
      : {
          projectId: configuredRoot ?? "",
          ownerAndRepo: descriptionOwnerAndRepo,
          prNumber: descriptionPrNumber,
          proposalId: descriptionProposalId,
          snapshotDigest: descriptionSnapshotDigest,
        };
  return (
    <BoundRootSurface
      ctx={ctx}
      configuredRoot={configuredRoot}
      surface="governedPullRequest"
      onSelect={(root) => ctx.updateCfg({ projectPath: root })}
    >
      {(projectId) => (
        <GovernedPullRequestCard
          projectId={projectId}
          headBranchName={headBranchName}
          ownerAndRepo={descriptionOwnerAndRepo}
          descriptionPrNumber={descriptionPrNumber}
          descriptionProposal={descriptionProposal}
        />
      )}
    </BoundRootSurface>
  );
}

const WINDOWS = {
  search: SearchPanelSessionHost,
  problems: problemsWindow,
  debug: debugWindow,
  files: filesWindow,
  editor: editorWindow,
  governedGit: governedGitWindow,
  governedPullRequest: governedPullRequestWindow,
} as const;

export function RepositoryWindowHost({
  kind,
  cfg,
  ctx,
}: RepositoryWindowProps & { readonly kind: keyof typeof WINDOWS }): ReactNode {
  const Window = WINDOWS[kind];
  return <Window cfg={cfg} ctx={ctx} />;
}
