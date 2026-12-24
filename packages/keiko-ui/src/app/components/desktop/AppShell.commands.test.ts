// Epic #518 / Issue #526–#527 — AppShell command list integration test.
//
// Pins the AppShell-level command palette contract:
//   - Card / Tool / Layout / View commands present per the existing
//     workspace product.
//   - Undo and Redo commands wired from the substrate (#527 / ADR-0028).
//   - Undo/Redo labels reflect the typed undoLabel/redoLabel from the
//     undo stack and fall back to the boundary tooltip when the stack
//     is empty.
//   - Running the Undo command delegates to the undo stack's undo();
//     the Redo command delegates to redo().

import { describe, expect, it, vi } from "vitest";
import type { WorkspaceUndoStackApi } from "@oscharko-dev/keiko-contracts";
import { buildAppShellCommands, withoutMemoria } from "./AppShellCommandPalette";
import {
  chatWindowIdOf,
  chromeWindowsSignatureOf,
  deepLinkToolFor,
  headerStatus,
  normalizeEditorWindowCfg,
  openModelSettingsPanel,
  opensDirectlyFromPalette,
} from "./AppShell";
import type { AppWindow, Connection } from "./windows/types";
import type { WorkspaceApi } from "./hooks/useWorkspace.types";
import { DEFAULT_LOCALE, translate, type I18nTranslate } from "@/lib/i18n";
import { cutResult } from "../../../test-utils/workspace-api-fixture";

// The command labels are English here because "en" is the locale under test, not because the builder
// hardcodes English: `buildAppShellCommands` REQUIRES a translate function, so a caller that
// forgets the locale no longer compiles.
const enTranslate: I18nTranslate = (key, values) => translate("en", key, values);

function fakeApi(): WorkspaceApi {
  return {
    add: vi.fn(() => null),
    openEditorFile: vi.fn(() => ({ ok: false as const, message: "Unable to open editor." })),
    toggleTool: vi.fn(),
    setToolOpen: vi.fn(),
    activateWindow: vi.fn(),
    focus: vi.fn(),
    currentSelection: vi.fn(() => ({ focusedWindowId: null, selectedWindowIds: [] })),
    replaceSelection: vi.fn(),
    toggleWindowSelection: vi.fn(),
    clearSelection: vi.fn(),
    moveSelectedWindowsBy: vi.fn(() => ({ dx: 0, dy: 0 })),
    copySelectedWindows: vi.fn(() => ({ captured: 0, skipped: 0, overflow: 0 })),
    cutSelectedWindows: vi.fn(() => cutResult({ captured: 0, skipped: 0, overflow: 0 })),
    pasteCopiedWindows: vi.fn(() => ({ pasted: 0, limitReached: false })),
    close: vi.fn(),
    closeSettled: vi.fn(() => Promise.resolve(true)),
    minimize: vi.fn(),
    restore: vi.fn(),
    maximize: vi.fn(),
    update: vi.fn(),
    setSnap: vi.fn(),
    commitSnap: vi.fn(),
    tileAll: vi.fn(),
    splitFront: vi.fn(),
    cascade: vi.fn(),
    startConnect: vi.fn(),
    confirmConnect: vi.fn(),
    cancelConnect: vi.fn(),
    removeConn: vi.fn(),
    updateConnBoundScope: vi.fn(),
    connect: vi.fn(),
    linkedFilesRoot: vi.fn(() => null),
    linkedAllFilesRoots: vi.fn(() => []),
    linkedConnectorCapsuleIds: vi.fn(() => []),
    linkedConnectorCapsuleSetIds: vi.fn(() => []),
    linkedFigmaSnapshotRunIds: vi.fn(() => []),
    linkedFilesContext: vi.fn(() => null),
    zoomTo: vi.fn(),
    fitView: vi.fn(),
    resetView: vi.fn(),
    panBy: vi.fn(),
    rect: vi.fn(() => null),
    toggleLayoutLock: vi.fn(),
    currentView: vi.fn(() => ({ x: 0, y: 0, zoom: 1 })),
  };
}

function fakeUndoStack(overrides: Partial<WorkspaceUndoStackApi> = {}): WorkspaceUndoStackApi {
  return {
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    push: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    clear: vi.fn(),
    ...overrides,
  };
}

describe("buildAppShellCommands — command palette contract (epic #518 #526 #527)", () => {
  it("opens Knowledge Pod directly while keeping configured windows behind the dialog", () => {
    expect(opensDirectlyFromPalette("connector")).toBe(true);
    expect(opensDirectlyFromPalette("files")).toBe(false);
    expect(opensDirectlyFromPalette("editor")).toBe(false);
    expect(opensDirectlyFromPalette("chat")).toBe(false);
  });

  it("includes a New <card-type> command for every CARD_TYPES entry", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const newCommands = commands.filter((c) => c.id.startsWith("new-"));
    expect(newCommands.map((c) => c.id)).toEqual([
      "new-chat",
      "new-connector",
      "new-files",
      "new-editor",
    ]);
    expect(newCommands.find((c) => c.id === "new-editor")).toBeDefined();
    expect(newCommands.find((c) => c.id === "new-figma")).toBeUndefined();
  });

  it("includes Tile / Split / Cascade / Theme commands", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const ids = new Set(commands.map((c) => c.id));
    expect(ids.has("tile")).toBe(true);
    expect(ids.has("split")).toBe(true);
    expect(ids.has("cascade")).toBe(true);
    expect(ids.has("theme")).toBe(true);
  });

  it("surfaces Undo and Redo commands from the substrate", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    expect(commands.find((c) => c.id === "undo")).toBeDefined();
    expect(commands.find((c) => c.id === "redo")).toBeDefined();
  });

  // Audit — the empty-stack labels used to advertise "window and panel changes" while `onTool`'s
  // ui.panel.toggle is the ONLY action the shell ever pushes. The boundary tooltip must name the
  // scope the stack can actually reverse, and both halves come from the i18n catalog.
  it("names only the recorded scope in the boundary tooltip when the undo stack is empty", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const undo = commands.find((c) => c.id === "undo");
    expect(undo?.label).toBe(translate(DEFAULT_LOCALE, "shell.command.undo.panelOnly"));
    expect(undo?.label).toBe("Undo (panel changes only)");
    expect(undo?.label).not.toContain("window");
    const redo = commands.find((c) => c.id === "redo");
    expect(redo?.label).toBe(translate(DEFAULT_LOCALE, "shell.command.redo.panelOnly"));
    expect(redo?.label).toBe("Redo (panel changes only)");
    expect(redo?.label).not.toContain("window");
  });

  it("routes the undo/redo labels through the supplied translator", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack({ canUndo: true, undoLabel: "Toggle project panel" }),
      (key, values) => `de:${key}:${String(values?.target ?? "")}`,
    );

    expect(commands.find((c) => c.id === "undo")?.label).toBe(
      "de:shell.command.undo.target:Toggle project panel",
    );
    expect(commands.find((c) => c.id === "redo")?.label).toBe("de:shell.command.redo.panelOnly:");
  });

  it("renders the typed action label when the undo stack has an entry", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack({ canUndo: true, undoLabel: "Toggle project panel" }),
      enTranslate,
    );
    const undo = commands.find((c) => c.id === "undo");
    expect(undo?.label).toBe("Undo: Toggle project panel");
  });

  it("renders the typed action label when the redo stack has an entry", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack({ canRedo: true, redoLabel: "Restore quality panel" }),
      enTranslate,
    );
    const redo = commands.find((c) => c.id === "redo");
    expect(redo?.label).toBe("Redo: Restore quality panel");
  });

  it("running the Undo command delegates to the undo stack", () => {
    const stack = fakeUndoStack();
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      stack,
      enTranslate,
    );
    const undo = commands.find((c) => c.id === "undo");
    undo?.run();
    expect(stack.undo).toHaveBeenCalledTimes(1);
  });

  it("running the Redo command delegates to the undo stack", () => {
    const stack = fakeUndoStack();
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      stack,
      enTranslate,
    );
    const redo = commands.find((c) => c.id === "redo");
    redo?.run();
    expect(stack.redo).toHaveBeenCalledTimes(1);
  });

  it("running layout commands delegates to the workspace API", () => {
    const api = fakeApi();
    const commands = buildAppShellCommands(
      api,
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );

    commands.find((c) => c.id === "tile")?.run();
    commands.find((c) => c.id === "split")?.run();
    commands.find((c) => c.id === "cascade")?.run();

    expect(api.tileAll).toHaveBeenCalledTimes(1);
    expect(api.splitFront).toHaveBeenCalledTimes(1);
    expect(api.cascade).toHaveBeenCalledTimes(1);
  });

  it("running the theme command delegates to the theme toggle", () => {
    const toggleTheme = vi.fn();
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      toggleTheme,
      fakeUndoStack(),
      enTranslate,
    );

    commands.find((c) => c.id === "theme")?.run();

    expect(toggleTheme).toHaveBeenCalledTimes(1);
  });

  it("uses the moon icon for the light theme toggle path", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "light",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );

    expect(commands.find((c) => c.id === "theme")?.icon).toBe("moon");
  });

  it("uses the sun icon for the dark theme toggle path", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );

    expect(commands.find((c) => c.id === "theme")?.icon).toBe("sun");
  });

  it("running card create commands delegates to the palette picker", () => {
    const openPalettePick = vi.fn();
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      openPalettePick,
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );

    commands.find((c) => c.id === "new-chat")?.run();
    commands.find((c) => c.id === "new-files")?.run();

    expect(openPalettePick).toHaveBeenCalledWith("chat");
    expect(openPalettePick).toHaveBeenCalledWith("files");
  });

  it("Edit group commands (undo/redo) are categorised under 'Edit'", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const undo = commands.find((c) => c.id === "undo");
    const redo = commands.find((c) => c.id === "redo");
    expect(undo?.group).toBe("Edit");
    expect(redo?.group).toBe("Edit");
  });

  it("routes tool commands through the shared toggle handler so undo instrumentation stays intact", () => {
    const onTool = vi.fn();
    const commands = buildAppShellCommands(
      fakeApi(),
      onTool,
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const settings = commands.find((c) => c.id === "open-settings");
    settings?.run();
    expect(onTool).toHaveBeenCalledWith("settings");
  });

  it("exposes a command-palette shortcut directly to Editor settings", () => {
    const onTool = vi.fn();
    const dispatch = vi.spyOn(window, "dispatchEvent");
    const commands = buildAppShellCommands(
      fakeApi(),
      onTool,
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const settings = commands.find((c) => c.id === "open-editor-settings");
    settings?.run();
    expect(onTool).toHaveBeenCalledWith("settings");
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "keiko:settings:open-editor" }),
    );
    dispatch.mockRestore();
  });

  // uiux-fix F008 C222 — settings, quality and relationships are registered tool windows
  // with LeftRail buttons but were missing from TOOL_TYPES, making them unreachable from the
  // command palette. Pin the visible singleton tools here.
  it("offers no MemoriaViva command while memory is off", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const ids = withoutMemoria(commands).map((command) => command.id);
    expect(ids).not.toContain("open-memoria");
    expect(ids).toContain("open-settings");
  });

  it("includes Open commands for settings, connector management, local knowledge and relationships", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const ids = new Set(commands.map((c) => c.id));
    expect(ids.has("open-settings")).toBe(true);
    expect(ids.has("open-editor-settings")).toBe(true);
    expect(ids.has("open-integ")).toBe(true);
    expect(ids.has("open-localKnowledge")).toBe(true);
    expect(ids.has("open-relationships")).toBe(true);
  });

  // Owner decision 2026-12-18 (#4846): the palette offers none of the hidden surfaces.
  it("offers no command for MemoriaViva, Prompt Enhancer, Quality Intelligence or Figma Snapshot", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    const ids = commands.map((c) => c.id);
    for (const hidden of ["memoria", "promptEnhancer", "quality", "qiRun", "figma", "figmaView"]) {
      expect(ids).not.toContain(`open-${hidden}`);
      expect(ids).not.toContain(`new-${hidden}`);
    }
  });

  it.each([
    {
      title: "does not expose the hidden Plugins surface through commands",
      commandId: "open-plugins",
    },
    {
      title: "does not expose the hidden Search surface through commands",
      commandId: "open-search",
    },
    {
      title: "does not expose the hidden Project surface through commands",
      commandId: "open-project",
    },
    {
      title: "does not expose the hidden Browser surface through create commands",
      commandId: "new-browser",
    },
    {
      title: "does not expose the hidden Terminal surface through create commands",
      commandId: "new-terminal",
    },
    {
      title: "does not expose the hidden Review surface through create commands",
      commandId: "new-review",
    },
  ])("$title", ({ commandId }) => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    expect(commands.find((c) => c.id === commandId)).toBeUndefined();
  });

  it("does not expose the governed Updates surface through global commands", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    expect(commands.find((c) => c.id === "open-updates")).toBeUndefined();
    expect(commands.find((c) => c.id === "new-updates")).toBeUndefined();
  });

  it("keeps the Agent preset launcher out of create commands", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    expect(commands.find((c) => c.id === "new-agents")).toBeUndefined();
  });

  // uiux-fix F008 C141 — shortcut discoverability: the undo/redo rows surface their chords.
  it("annotates the Undo/Redo commands with their keyboard chords", () => {
    const commands = buildAppShellCommands(
      fakeApi(),
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      fakeUndoStack(),
      enTranslate,
    );
    expect(commands.find((c) => c.id === "undo")?.shortcut).toBe("⌘Z");
    expect(commands.find((c) => c.id === "redo")?.shortcut).toBe("⇧⌘Z");
  });
});

describe("normalizeEditorWindowCfg", () => {
  it("treats the selected folder itself as an editor workspace without a file target", () => {
    expect(
      normalizeEditorWindowCfg({
        root: "/Users/example/Keiko",
        file: "/Users/example/Keiko",
      }),
    ).toEqual({ root: "/Users/example/Keiko" });
  });

  it("normalizes absolute file paths inside the selected folder to workspace-relative paths", () => {
    expect(
      normalizeEditorWindowCfg({
        root: "/Users/example/Keiko",
        file: "/Users/example/Keiko/packages/keiko-editor/package.json",
      }),
    ).toEqual({
      root: "/Users/example/Keiko",
      file: "packages/keiko-editor/package.json",
      openFiles: ["packages/keiko-editor/package.json"],
    });
  });

  it("normalizes persisted editor tabs and keeps relative tab order stable", () => {
    expect(
      normalizeEditorWindowCfg({
        root: "/Users/example/Keiko",
        file: "/Users/example/Keiko/package.json",
        openFiles: [
          "/Users/example/Keiko/src/app.ts",
          "README.md",
          "/Users/example/Keiko/src/app.ts",
          "/Users/example/Other/outside.ts",
        ],
      }),
    ).toEqual({
      root: "/Users/example/Keiko",
      file: "package.json",
      openFiles: ["src/app.ts", "README.md", "package.json"],
    });
  });

  it("supports the filesystem root as an editor workspace root", () => {
    expect(
      normalizeEditorWindowCfg({
        root: "/",
        file: "/Users/example/Keiko/package.json",
      }),
    ).toEqual({
      root: "/",
      file: "Users/example/Keiko/package.json",
      openFiles: ["Users/example/Keiko/package.json"],
    });
  });

  it("drops an absolute file outside the root instead of persisting it (#1374)", () => {
    // An absolute path that does not live under the window root must NOT be written back into the
    // editor cfg (it would be rejected by the BFF as a non-root-relative id). It is dropped so the
    // window persists with no active file, single-sourced through the keiko-contracts contract.
    expect(
      normalizeEditorWindowCfg({
        root: "/Users/example/Keiko",
        file: "/Users/example/Other/outside.ts",
        openFiles: ["/Users/example/Other/outside.ts", "/Users/example/Keiko/src/app.ts"],
      }),
    ).toEqual({
      root: "/Users/example/Keiko",
      openFiles: ["src/app.ts"],
    });
  });

  it("keeps an already-relative file id and rejects a traversal-escaping tab (#1374)", () => {
    expect(
      normalizeEditorWindowCfg({
        root: "/Users/example/Keiko",
        file: "src/app.ts",
        openFiles: ["src/app.ts", "../../etc/passwd"],
      }),
    ).toEqual({
      root: "/Users/example/Keiko",
      file: "src/app.ts",
      openFiles: ["src/app.ts"],
    });
  });
});

// uiux-fix F008 C043/C118 — the header status pill derives from real session state instead of a
// hardcoded "connected" literal that contradicted the footer during outages.
describe("headerStatus — header status pill derivation (F008 C043/C118)", () => {
  const base = {
    loading: false,
    error: undefined,
    hasProject: true,
    projectAvailable: true,
    noEligibleModels: false,
  };

  it("reports Connected/ok when the session is healthy", () => {
    expect(headerStatus(base)).toEqual({ label: "Connected", tone: "ok" });
  });

  it("reports Connecting/warn while the session loads", () => {
    expect(headerStatus({ ...base, loading: true })).toEqual({
      label: "Connecting",
      tone: "warn",
    });
  });

  it("reports Disconnected/danger on a session error", () => {
    expect(headerStatus({ ...base, error: "boom" })).toEqual({
      label: "Disconnected",
      tone: "danger",
    });
  });

  it("reports Disconnected/danger when the active project is unavailable", () => {
    expect(headerStatus({ ...base, projectAvailable: false })).toEqual({
      label: "Disconnected",
      tone: "danger",
    });
  });

  it("reports Setup required/warn when no eligible model is configured", () => {
    expect(headerStatus({ ...base, noEligibleModels: true })).toEqual({
      label: "Setup required",
      tone: "warn",
    });
  });

  it("reports Setup required/warn when no project is selected (not Disconnected)", () => {
    expect(headerStatus({ ...base, hasProject: false, projectAvailable: false })).toEqual({
      label: "Setup required",
      tone: "warn",
    });
  });
});

describe("chromeWindowsSignatureOf (GEN-PERF-WORKSPACE-008)", () => {
  const win = (patch: Partial<AppWindow> & Pick<AppWindow, "id" | "type">): AppWindow => ({
    x: 10,
    y: 20,
    w: 480,
    h: 360,
    z: 1,
    cfg: {},
    max: false,
    ...patch,
  });

  it("is stable across geometry-only changes so chrome memos hold during drags", () => {
    const before = [win({ id: "a", type: "chat" }), win({ id: "b", type: "files", z: 2 })];
    const dragged = [{ ...before[0]!, x: 300, y: 150, w: 520, h: 400 }, before[1]!];
    expect(chromeWindowsSignatureOf(dragged)).toBe(chromeWindowsSignatureOf(before));
  });

  it("changes when a field the chrome actually renders changes", () => {
    const base = [win({ id: "a", type: "chat" }), win({ id: "b", type: "files", z: 2 })];
    const signature = chromeWindowsSignatureOf(base);
    expect(chromeWindowsSignatureOf([{ ...base[0]!, minimized: true }, base[1]!])).not.toBe(
      signature,
    );
    expect(chromeWindowsSignatureOf([{ ...base[0]!, max: true }, base[1]!])).not.toBe(signature);
    expect(chromeWindowsSignatureOf([{ ...base[0]!, z: 9 }, base[1]!])).not.toBe(signature);
    expect(chromeWindowsSignatureOf([base[1]!, base[0]!])).not.toBe(signature);
    expect(chromeWindowsSignatureOf(null)).toBe("");
  });
});

// Issue #2723 — chatWindowIdOf's three fallbacks (bind-time snapshot, endpoint a, endpoint b)
// and its "neither endpoint is a chat window" null case.
describe("chatWindowIdOf (S3358)", () => {
  const win = (patch: Partial<AppWindow> & Pick<AppWindow, "id" | "type">): AppWindow => ({
    x: 0,
    y: 0,
    w: 400,
    h: 300,
    z: 1,
    cfg: {},
    max: false,
    ...patch,
  });
  const conn = (patch: Partial<Connection> & Pick<Connection, "id" | "a" | "b">): Connection => ({
    ...patch,
  });

  it("prefers the bind-time boundChatWindowId snapshot over either endpoint's current type", () => {
    const filesA = win({ id: "files-a", type: "files" });
    const filesB = win({ id: "files-b", type: "files" });
    expect(
      chatWindowIdOf(
        conn({ id: "c1", a: "files-a", b: "files-b", boundChatWindowId: "chat-elsewhere" }),
        filesA,
        filesB,
      ),
    ).toBe("chat-elsewhere");
  });

  it("falls back to endpoint a when it is the chat window and no snapshot is bound", () => {
    const chatA = win({ id: "chat-a", type: "chat" });
    const filesB = win({ id: "files-b", type: "files" });
    expect(chatWindowIdOf(conn({ id: "c1", a: "chat-a", b: "files-b" }), chatA, filesB)).toBe(
      "chat-a",
    );
  });

  it("falls back to endpoint b when it is the chat window and a is not", () => {
    const filesA = win({ id: "files-a", type: "files" });
    const chatB = win({ id: "chat-b", type: "chat" });
    expect(chatWindowIdOf(conn({ id: "c1", a: "files-a", b: "chat-b" }), filesA, chatB)).toBe(
      "chat-b",
    );
  });

  it("returns null when neither endpoint is a chat window and no snapshot is bound", () => {
    const filesA = win({ id: "files-a", type: "files" });
    const filesB = win({ id: "files-b", type: "files" });
    expect(
      chatWindowIdOf(conn({ id: "c1", a: "files-a", b: "files-b" }), filesA, filesB),
    ).toBeNull();
  });
});

// Issue #2723 — deepLinkToolFor's two deep-linked routes and its null default.
describe("deepLinkToolFor (S3358)", () => {
  it("maps /relationships to the relationships singleton window", () => {
    expect(deepLinkToolFor("/relationships")).toBe("relationships");
  });

  it("maps /local-knowledge to the localKnowledge singleton window", () => {
    expect(deepLinkToolFor("/local-knowledge")).toBe("localKnowledge");
  });

  it("returns null for any other path", () => {
    expect(deepLinkToolFor("/settings")).toBeNull();
  });
});

it("opens or focuses the existing model settings singleton without toggling it closed", () => {
  const api = fakeApi();
  openModelSettingsPanel(api);
  expect(api.add).toHaveBeenCalledWith("settings", { initialTab: "models" });
  expect(api.toggleTool).not.toHaveBeenCalled();
});
