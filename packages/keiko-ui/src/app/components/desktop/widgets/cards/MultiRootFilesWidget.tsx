"use client";

import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  WorkspaceManifest,
  WorkspaceRootDescriptor,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import { fetchProjects } from "../../../../../lib/api";

import type { WorkspaceManifestView } from "../../hooks/useWorkspaceManifest";
import { BrowserSessionWait } from "../../BrowserSessionWait";
import { Icons } from "../../Icons";
import { startingProjects } from "../../windows/startingProjectRoot";

import { WorkspaceTrustBadge } from "../../workspace-trust/WorkspaceTrustSurfaces";
import { useWorkspaceTrust } from "../../workspace-trust/useWorkspaceTrust";
import type { OpenEditorFileResult } from "../../hooks/useWorkspace.types";
import { FilesWidget } from "./FilesWidget";
import styles from "./MultiRootFilesWidget.module.css";

const ArrowUpIcon = Icons.arrowUp;

const ChevronRightIcon = Icons.chevronR;
const CloseIcon = Icons.close;
const ROOT_GROUP_NAV_KEYS = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

interface MultiRootFilesWidgetProps {
  readonly manifest: WorkspaceManifest;
  readonly workspace: WorkspaceManifestView;
  readonly onActiveFileChange: (
    path: string | null,
    root: string | null,
    activeDirectoryPath?: string | null,
  ) => void;
  readonly onOpenFile: (root: string, path: string) => OpenEditorFileResult;
  readonly onOpenGitDelivery: (root: string) => void;
}

interface AddableProject {
  readonly name: string;
  readonly path: string;
}

function rootOrderAfterMove(
  roots: readonly WorkspaceRootDescriptor[],
  index: number,
  offset: -1 | 1,
): readonly WorkspaceRootRef[] {
  const next = roots.map((root) => root.rootRef);
  const target = index + offset;
  if (target < 0 || target >= next.length) return next;
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(target, 0, moved);
  return next;
}

function focusSiblingRootGroup(event: KeyboardEvent<HTMLElement>): void {
  if (!ROOT_GROUP_NAV_KEYS.has(event.key)) return;
  const currentGroup = event.currentTarget.closest<HTMLDivElement>("[data-root-group]");
  if (currentGroup === null) return;
  const explorer = currentGroup.closest<HTMLElement>("[data-multi-root-explorer]");
  const groups = Array.from(explorer?.querySelectorAll<HTMLDivElement>("[data-root-group]") ?? []);
  const current = groups.indexOf(currentGroup);
  if (current < 0 || groups.length === 0) return;
  event.preventDefault();
  let target = Math.max(
    0,
    Math.min(groups.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)),
  );
  if (event.key === "Home") target = 0;
  else if (event.key === "End") target = groups.length - 1;
  groups[target]?.querySelector<HTMLButtonElement>("button[data-root-group-header]")?.focus();
}

function RootGroup({
  root,
  index,
  manifest,
  workspace,
  onActiveFileChange,
  onOpenFile,
  onOpenGitDelivery,
  rovingTabIndex,
  onRovingFocus,
  onSessionWait,
}: MultiRootFilesWidgetProps & {
  readonly onSessionWait: () => () => void;
  readonly root: WorkspaceRootDescriptor;
  readonly index: number;
  readonly rovingTabIndex: 0 | -1;
  readonly onRovingFocus: (rootRef: WorkspaceRootRef) => void;
}): ReactNode {
  const t = useTranslate();
  const trust = useWorkspaceTrust(root.canonicalRoot);
  const idBase = useId();
  const [expanded, setExpanded] = useState(true);
  const focused = manifest.focusedRootRef === root.rootRef;
  // One Files window owns ONE cfg, and `onActiveFileChange` is its writer: it sets
  // `activeFilePath`/`resolvedRoot`, which every connected window reads as this window's root
  // binding. Mounting a FilesWidget per root fanned that single writer out across all of them, and
  // FilesWidget reports on unattended lifecycle events too — a mount, a refresh, or a top-level
  // directory load — not only on user selection. So collapsing and re-expanding a non-focused group,
  // or simply whichever tree finished loading last on first open, silently re-pointed the bound root
  // of every connected window with no user action naming it. `watchActive` already gates the sibling
  // concern one line below for the same reason; this gates the writer.
  // Every report this group produces is remembered, focused or not, so becoming focused can replay
  // what this root actually shows instead of asserting a cleared selection.
  const lastReport = useRef<{
    readonly path: string | null;
    readonly fileRoot: string | null;
    readonly activeDirectoryPath: string | null;
  }>({ path: null, fileRoot: root.canonicalRoot, activeDirectoryPath: null });
  const reportActiveFile = useCallback(
    (path: string | null, fileRoot: string | null, activeDirectoryPath?: string | null): void => {
      // A report about a file alone names no folder: this root keeps the one it last showed.
      lastReport.current = {
        path,
        fileRoot,
        activeDirectoryPath:
          activeDirectoryPath === undefined
            ? lastReport.current.activeDirectoryPath
            : activeDirectoryPath,
      };
      if (!focused) return;
      onActiveFileChange(path, fileRoot, activeDirectoryPath);
    },
    [focused, onActiveFileChange],
  );
  // Gating the writer alone leaves the binding stale in one case: FilesWidget's "root resolved"
  // report fires during its initial directory load, so a group that finished loading while it was
  // NOT focused has already spent that report — and switching focus to it later produces no new
  // one, leaving cfg.resolvedRoot on the previously focused root. Becoming focused is itself the
  // event that rebinds the window, so replay this group's last known state then.
  //
  // Replay rather than clear: opening a file in a non-focused group focuses that group first, so an
  // unconditional `(null, root, null)` here would land AFTER the selection report was suppressed
  // and wipe the very file the human just clicked, leaving the binding on the right root with no
  // file. The remembered report is that selection.
  useEffect(() => {
    if (!focused) return;
    const { path, fileRoot, activeDirectoryPath } = lastReport.current;
    onActiveFileChange(path, fileRoot ?? root.canonicalRoot, activeDirectoryPath);
  }, [focused, onActiveFileChange, root.canonicalRoot]);
  const move = (offset: -1 | 1): void => {
    void workspace.reorderRoots(root.rootRef, rootOrderAfterMove(manifest.roots, index, offset));
  };
  const handleRootGroupKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "ArrowLeft" && expanded) {
      event.preventDefault();
      setExpanded(false);
      return;
    }
    if (event.key === "ArrowRight" && !expanded) {
      event.preventDefault();
      setExpanded(true);
      return;
    }
    focusSiblingRootGroup(event);
  };
  const focusText = focused
    ? t("filesWidget.multiRoot.focused")
    : t("filesWidget.multiRoot.focusAction");
  const filesId = `${idBase}-files`;
  // Each root is a disclosure (WCAG 2.5.3, axe 4.14): a treeitem's visible text is its whole
  // subtree, nested file trees included, so no name could start with it, and a tree may not own
  // another tree. The toggle names the root by its visible name and path and is the roving stop.
  return (
    <div className={styles.cmpRootEntry} role="listitem" data-root-group>
      <div className={styles.cmpRootHeader} data-focused={focused}>
        <button
          type="button"
          className={`${styles.cmpRootGroup} ${styles.cmpRootToggle}`}
          data-root-group-header
          aria-expanded={expanded}
          aria-controls={expanded ? filesId : undefined}
          tabIndex={rovingTabIndex}
          onFocus={(): void => onRovingFocus(root.rootRef)}
          onKeyDown={handleRootGroupKeyDown}
          onClick={() => setExpanded((current) => !current)}
        >
          <span className={styles.cmpCaret} data-expanded={expanded} aria-hidden="true">
            <ChevronRightIcon size={12} />
          </span>
          <span className={styles.cmpRootName}>
            {root.displayName} <span className={styles.cmpRootPath}>{root.canonicalRoot}</span>
          </span>
        </button>
        <WorkspaceTrustBadge status={trust.status} issue={trust.issue} />
        <button
          type="button"
          className={styles.cmpAction}
          disabled={focused || workspace.mutating}
          aria-label={t(
            focused ? "filesWidget.multiRoot.focusedAria" : "filesWidget.multiRoot.focus",
            { name: root.displayName },
          )}
          onClick={() => void workspace.focusRoot(root.rootRef)}
        >
          {focusText}
        </button>
        <button
          type="button"
          className={styles.cmpAction}
          disabled={index === 0 || workspace.mutating}
          aria-label={t("filesWidget.multiRoot.moveUp", { name: root.displayName })}
          onClick={() => move(-1)}
        >
          <ArrowUpIcon size={14} />
        </button>
        <button
          type="button"
          className={styles.cmpAction}
          disabled={index === manifest.roots.length - 1 || workspace.mutating}
          aria-label={t("filesWidget.multiRoot.moveDown", { name: root.displayName })}
          onClick={() => move(1)}
        >
          <span className={styles.cmpDown}>
            <ArrowUpIcon size={14} />
          </span>
        </button>
        <button
          type="button"
          className={styles.cmpAction}
          disabled={manifest.roots.length === 1 || workspace.mutating}
          aria-label={t("filesWidget.multiRoot.remove", { name: root.displayName })}
          onClick={() => void workspace.removeRoot(root.rootRef, root.rootRef)}
        >
          <CloseIcon size={12} />
        </button>
      </div>
      {expanded ? (
        <div id={filesId} className={styles.cmpRootTree}>
          <FilesWidget
            root={root.canonicalRoot}
            watchActive={focused}
            onSessionWait={onSessionWait}
            onActiveFileChange={reportActiveFile}
            onOpenFile={(fileRoot, path) => {
              const result = onOpenFile(fileRoot, path);
              if (result.ok) void workspace.focusRoot(root.rootRef);
              return result;
            }}
            onOpenGitDelivery={onOpenGitDelivery}
            initialDirectoryPath={lastReport.current.activeDirectoryPath ?? undefined}
          />
        </div>
      ) : null}
    </div>
  );
}

function AddRootToolbar({
  manifest,
  workspace,
}: Pick<MultiRootFilesWidgetProps, "manifest" | "workspace">): ReactNode {
  const t = useTranslate();
  const [projects, setProjects] = useState<readonly AddableProject[]>([]);
  const [selectedPath, setSelectedPath] = useState("");
  useEffect(() => {
    let cancelled = false;
    void fetchProjects()
      .then((payload) => {
        if (cancelled) return;
        const currentPaths = new Set(manifest.roots.map((root) => root.canonicalRoot));
        setProjects(
          startingProjects(payload.projects)
            .filter((project) => !currentPaths.has(project.path))
            .map((project) => ({ name: project.name, path: project.path })),
        );
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, [manifest.roots]);
  const options = useMemo(() => projects, [projects]);
  const actor = manifest.roots.find((root) => root.rootRef === manifest.focusedRootRef);
  return (
    <fieldset className={styles.cmpToolbar} aria-label={t("filesWidget.multiRoot.manage")}>
      <select
        className={styles.cmpSelect}
        aria-label={t("filesWidget.multiRoot.project")}
        value={selectedPath}
        disabled={workspace.mutating || options.length === 0}
        onChange={(event) => setSelectedPath(event.target.value)}
      >
        <option value="">{t("filesWidget.multiRoot.chooseProject")}</option>
        {options.map((project) => (
          <option key={project.path} value={project.path}>
            {project.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        className={styles.cmpAction}
        disabled={workspace.mutating || selectedPath.length === 0 || actor === undefined}
        onClick={() => {
          if (actor !== undefined) void workspace.addRoot(actor.rootRef, selectedPath);
        }}
      >
        {t("filesWidget.multiRoot.add")}
      </button>
    </fieldset>
  );
}

export function MultiRootFilesWidget(props: MultiRootFilesWidgetProps): ReactNode {
  const t = useTranslate();
  const [waitingRoots, setWaitingRoots] = useState(0);
  const onSessionWait = useCallback(() => {
    setWaitingRoots((count) => count + 1);
    return (): void => setWaitingRoots((count) => count - 1);
  }, []);
  const fallbackRootRef = props.manifest.focusedRootRef ?? props.manifest.roots[0]?.rootRef ?? null;
  const [rovingRootRef, setRovingRootRef] = useState<WorkspaceRootRef | null>(fallbackRootRef);
  const [lastFallbackRootRef, setLastFallbackRootRef] = useState(fallbackRootRef);
  if (lastFallbackRootRef !== fallbackRootRef) {
    // Reset before commit so a changed manifest focus is never paired with the previous tab stop.
    setLastFallbackRootRef(fallbackRootRef);
    setRovingRootRef(fallbackRootRef);
  }
  const activeRootRef = props.manifest.roots.some((root) => root.rootRef === rovingRootRef)
    ? rovingRootRef
    : fallbackRootRef;
  return (
    <section
      className={styles.cmpRootExplorer}
      data-multi-root-explorer
      aria-label={t("filesWidget.multiRoot.label")}
    >
      <AddRootToolbar manifest={props.manifest} workspace={props.workspace} />
      {props.workspace.issue === null ? null : (
        <p className={styles.cmpIssue} role="alert">
          {t("filesWidget.multiRoot.error")}
        </p>
      )}
      {waitingRoots > 0 ? <BrowserSessionWait holds /> : null}
      <div className={styles.cmpRootList} role="list" aria-label={t("filesWidget.multiRoot.label")}>
        {props.manifest.roots.map((root, index) => (
          <RootGroup
            {...props}
            root={root}
            index={index}
            key={root.rootRef}
            rovingTabIndex={root.rootRef === activeRootRef ? 0 : -1}
            onRovingFocus={setRovingRootRef}
            onSessionWait={onSessionWait}
          />
        ))}
      </div>
    </section>
  );
}
