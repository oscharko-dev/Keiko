import { buildPaletteCommands } from "./paletteCommands";
// German locale coverage for the three shell surfaces a user actually operates windows with.
//
// Before this suite, a user who selected Deutsch got a mixed-language shell: settings, header,
// footer and chat chrome were German, while the Quick Access command palette, the window launcher
// and the New Window dialog stayed English. All three drew their copy from English literals — the
// `WIN_TYPES` title/desc/cta/config-label table, the `New ${title}` / `Open ${title}` template
// literals in the command builder, and inline JSX text — none of which any locale switch could move.
//
// Each test asserts the GERMAN rendering, so it fails the moment a surface falls back to English.
import { createRef } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchProjects } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages, translate } from "@/lib/i18n";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import type { I18nTranslate } from "@/lib/i18n";
import type { WorkspaceUndoStackApi } from "@oscharko-dev/keiko-contracts";
import { buildAppShellCommands } from "./AppShellCommandPalette";
import { LeftRail } from "./LeftRail";
import { NewWindowDialog } from "./modals/NewWindowDialog";
import { Workspace } from "./Workspace";
import { WIN_TYPES } from "./windows/WindowsRegistry";
import type { WorkspaceApi } from "./hooks/useWorkspace.types";
import type { UseWorkspaceResult } from "./hooks/useWorkspace.types";
import { cutResult } from "../../../test-utils/workspace-api-fixture";

const NO_LAUNCHED = { open: 0, limit: 5 } as const;

vi.mock("./WorkspaceShader", () => ({
  WorkspaceShader: (): null => null,
}));

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    fetchProjects: vi.fn(),
  };
});

const deTranslate: I18nTranslate = (key, values) => translate("de", key, values);

function germanShell(node: React.ReactNode): void {
  window.localStorage.setItem(I18N_STORAGE_KEY, "de");
  render(<I18nProvider>{node}</I18nProvider>);
}

function undoStack(): WorkspaceUndoStackApi {
  return {
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    push: vi.fn(),
    undo: vi.fn(),
    redo: vi.fn(),
    clear: vi.fn(),
  };
}

beforeEach(() => {
  vi.mocked(fetchProjects).mockResolvedValue({ projects: [] });
});

afterEach(() => {
  vi.clearAllMocks();
  window.localStorage.clear();
  document.documentElement.lang = "en";
  document.documentElement.removeAttribute("data-locale");
});

describe("left rail launch buttons under the German locale", () => {
  it("names New chat and Files in German", async () => {
    await loadLocaleMessages("de");
    germanShell(
      <LeftRail
        memoryAllowed
        openTools={new Set<string>()}
        onTool={vi.fn()}
        onNewChat={vi.fn()}
        onOpenFiles={vi.fn()}
        onNewWorkbench={vi.fn()}
        chatCount={NO_LAUNCHED}
        workbenchCount={NO_LAUNCHED}
        theme="dark"
        onToggleTheme={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole("button", { name: deTranslate("rail.files") }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: deTranslate("rail.newChat") })).toBeInTheDocument();
    expect(deTranslate("rail.files")).toBe("Dateien");
    expect(screen.queryByRole("button", { name: "Files" })).not.toBeInTheDocument();
  });
});

describe("New Window dialog under the German locale", () => {
  it("translates the title, description, field label, placeholder and confirm action", async () => {
    await loadLocaleMessages("de");
    germanShell(
      <NewWindowDialog type="editor" types={WIN_TYPES} onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    const expectedTitle = deTranslate("newWindow.title", {
      label: deTranslate("window.type.editor.title"),
    });
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: expectedTitle })).toBeInTheDocument();
    });
    expect(screen.getByText(deTranslate("window.type.editor.desc"))).toBeInTheDocument();
    expect(screen.getByText(deTranslate("window.field.folder"))).toBeInTheDocument();
    expect(screen.getByText(deTranslate("window.field.filePath"))).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText(deTranslate("window.placeholder.relativeFilePath")),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: deTranslate("newWindow.open", {
          label: deTranslate("window.type.editor.title"),
        }),
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Folder")).not.toBeInTheDocument();
    expect(screen.queryByText("New Editor window")).not.toBeInTheDocument();
  });

  it("localizes the chat title default that is typed into the created window", async () => {
    await loadLocaleMessages("de");
    germanShell(
      <NewWindowDialog type="chat" types={WIN_TYPES} onConfirm={vi.fn()} onClose={vi.fn()} />,
    );

    await waitFor(() => {
      expect(screen.getByDisplayValue(deTranslate("window.default.chatTitle"))).toBeInTheDocument();
    });
    expect(screen.queryByDisplayValue("New chat")).not.toBeInTheDocument();
  });
});

describe("Workspace command palette under the German locale", () => {
  it("translates every command label and group name the palette lists", async () => {
    // `deTranslate` reads the lazily loaded German catalog and falls back to English when it is
    // absent, so without this the whole block below is tautological: both sides of every `toBe`
    // resolve to the same English string and the case passes over a completely untranslated
    // palette. It only ever held because a sibling test above happened to warm the catalog first
    // (#2871) — the precondition belongs in the test that needs it, exactly as the siblings do.
    await loadLocaleMessages("de");
    const commands = buildAppShellCommands(
      {} as WorkspaceApi,
      vi.fn(),
      vi.fn(),
      "dark",
      vi.fn(),
      undoStack(),
      deTranslate,
    );
    const paletteCommands = buildPaletteCommands(commands, null, deTranslate);
    const byId = new Map(paletteCommands.map((command) => [command.id, command]));

    expect(byId.get("new-files")?.label).toBe(
      deTranslate("command.new", { label: deTranslate("window.type.files.title") }),
    );
    expect(byId.get("new-files")?.group).toBe(deTranslate("command.group.create"));
    expect(byId.get("open-settings")?.label).toBe(
      deTranslate("command.open", { label: deTranslate("window.type.settings.title") }),
    );
    expect(byId.get("open-settings")?.group).toBe(deTranslate("command.group.tools"));
    expect(byId.get("tile")?.label).toBe(deTranslate("header.tileAll"));
    expect(byId.get("tile")?.group).toBe(deTranslate("command.group.layout"));
    expect(byId.get("undo")?.group).toBe(deTranslate("command.group.edit"));
    // The empty-stack undo label is the audit's narrowed, truthful key — the shell only records
    // panel toggles, so the wider `command.undo` wording ("Fenster- und Panel-Änderungen") is no
    // longer used. The invariant under test is unchanged: the label is translated, never English.
    expect(byId.get("undo")?.label).toBe(deTranslate("shell.command.undo.panelOnly"));
    expect(byId.get("undo")?.label).not.toBe(translate("en", "shell.command.undo.panelOnly"));

    const labels = paletteCommands.map((command) => command.label);
    expect(labels).not.toContain("New Files");
    expect(labels).not.toContain("Open Settings");
    expect(labels).not.toContain("Tile all windows");
  });
});

describe("Workspace Trust window under the German locale", () => {
  it("names the window as its panel does and describes it without the English mode name", async () => {
    // The window's title and description sat in English in the German catalog (#4667).
    await loadLocaleMessages("de");
    const trust = WIN_TYPES.workspaceTrust;
    expect(deTranslate(trust.titleKey)).toBe(OPTIONAL_WIDGET_DE_MESSAGES["workspaceTrust.title"]);
    expect(deTranslate(trust.descKey)).not.toContain(
      OPTIONAL_WIDGET_EN_MESSAGES["workspaceTrust.restrictedMode"],
    );
  });
});

// Issue #2150 follow-up / #2710 — the copy/cut/paste outcome pill (Workspace.tsx
// WorkspaceClipboardStatusView) reads its text through t(), same as every other
// surface above; this pins it against the same silent-English-fallback failure
// mode the rest of this suite guards.
describe("Workspace clipboard status pill under the German locale", () => {
  function clipboardApi(patch: Partial<WorkspaceApi> = {}): WorkspaceApi {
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
      panBy: vi.fn(),
      rect: vi.fn(() => null),
      toggleLayoutLock: vi.fn(),
      currentView: vi.fn(() => ({ x: 0, y: 0, zoom: 1 })),
      zoomTo: vi.fn(),
      fitView: vi.fn(),
      resetView: vi.fn(),
      ...patch,
    };
  }

  function clipboardWorkspace(api: WorkspaceApi): UseWorkspaceResult {
    return {
      wins: [],
      winsById: new Map(),
      snapPrev: null,
      layoutLocked: false,
      palOpen: false,
      setPalOpen: vi.fn(),
      conns: [],
      connecting: null,
      selection: { focusedWindowId: null, selectedWindowIds: [] },
      view: { x: 0, y: 0, zoom: 1 },
      api,
    };
  }

  it("announces a partial copy, a cut, and a paste in German — never the English fallback", async () => {
    await loadLocaleMessages("de");
    const copySelectedWindows = vi.fn(() => ({ captured: 2, skipped: 1, overflow: 0 }));
    const cutSelectedWindows = vi.fn(() => cutResult({ captured: 1, skipped: 0, overflow: 0 }));
    const pasteCopiedWindows = vi.fn(() => ({ pasted: 1, limitReached: false }));
    germanShell(
      <Workspace
        ws={clipboardWorkspace(
          clipboardApi({ copySelectedWindows, cutSelectedWindows, pasteCopiedWindows }),
        )}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = await screen.findByRole("main", { name: deTranslate("workspace.surface") });
    const status = (): HTMLElement => screen.getByTestId("workspace-clipboard-status");

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
    // Reviewer finding on PR #3305 — asserted as two independent fragments rather than one
    // `${base} · ${remainder}` literal: that join belongs to describeClipboardCapture in
    // WorkspaceWords.tsx (the " · " separator), and restating it here would let the test keep passing
    // even if the separator changed, since both sides would be reproducing the same (now-wrong)
    // formula instead of checking the actual rendered output.
    // The pill's wording loads beside the shell: an outcome that comes before it is kept and then said.
    await waitFor(() =>
      expect(status()).toHaveTextContent(
        deTranslate("workspace.clipboard.copied.many", { count: 2 }),
      ),
    );
    expect(status()).toHaveTextContent(deTranslate("workspace.clipboard.skipped.one"));
    expect(status()).not.toHaveTextContent("2 windows copied");

    // Cut announces from its settled teardown outcome, so this one is awaited.
    fireEvent.keyDown(surface, { key: "x", ctrlKey: true });
    await waitFor(() =>
      expect(status()).toHaveTextContent(deTranslate("workspace.clipboard.cut.one")),
    );
    expect(status()).not.toHaveTextContent("1 window cut");

    fireEvent.keyDown(surface, { key: "v", ctrlKey: true });
    expect(status()).toHaveTextContent(deTranslate("workspace.clipboard.pasted.one"));
    expect(status()).not.toHaveTextContent("1 window pasted");
  });

  it("announces the noneEligible reason in German when nothing could be copied", async () => {
    await loadLocaleMessages("de");
    const copySelectedWindows = vi.fn(() => ({ captured: 0, skipped: 3, overflow: 0 }));
    germanShell(
      <Workspace
        ws={clipboardWorkspace(clipboardApi({ copySelectedWindows }))}
        wsRef={createRef<HTMLDivElement>()}
        onNewChat={() => undefined}
      />,
    );
    const surface = await screen.findByRole("main", { name: deTranslate("workspace.surface") });

    fireEvent.keyDown(surface, { key: "c", ctrlKey: true });

    await waitFor(() =>
      expect(screen.getByTestId("workspace-clipboard-status")).toHaveTextContent(
        deTranslate("workspace.clipboard.noneEligible"),
      ),
    );
    expect(screen.queryByText(/can't be duplicated/)).not.toBeInTheDocument();
  });
});
