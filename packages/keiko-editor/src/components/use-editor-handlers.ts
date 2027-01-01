/**
 * The Monaco change/mount handlers and lifecycle refs for
 * {@link import("./KeikoCodeEditor.js").KeikoCodeEditor} (Issue #1194).
 *
 * Isolates the imperative editor wiring (controlled-change emission, mount wiring, view-state
 * preservation, unmount disposal) into small hooks so the component body stays a thin render. The
 * DOM/Monaco edges are touched only inside the returned callbacks/effect, never at module scope.
 */
import { type OnChange, type OnMount } from "@monaco-editor/react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";

import { buildSaveRequest } from "./save-state.js";
import { createTypedTextLedger, type TypedTextLedger } from "./typed-text-ledger.js";
import type { KeikoCodeEditorProps } from "./types.js";
import { applyViewState, captureViewState } from "./view-state.js";
import {
  reapplyEditorTheme,
  wireEditorOnMount,
  type MountEditor,
  type MountMonaco,
  type WireEditorCommands,
  type WireEditorCodeActions,
  type WireEditorCompletion,
  type WireEditorDefinition,
  type WireEditorDiagnostics,
  type WireEditorFormatting,
  type WireEditorHover,
  type WireEditorInlineCompletion,
  type WireEditorInlayHints,
  type WireEditorCallHierarchy,
  type WireEditorReferences,
  type WireEditorSignatureHelp,
  type WireEditorSymbols,
  type WireEditorGitGutter,
  type WireEditorBlame,
  type WireEditorConflicts,
  type WireEditorDebug,
  type WireEditorOnMountArgs,
  type EditorDebugBridge,
} from "./on-mount.js";
import type { EditorGitGutterBridge, EditorGitGutterChanges } from "./git-gutter-bridge.js";
import type { SourceBreakpoint } from "@oscharko-dev/keiko-contracts";
import type { EditorCallHierarchyResponse } from "./call-hierarchy-bridge.js";
import type { EditorInlayHintsResponse } from "./inlay-hints-bridge.js";
import type { EditorLanguageIntelligenceReporter } from "./language-intelligence.js";
import type { EditorDebugValueSnapshot } from "./debug-value-inlay-resolver.js";
import type {
  EditorCodeActionsResponse,
  EditorCompletionResponse,
  EditorDefinitionResponse,
  EditorDiagnosticsResponse,
  EditorFormattingResponse,
  EditorHoverResponse,
  EditorInlineCompletionResponse,
  EditorLanguageId,
  EditorReferencesResponse,
  EditorSignatureHelpResponse,
  EditorSymbolsResponse,
  EditorChangeOrigin,
} from "../index.js";
import {
  createEditorRequestId,
  DEFAULT_COMPLETION_CONTEXT_BUDGET_BYTES,
  DEFAULT_COMPLETION_TRIGGER_CHARACTERS,
  editorRangeToMonaco,
  type MonacoRange,
} from "./completion-bridge.js";
import { MONACO_BUILTIN_ACTION_IDS } from "./command-actions.js";
import {
  DEFAULT_INLINE_COMPLETION_CONTEXT_BUDGET_BYTES,
  DEFAULT_INLINE_COMPLETION_DEBOUNCE_MS,
} from "./inline-completion-bridge.js";
import {
  DEFAULT_DIAGNOSTICS_DEBOUNCE_MS,
  type DiagnosticOverviewMarker,
} from "./diagnostics-bridge.js";
import {
  createInlineCompletionTelemetry,
  type InlineCompletionTelemetry,
} from "./inline-completion-telemetry.js";
import { deriveLargeFileMode } from "./large-file-mode.js";
import {
  needsLineMap,
  matchesModelText,
  preserveLineBreaks,
  attachRetainedEditorModel,
  EditorModelOwnershipError,
  updateRetainedEditorModelProtection,
  writeModelTextWithLineEnding,
  writeRetainedEditorModelValue,
  type EditorModelProtection,
  type RetainedEditorModelAttachment,
  type RetainedEditorModel,
  type RetainedEditorModelEditor,
  type RetainedEditorModelNamespace,
} from "./editor-model-registry.js";
import { HOST_EDIT_IGNORED_NOTICE, MODEL_OWNERSHIP_CHANGED_NOTICE } from "./runtime-notice.js";

export interface EditorHandlers {
  readonly onChange: OnChange;
  readonly onMount: OnMount;
  readonly formatDocument: () => void;
  readonly revealDiagnosticMarker: (marker: DiagnosticOverviewMarker) => void;
  readonly refreshGitGutter: () => void;
  readonly refreshDebug: () => void;
}

// A single module-scope UTF-8 encoder shared across every change event. `TextEncoder` is stateless
// between `encode` calls, so one instance is safe to reuse; constructing a fresh encoder per
// keystroke (as the previous code did) allocated a throwaway object on every hot-path change. The
// host owns its own `UTF8_ENCODER`; this is the package-side equivalent so the controlled editor
// never allocates an encoder per change.
const CHANGE_UTF8_ENCODER = new TextEncoder();

type OverviewMarkersHandler = (markers: readonly DiagnosticOverviewMarker[]) => void;
type CallHierarchyResultHandler = (response: EditorCallHierarchyResponse) => void;

interface ProgrammaticEditorChange {
  readonly text: string;
  readonly bufferText?: string;
  readonly origin?: EditorChangeOrigin;
  readonly suppress?: boolean;
}

type ProgrammaticEditorChangeRef = RefObject<ProgrammaticEditorChange | null>;

function consumeProgrammaticChange(
  value: string,
  programmaticChangeRef: ProgrammaticEditorChangeRef | undefined,
): ProgrammaticEditorChange | null {
  const programmatic = programmaticChangeRef?.current;
  if (programmatic?.text !== value) return null;
  if (programmaticChangeRef !== undefined) programmaticChangeRef.current = null;
  return programmatic;
}

interface EditorRefs {
  readonly editorRef: RefObject<MountEditor | null>;
  readonly monacoRef: RefObject<MountMonaco | null>;
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly viewStateRef: RefObject<unknown>;
  readonly disposeRef: RefObject<(() => void) | null>;
  readonly modelAttachmentRef: RefObject<RetainedEditorModelAttachment | null>;
  readonly revealDecorationIdsRef: RefObject<string[]>;
  readonly revealTimeoutRef: RefObject<number | null>;
  readonly gitGutterBridgeRef: RefObject<EditorGitGutterBridge | null>;
  readonly debugBridgeRef: RefObject<EditorDebugBridge | null>;
}

function useEditorRefs(): EditorRefs {
  const editorRef = useRef<MountEditor | null>(null);
  const monacoRef = useRef<MountMonaco | null>(null);
  const containerRef = useRef<HTMLElement | null>(null);
  const viewStateRef = useRef<unknown>(null);
  const disposeRef = useRef<(() => void) | null>(null);
  const modelAttachmentRef = useRef<RetainedEditorModelAttachment | null>(null);
  const revealDecorationIdsRef = useRef<string[]>([]);
  const revealTimeoutRef = useRef<number | null>(null);
  const gitGutterBridgeRef = useRef<EditorGitGutterBridge | null>(null);
  const debugBridgeRef = useRef<EditorDebugBridge | null>(null);
  return useMemo(
    () => ({
      editorRef,
      monacoRef,
      containerRef,
      viewStateRef,
      disposeRef,
      modelAttachmentRef,
      revealDecorationIdsRef,
      revealTimeoutRef,
      gitGutterBridgeRef,
      debugBridgeRef,
    }),
    [
      editorRef,
      monacoRef,
      containerRef,
      viewStateRef,
      disposeRef,
      modelAttachmentRef,
      revealDecorationIdsRef,
      revealTimeoutRef,
      gitGutterBridgeRef,
      debugBridgeRef,
    ],
  );
}

function clearRevealDecoration(refs: EditorRefs): void {
  if (refs.revealTimeoutRef.current !== null) {
    window.clearTimeout(refs.revealTimeoutRef.current);
    refs.revealTimeoutRef.current = null;
  }
  const editor = refs.editorRef.current;
  if (editor === null || refs.revealDecorationIdsRef.current.length === 0) return;
  refs.revealDecorationIdsRef.current = editor.deltaDecorations(
    refs.revealDecorationIdsRef.current,
    [],
  );
}

function applyRevealRequest(
  refs: EditorRefs,
  revealRequest: KeikoCodeEditorProps["revealRequest"],
): void {
  const editor = refs.editorRef.current;
  if (editor === null || revealRequest === undefined) return;
  const monacoRange = editorRangeToMonaco(revealRequest.range);
  const startLineNumber = Math.max(1, monacoRange.startLineNumber);
  const safeRange = {
    startLineNumber,
    startColumn: 1,
    endLineNumber: Math.max(startLineNumber, monacoRange.endLineNumber),
    endColumn: Math.max(1, monacoRange.endColumn),
  };
  clearRevealDecoration(refs);
  editor.focus();
  editor.setSelection(safeRange);
  // Keep the whole-line highlight, but place the cursor at the actual symbol/reference column so
  // cursor-derived breadcrumbs can resolve an indented nested symbol instead of only its parent.
  editor.setPosition({
    lineNumber: safeRange.startLineNumber,
    column: Math.max(1, monacoRange.startColumn),
  });
  editor.revealRangeInCenterIfOutsideViewport(safeRange);
  refs.revealDecorationIdsRef.current = editor.deltaDecorations(
    [],
    [
      {
        range: safeRange,
        options: {
          isWholeLine: true,
          className: "keiko-editor-reference-target",
        },
      },
    ],
  );
  refs.revealTimeoutRef.current = window.setTimeout(() => {
    clearRevealDecoration(refs);
  }, 2400);
}

function revealDiagnosticMarker(refs: EditorRefs, marker: DiagnosticOverviewMarker): void {
  const editor = refs.editorRef.current;
  if (editor === null) return;
  const startLineNumber = Math.max(1, marker.startLineNumber);
  const startColumn = Math.max(1, marker.startColumn);
  const endLineNumber = Math.max(startLineNumber, marker.endLineNumber);
  const endColumn = Math.max(startColumn + 1, marker.endColumn);
  const range = { startLineNumber, startColumn, endLineNumber, endColumn };
  editor.focus();
  editor.setSelection(range);
  editor.setPosition({ lineNumber: startLineNumber, column: startColumn });
  editor.revealRangeInCenterIfOutsideViewport(range);
}

function useSaveEmitter(
  props: KeikoCodeEditorProps,
  editorRef: RefObject<MountEditor | null>,
  readOnly: boolean,
  typed: TypedTextLedger,
): () => void {
  // The save command is registered into Monaco ONCE at mount: `@monaco-editor/react` captures the
  // `onMount` prop into a ref at first render and never re-reads a later identity. A plain closure
  // over `props` would therefore persist the mount-time text and silently discard every later edit.
  // Read the live values from a render-updated ref so Cmd/Ctrl+S always saves the current buffer.
  const latest = useRef({ props, readOnly });
  latest.current = { props, readOnly };
  return useCallback((): void => {
    const { props: current, readOnly: currentReadOnly } = latest.current;
    if (editorRef.current === null || currentReadOnly) {
      return;
    }
    current.onSaveRequested(
      buildSaveRequest(
        current.fileModel.identity,
        // The last key press may not have reached the buffer yet (see TypedTextLedger).
        typed.newest() ?? current.buffer.content.text,
        current.buffer.content.relativePath,
        current.fileModel.savedVersion,
      ),
    );
  }, [editorRef, typed]);
}

// A second keystroke can arrive before the first host render.
function pendingText(
  typed: TypedTextLedger | undefined,
  bufferText: string | undefined,
): string | undefined {
  return typed?.newest() ?? bufferText;
}

interface MixedLineHistory {
  initial?: string;
  beforeJoin?: string;
}

// Monaco normalizes even the text it reinserts on undo. Keep at most two
// buffers per open editor, independently of the number of keystrokes.
function editBufferValue(
  previous: string | undefined,
  value: string,
  event: Parameters<OnChange>[1] | undefined,
  history: MixedLineHistory,
): string {
  if (previous === undefined || event === undefined) return value;
  if (event.isUndoing || event.isRedoing) {
    const remembered = [history.beforeJoin, history.initial].find(
      (candidate) => candidate !== undefined && matchesModelText(value, candidate),
    );
    if (remembered !== undefined) return remembered;
  }
  if (!needsLineMap(previous)) return value;
  if (event.changes.some((change) => change.range.startLineNumber !== change.range.endLineNumber)) {
    history.initial ??= previous;
    history.beforeJoin = previous;
  }
  return preserveLineBreaks(previous, value, event.changes);
}

// Exported for the per-keystroke allocation regression test (GEN-PERF-EDITOR-005): the hot-path
// change handler must reuse the module-scope encoder and never construct a fresh `TextEncoder` per
// change. Not part of the public package surface.
export function useChangeHandler(
  onContentChange: KeikoCodeEditorProps["onContentChange"],
  readOnly: boolean,
  programmaticChangeRef?: ProgrammaticEditorChangeRef,
  typed?: TypedTextLedger,
  bufferText?: string,
  documentUri?: string,
): OnChange {
  const undo = useRef<MixedLineHistory>({});
  useEffect(() => {
    undo.current = {};
  }, [documentUri]);
  return useCallback<OnChange>(
    (value, event): void => {
      if (value === undefined || readOnly) {
        return;
      }
      const programmatic = consumeProgrammaticChange(value, programmaticChangeRef);
      if (programmatic?.suppress === true) return;
      const origin = programmatic?.origin ?? "human";
      const text =
        programmatic === null
          ? editBufferValue(pendingText(typed, bufferText), value, event, undo.current)
          : (programmatic.bufferText ?? value);
      typed?.report(text);
      onContentChange({ text, sizeBytes: CHANGE_UTF8_ENCODER.encode(text).length }, origin);
    },
    [readOnly, onContentChange, programmaticChangeRef, typed, bufferText],
  );
}

function wholeModelRange(editor: MountEditor): MonacoRange | null {
  const model = editor.getModel?.();
  if (model === undefined || model === null) return null;
  const lineCount = model.getLineCount();
  return {
    startLineNumber: 1,
    startColumn: 1,
    endLineNumber: lineCount,
    endColumn: model.getLineMaxColumn(lineCount),
  };
}

function emitHostEditFallback(
  request: NonNullable<KeikoCodeEditorProps["hostEditRequest"]>,
  onContentChange: KeikoCodeEditorProps["onContentChange"],
): void {
  onContentChange(
    { text: request.text, sizeBytes: CHANGE_UTF8_ENCODER.encode(request.text).length },
    request.origin,
  );
}

// The controlled value sync may have already written this exact text (the host updates its
// buffer state and the host-edit request in the same commit). Re-executing a whole-model
// replacement with identical text would push a second, empty undo stop — a keyboard undo
// would then appear to do nothing before restoring the pre-edit buffer (#1394 pin).
function modelAlreadyHoldsHostEdit(
  editor: NonNullable<EditorRefs["editorRef"]["current"]>,
  text: string,
): boolean {
  return matchesModelText(editor.getModel?.()?.getValue(), text);
}

function applyHostEditRequest(
  request: NonNullable<KeikoCodeEditorProps["hostEditRequest"]>,
  refs: EditorRefs,
  handlers: Pick<KeikoCodeEditorProps, "onContentChange" | "onLineEndingAdopted">,
  programmaticChangeRef: ProgrammaticEditorChangeRef,
): void {
  const { onContentChange, onLineEndingAdopted } = handlers;
  const editor = refs.editorRef.current;
  const range = editor === null ? null : wholeModelRange(editor);
  if (editor?.executeEdits === undefined || range === null) {
    emitHostEditFallback(request, onContentChange);
    return;
  }
  if (modelAlreadyHoldsHostEdit(editor, request.text)) return;
  editor.pushUndoStop?.();
  const applied = writeModelTextWithLineEnding(
    editor.getModel?.(),
    request.text,
    (value, final) => {
      programmaticChangeRef.current = final
        ? { text: value, bufferText: request.text, origin: request.origin }
        : { text: value, suppress: true };
    },
    () => editor.executeEdits?.("keiko.host-edit", [{ range, text: request.text }]) ?? false,
    (lineEnding) => onLineEndingAdopted?.(lineEnding, "host-edit"),
  );
  editor.pushUndoStop?.();
  if (!applied) {
    programmaticChangeRef.current = null;
    emitHostEditFallback(request, onContentChange);
  }
}

function useHostEditRequest(
  props: KeikoCodeEditorProps,
  refs: EditorRefs,
  programmaticChangeRef: ProgrammaticEditorChangeRef,
  readOnly: boolean,
): void {
  const handledRequestIdRef = useRef<string | null>(null);
  useEffect(() => {
    const request = props.hostEditRequest;
    if (request === undefined || handledRequestIdRef.current === request.id) return;
    if (readOnly) {
      handledRequestIdRef.current = request.id;
      props.onRuntimeError?.(HOST_EDIT_IGNORED_NOTICE);
      return;
    }
    // Monaco's onMount resolves through @monaco-editor/react's async loader, not same-tick, so a
    // single retry is not enough (KEIKO-0033) -- poll every frame, mirroring
    // useControlledModelValueSync's syncWhenMounted, until the editor actually mounts.
    let frame: number | null = null;
    let cancelled = false;
    const applyIfMounted = (): boolean => {
      if (refs.editorRef.current === null) return false;
      if (handledRequestIdRef.current === request.id) return true;
      handledRequestIdRef.current = request.id;
      applyHostEditRequest(
        request,
        refs,
        { onContentChange: props.onContentChange, onLineEndingAdopted: props.onLineEndingAdopted },
        programmaticChangeRef,
      );
      return true;
    };
    const pollUntilMounted = (): void => {
      if (cancelled || applyIfMounted()) return;
      frame = window.requestAnimationFrame(pollUntilMounted);
    };
    pollUntilMounted();
    return (): void => {
      cancelled = true;
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [
    programmaticChangeRef,
    props.hostEditRequest,
    props.onContentChange,
    props.onLineEndingAdopted,
    props.onRuntimeError,
    readOnly,
    refs,
  ]);
}

// The text of the host-edit request that currently owns the model transition, or undefined when
// no request owns it. A request owns the transition from the commit that posts it until the host
// buffer has reconciled once (`expected === request.text`); a handled one-shot request may
// legitimately stay in props afterwards, so ownership must expire with the transition rather
// than persist for the request's lifetime (#3071 review).
function owningHostEditText(
  reconciledIdRef: RefObject<string | null>,
  hostEdit: KeikoCodeEditorProps["hostEditRequest"],
  expected: string,
): string | undefined {
  if (hostEdit === undefined) return undefined;
  if (expected === hostEdit.text) reconciledIdRef.current = hostEdit.id;
  return reconciledIdRef.current === hostEdit.id ? undefined : hostEdit.text;
}

// Same-document programmatic updates (an agent-applied edit, a format result, a restore) must stay
// on the browser undo stack (#1394 pin); document switches never pass through here — they rebuild
// the model via the file identity key. Every model value the write produces is announced as this
// sync's own change, so a line-ending adoption is never read as a human edit (#4123).
function writeControlledModelValue(
  model: NonNullable<ReturnType<NonNullable<MountEditor["getModel"]>>>,
  syncChange: ProgrammaticEditorChange,
  programmaticChangeRef: ProgrammaticEditorChangeRef,
  onLineEndingAdopted: KeikoCodeEditorProps["onLineEndingAdopted"],
): void {
  let announced: ProgrammaticEditorChange | null = null;
  writeRetainedEditorModelValue(
    model,
    syncChange.text,
    (value) => {
      announced = { ...syncChange, text: value };
      programmaticChangeRef.current = announced;
    },
    (lineEnding) => onLineEndingAdopted?.(lineEnding, "buffer-sync"),
  );
  queueMicrotask(() => {
    if (programmaticChangeRef.current === announced) programmaticChangeRef.current = null;
  });
}

interface ControlledModelSync {
  readonly syncChange: ProgrammaticEditorChange;
  readonly ownedText: string | undefined;
  readonly typed: TypedTextLedger;
  readonly programmaticChangeRef: ProgrammaticEditorChangeRef;
  readonly onLineEndingAdopted: KeikoCodeEditorProps["onLineEndingAdopted"];
}

function syncControlledModel(
  model: NonNullable<ReturnType<NonNullable<MountEditor["getModel"]>>>,
  sync: ControlledModelSync,
): void {
  const expected = sync.syncChange.text;
  if (matchesModelText(model.getValue(), expected) || model.setValue === undefined) {
    sync.typed.settle(expected);
    return;
  }
  // The person is ahead of this render; writing it back would erase what they just typed.
  if (sync.typed.isBehind(expected)) return;
  // A host-edit request that has just written the model owns this transition; the host's
  // buffer state (`expected`) catches up on its own commit. Writing the stale `expected`
  // back now would put a new → old → new pair on the undo stack, so the second keyboard
  // undo would return to the host-edit text instead of moving further back (#3071 review).
  if (sync.ownedText !== undefined && matchesModelText(model.getValue(), sync.ownedText)) return;
  sync.typed.settle(expected);
  writeControlledModelValue(
    model,
    sync.syncChange,
    sync.programmaticChangeRef,
    sync.onLineEndingAdopted,
  );
}

// Reports belong to one document, and none is left once the model and the buffer agree again, also
// when two key presses cancelled out before the host rendered either.
function useTypedTextSettlement(
  props: KeikoCodeEditorProps,
  refs: EditorRefs,
  typed: TypedTextLedger,
): void {
  useEffect(() => {
    typed.reset();
  }, [props.fileModel.identity.uri, typed]);
  useEffect(() => {
    const expected = props.buffer.content.text;
    if (matchesModelText(refs.editorRef.current?.getModel?.()?.getValue(), expected))
      typed.settle(expected);
  });
}

function forMountedModel(syncIfMounted: () => boolean): () => void {
  let frame: number | null = null;
  let cancelled = false;
  const syncWhenMounted = (): void => {
    if (cancelled || syncIfMounted()) return;
    frame = window.requestAnimationFrame(syncWhenMounted);
  };
  syncWhenMounted();
  return (): void => {
    cancelled = true;
    if (frame !== null) window.cancelAnimationFrame(frame);
  };
}

function useControlledModelValueSync(
  props: KeikoCodeEditorProps,
  refs: EditorRefs,
  programmaticChangeRef: ProgrammaticEditorChangeRef,
  typed: TypedTextLedger,
): void {
  const reconciledHostEditIdRef = useRef<string | null>(null);
  const session = JSON.stringify([modelRootKey(props), props.fileModel.identity.uri]);

  const synchronize = useCallback((): (() => void) => {
    const expected = props.buffer.content.text;
    const ownedText = owningHostEditText(reconciledHostEditIdRef, props.hostEditRequest, expected);
    const syncChange: ProgrammaticEditorChange =
      props.fileModel.lastChangeOrigin === null
        ? { text: expected, suppress: true }
        : { text: expected, origin: props.fileModel.lastChangeOrigin, suppress: true };
    return forMountedModel((): boolean => {
      const model = refs.editorRef.current?.getModel?.();
      if (model === undefined || model === null) return false;
      syncControlledModel(model, {
        syncChange,
        ownedText,
        typed,
        programmaticChangeRef,
        onLineEndingAdopted: props.onLineEndingAdopted,
      });
      return true;
    });
  }, [
    programmaticChangeRef,
    props.buffer.content.text,
    props.fileModel.identity.uri,
    props.fileModel.lastChangeOrigin,
    props.hostEditRequest?.id,
    props.hostEditRequest?.text,
    props.onLineEndingAdopted,
    refs,
    typed,
  ]);
  useAttachedBufferSync(session, synchronize);
}

// Apply a recovered buffer before paint in the same model. Wait until the
// registry swaps models and clears pending typing when the file changes.
function useAttachedBufferSync(session: string, synchronize: () => () => void): void {
  const attached = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (attached.current === session) return synchronize();
    return undefined;
  }, [session, synchronize]);
  useEffect(() => {
    if (attached.current === session) return undefined;
    attached.current = session;
    return synchronize();
  }, [session, synchronize]);
}

// Builds the completion wiring from the live props ref so a resolver swap (e.g. the host opening a
// different file in the same editor mount, #1196) is always honoured — `@monaco-editor/react`
// captures `onMount` once, so the registered provider must read the latest resolver, not a
// mount-time closure. Returns undefined when the host supplies no resolver, so no provider is
// registered (no silent or placeholder completion affordance).
function buildCompletionWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorCompletion | undefined {
  if (latestProps.current.provideCompletions === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorCompletionResponse> => {
      const live = latestProps.current.provideCompletions;
      return live === undefined
        ? Promise.reject(new Error("completion resolver unavailable"))
        : live(query, signal);
    },
    triggerCharacters:
      latestProps.current.completionTriggerCharacters ?? DEFAULT_COMPLETION_TRIGGER_CHARACTERS,
    contextBudgetBytes: DEFAULT_COMPLETION_CONTEXT_BUDGET_BYTES,
    streamId,
    newRequestId: createEditorRequestId,
  };
}

// Builds the inline-completion (ghost-text) wiring from the live props ref (Issue #1200), mirroring
// `buildCompletionWiring`. Returns undefined when the host supplies no inline resolver, so no inline
// provider is registered. The telemetry accumulator is created once per mount and forwards each
// content-free snapshot to the live `onInlineCompletionTelemetry` prop.
function buildInlineCompletionWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
  telemetry: InlineCompletionTelemetry,
): WireEditorInlineCompletion | undefined {
  if (latestProps.current.provideInlineCompletions === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorInlineCompletionResponse> => {
      const live = latestProps.current.provideInlineCompletions;
      return live === undefined
        ? Promise.reject(new Error("inline completion resolver unavailable"))
        : live(query, signal);
    },
    contextBudgetBytes: DEFAULT_INLINE_COMPLETION_CONTEXT_BUDGET_BYTES,
    streamId,
    newRequestId: createEditorRequestId,
    debounceDelayMs:
      latestProps.current.inlineCompletionDebounceMs ?? DEFAULT_INLINE_COMPLETION_DEBOUNCE_MS,
    telemetry,
  };
}

// Builds the diagnostics wiring from the live props ref (Issue #1201), mirroring the completion
// builders. Returns undefined when the host supplies no diagnostics resolver, so no markers run.
function buildDiagnosticsWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
  onOverviewMarkers: OverviewMarkersHandler | undefined,
): WireEditorDiagnostics | undefined {
  if (latestProps.current.provideDiagnostics === undefined) {
    return undefined;
  }
  return {
    resolve: (query, signal): Promise<EditorDiagnosticsResponse> => {
      const live = latestProps.current.provideDiagnostics;
      return live === undefined
        ? Promise.reject(new Error("diagnostics resolver unavailable"))
        : live(query, signal);
    },
    debounceMs: latestProps.current.diagnosticsDebounceMs ?? DEFAULT_DIAGNOSTICS_DEBOUNCE_MS,
    streamId,
    newRequestId: createEditorRequestId,
    // Read the live observer at call time so a later `onDiagnosticsSummary` identity is honoured
    // without re-registering the bridge (the diagnostics provider registers once at mount).
    onSummary: (summary): void => {
      latestProps.current.onDiagnosticsSummary?.(summary);
    },
    onDiagnostics: (diagnostics): void => {
      latestProps.current.onDiagnostics?.(diagnostics);
    },
    ...(onOverviewMarkers === undefined ? {} : { onOverviewMarkers }),
  };
}

// Builds the host command-action wiring (Issue #1205). Returns undefined when the host offers no
// command handler, so no Keiko action is registered into Monaco's palette. Each run reads the live
// prop so a handler swap (e.g. the host opening a different file) is honoured.
function buildCommandsWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
): WireEditorCommands | undefined {
  if (latestProps.current.onRenameSymbol === undefined) return undefined;
  return {
    renameSymbol: (): void => {
      latestProps.current.onRenameSymbol?.();
    },
  };
}

function isCurrentDocument(
  latestProps: RefObject<KeikoCodeEditorProps>,
): (documentUri: string) => boolean {
  return (documentUri): boolean => latestProps.current.fileModel.identity.uri === documentUri;
}

// ONE reporter identity for every bridge, reading the live prop at call time so a host that swaps its
// observer is honoured without re-registering fourteen Monaco providers. Returns undefined when the
// host wires no observer, so the bridges skip reporting entirely.
function buildLanguageIntelligenceReporter(
  latestProps: RefObject<KeikoCodeEditorProps>,
): EditorLanguageIntelligenceReporter | undefined {
  if (latestProps.current.onLanguageIntelligence === undefined) {
    return undefined;
  }
  return (event): void => {
    latestProps.current.onLanguageIntelligence?.(event);
  };
}

// Builds the hover wiring from the live props ref (Issue #1201). Returns undefined when the host
// supplies no hover resolver, so no hover provider is registered.
function buildHoverWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorHover | undefined {
  if (latestProps.current.provideHover === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorHoverResponse> => {
      const live = latestProps.current.provideHover;
      return live === undefined
        ? Promise.reject(new Error("hover resolver unavailable"))
        : live(query, signal);
    },
    streamId,
    newRequestId: createEditorRequestId,
  };
}

// Builds the document-symbol wiring from the live props ref (Issue #1201). Returns undefined when the
// host supplies no symbols resolver, so no symbol provider is registered.
function buildSymbolsWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorSymbols | undefined {
  if (latestProps.current.provideSymbols === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorSymbolsResponse> => {
      const live = latestProps.current.provideSymbols;
      return live === undefined
        ? Promise.reject(new Error("symbols resolver unavailable"))
        : live(query, signal);
    },
    streamId,
    newRequestId: createEditorRequestId,
  };
}

// Builds the document-formatting wiring from the live props ref (Issue #1201). Returns undefined when
// the host supplies no formatting resolver, so no formatting provider is registered.
function buildFormattingWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorFormatting | undefined {
  if (latestProps.current.provideFormatting === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorFormattingResponse> => {
      const live = latestProps.current.provideFormatting;
      return live === undefined
        ? Promise.reject(new Error("formatting resolver unavailable"))
        : live(query, signal);
    },
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildDefinitionWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorDefinition | undefined {
  if (latestProps.current.provideDefinition === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorDefinitionResponse> => {
      const live = latestProps.current.provideDefinition;
      return live === undefined
        ? Promise.reject(new Error("definition resolver unavailable"))
        : live(query, signal);
    },
    uriForPath: latestProps.current.uriForPath,
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildTypeDefinitionWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorDefinition | undefined {
  if (latestProps.current.provideTypeDefinition === undefined) return undefined;
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorDefinitionResponse> => {
      const live = latestProps.current.provideTypeDefinition;
      return live === undefined
        ? Promise.reject(new Error("type-definition resolver unavailable"))
        : live(query, signal);
    },
    uriForPath: latestProps.current.uriForPath,
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildImplementationWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorDefinition | undefined {
  if (latestProps.current.provideImplementation === undefined) return undefined;
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorDefinitionResponse> => {
      const live = latestProps.current.provideImplementation;
      return live === undefined
        ? Promise.reject(new Error("implementation resolver unavailable"))
        : live(query, signal);
    },
    uriForPath: latestProps.current.uriForPath,
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildInlayHintsWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorInlayHints | undefined {
  if (latestProps.current.provideInlayHints === undefined) return undefined;
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorInlayHintsResponse> => {
      const live = latestProps.current.provideInlayHints;
      return live === undefined
        ? Promise.reject(new Error("inlay-hints resolver unavailable"))
        : live(query, signal);
    },
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildCallHierarchyWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
  onResult: CallHierarchyResultHandler | undefined,
): WireEditorCallHierarchy | undefined {
  const labels = latestProps.current.callHierarchyLabels;
  if (
    latestProps.current.provideCallHierarchy === undefined ||
    labels === undefined ||
    onResult === undefined
  )
    return undefined;
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorCallHierarchyResponse> => {
      const live = latestProps.current.provideCallHierarchy;
      return live === undefined
        ? Promise.reject(new Error("call-hierarchy resolver unavailable"))
        : live(query, signal);
    },
    documentLanguage: (): EditorLanguageId => latestProps.current.fileModel.identity.language,
    streamId,
    newRequestId: createEditorRequestId,
    labels: { command: labels.command },
    onResult,
  };
}

function buildReferencesWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorReferences | undefined {
  if (latestProps.current.provideReferences === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorReferencesResponse> => {
      const live = latestProps.current.provideReferences;
      return live === undefined
        ? Promise.reject(new Error("references resolver unavailable"))
        : live(query, signal);
    },
    uriForPath: latestProps.current.uriForPath,
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildCodeActionsWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorCodeActions | undefined {
  if (latestProps.current.provideCodeActions === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorCodeActionsResponse> => {
      const live = latestProps.current.provideCodeActions;
      return live === undefined
        ? Promise.reject(new Error("code-action resolver unavailable"))
        : live(query, signal);
    },
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildSignatureHelpWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
  streamId: string,
): WireEditorSignatureHelp | undefined {
  if (latestProps.current.provideSignatureHelp === undefined) {
    return undefined;
  }
  return {
    isCurrentDocument: isCurrentDocument(latestProps),
    resolve: (query, signal): Promise<EditorSignatureHelpResponse> => {
      const live = latestProps.current.provideSignatureHelp;
      return live === undefined
        ? Promise.reject(new Error("signature-help resolver unavailable"))
        : live(query, signal);
    },
    streamId,
    newRequestId: createEditorRequestId,
  };
}

function buildGitGutterWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
): WireEditorGitGutter | undefined {
  const gutter = latestProps.current.editorGitGutter;
  if (gutter === undefined) return undefined;
  const content = latestProps.current.buffer.content;
  const degraded =
    deriveLargeFileMode({ sizeBytes: content.sizeBytes, text: content.text }) === "degraded";
  return {
    degraded,
    labels: gutter.labels,
    onPeek: (peek): void => latestProps.current.editorGitGutter?.onPeek(peek),
    // KEIKO-0897: the git-gutter resolver now carries an AbortSignal so the bridge can cancel
    // a stale request. Forward the signal to the host implementation; the fallback branch has
    // nothing to cancel so it ignores the signal.
    resolve: (signal: AbortSignal): Promise<EditorGitGutterChanges> => {
      const live = latestProps.current.editorGitGutter;
      return live === undefined
        ? Promise.resolve({ staged: [], unstaged: [] })
        : live.resolve(signal);
    },
    onError: (message) => latestProps.current.onRuntimeError?.(message),
  };
}

function buildBlameWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
): WireEditorBlame | undefined {
  const blame = latestProps.current.editorBlame;
  if (blame === undefined) return undefined;
  const content = latestProps.current.buffer.content;
  return {
    ...blame,
    degraded:
      deriveLargeFileMode({ sizeBytes: content.sizeBytes, text: content.text }) === "degraded",
    dirty: () => latestProps.current.fileModel.dirty,
    resolve: (signal, retry) =>
      latestProps.current.editorBlame?.resolve(signal, retry) ??
      Promise.reject(new Error("Blame unavailable")),
    onCommit: (hash) => latestProps.current.editorBlame?.onCommit(hash),
    onError: (message) => latestProps.current.onRuntimeError?.(message),
  };
}

function buildConflictWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
): WireEditorConflicts | undefined {
  const conflicts = latestProps.current.editorConflicts;
  if (conflicts === undefined) return undefined;
  const content = latestProps.current.buffer.content;
  return {
    degraded:
      deriveLargeFileMode({ sizeBytes: content.sizeBytes, text: content.text }) === "degraded",
    labels: conflicts.labels,
    onChange: (count, truncated): void =>
      latestProps.current.editorConflicts?.onChange(count, truncated),
    onStale: (): void => latestProps.current.editorConflicts?.onStale?.(),
  };
}

function buildDebugWiring(
  latestProps: RefObject<KeikoCodeEditorProps>,
): WireEditorDebug | undefined {
  const debug = latestProps.current.debug;
  if (debug === undefined) return undefined;
  return {
    gutter: {
      ...debug.gutter,
      resolveBreakpoints: (): readonly SourceBreakpoint[] =>
        latestProps.current.debug?.gutter.resolveBreakpoints() ?? [],
      resolvePausedLine: (): number | undefined => latestProps.current.debug?.gutter.pausedLine,
      onToggleBreakpoint: (line): void =>
        latestProps.current.debug?.gutter.onToggleBreakpoint(line),
      onToggleConditionalBreakpoint: (line): void =>
        latestProps.current.debug?.gutter.onToggleConditionalBreakpoint(line),
      onEditLogpoint: (line): void => latestProps.current.debug?.gutter.onEditLogpoint(line),
      onToggleBreakpointEnabled: (breakpoint): void =>
        latestProps.current.debug?.gutter.onToggleBreakpointEnabled(breakpoint),
      onOpenContextMenu: (context): void =>
        latestProps.current.debug?.gutter.onOpenContextMenu(context),
    },
    commands: {
      labels: debug.commands.labels,
      isAvailable: (action): boolean =>
        latestProps.current.debug?.commands.isAvailable?.(action) ?? true,
      continue: (): void => latestProps.current.debug?.commands.continue(),
      pause: (): void => latestProps.current.debug?.commands.pause(),
      stepOver: (): void => latestProps.current.debug?.commands.stepOver(),
      stepInto: (): void => latestProps.current.debug?.commands.stepInto(),
      stepOut: (): void => latestProps.current.debug?.commands.stepOut(),
      stop: (): void => latestProps.current.debug?.commands.stop(),
    },
    resolvePausedValues: (documentUri: string): EditorDebugValueSnapshot =>
      latestProps.current.debug?.resolvePausedValues?.(documentUri) ?? {
        paused: false,
        pauseGeneration: 0,
        documentUri,
        values: [],
      },
  };
}

function captureGitGutterBridge(refs: EditorRefs): (bridge: EditorGitGutterBridge | null) => void {
  return (bridge): void => {
    refs.gitGutterBridgeRef.current = bridge;
  };
}

function captureDebugBridge(refs: EditorRefs): (bridge: EditorDebugBridge | null) => void {
  return (bridge): void => {
    refs.debugBridgeRef.current = bridge;
  };
}

function availabilityBit(value: unknown): string {
  return value === undefined ? "0" : "1";
}

function runtimeWiringAvailabilityKey(props: KeikoCodeEditorProps): string {
  const availability = [
    props.provideCompletions,
    props.provideInlineCompletions,
    props.provideDiagnostics,
    props.provideHover,
    props.provideSymbols,
    props.provideFormatting,
    props.provideDefinition,
    props.provideTypeDefinition,
    props.provideImplementation,
    props.provideCallHierarchy,
    props.provideInlayHints,
    props.semanticTokens,
    props.provideReferences,
    props.provideCodeActions,
    props.provideSignatureHelp,
    props.onRenameSymbol,
    props.editorGitGutter,
    props.editorBlame,
    props.editorConflicts,
    props.debug,
    deriveLargeFileMode({
      sizeBytes: props.buffer.content.sizeBytes,
      text: props.buffer.content.text,
    }),
  ]
    .map(availabilityBit)
    .join("");
  return `${availability}:${String(props.semanticTokens?.legendVersion ?? 0)}`;
}

// Stable per-editor-instance stream ids and the content-free telemetry accumulator. The completion
// and inline-completion streams are distinct so inline supersession never aliases the completion
// stream; the telemetry observer reads the live prop so a later `onInlineCompletionTelemetry`
// identity is honoured without re-registering the provider.
function useMountStreams(latestProps: RefObject<KeikoCodeEditorProps>): {
  readonly streamId: string;
  readonly inlineStreamId: string;
  readonly telemetry: InlineCompletionTelemetry;
} {
  const streamIdRef = useRef<string | null>(null);
  const streamId = (streamIdRef.current ??= createEditorRequestId());
  const inlineStreamIdRef = useRef<string | null>(null);
  const inlineStreamId = (inlineStreamIdRef.current ??= `${streamId}:inline`);
  const telemetryRef = useRef<InlineCompletionTelemetry | null>(null);
  const telemetry = (telemetryRef.current ??= createInlineCompletionTelemetry((snapshot) => {
    latestProps.current.onInlineCompletionTelemetry?.(snapshot);
  }));
  return { streamId, inlineStreamId, telemetry };
}

function modelProtectionForProps(props: KeikoCodeEditorProps): EditorModelProtection {
  const extra = props.modelRetentionProtection;
  return {
    dirty: props.fileModel.dirty,
    active: true,
    pendingSave: props.saveStatus === "saving",
    pendingConflict: props.saveStatus === "conflict",
    hotExitRecovery: extra?.hotExitRecovery === true,
    agentReview: extra?.agentReview === true,
    pinned: extra?.pinned === true,
  };
}

function modelRootKey(props: KeikoCodeEditorProps): string {
  return props.modelRootKey ?? props.fileModel.identity.uri;
}

function modelViewStateKey(props: KeikoCodeEditorProps): string {
  return props.modelViewStateKey ?? props.fileModel.identity.uri;
}

function hasModelNamespace(
  editor: MountMonaco["editor"],
): editor is MountMonaco["editor"] &
  Required<Pick<MountMonaco["editor"], "createModel" | "getModel">> {
  return typeof editor.createModel === "function" && typeof editor.getModel === "function";
}

function monacoModelNamespace(monaco: MountMonaco): RetainedEditorModelNamespace | null {
  const editorNamespace = monaco.editor;
  if (!hasModelNamespace(editorNamespace)) return null;
  return {
    createModel: (text, language, uri) => editorNamespace.createModel(text, language, uri),
    getModel: (uri) => editorNamespace.getModel(uri),
  };
}

function isRetainedEditorModel(value: unknown): value is RetainedEditorModel {
  return (
    typeof value === "object" &&
    value !== null &&
    "uri" in value &&
    "getValue" in value &&
    "dispose" in value
  );
}

function retainedModelEditor(editor: MountEditor): RetainedEditorModelEditor {
  return {
    getModel: (): RetainedEditorModel | null => {
      const model = editor.getModel?.();
      return isRetainedEditorModel(model) ? model : null;
    },
    setModel: (model): void => {
      editor.setModel?.(model);
    },
    saveViewState: () => editor.saveViewState(),
    restoreViewState: (state): void => {
      editor.restoreViewState(state);
    },
  };
}

function attachRegistryModel(args: {
  readonly editor: MountEditor;
  readonly monaco: MountMonaco;
  readonly props: KeikoCodeEditorProps;
}): RetainedEditorModelAttachment | null {
  const namespace = monacoModelNamespace(args.monaco);
  const uri = args.monaco.Uri?.parse(args.props.fileModel.identity.uri);
  if (namespace === null || uri === undefined || args.editor.setModel === undefined) return null;
  const content = args.props.buffer.content;
  const degraded = deriveLargeFileMode({ sizeBytes: content.sizeBytes, text: content.text });
  const retainedEditor = retainedModelEditor(args.editor);
  try {
    return attachRetainedEditorModel({
      key: args.props.fileModel.identity.uri,
      rootKey: modelRootKey(args.props),
      uri,
      language: args.props.fileModel.identity.language,
      text: content.text,
      sizeBytes: content.sizeBytes,
      degraded: degraded === "degraded",
      viewStateKey: modelViewStateKey(args.props),
      namespace,
      editor: retainedEditor,
      protection: modelProtectionForProps(args.props),
    });
  } catch (error: unknown) {
    if (!(error instanceof EditorModelOwnershipError)) throw error;
    retainedEditor.setModel?.(null);
    args.props.onRuntimeError?.(MODEL_OWNERSHIP_CHANGED_NOTICE);
    return null;
  }
}

function attachModelOnMount(args: MountRuntimeArgs, monaco: MountMonaco): void {
  const modelAttachment = attachRegistryModel({
    editor: args.editor,
    monaco,
    props: args.latestProps.current,
  });
  args.refs.modelAttachmentRef.current = modelAttachment;
  if (modelAttachment === null) applyViewState(args.editor, args.refs.viewStateRef.current);
}

function syncRegistryModelAttachment(props: KeikoCodeEditorProps, refs: EditorRefs): void {
  const editor = refs.editorRef.current;
  const monaco = refs.monacoRef.current;
  if (editor === null || monaco === null) return;
  const current = refs.modelAttachmentRef.current;
  const nextRootKey = modelRootKey(props);
  if (current?.key === props.fileModel.identity.uri && current.rootKey === nextRootKey) return;
  current?.detach();
  refs.modelAttachmentRef.current = attachRegistryModel({ editor, monaco, props });
}

function useModelAttachmentSync(props: KeikoCodeEditorProps, refs: EditorRefs): void {
  useEffect(() => {
    syncRegistryModelAttachment(props, refs);
  }, [props.fileModel.identity.uri, props.modelRootKey, refs]);
}

interface MountRuntimeArgs {
  readonly editor: MountEditor;
  readonly monaco: unknown;
  readonly refs: EditorRefs;
  readonly emitSave: () => void;
  readonly latestProps: RefObject<KeikoCodeEditorProps>;
  readonly streamId: string;
  readonly inlineStreamId: string;
  readonly telemetry: InlineCompletionTelemetry;
  readonly onOverviewMarkers: OverviewMarkersHandler | undefined;
  readonly onCallHierarchyResult: CallHierarchyResultHandler | undefined;
  readonly onCursorChange: KeikoCodeEditorProps["onCursorChange"];
  readonly onSelectionChange: KeikoCodeEditorProps["onSelectionChange"];
  readonly onRuntimeError: KeikoCodeEditorProps["onRuntimeError"];
  readonly themeVariant: KeikoCodeEditorProps["themeVariant"];
  readonly autoFocus: KeikoCodeEditorProps["autoFocus"];
  readonly attachModel?: boolean;
}

function attachModelForRuntimeMount(args: MountRuntimeArgs): void {
  if (args.attachModel === false) {
    applyViewState(args.editor, args.refs.viewStateRef.current);
  } else {
    attachModelOnMount(args, args.monaco as MountMonaco);
  }
}

function initializeRuntimeMountRefs(args: MountRuntimeArgs): HTMLElement {
  args.refs.editorRef.current = args.editor;
  args.refs.monacoRef.current = args.monaco as MountMonaco;
  args.refs.containerRef.current = args.editor.getContainerDomNode();
  return args.refs.containerRef.current;
}

// The authoring half of the language wiring: what the editor offers while the user types.
function buildAuthoringWiring(
  args: MountRuntimeArgs,
): Pick<
  WireEditorOnMountArgs,
  | "onLanguageIntelligence"
  | "completion"
  | "inlineCompletion"
  | "diagnostics"
  | "hover"
  | "signatureHelp"
  | "codeActions"
  | "formatting"
> {
  return {
    // ONE reporter for every provider below and in buildNavigationWiring: the shared outcome seam.
    onLanguageIntelligence: buildLanguageIntelligenceReporter(args.latestProps),
    completion: buildCompletionWiring(args.latestProps, args.streamId),
    inlineCompletion: buildInlineCompletionWiring(
      args.latestProps,
      args.inlineStreamId,
      args.telemetry,
    ),
    diagnostics: buildDiagnosticsWiring(
      args.latestProps,
      `${args.streamId}:diagnostics`,
      args.onOverviewMarkers,
    ),
    hover: buildHoverWiring(args.latestProps, `${args.streamId}:hover`),
    signatureHelp: buildSignatureHelpWiring(args.latestProps, `${args.streamId}:signatureHelp`),
    codeActions: buildCodeActionsWiring(args.latestProps, `${args.streamId}:codeActions`),
    formatting: buildFormattingWiring(args.latestProps, `${args.streamId}:formatting`),
  };
}

// The navigation/projection half: what the editor offers when the user explores the code.
function buildNavigationWiring(
  args: MountRuntimeArgs,
): Pick<
  WireEditorOnMountArgs,
  | "definition"
  | "typeDefinition"
  | "implementation"
  | "references"
  | "callHierarchy"
  | "symbols"
  | "inlayHints"
  | "semanticTokens"
> {
  return {
    definition: buildDefinitionWiring(args.latestProps, `${args.streamId}:definition`),
    typeDefinition: buildTypeDefinitionWiring(args.latestProps, `${args.streamId}:type-definition`),
    implementation: buildImplementationWiring(args.latestProps, `${args.streamId}:implementation`),
    references: buildReferencesWiring(args.latestProps, `${args.streamId}:references`),
    callHierarchy: buildCallHierarchyWiring(
      args.latestProps,
      `${args.streamId}:call-hierarchy`,
      args.onCallHierarchyResult,
    ),
    symbols: buildSymbolsWiring(args.latestProps, `${args.streamId}:symbols`),
    inlayHints: buildInlayHintsWiring(args.latestProps, `${args.streamId}:inlay-hints`),
    semanticTokens: args.latestProps.current.semanticTokens,
  };
}

function mountEditorRuntime(args: MountRuntimeArgs): void {
  const container = initializeRuntimeMountRefs(args);
  attachModelForRuntimeMount(args);
  args.refs.disposeRef.current = wireEditorOnMount({
    editor: args.editor,
    monaco: args.monaco as MountMonaco,
    container,
    themeVariant: args.themeVariant ?? "dark",
    autoFocus: args.autoFocus ?? false,
    onSave: args.emitSave,
    onCursorChange: args.onCursorChange,
    onSelectionChange: args.onSelectionChange,
    onThemeError: args.onRuntimeError,
    ...buildAuthoringWiring(args),
    ...buildNavigationWiring(args),
    commands: buildCommandsWiring(args.latestProps),
    gitGutter: buildGitGutterWiring(args.latestProps),
    blame: buildBlameWiring(args.latestProps),
    conflicts: buildConflictWiring(args.latestProps),
    debug: buildDebugWiring(args.latestProps),
    onGitGutterBridge: captureGitGutterBridge(args.refs),
    onDebugBridge: captureDebugBridge(args.refs),
  });
  applyRevealRequest(args.refs, args.latestProps.current.revealRequest);
}

interface RuntimeWiringRefreshArgs extends Omit<
  MountRuntimeArgs,
  "editor" | "monaco" | "autoFocus"
> {
  readonly availabilityKey: string;
}

type RuntimeWiringBaseArgs = Omit<RuntimeWiringRefreshArgs, "availabilityKey">;

function refreshEditorRuntime(args: RuntimeWiringRefreshArgs): void {
  const editor = args.refs.editorRef.current;
  const monaco = args.refs.monacoRef.current;
  const container = args.refs.containerRef.current;
  if (editor === null || monaco === null || container === null) return;
  const preserveModelAttachment = args.refs.modelAttachmentRef.current !== null;
  args.refs.viewStateRef.current = captureViewState(editor);
  args.refs.disposeRef.current?.();
  args.refs.disposeRef.current = null;
  mountEditorRuntime({
    ...args,
    editor,
    monaco,
    autoFocus: false,
    attachModel: !preserveModelAttachment,
  });
}

function useRuntimeWiringRefresh(args: RuntimeWiringRefreshArgs): void {
  const mountedAvailabilityKey = useRef<string | null>(null);
  useEffect(() => {
    const previous = mountedAvailabilityKey.current;
    mountedAvailabilityKey.current = args.availabilityKey;
    if (previous === null || previous === args.availabilityKey) return;
    refreshEditorRuntime(args);
  }, [args]);
}

function useRuntimeWiringBaseArgs(args: RuntimeWiringBaseArgs): RuntimeWiringBaseArgs {
  return useMemo<RuntimeWiringBaseArgs>(
    () => args,
    [
      args.refs,
      args.emitSave,
      args.latestProps,
      args.streamId,
      args.inlineStreamId,
      args.telemetry,
      args.onOverviewMarkers,
      args.onCallHierarchyResult,
      args.onCursorChange,
      args.onSelectionChange,
      args.onRuntimeError,
      args.themeVariant,
      args.refs.gitGutterBridgeRef,
      args.refs.debugBridgeRef,
    ],
  );
}

function useMountHandler(
  props: KeikoCodeEditorProps,
  refs: EditorRefs,
  emitSave: () => void,
  onOverviewMarkers: OverviewMarkersHandler | undefined,
  onCallHierarchyResult: CallHierarchyResultHandler | undefined,
): OnMount {
  const { onCursorChange, onSelectionChange, onRuntimeError, themeVariant, autoFocus } = props;
  const latestProps = useRef(props);
  latestProps.current = props;
  const { streamId, inlineStreamId, telemetry } = useMountStreams(latestProps);
  const availabilityKey = runtimeWiringAvailabilityKey(props);
  const baseArgs = useRuntimeWiringBaseArgs({
    refs,
    emitSave,
    latestProps,
    streamId,
    inlineStreamId,
    telemetry,
    onOverviewMarkers,
    onCallHierarchyResult,
    onCursorChange,
    onSelectionChange,
    onRuntimeError,
    themeVariant,
  });
  const refreshArgs = useMemo<RuntimeWiringRefreshArgs>(
    () => ({ ...baseArgs, availabilityKey }),
    [availabilityKey, baseArgs],
  );
  useRuntimeWiringRefresh(refreshArgs);
  return useCallback<OnMount>(
    (editor, monaco): void => {
      releaseReplacedRuntime(baseArgs.refs);
      mountEditorRuntime({ ...baseArgs, editor, monaco, autoFocus });
    },
    [autoFocus, baseArgs],
  );
}

// A reload shows the loading placeholder, so the ready surface mounts a new Monaco editor while this
// component stays (#4491). The replaced editor's wiring and model lease are released first: Monaco
// language providers are global, so an undisposed set answered every request again (inlay hints
// shown twice), and a held lease kept the model from ever being evicted.
function releaseReplacedRuntime(refs: EditorRefs): void {
  refs.modelAttachmentRef.current?.detach();
  refs.modelAttachmentRef.current = null;
  refs.disposeRef.current?.();
  refs.disposeRef.current = null;
}

function useUnmountDisposal(refs: EditorRefs): void {
  const { editorRef, viewStateRef, disposeRef, modelAttachmentRef } = refs;
  useEffect((): (() => void) => {
    return (): void => {
      clearRevealDecoration(refs);
      if (editorRef.current !== null) {
        viewStateRef.current = captureViewState(editorRef.current);
      }
      modelAttachmentRef.current?.detach();
      modelAttachmentRef.current = null;
      disposeRef.current?.();
      disposeRef.current = null;
      editorRef.current = null;
    };
  }, [editorRef, viewStateRef, disposeRef, modelAttachmentRef]);
}

function useRevealRequest(props: KeikoCodeEditorProps, refs: EditorRefs): void {
  useEffect(() => {
    applyRevealRequest(refs, props.revealRequest);
  }, [props.revealRequest?.id, refs]);
}

// Re-theme the live editor when the app theme switches, instead of remounting (Issue 2.2). The mount
// run is skipped (the mount wiring already registered the theme); every later `themeVariant` change
// re-defines the variant from the now-current DOM tokens and applies it, so the undo stack and scroll/
// fold/cursor view state survive a light/dark toggle.
function useThemeReapply(props: KeikoCodeEditorProps, refs: EditorRefs): void {
  const { themeVariant, onRuntimeError } = props;
  const mounted = useRef(false);
  useEffect(() => {
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    const monaco = refs.monacoRef.current;
    const container = refs.containerRef.current;
    if (monaco === null || container === null) return;
    reapplyEditorTheme({
      monaco,
      container,
      themeVariant: themeVariant ?? "dark",
      onThemeError: onRuntimeError,
    });
  }, [themeVariant, onRuntimeError, refs.monacoRef, refs.containerRef]);
}

function useModelProtectionSync(props: KeikoCodeEditorProps, refs: EditorRefs): void {
  useEffect(() => {
    const attachment = refs.modelAttachmentRef.current;
    updateRetainedEditorModelProtection(
      attachment?.key ?? props.fileModel.identity.uri,
      modelProtectionForProps(props),
      attachment?.rootKey ?? modelRootKey(props),
    );
  }, [
    props.fileModel.dirty,
    props.fileModel.identity.uri,
    props.modelRootKey,
    props.modelRetentionProtection?.agentReview,
    props.modelRetentionProtection?.hotExitRecovery,
    props.modelRetentionProtection?.pinned,
    props.saveStatus,
    refs.modelAttachmentRef,
  ]);
}

function useBufferChange(
  props: KeikoCodeEditorProps,
  readOnly: boolean,
  programmatic: ProgrammaticEditorChangeRef,
  typed: TypedTextLedger,
): OnChange {
  return useChangeHandler(
    props.onContentChange,
    readOnly,
    programmatic,
    typed,
    props.buffer.content.text,
    props.fileModel.identity.uri,
  );
}

/** Wire change/mount handlers and unmount disposal; returns the handlers for `<Editor>`. */
export function useEditorHandlers(
  props: KeikoCodeEditorProps,
  readOnly: boolean,
  onOverviewMarkers?: OverviewMarkersHandler,
  onCallHierarchyResult?: CallHierarchyResultHandler,
): EditorHandlers {
  const refs = useEditorRefs();
  const programmaticChangeRef = useRef<ProgrammaticEditorChange | null>(null);
  const [typed] = useState(createTypedTextLedger);
  const emitSave = useSaveEmitter(props, refs.editorRef, readOnly, typed);
  const onChange = useBufferChange(props, readOnly, programmaticChangeRef, typed);
  const onMount = useMountHandler(props, refs, emitSave, onOverviewMarkers, onCallHierarchyResult);
  const formatDocument = useCallback((): void => {
    const editor = refs.editorRef.current;
    if (editor === null || readOnly) return;
    void editor.getAction(MONACO_BUILTIN_ACTION_IDS.format)?.run();
  }, [readOnly, refs.editorRef]);
  const revealDiagnostic = useCallback(
    (marker: DiagnosticOverviewMarker): void => {
      revealDiagnosticMarker(refs, marker);
    },
    [refs],
  );
  const refreshGitGutter = useCallback((): void => {
    refs.gitGutterBridgeRef.current?.refresh();
  }, [refs.gitGutterBridgeRef]);
  const refreshDebug = useCallback((): void => {
    refs.debugBridgeRef.current?.refresh();
  }, [refs.debugBridgeRef]);
  useUnmountDisposal(refs);
  // Before the host edit: its report must survive a reset made in the same commit.
  useTypedTextSettlement(props, refs, typed);
  useHostEditRequest(props, refs, programmaticChangeRef, readOnly);
  useModelAttachmentSync(props, refs);
  useControlledModelValueSync(props, refs, programmaticChangeRef, typed);
  useRevealRequest(props, refs);
  useThemeReapply(props, refs);
  useModelProtectionSync(props, refs);
  return {
    onChange,
    onMount,
    formatDocument,
    revealDiagnosticMarker: revealDiagnostic,
    refreshGitGutter,
    refreshDebug,
  };
}
