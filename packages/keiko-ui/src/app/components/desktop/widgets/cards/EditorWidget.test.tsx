import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { resetFilesNavigationEvidenceForTests } from "@/lib/files-navigation-evidence";
import { useEffect, useLayoutEffect, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDiagnostic } from "@oscharko-dev/keiko-editor";
import type {
  EditorCompletionWireResponse,
  EditorInlineCompletionWireResponse,
  FilesContentResponse,
  LanguageServiceCapabilities,
} from "../../../../../lib/types";
import {
  ApiError,
  fetchEditorLanguageCapabilities,
  fetchEditorSettings,
  fetchWorkspaceSnippets,
  fetchFilesContent,
  fetchFilesPreview,
  fetchGitStatus,
  reportEditorInlineCompletionTelemetry,
  requestEditorCompletion,
  requestEditorCodeActions,
  requestEditorDefinition,
  requestEditorTypeDefinition,
  requestEditorImplementation,
  requestEditorCallHierarchy,
  requestEditorInlayHints,
  requestEditorSemanticTokens,
  requestEditorDiagnostics,
  requestEditorFormatting,
  requestEditorHover,
  requestEditorInlineCompletion,
  requestEditorReferences,
  requestEditorRenameApply,
  requestEditorRenamePrepare,
  requestEditorSignatureHelp,
  requestEditorSymbols,
  saveFilesContent,
  mutateWorkspaceSnippets,
  postEditorBufferSafetyRequest,
} from "../../../../../lib/api";
import type {
  EditorM7CommandDefinition,
  EditorM7SettingId,
  EditorM7SettingValue,
  EditorM11SettingsSnapshot,
  EditorM7WorkspaceSnippetSnapshot,
  EditorHotExitSnapshotV1,
} from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_M7_SCHEMA_VERSION,
  EDITOR_M7_SETTING_REGISTRY,
} from "@oscharko-dev/keiko-contracts/runtime/editor-m7";
import { EDITOR_M7_SNIPPET_COLLECTION_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-snippets";
import { EDITOR_HOT_EXIT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-hot-exit";
import { resolveEditorM11Settings } from "@oscharko-dev/keiko-contracts/runtime/editor-m11-settings";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages, translateOptionalWidget } from "@/lib/optional-widget-i18n";
import type { EditorSurfaceProps } from "./EditorSurface";
import type { EditorDiffSurfaceProps } from "./EditorDiffSurface";
import EditorRuntimeWidget from "./EditorRuntimeWidget";
import {
  setClientDiagnosticWriter,
  resetClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { editorShortcutCommandId } from "./EditorWidget";
import {
  dispatchableWorkspaceShortcutsForContext,
  type EffectiveKeyboardShortcutRegistry,
} from "../../keyboardShortcutsRegistry";
import { requestEditorBufferReconciliation } from "./editor-buffer-reconciliation-events";
import { getEditorProblems, resetEditorProblemsStoreForTests } from "./editorProblemsStore";
import { resetSharedEventSourcesForTests } from "./sharedEventSource";
import { resetEditorBufferSafetyForTests } from "./useEditorBufferSafety";
import { resetEditorVerificationRunStateForTests } from "./useEditorVerificationRun";
import {
  useWorkspaceReplaceBuffers,
  WorkspaceReplaceBufferProvider,
} from "../../WorkspaceReplaceBufferContext";
import {
  deleteEditorHotExitSnapshot,
  readEditorHotExitSnapshot,
  writeEditorHotExitSnapshot,
} from "./editorHotExitStore";

vi.mock("../../SupportReportButton", () => ({
  SupportReportButton: ({ correlationId }: { readonly correlationId?: string }): ReactElement => (
    <button type="button" data-testid="load-report-correlation">
      {correlationId}
    </button>
  ),
}));

const disposeAllUnattachedEditorModels = vi.hoisted(() => vi.fn());
const disposeEditorModelRegistryRoot = vi.hoisted(() => vi.fn());

vi.mock("@oscharko-dev/keiko-editor", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  disposeAllUnattachedEditorModels,
  disposeEditorModelRegistryRoot,
}));

vi.mock("@/lib/browser-stream-capacity", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browser-stream-capacity")>()),
  acquirePersistentBrowserStreamCapacity: vi.fn((onGranted: () => void): (() => void) => {
    onGranted();
    return (): void => undefined;
  }),
}));

vi.mock("../../../../../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
  return {
    ...actual,
    fetchEditorLanguageCapabilities: vi.fn(),
    fetchEditorSettings: vi.fn(),
    fetchWorkspaceSnippets: vi.fn(),
    fetchFilesContent: vi.fn(),
    fetchFilesPreview: vi.fn(),
    fetchGitStatus: vi.fn(),
    saveFilesContent: vi.fn(),
    mutateWorkspaceSnippets: vi.fn(),
    requestEditorCompletion: vi.fn(),
    requestEditorInlineCompletion: vi.fn(),
    reportEditorInlineCompletionTelemetry: vi.fn(() => Promise.resolve()),
    requestEditorDiagnostics: vi.fn(),
    requestEditorHover: vi.fn(),
    requestEditorSymbols: vi.fn(),
    requestEditorFormatting: vi.fn(),
    requestEditorDefinition: vi.fn(),
    requestEditorTypeDefinition: vi.fn(),
    requestEditorImplementation: vi.fn(),
    requestEditorCallHierarchy: vi.fn(),
    requestEditorInlayHints: vi.fn(),
    requestEditorSemanticTokens: vi.fn(),
    requestEditorReferences: vi.fn(),
    requestEditorRenamePrepare: vi.fn(),
    requestEditorRenameApply: vi.fn(),
    requestEditorCodeActions: vi.fn(),
    requestEditorSignatureHelp: vi.fn(),
    postEditorBufferSafetyRequest: vi.fn(),
  };
});

// The hot-exit store reaches IndexedDB, which jsdom does not provide. Mock it so recovery snapshots
// can be injected deterministically; reads default to "no snapshot" to match the unmocked degraded
// behaviour the rest of the suite relies on.
vi.mock("./editorHotExitStore", () => ({
  readEditorHotExitSnapshot: vi.fn(() => Promise.resolve(null)),
  writeEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
  deleteEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
}));

// The real surface dynamically imports `monaco-editor`, which cannot run in jsdom. Replace
// `next/dynamic` with a probe that captures the host-driven props and lets the test drive the
// editor's intent callbacks — exercising the host's load/save/conflict/dirty wiring directly.
const surface: { props: EditorSurfaceProps | null; mounts: number; unmounts: number } = {
  props: null,
  mounts: 0,
  unmounts: 0,
};
const diffSurface: { props: EditorDiffSurfaceProps | null; mounts: number; unmounts: number } = {
  props: null,
  mounts: 0,
  unmounts: 0,
};
// Lazily loaded editor chunks reach the `next/dynamic` stand-ins below in declaration order.
vi.mock(
  "@/lib/client-only-component",
  () => import("@/test-utils/client-only-component-via-dynamic"),
);
vi.mock("next/dynamic", () => ({
  default: () => {
    function EditorSurfaceProbe(props: EditorSurfaceProps): ReactElement {
      // Counted in a layout effect, which runs in the commit that inserts the element. A passive
      // effect ran after it, so `findByTestId` could resolve on a tree whose mount was not counted
      // yet: "probe counter isolation" failed that way under CI load (run 34578159771).
      useLayoutEffect(() => {
        surface.mounts += 1;
        return (): void => {
          surface.unmounts += 1;
        };
      }, []);
      surface.props = props;
      return <div data-testid="editor-surface" />;
    }
    return EditorSurfaceProbe;
  },
}));

// EditorDiffSurface is statically imported since the workbench bundle split, so the probe mocks
// the module itself instead of riding the next/dynamic loader.
vi.mock("./EditorDiffSurface", () => ({
  default: function EditorDiffSurfaceProbe(props: EditorDiffSurfaceProps): ReactElement {
    // A layout effect for the same reason as EditorSurfaceProbe's: counted in the mounting commit.
    useLayoutEffect(() => {
      diffSurface.mounts += 1;
      return (): void => {
        diffSurface.unmounts += 1;
      };
    }, []);
    diffSurface.props = props;
    return <div data-testid="editor-diff-surface" />;
  },
}));

// The content-free document version the loaded fixture reports; the host captures it and sends it
// back as the version-aware baseVersion token on save (Issue #1197).
const BASE_VERSION = { sizeBytes: 12, modifiedAt: 1, contentHash: "a".repeat(64) };
const LANGUAGE_CAPABILITIES: LanguageServiceCapabilities = {
  schemaVersion: "1",
  providers: [
    {
      id: "typescript",
      languages: ["typescript", "javascript"],
      operations: [
        "diagnostics",
        "completion",
        "hover",
        "symbols",
        "formatting",
        "definition",
        "typeDefinition",
        "implementation",
        "references",
        "callHierarchy",
        "inlayHints",
        "codeActions",
        "signatureHelp",
        "renamePrepare",
        "renameApply",
      ],
      availability: "available",
    },
  ],
};

type AgentEventListener = EventListenerOrEventListenerObject;

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly close = vi.fn();
  readonly removeEventListener = vi.fn((type: string, listener: AgentEventListener): void => {
    this.listeners.get(type)?.delete(listener);
  });
  private readonly listeners = new Map<string, Set<AgentEventListener>>();
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
    queueMicrotask(() => {
      const event = new Event("open");
      for (const listener of this.listeners.get("open") ?? []) {
        if (typeof listener === "function") listener(event);
        else listener.handleEvent(event);
      }
    });
  }

  addEventListener(type: string, listener: AgentEventListener): void {
    const listeners = this.listeners.get(type) ?? new Set<AgentEventListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, data: unknown): void {
    const event = new MessageEvent<string>(type, { data: JSON.stringify(data) });
    for (const listener of this.listeners.get(type) ?? []) {
      if (typeof listener === "function") listener(event);
      else listener.handleEvent(event);
    }
  }
}

const ORIGINAL_EVENT_SOURCE = globalThis.EventSource;

function installFakeEventSource(): typeof FakeEventSource {
  FakeEventSource.instances = [];
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    value: FakeEventSource,
  });
  return FakeEventSource;
}

function restoreEventSource(): void {
  if (ORIGINAL_EVENT_SOURCE === undefined) {
    Reflect.deleteProperty(globalThis, "EventSource");
    return;
  }
  Object.defineProperty(globalThis, "EventSource", {
    configurable: true,
    value: ORIGINAL_EVENT_SOURCE,
  });
}

function workspaceWatchEventSources(
  sources: readonly FakeEventSource[],
): readonly FakeEventSource[] {
  return sources.filter((source) => source.url.startsWith("/api/editor/workspace-watch/events"));
}

function requireWorkspaceSnapshot(source: FakeEventSource | undefined, sequence = 9): void {
  act(() => {
    source?.emit("editor-watch:snapshot-required", {
      schemaVersion: "1",
      sequence,
      rootToken: ["01234567", "89abcdef"].join(""),
      nativeWatcherCount: 1,
      subscriberCount: 1,
      queueDepth: 0,
      replayCapacity: 100,
      replayOldestSequence: sequence,
      eventCount: sequence,
      requiresSnapshot: true,
      health: "healthy",
      degradedReasons: [],
    });
  });
}

function fileResponse(over?: Partial<FilesContentResponse>): FilesContentResponse {
  return {
    root: "/repo",
    path: "src/app.ts",
    name: "app.ts",
    sizeBytes: 12,
    modifiedAt: 1,
    extension: "ts",
    mime: "text/plain",
    symlink: false,
    content: "const value = 1;\n",
    maxBytes: 1_000_000,
    session: { schemaVersion: "1", version: BASE_VERSION },
    ...over,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve: (value): void => {
      if (resolvePromise === undefined) throw new Error("deferred promise was not initialized");
      resolvePromise(value);
    },
  };
}

function editorSettingsSnapshot(
  values: Readonly<Partial<Record<EditorM7SettingId, EditorM7SettingValue>>> = {},
): EditorM11SettingsSnapshot {
  return {
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    storeState: "ready",
    userRevision: 1,
    workspaceRevision: 0,
    revision: 1_000_000,
    etag: '"edm7-1-0-test"',
    root: "/repo",
    definitions: EDITOR_M7_SETTING_REGISTRY,
    settings: resolveEditorM11Settings({ user: { scope: "user", values } }),
    eventSequence: 1,
  };
}

function recoverySnapshotFixture(over?: Partial<EditorHotExitSnapshotV1>): EditorHotExitSnapshotV1 {
  return {
    schemaVersion: EDITOR_HOT_EXIT_SCHEMA_VERSION,
    workspaceRoot: "/repo",
    relativePath: "src/app.ts",
    content: "recovered edits\n",
    baseVersion: BASE_VERSION,
    contentHash: "b".repeat(64),
    // Matches BASE_VERSION.contentHash by default → the on-disk file is unchanged since the snapshot.
    savedContentHash: "a".repeat(64),
    updatedAt: 1,
    paneId: "pane-1",
    windowId: "editor-test",
    ...over,
  };
}

function workspaceSnippetSnapshot(
  over: Partial<EditorM7WorkspaceSnippetSnapshot> = {},
): EditorM7WorkspaceSnippetSnapshot {
  return {
    schemaVersion: EDITOR_M7_SNIPPET_COLLECTION_VERSION,
    storeState: "absent",
    revision: 0,
    etag: '"edsn-0-test"',
    workspaceFingerprint: "a".repeat(64),
    snippets: [],
    ...over,
  };
}

afterEach(() => {
  resetClientDiagnosticWriter();
  delete document.documentElement.dataset.theme;
  restoreEventSource();
  resetSharedEventSourcesForTests();
  resetEditorProblemsStoreForTests();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
  vi.clearAllMocks();
});

beforeEach(() => {
  window.sessionStorage.clear();
  resetEditorBufferSafetyForTests();
  vi.mocked(postEditorBufferSafetyRequest).mockImplementation((request) =>
    Promise.resolve(
      request.kind === "buffer-release"
        ? { snapshot: null }
        : {
            snapshot: request.snapshot,
            ...(request.bufferSnapshotCapability === undefined
              ? { bufferSnapshotCapability: "s".repeat(43) }
              : {}),
          },
    ),
  );
  // Zeroed HERE, not in `afterEach`: Testing Library's automatic cleanup unmounts the previous
  // test's tree from its own `afterEach`, which runs after this file's, so resetting there left
  // the tear-down to land in the next test's baseline. `beforeEach` is the only point nothing
  // else can run before the test body.
  surface.props = null;
  surface.mounts = 0;
  surface.unmounts = 0;
  diffSurface.props = null;
  diffSurface.mounts = 0;
  diffSurface.unmounts = 0;
  vi.mocked(fetchEditorLanguageCapabilities).mockResolvedValue(LANGUAGE_CAPABILITIES);
  vi.mocked(fetchEditorSettings).mockResolvedValue(editorSettingsSnapshot());
  vi.mocked(fetchWorkspaceSnippets).mockResolvedValue(workspaceSnippetSnapshot());
  vi.mocked(mutateWorkspaceSnippets).mockResolvedValue({
    kind: "ok",
    changed: false,
    revision: 0,
    etag: '"edsn-0-test"',
    snapshot: workspaceSnippetSnapshot(),
  });
  vi.mocked(fetchGitStatus).mockResolvedValue({
    schemaVersion: "1",
    root: "/repo",
    state: "available",
    available: true,
    detached: false,
    clean: true,
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    conflictedCount: 0,
    changes: [],
    truncated: false,
    maxChanges: 500,
  });
  vi.mocked(fetchFilesContent).mockReset().mockResolvedValue(fileResponse());
  vi.mocked(fetchFilesPreview).mockReset();
  vi.mocked(saveFilesContent).mockResolvedValue(fileResponse());
  vi.mocked(requestEditorSymbols).mockResolvedValue({ symbols: [], truncated: false });
  vi.mocked(requestEditorSemanticTokens).mockResolvedValue({
    schemaVersion: "1",
    supported: false,
  });
});

async function renderLoaded(
  props: Partial<Parameters<typeof EditorRuntimeWidget>[0]> = {},
): Promise<ReturnType<typeof render>> {
  vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
  const view = render(
    <EditorRuntimeWidget windowId="editor-test" root="/repo" file="src/app.ts" {...props} />,
  );
  await screen.findByTestId("editor-surface");
  return view;
}

interface DeferredWatchReconciliation {
  readonly pendingRead: Deferred<FilesContentResponse>;
  readonly saved: FilesContentResponse;
  readonly view: ReturnType<typeof render>;
}

async function beginDeferredWatchReconciliation(): Promise<DeferredWatchReconciliation> {
  const FakeSource = installFakeEventSource();
  const view = await renderLoaded();
  await waitFor(() => expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1));
  const saved = fileResponse({
    modifiedAt: 2,
    sizeBytes: 17,
    content: "const value = 2;\n",
    session: {
      schemaVersion: "1",
      version: { sizeBytes: 17, modifiedAt: 2, contentHash: "b".repeat(64) },
    },
  });
  vi.mocked(saveFilesContent).mockResolvedValueOnce(saved);
  act(() => {
    surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
  });
  await userEvent.click(await screen.findByRole("button", { name: "Save" }));
  await waitFor(() => expect(surface.props?.saveStatus).toBe("saved"));

  const pendingRead = deferred<FilesContentResponse>();
  vi.mocked(fetchFilesContent).mockReturnValueOnce(pendingRead.promise);
  act(() => {
    workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
      schemaVersion: "1",
      sequence: 5,
      kind: "changed",
      relativePath: "src/app.ts",
      sizeBytes: 17,
      modifiedAt: 2,
      metadataHash: "0011223344556677",
    });
  });
  await waitFor(() =>
    expect(fetchFilesContent).toHaveBeenLastCalledWith("/repo", "src/app.ts", expect.any(String)),
  );
  return { pendingRead, saved, view };
}

type ReplaceBufferRegistry = NonNullable<ReturnType<typeof useWorkspaceReplaceBuffers>>;

function CaptureReplaceRegistry({
  onCapture,
}: {
  readonly onCapture: (registry: ReplaceBufferRegistry) => void;
}): ReactElement | null {
  const registry = useWorkspaceReplaceBuffers();
  useEffect(() => {
    if (registry !== null) onCapture(registry);
  }, [onCapture, registry]);
  return null;
}

function loadedIdentity(): EditorSurfaceProps["fileModel"]["identity"] {
  const identity = surface.props?.fileModel.identity;
  if (identity === undefined) {
    throw new Error("editor identity unavailable");
  }
  return identity;
}

function editorStatusField(id: string): Element | null {
  return screen.getByTestId("editor-status-bar").querySelector(`[data-field="${id}"]`);
}

describe("EditorWidget — empty state", () => {
  it("renders an honest empty state and mounts no editor until a file is opened", () => {
    render(<EditorRuntimeWidget />);
    expect(screen.getByRole("note")).toHaveTextContent(/choose a file from the project tree/i);
    expect(screen.queryByTestId("editor-surface")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("localizes the empty editor state in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");

    render(
      <I18nProvider>
        <EditorRuntimeWidget />
      </I18nProvider>,
    );

    await waitFor(() =>
      expect(screen.getByRole("note")).toHaveTextContent(
        "Wähle im Projektbaum eine Datei aus, um mit der Bearbeitung zu beginnen.",
      ),
    );
  });
});

// Testing Library's automatic cleanup unmounts the previous test's tree from its OWN `afterEach`,
// which runs AFTER the reset below, so every counter the probes keep leaks one tear-down into the
// next test. Observed directly: a test whose `mounts` had correctly reset to 0 still saw the
// previous tree's unmount. The counters therefore have to be zeroed where nothing can run before
// the test body — `beforeEach` — not after it.
describe("probe counter isolation", () => {
  it("leaves a tree mounted for the next test to observe", async () => {
    await renderLoaded();
    expect(surface.mounts).toBe(1);
  });

  it("starts with counters nobody else has touched", () => {
    expect({ mounts: surface.mounts, unmounts: surface.unmounts }).toEqual({
      mounts: 0,
      unmounts: 0,
    });
  });
});

describe("EditorWidget — load", () => {
  it("loads the file and drives the editor surface with a ready buffer", async () => {
    await renderLoaded();
    expect(fetchFilesContent).toHaveBeenCalledWith("/repo", "src/app.ts", expect.any(String));
    expect(surface.props?.fileLoadState.status).toBe("ready");
    expect(surface.props?.buffer.content.text).toBe("const value = 1;\n");
    expect(surface.props?.buffer.content.relativePath).toBe("src/app.ts");
    expect(surface.props?.fileModel.identity.language).toBe("typescript");
    expect(surface.props?.fileModel.identity.uri).toMatch(
      /^keiko-editor:\/\/workspace\/editor-test\/[0-9a-f]{8}\/src\/app\.ts$/,
    );
    expect(surface.props?.ariaLabel).toBe("Editor: src/app.ts in /repo");
    expect(surface.props?.modifiedAt).toBe(1);
    expect(screen.getByRole("button", { name: "Save" })).toHaveAttribute("aria-disabled", "true");
  });

  it("uses a distinct Monaco model identity for two editor windows on the same file", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse());
    const loadedUris: string[] = [];
    const { unmount } = render(
      <EditorRuntimeWidget windowId="editor-a" root="/repo" file="src/app.ts" />,
    );
    await waitFor(() => {
      const uri = surface.props?.fileModel.identity.uri;
      expect(uri).toContain("/editor-a/");
      loadedUris[0] = uri ?? "";
    });
    unmount();

    render(<EditorRuntimeWidget windowId="editor-b" root="/repo" file="src/app.ts" />);
    await waitFor(() => {
      const uri = surface.props?.fileModel.identity.uri;
      expect(uri).toContain("/editor-b/");
      loadedUris[1] = uri ?? "";
    });

    expect(loadedUris[0]).toMatch(/^keiko-editor:\/\/workspace\/editor-a\//);
    expect(loadedUris[1]).toMatch(/^keiko-editor:\/\/workspace\/editor-b\//);
    expect(loadedUris[0]).not.toBe(loadedUris[1]);
    expect(fetchFilesContent).toHaveBeenCalledWith("/repo", "src/app.ts", expect.any(String));
  });

  it("joins a response-free load failure to the request and keeps structured evidence", async () => {
    const records: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta !== undefined) records.push(meta);
    });
    try {
      vi.mocked(fetchFilesContent).mockRejectedValueOnce(
        new DOMException("Load timeout", "TimeoutError"),
      );
      render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
      await screen.findByRole("button", { name: "Retry" });
      const correlation = vi.mocked(fetchFilesContent).mock.calls[0]?.[2];
      expect(correlation).toEqual(expect.any(String));
      expect(records).toContainEqual(
        expect.objectContaining({
          correlationId: correlation,
          errorKind: "timeout",
          errorEvidence: expect.objectContaining({ errorClass: "TimeoutError" }),
        }),
      );
      expect(screen.getByTestId("load-report-correlation").textContent).toBe(correlation);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("restores each failed document's own report correlation from its session", async () => {
    const failureA = Object.assign(new ApiError("READ_FAILED", "Read failed A", 503), {
      correlationId: "failed-document-a",
    });
    const failureB = Object.assign(new ApiError("READ_FAILED", "Read failed B", 503), {
      correlationId: "failed-document-b",
    });
    vi.mocked(fetchFilesContent).mockRejectedValueOnce(failureA).mockRejectedValueOnce(failureB);
    const view = render(
      <EditorRuntimeWidget root="/repo" file="a.ts" openFiles={["a.ts", "b.ts"]} />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("load-report-correlation").textContent).toBe("failed-document-a"),
    );
    view.rerender(<EditorRuntimeWidget root="/repo" file="b.ts" openFiles={["a.ts", "b.ts"]} />);
    await waitFor(() =>
      expect(screen.getByTestId("load-report-correlation").textContent).toBe("failed-document-b"),
    );
    view.rerender(<EditorRuntimeWidget root="/repo" file="a.ts" openFiles={["a.ts", "b.ts"]} />);
    await waitFor(() =>
      expect(screen.getByTestId("load-report-correlation").textContent).toBe("failed-document-a"),
    );
    expect(fetchFilesContent).toHaveBeenCalledTimes(2);
  });

  it.each(["UNSUPPORTED_FILE", "FILE_TOO_LARGE"])(
    "shows a read-only source for %s while keeping the editor unavailable",
    async (code) => {
      const records: ClientDiagnosticMeta[] = [];
      resetFilesNavigationEvidenceForTests();
      setClientDiagnosticWriter((_message, meta) => {
        if (meta !== undefined) records.push(meta);
      });
      vi.mocked(fetchFilesContent).mockRejectedValueOnce(
        new ApiError(code, "Unsupported editable content.", 400),
      );
      vi.mocked(fetchFilesPreview).mockResolvedValue({
        root: "/repo",
        path: "legacy.html",
        name: "legacy.html",
        sizeBytes: 100,
        modifiedAt: 1,
        extension: "html",
        mime: "text/html",
        symlink: false,
        kind: "text",
        content: "Ölwechsel 425 Stunden",
        truncated: false,
        maxBytes: 2_097_152,
        canEdit: false,
      });
      render(<EditorRuntimeWidget root="/repo" file="legacy.html" />);
      expect(
        await screen.findByRole("region", { name: "File preview: legacy.html" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "File preview: legacy.html" })).toHaveTextContent(
        "Ölwechsel 425 Stunden",
      );
      expect(screen.queryByTestId("editor-surface")).toBeNull();
      expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
      expect(saveFilesContent).not.toHaveBeenCalled();
      const correlation = vi.mocked(fetchFilesContent).mock.calls[0]?.[2];
      expect(records).toContainEqual(
        expect.objectContaining({ correlationId: correlation, errorKind: expect.any(String) }),
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          parentCorrelationId: correlation,
          stageReport: expect.objectContaining({ stage: "files source preview", phase: "settled" }),
        }),
      );
      fireEvent.keyDown(screen.getByRole("button", { name: "Close preview" }), { key: "Escape" });
      expect(screen.queryByRole("region", { name: "File preview: legacy.html" })).toBeNull();
      await userEvent.click(screen.getByRole("button", { name: "Show source preview" }));
      expect(
        await screen.findByRole("region", { name: "File preview: legacy.html" }),
      ).toBeVisible();
    },
  );

  it("restores source fallback only for its failed document and never a newly selected root", async () => {
    const preview = {
      root: "/repo",
      path: "manual.html",
      name: "manual.html",
      sizeBytes: 30,
      modifiedAt: 1,
      extension: "html",
      mime: "text/html",
      symlink: false,
      kind: "text" as const,
      content: "legacy source",
      truncated: false,
      maxBytes: 2_097_152,
      canEdit: false,
    };
    vi.mocked(fetchFilesContent)
      .mockRejectedValueOnce(new ApiError("UNSUPPORTED_FILE", "Not editable.", 400))
      .mockResolvedValueOnce(fileResponse());
    vi.mocked(fetchFilesPreview).mockResolvedValue(preview);
    const view = render(
      <EditorRuntimeWidget
        root="/repo"
        file="manual.html"
        openFiles={["manual.html", "src/app.ts"]}
      />,
    );
    await screen.findByRole("region", { name: "File preview: manual.html" });
    view.rerender(
      <EditorRuntimeWidget
        root="/repo"
        file="src/app.ts"
        openFiles={["manual.html", "src/app.ts"]}
      />,
    );
    await screen.findByTestId("editor-surface");
    view.rerender(
      <EditorRuntimeWidget
        root="/repo"
        file="manual.html"
        openFiles={["manual.html", "src/app.ts"]}
      />,
    );
    await screen.findByRole("region", { name: "File preview: manual.html" });
    expect(fetchFilesContent).toHaveBeenCalledTimes(2);
    expect(fetchFilesPreview).toHaveBeenCalledTimes(2);
    vi.mocked(fetchFilesContent).mockReturnValueOnce(new Promise(() => undefined));
    view.rerender(<EditorRuntimeWidget root="/other" file="manual.html" />);
    expect(screen.queryByRole("region", { name: "File preview: manual.html" })).toBeNull();
    expect(fetchFilesPreview).toHaveBeenCalledTimes(2);
  });

  it("records an unsupported reconciliation failure without replacing the dirty buffer", async () => {
    await renderLoaded();
    const records: ClientDiagnosticMeta[] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta !== undefined) records.push(meta);
    });
    act(() => {
      surface.props?.onContentChange({ text: "unsaved local edit\n", sizeBytes: 19 }, "human");
    });
    vi.mocked(fetchFilesContent).mockRejectedValueOnce(
      new ApiError("UNSUPPORTED_FILE", "Not editable.", 400),
    );
    await act(async () => {
      await expect(requestEditorBufferReconciliation("/repo")).rejects.toMatchObject({
        code: "UNSUPPORTED_FILE",
      });
    });
    const correlation = vi.mocked(fetchFilesContent).mock.calls.at(-1)?.[2];
    expect(records).toContainEqual(
      expect.objectContaining({ correlationId: correlation, errorKind: expect.any(String) }),
    );
    expect(fetchFilesPreview).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Show source preview" })).toBeNull();
    expect(surface.props?.buffer.content.text).toBe("unsaved local edit\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(JSON.stringify(records)).not.toContain("unsaved local edit");
  });

  it.each(["DENIED", "STALE_SESSION", "READ_FAILED"])(
    "does not retry a %s load through source preview",
    async (code) => {
      vi.mocked(fetchFilesPreview).mockClear();
      vi.mocked(fetchFilesContent).mockRejectedValueOnce(
        new ApiError(code, "Refused target.", 409),
      );
      render(<EditorRuntimeWidget root="/repo" file="refused.html" />);
      await screen.findByText("Refused target.");
      expect(fetchFilesPreview).not.toHaveBeenCalled();
    },
  );

  it("surfaces a load failure in the card", async () => {
    vi.mocked(fetchFilesContent).mockRejectedValueOnce(
      new ApiError("PAYLOAD_TOO_LARGE", "This file is too large to edit here.", 413),
    );
    render(<EditorRuntimeWidget root="/repo" file="big.bin" />);
    expect(await screen.findByText(/this file is too large to edit here/i)).toBeInTheDocument();
    expect(screen.queryByTestId("editor-surface")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.queryByTestId("load-report-correlation")).toBeNull();
  });

  it.each([
    [new Error("Plain load failure."), /file could not be opened/i],
    ["non-error throw", /file could not be opened/i],
  ])(
    "normalizes non-API load failures without exposing raw transport details",
    async (failure, message) => {
      vi.mocked(fetchFilesContent).mockRejectedValueOnce(failure);

      render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);

      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.queryByTestId("editor-surface")).toBeNull();
    },
  );

  it("applies reviewed workspace replacements inside an already-open dirty buffer", async () => {
    let registry: ReplaceBufferRegistry | null = null;
    render(
      <WorkspaceReplaceBufferProvider>
        <EditorRuntimeWidget windowId="replace-open" root="/repo" file="src/app.ts" />
        <CaptureReplaceRegistry onCapture={(next) => (registry = next)} />
      </WorkspaceReplaceBufferProvider>,
    );
    await screen.findByTestId("editor-surface");
    await waitFor(() => expect(registry).not.toBeNull());
    await act(async () => {
      surface.props?.onContentChange(
        { text: "const needle = true;\n// unsaved\n", sizeBytes: 31 },
        "human",
      );
    });

    let result: Awaited<ReturnType<ReplaceBufferRegistry["apply"]>> | undefined;
    await act(async () => {
      result = await registry?.apply("/repo", {
        path: "src/app.ts",
        baseContentHash: "a".repeat(64),
        edits: [
          {
            range: { startLine: 1, startColumn: 7, endLine: 1, endColumn: 13 },
            originalText: "needle",
            newText: "thread",
          },
        ],
      });
    });

    expect(result).toEqual({ status: "applied", path: "src/app.ts" });
    await waitFor(() =>
      expect(surface.props?.buffer.content.text).toBe("const thread = true;\n// unsaved\n"),
    );
    expect(saveFilesContent).not.toHaveBeenCalled();
  });

  it("reports a write conflict when an open buffer no longer matches the replacement preview", async () => {
    let registry: ReplaceBufferRegistry | null = null;
    render(
      <WorkspaceReplaceBufferProvider>
        <EditorRuntimeWidget windowId="replace-conflict" root="/repo" file="src/app.ts" />
        <CaptureReplaceRegistry onCapture={(next) => (registry = next)} />
      </WorkspaceReplaceBufferProvider>,
    );
    await screen.findByTestId("editor-surface");
    await waitFor(() => expect(registry).not.toBeNull());
    await act(async () => {
      surface.props?.onContentChange({ text: "const changed = true;\n", sizeBytes: 22 }, "human");
    });

    let result: Awaited<ReturnType<ReplaceBufferRegistry["apply"]>> | undefined;
    await act(async () => {
      result = await registry?.apply("/repo", {
        path: "src/app.ts",
        baseContentHash: "a".repeat(64),
        edits: [
          {
            range: { startLine: 1, startColumn: 7, endLine: 1, endColumn: 13 },
            originalText: "needle",
            newText: "thread",
          },
        ],
      });
    });

    expect(result).toEqual({
      status: "conflict",
      conflict: {
        path: "src/app.ts",
        reason: "write-conflict",
        detail: "The open editor buffer no longer matches the reviewed replacement preview.",
      },
    });
    expect(surface.props?.buffer.content.text).toBe("const changed = true;\n");
    expect(saveFilesContent).not.toHaveBeenCalled();
  });
});

describe("EditorWidget — edit and save", () => {
  it("shows manual editing without an AI test generation action", async (): Promise<void> => {
    await renderLoaded();
    expect(screen.queryByRole("button", { name: "Tests" })).toBeNull();
    expect(screen.queryByText("Recent agent actions")).toBeNull();
    expect(FakeEventSource.instances.some((source) => source.url.includes("/editor/agent/"))).toBe(
      false,
    );
    expect(screen.getByTestId("editor-surface")).toBeInTheDocument();
    act(() => {
      surface.props?.onContentChange({ text: "const manual = true;\n", sizeBytes: 21 }, "human");
    });
    await waitFor(() => {
      expect(postEditorBufferSafetyRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "buffer-snapshot",
          snapshot: expect.objectContaining({
            dirtyFiles: ["src/app.ts"],
            cursor: null,
            selection: null,
            diagnosticsSummary: null,
            textMode: "none",
          }),
        }),
      );
    });
  });
  it("does not re-emit unchanged dirty state when the callback identity changes", async () => {
    const firstDirtyChange = vi.fn();
    const { rerender } = await renderLoaded({ onDirtyChange: firstDirtyChange });

    await waitFor(() => {
      expect(firstDirtyChange).toHaveBeenCalledWith("src/app.ts", false);
    });
    expect(firstDirtyChange).toHaveBeenCalledTimes(1);

    const nextDirtyChange = vi.fn();
    rerender(
      <EditorRuntimeWidget
        windowId="editor-test"
        root="/repo"
        file="src/app.ts"
        onDirtyChange={nextDirtyChange}
      />,
    );

    await act(async () => {});

    expect(nextDirtyChange).not.toHaveBeenCalled();

    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });

    await waitFor(() => {
      expect(nextDirtyChange).toHaveBeenCalledWith("src/app.ts", true);
    });
    expect(nextDirtyChange).toHaveBeenCalledTimes(1);
  });

  it("marks the buffer dirty on edit and enables Save", async () => {
    await renderLoaded();
    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    });
    expect(surface.props?.buffer.content.text).toBe("const value = 2;\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
    // Issue #1205: the dirty state is communicated by the status bar save field (and the tab dot).
    const statusBar = screen.getByTestId("editor-status-bar");
    expect(statusBar.querySelector('[data-field="save"]')).toHaveTextContent("Unsaved");
  });

  it("reloads a clean open buffer when Git requests reconciliation", async () => {
    await renderLoaded();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        content: "const value = 2;\n",
        sizeBytes: 17,
        modifiedAt: 2,
        session: {
          schemaVersion: "1",
          version: { sizeBytes: 17, modifiedAt: 2, contentHash: "b".repeat(64) },
        },
      }),
    );

    await act(async () => requestEditorBufferReconciliation("/repo"));

    expect(surface.props?.buffer.content.text).toBe("const value = 2;\n");
    expect(surface.props?.fileModel.dirty).toBe(false);
  });

  it("preserves a dirty buffer and surfaces the disk change during Git reconciliation", async () => {
    await renderLoaded();
    act(() => {
      surface.props?.onContentChange({ text: "unsaved local edit\n", sizeBytes: 19 }, "human");
    });
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        content: "changed by Git\n",
        sizeBytes: 15,
        modifiedAt: 2,
        session: {
          schemaVersion: "1",
          version: { sizeBytes: 15, modifiedAt: 2, contentHash: "b".repeat(64) },
        },
      }),
    );

    await act(async () => requestEditorBufferReconciliation("/repo"));

    expect(surface.props?.buffer.content.text).toBe("unsaved local edit\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(screen.getByTestId("editor-external-change-banner")).toHaveTextContent(
      "changed on disk while you have unsaved edits",
    );
  });

  it("contains rejected background hot-exit writes without breaking editing", async () => {
    vi.mocked(writeEditorHotExitSnapshot).mockRejectedValueOnce(new Error("hot-exit unavailable"));
    await renderLoaded();

    act(() => {
      surface.props?.onContentChange({ text: "dirty content\n", sizeBytes: 14 }, "human");
    });

    await waitFor(() => {
      expect(writeEditorHotExitSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceRoot: "/repo",
          relativePath: "src/app.ts",
          content: "dirty content\n",
        }),
      );
    });
    expect(surface.props?.fileModel.dirty).toBe(true);
  });

  it("saves with the version-aware token and clears dirty on success", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockResolvedValueOnce(
      fileResponse({ modifiedAt: 2, content: "const value = 2;\n" }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(saveFilesContent).toHaveBeenCalledWith({
        root: "/repo",
        path: "src/app.ts",
        content: "const value = 2;\n",
        baseVersion: BASE_VERSION,
      });
    });
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("saved");
    });
    expect(surface.props?.modifiedAt).toBe(2);
    expect(surface.props?.fileModel.dirty).toBe(false);
  });

  it("keeps a degraded save successful while making missing protection actionable", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockResolvedValueOnce(
      fileResponse({
        modifiedAt: 2,
        content: "const value = 2;\n",
        localHistoryProtection: {
          status: "degraded",
          reason: "workspace-unavailable",
          correlationId: "local-history-correlation-2811",
        },
      }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));

    const warning = await screen.findByTestId("editor-local-history-protection");
    await waitFor(() => {
      expect(warning).toHaveTextContent("Saved. File history unavailable.");
    });
    expect(within(warning).getByTestId("load-report-correlation")).toHaveTextContent(
      "local-history-correlation-2811",
    );
    expect(warning.querySelector("details")).not.toHaveAttribute("open");
    await userEvent.click(screen.getByText("Details", { selector: "summary" }));
    expect(warning.querySelector("details")).toHaveAttribute("open");
    expect(warning).toHaveTextContent("Reconnect this project");
    expect(warning).toHaveTextContent("local-history-correlation-2811");
    expect(surface.props?.saveStatus).toBe("saved");
    expect(surface.props?.fileModel.dirty).toBe(false);

    vi.mocked(saveFilesContent).mockResolvedValueOnce(
      fileResponse({
        modifiedAt: 3,
        content: "const value = 3;\n",
        localHistoryProtection: { status: "protected" },
      }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "const value = 3;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByTestId("editor-local-history-protection")).not.toBeInTheDocument();
    });
  });

  it("explains when Local History cannot use the workspace filesystem identity", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockResolvedValueOnce(
      fileResponse({
        modifiedAt: 2,
        content: "const value = 2;\n",
        localHistoryProtection: {
          status: "degraded",
          reason: "filesystem-identity-unsupported",
          correlationId: "filesystem-identity-correlation",
        },
      }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));

    const warning = await screen.findByTestId("editor-local-history-protection");
    await waitFor(() => {
      expect(warning).toHaveTextContent("filesystem with stable file identity");
    });
    await waitFor(() => {
      expect(warning).toHaveTextContent("filesystem-identity-correlation");
    });
  });

  it("explains when a save is suppressed because the content looks like a secret (#2898)", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockResolvedValueOnce(
      fileResponse({
        modifiedAt: 2,
        content: "const value = 2;\n",
        localHistoryProtection: {
          status: "suppressed",
          reason: "secret-detected",
          correlationId: "secret-suppressed-correlation",
        },
      }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));

    const warning = await screen.findByTestId("editor-local-history-protection");
    await waitFor(() => {
      expect(warning).toHaveTextContent(
        "This save was not checkpointed: the content looks like it contains a secret.",
      );
    });
    await waitFor(() => {
      expect(warning).toHaveTextContent("Local History recovery is unavailable for this save.");
    });
    await waitFor(() => {
      expect(warning).toHaveTextContent("secret-suppressed-correlation");
    });
    expect(within(warning).queryByTestId("load-report-correlation")).toBeNull();
    expect(surface.props?.saveStatus).toBe("saved");
    expect(surface.props?.fileModel.dirty).toBe(false);
  });

  it("surfaces a clean external disk edit and reloads only after the user chooses Reload", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    await waitFor(() => {
      expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
    });

    act(() => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 3,
        kind: "changed",
        relativePath: "src/app.ts",
        metadataHash: "0123456789abcdef",
      });
    });

    const banner = await screen.findByTestId("editor-external-change-banner");
    await waitFor(() => {
      expect(banner).toHaveTextContent("The file changed on disk: src/app.ts.");
    });
    expect(surface.props?.buffer.content.text).toBe("const value = 1;\n");

    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ modifiedAt: 4, content: "const value = 4;\n" }),
    );
    await userEvent.click(within(banner).getByRole("button", { name: "Reload external changes" }));

    await waitFor(() => {
      expect(surface.props?.buffer.content.text).toBe("const value = 4;\n");
    });
    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
  });

  it("auto-reloads a clean external disk edit when externalReload is autoClean", async () => {
    vi.mocked(fetchEditorSettings).mockResolvedValue(
      editorSettingsSnapshot({ externalReload: "autoClean" }),
    );
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    await waitFor(() => {
      expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
    });

    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ modifiedAt: 4, content: "const value = 4;\n" }),
    );
    act(() => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 3,
        kind: "changed",
        relativePath: "src/app.ts",
        metadataHash: "0123456789abcdef",
      });
    });

    await waitFor(() => {
      expect(surface.props?.buffer.content.text).toBe("const value = 4;\n");
    });
    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
  });

  it("does not offer a reload for a clean external disk edit when externalReload is manual", async () => {
    vi.mocked(fetchEditorSettings).mockResolvedValue(
      editorSettingsSnapshot({ externalReload: "manual" }),
    );
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    await waitFor(() => {
      expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
    });

    act(() => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 3,
        kind: "changed",
        relativePath: "src/app.ts",
        metadataHash: "0123456789abcdef",
      });
    });

    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
    expect(surface.props?.buffer.content.text).toBe("const value = 1;\n");
  });

  it("releases retained-but-inactive Monaco models when this pane's root changes", async () => {
    const view = await renderLoaded();
    disposeAllUnattachedEditorModels.mockClear();
    disposeEditorModelRegistryRoot.mockClear();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());

    view.rerender(<EditorRuntimeWidget windowId="editor-test" root="/next" file="src/app.ts" />);

    await waitFor(() => {
      expect(disposeEditorModelRegistryRoot).toHaveBeenCalledWith("/repo");
    });
    expect(disposeAllUnattachedEditorModels).not.toHaveBeenCalled();
    expect(surface.props?.modelRootKey).toBe("/next");
  });

  it("releases retained-but-inactive Monaco models when the pane unmounts", async () => {
    const view = await renderLoaded();
    disposeAllUnattachedEditorModels.mockClear();

    view.unmount();

    await waitFor(() => {
      expect(disposeAllUnattachedEditorModels).toHaveBeenCalledWith();
    });
  });

  it("releases only the previous root's inactive models while a sibling pane stays mounted", async () => {
    const view = await renderLoaded();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    const sibling = render(
      <EditorRuntimeWidget windowId="editor-test" root="/repo" file="src/other.ts" />,
    );
    await screen.findAllByTestId("editor-surface");
    disposeAllUnattachedEditorModels.mockClear();
    disposeEditorModelRegistryRoot.mockClear();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());

    view.rerender(<EditorRuntimeWidget windowId="editor-test" root="/next" file="src/app.ts" />);
    await waitFor(() => {
      expect(screen.getAllByTestId("editor-surface")).toHaveLength(2);
    });

    expect(disposeEditorModelRegistryRoot).toHaveBeenCalledWith("/repo");
    expect(disposeAllUnattachedEditorModels).not.toHaveBeenCalled();

    sibling.unmount();
    view.unmount();
  });

  it("does not dispose a sibling root when another pane switches roots", async () => {
    const view = await renderLoaded();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse({ root: "/sibling" }));
    const sibling = render(
      <EditorRuntimeWidget windowId="editor-sibling" root="/sibling" file="src/other.ts" />,
    );
    await screen.findAllByTestId("editor-surface");
    disposeAllUnattachedEditorModels.mockClear();
    disposeEditorModelRegistryRoot.mockClear();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse({ root: "/next" }));

    view.rerender(<EditorRuntimeWidget windowId="editor-test" root="/next" file="src/app.ts" />);

    await waitFor(() => {
      expect(disposeEditorModelRegistryRoot).toHaveBeenCalledWith("/repo");
    });
    expect(disposeEditorModelRegistryRoot).not.toHaveBeenCalledWith("/sibling");
    expect(disposeAllUnattachedEditorModels).not.toHaveBeenCalled();

    sibling.unmount();
    view.unmount();
  });

  it("releases retained models once the last of several mounted panes unmounts", async () => {
    const first = await renderLoaded();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    const second = render(
      <EditorRuntimeWidget windowId="editor-test" root="/repo" file="src/other.ts" />,
    );
    await screen.findAllByTestId("editor-surface");
    disposeAllUnattachedEditorModels.mockClear();

    first.unmount();
    expect(disposeAllUnattachedEditorModels).not.toHaveBeenCalled();

    second.unmount();
    await waitFor(() => {
      expect(disposeAllUnattachedEditorModels).toHaveBeenCalledWith();
    });
  });

  it("compares a dirty external disk edit and keeps the local buffer without overwriting it", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    await waitFor(() => {
      expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
    });

    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    act(() => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 4,
        kind: "changed",
        relativePath: "src/app.ts",
        metadataHash: "fedcba9876543210",
      });
    });

    const banner = await screen.findByTestId("editor-external-change-banner");
    await waitFor(() => {
      expect(banner).toHaveTextContent(
        "The file changed on disk while you have unsaved edits: src/app.ts.",
      );
    });
    // A lost connection is named in Keiko's words, and Compare stays available.
    vi.mocked(fetchFilesContent).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await userEvent.click(within(banner).getByRole("button", { name: "Compare" }));
    expect(await screen.findByText("Keiko did not answer. Try again.")).toBeInTheDocument();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ modifiedAt: 5, content: "const value = 5;\n" }),
    );

    await userEvent.click(within(banner).getByRole("button", { name: "Compare" }));

    expect(await screen.findByTestId("editor-diff-surface")).toBeInTheDocument();
    expect(diffSurface.props?.model.files[0]).toMatchObject({
      original: "const value = 5;\n",
      modified: "const value = 2;\n",
    });

    await userEvent.click(screen.getByRole("button", { name: "Keep local" }));

    await waitFor(() => {
      expect(screen.queryByTestId("editor-diff-surface")).toBeNull();
    });
    expect(surface.props?.buffer.content.text).toBe("const value = 2;\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
  });

  it("does not warn for the duplicate watch event produced by its own save", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    await waitFor(() => {
      expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
    });
    const saved = fileResponse({
      modifiedAt: 2,
      sizeBytes: 17,
      content: "const value = 2;\n",
      session: {
        schemaVersion: "1",
        version: { sizeBytes: 17, modifiedAt: 2, contentHash: "b".repeat(64) },
      },
    });
    vi.mocked(saveFilesContent).mockResolvedValueOnce(saved);

    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("saved");
    });

    vi.mocked(fetchFilesContent).mockResolvedValueOnce(saved);
    await act(async () => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 5,
        kind: "changed",
        relativePath: "src/app.ts",
        sizeBytes: 17,
        modifiedAt: 2,
        metadataHash: "0011223344556677",
      });
      await Promise.resolve();
    });

    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
  });

  it.each(["own", "different-content", "rewritten-version"] as const)(
    "reconciles fractional watch timestamp roundoff for a %s write",
    async (origin) => {
      const FakeSource = installFakeEventSource();
      await renderLoaded();
      await waitFor(() => expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1));
      const modifiedAt = 1791044334786.291;
      const saved = fileResponse({
        modifiedAt,
        sizeBytes: 17,
        content: "const value = 2;\n",
        session: {
          schemaVersion: "1",
          version: { sizeBytes: 17, modifiedAt, contentHash: "b".repeat(64) },
        },
      });
      vi.mocked(saveFilesContent).mockResolvedValueOnce(saved);
      act(() => {
        surface.props?.onContentChange({ text: saved.content, sizeBytes: 17 }, "human");
      });
      await userEvent.click(await screen.findByRole("button", { name: "Save" }));
      await waitFor(() => expect(surface.props?.saveStatus).toBe("saved"));
      const current = fileResponse({
        ...saved,
        session: {
          schemaVersion: "1",
          version: {
            ...saved.session.version,
            modifiedAt: origin === "rewritten-version" ? modifiedAt + 1 : modifiedAt,
            contentHash: origin === "different-content" ? "c".repeat(64) : "b".repeat(64),
          },
        },
      });
      vi.mocked(fetchFilesContent).mockResolvedValueOnce(current);
      await act(async () => {
        workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
          schemaVersion: "1",
          sequence: 5,
          kind: "changed",
          relativePath: "src/app.ts",
          sizeBytes: 17,
          modifiedAt: 1791044334786.2913,
          metadataHash: "0011223344556677",
        });
        await Promise.resolve();
      });
      await waitFor(() => expect(fetchFilesContent).toHaveBeenCalledTimes(2));
      if (origin === "own")
        expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
      else expect(await screen.findByTestId("editor-external-change-banner")).toBeInTheDocument();
    },
  );

  it.each([
    ["own", 2, false],
    ["external", 3, true],
  ] as const)(
    "reconciles an %s watch event after an in-flight save acknowledges the written version",
    async (_origin, observedModifiedAt, expectsWarning) => {
      const FakeSource = installFakeEventSource();
      await renderLoaded();
      await waitFor(() => expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1));
      const pendingSave = deferred<FilesContentResponse>();
      const saved = fileResponse({
        modifiedAt: 2,
        sizeBytes: 17,
        content: "const value = 2;\n",
        session: {
          schemaVersion: "1",
          version: { sizeBytes: 17, modifiedAt: 2, contentHash: "b".repeat(64) },
        },
      });
      vi.mocked(saveFilesContent).mockReturnValueOnce(pendingSave.promise);
      act(() => {
        surface.props?.onContentChange({ text: saved.content, sizeBytes: 17 }, "human");
      });
      await userEvent.click(await screen.findByRole("button", { name: "Save" }));
      await waitFor(() => expect(saveFilesContent).toHaveBeenCalledTimes(1));
      if (!expectsWarning) vi.mocked(fetchFilesContent).mockResolvedValueOnce(saved);
      await act(async () => {
        workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
          schemaVersion: "1",
          sequence: 5,
          kind: "changed",
          relativePath: "src/app.ts",
          sizeBytes: 17,
          modifiedAt: observedModifiedAt,
          metadataHash: "0011223344556677",
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        pendingSave.resolve(saved);
        await pendingSave.promise;
      });
      await waitFor(() => expect(surface.props?.saveStatus).toBe("saved"));
      if (expectsWarning) {
        expect(await screen.findByTestId("editor-external-change-banner")).toBeInTheDocument();
      } else {
        await waitFor(() => expect(fetchFilesContent).toHaveBeenCalledTimes(2));
        expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
      }
    },
  );

  it("still surfaces a genuine external write that lands right after its own save", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    await waitFor(() => {
      expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
    });
    const saved = fileResponse({
      modifiedAt: 2,
      sizeBytes: 17,
      content: "const value = 2;\n",
      session: {
        schemaVersion: "1",
        version: { sizeBytes: 17, modifiedAt: 2, contentHash: "b".repeat(64) },
      },
    });
    vi.mocked(saveFilesContent).mockResolvedValueOnce(saved);

    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("saved");
    });

    vi.mocked(fetchFilesContent).mockResolvedValueOnce(saved);
    await act(async () => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 5,
        kind: "changed",
        relativePath: "src/app.ts",
        sizeBytes: 17,
        modifiedAt: 2,
        metadataHash: "0011223344556677",
      });
      await Promise.resolve();
    });
    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();

    // A second write to the same path landing inside the same suppression window is not Keiko's
    // own save — the marker was already consumed by the first (self-)event above, so this one
    // must surface normally instead of being silently swallowed as a duplicate self-write.
    act(() => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 6,
        kind: "changed",
        relativePath: "src/app.ts",
        metadataHash: "7766554433221100",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("editor-external-change-banner")).toHaveTextContent(
        "The file changed on disk: src/app.ts.",
      );
    });
  });

  it.each([
    ["integer", 2, 2],
    ["fractional", 1791044334786.291, 1791044334786.2913],
  ] as const)(
    "does not consume an external write before the delayed %s self event",
    async (_representation, savedModifiedAt, observedModifiedAt) => {
      const FakeSource = installFakeEventSource();
      await renderLoaded();
      await waitFor(() => {
        expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
      });
      const saved = fileResponse({
        modifiedAt: savedModifiedAt,
        sizeBytes: 17,
        content: "const value = 2;\n",
        session: {
          schemaVersion: "1",
          version: { sizeBytes: 17, modifiedAt: savedModifiedAt, contentHash: "b".repeat(64) },
        },
      });
      vi.mocked(saveFilesContent).mockResolvedValueOnce(saved);
      act(() => {
        surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
      });
      await userEvent.click(await screen.findByRole("button", { name: "Save" }));
      await waitFor(() => expect(surface.props?.saveStatus).toBe("saved"));

      act(() => {
        workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
          schemaVersion: "1",
          sequence: 5,
          kind: "changed",
          relativePath: "src/app.ts",
          sizeBytes: 19,
          modifiedAt: 3,
          metadataHash: "7766554433221100",
        });
      });
      const banner = await screen.findByTestId("editor-external-change-banner");
      await waitFor(() => {
        expect(banner).toHaveTextContent("The file changed on disk: src/app.ts.");
      });

      await act(async () => {
        workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
          schemaVersion: "1",
          sequence: 6,
          kind: "changed",
          relativePath: "src/app.ts",
          sizeBytes: 17,
          modifiedAt: observedModifiedAt,
          metadataHash: "0011223344556677",
        });
        // The widget serializes watch reconciliation through a promise chain. Let that queued
        // transition settle before asserting that the delayed self notification preserved the
        // already-surfaced genuine external-change warning.
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getAllByTestId("editor-external-change-banner")).toHaveLength(1);
      expect(screen.getByTestId("editor-external-change-banner")).toHaveTextContent(
        "The file changed on disk: src/app.ts.",
      );
    },
  );

  it("discards deferred watch reconciliation after typing advances the document version", async () => {
    const { pendingRead, saved } = await beginDeferredWatchReconciliation();

    act(() => {
      surface.props?.onContentChange({ text: "const value = 3;\n", sizeBytes: 17 }, "human");
    });
    await act(async () => {
      pendingRead.resolve(saved);
      await pendingRead.promise;
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(surface.props?.buffer.content.text).toBe("const value = 3;\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
  });

  it.each([
    ["tab", "/repo", "src/other.ts"],
    ["root", "/next", "src/app.ts"],
  ] as const)(
    "discards deferred watch reconciliation after a %s switch",
    async (_kind, nextRoot, nextFile) => {
      const { pendingRead, saved, view } = await beginDeferredWatchReconciliation();
      const nextContent = saved.content;
      vi.mocked(fetchFilesContent).mockResolvedValueOnce(
        fileResponse({
          root: nextRoot,
          path: nextFile,
          name: nextFile.split("/").at(-1) ?? nextFile,
          content: nextContent,
          sizeBytes: nextContent.length,
          modifiedAt: 3,
          session: {
            schemaVersion: "1",
            version: {
              sizeBytes: nextContent.length,
              modifiedAt: 3,
              contentHash: "c".repeat(64),
            },
          },
        }),
      );

      view.rerender(<EditorRuntimeWidget windowId="editor-test" root={nextRoot} file={nextFile} />);
      await waitFor(() => {
        expect(surface.props?.modelRootKey).toBe(nextRoot);
        expect(surface.props?.buffer.content.relativePath).toBe(nextFile);
      });
      act(() => {
        surface.props?.onContentChange({ text: "const value = 3;\n", sizeBytes: 17 }, "human");
        surface.props?.onContentChange({ text: nextContent, sizeBytes: 17 }, "human");
      });
      await waitFor(() => expect(surface.props?.fileModel.dirty).toBe(true));
      await act(async () => {
        pendingRead.resolve(saved);
        await pendingRead.promise;
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(surface.props?.buffer.content.relativePath).toBe(nextFile);
      expect(surface.props?.buffer.content.text).toBe(nextContent);
      expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
    },
  );

  it("clears diagnostic detail when a watch event invalidates its summary", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    await waitFor(() => expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1));
    act(() => {
      surface.props?.onDiagnosticsSummary?.({ errors: 1, warnings: 0, infos: 0 });
      surface.props?.onDiagnostics?.([
        {
          severity: "error",
          range: {
            start: { line: 0, column: 0 },
            end: { line: 0, column: 5 },
          },
          message: "stale diagnostic",
        },
      ]);
    });
    expect(getEditorProblems("/repo")).toHaveLength(1);

    act(() => {
      workspaceWatchEventSources(FakeSource.instances)[0]?.emit("editor-watch:changed", {
        schemaVersion: "1",
        sequence: 6,
        kind: "changed",
        relativePath: "src/app.ts",
        metadataHash: "7766554433221100",
      });
    });

    await waitFor(() => expect(getEditorProblems("/repo")).toHaveLength(0));
  });

  it("formats once through the governed formatter before format-on-save persists", async () => {
    vi.mocked(fetchEditorSettings).mockResolvedValue(
      editorSettingsSnapshot({ formatOnSave: true, insertSpaces: false, tabSize: 4 }),
    );
    await renderLoaded();
    vi.mocked(requestEditorFormatting).mockResolvedValueOnce({
      edits: [
        {
          range: { start: { line: 0, character: 11 }, end: { line: 0, character: 12 } },
          newText: " = ",
        },
      ],
      truncated: false,
    });
    vi.mocked(saveFilesContent).mockResolvedValueOnce(
      fileResponse({ modifiedAt: 2, content: "const value = 2;\n", sizeBytes: 17 }),
    );

    act(() => {
      surface.props?.onContentChange({ text: "const value=2;\n", sizeBytes: 15 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(requestEditorFormatting).toHaveBeenCalledWith(
        {
          root: "/repo",
          path: "src/app.ts",
          languageId: "typescript",
          text: "const value=2;\n",
          options: { tabSize: 4, insertSpaces: false },
        },
        expect.any(AbortSignal),
      );
    });
    await waitFor(() => {
      expect(saveFilesContent).toHaveBeenCalledWith({
        root: "/repo",
        path: "src/app.ts",
        content: "const value = 2;\n",
        baseVersion: BASE_VERSION,
      });
    });
  });

  it("adopts the persisted version so the next save sends the fresh baseVersion token", async () => {
    await renderLoaded();
    const nextVersion = { sizeBytes: 17, modifiedAt: 2, contentHash: "c".repeat(64) };
    vi.mocked(saveFilesContent).mockResolvedValueOnce(
      fileResponse({
        modifiedAt: 2,
        content: "const value = 2;\n",
        session: { schemaVersion: "1", version: nextVersion },
      }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "const value = 2;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("saved");
    });

    vi.mocked(saveFilesContent).mockResolvedValueOnce(fileResponse({ modifiedAt: 3 }));
    act(() => {
      surface.props?.onContentChange({ text: "const value = 3;\n", sizeBytes: 17 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(saveFilesContent).toHaveBeenLastCalledWith(
        expect.objectContaining({ baseVersion: nextVersion }),
      );
    });
  });

  it("ignores an editor Cmd/Ctrl+S save request when the buffer is clean", async () => {
    await renderLoaded();
    act(() => {
      surface.props?.onSaveRequested({
        identity: { ...loadedIdentity(), version: 1 },
        expectedSavedVersion: 0,
        content: {
          relativePath: "src/app.ts",
          text: "const value = 1;\n",
          sizeBytes: 16,
          truncated: false,
        },
      });
    });
    expect(saveFilesContent).not.toHaveBeenCalled();
  });

  it("saves the latest text on an editor Cmd/Ctrl+S save request after an edit", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockResolvedValueOnce(fileResponse({ modifiedAt: 2 }));
    act(() => {
      surface.props?.onContentChange({ text: "const value = 9;\n", sizeBytes: 17 }, "human");
    });
    act(() => {
      surface.props?.onSaveRequested({
        identity: { ...loadedIdentity(), version: 1 },
        expectedSavedVersion: 0,
        content: {
          relativePath: "src/app.ts",
          text: "const value = 9;\n",
          sizeBytes: 17,
          truncated: false,
        },
      });
    });
    await waitFor(() => {
      expect(saveFilesContent).toHaveBeenCalledWith(
        expect.objectContaining({ content: "const value = 9;\n", baseVersion: BASE_VERSION }),
      );
    });
  });
});

describe("EditorWidget — conflict and error", () => {
  it("surfaces a 409 as a recoverable conflict and offers Reload", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("CONFLICT", "The file changed on disk.", 409),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("conflict");
    });
    // Conflict keeps the buffer dirty and never silently overwrites.
    expect(surface.props?.fileModel.dirty).toBe(true);
    const reload = await screen.findByRole("button", { name: "Reload" });

    const reloadedVersion = { sizeBytes: 20, modifiedAt: 5, contentHash: "d".repeat(64) };
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ modifiedAt: 5, session: { schemaVersion: "1", version: reloadedVersion } }),
    );
    await userEvent.click(reload);
    // Reloading over the dirty conflict buffer routes through the explicit reload-file discard
    // acknowledgement before the disk content is loaded (Issue #1376 D1).
    await userEvent.click(await screen.findByRole("button", { name: "Discard and reload" }));
    await waitFor(() => {
      expect(fetchFilesContent).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("idle");
    });
    // Reload must adopt the new concurrency token, or the next save would send a stale
    // baseVersion and immediately re-conflict.
    expect(surface.props?.modifiedAt).toBe(5);

    // The next save must send the RELOADED version as baseVersion — pins the reload→save token chain.
    vi.mocked(saveFilesContent).mockResolvedValueOnce(fileResponse({ modifiedAt: 6 }));
    act(() => {
      surface.props?.onContentChange({ text: "edited-again\n", sizeBytes: 13 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(saveFilesContent).toHaveBeenLastCalledWith(
        expect.objectContaining({ baseVersion: reloadedVersion }),
      );
    });
  });

  it("requires explicit confirmation before a dirty conflict reload discards the buffer (Issue #1376)", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("CONFLICT", "The file changed on disk.", 409),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("conflict");
    });

    // Clicking Reload over a dirty buffer must not immediately re-fetch from disk; it opens an
    // explicit discard confirmation (the reload-file dirty-close policy) instead.
    await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
    expect(
      await screen.findByRole("dialog", { name: "Discard unsaved changes?" }),
    ).toBeInTheDocument();
    expect(fetchFilesContent).toHaveBeenCalledTimes(1);

    // Cancel leaves the dirty conflict buffer untouched and reloads nothing.
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).toBeNull();
    });
    expect(fetchFilesContent).toHaveBeenCalledTimes(1);
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(surface.props?.saveStatus).toBe("conflict");
  });

  it("focuses the reload-file confirmation and closes it on Escape without reloading (Issue #1376)", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("CONFLICT", "The file changed on disk.", 409),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("conflict");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reload" }));

    const dialog = await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    await waitFor(() => {
      expect(dialog).toHaveFocus();
    });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Discard unsaved changes?" })).toBeNull();
    });
    expect(fetchFilesContent).toHaveBeenCalledTimes(1);
    expect(surface.props?.fileModel.dirty).toBe(true);
  });

  it("deletes the hot-exit snapshot when a dirty conflict reload is confirmed (Issue #1376)", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("CONFLICT", "The file changed on disk.", 409),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("conflict");
    });

    await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
    // Isolate the delete caused by confirming the discard from the clean-buffer delete fired on load.
    vi.mocked(deleteEditorHotExitSnapshot).mockClear();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse({ modifiedAt: 5 }));
    await userEvent.click(await screen.findByRole("button", { name: "Discard and reload" }));

    // The discarded edits' snapshot is removed so the reload does not immediately re-offer them.
    await waitFor(() => {
      expect(deleteEditorHotExitSnapshot).toHaveBeenCalledWith("/repo", "src/app.ts");
    });
  });

  it("treats a STALE_SESSION 409 as a recoverable conflict (Issue #1197)", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("STALE_SESSION", "This file changed since it was opened.", 409),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("conflict");
    });
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(await screen.findByRole("button", { name: "Reload" })).toBeInTheDocument();
  });

  it("surfaces a non-conflict save failure as an error state", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("WRITE_FAILED", "Disk full.", 500),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("error");
    });
    expect(surface.props?.saveError).toBe("Disk full.");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("keeps reload failure recoverable after an editor surface has already mounted", async () => {
    await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("CONFLICT", "The file changed on disk.", 409),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    const reload = await screen.findByRole("button", { name: "Reload" });

    vi.mocked(fetchFilesContent).mockRejectedValueOnce(
      new ApiError("READ_FAILED", "The file could not be loaded.", 500),
    );
    await userEvent.click(reload);
    // Acknowledge the reload-file discard confirmation before the (failing) disk load runs.
    await userEvent.click(await screen.findByRole("button", { name: "Discard and reload" }));

    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByTestId("editor-surface")).toBeNull();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse({ modifiedAt: 5 }));
    await userEvent.click(retry);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.modifiedAt).toBe(5);
  });
});

describe("EditorWidget — concurrent save safety", () => {
  function saveRequest(): Parameters<NonNullable<EditorSurfaceProps["onSaveRequested"]>>[0] {
    return {
      identity: { ...loadedIdentity(), version: 1 },
      content: { relativePath: "src/app.ts", text: "v2\n", sizeBytes: 3, truncated: false },
    };
  }

  it("ignores a second save request while one is already in flight", async () => {
    await renderLoaded();
    let resolveSave: (r: FilesContentResponse) => void = () => {};
    vi.mocked(saveFilesContent).mockReturnValueOnce(
      new Promise<FilesContentResponse>((resolve) => {
        resolveSave = resolve;
      }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "v2\n", sizeBytes: 3 }, "human");
    });
    act(() => {
      surface.props?.onSaveRequested(saveRequest());
      surface.props?.onSaveRequested(saveRequest());
    });
    await waitFor(() => {
      expect(saveFilesContent).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("button", { name: "Saving…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByRole("button", { name: "Saving…" })).not.toBeDisabled();
    await act(async () => {
      resolveSave(fileResponse({ content: "v2\n", modifiedAt: 2 }));
    });
  });

  it("persists every character in a 20 ms typing burst spanning a save acknowledgement", async () => {
    await renderLoaded();
    const first = deferred<FilesContentResponse>();
    const nextVersion = { sizeBytes: 1, modifiedAt: 2, contentHash: "b".repeat(64) };
    const save = vi.mocked(saveFilesContent).mockReturnValueOnce(first.promise);
    const word = "abcdefghijklmnopqrstuvwxyz";
    const typePrefix = (length: number): void => {
      surface.props?.onContentChange({ text: word.slice(0, length), sizeBytes: length }, "human");
    };
    act(() => typePrefix(1));
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let length = 2; length <= word.length; length += 1) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(20);
          typePrefix(length);
          if (length === 8)
            first.resolve(
              fileResponse({
                content: "a",
                modifiedAt: 2,
                session: { schemaVersion: "1", version: nextVersion },
              }),
            );
        });
        expect(surface.props?.buffer.content.text).toBe(word.slice(0, length));
        expect(surface.props?.fileModel.dirty).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
    save.mockResolvedValueOnce(fileResponse({ content: word, modifiedAt: 3 }));
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    expect(save).toHaveBeenLastCalledWith(
      expect.objectContaining({ content: word, baseVersion: nextVersion }),
    );
    await waitFor(() => expect(surface.props?.fileModel.dirty).toBe(false));
    expect(surface.props?.buffer.content.text).toBe(word);
  });

  it("keeps mid-flight edits and stays dirty instead of clobbering them on save success", async () => {
    await renderLoaded();
    let resolveSave: (r: FilesContentResponse) => void = () => {};
    vi.mocked(saveFilesContent).mockReturnValueOnce(
      new Promise<FilesContentResponse>((resolve) => {
        resolveSave = resolve;
      }),
    );
    act(() => {
      surface.props?.onContentChange({ text: "saved-text\n", sizeBytes: 11 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    // The editor stays editable during a save; the user keeps typing while it is in flight.
    act(() => {
      surface.props?.onContentChange({ text: "newer-text\n", sizeBytes: 11 }, "human");
    });
    await act(async () => {
      resolveSave(fileResponse({ content: "saved-text\n", modifiedAt: 2 }));
    });
    // The server echo must NOT clobber the newer buffer, which stays dirty against the new version.
    expect(surface.props?.buffer.content.text).toBe("newer-text\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(surface.props?.modifiedAt).toBe(2);
  });
});

describe("EditorWidget — load-error recovery", () => {
  it("offers Retry on a load error and recovers when the file becomes readable", async () => {
    vi.mocked(fetchFilesContent).mockRejectedValueOnce(
      new ApiError("UNAVAILABLE", "The server is temporarily unavailable.", 503),
    );
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByTestId("editor-surface")).toBeNull();

    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    await userEvent.click(retry);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.fileLoadState.status).toBe("ready");
  });
});

describe("EditorWidget — theme coupling", () => {
  it("drives the editor surface with the live app theme variant", async () => {
    document.documentElement.dataset.theme = "light";
    await renderLoaded();
    await waitFor(() => {
      expect(surface.props?.themeVariant).toBe("light");
    });
  });
});

describe("EditorWidget — language inference", () => {
  it.each([
    ["src/app.js", "javascript"],
    ["notes/readme.md", "markdown"],
    ["stryker.security.conf.json", "json"],
    ["scripts/run.sh", "shell"],
  ])("maps %s to editor language %s", async (file, language) => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse({ path: file }));
    render(<EditorRuntimeWidget root="/repo" file={file} />);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.fileModel.identity.language).toBe(language);
    expect(surface.props?.buffer.language).toBe(language);
  });

  it("falls back to plaintext for unknown editor language ids", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        path: "dist/app.unknown-bin",
        name: "app.unknown-bin",
        extension: "unknown-bin",
      }),
    );
    render(<EditorRuntimeWidget root="/repo" file="dist/app.unknown-bin" />);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.fileModel.identity.language).toBe("plaintext");
    expect(surface.props?.buffer.language).toBe("plaintext");
  });
});

describe("EditorWidget — completion wiring (Issue #1199)", () => {
  function wireResponse(): EditorCompletionWireResponse {
    return {
      schemaVersion: "1",
      items: [{ label: "value", kind: "field", insertText: "value", origin: "deterministic" }],
      isIncomplete: false,
      truncated: false,
      provenance: { sources: ["deterministic-language-service"], modelMode: "deterministic" },
    };
  }

  function completionQuery() {
    return {
      request: {
        request: { requestId: "r-1", streamId: "s-1", sequence: 1 },
        document: { uri: "keiko://doc", language: "typescript" as const, version: 1 },
        position: { line: 1, column: 6 },
        triggerKind: "trigger-character" as const,
        triggerCharacter: ".",
        contextBudgetBytes: 4096,
      },
      documentText: "const value = {};\nvalue.\n",
    };
  }

  it("wires a completion resolver for a TS/JS file and posts the overlay to the BFF", async () => {
    vi.mocked(requestEditorCompletion).mockResolvedValueOnce(wireResponse());
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");

    const resolver = surface.props?.provideCompletions;
    expect(resolver).toBeDefined();
    if (resolver === undefined) return;

    const response = await resolver(completionQuery(), new AbortController().signal);
    expect(requestEditorCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/repo",
        path: "src/app.ts",
        languageId: "typescript",
        text: "const value = {};\nvalue.\n",
        position: { line: 1, character: 6 },
        triggerKind: "trigger-character",
        triggerCharacter: ".",
        context: { queryText: "value." },
      }),
      expect.any(AbortSignal),
    );
    expect(response.items[0]?.label).toBe("value");
    expect(response.items[0]?.provenance).toEqual({ origin: "deterministic-completion" });
    expect(surface.props?.completionTriggerCharacters).toContain(".");
  });

  it("adds safe workspace snippets as distinct snippet completions", async () => {
    vi.mocked(requestEditorCompletion).mockResolvedValueOnce(wireResponse());
    vi.mocked(fetchWorkspaceSnippets).mockResolvedValueOnce(
      workspaceSnippetSnapshot({
        storeState: "ready",
        revision: 1,
        snippets: [
          {
            id: "test-log",
            name: "Test log",
            prefixes: ["tlog"],
            description: "Insert a deterministic test log",
            languages: ["typescript"],
            include: ["src/**/*.ts"],
            body: ["console.log(${1:value});", "$0"],
            revision: 1,
            provenance: { source: "workspace", workspaceFingerprint: "b".repeat(64) },
          },
        ],
      }),
    );
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");
    await waitFor(() =>
      expect(fetchWorkspaceSnippets).toHaveBeenCalledWith("/repo", expect.any(AbortSignal)),
    );

    const resolver = surface.props?.provideCompletions;
    expect(resolver).toBeDefined();
    if (resolver === undefined) return;

    const response = await resolver(
      {
        request: {
          request: { requestId: "r-snippet", streamId: "s-snippet", sequence: 1 },
          document: { uri: "keiko://doc", language: "typescript", version: 1 },
          position: { line: 0, column: 2 },
          triggerKind: "invoked",
          contextBudgetBytes: 4096,
        },
        documentText: "tl",
      },
      new AbortController().signal,
    );

    expect(response.items.map((item) => item.label)).toEqual(["tlog", "value"]);
    expect(response.items[0]).toMatchObject({
      kind: "snippet",
      insertAsSnippet: true,
      insertText: "console.log(${1:value});\n$0",
    });
    expect(response.provenance.sources).toContain("workspace-snippet");
  });

  it("forwards connected Files and Local Knowledge context selectors to completion", async () => {
    vi.mocked(requestEditorCompletion).mockResolvedValueOnce(wireResponse());
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(
      <EditorRuntimeWidget
        root="/repo"
        file="src/app.ts"
        linkedRoot="/repo"
        linkedFilePath="src/related.ts"
        linkedCapsuleIds={["cap-1"]}
        linkedCapsuleSetIds={["set-1"]}
      />,
    );
    await screen.findByTestId("editor-surface");

    const resolver = surface.props?.provideCompletions;
    expect(resolver).toBeDefined();
    if (resolver === undefined) return;

    await resolver(completionQuery(), new AbortController().signal);
    expect(requestEditorCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        context: {
          queryText: "value.",
          changedFiles: ["src/related.ts"],
          capsuleId: "cap-1",
        },
      }),
      expect.any(AbortSignal),
    );
  });

  it("omits optional completion context when there is no query text or connected context", async () => {
    vi.mocked(requestEditorCompletion).mockResolvedValueOnce(wireResponse());
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");

    const resolver = surface.props?.provideCompletions;
    expect(resolver).toBeDefined();
    if (resolver === undefined) return;

    await resolver(
      {
        request: {
          request: { requestId: "r-blank", streamId: "s-blank", sequence: 1 },
          document: { uri: "keiko://doc", language: "typescript", version: 1 },
          position: { line: 99, column: 0 },
          triggerKind: "invoked",
          contextBudgetBytes: 4096,
        },
        documentText: "\n",
      },
      new AbortController().signal,
    );
    const input = vi.mocked(requestEditorCompletion).mock.calls.at(-1)?.[0];
    expect(input).toEqual(expect.not.objectContaining({ context: expect.anything() }));
  });

  it("does not forward a focused Files path from a different root", async () => {
    vi.mocked(requestEditorCompletion).mockResolvedValueOnce(wireResponse());
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(
      <EditorRuntimeWidget
        root="/repo"
        file="src/app.ts"
        linkedRoot="/other"
        linkedFilePath="src/other.ts"
        linkedCapsuleSetIds={["set-1"]}
      />,
    );
    await screen.findByTestId("editor-surface");

    const resolver = surface.props?.provideCompletions;
    expect(resolver).toBeDefined();
    if (resolver === undefined) return;

    await resolver(completionQuery(), new AbortController().signal);
    expect(requestEditorCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        context: {
          queryText: "value.",
          capsuleSetId: "set-1",
        },
      }),
      expect.any(AbortSignal),
    );
  });

  it("registers no completion resolver for a non-source file", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ path: "notes.md", name: "notes.md", extension: "md" }),
    );
    render(<EditorRuntimeWidget root="/repo" file="notes.md" />);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.fileModel.identity.language).toBe("markdown");
    expect(surface.props?.provideCompletions).toBeUndefined();
  });
});

describe("EditorWidget — inline completion wiring (Issue #1200)", () => {
  function inlineWireResponse(): EditorInlineCompletionWireResponse {
    return {
      schemaVersion: "1",
      items: [{ insertText: "a + b;" }],
      provenance: {
        sources: ["model-assisted"],
        modelMode: "as-you-type",
        modelId: "fim-1",
        gatewayPolicyVersion: "editor-inline-completion/1",
        promptHash: "a".repeat(64),
      },
    };
  }

  function inlineQuery() {
    return {
      request: {
        request: { requestId: "r-1", streamId: "s-1:inline", sequence: 1 },
        document: { uri: "keiko://doc", language: "typescript" as const, version: 1 },
        position: { line: 1, column: 9 },
        triggerKind: "automatic" as const,
        contextBudgetBytes: 8192,
      },
      documentText: "function add(a, b) {\n  return \n}\n",
    };
  }

  it("wires an inline resolver for a TS/JS file and posts the overlay to the inline BFF", async () => {
    vi.mocked(requestEditorInlineCompletion).mockResolvedValueOnce(inlineWireResponse());
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");

    const resolver = surface.props?.provideInlineCompletions;
    expect(resolver).toBeDefined();
    if (resolver === undefined) return;

    const response = await resolver(inlineQuery(), new AbortController().signal);
    expect(requestEditorInlineCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        root: "/repo",
        path: "src/app.ts",
        languageId: "typescript",
        text: "function add(a, b) {\n  return \n}\n",
        position: { line: 1, character: 9 },
        triggerKind: "automatic",
      }),
      expect.any(AbortSignal),
    );
    expect(response.items[0]?.insertText).toBe("a + b;");
    expect(response.items[0]?.provenance.origin).toBe("ai-inline-completion");
  });

  it("forwards content-free telemetry snapshots to the telemetry route", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");

    const report = surface.props?.onInlineCompletionTelemetry;
    expect(report).toBeDefined();
    if (report === undefined) return;

    report({
      offered: 2,
      shown: 2,
      accepted: 1,
      rejected: 0,
      ignored: 1,
      partiallyAccepted: 0,
      requestCount: 3,
      requestLatencyMsP50: 45,
      requestLatencyMsP95: 80,
    });
    expect(reportEditorInlineCompletionTelemetry).toHaveBeenCalledWith({
      root: "/repo",
      offered: 2,
      shown: 2,
      accepted: 1,
      rejected: 0,
      ignored: 1,
      partiallyAccepted: 0,
      requestCount: 3,
      requestLatencyMsP50: 45,
      requestLatencyMsP95: 80,
    });
  });

  it("registers no inline resolver for a non-source file", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ path: "notes.md", name: "notes.md", extension: "md" }),
    );
    render(<EditorRuntimeWidget root="/repo" file="notes.md" />);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.provideInlineCompletions).toBeUndefined();
    expect(surface.props?.onInlineCompletionTelemetry).toBeUndefined();
  });

  it("remounts the editor surface when switching from non-source to source so providers install", async () => {
    vi.mocked(fetchFilesContent)
      .mockResolvedValueOnce(fileResponse({ path: "notes.md", name: "notes.md", extension: "md" }))
      .mockResolvedValueOnce(fileResponse());
    const { rerender } = render(<EditorRuntimeWidget root="/repo" file="notes.md" />);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.fileModel.identity.language).toBe("markdown");
    expect(surface.props?.provideInlineCompletions).toBeUndefined();
    // `waitFor` retries until its callback stops throwing, so an EXACT count inside it is one-way:
    // once the counter overshoots it can never become true again, and the test burns the whole
    // window before reporting a stale number. Wait for the settling condition, then pin the exact
    // count immediately — the pin itself is unchanged, it just fails on the first observation.
    await waitFor(() => {
      expect(surface.mounts).toBeGreaterThanOrEqual(1);
    });
    expect(surface.mounts).toBe(1);

    rerender(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await waitFor(() => {
      expect(surface.props?.fileModel.identity.language).toBe("typescript");
    });
    await waitFor(() => {
      expect(surface.props?.provideInlineCompletions).toBeDefined();
      expect(surface.mounts).toBeGreaterThanOrEqual(2);
    });
    expect(surface.mounts).toBe(2);
    expect(surface.unmounts).toBeGreaterThanOrEqual(1);
  });
});

describe("EditorWidget language intelligence (Issue #1201 / #2104)", () => {
  it("wires governed language resolvers for a TS/JS file", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    vi.mocked(requestEditorDiagnostics).mockResolvedValueOnce({
      diagnostics: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          severity: "error",
          message: "boom",
          source: "typescript",
        },
      ],
      truncated: false,
    });
    vi.mocked(requestEditorHover).mockResolvedValueOnce({ contents: "x: number" });
    vi.mocked(requestEditorSymbols).mockResolvedValueOnce({
      symbols: [
        {
          name: "value",
          kind: "constant",
          range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
        },
      ],
      truncated: false,
    });
    vi.mocked(requestEditorFormatting).mockResolvedValueOnce({
      edits: [
        {
          range: { start: { line: 0, character: 5 }, end: { line: 0, character: 8 } },
          newText: " = ",
        },
      ],
      truncated: false,
    });
    vi.mocked(requestEditorDefinition).mockResolvedValueOnce({
      locations: [
        {
          path: "src/def.ts",
          range: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } },
        },
      ],
      truncated: false,
    });
    vi.mocked(requestEditorReferences).mockResolvedValueOnce({
      locations: [
        {
          path: "src/ref.ts",
          range: { start: { line: 3, character: 1 }, end: { line: 3, character: 6 } },
        },
      ],
      includesDeclaration: true,
      truncated: false,
    });
    vi.mocked(requestEditorCodeActions).mockResolvedValueOnce({
      actions: [{ title: "Fix", kind: "quickfix", edits: [] }],
      truncated: false,
      returnedCount: 1,
      totalCount: 1,
    });
    vi.mocked(requestEditorSignatureHelp).mockResolvedValueOnce({
      signatures: [{ label: "fn(value: string)", parameters: [{ label: "value" }] }],
      activeSignature: 0,
      activeParameter: 0,
      truncated: false,
      returnedCount: 1,
      totalCount: 1,
    });
    const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-existing" }));
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" openEditorFile={openEditorFile} />);
    await screen.findByTestId("editor-surface");

    const identity = { requestId: "r", streamId: "s", sequence: 1 };
    const document = { ...loadedIdentity(), version: 1 };

    const diagnostics = surface.props?.provideDiagnostics;
    expect(diagnostics).toBeDefined();
    if (diagnostics === undefined) return;
    const diagResponse = await diagnostics(
      { request: { request: identity, document }, documentText: "const value = 1;\n" },
      new AbortController().signal,
    );
    expect(requestEditorDiagnostics).toHaveBeenCalledWith(
      expect.objectContaining({ root: "/repo", path: "src/app.ts", languageId: "typescript" }),
      expect.any(AbortSignal),
    );
    expect(diagResponse.diagnostics[0]?.message).toBe("boom");

    const hover = surface.props?.provideHover;
    expect(hover).toBeDefined();
    if (hover === undefined) return;
    const hoverResponse = await hover(
      {
        request: { request: identity, document, position: { line: 0, column: 6 } },
        documentText: "const value = 1;\n",
      },
      new AbortController().signal,
    );
    expect(requestEditorHover).toHaveBeenCalledWith(
      expect.objectContaining({ position: { line: 0, character: 6 } }),
      expect.any(AbortSignal),
    );
    expect(hoverResponse.hover.contents).toBe("x: number");

    const symbols = surface.props?.provideSymbols;
    expect(symbols).toBeDefined();
    if (symbols === undefined) return;
    const symbolResponse = await symbols(
      { request: { request: identity, document }, documentText: "const value = 1;\n" },
      new AbortController().signal,
    );
    expect(symbolResponse.symbols[0]?.name).toBe("value");

    const formatting = surface.props?.provideFormatting;
    expect(formatting).toBeDefined();
    if (formatting === undefined) return;
    const formatResponse = await formatting(
      {
        request: {
          request: identity,
          document,
          options: { tabSize: 2, insertSpaces: true },
        },
        documentText: "const value=1;\n",
      },
      new AbortController().signal,
    );
    expect(requestEditorFormatting).toHaveBeenCalledWith(
      expect.objectContaining({ options: { tabSize: 2, insertSpaces: true } }),
      expect.any(AbortSignal),
    );
    expect(formatResponse.edits[0]?.newText).toBe(" = ");

    const definition = surface.props?.provideDefinition;
    expect(definition).toBeDefined();
    if (definition === undefined) return;
    const definitionResponse = await definition(
      {
        request: { request: identity, document, position: { line: 0, column: 6 } },
        documentText: "const value=1;\n",
      },
      new AbortController().signal,
    );
    expect(requestEditorDefinition).toHaveBeenCalledWith(
      expect.objectContaining({ position: { line: 0, character: 6 } }),
      expect.any(AbortSignal),
    );
    expect(definitionResponse.locations[0]?.path).toBe("src/def.ts");
    expect(openEditorFile).toHaveBeenCalledWith({
      root: "/repo",
      path: "src/def.ts",
      lineStart: 3,
      lineEnd: 3,
    });
    const uri = surface.props?.uriForPath?.("src/def.ts", { toString: () => "current" }) as
      | {
          readonly scheme?: string;
          readonly authority?: string;
          readonly fsPath?: string;
          readonly with?: unknown;
          toString(): string;
        }
      | undefined;
    expect(uri?.toString()).toContain("/src/def.ts");
    expect(uri).toEqual(
      expect.objectContaining({
        scheme: "keiko-editor",
        authority: "workspace",
        fsPath: expect.stringContaining("/src/def.ts"),
        with: expect.any(Function),
      }),
    );
    expect(surface.props?.provideTypeDefinition).toBeDefined();
    expect(surface.props?.provideImplementation).toBeDefined();
    expect(surface.props?.provideCallHierarchy).toBeDefined();
    expect(surface.props?.provideInlayHints).toBeDefined();
    expect(surface.props?.callHierarchyLabels?.title).toBe("Call hierarchy");

    const references = surface.props?.provideReferences;
    expect(references).toBeDefined();
    if (references === undefined) return;
    const referencesResponse = await references(
      {
        request: {
          request: identity,
          document,
          position: { line: 0, column: 6 },
          includeDeclaration: true,
        },
        documentText: "const value=1;\n",
      },
      new AbortController().signal,
    );
    expect(referencesResponse.includesDeclaration).toBe(true);
    expect(referencesResponse.locations[0]?.path).toBe("src/ref.ts");
    expect(openEditorFile).toHaveBeenCalledTimes(2);
    expect(openEditorFile).toHaveBeenLastCalledWith({
      root: "/repo",
      path: "src/ref.ts",
      lineStart: 4,
      lineEnd: 4,
    });

    const codeActions = surface.props?.provideCodeActions;
    expect(codeActions).toBeDefined();
    if (codeActions === undefined) return;
    const actionResponse = await codeActions(
      {
        request: {
          request: identity,
          document,
          range: { start: { line: 0, column: 0 }, end: { line: 0, column: 5 } },
          diagnostics: [],
        },
        documentText: "const value=1;\n",
      },
      new AbortController().signal,
    );
    expect(actionResponse.actions[0]?.title).toBe("Fix");

    const signatureHelp = surface.props?.provideSignatureHelp;
    expect(signatureHelp).toBeDefined();
    if (signatureHelp === undefined) return;
    const signatureResponse = await signatureHelp(
      {
        request: { request: identity, document, position: { line: 0, column: 6 } },
        documentText: "fn(",
      },
      new AbortController().signal,
    );
    expect(signatureResponse.signatures[0]?.label).toBe("fn(value: string)");
  });

  it("updates breadcrumbs from the shared document-symbol response and reveals clicked segments", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        content: "class Greeter {\n  run() {\n    return 1;\n  }\n}\n",
      }),
    );
    vi.mocked(requestEditorSymbols).mockResolvedValueOnce({
      symbols: [
        {
          name: "Greeter",
          kind: "class",
          range: { start: { line: 0, character: 0 }, end: { line: 4, character: 1 } },
        },
        {
          name: "run",
          kind: "method",
          range: { start: { line: 1, character: 2 }, end: { line: 3, character: 3 } },
        },
      ],
      truncated: false,
    });

    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");
    act(() => {
      surface.props?.onCursorChange?.({ line: 2, column: 4 });
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Greeter" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "run" })).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole("button", { name: "Greeter" }));
    await waitFor(() => {
      expect(surface.props?.revealRequest?.range.start).toEqual({ line: 0, column: 0 });
    });
  });

  it("registers no language-intelligence resolvers for a non-source file", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ path: "notes.md", name: "notes.md", extension: "md" }),
    );
    render(<EditorRuntimeWidget root="/repo" file="notes.md" />);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.provideDiagnostics).toBeUndefined();
    expect(surface.props?.provideHover).toBeUndefined();
    expect(surface.props?.provideSymbols).toBeUndefined();
    expect(surface.props?.provideFormatting).toBeUndefined();
    expect(surface.props?.provideDefinition).toBeUndefined();
    expect(surface.props?.provideTypeDefinition).toBeUndefined();
    expect(surface.props?.provideImplementation).toBeUndefined();
    expect(surface.props?.provideCallHierarchy).toBeUndefined();
    expect(surface.props?.provideInlayHints).toBeUndefined();
    expect(surface.props?.provideReferences).toBeUndefined();
    expect(surface.props?.provideCodeActions).toBeUndefined();
    expect(surface.props?.provideSignatureHelp).toBeUndefined();
  });

  it("opens a rename changeset for review and applies accepted edits to the buffer", async () => {
    const originalPrompt = window.prompt;
    window.prompt = vi.fn(() => "renamed");
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    vi.mocked(requestEditorRenamePrepare).mockResolvedValueOnce({
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      placeholder: "value",
    });
    vi.mocked(requestEditorRenameApply).mockResolvedValueOnce({
      schemaVersion: "1",
      files: [
        {
          path: "src/app.ts",
          expectedContentHash: BASE_VERSION.contentHash,
          edits: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
              newText: "renamed",
            },
          ],
        },
      ],
      truncated: false,
      filesTruncated: false,
      returnedFileCount: 1,
      totalFileCount: 1,
      returnedEditCount: 1,
      totalEditCount: 1,
      unreadableFileCount: 0,
    });

    try {
      render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
      await screen.findByTestId("editor-surface");
      act(() => {
        surface.props?.onCursorChange?.({ line: 0, column: 6 });
      });
      await waitFor(() => {
        expect(surface.props?.onRenameSymbol).toBeDefined();
      });

      await act(async () => {
        surface.props?.onRenameSymbol?.();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(diffSurface.props?.model.files[0]?.modified).toContain("renamed");
      });
      act(() => {
        diffSurface.props?.onApply?.();
      });
      await waitFor(() => {
        expect(surface.props?.hostEditRequest?.text).toBe("const renamed = 1;\n");
      });
      const request = surface.props?.hostEditRequest;
      if (request === undefined) return;
      act(() => {
        surface.props?.onContentChange(
          { text: request.text, sizeBytes: request.text.length },
          request.origin,
        );
      });
      await waitFor(() => {
        expect(surface.props?.buffer.content.text).toBe("const renamed = 1;\n");
      });
      expect(surface.props?.fileModel.lastChangeOrigin).toBe("applied-patch");
      expect(saveFilesContent).not.toHaveBeenCalled();
    } finally {
      window.prompt = originalPrompt;
    }
  });

  it("applies accepted rename edits to a loaded closed-file buffer without saving to disk", async () => {
    const originalPrompt = window.prompt;
    const onDirtyChange = vi.fn();
    window.prompt = vi.fn(() => "renamed");
    vi.mocked(fetchFilesContent)
      .mockResolvedValueOnce(fileResponse())
      .mockResolvedValueOnce(
        fileResponse({
          path: "src/other.ts",
          name: "other.ts",
          content: "const value = 1;\n",
        }),
      );
    vi.mocked(requestEditorRenamePrepare).mockResolvedValueOnce({
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      placeholder: "value",
    });
    vi.mocked(requestEditorRenameApply).mockResolvedValueOnce({
      schemaVersion: "1",
      files: [
        {
          path: "src/other.ts",
          expectedContentHash: BASE_VERSION.contentHash,
          edits: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
              newText: "renamed",
            },
          ],
        },
      ],
      truncated: false,
      filesTruncated: false,
      returnedFileCount: 1,
      totalFileCount: 1,
      returnedEditCount: 1,
      totalEditCount: 1,
      unreadableFileCount: 0,
    });

    try {
      const { rerender } = render(
        <EditorRuntimeWidget
          root="/repo"
          file="src/app.ts"
          openFiles={["src/app.ts", "src/other.ts"]}
          onDirtyChange={onDirtyChange}
        />,
      );
      await screen.findByTestId("editor-surface");
      act(() => {
        surface.props?.onCursorChange?.({ line: 0, column: 6 });
      });
      await act(async () => {
        surface.props?.onRenameSymbol?.();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(diffSurface.props?.model.files[0]?.displayPath).toBe("src/other.ts");
      });

      act(() => {
        diffSurface.props?.onApply?.();
      });
      rerender(
        <EditorRuntimeWidget
          root="/repo"
          file="src/other.ts"
          openFiles={["src/app.ts", "src/other.ts"]}
          onDirtyChange={onDirtyChange}
        />,
      );
      await waitFor(() => {
        expect(surface.props?.buffer.content.relativePath).toBe("src/other.ts");
      });
      expect(surface.props?.buffer.content.text).toBe("const renamed = 1;\n");
      expect(surface.props?.fileModel.dirty).toBe(true);
      expect(onDirtyChange).toHaveBeenCalledWith("src/other.ts", true);
      expect(saveFilesContent).not.toHaveBeenCalled();
    } finally {
      window.prompt = originalPrompt;
    }
  });

  it("applies a wide rename touching more files than the session cache capacity", async () => {
    // Regression for Issue #2105: a rename whose changeset touches more distinct closed files than
    // the bounded session cache (SESSION_CACHE_CAPACITY = 16) used to evict its own freshly-fetched
    // sources before Accept, producing a spurious VERSION_MISMATCH ("not loaded") that aborted the
    // whole apply. The review-time snapshots must let every file apply.
    const originalPrompt = window.prompt;
    const onDirtyChange = vi.fn();
    window.prompt = vi.fn(() => "renamed");
    const closedPaths = Array.from({ length: 20 }, (_, index) => `src/use-${String(index)}.ts`);
    vi.mocked(fetchFilesContent).mockImplementation((_root, path) =>
      Promise.resolve(
        fileResponse({
          path,
          name: path.slice(path.lastIndexOf("/") + 1),
          content: "const value = 1;\n",
        }),
      ),
    );
    vi.mocked(requestEditorRenamePrepare).mockResolvedValueOnce({
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      placeholder: "value",
    });
    vi.mocked(requestEditorRenameApply).mockResolvedValueOnce({
      schemaVersion: "1",
      files: closedPaths.map((path) => ({
        path,
        expectedContentHash: BASE_VERSION.contentHash,
        edits: [
          {
            range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
            newText: "renamed",
          },
        ],
      })),
      truncated: false,
      filesTruncated: false,
      returnedFileCount: closedPaths.length,
      totalFileCount: closedPaths.length,
      returnedEditCount: closedPaths.length,
      totalEditCount: closedPaths.length,
      unreadableFileCount: 0,
    });

    try {
      render(
        <EditorRuntimeWidget
          root="/repo"
          file="src/app.ts"
          openFiles={["src/app.ts"]}
          onDirtyChange={onDirtyChange}
        />,
      );
      await screen.findByTestId("editor-surface");
      act(() => {
        surface.props?.onCursorChange?.({ line: 0, column: 6 });
      });
      await act(async () => {
        surface.props?.onRenameSymbol?.();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(diffSurface.props?.model.files.length).toBe(closedPaths.length);
      });

      act(() => {
        diffSurface.props?.onApply?.();
      });
      // Every changeset file applies — including the earliest-cached ones that the LRU would have
      // evicted — so no file is falsely reported as unloaded and nothing is written to disk.
      await waitFor(() => {
        expect(onDirtyChange).toHaveBeenCalledWith("src/use-0.ts", true);
      });
      for (const path of closedPaths) {
        expect(onDirtyChange).toHaveBeenCalledWith(path, true);
      }
      expect(saveFilesContent).not.toHaveBeenCalled();
    } finally {
      window.prompt = originalPrompt;
    }
  });

  it("reports a rename precondition conflict without applying stale edits", async () => {
    const originalPrompt = window.prompt;
    window.prompt = vi.fn(() => "renamed");
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    vi.mocked(requestEditorRenamePrepare).mockResolvedValueOnce({
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      placeholder: "value",
    });
    vi.mocked(requestEditorRenameApply).mockResolvedValueOnce({
      schemaVersion: "1",
      files: [
        {
          path: "src/app.ts",
          expectedContentHash: "b".repeat(64),
          edits: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
              newText: "renamed",
            },
          ],
        },
      ],
      truncated: false,
      filesTruncated: false,
      returnedFileCount: 1,
      totalFileCount: 1,
      returnedEditCount: 1,
      totalEditCount: 1,
      unreadableFileCount: 0,
    });

    try {
      render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
      await screen.findByTestId("editor-surface");
      act(() => {
        surface.props?.onCursorChange?.({ line: 0, column: 6 });
      });
      await act(async () => {
        surface.props?.onRenameSymbol?.();
        await Promise.resolve();
      });
      await waitFor(() => {
        expect(diffSurface.props?.model.files[0]?.modified).toContain("renamed");
      });
      act(() => {
        diffSurface.props?.onApply?.();
      });
      await screen.findByText(/changed after the rename was prepared/u);
      expect(surface.props?.buffer.content.text).toBe("const value = 1;\n");
    } finally {
      window.prompt = originalPrompt;
    }
  });

  it("names a file of the rename that changed on disk in the language of the interface", async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const originalPrompt = window.prompt;
    window.prompt = vi.fn(() => "renamed");
    vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse());
    const range = { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } };
    vi.mocked(requestEditorRenamePrepare).mockResolvedValueOnce({ range, placeholder: "value" });
    vi.mocked(requestEditorRenameApply).mockResolvedValueOnce({
      schemaVersion: "1",
      files: [
        {
          path: "src/other.ts",
          expectedContentHash: "b".repeat(64),
          edits: [{ range, newText: "renamed" }],
        },
      ],
      truncated: false,
      filesTruncated: false,
      returnedFileCount: 1,
      totalFileCount: 1,
      returnedEditCount: 1,
      totalEditCount: 1,
      unreadableFileCount: 0,
    });
    try {
      render(
        <I18nProvider>
          <EditorRuntimeWidget root="/repo" file="src/app.ts" />
        </I18nProvider>,
      );
      await screen.findByTestId("editor-surface");
      act(() => {
        surface.props?.onCursorChange?.({ line: 0, column: 6 });
      });
      await act(async () => {
        surface.props?.onRenameSymbol?.();
        await Promise.resolve();
      });
      const changed = translateOptionalWidget("de", "editor.rename.changed", {
        file: "src/other.ts",
      });
      await screen.findByText(changed, { exact: false });
      expect(window.prompt).toHaveBeenCalledWith("Symbol umbenennen", "value");
    } finally {
      window.prompt = originalPrompt;
    }
  });

  // A capped rename changeset renames a fraction of the references and leaves the rest pointing at
  // the old name. It must never be presented as the finished rename: state the counts and refuse
  // Apply, rather than silently renaming 1 of 400 files.
  it("refuses to apply a truncated rename changeset and states the missing counts", async () => {
    const originalPrompt = window.prompt;
    window.prompt = vi.fn(() => "renamed");
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    vi.mocked(requestEditorRenamePrepare).mockResolvedValueOnce({
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      placeholder: "value",
    });
    vi.mocked(requestEditorRenameApply).mockResolvedValueOnce({
      schemaVersion: "1",
      files: [
        {
          path: "src/app.ts",
          expectedContentHash: BASE_VERSION.contentHash,
          edits: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
              newText: "renamed",
            },
          ],
        },
      ],
      truncated: true,
      filesTruncated: true,
      returnedFileCount: 1,
      totalFileCount: 400,
      returnedEditCount: 1,
      totalEditCount: 1_200,
      unreadableFileCount: 2,
    });

    try {
      render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
      await screen.findByTestId("editor-surface");
      act(() => {
        surface.props?.onCursorChange?.({ line: 0, column: 6 });
      });
      await waitFor(() => {
        expect(surface.props?.onRenameSymbol).toBeDefined();
      });
      await act(async () => {
        surface.props?.onRenameSymbol?.();
        await Promise.resolve();
      });

      const notice = await screen.findByTestId("editor-rename-incomplete");
      await waitFor(() => {
        expect(notice).toHaveTextContent("1 of 400 file(s)");
      });
      await waitFor(() => {
        expect(notice).toHaveTextContent("1 of 1200 reference(s)");
      });
      await waitFor(() => {
        expect(notice).toHaveTextContent("2 file(s) could not be read");
      });
      expect(diffSurface.props?.actions?.canApply).toBe(false);
      expect(diffSurface.props?.actions?.canReject).toBe(true);

      // Even invoked directly (the control itself is disabled), Accept must not touch the buffer.
      act(() => {
        diffSurface.props?.onApply?.();
      });
      await screen.findByText(/incomplete and was not applied/u);
      expect(surface.props?.hostEditRequest).toBeUndefined();
      expect(surface.props?.buffer.content.text).toBe("const value = 1;\n");
    } finally {
      window.prompt = originalPrompt;
    }
  });

  it("shows no truncation notice for a complete rename changeset", async () => {
    const originalPrompt = window.prompt;
    window.prompt = vi.fn(() => "renamed");
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    vi.mocked(requestEditorRenamePrepare).mockResolvedValueOnce({
      range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
      placeholder: "value",
    });
    vi.mocked(requestEditorRenameApply).mockResolvedValueOnce({
      schemaVersion: "1",
      files: [
        {
          path: "src/app.ts",
          expectedContentHash: BASE_VERSION.contentHash,
          edits: [
            {
              range: { start: { line: 0, character: 6 }, end: { line: 0, character: 11 } },
              newText: "renamed",
            },
          ],
        },
      ],
      truncated: false,
      filesTruncated: false,
      returnedFileCount: 1,
      totalFileCount: 1,
      returnedEditCount: 1,
      totalEditCount: 1,
      unreadableFileCount: 0,
    });

    try {
      render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
      await screen.findByTestId("editor-surface");
      act(() => {
        surface.props?.onCursorChange?.({ line: 0, column: 6 });
      });
      await waitFor(() => {
        expect(surface.props?.onRenameSymbol).toBeDefined();
      });
      await act(async () => {
        surface.props?.onRenameSymbol?.();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(diffSurface.props?.model.files[0]?.modified).toContain("renamed");
      });
      expect(screen.queryByTestId("editor-rename-incomplete")).toBeNull();
      expect(diffSurface.props?.actions?.canApply).toBe(true);
    } finally {
      window.prompt = originalPrompt;
    }
  });

  it("keeps unavailable language providers non-blocking in the editor status", async () => {
    installFakeEventSource();
    vi.mocked(fetchEditorLanguageCapabilities).mockResolvedValueOnce({
      schemaVersion: "1",
      providers: [
        {
          id: "python-lsp",
          languages: ["python"],
          operations: ["diagnostics", "completion", "hover", "symbols"],
          availability: "unavailable",
          unavailableReason: "Required host language tool is blocked by host execution policy.",
        },
      ],
    });
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        path: "src/tool.py",
        name: "tool.py",
        extension: "py",
        content: "value = 1\n",
      }),
    );

    render(<EditorRuntimeWidget windowId="provider-status" root="/repo" file="src/tool.py" />);
    await screen.findByTestId("editor-surface");

    await waitFor(() => {
      expect(surface.props?.provideCompletions).toBeUndefined();
      expect(surface.props?.provideDiagnostics).toBeUndefined();
      expect(surface.props?.provideHover).toBeUndefined();
      expect(surface.props?.provideSymbols).toBeUndefined();
      expect(surface.props?.provideFormatting).toBeUndefined();
      expect(surface.props?.provideDefinition).toBeUndefined();
      expect(surface.props?.provideReferences).toBeUndefined();
      expect(surface.props?.provideCodeActions).toBeUndefined();
      expect(surface.props?.provideSignatureHelp).toBeUndefined();
      expect(editorStatusField("language-service")).toHaveTextContent("LSP unavailable");
    });
    expect(editorStatusField("language-service")).toHaveAttribute(
      "aria-label",
      "Language provider unavailable: Required host language tool is blocked by host execution policy.",
    );
    expect(fetchEditorLanguageCapabilities).toHaveBeenCalledWith("/repo");
  });

  it("wires Rust semantic tokens and preserves syntax fallback when the server declines", async () => {
    vi.mocked(fetchEditorLanguageCapabilities).mockResolvedValueOnce({
      schemaVersion: "1",
      providers: [
        {
          id: "rust-lsp",
          languages: ["rust"],
          operations: ["diagnostics", "hover"],
          availability: "available",
        },
      ],
    });
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        path: "src/lib.rs",
        name: "lib.rs",
        extension: "rs",
        content: "struct Value;\n",
      }),
    );

    render(<EditorRuntimeWidget root="/repo" file="src/lib.rs" />);
    await screen.findByTestId("editor-surface");
    await waitFor(() => expect(surface.props?.semanticTokens).toBeDefined());
    const semantic = surface.props?.semanticTokens;
    expect(semantic?.provider.getLegend().tokenTypes).toContain("struct");
    const uri = surface.props?.fileModel.identity.uri ?? "";
    const result = await semantic?.provider.provideDocumentSemanticTokens(
      {
        getValue: () => "struct Value;\n",
        getVersionId: () => 3,
        getLineCount: () => 1,
        getLineMaxColumn: () => 14,
        uri: { toString: () => uri },
      },
      null,
      { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => {} }) },
    );

    expect(result).toBeNull();
    expect(requestEditorSemanticTokens).toHaveBeenCalledWith(
      {
        root: "/repo",
        path: "src/lib.rs",
        text: "struct Value;\n",
        version: 3,
      },
      expect.any(AbortSignal),
    );
  });

  it("keeps semantic tokens off for a non-Rust provider even when hover is negotiated available (client gate is a hardcoded language literal, not a shared capability flag)", async () => {
    vi.mocked(fetchEditorLanguageCapabilities).mockResolvedValueOnce({
      schemaVersion: "1",
      providers: [
        {
          id: "python-lsp",
          languages: ["python"],
          operations: ["diagnostics", "hover"],
          availability: "available",
        },
      ],
    });
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        path: "src/lib.py",
        name: "lib.py",
        extension: "py",
        content: "value = 1\n",
      }),
    );

    render(<EditorRuntimeWidget root="/repo" file="src/lib.py" />);
    await screen.findByTestId("editor-surface");
    await waitFor(() => expect(surface.props?.provideHover).toBeDefined());

    expect(surface.props?.semanticTokens).toBeUndefined();
    expect(requestEditorSemanticTokens).not.toHaveBeenCalled();
  });
});

describe("EditorWidget — status bar and command surface (Issue #1205)", () => {
  function statusField(id: string): Element | null {
    return screen.getByTestId("editor-status-bar").querySelector(`[data-field="${id}"]`);
  }

  it("renders the unified status bar with accessible tab + tabpanel roles", async () => {
    await renderLoaded();
    // A valid single-document tablist drives an associated tabpanel (the editor host).
    const tab = screen.getByRole("tab", { name: /app\.ts/ });
    const tabpanel = screen.getByRole("tabpanel");
    expect(tab).toHaveAttribute("aria-selected", "true");
    expect(tab.id).toBe("ed-editor-test-active-tab");
    expect(tab).toHaveAttribute("aria-controls", tabpanel.id);
    expect(tabpanel).toHaveAttribute("aria-labelledby", tab.id);
    expect(tabpanel).toContainElement(screen.getByTestId("editor-surface"));
    // The unified status bar is the single status surface, so the editor's own footer is suppressed.
    expect(surface.props?.showStatusFooter).toBe(false);
    expect(statusField("language")).toHaveTextContent("TypeScript");
    expect(statusField("completions")).toHaveTextContent("Completions on");
  });

  it("renders multiple open document tabs and emits select/close intents", async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn(() => true);
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());

    render(
      <EditorRuntimeWidget
        windowId="editor-tabs"
        root="/repo"
        file="src/app.ts"
        openFiles={["src/app.ts", "package.json"]}
        dirtyFiles={["package.json"]}
        onSelectOpenFile={onSelect}
        onCloseOpenFile={onClose}
      />,
    );
    await screen.findByTestId("editor-surface");

    const active = screen.getByRole("tab", { name: "src/app.ts" });
    const inactive = screen.getByRole("tab", { name: "package.json" });
    expect(active).toHaveAttribute("aria-selected", "true");
    expect(inactive).toHaveAttribute("aria-selected", "false");
    expect(inactive.closest(".ed-tab")).toHaveAttribute("data-dirty", "true");
    expect(active.querySelector(".fi-img")).toHaveAttribute("data-file-type", "typescript");
    expect(inactive.querySelector(".fi-img")).toHaveAttribute("data-file-type", "json");
    expect(inactive.querySelector(".ed-dirty")).not.toHaveAttribute("title");

    await userEvent.click(inactive);
    expect(onSelect).toHaveBeenCalledWith("package.json");

    // #2802 — the close affordance is a non-focusable descendant of its own `role="tab"` element
    // (a `role="tablist"` may own nothing else), so it is no longer an exposed button. The close
    // INTENT is what this pin owns, and it now has to hold on both the pointer and the keyboard.
    const close = inactive.querySelector<HTMLElement>('[data-tab-close-file="package.json"]');
    expect(close).not.toBeNull();
    expect(screen.queryByRole("button", { name: "Close package.json" })).toBeNull();

    await userEvent.click(close as HTMLElement);
    expect(onClose).toHaveBeenCalledWith("package.json");

    onClose.mockClear();
    fireEvent.keyDown(inactive, { key: "Delete" });
    expect(onClose).toHaveBeenCalledWith("package.json");
  });

  it("emits selection when clicking the active tab of an inactive split pane", async () => {
    const onSelect = vi.fn();
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse({ path: "right-a.md" }));

    render(
      <EditorRuntimeWidget
        windowId="editor-inactive-pane-tab"
        root="/repo"
        file="right-a.md"
        openFiles={["right-a.md", "right-b.md"]}
        paneId="pane-2"
        activePaneId="pane-1"
        onSelectOpenFile={onSelect}
      />,
    );
    await screen.findByTestId("editor-surface");

    await userEvent.click(screen.getByRole("tab", { name: "right-a.md" }));
    expect(onSelect).toHaveBeenCalledWith("right-a.md");
  });

  it("deduplicates tab inputs and ignores empty tab entries from the host", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    render(
      <EditorRuntimeWidget
        windowId="editor-dedupe-tabs"
        root="/repo"
        file="src/app.ts"
        openFiles={["", "src/app.ts", "src/app.ts"]}
      />,
    );
    await screen.findByTestId("editor-surface");

    expect(screen.getAllByRole("tab")).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "src/app.ts" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("restores an edited tab from the in-memory editor session cache", async () => {
    vi.mocked(fetchFilesContent)
      .mockResolvedValueOnce(
        fileResponse({ path: "src/a.ts", name: "a.ts", content: "const a = 1;\n" }),
      )
      .mockResolvedValueOnce(
        fileResponse({ path: "src/b.ts", name: "b.ts", content: "const b = 1;\n" }),
      );

    const { rerender } = render(
      <EditorRuntimeWidget root="/repo" file="src/a.ts" openFiles={["src/a.ts", "src/b.ts"]} />,
    );
    await screen.findByTestId("editor-surface");
    act(() => {
      surface.props?.onContentChange({ text: "const a = 2;\n", sizeBytes: 13 }, "human");
    });

    rerender(
      <EditorRuntimeWidget root="/repo" file="src/b.ts" openFiles={["src/a.ts", "src/b.ts"]} />,
    );
    await waitFor(() => {
      expect(surface.props?.buffer.content.relativePath).toBe("src/b.ts");
    });

    rerender(
      <EditorRuntimeWidget root="/repo" file="src/a.ts" openFiles={["src/a.ts", "src/b.ts"]} />,
    );
    await waitFor(() => {
      expect(surface.props?.buffer.content.relativePath).toBe("src/a.ts");
    });
    expect(surface.props?.buffer.content.text).toBe("const a = 2;\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(fetchFilesContent).toHaveBeenCalledTimes(2);
  });

  it("derives unique tab and tabpanel IDs for multiple editor windows", async () => {
    vi.mocked(fetchFilesContent)
      .mockResolvedValueOnce(fileResponse({ path: "src/a.ts", name: "a.ts" }))
      .mockResolvedValueOnce(fileResponse({ path: "src/b.ts", name: "b.ts" }));

    render(
      <>
        <EditorRuntimeWidget windowId="win/a" root="/repo" file="src/a.ts" />
        <EditorRuntimeWidget windowId="win:b" root="/repo" file="src/b.ts" />
      </>,
    );

    await waitFor(() => {
      expect(screen.getAllByTestId("editor-surface")).toHaveLength(2);
    });
    const tabs = screen.getAllByRole("tab");
    const tabpanels = screen.getAllByRole("tabpanel");
    expect(tabs).toHaveLength(2);
    expect(tabpanels).toHaveLength(2);
    expect(tabs[0]?.id).toBe("ed-win-a-active-tab");
    expect(tabs[1]?.id).toBe("ed-win-b-active-tab");
    expect(tabs[0]?.id).not.toBe(tabs[1]?.id);
    for (const [index, tab] of tabs.entries()) {
      const panel = tabpanels[index];
      expect(panel).toBeDefined();
      expect(tab).toHaveAttribute("aria-controls", panel?.id);
      expect(panel).toHaveAttribute("aria-labelledby", tab.id);
    }
  });

  it("falls back to the editor DOM id segment when the supplied window id is empty", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());

    render(<EditorRuntimeWidget windowId="" root="/repo" file="src/app.ts" />);

    await screen.findByTestId("editor-surface");
    expect(screen.getByRole("tab", { name: "src/app.ts" }).id).toBe("ed-editor-active-tab");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("id", "ed-editor-tabpanel");
  });

  it("keeps tabpanel wiring for loading, error, and empty editor states", async () => {
    vi.mocked(fetchFilesContent).mockReturnValueOnce(new Promise<FilesContentResponse>(() => {}));
    const loading = render(
      <EditorRuntimeWidget windowId="editor-loading" root="/repo" file="src/app.ts" />,
    );
    const loadingTab = screen.getByRole("tab", { name: /src\/app\.ts/ });
    const loadingPanel = screen.getByRole("tabpanel");
    expect(loadingPanel).toHaveTextContent(/loading file/i);
    expect(loadingTab).toHaveAttribute("aria-controls", loadingPanel.id);
    expect(loadingPanel).toHaveAttribute("aria-labelledby", loadingTab.id);
    loading.unmount();

    vi.mocked(fetchFilesContent).mockRejectedValueOnce(
      new ApiError("DENIED", "This file cannot be edited.", 403),
    );
    const error = render(
      <EditorRuntimeWidget windowId="editor-error" root="/repo" file="src/app.ts" />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(/cannot be edited/i);
    const errorTab = screen.getByRole("tab", { name: /src\/app\.ts/ });
    const errorPanel = screen.getByRole("tabpanel");
    expect(errorTab).toHaveAttribute("aria-controls", errorPanel.id);
    expect(errorPanel).toHaveAttribute("aria-labelledby", errorTab.id);
    error.unmount();

    render(<EditorRuntimeWidget windowId="editor-empty" />);
    const emptyTab = screen.getByRole("tab", { name: "Editor" });
    const emptyPanel = screen.getByRole("tabpanel");
    expect(emptyPanel).toContainElement(screen.getByRole("note"));
    expect(emptyTab).toHaveAttribute("aria-controls", emptyPanel.id);
    expect(emptyPanel).toHaveAttribute("aria-labelledby", emptyTab.id);
  });

  it("preserves long path labels in the tab tooltip and truncation wrapper", async () => {
    const longPath = "src/very/deeply/nested/component/with-a-long-file-name-for-tabs.ts";
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ path: longPath, name: "with-a-long-file-name-for-tabs.ts" }),
    );
    render(<EditorRuntimeWidget windowId="editor-long-path" root="/repo" file={longPath} />);
    await screen.findByTestId("editor-surface");

    const tab = screen.getByRole("tab", { name: longPath });
    expect(tab).toHaveAttribute("data-tip", longPath);
    expect(tab).not.toHaveAttribute("title");
    const label = tab.querySelector(".ed-tab-label");
    expect(label).not.toBeNull();
    expect(label).toHaveTextContent(longPath);
  });

  it("compacts overflowing editor tabs into an accessible hidden-tab chooser", async () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement): DOMRect {
        if (this.classList.contains("ed-tablist")) {
          return {
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: 260,
            bottom: 32,
            width: 260,
            height: 32,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });
    try {
      vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
      const onSelectOpenFile = vi.fn();
      const draggedPaths: string[] = [];
      render(
        <EditorRuntimeWidget
          windowId="editor-tabs-compact"
          root="/repo"
          file="src/app.ts"
          openFiles={["src/app.ts", "README.md", "src/other.ts"]}
          onSelectOpenFile={onSelectOpenFile}
          renderTabHandle={(path, _active, _dirty, context) => ({
            draggable: true,
            onDragStart: () => {
              context?.onDragModeStart?.();
              draggedPaths.push(path);
            },
          })}
        />,
      );
      await screen.findByTestId("editor-surface");

      await waitFor(() => {
        expect(screen.getAllByRole("tab")).toHaveLength(1);
      });
      const summary = screen.getByLabelText("2 more open documents");
      expect(summary).toHaveTextContent("+2");
      expect(summary).not.toHaveClass("ui-tip");
      expect(summary).not.toHaveAttribute("data-tip");
      expect(summary).not.toHaveAttribute("title");

      await userEvent.click(summary);
      expect(summary.closest("details")).toHaveAttribute("open");
      await userEvent.click(document.body);
      await waitFor(() => {
        expect(summary).toHaveAttribute("aria-expanded", "false");
      });
      expect(summary.closest("details")).not.toHaveAttribute("open");

      await userEvent.click(summary);
      const hiddenTab = screen.getByRole("button", { name: "README.md" });
      expect(hiddenTab).not.toHaveClass("ui-tip");
      expect(hiddenTab).not.toHaveAttribute("data-tip");
      expect(hiddenTab).not.toHaveAttribute("title");
      expect(hiddenTab).toHaveAttribute("draggable", "true");
      expect(hiddenTab.querySelector(".fi-img")).toHaveAttribute("data-file-type", "markdown");
      fireEvent.dragStart(hiddenTab, { dataTransfer: { effectAllowed: "", setData: vi.fn() } });
      expect(draggedPaths).toContain("README.md");
      await waitFor(() => {
        expect(summary).toHaveAttribute("aria-expanded", "false");
      });
      expect(summary.closest("details")).not.toHaveAttribute("open");

      await userEvent.click(summary);
      await userEvent.click(screen.getByRole("button", { name: "README.md" }));
      expect(onSelectOpenFile).toHaveBeenCalledWith("README.md");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("groups only the tab overflow once tiles would shrink below a readable width", async () => {
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement): DOMRect {
        if (this.classList.contains("ed-tablist")) {
          return {
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: 760,
            bottom: 32,
            width: 760,
            height: 32,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });
    try {
      vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
      render(
        <EditorRuntimeWidget
          windowId="editor-tabs-readable"
          root="/repo"
          file="src/app.ts"
          openFiles={[
            "src/app.ts",
            "README.md",
            "docs/adr/ADR-001.md",
            "docs/adr/ADR-002.md",
            "docs/adr/ADR-003.md",
            "docs/adr/ADR-004.md",
            "docs/adr/ADR-005.md",
            "docs/adr/ADR-006.md",
          ]}
        />,
      );
      await screen.findByTestId("editor-surface");

      await waitFor(() => {
        expect(screen.getAllByRole("tab")).toHaveLength(6);
      });
      expect(screen.getAllByRole("tab")[0]).toHaveTextContent("src/app.ts");
      expect(screen.getByLabelText("2 more open documents")).toHaveTextContent("+2");
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("keeps the visible tab group stable while selecting already-visible tabs", async () => {
    const files = [
      "src/app.ts",
      "README.md",
      "playwright.issue-1296-editor-agent.config.ts",
      "docs/adr/ADR-001.md",
      "docs/adr/ADR-002.md",
      "docs/adr/ADR-003.md",
      "docs/adr/ADR-004.md",
      "docs/adr/ADR-005.md",
    ] as const;
    const rectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement): DOMRect {
        if (this.classList.contains("ed-tablist")) {
          return {
            x: 0,
            y: 0,
            left: 0,
            top: 0,
            right: 616,
            bottom: 32,
            width: 616,
            height: 32,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          width: 0,
          height: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });
    try {
      vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
      const view = render(
        <EditorRuntimeWidget
          windowId="editor-tabs-stable"
          root="/repo"
          file={files[0]}
          openFiles={files}
        />,
      );
      await screen.findByTestId("editor-surface");

      const visibleTabNames = (): readonly string[] =>
        screen.getAllByRole("tab").map((tab) => tab.textContent ?? "");

      await waitFor(() => {
        expect(visibleTabNames()).toEqual([...files.slice(0, 4)]);
      });

      vi.mocked(fetchFilesContent).mockResolvedValueOnce(
        fileResponse({ path: files[2], name: "playwright.issue-1296-editor-agent.config.ts" }),
      );
      view.rerender(
        <EditorRuntimeWidget
          windowId="editor-tabs-stable"
          root="/repo"
          file={files[2]}
          openFiles={files}
        />,
      );
      await waitFor(() => {
        expect(visibleTabNames()).toEqual([...files.slice(0, 4)]);
      });

      vi.mocked(fetchFilesContent).mockResolvedValueOnce(
        fileResponse({ path: files[6], name: "ADR-004.md", extension: "md" }),
      );
      view.rerender(
        <EditorRuntimeWidget
          windowId="editor-tabs-stable"
          root="/repo"
          file={files[6]}
          openFiles={files}
        />,
      );
      await waitFor(() => {
        expect(visibleTabNames()).toEqual([...files.slice(3, 7)]);
      });
    } finally {
      rectSpy.mockRestore();
    }
  });

  it("does not re-encode the full buffer on cursor-only status updates", async () => {
    const encodeSpy = vi.spyOn(TextEncoder.prototype, "encode");
    try {
      await renderLoaded();
      const encodeCallsAfterLoad = encodeSpy.mock.calls.length;

      act(() => {
        surface.props?.onCursorChange?.({ line: 9, column: 3 });
      });

      expect(statusField("cursor")).toHaveTextContent("Ln 10, Col 4");
      expect(encodeSpy.mock.calls).toHaveLength(encodeCallsAfterLoad);
    } finally {
      encodeSpy.mockRestore();
    }
  });

  it("passes jest-axe for the loaded editor chrome", async () => {
    const { container } = await renderLoaded({ windowId: "editor-axe" });
    expect(await axe(container)).toHaveNoViolations();
  });

  it("reflects the live cursor position but never announces it", async () => {
    await renderLoaded();
    act(() => {
      surface.props?.onCursorChange?.({ line: 9, column: 3 });
    });
    expect(statusField("cursor")).toHaveTextContent("Ln 10, Col 4");
    // The cursor must not reach the announced live region (it changes per keystroke).
    expect(screen.getByTestId("editor-status-bar-live")).not.toHaveTextContent("Line 10");
  });

  it("surfaces the diagnostics problem count reported by the surface", async () => {
    await renderLoaded();
    expect(surface.props?.onDiagnosticsSummary).toBeTypeOf("function");
    act(() => {
      surface.props?.onDiagnosticsSummary?.({ errors: 1, warnings: 2, infos: 0 });
    });
    expect(statusField("problems")).toHaveAttribute("aria-label", "Problems: 1 error, 2 warnings");
    expect(statusField("problems")).toHaveClass("ed-sb-error");
    expect(screen.getByTestId("editor-status-bar-live")).toHaveTextContent(
      "Problems: 1 error, 2 warnings",
    );
  });

  it("sends a format request to the editor surface from the Format button", async () => {
    await renderLoaded();
    expect(surface.props?.formatRequestNonce).toBe(0);

    const formatButton = screen.getByRole("button", { name: "Format" });
    expect(formatButton).not.toHaveAttribute("data-tip");
    await userEvent.click(formatButton);

    await waitFor(() => {
      expect(surface.props?.formatRequestNonce).toBe(1);
    });
  });

  it("wires no command/diagnostics surface and shows completions-off for non-source files", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ path: "notes.md", name: "notes.md", extension: "md" }),
    );
    render(<EditorRuntimeWidget root="/repo" file="notes.md" />);
    await screen.findByTestId("editor-surface");
    expect(surface.props?.onDiagnosticsSummary).toBeUndefined();
    expect(statusField("completions")).toHaveTextContent("Completions off");
    expect(statusField("problems")).toBeNull();
  });

  it("disables editor-intelligence providers and surfaces status in large-file degraded mode", async () => {
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        content: "x".repeat(500_001),
        sizeBytes: 500_001,
      }),
    );
    render(<EditorRuntimeWidget root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");

    expect(surface.props?.buffer.readOnly).toBe(true);
    expect(surface.props?.provideCompletions).toBeUndefined();
    expect(surface.props?.provideInlineCompletions).toBeUndefined();
    expect(surface.props?.onInlineCompletionTelemetry).toBeUndefined();
    expect(surface.props?.provideDiagnostics).toBeUndefined();
    expect(surface.props?.provideHover).toBeUndefined();
    expect(surface.props?.provideSymbols).toBeUndefined();
    expect(surface.props?.provideFormatting).toBeUndefined();
    expect(surface.props?.onDiagnosticsSummary).toBeUndefined();
    expect(statusField("large-file")).toHaveTextContent("Large file mode");
    expect(statusField("completions")).toHaveTextContent("Completions off");
    expect(screen.getByTestId("editor-status-bar-live")).toHaveTextContent(
      "Large file mode: completions and analysis disabled",
    );
    expect(requestEditorCompletion).not.toHaveBeenCalled();
    expect(requestEditorInlineCompletion).not.toHaveBeenCalled();
    expect(requestEditorDiagnostics).not.toHaveBeenCalled();
    expect(requestEditorHover).not.toHaveBeenCalled();
    expect(requestEditorSymbols).not.toHaveBeenCalled();
    expect(requestEditorFormatting).not.toHaveBeenCalled();
  });
});

describe("EditorWidget — Problems panel diagnostics eviction (Issue #2213 fix-up)", () => {
  function diagnostic(message: string): EditorDiagnostic {
    return {
      range: { start: { line: 0, column: 0 }, end: { line: 0, column: 1 } },
      severity: "error",
      message,
    };
  }

  it("keeps a background tab's diagnostics visible after switching to another open tab", async () => {
    const view = await renderLoaded({ file: "src/a.ts", openFiles: ["src/a.ts", "src/b.ts"] });
    act(() => {
      surface.props?.onDiagnostics?.([diagnostic("a has an error")]);
    });
    expect(getEditorProblems("/repo").map((p) => p.file)).toEqual(["src/a.ts"]);

    // Switch the active tab to src/b.ts — both files remain in openFiles (still open).
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ path: "src/b.ts", name: "b.ts" }),
    );
    view.rerender(
      <EditorRuntimeWidget
        windowId="editor-test"
        root="/repo"
        file="src/b.ts"
        openFiles={["src/a.ts", "src/b.ts"]}
      />,
    );
    await waitFor(() => expect(surface.props?.buffer.content.relativePath).toBe("src/b.ts"));
    act(() => {
      surface.props?.onDiagnostics?.([diagnostic("b has an error")]);
    });

    // src/a.ts's diagnostics must still be present — switching tabs is not closing a.ts.
    const problemFiles = getEditorProblems("/repo")
      .map((p) => p.file)
      .sort();
    expect(problemFiles).toEqual(["src/a.ts", "src/b.ts"]);

    // Now actually CLOSE src/a.ts (removed from openFiles) — only then must its diagnostics go away.
    view.rerender(
      <EditorRuntimeWidget
        windowId="editor-test"
        root="/repo"
        file="src/b.ts"
        openFiles={["src/b.ts"]}
      />,
    );
    await waitFor(() =>
      expect(getEditorProblems("/repo").map((p) => p.file)).toEqual(["src/b.ts"]),
    );
  });

  it("clears all open tabs' diagnostics when the pane unmounts", async () => {
    const view = await renderLoaded({ file: "src/a.ts", openFiles: ["src/a.ts", "src/b.ts"] });
    act(() => {
      surface.props?.onDiagnostics?.([diagnostic("a has an error")]);
    });
    expect(getEditorProblems("/repo")).toHaveLength(1);
    view.unmount();
    expect(getEditorProblems("/repo")).toHaveLength(0);
  });
});

describe("EditorWidget — hot-exit recovery", () => {
  it("offers recovery when a hot-exit snapshot differs from disk and restores it on demand (AC3)", async () => {
    vi.mocked(readEditorHotExitSnapshot).mockResolvedValueOnce(
      recoverySnapshotFixture({ content: "recovered edits\n" }),
    );
    await renderLoaded();

    expect(
      await screen.findByText("Recovered unsaved editor changes are available."),
    ).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Restore unsaved changes" }));

    await waitFor(() => {
      expect(surface.props?.fileModel.dirty).toBe(true);
    });
    expect(screen.queryByText("Recovered unsaved editor changes are available.")).toBeNull();
  });

  it("offers recovery even when the snapshot hash equals the disk version hash (AC3 false-negative guard)", async () => {
    // The buffer content differs from disk, yet the snapshot's recorded contentHash coincides with
    // the server-issued version hash (divergent hash normalizations). The removed content-AND-hash
    // gate suppressed this legitimate recovery offer; gating on content alone must still offer it.
    // This case fails under the previous condition and is the regression guard for the AC3 fix.
    vi.mocked(readEditorHotExitSnapshot).mockResolvedValueOnce(
      recoverySnapshotFixture({ content: "recovered edits\n", contentHash: "a".repeat(64) }),
    );
    await renderLoaded();

    expect(
      await screen.findByText("Recovered unsaved editor changes are available."),
    ).toBeInTheDocument();
  });

  it("does not offer recovery when the snapshot matches the on-disk content (AC3)", async () => {
    vi.mocked(readEditorHotExitSnapshot).mockResolvedValueOnce(
      recoverySnapshotFixture({ content: "const value = 1;\n" }),
    );
    await renderLoaded();

    expect(surface.props?.fileModel.dirty).toBe(false);
    expect(screen.queryByText(/Recovered/)).toBeNull();
  });

  it("offers compare, keep-local, use-disk, and cancel when the disk changed under a recovery (AC4)", async () => {
    vi.mocked(readEditorHotExitSnapshot).mockResolvedValueOnce(
      recoverySnapshotFixture({ content: "recovered edits\n", savedContentHash: "f".repeat(64) }),
    );
    await renderLoaded();

    expect(
      await screen.findByText("Recovered editor changes are available, and the disk file changed."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compare" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep local" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Use disk" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    // Compare opens a true side-by-side diff: on-disk content (original) vs the recovered buffer.
    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
    await waitFor(() => {
      expect(diffSurface.props).not.toBeNull();
    });
    const review = screen.getByRole("group", {
      name: "Compare recovered changes for src/app.ts",
    });
    expect(review.parentElement).toHaveStyle({
      display: "flex",
      flexDirection: "column",
      width: "100%",
      height: "100%",
      minWidth: 0,
      minHeight: 0,
    });
    expect(review).toHaveStyle({
      flex: "1 1 auto",
      width: "100%",
      minWidth: 0,
      minHeight: 0,
    });
    expect(screen.getByRole("button", { name: "Keep local" }).parentElement).toHaveStyle({
      flex: "0 0 auto",
    });
    expect(diffSurface.props?.model.files[0]?.original).toBe("const value = 1;\n");
    expect(diffSurface.props?.model.files[0]?.modified).toBe("recovered edits\n");
  });

  it("deletes the hot-exit snapshot when the disk version is chosen over a recovery (AC4/AC5)", async () => {
    vi.mocked(readEditorHotExitSnapshot).mockResolvedValueOnce(
      recoverySnapshotFixture({ content: "recovered edits\n", savedContentHash: "f".repeat(64) }),
    );
    await renderLoaded();
    await screen.findByText("Recovered editor changes are available, and the disk file changed.");

    // Ignore the clean-buffer delete fired during load; assert the deletion caused by "Use disk".
    vi.mocked(deleteEditorHotExitSnapshot).mockClear();
    await userEvent.click(screen.getByRole("button", { name: "Use disk" }));

    await waitFor(() => {
      expect(deleteEditorHotExitSnapshot).toHaveBeenCalledWith("/repo", "src/app.ts");
    });
    expect(screen.queryByText(/Recovered editor changes/)).toBeNull();
  });

  it("compares against the disk baseline even after the buffer is edited before Compare (AC4)", async () => {
    vi.mocked(readEditorHotExitSnapshot).mockResolvedValueOnce(
      recoverySnapshotFixture({ content: "recovered edits\n", savedContentHash: "f".repeat(64) }),
    );
    await renderLoaded();
    await screen.findByText("Recovered editor changes are available, and the disk file changed.");

    // Edit the freshly-loaded buffer before opening Compare; the diff's "on disk" side must remain
    // the captured disk baseline, not the now-edited live buffer.
    act(() => {
      surface.props?.onContentChange({ text: "typed over disk\n", sizeBytes: 16 }, "human");
    });
    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
    await waitFor(() => {
      expect(diffSurface.props).not.toBeNull();
    });
    expect(diffSurface.props?.model.files[0]?.original).toBe("const value = 1;\n");
    expect(diffSurface.props?.model.files[0]?.modified).toBe("recovered edits\n");
  });

  it("has no axe violations in the recovery banner or the compare panel (a11y)", async () => {
    vi.mocked(readEditorHotExitSnapshot).mockResolvedValueOnce(
      recoverySnapshotFixture({ content: "recovered edits\n", savedContentHash: "f".repeat(64) }),
    );
    const view = await renderLoaded();
    await screen.findByText("Recovered editor changes are available, and the disk file changed.");
    expect(await axe(view.container)).toHaveNoViolations();

    await userEvent.click(screen.getByRole("button", { name: "Compare" }));
    await waitFor(() => {
      expect(diffSurface.props).not.toBeNull();
    });
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("has no axe violations in the reload-file confirmation modal (a11y)", async () => {
    const view = await renderLoaded();
    vi.mocked(saveFilesContent).mockRejectedValueOnce(
      new ApiError("CONFLICT", "The file changed on disk.", 409),
    );
    act(() => {
      surface.props?.onContentChange({ text: "edited\n", sizeBytes: 7 }, "human");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(surface.props?.saveStatus).toBe("conflict");
    });
    await userEvent.click(await screen.findByRole("button", { name: "Reload" }));
    await screen.findByRole("dialog", { name: "Discard unsaved changes?" });
    expect(await axe(view.container)).toHaveNoViolations();
  });
});

describe("EditorWidget — stale-load discard on rapid file switch (GEN-TEST-MISSING-006)", () => {
  it("discards a stale load landing after a file switch", async () => {
    // File A's fetch is held open and never resolves until we release it *after* the user has
    // already switched to file B. File B resolves normally. The host's file-content load effect
    // marks the superseded load's signal cancelled on cleanup, so A's late landing must be
    // discarded and must not clobber B's buffer, identity, or load state.
    let resolveA: (response: FilesContentResponse) => void = () => {};
    vi.mocked(fetchFilesContent)
      .mockReturnValueOnce(
        new Promise<FilesContentResponse>((resolve) => {
          resolveA = resolve;
        }),
      )
      .mockResolvedValueOnce(
        fileResponse({ path: "src/b.ts", name: "b.ts", content: "const b = 1;\n" }),
      );

    const { rerender } = render(
      <EditorRuntimeWidget root="/repo" file="src/a.ts" openFiles={["src/a.ts", "src/b.ts"]} />,
    );
    // A is still loading (its fetch never resolved): no editor surface yet.
    expect(await screen.findByText(/loading file/i)).toBeInTheDocument();
    expect(screen.queryByTestId("editor-surface")).toBeNull();

    // The user switches to file B before A ever lands; B settles into the editor.
    rerender(
      <EditorRuntimeWidget root="/repo" file="src/b.ts" openFiles={["src/a.ts", "src/b.ts"]} />,
    );
    await screen.findByTestId("editor-surface");
    await waitFor(() => {
      expect(surface.props?.buffer.content.text).toBe("const b = 1;\n");
    });
    expect(surface.props?.buffer.content.relativePath).toBe("src/b.ts");
    expect(surface.props?.fileModel.identity.uri).toMatch(/\/src\/b\.ts$/);

    // Now A's slow fetch finally lands, out of order. The superseded signal is cancelled, so this
    // late landing is discarded — it must NOT overwrite B's buffer/identity or reopen a load state.
    await act(async () => {
      resolveA(fileResponse({ path: "src/a.ts", name: "a.ts", content: "const a = 1;\n" }));
    });

    // B's content survives; A's stale content never reached the surface.
    expect(surface.props?.buffer.content.text).toBe("const b = 1;\n");
    expect(surface.props?.buffer.content.relativePath).toBe("src/b.ts");
    expect(surface.props?.fileModel.identity.uri).toMatch(/\/src\/b\.ts$/);
    expect(surface.props?.buffer.content.text).not.toBe("const a = 1;\n");
    // The editor stayed ready throughout — the discarded landing did not error or re-enter loading.
    expect(surface.props?.fileLoadState.status).toBe("ready");
    expect(screen.getByTestId("editor-surface")).toBeInTheDocument();
    // The always-present status-bar live region carries no error text; the stale landing was a
    // silent no-op rather than a surfaced load failure.
    expect(screen.getByTestId("editor-status-bar-alert")).toHaveTextContent("");
  });
});

describe("EditorWidget — editor-context shortcut dispatch collision safety (KEIKO-0199)", () => {
  function fakeEditorCommand(id: string, defaultBinding: string): EditorM7CommandDefinition {
    return {
      id,
      labelKey: `test.${id}`,
      descriptionKey: `test.${id}.description`,
      scope: "editor",
      contexts: ["editor"],
      defaultBindings: [defaultBinding],
      rebindable: true,
      dispatchOwner: "keiko",
    };
  }

  // OWNER's binding is its own, untouched default. HIJACKER's binding is a persisted override that
  // targets OWNER's chord instead of its own — reachable only by bypassing
  // `updateKeyboardShortcutOverride`'s write-time collision check (a hand-edited or imported
  // `keybindingOverrides` entry never runs it), exactly as a settings-import path could produce.
  // HIJACKER is listed FIRST so a raw `Array.find` over `registry.commands` reaches it before OWNER.
  const OWNER = fakeEditorCommand("test.editorShortcutOwner", "CtrlOrMeta+Alt+A");
  const HIJACKER = fakeEditorCommand("test.editorShortcutHijacker", "CtrlOrMeta+Alt+B");

  function collidingRegistry(): EffectiveKeyboardShortcutRegistry {
    return {
      commands: [
        {
          command: HIJACKER,
          binding: "CtrlOrMeta+Alt+A",
          defaultBinding: "CtrlOrMeta+Alt+B",
          source: "user",
          modified: true,
          conflictCommandIds: [],
        },
        {
          command: OWNER,
          binding: "CtrlOrMeta+Alt+A",
          defaultBinding: "CtrlOrMeta+Alt+A",
          source: "default",
          modified: false,
          conflictCommandIds: [],
        },
      ],
      activeBindings: [
        { commandId: HIJACKER.id, binding: "CtrlOrMeta+Alt+A" },
        { commandId: OWNER.id, binding: "CtrlOrMeta+Alt+A" },
      ],
      status: { kind: "ready" },
    };
  }

  function chordEvent(key: string): KeyboardEvent {
    return new KeyboardEvent("keydown", { key, ctrlKey: true, altKey: true });
  }

  it("dispatches the contested chord to the collision-resolved owner, not the first raw binding match (#2894)", () => {
    const registry = collidingRegistry();

    // The reference projection: the two-phase claim algorithm reserves every command's own default
    // chord before any override is considered, so OWNER keeps "CtrlOrMeta+Alt+A" and HIJACKER's
    // override onto it is refused. Derived from the production projection rather than restated, so
    // this assertion cannot silently drift from the algorithm it is pinned to.
    const expectedCommandId =
      dispatchableWorkspaceShortcutsForContext(registry, "editor").find(
        (entry) => entry.binding === "CtrlOrMeta+Alt+A",
      )?.commandId ?? null;
    expect(expectedCommandId).toBe(OWNER.id);

    expect(editorShortcutCommandId(registry, chordEvent("a"))).toBe(expectedCommandId);
  });

  it("falls the refused override back to the hijacker's own untouched default (#2894)", () => {
    const registry = collidingRegistry();
    expect(editorShortcutCommandId(registry, chordEvent("b"))).toBe(HIJACKER.id);
  });
});

describe("EditorWidget — definition resolver dispatch preservation", () => {
  it.each([
    ["type definition", "provideTypeDefinition", requestEditorTypeDefinition],
    ["implementation", "provideImplementation", requestEditorImplementation],
  ] as const)(
    "preserves %s routing, coordinates, cancellation and cross-file navigation",
    async (_label, name, request) => {
      const openEditorFile = vi.fn(() => ({ ok: true as const, windowId: "editor-existing" }));
      const wire = {
        locations: [
          {
            path: "src/target.ts",
            range: { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } },
          },
        ],
        truncated: false,
      };
      vi.mocked(request).mockResolvedValueOnce(wire);
      await renderLoaded({ openEditorFile });
      const resolver = surface.props?.[name];
      expect(resolver).toBeDefined();
      if (resolver === undefined) throw new Error("Definition resolver is unavailable");
      const identity = { requestId: "definition-preservation", streamId: "editor", sequence: 1 };
      const query = {
        request: {
          request: identity,
          document: { ...loadedIdentity(), version: 1 },
          position: { line: 0, column: 6 },
        },
        documentText: "const value = 1;\n",
      };
      const controller = new AbortController();
      const response = await resolver(query, controller.signal);
      expect(request).toHaveBeenCalledExactlyOnceWith(
        {
          root: "/repo",
          path: "src/app.ts",
          languageId: "typescript",
          text: query.documentText,
          position: { line: 0, character: 6 },
        },
        controller.signal,
      );
      expect(response.request).toEqual(identity);
      expect(response.locations[0]?.path).toBe("src/target.ts");
      expect(openEditorFile).toHaveBeenCalledExactlyOnceWith({
        root: "/repo",
        path: "src/target.ts",
        lineStart: 3,
        lineEnd: 3,
      });
      openEditorFile.mockClear();
      const error = new Error("Language provider unavailable");
      vi.mocked(request).mockRejectedValueOnce(error);
      await expect(resolver(query, controller.signal)).rejects.toBe(error);
      expect(openEditorFile).not.toHaveBeenCalled();
    },
  );
});

describe("Editor workspace snapshot recovery (#4403)", () => {
  function refreshSnapshot(): void {
    fireEvent.click(
      within(screen.getByTestId("editor-workspace-watch-status")).getByRole("button", {
        name: "Refresh",
      }),
    );
  }

  it.each(["file read", "hot-exit read"])(
    "keeps the newer same-file refresh when an older %s finishes last",
    async (delayedStep) => {
      const FakeSource = installFakeEventSource();
      await renderLoaded();
      const diagnostics = vi.fn();
      setClientDiagnosticWriter(diagnostics);
      const source = workspaceWatchEventSources(FakeSource.instances)[0];
      const oldFile = deferred<FilesContentResponse>();
      const oldSnapshot = deferred<EditorHotExitSnapshotV1 | null>();
      const older = fileResponse({ content: "older disk content\n" });
      if (delayedStep === "file read")
        vi.mocked(fetchFilesContent).mockReturnValueOnce(oldFile.promise);
      else {
        vi.mocked(fetchFilesContent).mockResolvedValueOnce(older);
        vi.mocked(readEditorHotExitSnapshot).mockReturnValueOnce(oldSnapshot.promise);
      }
      requireWorkspaceSnapshot(source, 9);
      refreshSnapshot();
      if (delayedStep === "hot-exit read")
        await waitFor(() => expect(readEditorHotExitSnapshot).toHaveBeenCalledTimes(2));

      requireWorkspaceSnapshot(source, 10);
      vi.mocked(fetchFilesContent).mockResolvedValueOnce(
        fileResponse({ content: "newer disk content\n" }),
      );
      refreshSnapshot();
      await waitFor(() => expect(surface.props?.buffer.content.text).toBe("newer disk content\n"));
      expect(screen.queryByTestId("editor-workspace-watch-status")).toBeNull();

      await act(async () => {
        oldFile.resolve(older);
        oldSnapshot.resolve(recoverySnapshotFixture());
      });

      expect(surface.props?.buffer.content.text).toBe("newer disk content\n");
      expect(surface.props?.fileLoadState.status).toBe("ready");
      expect(screen.queryByText(/recovered editor changes are available/i)).toBeNull();
      expect(screen.queryByTestId("editor-workspace-watch-status")).toBeNull();
      expect(diagnostics).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          stageReport: expect.objectContaining({
            stage: "editor watch recovery",
            phase: "settled",
            navigationOutcome: "cancelled",
          }),
        }),
      );
      expect(JSON.stringify(diagnostics.mock.calls)).not.toMatch(/older disk|newer disk|\/repo/u);
    },
  );

  it("ignores an older same-file refresh failure after a newer refresh succeeds", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    const source = workspaceWatchEventSources(FakeSource.instances)[0];
    const oldFile = deferred<FilesContentResponse>();
    vi.mocked(fetchFilesContent).mockImplementationOnce(async () => {
      await oldFile.promise;
      throw new ApiError("READ_FAILED", "Superseded read failed.", 500);
    });
    requireWorkspaceSnapshot(source, 9);
    refreshSnapshot();
    requireWorkspaceSnapshot(source, 10);
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({ content: "newer disk content\n" }),
    );
    refreshSnapshot();
    await waitFor(() => expect(surface.props?.buffer.content.text).toBe("newer disk content\n"));

    await act(async () => oldFile.resolve(fileResponse()));

    expect(screen.getByTestId("editor-surface")).toBeInTheDocument();
    expect(surface.props?.fileLoadState.status).toBe("ready");
    expect(surface.props?.buffer.content.text).toBe("newer disk content\n");
    expect(screen.queryByText("Superseded read failed.")).toBeNull();
    expect(screen.queryByTestId("editor-workspace-watch-status")).toBeNull();
  });

  it("ignores an older same-file reconciliation after the current disk version is confirmed", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    act(() =>
      surface.props?.onContentChange({ text: "unsaved local edit\n", sizeBytes: 19 }, "human"),
    );
    const source = workspaceWatchEventSources(FakeSource.instances)[0];
    const oldFile = deferred<FilesContentResponse>();
    vi.mocked(fetchFilesContent).mockReturnValueOnce(oldFile.promise);
    requireWorkspaceSnapshot(source, 9);
    let oldReconciliation: Promise<void> | undefined;
    act(() => {
      oldReconciliation = requestEditorBufferReconciliation("/repo");
    });
    requireWorkspaceSnapshot(source, 10);
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(fileResponse());
    await act(async () => requestEditorBufferReconciliation("/repo"));
    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
    expect(screen.queryByTestId("editor-workspace-watch-status")).toBeNull();

    await act(async () => {
      oldFile.resolve(
        fileResponse({
          content: "obsolete disk content\n",
          session: {
            schemaVersion: "1",
            version: { ...BASE_VERSION, contentHash: "c".repeat(64) },
          },
        }),
      );
      await oldReconciliation;
    });

    expect(surface.props?.buffer.content.text).toBe("unsaved local edit\n");
    expect(surface.props?.fileModel.dirty).toBe(true);
    expect(screen.queryByTestId("editor-external-change-banner")).toBeNull();
    expect(screen.queryByTestId("editor-workspace-watch-status")).toBeNull();
  });

  it("clears the current gap only after a successful uncached refresh and records recovery", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    const diagnostics = vi.fn();
    setClientDiagnosticWriter(diagnostics);
    requireWorkspaceSnapshot(workspaceWatchEventSources(FakeSource.instances)[0]);
    const pending = deferred<FilesContentResponse>();
    vi.mocked(fetchFilesContent).mockReturnValueOnce(pending.promise);
    const banner = screen.getByTestId("editor-workspace-watch-status");
    fireEvent.click(within(banner).getByRole("button", { name: "Refresh" }));
    expect(banner).toBeVisible();
    await act(async () => pending.resolve(fileResponse()));
    await waitFor(() => expect(screen.queryByTestId("editor-workspace-watch-status")).toBeNull());
    expect(workspaceWatchEventSources(FakeSource.instances)).toHaveLength(1);
    expect(diagnostics).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        stageReport: expect.objectContaining({
          stage: "editor watch recovery",
          phase: "settled",
          navigationOutcome: "applied",
        }),
      }),
    );
    expect(JSON.stringify(diagnostics.mock.calls)).not.toContain("/repo");
  });

  it("keeps the gap visible when the refreshed file cannot be read", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    requireWorkspaceSnapshot(workspaceWatchEventSources(FakeSource.instances)[0]);
    vi.mocked(fetchFilesContent).mockRejectedValueOnce(new ApiError("INTERNAL", "Failed", 500));
    fireEvent.click(
      within(screen.getByTestId("editor-workspace-watch-status")).getByRole("button", {
        name: "Refresh",
      }),
    );
    await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByTestId("editor-workspace-watch-status")).toBeVisible();
  });

  it("does not acknowledge a gap when the user keeps a dirty buffer", async () => {
    const FakeSource = installFakeEventSource();
    await renderLoaded();
    act(() => surface.props?.onContentChange({ text: "unsaved\n", sizeBytes: 8 }, "human"));
    requireWorkspaceSnapshot(workspaceWatchEventSources(FakeSource.instances)[0]);
    vi.mocked(fetchFilesContent).mockClear();
    fireEvent.click(
      within(screen.getByTestId("editor-workspace-watch-status")).getByRole("button", {
        name: "Refresh",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(fetchFilesContent).not.toHaveBeenCalled();
    expect(surface.props?.buffer.content.text).toBe("unsaved\n");
    expect(screen.getByTestId("editor-workspace-watch-status")).toBeVisible();
  });

  it.each([9, 10])(
    "does not acknowledge replacement gap %s with an older in-flight read",
    async (sequence) => {
      const FakeSource = installFakeEventSource();
      await renderLoaded();
      requireWorkspaceSnapshot(workspaceWatchEventSources(FakeSource.instances)[0]);
      const pending = deferred<FilesContentResponse>();
      vi.mocked(fetchFilesContent).mockReturnValueOnce(pending.promise);
      fireEvent.click(
        within(screen.getByTestId("editor-workspace-watch-status")).getByRole("button", {
          name: "Refresh",
        }),
      );
      requireWorkspaceSnapshot(workspaceWatchEventSources(FakeSource.instances).at(-1), sequence);
      await act(async () => pending.resolve(fileResponse()));
      expect(screen.getByTestId("editor-workspace-watch-status")).toBeVisible();
      fireEvent.click(
        within(screen.getByTestId("editor-workspace-watch-status")).getByRole("button", {
          name: "Refresh",
        }),
      );
      await waitFor(() => expect(screen.queryByTestId("editor-workspace-watch-status")).toBeNull());
    },
  );

  it("does not apply a pending refresh after the Editor moves to another root", async () => {
    const FakeSource = installFakeEventSource();
    const view = await renderLoaded();
    requireWorkspaceSnapshot(workspaceWatchEventSources(FakeSource.instances)[0]);
    const pending = deferred<FilesContentResponse>();
    vi.mocked(fetchFilesContent).mockReturnValueOnce(pending.promise);
    fireEvent.click(
      within(screen.getByTestId("editor-workspace-watch-status")).getByRole("button", {
        name: "Refresh",
      }),
    );
    vi.mocked(fetchFilesContent).mockResolvedValueOnce(
      fileResponse({
        root: "/other",
        path: "b.ts",
        name: "b.ts",
        content: "const other = 2;\n",
      }),
    );
    view.rerender(<EditorRuntimeWidget windowId="editor-test" root="/other" file="b.ts" />);
    await waitFor(() => expect(surface.props?.buffer.content.text).toBe("const other = 2;\n"));
    requireWorkspaceSnapshot(workspaceWatchEventSources(FakeSource.instances).at(-1));
    await act(async () => pending.resolve(fileResponse()));
    expect(surface.props?.buffer.content.text).toBe("const other = 2;\n");
    expect(screen.getByTestId("editor-workspace-watch-status")).toBeVisible();
  });
});
