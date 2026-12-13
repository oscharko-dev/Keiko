/**
 * Per-keystroke UTF-8 encode cost of EditorRuntimeWidget's OWN content-size/hash bookkeeping
 * (KEIKO-0819).
 *
 * `contentBytes` used to be a `useMemo(() => UTF8_ENCODER.encode(content), [content])`, which reruns
 * a full UTF-8 encode of the entire buffer on every keystroke since `content` changes every
 * keystroke. That memo fed both `largeFileMode` and the debounced content-hash effect
 * (CONTENT_HASH_DEBOUNCE_MS, 150ms) that computes `activeContentDigest` for hot-exit persistence and
 * save bookkeeping — so the full-buffer encode ran once per keystroke even though the hash consumer
 * only needed it once per debounce window. The fix moves the exact-byte encode inside the debounced
 * effect (computed once per window, alongside the hash it already feeds) and derives the immediate,
 * per-keystroke large-file signal from the cheap `content.length` upper... i.e. lower-bound proxy
 * instead (UTF-8 byte length is always >= UTF-16 code-unit length for the same string).
 *
 * MOCK-SCOPE LIMIT (#2906 round 3): `next/dynamic` is mocked below, so the real `EditorSurface` /
 * Monaco / keiko-editor chain never mounts here; the "keystrokes" below call the captured
 * `onContentChange` prop directly, which is the SAME entry point keiko-editor's real
 * `useChangeHandler` calls only AFTER doing its own, separate `TextEncoder.encode(value)` per edit
 * (packages/keiko-editor/src/components/use-editor-handlers.ts). That handler's own per-keystroke
 * encode cost is independently covered by
 * packages/keiko-editor/src/components/use-change-handler.test.tsx — proven not to run per
 * keystroke there, not here. This test proves ONLY that EditorRuntimeWidget itself does not ALSO
 * duplicate a full-buffer encode on top of that: against the pre-fix widget code, each simulated
 * edit synchronously re-runs the memo here, so the encode count already reaches N immediately after
 * the calls below, before any timer fires. After the fix, no encode runs synchronously from this
 * widget at all — only its debounced effect's timer produces exactly one encode call per settled
 * window, real timers required (matches the harness pattern in
 * EditorRuntimeWidget.hotExitFlush.test.tsx).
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
import type { FilesContentResponse } from "../../../../../lib/types";
import {
  fetchEditorSettings,
  fetchFilesContent,
  fetchGitStatus,
  postEditorAgentSessionSnapshot,
} from "../../../../../lib/api";
import type { EditorSurfaceProps } from "./EditorSurface";
import EditorRuntimeWidget from "./EditorRuntimeWidget";

vi.mock("../../../../../lib/api", async () => {
  const actual =
    await vi.importActual<typeof import("../../../../../lib/api")>("../../../../../lib/api");
  return {
    ...actual,
    fetchEditorLanguageCapabilities: vi.fn(() =>
      Promise.resolve({ schemaVersion: "1", providers: [] }),
    ),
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
const BASE_VERSION = { sizeBytes: 17, modifiedAt: 1, contentHash: "a".repeat(64) };

function editorSettingsSnapshot(): EditorM11SettingsSnapshot {
  return {
    schemaVersion: EDITOR_M7_SCHEMA_VERSION,
    storeState: "ready",
    userRevision: 1,
    workspaceRevision: 0,
    revision: 1_000_000,
    etag: '"edm7-1-0-content-size-debounce"',
    root: "/repo",
    definitions: EDITOR_M7_SETTING_REGISTRY,
    settings: resolveEditorM11Settings({
      user: { scope: "user", values: { formatOnSave: false } },
    }),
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

let encodeSpy: MockInstance<typeof TextEncoder.prototype.encode> | null = null;

beforeEach(() => {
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
  vi.mocked(fetchEditorSettings).mockResolvedValue(editorSettingsSnapshot());
  vi.mocked(fetchFilesContent).mockResolvedValue(fileResponse());
  // Call-through: the real encoded bytes still have to reach crypto.subtle.digest, this only counts.
  encodeSpy = vi.spyOn(TextEncoder.prototype, "encode");
});

afterEach(() => {
  surface.props = null;
  encodeSpy?.mockRestore();
  encodeSpy = null;
  vi.clearAllMocks();
});

describe("EditorRuntimeWidget's own content-size encode debouncing, host-only (KEIKO-0819)", () => {
  it("does not ALSO re-run a full UTF-8 encode synchronously per simulated onContentChange call, only once per settled debounce window", async () => {
    // Scope reminder (see file header): `onContentChange` below is called directly, bypassing
    // keiko-editor's real useChangeHandler and its own independent per-edit encode entirely. This
    // proves EditorRuntimeWidget's bookkeeping alone, not an end-to-end keystroke cost.
    render(<EditorRuntimeWidget windowId="content-size-debounce" root="/repo" file="src/app.ts" />);
    await screen.findByTestId("editor-surface");

    // Let the initial-load content settle its own debounced hash/size encode first, so it cannot be
    // mistaken for one produced by the simulated onContentChange calls below.
    await waitFor(() => {
      expect(encodeSpy?.mock.calls.length ?? 0).toBeGreaterThanOrEqual(1);
    });
    encodeSpy?.mockClear();

    // Five rapid onContentChange calls, each strictly faster than CONTENT_HASH_DEBOUNCE_MS (150ms)
    // apart — synchronous act() calls in a tight loop take microseconds, nowhere near 150ms of real
    // time. NOT real keystrokes: see the mock-scope note in the file header and describe block.
    const base = DISK_CONTENT;
    for (let index = 1; index <= 5; index += 1) {
      const next = `${base}// edit ${"x".repeat(index)}\n`;
      act(() => {
        surface.props?.onContentChange({ text: next, sizeBytes: next.length }, "human");
      });
    }

    // The regression: against the pre-fix widget code, the `contentBytes` useMemo re-runs
    // synchronously on every one of the 5 onContentChange calls above (no timer involved), so the
    // encode count would already be 5 here. The fix defers the full-buffer encode entirely into the
    // widget's debounced effect timer.
    expect(encodeSpy?.mock.calls.length ?? -1).toBe(0);

    // After the debounce window elapses (real timer), exactly one encode call lands — for the final
    // settled content, not one per edit.
    await waitFor(() => {
      expect(encodeSpy?.mock.calls.length ?? 0).toBe(1);
    });

    // Give any (incorrect) extra per-edit timers a chance to fire too, then confirm the count holds
    // at exactly one rather than climbing to 5. Deliberately real time, not fake timers: a buggy
    // widget that left N separate per-edit timers pending (rather than replacing/clearing the prior
    // one, per debounce semantics) would still be scheduled on the REAL clock, and switching to
    // vi.useFakeTimers() here would not observe timers that were already armed on the real one --
    // it would silently stop testing for exactly the multi-timer regression this margin exists to
    // catch.
    await new Promise((resolve) => {
      setTimeout(resolve, 250);
    });
    expect(encodeSpy?.mock.calls.length ?? -1).toBe(1);
  });
});
