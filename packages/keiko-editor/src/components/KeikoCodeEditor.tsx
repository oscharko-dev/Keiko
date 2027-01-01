"use client";

/**
 * `KeikoCodeEditor` — the reusable, controlled, host-agnostic code editor (Issue #1194).
 *
 * A thin React shell over `@monaco-editor/react`'s `<Editor>`. It is controlled by Keiko's own model sync (the
 * buffer text), prop-driven, and emits intent (`onContentChange`, `onSaveRequested`,
 * `onSelectionChange`, `onCursorChange`) while rendering host-owned status. All editor fundamentals,
 * coordinate conversion, save-state, view-state, status wording, and mount wiring live in the pure
 * sibling helpers, so this file stays a render.
 *
 * Import-side-effect-free: `window`/`document`/`monaco` are touched only inside the `onMount`
 * callback (the live `monaco` namespace arrives as its second arg) and the unmount effect — never
 * at module scope (ADR-0042; `sideEffects:false`). No loader/worker bootstrap happens here; that is
 * the host's job (#1196).
 */
import { Editor } from "@monaco-editor/react";
import { CODE_EDITOR_HOST_PROPS } from "./code-editor-host.js";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from "react";

import { inferMonacoLanguageId } from "../monaco/language-inference.js";
import { buildEditorOptions } from "./editor-options.js";
import { CallHierarchyPanel } from "./CallHierarchyPanel.js";
import type { EditorCallHierarchyResponse } from "./call-hierarchy-bridge.js";
import type { DiagnosticOverviewMarker } from "./diagnostics-bridge.js";
import { deriveLargeFileMode } from "./large-file-mode.js";
import type { EditorStatusViewModel } from "./status-text.js";
import type { KeikoCodeEditorProps } from "./types.js";
import { useEditorHandlers } from "./use-editor-handlers.js";
import { computeEditorViewModel } from "./use-editor-view-model.js";

const EDITOR_HEIGHT = "100%";
const DIAGNOSTIC_OVERVIEW_WIDTH = 8;
const DIAGNOSTIC_OVERVIEW_MARKER_HEIGHT = 4;

/** A sized placeholder shown while Monaco loads — same box as the editor, so no layout shift. */
function EditorLoadingBox({ label }: { readonly label: string | undefined }): ReactElement {
  return (
    <output
      data-testid="keiko-editor-loading"
      style={{ display: "block", width: "100%", height: "100%" }}
    >
      {label}
    </output>
  );
}

function EditorRuntimeErrorBox(props: { readonly message: string }): ReactElement {
  return (
    <div
      data-testid="keiko-editor-runtime-error"
      role="alert"
      style={{
        display: "flex",
        width: "100%",
        height: "100%",
        alignItems: "center",
        justifyContent: "center",
        padding: "12px",
        textAlign: "center",
      }}
    >
      {`Editor failed to load: ${props.message}`}
    </div>
  );
}

export function countLines(text: string): number {
  if (text.length === 0) return 1;
  let lines = 1;
  for (let index = 0; index < text.length; index += 1) {
    if (text.codePointAt(index) === 10) lines += 1;
  }
  return lines;
}

function markerTone(severity: number): string {
  if (severity >= 8) return "var(--ed-error, var(--feedback-danger, var(--danger)))";
  if (severity >= 4) return "var(--ed-warn, var(--warn))";
  return "var(--ed-info, var(--info))";
}

function markerSeverityLabel(severity: number): string {
  if (severity >= 8) return "Error";
  if (severity >= 4) return "Warning";
  return "Info";
}

function markerMeta(marker: DiagnosticOverviewMarker): string {
  const location = `Line ${String(marker.startLineNumber)}`;
  if (marker.source === undefined && marker.code === undefined) return location;
  if (marker.source === undefined) return `${location} · ${String(marker.code)}`;
  const codeSuffix = marker.code === undefined ? "" : `(${marker.code})`;
  return `${location} · ${marker.source}${codeSuffix}`;
}

function markerDataSeverity(severity: number): string {
  if (severity >= 8) return "error";
  if (severity >= 4) return "warning";
  return "info";
}

function markerTopPercent(marker: DiagnosticOverviewMarker, lineCount: number): number {
  const denominator = Math.max(1, lineCount);
  const start = Math.max(1, Math.min(marker.startLineNumber, denominator));
  return ((start - 1) / denominator) * 100;
}

function EditorDiagnosticMarkerButton(props: {
  readonly marker: DiagnosticOverviewMarker;
  readonly lineCount: number;
  readonly onActivate: (marker: DiagnosticOverviewMarker) => void;
}): ReactElement {
  const marker = props.marker;
  const top = markerTopPercent(marker, props.lineCount);
  const severityLabel = markerSeverityLabel(marker.severity);
  const meta = markerMeta(marker);
  return (
    <button
      type="button"
      className="keiko-editor-diagnostic-marker"
      aria-label={`${severityLabel} diagnostic on ${meta}: ${marker.message}`}
      data-severity={markerDataSeverity(marker.severity)}
      onClick={() => {
        props.onActivate(marker);
      }}
      style={
        {
          position: "absolute",
          top: `clamp(0px, ${String(top)}%, calc(100% - ${String(
            DIAGNOSTIC_OVERVIEW_MARKER_HEIGHT,
          )}px))`,
          right: 0,
          width: "100%",
          height: DIAGNOSTIC_OVERVIEW_MARKER_HEIGHT,
          borderRadius: 999,
          background: markerTone(marker.severity),
          pointerEvents: "auto",
        } satisfies CSSProperties
      }
    >
      <span className="keiko-editor-diagnostic-tooltip" aria-hidden="true">
        <span className="keiko-editor-diagnostic-tooltip-message">{marker.message}</span>
        <span className="keiko-editor-diagnostic-tooltip-meta">{meta}</span>
      </span>
    </button>
  );
}

function EditorDiagnosticOverview(props: {
  readonly markers: readonly DiagnosticOverviewMarker[];
  readonly lineCount: number;
  readonly onActivate: (marker: DiagnosticOverviewMarker) => void;
}): ReactElement | null {
  if (props.markers.length === 0) return null;
  return (
    <div
      data-testid="keiko-editor-diagnostic-overview"
      className="keiko-editor-diagnostic-overview"
      aria-label="Diagnostic overview"
      style={{
        position: "absolute",
        top: 0,
        right: 0,
        bottom: 0,
        width: DIAGNOSTIC_OVERVIEW_WIDTH,
        pointerEvents: "none",
        zIndex: "var(--z-tooltip)",
      }}
    >
      {props.markers.map((marker, index) => (
        <EditorDiagnosticMarkerButton
          key={`${String(index)}:${String(marker.severity)}:${String(marker.startLineNumber)}:${
            marker.message
          }`}
          marker={marker}
          lineCount={props.lineCount}
          onActivate={props.onActivate}
        />
      ))}
    </div>
  );
}

/** The accessible status + max-size footer beneath the editor. */
function EditorStatusFooter(props: {
  readonly status: EditorStatusViewModel;
  readonly overLimit: boolean;
  readonly maxSizeBytes: number;
}): ReactElement {
  return (
    <>
      <div
        role={props.status.role}
        aria-live={props.status.ariaLive}
        data-testid="keiko-editor-status"
      >
        {props.status.message}
      </div>
      {props.overLimit ? (
        // The accessible announcement for this state now lives in the live status region above
        // (status-text.ts's `overLimit` branch, Issue #2898/KEIKO-0259); this banner is a
        // sighted-only visual reinforcement and must not be independently exposed to assistive
        // tech, or the size-limit condition would be announced twice.
        <div data-testid="keiko-editor-limit" role="note" aria-hidden="true">
          {`File exceeds the ${String(props.maxSizeBytes)}-byte editor limit and is read-only.`}
        </div>
      ) : null}
    </>
  );
}

// Memoise the Monaco construction options + inferred language: `@monaco-editor/react` calls
// `editor.updateOptions` whenever the `options` identity changes, so a fresh object every render (on
// each cursor move or status update) would churn the editor needlessly. Provider presence toggles the
// inline-suggest and hover sinks (Issues #1200/#1201).
function useEditorConstructionOptions(
  props: KeikoCodeEditorProps,
  readOnly: boolean,
): {
  readonly options: ReturnType<typeof buildEditorOptions>;
  readonly monacoLanguage: string;
} {
  const relativePath = props.buffer.content.relativePath;
  const { ariaLabel } = props;
  const inlineCompletionEnabled = props.provideInlineCompletions !== undefined;
  const hoverEnabled = props.provideHover !== undefined;
  const codeActionsEnabled = props.provideCodeActions !== undefined;
  const signatureHelpEnabled = props.provideSignatureHelp !== undefined;
  const inlayHintsEnabled = props.provideInlayHints !== undefined;
  // Large-file degraded mode (Issue #1207, ADR-0042 D3.6). Recomputed only when the buffer size or
  // text changes; the byte check short-circuits before the bounded line scan so the derivation never
  // dominates a keystroke.
  const { sizeBytes, text } = props.buffer.content;
  const degraded = useMemo(
    () => deriveLargeFileMode({ sizeBytes, text }) === "degraded",
    [sizeBytes, text],
  );
  const options = useMemo(
    () =>
      buildEditorOptions({
        readOnly,
        ariaPath: relativePath,
        ariaLabel,
        inlineCompletionEnabled,
        hoverEnabled,
        codeActionsEnabled,
        signatureHelpEnabled,
        inlayHintsEnabled,
        degraded,
        preferences: props.editorPreferences,
      }),
    [
      readOnly,
      relativePath,
      ariaLabel,
      inlineCompletionEnabled,
      hoverEnabled,
      codeActionsEnabled,
      signatureHelpEnabled,
      inlayHintsEnabled,
      degraded,
      props.editorPreferences,
    ],
  );
  const monacoLanguage = useMemo(() => inferMonacoLanguageId(relativePath), [relativePath]);
  return { options, monacoLanguage };
}

type EditorHandlers = ReturnType<typeof useEditorHandlers>;

function useGitGutterRefresh(props: KeikoCodeEditorProps, handlers: EditorHandlers): void {
  const lastNonce = useRef(props.gitGutterRefreshNonce ?? 0);
  useEffect(() => {
    const nonce = props.gitGutterRefreshNonce ?? 0;
    if (nonce === lastNonce.current) return;
    lastNonce.current = nonce;
    handlers.refreshGitGutter();
  }, [handlers, props.gitGutterRefreshNonce]);
}

function useDebugRefresh(props: KeikoCodeEditorProps, handlers: EditorHandlers): void {
  useEffect(() => {
    handlers.refreshDebug();
  }, [handlers, props.debug]);
}

function useFormatRequest(props: KeikoCodeEditorProps, handlers: EditorHandlers): void {
  const lastNonce = useRef(props.formatRequestNonce ?? 0);
  useEffect(() => {
    const nonce = props.formatRequestNonce ?? 0;
    if (nonce === lastNonce.current) return;
    lastNonce.current = nonce;
    handlers.formatDocument();
  }, [handlers, props.formatRequestNonce]);
}

function ReadyEditorSurface(props: {
  readonly editorProps: KeikoCodeEditorProps;
  readonly monacoLanguage: string;
  readonly options: ReturnType<typeof buildEditorOptions>;
  readonly handlers: EditorHandlers;
}): ReactElement {
  const editorProps = props.editorProps;
  return (
    <Editor
      // Only the initial text of a model. Keiko's own sync is the sole writer afterwards: the
      // library's `value` write-back also wrote a render older than the last key press.
      defaultValue={editorProps.buffer.content.text}
      language={props.monacoLanguage}
      path={editorProps.fileModel.identity.uri}
      theme={`keiko-editor-${editorProps.themeVariant ?? "dark"}`}
      height={EDITOR_HEIGHT}
      // The host's workspace keys leave a marked editor alone.
      wrapperProps={CODE_EDITOR_HOST_PROPS}
      loading={<EditorLoadingBox label={props.editorProps.loadingLabel} />}
      options={props.options}
      keepCurrentModel
      // Monaco model lifecycle (Issue #2322): the editor package now keeps Monaco models outside
      // @monaco-editor/react's unmount disposal path and hands ownership to the bounded
      // editor-model-registry. `keepCurrentModel` by itself would leak; Keiko's mount hook attaches
      // the canonical URI model, stores per-pane view state, detaches on unmount, and lets the
      // registry dispose clean inactive models through deterministic LRU/byte-budget eviction.
      onChange={props.handlers.onChange}
      onMount={props.handlers.onMount}
    />
  );
}

/** Renders the ready editor, the load error box, or the loading placeholder, matching the
 * current `loadState`. */
function EditorLoadStateSurface(props: {
  readonly editorProps: KeikoCodeEditorProps;
  readonly monacoLanguage: string;
  readonly options: ReturnType<typeof buildEditorOptions>;
  readonly handlers: EditorHandlers;
}): ReactElement {
  const loadState = props.editorProps.loadState;
  if (loadState.status === "ready") {
    return (
      <ReadyEditorSurface
        editorProps={props.editorProps}
        monacoLanguage={props.monacoLanguage}
        options={props.options}
        handlers={props.handlers}
      />
    );
  }
  if (loadState.status === "error") {
    return <EditorRuntimeErrorBox message={loadState.message} />;
  }
  return <EditorLoadingBox label={props.editorProps.loadingLabel} />;
}

function EditorBody(props: {
  readonly editorProps: KeikoCodeEditorProps;
  readonly monacoLanguage: string;
  readonly options: ReturnType<typeof buildEditorOptions>;
  readonly handlers: EditorHandlers;
  readonly overviewMarkers: readonly DiagnosticOverviewMarker[];
  readonly lineCount: number;
}): ReactElement {
  return (
    <div style={{ position: "relative", flex: "1 1 auto", minHeight: 0 }}>
      <EditorLoadStateSurface
        editorProps={props.editorProps}
        monacoLanguage={props.monacoLanguage}
        options={props.options}
        handlers={props.handlers}
      />
      <EditorDiagnosticOverview
        markers={props.overviewMarkers}
        lineCount={props.lineCount}
        onActivate={props.handlers.revealDiagnosticMarker}
      />
    </div>
  );
}

function CallHierarchySurface(props: {
  readonly response: EditorCallHierarchyResponse | null;
  readonly editorProps: KeikoCodeEditorProps;
  readonly onClose: () => void;
}): ReactElement | null {
  const labels = props.editorProps.callHierarchyLabels;
  if (props.response === null || labels === undefined) return null;
  return (
    <CallHierarchyPanel
      response={props.response}
      labels={labels}
      onClose={props.onClose}
      onReveal={(location) => {
        props.editorProps.onRevealCallHierarchyLocation?.(location);
      }}
    />
  );
}

export function KeikoCodeEditor(props: KeikoCodeEditorProps): ReactElement {
  const view = computeEditorViewModel(props);
  const [overviewMarkers, setOverviewMarkers] = useState<readonly DiagnosticOverviewMarker[]>([]);
  const [callHierarchy, setCallHierarchy] = useState<EditorCallHierarchyResponse | null>(null);
  const handlers = useEditorHandlers(props, view.readOnly, setOverviewMarkers, setCallHierarchy);
  const { options, monacoLanguage } = useEditorConstructionOptions(props, view.readOnly);
  const lineCount = useMemo(
    () => countLines(props.buffer.content.text),
    [props.buffer.content.text],
  );
  useFormatRequest(props, handlers);
  useGitGutterRefresh(props, handlers);
  useDebugRefresh(props, handlers);
  useEffect(() => {
    setCallHierarchy(null);
  }, [props.fileModel.identity.uri]);

  return (
    <div
      data-testid="keiko-code-editor"
      style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%" }}
    >
      <EditorBody
        editorProps={props}
        monacoLanguage={monacoLanguage}
        options={options}
        handlers={handlers}
        overviewMarkers={overviewMarkers}
        lineCount={lineCount}
      />
      <CallHierarchySurface
        response={callHierarchy}
        editorProps={props}
        onClose={() => {
          setCallHierarchy(null);
        }}
      />
      {(props.showStatusFooter ?? true) ? (
        <EditorStatusFooter
          status={view.status}
          overLimit={view.overLimit}
          maxSizeBytes={view.maxSizeBytes}
        />
      ) : null}
    </div>
  );
}
