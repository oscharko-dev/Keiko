/**
 * Unsaved text reaches the recovery store however it leaves the screen (KEIKO-0337).
 *
 * The write waits for a pause in typing. That wait once belonged to this component: a page that
 * ended, another file in the same pane or a closed window ended it, and the last words were in no
 * store. editorHotExitSchedule.ts owns it now; these tests pin that the component hands over at once.
 *
 * The harness mirrors EditorRuntimeWidget.formatOnSaveCap.test.tsx: mocked API, mocked hot-exit
 * store, no Monaco in jsdom. `window.setTimeout` is spied (call-through, not faked) so the test can
 * detect — with real timers — the exact moment the 400ms hot-exit timer is armed.
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { EditorM11SettingsSnapshot } from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_M7_SCHEMA_VERSION,
  EDITOR_M7_SETTING_REGISTRY,
} from "@oscharko-dev/keiko-contracts/runtime/editor-m7";
import { resolveEditorM11Settings } from "@oscharko-dev/keiko-contracts/runtime/editor-m11-settings";
import type { FilesContentResponse, LanguageServiceCapabilities } from "../../../../../lib/types";
import {
  fetchEditorLanguageCapabilities,
  fetchEditorSettings,
  fetchFilesContent,
  fetchGitStatus,
  postEditorAgentSessionSnapshot,
  saveFilesContent,
} from "../../../../../lib/api";
import type { EditorSurfaceProps } from "./EditorSurface";
import { deleteEditorHotExitSnapshot, writeEditorHotExitSnapshot } from "./editorHotExitStore";
import EditorRuntimeWidget from "./EditorRuntimeWidget";

vi.mock("../../../../../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
  return {
    ...actual,
    fetchEditorLanguageCapabilities: vi.fn(),
    fetchEditorSettings: vi.fn(),
    fetchFilesContent: vi.fn(),
    fetchGitStatus: vi.fn(),
    postEditorAgentActionResult: vi.fn(),
    postEditorAgentSessionSnapshot: vi.fn(),
    saveFilesContent: vi.fn(),
    requestEditorCompletion: vi.fn(),
    requestEditorInlineCompletion: vi.fn(),
    reportEditorInlineCompletionTelemetry: vi.fn(() => Promise.resolve()),
    requestEditorDiagnostics: vi.fn(),
    requestEditorHover: vi.fn(),
    requestEditorSymbols: vi.fn(),
    requestEditorFormatting: vi.fn(),
    requestEditorDefinition: vi.fn(),
    requestEditorReferences: vi.fn(),
    requestEditorRenamePrepare: vi.fn(),
    requestEditorRenameApply: vi.fn(),
    requestEditorCodeActions: vi.fn(),
    requestEditorSignatureHelp: vi.fn(),
  };
});

vi.mock("./editorHotExitStore", () => ({
  readEditorHotExitSnapshot: vi.fn(() => Promise.resolve(null)),
  writeEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
  deleteEditorHotExitSnapshot: vi.fn(() => Promise.resolve()),
}));

const surface: { props: EditorSurfaceProps | null } = { props: null };

// Lazily loaded editor chunks reach the `next/dynamic` stand-ins below in declaration order.
vi.mock(
  "@/lib/client-only-component",
  () => import("@/test-utils/client-only-component-via-dynamic"),
);
vi.mock("next/dynamic", () => ({
  default: () =>
    function DynamicProbe(props: Record<string, unknown>): ReactElement | null {
      if ("buffer" in props) {
        surface.props = props as unknown as EditorSurfaceProps;
        return <div data-testid="editor-surface" />;
      }
      return null;
    },
}));

const DISK_CONTENT = "const value = 1;\n";
const EDITED_CONTENT = "const value = 2; // edited just before tab close\n";
const BASE_VERSION = { sizeBytes: 17, modifiedAt: 1, contentHash: "a".repeat(64) };

// Mirrors WRITE_DEBOUNCE_MS in editorHotExitSchedule.ts, which is deliberately not
// exported. The pin below spies on the concrete `window.setTimeout` call rather than importing the
// constant, so it fails honestly if the production delay argument ever drifts from this value.
const HOT_EXIT_WRITE_DEBOUNCE_MS = 400;

const LANGUAGE_CAPABILITIES: LanguageServiceCapabilities = {
  schemaVersion: "1",
  providers: [
    {
      id: "typescript",
      languages: ["typescript", "javascript"],
      operations: ["diagnostics", "completion", "hover", "symbols", "formatting"],
      availability: "available",
    },
  ],
};

function editorSettingsSnapshot(formatOnSave: boolean): EditorM11SettingsSnapshot {
  return {
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    storeState: "ready",
    userRevision: 1,
    workspaceRevision: 0,
    revision: 1_000_000,
    etag: '"edm7-1-0-hot-exit-flush"',
    root: "/repo",
    definitions: EDITOR_M7_SETTING_REGISTRY,
    settings: resolveEditorM11Settings({ user: { scope: "user", values: { formatOnSave } } }),
    eventSequence: 1,
  };
}

function fileResponse(over?: Partial<FilesContentResponse>): FilesContentResponse {
  return {
    root: "/repo",
    path: "src/app.ts",
    name: "app.ts",
    sizeBytes: 17,
    modifiedAt: 1,
    extension: "ts",
    mime: "text/plain",
    symlink: false,
    content: DISK_CONTENT,
    maxBytes: 1_000_000,
    session: { schemaVersion: "1", version: BASE_VERSION },
    ...over,
  };
}

let setTimeoutSpy: MockInstance<typeof window.setTimeout> | null = null;

beforeEach(() => {
  vi.mocked(fetchEditorLanguageCapabilities).mockResolvedValue(LANGUAGE_CAPABILITIES);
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
  vi.mocked(postEditorAgentSessionSnapshot).mockResolvedValue({ snapshot: null });
  vi.mocked(fetchEditorSettings).mockResolvedValue(editorSettingsSnapshot(false));
  vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse());
});

afterEach(() => {
  surface.props = null;
  setTimeoutSpy?.mockRestore();
  setTimeoutSpy = null;
  vi.clearAllMocks();
});

describe("EditorRuntimeWidget hot-exit pagehide flush (KEIKO-0337)", () => {
  it("flushes the pending hot-exit write on pagehide before the debounce timer fires", async () => {
    const realSetTimeout = globalThis.setTimeout;
    setTimeoutSpy = vi.spyOn(window, "setTimeout");

    render(<EditorRuntimeWidget windowId="hot-exit-flush" root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");

    act(() => {
      surface.props?.onContentChange(
        { text: EDITED_CONTENT, sizeBytes: EDITED_CONTENT.length },
        "human",
      );
    });

    // Armed by the edit itself: text typed in the last moment is covered as well.
    expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === HOT_EXIT_WRITE_DEBOUNCE_MS)).toBe(
      true,
    );
    expect(writeEditorHotExitSnapshot).not.toHaveBeenCalled();

    // Simulate a graceful tab close/refresh well inside the 400ms window — the debounce timer
    // itself never gets the chance to fire on its own.
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });

    expect(writeEditorHotExitSnapshot).toHaveBeenCalledTimes(1);
    expect(writeEditorHotExitSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceRoot: "/repo",
        relativePath: "src/app.ts",
        content: EDITED_CONTENT,
      }),
    );

    // The pending timer must have been cleared, not merely raced: waiting past its original 400ms
    // schedule must not produce a second, redundant write. Nor may the text's hash, which the
    // editor works out 150 ms after the edit, start another wait for the same text.
    await new Promise<void>((resolve) => {
      realSetTimeout(resolve, 150 + 2 * HOT_EXIT_WRITE_DEBOUNCE_MS);
    });
    expect(writeEditorHotExitSnapshot).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the window closes", null],
    ["the pane shows another file", "src/other.ts"],
  ])("stores text typed just before %s", async (_case, nextFile) => {
    const view = render(<EditorRuntimeWidget windowId="gone" root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");
    act(() => {
      surface.props?.onContentChange(
        { text: EDITED_CONTENT, sizeBytes: EDITED_CONTENT.length },
        "human",
      );
    });
    if (nextFile === null) view.unmount();
    else view.rerender(<EditorRuntimeWidget windowId="gone" root="/repo" file={nextFile} />);
    await waitFor(() => {
      expect(writeEditorHotExitSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ relativePath: "src/app.ts", content: EDITED_CONTENT }),
      );
    });
  });

  it.each([
    ["the window closes", null],
    ["the pane shows another file", "src/other.ts"],
    ["the file stays open", "src/app.ts"],
  ])("keeps text typed while a save runs when %s before its answer", async (_case, nextFile) => {
    let answer: (response: FilesContentResponse) => void = () => undefined;
    vi.mocked(saveFilesContent).mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const type = (text: string): void => {
      act(() => {
        surface.props?.onContentChange({ text, sizeBytes: text.length }, "human");
      });
    };
    const view = render(<EditorRuntimeWidget windowId="late" root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");
    type("saved\n");
    act(() => {
      const identity = surface.props?.fileModel.identity;
      if (identity === undefined) throw new Error("The editor shows no file.");
      surface.props?.onSaveRequested({
        identity,
        content: { relativePath: "src/app.ts", text: "saved\n", sizeBytes: 6, truncated: false },
        expectedSavedVersion: 0,
      });
    });
    await waitFor(() => {
      expect(saveFilesContent).toHaveBeenCalled();
    });
    type("saved\nand later\n");
    if (nextFile === null) view.unmount();
    else view.rerender(<EditorRuntimeWidget windowId="late" root="/repo" file={nextFile} />);
    vi.mocked(deleteEditorHotExitSnapshot).mockClear();
    await act(async () => {
      answer(fileResponse({ content: "saved\n", modifiedAt: 2 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(writeEditorHotExitSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ content: "saved\nand later\n" }),
      );
    });
    expect(deleteEditorHotExitSnapshot).not.toHaveBeenCalled();
  });
});
