"use client";

import {
  Fragment,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type {
  DebugSession,
  DebugVariableNode,
  ExceptionBreakpointFilter,
  SourceBreakpoint,
  StackFrame,
  WatchEvaluationResult,
  WatchExpression,
} from "@oscharko-dev/keiko-contracts";
import { startFilesNavigationEvidence } from "@/lib/files-navigation-evidence";
import { Icons } from "../../Icons";
import type {
  OpenEditorFileRefusal,
  OpenEditorFileRequest,
  OpenEditorFileResult,
} from "../../hooks/useWorkspace.types";
import { resolveDebugLaunchTarget } from "../cards/debugLaunchTarget";
import { debugStartFailure, type DebugStartFailure } from "../cards/debugRequestError";
import type { DebugConsoleEntry } from "../cards/debugSessionStore";
import { useDebugSession } from "../cards/useDebugSession";
import {
  debugSessionStatus,
  useDebuggingTranslate as useTranslate,
  type DebuggingTranslate,
} from "./debugging-i18n";

const CollapseIcon = Icons.chevron;
const ExpandIcon = Icons.chevronR;

export interface DebugPanelProps {
  readonly root: string;
  /** Current editor file selected by the workspace host; never a browser-supplied launch command. */
  readonly activeFile?: string | undefined;
  /** Canonical server-projected identity. Never derive this from the browser-visible root path. */
  readonly workspaceId?: string | undefined;
  /** Server-resolved capability revision; required by the start route's stale-activation guard. */
  readonly activationRevision?: number | undefined;
  /**
   * This consumption seam deliberately defaults to false. #2347 replaces the caller with its
   * deployment-ceilinged capability resolution; this panel never computes policy.
   */
  readonly debugEnabled?: boolean | undefined;
  readonly openEditorFile?: ((request: OpenEditorFileRequest) => OpenEditorFileResult) | undefined;
  readonly onRevealFrame?: ((frame: StackFrame) => void) | undefined;
}

interface TreeRow {
  readonly id: string;
  readonly parentId?: string | undefined;
  readonly label: string;
  readonly level: number;
  readonly expandable: boolean;
  readonly expanded: boolean;
  readonly variableRef?: string | undefined;
  readonly node?: DebugVariableNode | undefined;
}

interface EditingVariable {
  readonly reference: string;
  readonly value: string;
}

const PANEL_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: "12px",
  height: "100%",
  overflow: "auto",
  padding: "12px",
};
const SECTION_STYLE: CSSProperties = {
  border: "1px solid var(--border-subtle, var(--line))",
  borderRadius: "6px",
  padding: "8px",
};
const TREE_ROW_STYLE: CSSProperties = { display: "block", width: "100%", textAlign: "left" };
const GROUP_STYLE: CSSProperties = { border: 0, margin: 0, padding: 0 };
const CALL_STACK_STYLE: CSSProperties = { listStyle: "none", margin: 0, padding: 0 };
const OUTPUT_STYLE: CSSProperties = {
  background: "var(--surface-raised, var(--surface))",
  fontFamily: "var(--font-mono, monospace)",
  fontSize: "0.85em",
  margin: 0,
  maxHeight: "180px",
  overflow: "auto",
  padding: "8px",
  whiteSpace: "pre-wrap",
};

function DebugConsoleRowComponent(props: { readonly entry: DebugConsoleEntry }): ReactNode {
  return <span>{`[${props.entry.category}] ${props.entry.text}`}</span>;
}

const DebugConsoleRow = memo(DebugConsoleRowComponent);

function debugConsoleRows(entries: readonly DebugConsoleEntry[]): ReactNode {
  return entries.map((entry, index) => (
    <Fragment key={entry.id}>
      {index === 0 ? null : "\n"}
      <DebugConsoleRow entry={entry} />
    </Fragment>
  ));
}

function nextTreeId(key: string, ids: readonly string[], current: string): string {
  const index = Math.max(0, ids.indexOf(current));
  if (key === "Home") return ids[0] ?? current;
  if (key === "End") return ids.at(-1) ?? current;
  if (key === "ArrowUp") return ids[Math.max(0, index - 1)] ?? current;
  return ids[Math.min(ids.length - 1, index + 1)] ?? current;
}

function nodeRows(
  nodes: readonly DebugVariableNode[],
  level: number,
  expanded: ReadonlySet<string>,
  parentId: string,
  t: DebuggingTranslate,
): readonly TreeRow[] {
  return nodes.flatMap((node, index): readonly TreeRow[] => {
    const id = `${parentId}.${String(index)}`;
    if (node.kind === "truncated") {
      return [
        {
          id,
          parentId,
          label: t("omittedVariables", { count: node.omittedCount }),
          level,
          expandable: false,
          expanded: false,
          node,
        },
      ];
    }
    const expandable = node.variableRef !== undefined;
    const isExpanded = expanded.has(id);
    return [
      {
        id,
        parentId,
        label: `${node.name.value}: ${node.value.value}`,
        level,
        expandable,
        expanded: isExpanded,
        ...(node.variableRef === undefined ? {} : { variableRef: node.variableRef }),
        node,
      },
      ...(isExpanded ? nodeRows(node.children, level + 1, expanded, id, t) : []),
    ];
  });
}

function treeRowMarker(row: TreeRow): ReactNode {
  if (!row.expandable) return null;
  return row.expanded ? <CollapseIcon size={12} /> : <ExpandIcon size={12} />;
}

function scopeRows(
  scopes: readonly { readonly scopeRef: string; readonly name: { readonly value: string } }[],
  nodesByParent: ReadonlyMap<string, { readonly nodes: readonly DebugVariableNode[] }>,
  expanded: ReadonlySet<string>,
  t: DebuggingTranslate,
): readonly TreeRow[] {
  return scopes.flatMap((scope) => {
    const id = `scope:${scope.scopeRef}`;
    const isExpanded = expanded.has(id);
    const children = nodesByParent.get(scope.scopeRef)?.nodes ?? [];
    return [
      {
        id,
        label: scope.name.value,
        level: 1,
        expandable: true,
        expanded: isExpanded,
        variableRef: scope.scopeRef,
      },
      ...(isExpanded ? nodeRows(children, 2, expanded, id, t) : []),
    ];
  });
}

function frameRequest(root: string, frame: StackFrame): OpenEditorFileRequest | null {
  if (frame.sourceFileId === undefined) return null;
  return {
    root,
    path: frame.sourceFileId,
    lineStart: frame.line,
    lineEnd: frame.line,
  };
}

function toggleExceptionFilter(
  filters: readonly ExceptionBreakpointFilter[],
  filterId: string,
): readonly ExceptionBreakpointFilter[] {
  return filters.map((filter) =>
    filter.filterId === filterId ? { ...filter, enabled: !filter.enabled } : filter,
  );
}

function sortedBreakpoints(breakpoints: readonly SourceBreakpoint[]): readonly SourceBreakpoint[] {
  return breakpoints
    .slice()
    .sort((a, b) => (a.fileId === b.fileId ? a.line - b.line : a.fileId.localeCompare(b.fileId)));
}

function breakpointsInFile(
  breakpoints: readonly SourceBreakpoint[],
  fileId: string,
): readonly SourceBreakpoint[] {
  return breakpoints.filter((breakpoint) => breakpoint.fileId === fileId);
}

function withBreakpointToggled(
  breakpoints: readonly SourceBreakpoint[],
  target: SourceBreakpoint,
): readonly SourceBreakpoint[] {
  return breakpointsInFile(breakpoints, target.fileId).map((breakpoint) =>
    breakpoint.id === target.id ? { ...breakpoint, enabled: !breakpoint.enabled } : breakpoint,
  );
}

function withBreakpointRemoved(
  breakpoints: readonly SourceBreakpoint[],
  target: SourceBreakpoint,
): readonly SourceBreakpoint[] {
  return breakpointsInFile(breakpoints, target.fileId).filter(
    (breakpoint) => breakpoint.id !== target.id,
  );
}

function breakpointKindLabel(t: DebuggingTranslate, kind: SourceBreakpoint["kind"]): string {
  if (kind === "conditional") return t("breakpointKindConditional");
  if (kind === "logpoint") return t("breakpointKindLogpoint");
  return t("breakpointKindLine");
}

function BreakpointRow(props: {
  readonly breakpoint: SourceBreakpoint;
  readonly t: DebuggingTranslate;
  readonly onReveal: (breakpoint: SourceBreakpoint) => void;
  readonly onToggleEnabled: (breakpoint: SourceBreakpoint) => void;
  readonly onRemove: (breakpoint: SourceBreakpoint) => void;
}): ReactNode {
  const { breakpoint, t } = props;
  const detail = breakpoint.condition ?? breakpoint.logMessage;
  return (
    <li style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
      <button type="button" onClick={() => props.onReveal(breakpoint)}>
        {t("breakpointLocation", { fileId: breakpoint.fileId, line: breakpoint.line })}
      </button>
      <span>{breakpointKindLabel(t, breakpoint.kind)}</span>
      {detail === undefined ? null : <code>{detail}</code>}
      <label>
        <input
          type="checkbox"
          checked={breakpoint.enabled}
          onChange={() => props.onToggleEnabled(breakpoint)}
        />
        {breakpoint.enabled ? t("gutterDisable") : t("gutterEnable")}
      </label>
      <button type="button" onClick={() => props.onRemove(breakpoint)}>
        {t("breakpointRemove")}
      </button>
    </li>
  );
}

function BreakpointsSection(props: {
  readonly root: string;
  readonly breakpoints: readonly SourceBreakpoint[];
  readonly t: DebuggingTranslate;
  readonly openEditorFile?: ((request: OpenEditorFileRequest) => OpenEditorFileResult) | undefined;
  readonly onToggleEnabled: (breakpoint: SourceBreakpoint) => void;
  readonly onRemove: (breakpoint: SourceBreakpoint) => void;
}): ReactNode {
  const { t } = props;
  const reveal = (breakpoint: SourceBreakpoint): void => {
    props.openEditorFile?.({
      root: props.root,
      path: breakpoint.fileId,
      lineStart: breakpoint.line,
      lineEnd: breakpoint.line,
    });
  };
  return (
    <section aria-labelledby="debug-breakpoints-heading" style={SECTION_STYLE}>
      <h2 id="debug-breakpoints-heading">{t("breakpointsHeading")}</h2>
      {props.breakpoints.length === 0 ? (
        <p>{t("noBreakpoints")}</p>
      ) : (
        <ul aria-label={t("breakpointsHeading")} style={CALL_STACK_STYLE}>
          {sortedBreakpoints(props.breakpoints).map((breakpoint) => (
            <BreakpointRow
              key={breakpoint.id}
              breakpoint={breakpoint}
              t={t}
              onReveal={reveal}
              onToggleEnabled={props.onToggleEnabled}
              onRemove={props.onRemove}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

function Tree(props: {
  readonly rows: readonly TreeRow[];
  readonly onExpand: (row: TreeRow) => void;
  readonly onEdit: (row: TreeRow) => void;
  readonly t: DebuggingTranslate;
}): ReactNode {
  const [focusId, setFocusId] = useState(props.rows[0]?.id ?? "");
  const refs = useRef(new Map<string, HTMLButtonElement>());
  const ids = useMemo(() => props.rows.map((row) => row.id), [props.rows]);
  useEffect(() => {
    if (!ids.includes(focusId)) setFocusId(ids[0] ?? "");
  }, [focusId, ids]);
  const focus = (id: string): void => {
    setFocusId(id);
    refs.current.get(id)?.focus();
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, row: TreeRow): void => {
    if (["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      focus(nextTreeId(event.key, ids, row.id));
    } else if (event.key === "ArrowRight" && row.expandable) {
      event.preventDefault();
      const child = props.rows.find((candidate) => candidate.parentId === row.id);
      if (row.expanded && child !== undefined) focus(child.id);
      else if (!row.expanded) props.onExpand(row);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (row.expandable && row.expanded) props.onExpand(row);
      else if (row.parentId !== undefined) focus(row.parentId);
    } else if (
      event.key === "Enter" &&
      row.node?.kind === "variable" &&
      row.variableRef !== undefined
    ) {
      event.preventDefault();
      props.onEdit(row);
    }
  };
  return (
    <div role="tree" aria-label={props.t("variables")}>
      {props.rows.map((row) => (
        <button
          key={row.id}
          ref={(element) => {
            if (element === null) refs.current.delete(row.id);
            else refs.current.set(row.id, element);
          }}
          type="button"
          role="treeitem"
          aria-level={row.level}
          aria-selected={focusId === row.id}
          aria-expanded={row.expandable ? row.expanded : undefined}
          tabIndex={focusId === row.id ? 0 : -1}
          style={{ ...TREE_ROW_STYLE, padding: `4px 4px 4px ${String(8 + row.level * 14)}px` }}
          onFocus={() => setFocusId(row.id)}
          onKeyDown={(event) => onKeyDown(event, row)}
          onClick={() => {
            if (row.expandable) props.onExpand(row);
          }}
        >
          {treeRowMarker(row)}
          {row.label}
        </button>
      ))}
    </div>
  );
}

export function draftWatchId(sequence: number): string {
  return `draft-watch-${String(sequence)}`;
}

function WatchEditor(props: {
  readonly watches: readonly WatchExpression[];
  readonly onSave: (watches: readonly WatchExpression[]) => Promise<boolean>;
  readonly onEvaluate: (watchId: string) => void;
  readonly canEvaluate: boolean;
  readonly t: DebuggingTranslate;
}): ReactNode {
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const draftSequence = useRef(0);
  const begin = (watch?: WatchExpression): void => {
    setEditing(watch?.watchId ?? "new");
    setDraft(watch?.expression ?? "");
  };
  const save = async (): Promise<void> => {
    const next =
      editing === "new"
        ? [
            ...props.watches,
            { watchId: draftWatchId(draftSequence.current), expression: draft, enabled: true },
          ]
        : props.watches.map((watch) =>
            watch.watchId === editing ? { ...watch, expression: draft } : watch,
          );
    if (await props.onSave(next)) setEditing(null);
  };
  const beginNew = (): void => {
    draftSequence.current += 1;
    begin();
  };
  return (
    <section aria-labelledby="debug-watch-heading" style={SECTION_STYLE}>
      <h2 id="debug-watch-heading">{props.t("watch")}</h2>
      <p>{props.t("watchHelp")}</p>
      {props.watches.map((watch) => (
        <div key={watch.watchId} style={{ display: "flex", gap: "6px" }}>
          <code>{watch.expression}</code>
          <button
            type="button"
            disabled={!props.canEvaluate}
            onClick={() => props.onEvaluate(watch.watchId)}
          >
            {props.t("evaluateWatch", { expression: watch.expression })}
          </button>
          <button type="button" onClick={() => begin(watch)}>
            {props.t("edit")}
          </button>
        </div>
      ))}
      {editing === null ? (
        <button type="button" onClick={beginNew}>
          {props.t("addWatch")}
        </button>
      ) : (
        <fieldset aria-label={props.t("watchEditor")} style={GROUP_STYLE}>
          <label htmlFor="debug-watch-expression">{props.t("watchExpression")}</label>
          <input
            id="debug-watch-expression"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button
            type="button"
            onClick={() => {
              void save();
            }}
          >
            {props.t("save")}
          </button>
          <button type="button" onClick={() => setEditing(null)}>
            {props.t("cancel")}
          </button>
        </fieldset>
      )}
    </section>
  );
}

type DebugControlAction = "continue" | "pause" | "next" | "stepIn" | "stepOut" | "stop";

function canControl(session: DebugSession, action: DebugControlAction): boolean {
  if (action === "continue" || action === "next" || action === "stepIn" || action === "stepOut")
    return session.status === "paused";
  if (action === "pause") return session.status === "running";
  return ["reserved", "starting", "running", "paused"].includes(session.status);
}

function exceptionFilterLabel(t: DebuggingTranslate, filterId: string): string {
  if (filterId === "caught") return t("filterCaught");
  if (filterId === "uncaught") return t("filterUncaught");
  return filterId;
}

function CallStack(props: {
  readonly frames: readonly StackFrame[];
  readonly selectedFrameRef: string | undefined;
  readonly onSelect: (frame: StackFrame) => void;
  readonly label: string;
}): ReactNode {
  const selectedIndex = Math.max(
    0,
    props.frames.findIndex((frame) => frame.frameRef === props.selectedFrameRef),
  );
  const [focusIndex, setFocusIndex] = useState(selectedIndex);
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  useEffect(() => setFocusIndex(selectedIndex), [selectedIndex]);
  const nextFrameIndex = (key: string, index: number): number => {
    if (key === "Home") return 0;
    if (key === "End") return props.frames.length - 1;
    const delta = key === "ArrowUp" ? -1 : 1;
    return Math.max(0, Math.min(props.frames.length - 1, index + delta));
  };
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const keys = ["ArrowUp", "ArrowDown", "Home", "End"];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    const next = nextFrameIndex(event.key, index);
    setFocusIndex(next);
    refs.current[next]?.focus();
    const frame = props.frames[next];
    if (frame !== undefined) props.onSelect(frame);
  };
  return (
    <ul aria-label={props.label} style={CALL_STACK_STYLE}>
      {props.frames.map((frame, index) => (
        <li key={frame.frameRef}>
          <button
            ref={(element) => {
              refs.current[index] = element;
            }}
            type="button"
            aria-pressed={frame.frameRef === props.selectedFrameRef}
            tabIndex={focusIndex === index ? 0 : -1}
            onFocus={() => setFocusIndex(index)}
            onKeyDown={(event) => move(event, index)}
            onClick={() => props.onSelect(frame)}
          >
            {frame.name.value}
            {frame.sourceFileId === undefined
              ? ""
              : ` — ${frame.sourceFileId}:${String(frame.line)}`}
          </button>
        </li>
      ))}
    </ul>
  );
}

const OPEN_REFUSAL_MESSAGES: Readonly<
  Record<OpenEditorFileRefusal, Parameters<DebuggingTranslate>[0]>
> = {
  "no-source": "openFailedNoSource",
  "invalid-path": "openFailedInvalidPath",
  "not-ready": "openFailedNotReady",
  "window-limit": "openFailedWindowLimit",
};

const START_FAILURE_MESSAGES: Readonly<
  Record<DebugStartFailure, Parameters<DebuggingTranslate>[0]>
> = {
  adapter: "startFailedAdapter",
  busy: "startFailedBusy",
  capacity: "startFailedCapacity",
  target: "startFailedTarget",
  unavailable: "startFailedUnavailable",
};

export function DebugPanel({
  root,
  workspaceId,
  debugEnabled = false,
  activationRevision,
  activeFile,
  openEditorFile,
  onRevealFrame,
}: DebugPanelProps): ReactNode {
  const t = useTranslate();
  const enabled = debugEnabled && workspaceId !== undefined && workspaceId.length > 0;
  const { snapshot, actions } = useDebugSession(workspaceId, enabled);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [selectedFrameRef, setSelectedFrameRef] = useState<string | null>(null);
  const [editingVariable, setEditingVariable] = useState<EditingVariable | null>(null);
  const [watchResults, setWatchResults] = useState<ReadonlyMap<string, WatchEvaluationResult>>(
    new Map(),
  );
  const [actionError, setActionError] = useState(false);
  const [openRefusal, setOpenRefusal] = useState<OpenEditorFileRefusal>();
  const [startFailure, setStartFailure] = useState<DebugStartFailure | null>(null);
  const startGeneration = useRef(0);
  const session = snapshot.session;
  const selectedFrame =
    snapshot.stack?.frames.find((frame) => frame.frameRef === selectedFrameRef) ??
    snapshot.stack?.frames[0];
  const scopes = useMemo(
    () =>
      selectedFrame === undefined
        ? []
        : (snapshot.scopesByFrame.get(selectedFrame.frameRef)?.scopes ?? []),
    [selectedFrame, snapshot.scopesByFrame],
  );
  const rows = useMemo(
    () => scopeRows(scopes, snapshot.variablesByParent, expanded, t),
    [expanded, scopes, snapshot.variablesByParent, t],
  );
  const loadStack = actions.loadStack;
  const loadScopes = actions.loadScopes;

  useEffect(() => {
    if (session?.status === "paused") void loadStack(session).catch(() => setActionError(true));
  }, [loadStack, session]);

  useEffect(() => {
    if (session?.status === "paused" && selectedFrame !== undefined) {
      void loadScopes(session, selectedFrame.frameRef).catch(() => setActionError(true));
    }
  }, [loadScopes, selectedFrame, session]);

  useEffect(() => {
    setWatchResults(new Map());
  }, [session?.pauseGeneration, session?.sessionId]);

  const perform = (operation: Promise<unknown>, onSuccess?: () => void): void => {
    setActionError(false);
    setOpenRefusal(undefined);
    setStartFailure(null);
    void operation.then(onSuccess).catch(() => setActionError(true));
  };
  // #4103: a refused start names its closed reason, so the panel explains what to do next instead
  // of the generic failure sentence. A start that failed for another reason keeps that sentence.
  // Start stays enabled until a session exists, so starts can overlap: only the latest one may
  // report, and an earlier start that is refused late never overwrites what the latest one shows.
  const performStart = (operation: Promise<unknown>): void => {
    const generation = ++startGeneration.current;
    setActionError(false);
    setOpenRefusal(undefined);
    setStartFailure(null);
    void operation.catch((error: unknown) => {
      if (startGeneration.current !== generation) return;
      const failure = debugStartFailure(error);
      if (failure === undefined) setActionError(true);
      else setStartFailure(failure);
    });
  };

  // Prefer an in-place reveal when the host supplies one. A matching filename alone
  // cannot move the cursor, so other hosts need the same addressed request as a file switch.
  const selectFrame = (frame: StackFrame): void => {
    setSelectedFrameRef(frame.frameRef);
    const request = frameRequest(root, frame);
    if (request === null) return;
    if (request.path === activeFile && onRevealFrame !== undefined) {
      onRevealFrame(frame);
      // An earlier frame's refusal no longer describes what the person sees.
      setOpenRefusal(undefined);
      setActionError(false);
      return;
    }
    if (openEditorFile === undefined) return;
    const settle = startFilesNavigationEvidence("debug frame navigation");
    const result = openEditorFile(request);
    settle(undefined, result.ok ? "applied" : "unavailable");
    const reason = result.ok ? undefined : result.reason;
    setOpenRefusal(reason);
    setActionError(!result.ok && reason === undefined);
  };

  const expand = (row: TreeRow): void => {
    if (row.variableRef === undefined) return;
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(row.id)) next.delete(row.id);
      else next.add(row.id);
      return next;
    });
    if (session !== null) perform(actions.loadVariables(session, row.variableRef));
  };

  if (!debugEnabled) {
    return (
      <section aria-label={t("panelLabel")} style={PANEL_STYLE}>
        <p>{t("unavailableByPolicy")}</p>
      </section>
    );
  }
  if (workspaceId === undefined || workspaceId.length === 0) {
    return (
      <section aria-label={t("panelLabel")} style={PANEL_STYLE}>
        <p>{t("unavailableWithoutWorkspace")}</p>
      </section>
    );
  }

  const filters = snapshot.instrumentation?.exceptionFilters ?? [];
  const watches = snapshot.instrumentation?.watches ?? [];
  const breakpoints = snapshot.instrumentation?.breakpoints ?? [];
  const toggleBreakpointEnabled = (breakpoint: SourceBreakpoint): void => {
    perform(
      actions.saveBreakpoints(breakpoint.fileId, withBreakpointToggled(breakpoints, breakpoint)),
    );
  };
  const removeBreakpoint = (breakpoint: SourceBreakpoint): void => {
    perform(
      actions.saveBreakpoints(breakpoint.fileId, withBreakpointRemoved(breakpoints, breakpoint)),
    );
  };
  const start = (): void => {
    if (
      session !== null ||
      activeFile === undefined ||
      activeFile.length === 0 ||
      activationRevision === undefined
    )
      return;
    performStart(
      resolveDebugLaunchTarget(root, activeFile).then((target) =>
        actions.start(target, activationRevision),
      ),
    );
  };
  const control = (action: DebugControlAction): void => {
    if (session === null || !canControl(session, action)) return;
    perform(actions.control(session, action));
  };
  const evaluateWatch = (watchId: string): void => {
    if (session?.status !== "paused" || selectedFrame === undefined) return;
    setActionError(false);
    void actions
      .evaluateWatch(session, watchId, selectedFrame.frameRef)
      .then((result) => {
        if (result === null) return;
        setWatchResults((current) => new Map(current).set(result.watchId, result));
      })
      .catch(() => setActionError(true));
  };
  return (
    <section aria-label={t("panelLabel")} style={PANEL_STYLE}>
      <header>
        <h1>{t("panelLabel")}</h1>
        <p>
          {session === null
            ? t("noActiveSession")
            : t("sessionStatus", { status: debugSessionStatus(t, session.status) })}
        </p>
        {session?.status === "paused" && snapshot.stopDescription !== null ? (
          <p>{t("exceptionDescription", { description: snapshot.stopDescription.value })}</p>
        ) : null}
        {/*
         * Deliberately NOT role="alert" (or any other implicit aria-live region): the editor's
         * EditorStatusBar already owns the single polite/assertive live-announcement split for
         * debug state (status-bar.ts's liveSummary/alertSummary). A second, independently-live
         * surface here could fire an assertive announcement at the same moment the status bar
         * announces a session-state transition (e.g. a failed Stop racing a pause), competing for
         * the screen reader's attention. The failure is still visibly rendered for sighted users
         * and reachable on the accessibility tree; it is simply not proactively announced twice.
         */}
        {actionError ? <p>{t("actionFailed")}</p> : null}
        {openRefusal === undefined ? null : <p>{t(OPEN_REFUSAL_MESSAGES[openRefusal])}</p>}
        {startFailure === null ? null : <p>{t(START_FAILURE_MESSAGES[startFailure])}</p>}
        {session === null ? (
          <button
            type="button"
            disabled={
              activeFile === undefined ||
              activeFile.length === 0 ||
              activationRevision === undefined
            }
            onClick={start}
          >
            {t("startCurrentFile")}
          </button>
        ) : (
          <fieldset aria-label={t("controlsLabel")} style={GROUP_STYLE}>
            <button
              type="button"
              disabled={!canControl(session, "continue")}
              onClick={() => control("continue")}
            >
              {t("continue")}
            </button>
            <button
              type="button"
              disabled={!canControl(session, "pause")}
              onClick={() => control("pause")}
            >
              {t("pause")}
            </button>
            <button
              type="button"
              disabled={!canControl(session, "next")}
              onClick={() => control("next")}
            >
              {t("stepOver")}
            </button>
            <button
              type="button"
              disabled={!canControl(session, "stepIn")}
              onClick={() => control("stepIn")}
            >
              {t("stepInto")}
            </button>
            <button
              type="button"
              disabled={!canControl(session, "stepOut")}
              onClick={() => control("stepOut")}
            >
              {t("stepOut")}
            </button>
            <button
              type="button"
              disabled={!canControl(session, "stop")}
              onClick={() => control("stop")}
            >
              {t("stop")}
            </button>
          </fieldset>
        )}
      </header>
      <BreakpointsSection
        root={root}
        breakpoints={breakpoints}
        t={t}
        openEditorFile={openEditorFile}
        onToggleEnabled={toggleBreakpointEnabled}
        onRemove={removeBreakpoint}
      />
      <section aria-labelledby="debug-exception-heading" style={SECTION_STYLE}>
        <h2 id="debug-exception-heading">{t("exceptionBreakpoints")}</h2>
        {filters.length === 0 ? (
          <p>{t("noExceptionFilters")}</p>
        ) : (
          filters.map((filter) => (
            <label key={filter.filterId} style={{ display: "block" }}>
              <input
                type="checkbox"
                checked={filter.enabled}
                onChange={() => {
                  perform(
                    actions.saveExceptionFilters(toggleExceptionFilter(filters, filter.filterId)),
                  );
                }}
              />
              {exceptionFilterLabel(t, filter.filterId)}
            </label>
          ))
        )}
      </section>
      <section aria-labelledby="debug-stack-heading" style={SECTION_STYLE}>
        <h2 id="debug-stack-heading">{t("callStack")}</h2>
        {snapshot.stack === null ? (
          <p>{t("pauseForStack")}</p>
        ) : (
          <CallStack
            frames={snapshot.stack.frames}
            selectedFrameRef={selectedFrame?.frameRef}
            onSelect={selectFrame}
            label={t("callStack")}
          />
        )}
      </section>
      <section aria-labelledby="debug-variables-heading" style={SECTION_STYLE}>
        <h2 id="debug-variables-heading">{t("variables")}</h2>
        {selectedFrame === undefined ? (
          <p>{t("noPausedFrame")}</p>
        ) : (
          <Tree
            rows={rows}
            t={t}
            onExpand={expand}
            onEdit={(row) => {
              if (row.variableRef === undefined) setEditingVariable(null);
              else {
                const value = row.node?.kind === "variable" ? row.node.value.value : "";
                setEditingVariable({ reference: row.variableRef, value });
              }
            }}
          />
        )}
        {editingVariable === null ? null : (
          <fieldset aria-label={t("pausedVariableEditor")} style={GROUP_STYLE}>
            <p>{t("setVariableHelp")}</p>
            <label htmlFor="debug-variable-value">{t("newVariableValue")}</label>
            <input
              id="debug-variable-value"
              value={editingVariable.value}
              onChange={(event) =>
                setEditingVariable({ ...editingVariable, value: event.target.value })
              }
            />
            <button
              type="button"
              onClick={() => {
                if (session !== null)
                  perform(
                    actions.setVariable(session, editingVariable.reference, editingVariable.value),
                    () => setEditingVariable(null),
                  );
              }}
            >
              {t("save")}
            </button>
            <button type="button" onClick={() => setEditingVariable(null)}>
              {t("cancel")}
            </button>
          </fieldset>
        )}
      </section>
      <WatchEditor
        watches={watches}
        onSave={async (nextWatches) => {
          setActionError(false);
          try {
            await actions.saveWatches(nextWatches);
            return true;
          } catch {
            setActionError(true);
            return false;
          }
        }}
        onEvaluate={evaluateWatch}
        canEvaluate={session?.status === "paused" && selectedFrame !== undefined}
        t={t}
      />
      <section aria-labelledby="debug-console-heading" style={SECTION_STYLE}>
        <h2 id="debug-console-heading">{t("consoleHeading")}</h2>
        <p>{t("consoleHelp")}</p>
        <pre aria-label={t("debugOutput")} style={OUTPUT_STYLE}>
          {debugConsoleRows(snapshot.console.entries)}
        </pre>
        <ul aria-label={t("watchResults")}>
          {watches.map((watch) => {
            const result =
              watchResults.get(watch.watchId) ?? snapshot.watchResults.get(watch.watchId);
            return (
              <li key={watch.watchId}>
                <code>{watch.expression}</code>: {result?.value?.value ?? t("notEvaluated")}
              </li>
            );
          })}
        </ul>
      </section>
    </section>
  );
}
