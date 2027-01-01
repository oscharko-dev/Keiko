// @vitest-environment jsdom
import "../../vitest.setup";

import { render, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useRef, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  EditorCodeActionsResolver,
  EditorDefinitionResolver,
  EditorPosition,
  EditorRange,
  EditorReferencesResolver,
  EditorSaveRequest,
  EditorSignatureHelpResolver,
} from "../index.js";
import { KeikoCodeEditor, countLines } from "./KeikoCodeEditor.js";
import { MONACO_BUILTIN_ACTION_IDS } from "./command-actions.js";
import { createFileModel } from "../index.js";
import { baseProps, buildBuffer, buildFileModel, dirtyFileModel } from "./test-harness.js";
import type { KeikoCodeEditorProps } from "./types.js";

// ─── Monaco mock: a <textarea>-backed fake that drives onChange and calls onMount. ───────────────

interface CapturedEditor {
  emitCursor: (p: { lineNumber: number; column: number }) => void;
  emitSelection: (s: {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
    empty: boolean;
  }) => void;
  runSaveAction: () => void;
  /** A key press: the model changes and reports it, and the host has not re-rendered yet. */
  typeAheadOfHost: (text: string) => void;
  undoMerge: (text: string, undo: boolean) => void;
  modelText: () => string;
  runAction: (id: string, editor: unknown) => void;
  actionLookups: () => readonly string[];
  formatRuns: () => number;
  saveKeybinding: () => number | undefined;
  focus: ReturnType<typeof vi.fn>;
  setSelection: ReturnType<typeof vi.fn>;
  setPosition: ReturnType<typeof vi.fn>;
  revealRangeInCenterIfOutsideViewport: ReturnType<typeof vi.fn>;
  deltaDecorations: ReturnType<typeof vi.fn>;
  executeEdits: ReturnType<typeof vi.fn>;
  setModelValue: ReturnType<typeof vi.fn>;
  modelValue: () => string;
  pushUndoStop: ReturnType<typeof vi.fn>;
  pushEditOperations: ReturnType<typeof vi.fn>;
  pushStackElement: ReturnType<typeof vi.fn>;
  pushEOL: ReturnType<typeof vi.fn>;
  disposed: { action: boolean; cursor: boolean; selection: boolean };
}

interface CapturedCompletionRegistration {
  readonly language: string;
  readonly dispose: () => void;
  readonly provider: {
    readonly triggerCharacters?: readonly string[];
    provideCompletionItems: (
      model: {
        getValue: () => string;
        getWordUntilPosition: () => { startColumn: number; endColumn: number };
        uri: { toString: () => string };
      },
      position: { lineNumber: number; column: number },
      context: { triggerKind: number; triggerCharacter?: string },
      token: {
        isCancellationRequested: boolean;
        onCancellationRequested: (fn: () => void) => void;
      },
    ) => Promise<{
      suggestions: readonly { label: string; insertText: string }[];
      incomplete: boolean;
    }>;
  };
}

// A registration captured for the navigation/action/signature providers (#2104): the fake registrar
// records which language it was registered for and exposes a live `disposed()` read so a test can
// assert BOTH that registration happened and that a later `dispose()` call actually fired.
interface CapturedNavigationRegistration {
  readonly language: string;
  readonly disposed: () => boolean;
}

const captured: {
  editor: CapturedEditor | null;
  language: string | null;
  completion: CapturedCompletionRegistration[];
  definition: CapturedNavigationRegistration[];
  references: CapturedNavigationRegistration[];
  codeActions: CapturedNavigationRegistration[];
  signatureHelp: CapturedNavigationRegistration[];
  options: Record<string, unknown> | null;
  keepCurrentModel: boolean | null;
} = {
  editor: null,
  language: null,
  completion: [],
  definition: [],
  references: [],
  codeActions: [],
  signatureHelp: [],
  options: null,
  keepCurrentModel: null,
};

// Registers a fake navigation/action/signature provider: pushes a `CapturedNavigationRegistration`
// into `sink` and returns a disposable whose `dispose()` flips that entry's `disposed()` read to
// `true` — the same registrar/disposable shape `on-mount.test.ts` uses for these bridges.
function registerFakeNavigationProvider(
  sink: CapturedNavigationRegistration[],
  language: string,
): { dispose: () => void } {
  let disposedFlag = false;
  sink.push({ language, disposed: (): boolean => disposedFlag });
  return {
    dispose: (): void => {
      disposedFlag = true;
    },
  };
}

// Lets a test simulate Monaco's real async loader taking longer than a single microtask to fire
// `onMount` (KEIKO-0033): the real `@monaco-editor/react` resolves through a dynamic `import()`
// chain, not same-tick. `vi.hoisted` so the mock factory below (itself hoisted above these
// `import`s) can close over the same mutable box the tests set.
// `modelEol` is the line ending Monaco gives a model it creates: the platform default when the
// initial text has no line break (CRLF for a Windows user agent, #4123).
const hostMountControl = vi.hoisted(
  (): { extraMountMicrotasks: number; modelEol: "\n" | "\r\n" } => ({
    extraMountMicrotasks: 0,
    modelEol: "\n",
  }),
);

vi.mock("@monaco-editor/react", () => {
  interface FakeSelection {
    startLineNumber: number;
    startColumn: number;
    endLineNumber: number;
    endColumn: number;
    isEmpty: () => boolean;
  }
  interface MockProps {
    defaultValue?: string;
    value?: string;
    language?: string;
    options?: { ariaLabel?: string; readOnly?: boolean } & Record<string, unknown>;
    keepCurrentModel?: boolean;
    wrapperProps?: Record<string, string>;
    onChange?: (
      value: string | undefined,
      event?: {
        isUndoing?: boolean;
        changes: { range: { startLineNumber: number; endLineNumber: number }; text: string }[];
      },
    ) => void;
    onMount?: (editor: unknown, monaco: unknown) => void;
  }
  const fakeMonaco = {
    editor: { defineTheme: vi.fn(), setModelMarkers: vi.fn() },
    MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 },
    KeyMod: { CtrlCmd: 2048, Alt: 512, Shift: 1024 },
    KeyCode: { KeyS: 49, KeyK: 41, KeyT: 53, F2: 60, F5: 62, F6: 63, F10: 67, F11: 68 },
    languages: {
      CompletionItemKind: {
        Text: 1,
        Method: 2,
        Function: 3,
        Constructor: 4,
        Field: 5,
        Variable: 6,
        Class: 7,
        Interface: 8,
        Module: 9,
        Property: 10,
        Keyword: 11,
        Snippet: 12,
      },
      CompletionTriggerKind: { Invoke: 0, TriggerCharacter: 1, TriggerForIncompleteCompletions: 2 },
      registerCompletionItemProvider: (
        language: string,
        provider: CapturedCompletionRegistration["provider"],
      ): { dispose: () => void } => {
        const dispose = vi.fn();
        captured.completion.push({ language, provider, dispose });
        return { dispose };
      },
      // Navigation/action/signature registration surface (#2104): registration/disposal only — the
      // provider bodies themselves are exercised at the bridge-unit level (definition-bridge.test.ts,
      // references-bridge.test.ts, code-action-bridge.test.ts, signature-help-bridge.test.ts).
      registerDefinitionProvider: (language: string): { dispose: () => void } =>
        registerFakeNavigationProvider(captured.definition, language),
      registerReferenceProvider: (language: string): { dispose: () => void } =>
        registerFakeNavigationProvider(captured.references, language),
      registerCodeActionProvider: (language: string): { dispose: () => void } =>
        registerFakeNavigationProvider(captured.codeActions, language),
      registerSignatureHelpProvider: (language: string): { dispose: () => void } =>
        registerFakeNavigationProvider(captured.signatureHelp, language),
    },
  };
  interface FakeEditorShape {
    addAction: (descriptor: {
      id: string;
      keybindings?: number[];
      run: (editor?: unknown) => void;
    }) => { dispose: () => void };
    getAction: (id: string) => { run: () => void } | null;
    onDidChangeCursorPosition: (
      listener: (e: { position: { lineNumber: number; column: number } }) => void,
    ) => { dispose: () => void };
    onDidChangeCursorSelection: (listener: (e: { selection: FakeSelection }) => void) => {
      dispose: () => void;
    };
    saveViewState: () => { scroll: number };
    restoreViewState: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    setSelection: ReturnType<typeof vi.fn>;
    setPosition: ReturnType<typeof vi.fn>;
    revealRangeInCenterIfOutsideViewport: ReturnType<typeof vi.fn>;
    deltaDecorations: ReturnType<typeof vi.fn>;
    executeEdits: ReturnType<typeof vi.fn>;
    pushUndoStop: ReturnType<typeof vi.fn>;
    getModel: () => {
      getValue: () => string;
      setValue: ReturnType<typeof vi.fn>;
      getVersionId: () => number;
      getLanguageId: () => string;
      getLineCount: () => number;
      getLineMaxColumn: (lineNumber: number) => number;
      onDidChangeContent: (listener: () => void) => { dispose: () => void };
      uri: { toString: () => string };
    };
    onDidChangeModel: (listener: () => void) => { dispose: () => void };
    getContainerDomNode: () => HTMLElement;
  }
  interface FakeModelShape {
    getValue: () => string;
    setValue: ReturnType<typeof vi.fn>;
    getVersionId: () => number;
    getLanguageId: () => string;
    getLineCount: () => number;
    getLineMaxColumn: (lineNumber: number) => number;
    onDidChangeContent: (listener: () => void) => { dispose: () => void };
    uri: { toString: () => string };
    getFullModelRange: () => {
      startLineNumber: number;
      startColumn: number;
      endLineNumber: number;
      endColumn: number;
    };
    pushEditOperations: ReturnType<typeof vi.fn>;
    pushStackElement: ReturnType<typeof vi.fn>;
  }
  interface MockState {
    container: { current: HTMLDivElement | null };
    disposed: { action: boolean; cursor: boolean; selection: boolean };
    saveRun: () => void;
    actionRuns: Map<string, (editor?: unknown) => void>;
    actionLookups: string[];
    formatRunCount: number;
    saveKeybindings: readonly number[] | undefined;
    cursorListener: ((e: { position: { lineNumber: number; column: number } }) => void) | null;
    selectionListener: ((e: { selection: FakeSelection }) => void) | null;
    focus: ReturnType<typeof vi.fn>;
    setSelection: ReturnType<typeof vi.fn>;
    setPosition: ReturnType<typeof vi.fn>;
    revealRangeInCenterIfOutsideViewport: ReturnType<typeof vi.fn>;
    deltaDecorations: ReturnType<typeof vi.fn>;
    executeEdits: ReturnType<typeof vi.fn>;
    setModelValue: ReturnType<typeof vi.fn>;
    pushUndoStop: ReturnType<typeof vi.fn>;
    pushEditOperations: ReturnType<typeof vi.fn>;
    pushStackElement: ReturnType<typeof vi.fn>;
    pushEOL: ReturnType<typeof vi.fn>;
    modelText: string;
    modelEol: "\n" | "\r\n";
    modelLanguage: string;
    modelVersion: number;
    modelContentListener: (() => void) | null;
    onChange: MockProps["onChange"] | null;
    mounted: boolean;
    fakeEditor: FakeEditorShape;
  }
  function createMockState(): MockState {
    const s: MockState = {
      container: { current: null },
      disposed: { action: false, cursor: false, selection: false },
      saveRun: (): void => undefined,
      actionRuns: new Map(),
      actionLookups: [],
      formatRunCount: 0,
      saveKeybindings: undefined,
      cursorListener: null,
      selectionListener: null,
      focus: vi.fn(),
      setSelection: vi.fn(),
      setPosition: vi.fn(),
      revealRangeInCenterIfOutsideViewport: vi.fn(),
      deltaDecorations: vi.fn(
        (_oldDecorations: readonly string[], newDecorations: readonly unknown[]) =>
          newDecorations.length > 0 ? ["reference-decoration"] : [],
      ),
      executeEdits: vi.fn(),
      setModelValue: vi.fn(),
      pushUndoStop: vi.fn(() => true),
      pushEditOperations: vi.fn(),
      pushStackElement: vi.fn(),
      pushEOL: vi.fn(),
      modelText: "",
      modelEol: hostMountControl.modelEol,
      modelLanguage: "plaintext",
      modelVersion: 1,
      modelContentListener: null,
      onChange: null,
      mounted: false,
      fakeEditor: null as unknown as FakeEditorShape,
    };
    s.executeEdits.mockImplementation(
      (_source: string, edits: readonly { readonly text: string }[]): boolean => {
        const text = edits[0]?.text;
        if (text === undefined) return false;
        writeModelText(s, text);
        return true;
      },
    );
    s.setModelValue.mockImplementation((text: string): void => {
      s.modelText = text;
      s.modelVersion += 1;
      s.modelContentListener?.();
      s.onChange?.(text);
    });
    s.pushEditOperations.mockImplementation(
      (_cursorState: null, edits: readonly { readonly text: string }[]): null => {
        const text = edits[0]?.text;
        if (text === undefined) return null;
        writeModelText(s, text);
        return null;
      },
    );
    // Monaco's `pushEOL`: 0 is LF, 1 is CRLF; the whole model is rewritten in the new sequence.
    s.pushEOL.mockImplementation((eol: 0 | 1): void => {
      const next = eol === 0 ? "\n" : "\r\n";
      if (next === s.modelEol) return;
      s.modelEol = next;
      writeModelText(s, s.modelText);
    });
    s.fakeEditor = {
      addAction: (descriptor): { dispose: () => void } => {
        s.actionRuns.set(descriptor.id, descriptor.run);
        if (descriptor.id === "keiko.editor.save") {
          s.saveRun = (): void => {
            descriptor.run();
          };
          s.saveKeybindings = descriptor.keybindings;
        }
        return {
          dispose: (): void => {
            s.disposed.action = true;
          },
        };
      },
      getAction: (id): { run: () => void } | null => {
        s.actionLookups.push(id);
        return id === MONACO_BUILTIN_ACTION_IDS.format
          ? {
              run: (): void => {
                s.formatRunCount += 1;
              },
            }
          : null;
      },
      onDidChangeCursorPosition: (listener): { dispose: () => void } => {
        s.cursorListener = listener;
        return {
          dispose: (): void => {
            s.disposed.cursor = true;
          },
        };
      },
      onDidChangeCursorSelection: (listener): { dispose: () => void } => {
        s.selectionListener = listener;
        return {
          dispose: (): void => {
            s.disposed.selection = true;
          },
        };
      },
      saveViewState: (): { scroll: number } => ({ scroll: 1 }),
      restoreViewState: vi.fn(),
      focus: s.focus,
      setSelection: s.setSelection,
      setPosition: s.setPosition,
      revealRangeInCenterIfOutsideViewport: s.revealRangeInCenterIfOutsideViewport,
      deltaDecorations: s.deltaDecorations,
      executeEdits: s.executeEdits,
      pushUndoStop: s.pushUndoStop,
      getModel: (): FakeModelShape => ({
        getValue: (): string => s.modelText,
        setValue: s.setModelValue,
        getVersionId: (): number => s.modelVersion,
        getLanguageId: (): string => s.modelLanguage,
        getLineCount: (): number => Math.max(1, s.modelText.split("\n").length),
        getLineMaxColumn: (lineNumber: number): number =>
          (s.modelText.split("\n")[lineNumber - 1]?.length ?? 0) + 1,
        onDidChangeContent: (listener): { dispose: () => void } => {
          s.modelContentListener = listener;
          return { dispose: vi.fn() };
        },
        uri: { toString: (): string => "inmemory://test/src/a.ts" },
        getFullModelRange: (): {
          startLineNumber: number;
          startColumn: number;
          endLineNumber: number;
          endColumn: number;
        } => {
          const lines = s.modelText.split("\n");
          return {
            startLineNumber: 1,
            startColumn: 1,
            endLineNumber: Math.max(1, lines.length),
            endColumn: (lines.at(-1)?.length ?? 0) + 1,
          };
        },
        pushEditOperations: s.pushEditOperations,
        pushStackElement: s.pushStackElement,
        getEOL: (): string => s.modelEol,
        pushEOL: s.pushEOL,
      }),
      onDidChangeModel: (): { dispose: () => void } => ({ dispose: vi.fn() }),
      getContainerDomNode: (): HTMLElement => s.container.current ?? document.createElement("div"),
    };
    captured.editor = {
      emitCursor: (p): void => {
        s.cursorListener?.({ position: p });
      },
      emitSelection: (sel): void => {
        s.selectionListener?.({
          selection: {
            startLineNumber: sel.startLineNumber,
            startColumn: sel.startColumn,
            endLineNumber: sel.endLineNumber,
            endColumn: sel.endColumn,
            isEmpty: (): boolean => sel.empty,
          },
        });
      },
      runSaveAction: (): void => {
        s.saveRun();
      },
      modelText: (): string => s.modelText,
      undoMerge: (text, undo): void => {
        s.modelText = text;
        s.modelVersion += 1;
        s.onChange?.(text, {
          isUndoing: undo,
          changes: [
            {
              range: { startLineNumber: 2, endLineNumber: undo ? 2 : 3 },
              text: undo ? "\r\n" : "",
            },
          ],
        });
      },
      typeAheadOfHost: (text): void => {
        s.modelText = text;
        s.modelVersion += 1;
        s.onChange?.(text, {
          changes: [{ range: { startLineNumber: 1, endLineNumber: 1 }, text: "X" }],
        });
      },
      runAction: (id, editor): void => {
        const run = s.actionRuns.get(id);
        if (run === undefined) throw new Error(`missing editor action ${id}`);
        run(editor);
      },
      actionLookups: (): readonly string[] => s.actionLookups,
      formatRuns: (): number => s.formatRunCount,
      saveKeybinding: (): number | undefined => s.saveKeybindings?.[0],
      focus: s.focus,
      setSelection: s.setSelection,
      setPosition: s.setPosition,
      revealRangeInCenterIfOutsideViewport: s.revealRangeInCenterIfOutsideViewport,
      deltaDecorations: s.deltaDecorations,
      executeEdits: s.executeEdits,
      setModelValue: s.setModelValue,
      modelValue: (): string => s.modelText,
      pushUndoStop: s.pushUndoStop,
      pushEditOperations: s.pushEditOperations,
      pushStackElement: s.pushStackElement,
      pushEOL: s.pushEOL,
      disposed: s.disposed,
    };
    return s;
  }
  // Monaco normalizes every inserted line break to the model's own line ending, and the
  // @monaco-editor/react change callback reads the resulting model value.
  function writeModelText(s: MockState, text: string): void {
    s.modelText = text.replace(/\r\n|\r|\n/gu, s.modelEol);
    s.modelVersion += 1;
    s.modelContentListener?.();
    s.onChange?.(s.modelText);
  }
  function scheduleMountOnce(state: MockState, onMount: MockProps["onMount"]): void {
    if (!state.mounted) {
      state.mounted = true;
      let remaining = hostMountControl.extraMountMicrotasks;
      const step = (): void => {
        if (remaining <= 0) {
          onMount?.(state.fakeEditor, fakeMonaco);
          return;
        }
        remaining -= 1;
        queueMicrotask(step);
      };
      queueMicrotask(step);
    }
  }

  function syncMockStateFromProps(state: MockState, props: MockProps): void {
    captured.language = props.language ?? null;
    captured.options = props.options ?? null;
    captured.keepCurrentModel = props.keepCurrentModel ?? null;
    if (!state.mounted) state.modelText = props.defaultValue ?? "";
    // The library writes a controlled `value` back into the model whenever the two differ.
    if (props.value !== undefined) state.modelText = props.value;
    state.modelLanguage = props.language ?? "plaintext";
    state.onChange = props.onChange ?? null;
    scheduleMountOnce(state, props.onMount);
  }

  function MockEditorDom(props: {
    readonly state: MockState;
    readonly editorProps: MockProps;
  }): ReactElement {
    return (
      <div
        ref={(node): void => {
          props.state.container.current = node;
        }}
        {...props.editorProps.wrapperProps}
      >
        <textarea
          aria-label={props.editorProps.options?.ariaLabel ?? "Editor"}
          readOnly={props.editorProps.options?.readOnly ?? false}
          value={props.state.modelText}
          onChange={(event): void => {
            props.editorProps.onChange?.(event.target.value);
          }}
        />
      </div>
    );
  }

  const EditorMock = (props: MockProps): ReactElement => {
    // `@monaco-editor/react` invokes `onMount` exactly once and keeps the editor (and its registered
    // save action) across re-renders; only `onChange` is re-subscribed. Persist the fake editor
    // across renders so a save closure captured at mount stays bound — making a stale-text save
    // observable when the controlled `value` prop changes after mount.
    const ref = useRef<MockState | null>(null);
    const state = (ref.current ??= createMockState());
    syncMockStateFromProps(state, props);
    return <MockEditorDom state={state} editorProps={props} />;
  };
  return { Editor: EditorMock, default: EditorMock };
});

// Let queued onMount microtasks flush.
async function flushMount(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  captured.editor = null;
  captured.language = null;
  captured.completion = [];
  captured.definition = [];
  captured.references = [];
  captured.codeActions = [];
  captured.signatureHelp = [];
  captured.options = null;
  captured.keepCurrentModel = null;
  hostMountControl.extraMountMicrotasks = 0;
  hostMountControl.modelEol = "\n";
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("KeikoCodeEditor host mark", () => {
  it("marks the element that holds Monaco", async () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    const textbox = await screen.findByRole("textbox");

    expect(textbox.closest("[data-code-editor]")).not.toBeNull();
  });
});

describe("KeikoCodeEditor — controlled editing", () => {
  it("emits onContentChange with a human origin on edit", async () => {
    const onContentChange = vi.fn();
    render(<KeikoCodeEditor {...baseProps({ onContentChange })} />);
    const textarea = screen.getByLabelText("Editor: src/a.ts");
    await userEvent.type(textarea, "X");
    expect(onContentChange).toHaveBeenCalled();
    const [delta, origin] = onContentChange.mock.calls.at(-1) as [
      { text: string; sizeBytes: number },
      string,
    ];
    expect(origin).toBe("human");
    expect(typeof delta.text).toBe("string");
    expect(delta.sizeBytes).toBe(new TextEncoder().encode(delta.text).length);
  });

  it("applies host edit requests through Monaco edits with undo stops", async () => {
    const onContentChange = vi.fn();
    render(
      <KeikoCodeEditor
        {...baseProps({
          onContentChange,
          hostEditRequest: {
            id: "rename-1",
            text: "const renamed = 1;\n",
            origin: "applied-patch",
          },
        })}
      />,
    );

    await waitFor(() => {
      expect(captured.editor?.executeEdits).toHaveBeenCalledWith("keiko.host-edit", [
        {
          range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1 },
          text: "const renamed = 1;\n",
        },
      ]);
    });
    expect(captured.editor?.pushUndoStop).toHaveBeenCalledTimes(2);
    const [delta, origin] = onContentChange.mock.calls.at(-1) as [
      { text: string; sizeBytes: number },
      string,
    ];
    expect(delta.text).toBe("const renamed = 1;\n");
    expect(origin).toBe("applied-patch");
  });

  it("does not write a stale controlled value back over a fresh host edit (#3071 review)", async () => {
    // The rename flow posts a host-edit request WITHOUT updating the host buffer state first, so
    // in that commit `buffer.content.text` is still the pre-edit text. The controlled sync must
    // not write that stale value back over the just-applied edit — doing so would put a
    // new → old → new pair on the undo stack and the second keyboard undo would return to the
    // edited text instead of moving further back.
    const { rerender } = render(<KeikoCodeEditor {...baseProps({})} />);
    await flushMount();
    await waitFor(() => {
      expect(captured.editor).not.toBeNull();
    });
    rerender(
      <KeikoCodeEditor
        {...baseProps({
          hostEditRequest: {
            id: "rename-3",
            text: "const renamed = 3;\n",
            origin: "applied-patch",
          },
        })}
      />,
    );
    await waitFor(() => {
      expect(captured.editor?.modelValue()).toBe("const renamed = 3;\n");
    });
    // The host edit is the only model write: no controlled-sync write-back of the stale buffer.
    expect(captured.editor?.executeEdits).toHaveBeenCalledTimes(1);
    expect(captured.editor?.pushEditOperations).not.toHaveBeenCalled();
    expect(captured.editor?.setModelValue).not.toHaveBeenCalled();
  });

  it("syncs a later buffer update even while a handled host edit lingers in props (#3071 review)", async () => {
    // A one-shot host-edit request may legitimately stay in props after it was handled. Its
    // suppression of the controlled sync must expire once the host buffer has reconciled —
    // otherwise a later external update (e.g. a file reload) never reaches the model while it
    // still equals the old request text.
    const lingering = {
      id: "rename-4",
      text: "const renamed = 4;\n",
      origin: "applied-patch",
    } as const;
    const { rerender } = render(<KeikoCodeEditor {...baseProps({})} />);
    await flushMount();
    await waitFor(() => {
      expect(captured.editor).not.toBeNull();
    });
    rerender(<KeikoCodeEditor {...baseProps({ hostEditRequest: lingering })} />);
    await waitFor(() => {
      expect(captured.editor?.modelValue()).toBe(lingering.text);
    });
    // The host reconciles (buffer catches up to the request text) with the request lingering…
    rerender(
      <KeikoCodeEditor
        {...baseProps({
          buffer: buildBuffer({ text: lingering.text }),
          hostEditRequest: lingering,
        })}
      />,
    );
    // …then an external update arrives while the handled request is STILL in props. It must
    // reach the model.
    rerender(
      <KeikoCodeEditor
        {...baseProps({
          buffer: buildBuffer({ text: "const reloaded = 5;\n" }),
          hostEditRequest: lingering,
        })}
      />,
    );
    await waitFor(() => {
      expect(captured.editor?.modelValue()).toBe("const reloaded = 5;\n");
    });
  });

  it("skips a host edit request whose text the model already holds (#1394 pin)", async () => {
    // The host updates its buffer state and posts the host-edit request in the same commit, so
    // the controlled sync may have already written the exact text. Re-executing the whole-model
    // replacement would add an empty undo stop: the first keyboard undo would appear to do
    // nothing. The request must be a no-op instead.
    // Mount first, with no pending request: once the editor ref exists, a host-edit effect run
    // applies synchronously in its commit instead of polling on animation frames — so each
    // rerender below has provably processed its request before the next one arrives.
    const { rerender } = render(<KeikoCodeEditor {...baseProps({})} />);
    await flushMount();
    await waitFor(() => {
      expect(captured.editor).not.toBeNull();
    });
    rerender(
      <KeikoCodeEditor
        {...baseProps({
          hostEditRequest: { id: "noop-1", text: "const a = 1;\n", origin: "applied-patch" },
        })}
      />,
    );
    // A second request with genuinely different text anchors the end state: once it has
    // executed, the counts below are final — exactly one execution, exactly one undo-stop pair.
    rerender(
      <KeikoCodeEditor
        {...baseProps({
          hostEditRequest: { id: "real-2", text: "const b = 2;\n", origin: "applied-patch" },
        })}
      />,
    );
    await waitFor(() => {
      expect(captured.editor?.executeEdits).toHaveBeenCalledWith("keiko.host-edit", [
        {
          range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1 },
          text: "const b = 2;\n",
        },
      ]);
    });
    expect(captured.editor?.executeEdits).toHaveBeenCalledTimes(1);
    expect(captured.editor?.pushUndoStop).toHaveBeenCalledTimes(2);
  });

  it("does not apply a host edit request while read-only, and reports it via onRuntimeError (KEIKO-0032)", async () => {
    const onContentChange = vi.fn();
    const onRuntimeError = vi.fn();
    render(
      <KeikoCodeEditor
        {...baseProps({
          onContentChange,
          onRuntimeError,
          fileModel: buildFileModel(true),
          hostEditRequest: {
            id: "rename-1",
            text: "const renamed = 1;\n",
            origin: "applied-patch",
          },
        })}
      />,
    );

    await flushMount();
    expect(captured.editor?.executeEdits).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
    expect(onRuntimeError).toHaveBeenCalledWith("host-edit-ignored (reason=read-only)");
  });

  it("applies a host edit request that arrives before Monaco finishes mounting (KEIKO-0033)", async () => {
    // The real `@monaco-editor/react` resolves `onMount` through an async loader, not same-tick.
    // Force the mock past a single microtask hop so a one-shot retry (the pre-fix behaviour) would
    // find the editor still unmounted and never try again.
    hostMountControl.extraMountMicrotasks = 4;
    const onContentChange = vi.fn();
    render(
      <KeikoCodeEditor
        {...baseProps({
          onContentChange,
          hostEditRequest: {
            id: "rename-2",
            text: "const renamed = 2;\n",
            origin: "applied-patch",
          },
        })}
      />,
    );

    await waitFor(() => {
      expect(captured.editor?.executeEdits).toHaveBeenCalledWith("keiko.host-edit", [
        {
          range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1 },
          text: "const renamed = 2;\n",
        },
      ]);
    });
    const [delta, origin] = onContentChange.mock.calls.at(-1) as [
      { text: string; sizeBytes: number },
      string,
    ];
    expect(delta.text).toBe("const renamed = 2;\n");
    expect(origin).toBe("applied-patch");
  });

  it("presents a restored buffer to the first painted frame", async () => {
    const seen: string[] = [];
    const fileModel = buildFileModel();
    const props = baseProps({ fileModel, buffer: buildBuffer({ text: "on disk\n" }) });
    const { rerender } = render(
      <div>
        <KeikoCodeEditor {...props} />
      </div>,
    );
    await flushMount();
    const observe = (node: HTMLDivElement | null): void => {
      if (node !== null) seen.push(captured.editor?.modelText() ?? "");
    };
    rerender(
      <div ref={observe}>
        <KeikoCodeEditor {...props} buffer={buildBuffer({ text: "restored\n" })} />
      </div>,
    );
    expect(seen).toContain("restored\n");
  });

  it("syncs host-controlled buffer changes into the retained Monaco model undo-preservingly and without echoing dirty edits (#1394 pin)", async () => {
    const onContentChange = vi.fn();
    const { rerender } = render(<KeikoCodeEditor {...baseProps({ onContentChange })} />);
    await flushMount();
    onContentChange.mockClear();

    rerender(
      <KeikoCodeEditor
        {...baseProps({
          onContentChange,
          buffer: buildBuffer({ text: "const a = 2;\n" }),
        })}
      />,
    );

    // The same-document sync must go through the edit-operations API — one undo stop pair around
    // one whole-model replacement — so an agent-applied edit stays reachable by a single keyboard
    // undo. `model.setValue` would clear that history.
    await waitFor(() => {
      expect(captured.editor?.pushEditOperations).toHaveBeenCalledWith(
        null,
        [
          {
            range: { startLineNumber: 1, startColumn: 1, endLineNumber: 2, endColumn: 1 },
            text: "const a = 2;\n",
          },
        ],
        expect.any(Function),
      );
      expect(captured.editor?.modelValue()).toBe("const a = 2;\n");
    });
    expect(captured.editor?.pushStackElement).toHaveBeenCalledTimes(2);
    expect(captured.editor?.setModelValue).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("keeps a reloaded LF text exact and clean in a model Monaco created with CRLF (#4123)", async () => {
    // An empty file gives Monaco no line break to detect, so a Windows user agent creates the
    // model with CRLF. Reloading LF text from disk must not leave a normalized CRLF buffer behind
    // that no longer matches the host's text and is reported as a human edit.
    hostMountControl.modelEol = "\r\n";
    const onContentChange = vi.fn();
    const onLineEndingAdopted = vi.fn();
    const { rerender } = render(
      <KeikoCodeEditor
        {...baseProps({ onContentChange, onLineEndingAdopted, buffer: buildBuffer({ text: "" }) })}
      />,
    );
    await flushMount();
    onContentChange.mockClear();

    rerender(
      <KeikoCodeEditor
        {...baseProps({
          onContentChange,
          onLineEndingAdopted,
          buffer: buildBuffer({ text: "export const e = 'external edit';\n" }),
        })}
      />,
    );

    await waitFor(() => {
      expect(captured.editor?.modelValue()).toBe("export const e = 'external edit';\n");
    });
    expect(captured.editor?.pushEOL).toHaveBeenCalledWith(0);
    // One undo step: the replacement and its line ending share one stack element pair.
    expect(captured.editor?.pushStackElement).toHaveBeenCalledTimes(2);
    expect(onContentChange).not.toHaveBeenCalled();
    expect(onLineEndingAdopted).toHaveBeenCalledExactlyOnceWith("lf", "buffer-sync");
  });

  it("applies a host edit with LF text to a CRLF model as that exact text and origin (#4123)", async () => {
    hostMountControl.modelEol = "\r\n";
    const onContentChange = vi.fn();
    const onLineEndingAdopted = vi.fn();
    render(
      <KeikoCodeEditor
        {...baseProps({
          onContentChange,
          onLineEndingAdopted,
          buffer: buildBuffer({ text: "" }),
          hostEditRequest: { id: "eol-1", text: "const renamed = 1;\n", origin: "applied-patch" },
        })}
      />,
    );

    await waitFor(() => {
      expect(captured.editor?.modelValue()).toBe("const renamed = 1;\n");
    });
    expect(captured.editor?.pushEOL).toHaveBeenCalledWith(0);
    expect(onContentChange).toHaveBeenCalledTimes(1);
    expect(onContentChange).toHaveBeenCalledWith(
      { text: "const renamed = 1;\n", sizeBytes: 19 },
      "applied-patch",
    );
    expect(onLineEndingAdopted).toHaveBeenCalledExactlyOnceWith("lf", "host-edit");
  });

  it("leaves the line ending alone for text without a line break (#4123)", async () => {
    hostMountControl.modelEol = "\r\n";
    const onContentChange = vi.fn();
    const onLineEndingAdopted = vi.fn();
    const { rerender } = render(
      <KeikoCodeEditor
        {...baseProps({ onContentChange, onLineEndingAdopted, buffer: buildBuffer({ text: "" }) })}
      />,
    );
    await flushMount();
    onContentChange.mockClear();

    rerender(
      <KeikoCodeEditor
        {...baseProps({ onContentChange, onLineEndingAdopted, buffer: buildBuffer({ text: "x" }) })}
      />,
    );

    await waitFor(() => {
      expect(captured.editor?.modelValue()).toBe("x");
    });
    expect(captured.editor?.pushEOL).not.toHaveBeenCalled();
    expect(onContentChange).not.toHaveBeenCalled();
    expect(onLineEndingAdopted).not.toHaveBeenCalled();
  });

  it("uses a host-provided accessible editor label", () => {
    render(<KeikoCodeEditor {...baseProps({ ariaLabel: "Editor: src/a.ts in /repo" })} />);
    expect(screen.getByLabelText("Editor: src/a.ts in /repo")).toBeInTheDocument();
  });

  it("does not emit onContentChange when read-only", async () => {
    const onContentChange = vi.fn();
    render(
      <KeikoCodeEditor {...baseProps({ onContentChange, fileModel: buildFileModel(true) })} />,
    );
    const textarea = screen.getByLabelText("Editor: src/a.ts");
    await userEvent.type(textarea, "X");
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("does not emit onContentChange when the buffer is read-only", async () => {
    const onContentChange = vi.fn();
    const buffer = { ...buildBuffer(), readOnly: true };
    render(<KeikoCodeEditor {...baseProps({ onContentChange, buffer })} />);
    const textarea = screen.getByLabelText("Editor: src/a.ts");
    await userEvent.type(textarea, "X");
    expect(onContentChange).not.toHaveBeenCalled();
  });
});

describe("KeikoCodeEditor — save command", () => {
  it("emits onSaveRequested with the file-model identity and current text on Cmd/Ctrl+S", async () => {
    const onSaveRequested = vi.fn();
    const fileModel = buildFileModel();
    render(<KeikoCodeEditor {...baseProps({ onSaveRequested, fileModel })} />);
    await flushMount();
    captured.editor?.runSaveAction();
    expect(onSaveRequested).toHaveBeenCalledTimes(1);
    const request = onSaveRequested.mock.calls[0]?.[0] as EditorSaveRequest;
    expect(request.identity).toBe(fileModel.identity);
    expect(request.content.text).toBe("const a = 1;\n");
    expect(request.content.relativePath).toBe("src/a.ts");
    expect(request.content.sizeBytes).toBe(new TextEncoder().encode("const a = 1;\n").length);
    expect(request.content.truncated).toBe(false);
    expect(request.expectedSavedVersion).toBe(fileModel.savedVersion);
  });

  it("saves the CURRENT text after an edit, not the mount-time text", async () => {
    // Regression guard: `@monaco-editor/react` registers the save action once at mount. The save
    // emitter must read the live buffer (not a closure captured at mount) so Cmd/Ctrl+S persists the
    // latest controlled value rather than silently discarding every edit since mount.
    const onSaveRequested = vi.fn();
    const fileModel = buildFileModel();
    const { rerender } = render(<KeikoCodeEditor {...baseProps({ onSaveRequested, fileModel })} />);
    await flushMount();
    const editedBuffer = buildBuffer({ text: "const a = 2;\n" });
    rerender(
      <KeikoCodeEditor {...baseProps({ onSaveRequested, fileModel, buffer: editedBuffer })} />,
    );
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe("const a = 2;\n");
    expect(request.content.sizeBytes).toBe(new TextEncoder().encode("const a = 2;\n").length);
    expect(request.expectedSavedVersion).toBe(fileModel.savedVersion);
  });

  it("saves what is on screen when the host's buffer has not caught up with the last key", async () => {
    // Cmd/Ctrl+S can land between a key press and the host's re-render. Saving the buffer of the
    // last render wrote one letter less than the screen showed and then called that saved.
    const onSaveRequested = vi.fn();
    render(<KeikoCodeEditor {...baseProps({ onSaveRequested, fileModel: buildFileModel() })} />);
    await flushMount();
    captured.editor?.typeAheadOfHost("const a = 12;\n");
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe("const a = 12;\n");
    expect(request.content.sizeBytes).toBe(new TextEncoder().encode("const a = 12;\n").length);
  });

  it("saves mixed line endings through Monaco normalization and rapid edits", async () => {
    hostMountControl.modelEol = "\r\n";
    const onSaveRequested = vi.fn();
    const onContentChange = vi.fn();
    const buffer = buildBuffer({ text: "eins\r\nzwei\ndrei\r\n" });
    render(<KeikoCodeEditor {...baseProps({ buffer, onContentChange, onSaveRequested })} />);
    await flushMount();
    expect(onContentChange).not.toHaveBeenCalled();
    captured.editor?.typeAheadOfHost("einsX\r\nzwei\r\ndrei\r\n");
    captured.editor?.typeAheadOfHost("einsXY\r\nzwei\r\ndrei\r\n");
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe("einsXY\r\nzwei\ndrei\r\n");
  });

  it("saves the original bytes after undo brings back the only LF", async () => {
    hostMountControl.modelEol = "\r\n";
    const onSaveRequested = vi.fn();
    const text = "a\r\nb\nc\r\n";
    render(<KeikoCodeEditor {...baseProps({ buffer: buildBuffer({ text }), onSaveRequested })} />);
    await flushMount();
    captured.editor?.undoMerge("a\r\nbc\r\n", false);
    captured.editor?.undoMerge("a\r\nb\r\nc\r\n", true);
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe(text);
  });

  it("recovers both minority separators after two separate joins and undos", async () => {
    hostMountControl.modelEol = "\r\n";
    const onSaveRequested = vi.fn();
    const text = "a\r\nb\nc\nd\r\n";
    render(<KeikoCodeEditor {...baseProps({ buffer: buildBuffer({ text }), onSaveRequested })} />);
    await flushMount();
    captured.editor?.typeAheadOfHost("aX\r\nb\r\nc\r\nd\r\n");
    captured.editor?.undoMerge("aX\r\nbc\r\nd\r\n", false);
    captured.editor?.undoMerge("aX\r\nbcd\r\n", false);
    captured.editor?.undoMerge("aX\r\nbc\r\nd\r\n", true);
    captured.editor?.undoMerge("aX\r\nb\r\nc\r\nd\r\n", true);
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe("aX\r\nb\nc\nd\r\n");
  });

  it("goes back to the host's buffer once that has moved on from the last key", async () => {
    const onSaveRequested = vi.fn();
    const fileModel = buildFileModel();
    const props = { onSaveRequested, fileModel };
    const { rerender } = render(<KeikoCodeEditor {...baseProps(props)} />);
    await flushMount();
    captured.editor?.typeAheadOfHost("const a = 12;\n");
    rerender(
      <KeikoCodeEditor
        {...baseProps({ ...props, buffer: buildBuffer({ text: "const b = 3;\n" }) })}
      />,
    );
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe("const b = 3;\n");
  });

  it("never writes a render that is older than the last key press back into the editor", async () => {
    const fileModel = buildFileModel();
    const { rerender } = render(<KeikoCodeEditor {...baseProps({ fileModel })} />);
    await flushMount();
    captured.editor?.typeAheadOfHost("const a = 12;\n");
    captured.editor?.typeAheadOfHost("const a = 123;\n");
    rerender(
      <KeikoCodeEditor
        {...baseProps({ fileModel, buffer: buildBuffer({ text: "const a = 12;\n" }) })}
      />,
    );
    expect(captured.editor?.modelText()).toBe("const a = 123;\n");
    // A text the person never typed is the host's own change, and it is applied.
    rerender(
      <KeikoCodeEditor
        {...baseProps({ fileModel, buffer: buildBuffer({ text: "const b = 3;\n" }) })}
      />,
    );
    expect(captured.editor?.modelText()).toBe("const b = 3;\n");
  });

  it("applies a later host change after two key presses cancelled out unrendered", async () => {
    const fileModel = buildFileModel();
    const onSaveRequested = vi.fn();
    const props = { fileModel, onSaveRequested };
    const { rerender } = render(<KeikoCodeEditor {...baseProps(props)} />);
    await flushMount();
    captured.editor?.typeAheadOfHost("const a = 12;\n");
    captured.editor?.typeAheadOfHost("const a = 1;\n");
    rerender(<KeikoCodeEditor {...baseProps(props)} />);
    rerender(
      <KeikoCodeEditor
        {...baseProps({ ...props, buffer: buildBuffer({ text: "const a = 12;\n" }) })}
      />,
    );
    expect(captured.editor?.modelText()).toBe("const a = 12;\n");
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe("const a = 12;\n");
  });

  it("forgets what was typed once another document is shown", async () => {
    // Both documents hold the same text, and the model of the second one is behind its buffer.
    const onSaveRequested = vi.fn();
    const props = { onSaveRequested, fileModel: buildFileModel() };
    const { rerender } = render(
      <div>
        <KeikoCodeEditor {...baseProps(props)} />
      </div>,
    );
    await flushMount();
    rerender(
      <div>
        <KeikoCodeEditor {...baseProps(props)} />
      </div>,
    );
    captured.editor?.typeAheadOfHost("const a = 12;\n");
    const other = createFileModel(
      { uri: "keiko://doc/b", language: "typescript", version: 1 },
      { readOnly: false },
    );
    const beforeSwap: string[] = [];
    const captureBeforeSwap = (node: HTMLDivElement | null): void => {
      if (node !== null) beforeSwap.push(captured.editor?.modelText() ?? "");
    };
    rerender(
      <div ref={captureBeforeSwap}>
        <KeikoCodeEditor {...baseProps({ ...props, fileModel: other, buffer: buildBuffer() })} />
      </div>,
    );
    expect(beforeSwap).toContain("const a = 12;\n");
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe("const a = 1;\n");
    expect(captured.editor?.modelText()).toBe("const a = 1;\n");
  });

  it("saves a host edit that arrives together with another document", async () => {
    const onSaveRequested = vi.fn();
    const props = { onSaveRequested, fileModel: buildFileModel() };
    const { rerender } = render(<KeikoCodeEditor {...baseProps(props)} />);
    await flushMount();
    const other = createFileModel(
      { uri: "keiko://doc/b", language: "typescript", version: 1 },
      { readOnly: false },
    );
    const text = "const renamed = 1;\n";
    rerender(
      <KeikoCodeEditor
        {...baseProps({
          ...props,
          fileModel: other,
          hostEditRequest: { id: "switch-1", text, origin: "applied-patch" },
        })}
      />,
    );
    captured.editor?.runSaveAction();
    const request = onSaveRequested.mock.calls.at(-1)?.[0] as EditorSaveRequest;
    expect(request.content.text).toBe(text);
  });

  it("does not save a read-only buffer", async () => {
    const onSaveRequested = vi.fn();
    render(
      <KeikoCodeEditor {...baseProps({ onSaveRequested, fileModel: buildFileModel(true) })} />,
    );
    await flushMount();
    captured.editor?.runSaveAction();
    expect(onSaveRequested).not.toHaveBeenCalled();
  });

  it("does not save when the buffer is read-only", async () => {
    const onSaveRequested = vi.fn();
    const buffer = { ...buildBuffer(), readOnly: true };
    render(<KeikoCodeEditor {...baseProps({ onSaveRequested, buffer })} />);
    await flushMount();
    captured.editor?.runSaveAction();
    expect(onSaveRequested).not.toHaveBeenCalled();
  });

  it("runs Monaco format document when the host format request nonce changes", async () => {
    const { rerender } = render(<KeikoCodeEditor {...baseProps({ formatRequestNonce: 0 })} />);
    await flushMount();
    expect(captured.editor?.formatRuns()).toBe(0);

    rerender(<KeikoCodeEditor {...baseProps({ formatRequestNonce: 1 })} />);
    expect(captured.editor?.actionLookups()).toEqual([MONACO_BUILTIN_ACTION_IDS.format]);
    expect(captured.editor?.formatRuns()).toBe(1);

    rerender(<KeikoCodeEditor {...baseProps({ formatRequestNonce: 1 })} />);
    expect(captured.editor?.actionLookups()).toEqual([MONACO_BUILTIN_ACTION_IDS.format]);
    expect(captured.editor?.formatRuns()).toBe(1);
  });

  it("binds the save action to the Ctrl/Cmd+S chord", async () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    await flushMount();
    // The chord wired into addAction must be CtrlCmd (2048) | KeyS (49) — assert the value, not
    // merely that an editor mounted, so a wrong-key mutation is caught.
    expect(captured.editor?.saveKeybinding()).toBe(2048 | 49);
  });
});

describe("KeikoCodeEditor — selection and cursor reporting", () => {
  it("reports cursor moves as 0-based positions", async () => {
    const onCursorChange = vi.fn();
    render(<KeikoCodeEditor {...baseProps({ onCursorChange })} />);
    await flushMount();
    captured.editor?.emitCursor({ lineNumber: 4, column: 7 });
    expect(onCursorChange).toHaveBeenCalledWith({ line: 3, column: 6 } satisfies EditorPosition);
  });

  it("reports a non-empty selection as a 0-based range", async () => {
    const onSelectionChange = vi.fn();
    render(<KeikoCodeEditor {...baseProps({ onSelectionChange })} />);
    await flushMount();
    captured.editor?.emitSelection({
      startLineNumber: 1,
      startColumn: 2,
      endLineNumber: 3,
      endColumn: 5,
      empty: false,
    });
    expect(onSelectionChange).toHaveBeenCalledWith({
      start: { line: 0, column: 1 },
      end: { line: 2, column: 4 },
    } satisfies EditorRange);
  });

  it("reports null for a collapsed selection", async () => {
    const onSelectionChange = vi.fn();
    render(<KeikoCodeEditor {...baseProps({ onSelectionChange })} />);
    await flushMount();
    captured.editor?.emitSelection({
      startLineNumber: 2,
      startColumn: 2,
      endLineNumber: 2,
      endColumn: 2,
      empty: true,
    });
    expect(onSelectionChange).toHaveBeenCalledWith(null);
  });

  it("keeps debug affordances absent by default and mounts only the closed controls when injected", async () => {
    const handlers = {
      continue: vi.fn(),
      pause: vi.fn(),
      stepOver: vi.fn(),
      stepInto: vi.fn(),
      stepOut: vi.fn(),
      stop: vi.fn(),
    };
    const debug = {
      gutter: {
        resolveBreakpoints: (): readonly [] => [],
        labels: {
          toggle: "Toggle Breakpoint",
          conditional: "Toggle Conditional Breakpoint",
          logpoint: "Edit Logpoint",
          enable: "Enable Breakpoint",
          disable: "Disable Breakpoint",
        },
        onToggleBreakpoint: vi.fn(),
        onToggleConditionalBreakpoint: vi.fn(),
        onEditLogpoint: vi.fn(),
        onToggleBreakpointEnabled: vi.fn(),
        onOpenContextMenu: vi.fn(),
      },
      commands: handlers,
    };
    const { rerender } = render(<KeikoCodeEditor {...baseProps()} />);
    await flushMount();
    expect(() => captured.editor?.runAction("keiko.editor.debugContinue", {})).toThrow();

    rerender(<KeikoCodeEditor {...baseProps({ debug })} />);
    await flushMount();
    captured.editor?.runAction("keiko.editor.debugContinue", {});
    captured.editor?.runAction("keiko.editor.debugStop", {});
    expect(handlers.continue).toHaveBeenCalledOnce();
    expect(handlers.stop).toHaveBeenCalledOnce();
    const forbiddenId = ["keiko.editor.debug", "Re", "start"].join("");
    expect(() => captured.editor?.runAction(forbiddenId, {})).toThrow();
  });
});

describe("KeikoCodeEditor — runtime errors", () => {
  it("reports a non-fatal theme-registration failure via onRuntimeError but stays mounted", async () => {
    // jsdom has no --ed-* design tokens, so resolveEditorThemeTokensFromDom throws; the component
    // must surface it through onRuntimeError and keep the editor mounted with Monaco's base theme.
    const onRuntimeError = vi.fn();
    render(<KeikoCodeEditor {...baseProps({ onRuntimeError })} />);
    await flushMount();
    expect(onRuntimeError).toHaveBeenCalled();
    expect(screen.getByLabelText("Editor: src/a.ts")).toBeInTheDocument();
  });

  it("re-applies the theme on a theme-variant change without remounting (Issue 2.2)", async () => {
    // A light/dark toggle must re-theme the SAME live editor (preserving the undo stack + view state),
    // not remount it. The re-apply re-attempts theme registration; in jsdom that surfaces again
    // through onRuntimeError — the observable that the re-theme path ran on the live instance.
    const onRuntimeError = vi.fn();
    const { rerender } = render(
      <KeikoCodeEditor {...baseProps({ onRuntimeError, themeVariant: "dark" })} />,
    );
    await flushMount();
    expect(onRuntimeError).toHaveBeenCalled();
    onRuntimeError.mockClear();

    rerender(<KeikoCodeEditor {...baseProps({ onRuntimeError, themeVariant: "light" })} />);
    await flushMount();
    expect(onRuntimeError).toHaveBeenCalled();
    // Still the same mounted editor — no remount.
    expect(screen.getByLabelText("Editor: src/a.ts")).toBeInTheDocument();
  });
});

describe("KeikoCodeEditor — Monaco language", () => {
  it("infers Monaco language from the file path without changing the governed buffer language", () => {
    const pyBuffer = {
      ...buildBuffer({ relativePath: "scripts/build.py" }),
      language: "plaintext" as const,
    };
    const { rerender } = render(<KeikoCodeEditor {...baseProps({ buffer: pyBuffer })} />);
    expect(captured.language).toBe("python");
    expect(pyBuffer.language).toBe("plaintext");

    const jsonBuffer = {
      ...buildBuffer({ relativePath: "config/settings.json" }),
      language: "plaintext" as const,
    };
    rerender(<KeikoCodeEditor {...baseProps({ buffer: jsonBuffer })} />);
    expect(captured.language).toBe("json");
    expect(jsonBuffer.language).toBe("plaintext");
  });
});

describe("KeikoCodeEditor — lifecycle", () => {
  it("focuses the editor on mount when autoFocus is set", async () => {
    render(<KeikoCodeEditor {...baseProps({ autoFocus: true })} />);
    await flushMount();
    expect(captured.editor?.focus).toHaveBeenCalled();
  });

  it("does not focus when autoFocus is unset", async () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    await flushMount();
    expect(captured.editor?.focus).not.toHaveBeenCalled();
  });

  it("disposes the action and subscriptions on unmount", async () => {
    const { unmount } = render(
      <KeikoCodeEditor {...baseProps({ onCursorChange: vi.fn(), onSelectionChange: vi.fn() })} />,
    );
    await flushMount();
    const editor = captured.editor;
    unmount();
    expect(editor?.disposed.action).toBe(true);
    expect(editor?.disposed.cursor).toBe(true);
    expect(editor?.disposed.selection).toBe(true);
  });
});

describe("KeikoCodeEditor — reference reveal", () => {
  it("focuses, selects, scrolls to, and decorates the requested reference range", async () => {
    render(
      <KeikoCodeEditor
        {...baseProps({
          revealRequest: {
            id: "ref-1",
            range: { start: { line: 49, column: 0 }, end: { line: 56, column: 0 } },
          },
        })}
      />,
    );
    await flushMount();

    const expectedRange = {
      startLineNumber: 50,
      startColumn: 1,
      endLineNumber: 57,
      endColumn: 1,
    };
    expect(captured.editor?.focus).toHaveBeenCalled();
    expect(captured.editor?.setSelection).toHaveBeenCalledWith(expectedRange);
    expect(captured.editor?.setPosition).toHaveBeenCalledWith({
      lineNumber: expectedRange.startLineNumber,
      column: expectedRange.startColumn,
    });
    expect(captured.editor?.revealRangeInCenterIfOutsideViewport).toHaveBeenCalledWith(
      expectedRange,
    );
    expect(captured.editor?.deltaDecorations).toHaveBeenCalledWith(
      [],
      [
        {
          range: expectedRange,
          options: { isWholeLine: true, className: "keiko-editor-reference-target" },
        },
      ],
    );
  });

  it("keeps the cursor on an indented symbol while highlighting its whole line", async () => {
    render(
      <KeikoCodeEditor
        {...baseProps({
          revealRequest: {
            id: "nested-symbol",
            range: { start: { line: 16, column: 2 }, end: { line: 18, column: 3 } },
          },
        })}
      />,
    );
    await flushMount();

    expect(captured.editor?.setSelection).toHaveBeenCalledWith({
      startLineNumber: 17,
      startColumn: 1,
      endLineNumber: 19,
      endColumn: 4,
    });
    expect(captured.editor?.setPosition).toHaveBeenCalledWith({ lineNumber: 17, column: 3 });
  });

  it("replays the same range when the host sends a new reveal request id", async () => {
    const revealRequest = {
      id: "ref-1",
      range: { start: { line: 9, column: 0 }, end: { line: 9, column: 0 } },
    };
    const { rerender } = render(<KeikoCodeEditor {...baseProps({ revealRequest })} />);
    await flushMount();
    const firstRevealCount = captured.editor?.setSelection.mock.calls.length ?? 0;

    rerender(
      <KeikoCodeEditor {...baseProps({ revealRequest: { ...revealRequest, id: "ref-2" } })} />,
    );

    expect(captured.editor?.setSelection).toHaveBeenCalledTimes(firstRevealCount + 1);
    expect(captured.editor?.setSelection).toHaveBeenLastCalledWith({
      startLineNumber: 10,
      startColumn: 1,
      endLineNumber: 10,
      endColumn: 1,
    });
    expect(captured.editor?.setPosition).toHaveBeenLastCalledWith({
      lineNumber: 10,
      column: 1,
    });
  });
});

describe("KeikoCodeEditor — read-only and error rendering", () => {
  it("keeps the editor mounted (copy/select preserved) when read-only", () => {
    render(<KeikoCodeEditor {...baseProps({ fileModel: buildFileModel(true) })} />);
    expect(screen.getByLabelText("Editor: src/a.ts")).toBeInTheDocument();
  });

  it("keeps the editor mounted when a save error is present", () => {
    render(
      <KeikoCodeEditor
        {...baseProps({ saveStatus: "error", saveError: "disk full", fileModel: dirtyFileModel() })}
      />,
    );
    expect(screen.getByLabelText("Editor: src/a.ts")).toBeInTheDocument();
  });

  it("does not mount Monaco when the load failed", () => {
    const onContentChange = vi.fn();
    render(
      <KeikoCodeEditor
        {...baseProps({ onContentChange, loadState: { status: "error", message: "boot failed" } })}
      />,
    );
    expect(screen.queryByLabelText("Editor: src/a.ts")).not.toBeInTheDocument();
    expect(screen.getByTestId("keiko-editor-runtime-error")).toHaveTextContent("boot failed");
    expect(captured.editor).toBeNull();
    expect(onContentChange).not.toHaveBeenCalled();
  });

  it("does not mount Monaco while the local runtime is still loading", () => {
    render(
      <KeikoCodeEditor
        {...baseProps({
          loadingLabel: "Loading recovered text…",
          loadState: { status: "loading" },
        })}
      />,
    );
    expect(screen.queryByLabelText("Editor: src/a.ts")).not.toBeInTheDocument();
    expect(screen.getByTestId("keiko-editor-loading")).toHaveTextContent("Loading recovered text…");
    expect(captured.editor).toBeNull();
  });
});

describe("KeikoCodeEditor — diagnostic overview markers", () => {
  it("renders short rounded marker pills with hover content and click-to-line navigation", async () => {
    const user = userEvent.setup();
    render(
      <KeikoCodeEditor
        {...baseProps({
          buffer: buildBuffer({ text: "const x = 1;\nconst y = x;\n" }),
          provideDiagnostics: () =>
            Promise.resolve({
              request: {
                requestId: "req",
                streamId: "stream",
                sequence: 1,
              },
              diagnostics: [
                {
                  severity: "error",
                  message: "Type error",
                  source: "typescript",
                  code: "2322",
                  range: { start: { line: 1, column: 0 }, end: { line: 1, column: 5 } },
                },
              ],
            }),
        })}
      />,
    );
    await flushMount();

    const overview = await screen.findByTestId("keiko-editor-diagnostic-overview");
    expect(overview).toHaveStyle({ right: "0px", width: "8px", pointerEvents: "none" });
    // The overview stacks through the design token. jsdom 31 resolves a custom property in computed
    // style like a browser (#4517), so the authored declaration is pinned and its resolution proven.
    expect(overview.style.zIndex).toBe("var(--z-tooltip)");
    document.documentElement.style.setProperty("--z-tooltip", "40");
    try {
      expect(getComputedStyle(overview).zIndex).toBe("40");
    } finally {
      document.documentElement.style.removeProperty("--z-tooltip");
    }
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /error diagnostic on line 2 .* type error/i }),
      ).toBeInTheDocument();
    });
    const marker = screen.getByRole("button", {
      name: /error diagnostic on line 2 .* type error/i,
    });
    expect(marker).toHaveAttribute("data-severity", "error");
    expect(marker).not.toHaveAttribute("title");
    expect(marker).toHaveStyle({
      width: "100%",
      height: "4px",
      "border-radius": "999px",
      "pointer-events": "auto",
    });
    // The DOM fixture has no theme variables; inspect the authored token instead of a computed color.
    expect(marker.style.background).toBe("var(--ed-error, var(--feedback-danger, var(--danger)))");
    expect(screen.getByText("Type error")).toHaveClass("keiko-editor-diagnostic-tooltip-message");
    expect(screen.getByText("Line 2 · typescript(2322)")).toHaveClass(
      "keiko-editor-diagnostic-tooltip-meta",
    );

    await user.click(marker);
    const expectedRange = {
      startLineNumber: 2,
      startColumn: 1,
      endLineNumber: 2,
      endColumn: 6,
    };
    expect(captured.editor?.focus).toHaveBeenCalled();
    expect(captured.editor?.setSelection).toHaveBeenCalledWith(expectedRange);
    expect(captured.editor?.setPosition).toHaveBeenCalledWith({
      lineNumber: expectedRange.startLineNumber,
      column: expectedRange.startColumn,
    });
    expect(captured.editor?.revealRangeInCenterIfOutsideViewport).toHaveBeenCalledWith(
      expectedRange,
    );
  });

  it("counts lines correctly around a supplementary-plane character (feeds the marker position denominator)", () => {
    // "😀" is 2 UTF-16 code units; the newline scan must still find exactly the 3 "\n"
    // separators that follow it, regardless of whether it inspects code units or code points.
    expect(countLines("😀 line one\nline two\nline three\n")).toBe(4);
    expect(countLines("plain\ntext\n")).toBe(3);
  });
});

describe("KeikoCodeEditor — max size", () => {
  it("renders a read-only limit notice for an oversized buffer", () => {
    const buffer = buildBuffer({ sizeBytes: 999_999, truncated: true });
    render(<KeikoCodeEditor {...baseProps({ buffer })} />);
    expect(screen.getByTestId("keiko-editor-limit")).toBeInTheDocument();
  });

  it("forces the editor read-only when truncated", () => {
    const buffer = buildBuffer({ truncated: true });
    render(<KeikoCodeEditor {...baseProps({ buffer })} />);
    expect(screen.getByLabelText("Editor: src/a.ts")).toHaveAttribute("readonly");
  });

  it("forces read-only and blocks save when sizeBytes exceeds maxSizeBytes without truncation", async () => {
    const onContentChange = vi.fn();
    const onSaveRequested = vi.fn();
    const buffer = buildBuffer({ sizeBytes: 999_999, truncated: false });
    render(
      <KeikoCodeEditor
        {...baseProps({ buffer, maxSizeBytes: 128, onContentChange, onSaveRequested })}
      />,
    );
    const textarea = screen.getByLabelText("Editor: src/a.ts");
    expect(textarea).toHaveAttribute("readonly");
    expect(screen.getByTestId("keiko-editor-limit")).toBeInTheDocument();
    await userEvent.type(textarea, "X");
    expect(onContentChange).not.toHaveBeenCalled();
    await flushMount();
    captured.editor?.runSaveAction();
    expect(onSaveRequested).not.toHaveBeenCalled();
  });
});

describe("KeikoCodeEditor — layout stability", () => {
  it("renders a sized container and a sized loading box (no layout shift)", () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    const shell = screen.getByTestId("keiko-code-editor");
    expect(shell).toHaveStyle({ height: "100%" });
  });
});

describe("KeikoCodeEditor — completion bridge (#1199)", () => {
  it("registers a completion provider per governed language when a resolver is supplied", async () => {
    const provideCompletions = vi.fn();
    render(<KeikoCodeEditor {...baseProps({ provideCompletions })} />);
    await flushMount();
    expect(captured.completion.map((r) => r.language)).toEqual(["typescript", "javascript"]);
  });

  // #4491: a reload shows the loading placeholder, so the Monaco editor is replaced while this
  // component stays mounted. Monaco language providers are global; an undisposed set from the
  // replaced editor answered every request again (inlay hints shown twice, then three times).
  it("releases the providers of an editor that a reload replaced", async () => {
    const provideCompletions = vi.fn();
    const { rerender } = render(<KeikoCodeEditor {...baseProps({ provideCompletions })} />);
    await flushMount();
    rerender(
      <KeikoCodeEditor {...baseProps({ provideCompletions, loadState: { status: "loading" } })} />,
    );
    rerender(<KeikoCodeEditor {...baseProps({ provideCompletions })} />);
    await flushMount();
    expect(captured.completion.map((r) => r.language)).toEqual([
      "typescript",
      "javascript",
      "typescript",
      "javascript",
    ]);
    expect(captured.completion.map((r) => vi.mocked(r.dispose).mock.calls.length)).toEqual([
      1, 1, 0, 0,
    ]);
  });

  it("registers no completion provider when the host supplies no resolver", async () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    await flushMount();
    expect(captured.completion).toEqual([]);
  });

  it("bridges a Monaco completion call to the host resolver and renders the returned items", async () => {
    const provideCompletions = vi
      .fn()
      .mockImplementation((query: { request: { request: unknown }; documentText: string }) =>
        Promise.resolve({
          request: query.request.request,
          items: [
            {
              label: "render",
              kind: "function",
              insertText: "render()",
              provenance: { origin: "deterministic-completion" },
            },
          ],
          isIncomplete: false,
          provenance: { sources: ["deterministic-language-service"], modelMode: "deterministic" },
        }),
      );
    render(<KeikoCodeEditor {...baseProps({ provideCompletions })} />);
    await flushMount();
    const registration = captured.completion[0];
    expect(registration).toBeDefined();
    if (registration === undefined) return;
    const list = await registration.provider.provideCompletionItems(
      {
        getValue: () => "const a = 1;\n",
        getWordUntilPosition: () => ({ startColumn: 1, endColumn: 1 }),
        uri: { toString: () => "keiko://doc/a" },
      },
      { lineNumber: 1, column: 1 },
      { triggerKind: 0 },
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: vi.fn() }) },
    );
    expect(provideCompletions).toHaveBeenCalledTimes(1);
    const [query] = provideCompletions.mock.calls[0] as [{ documentText: string }];
    expect(query.documentText).toBe("const a = 1;\n");
    expect(list.suggestions.map((s) => s.label)).toEqual(["render"]);
  });
});

describe("KeikoCodeEditor — navigation/action/signature providers (#2104)", () => {
  function definitionResolver(): EditorDefinitionResolver {
    return (query) => Promise.resolve({ request: query.request.request, locations: [] });
  }
  function referencesResolver(): EditorReferencesResolver {
    return (query) =>
      Promise.resolve({
        request: query.request.request,
        locations: [],
        includesDeclaration: true,
      });
  }
  function codeActionsResolver(): EditorCodeActionsResolver {
    return (query) => Promise.resolve({ request: query.request.request, actions: [] });
  }
  function signatureHelpResolver(): EditorSignatureHelpResolver {
    return (query) =>
      Promise.resolve({
        request: query.request.request,
        signatures: [],
        activeSignature: null,
        activeParameter: null,
      });
  }
  function navigationProps(): Partial<KeikoCodeEditorProps> {
    return {
      provideDefinition: definitionResolver(),
      provideReferences: referencesResolver(),
      provideCodeActions: codeActionsResolver(),
      provideSignatureHelp: signatureHelpResolver(),
    };
  }

  it("registers a definition/references/codeActions/signatureHelp provider per governed language when the resolver props are supplied", async () => {
    render(<KeikoCodeEditor {...baseProps(navigationProps())} />);
    await flushMount();
    expect(captured.definition.map((r) => r.language)).toEqual(["typescript", "javascript"]);
    expect(captured.references.map((r) => r.language)).toEqual(["typescript", "javascript"]);
    expect(captured.codeActions.map((r) => r.language)).toEqual(["typescript", "javascript"]);
    expect(captured.signatureHelp.map((r) => r.language)).toEqual(["typescript", "javascript"]);
  });

  it("registers no navigation/action/signature providers when the host supplies no resolvers", async () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    await flushMount();
    expect(captured.definition).toEqual([]);
    expect(captured.references).toEqual([]);
    expect(captured.codeActions).toEqual([]);
    expect(captured.signatureHelp).toEqual([]);
  });

  it("disposes every definition/references/codeActions/signatureHelp registration on unmount", async () => {
    const { unmount } = render(<KeikoCodeEditor {...baseProps(navigationProps())} />);
    await flushMount();
    expect(captured.definition.every((r) => r.disposed())).toBe(false);
    expect(captured.references.every((r) => r.disposed())).toBe(false);
    expect(captured.codeActions.every((r) => r.disposed())).toBe(false);
    expect(captured.signatureHelp.every((r) => r.disposed())).toBe(false);

    unmount();

    expect(captured.definition.every((r) => r.disposed())).toBe(true);
    expect(captured.references.every((r) => r.disposed())).toBe(true);
    expect(captured.codeActions.every((r) => r.disposed())).toBe(true);
    expect(captured.signatureHelp.every((r) => r.disposed())).toBe(true);
  });

  it("disposes navigation/action/signature providers when their resolver props are removed", async () => {
    const { rerender } = render(<KeikoCodeEditor {...baseProps(navigationProps())} />);
    await flushMount();
    expect(captured.definition).toHaveLength(2);

    rerender(<KeikoCodeEditor {...baseProps()} />);
    await flushMount();

    await waitFor(() => {
      expect(captured.definition.every((r) => r.disposed())).toBe(true);
    });
    expect(captured.definition).toHaveLength(2);
    expect(captured.references.every((r) => r.disposed())).toBe(true);
    expect(captured.codeActions.every((r) => r.disposed())).toBe(true);
    expect(captured.signatureHelp.every((r) => r.disposed())).toBe(true);

    rerender(<KeikoCodeEditor {...baseProps(navigationProps())} />);
    await flushMount();

    await waitFor(() => {
      expect(captured.definition).toHaveLength(4);
    });
    expect(captured.definition.slice(2).every((r) => r.disposed())).toBe(false);
    expect(captured.references.slice(2).every((r) => r.disposed())).toBe(false);
    expect(captured.codeActions.slice(2).every((r) => r.disposed())).toBe(false);
    expect(captured.signatureHelp.slice(2).every((r) => r.disposed())).toBe(false);
  });
});

describe("KeikoCodeEditor — large-file degraded mode (Issue #1207)", () => {
  it("passes normal Monaco options for a small buffer", () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    expect(captured.options?.bracketPairColorization).toEqual({ enabled: true });
    expect(captured.options?.folding).toBe(true);
    expect(captured.options?.largeFileOptimizations).toBe(true);
  });

  it("keeps Monaco models across unmount so the bounded registry owns disposal", () => {
    render(<KeikoCodeEditor {...baseProps()} />);
    expect(captured.keepCurrentModel).toBe(true);
  });

  it("passes degraded Monaco options for a buffer over the 500 KB size threshold", () => {
    const text = "x".repeat(600_000);
    const buffer = buildBuffer({ text, sizeBytes: 600_000 });
    render(<KeikoCodeEditor {...baseProps({ buffer })} />);
    expect(captured.options?.bracketPairColorization).toEqual({ enabled: false });
    expect(captured.options?.folding).toBe(false);
    expect(captured.options?.matchBrackets).toBe("never");
    expect(captured.options?.renderWhitespace).toBe("none");
    expect(captured.options?.largeFileOptimizations).toBe(true);
  });

  it("passes degraded Monaco options for a buffer over the 10,000-line threshold", () => {
    const text = "x\n".repeat(10_001);
    const buffer = buildBuffer({ text, sizeBytes: new TextEncoder().encode(text).length });
    render(<KeikoCodeEditor {...baseProps({ buffer })} />);
    expect(captured.options?.folding).toBe(false);
    expect(captured.options?.bracketPairColorization).toEqual({ enabled: false });
  });
});
