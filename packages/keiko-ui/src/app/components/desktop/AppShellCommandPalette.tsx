"use client";

import { useMemo, type ComponentProps, type ReactNode } from "react";
import type { WorkspaceUndoStackApi } from "@oscharko-dev/keiko-contracts";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import type { WorkspaceApi } from "./hooks/useWorkspace.types";
import { DesktopCommandPalette } from "./modals/CommandPalette";
import { openEditorSettingsPanel } from "./widgets/panels/settingsPanelEvents";
import { localizedWindowTitle, WIN_TYPES, type WindowType } from "./windows/WindowsRegistry";
import { COMMAND_TOOL_TYPES, WINDOW_LAUNCHER_TYPES, type Command } from "./workspaceCommands";

function layoutAndViewCommands(
  api: WorkspaceApi,
  theme: "light" | "dark",
  toggleTheme: () => void,
  t: I18nTranslate,
): readonly Command[] {
  return [
    {
      id: "tile",
      label: t("header.tileAll"),
      group: t("command.group.layout"),
      icon: "tile",
      run: api.tileAll,
    },
    {
      id: "split",
      label: t("header.splitFront"),
      group: t("command.group.layout"),
      icon: "split",
      run: api.splitFront,
    },
    {
      id: "cascade",
      label: t("header.cascade"),
      group: t("command.group.layout"),
      icon: "cascade",
      run: api.cascade,
    },
    {
      id: "theme",
      label: t("command.toggleTheme"),
      group: t("command.group.view"),
      icon: theme === "light" ? "moon" : "sun",
      run: toggleTheme,
    },
  ];
}

// Audit — the empty-stack labels used to advertise "window and panel changes", but the shell
// instruments exactly ONE action kind: the `ui.panel.toggle` pushed by `onTool`. No window
// move/resize/maximize/close reaches the stack (the geometry chords and WindowFrame gestures
// never push), so the label promised a scope the stack could not deliver. Recording window
// geometry would mean instrumenting every drag/resize/snap frame — a behaviour change well
// beyond a truth fix — so the label is narrowed to what is actually recorded instead. The wider
// `command.undo`/`command.undoLabelled` wording is deliberately not used here.
function undoRedoCommands(undoStack: WorkspaceUndoStackApi, t: I18nTranslate): readonly Command[] {
  return [
    {
      id: "undo",
      label:
        undoStack.undoLabel !== null
          ? t("shell.command.undo.target", { target: undoStack.undoLabel })
          : t("shell.command.undo.panelOnly"),
      group: t("command.group.edit"),
      icon: "back",
      shortcut: "⌘Z",
      run: undoStack.undo,
    },
    {
      id: "redo",
      label:
        undoStack.redoLabel !== null
          ? t("shell.command.redo.target", { target: undoStack.redoLabel })
          : t("shell.command.redo.panelOnly"),
      group: t("command.group.edit"),
      icon: "fwd",
      shortcut: "⇧⌘Z",
      run: undoStack.redo,
    },
  ];
}

// `t` is a required argument, not an optional convenience: every label and group name below reaches
// the command list, which used to render English template literals (`New ${title}`,
// "Layout", "Edit") no matter which locale the user selected.
export function buildAppShellCommands(
  api: WorkspaceApi,
  toggleTool: (type: WindowType) => void,
  openPalettePick: (type: WindowType) => void,
  theme: "light" | "dark",
  toggleTheme: () => void,
  undoStack: WorkspaceUndoStackApi,
  t: I18nTranslate,
): readonly Command[] {
  const createCommands = WINDOW_LAUNCHER_TYPES.map((tp): Command => ({
    id: `new-${tp}`,
    label: t("command.new", { label: localizedWindowTitle(t, tp) }),
    group: t("command.group.create"),
    icon: WIN_TYPES[tp].icon,
    run: () => openPalettePick(tp),
  }));
  const toolCommands = COMMAND_TOOL_TYPES.map((tp): Command => ({
    id: `open-${tp}`,
    label: t("command.open", { label: localizedWindowTitle(t, tp) }),
    group: t("command.group.tools"),
    icon: WIN_TYPES[tp].icon,
    run: () => toggleTool(tp),
  }));
  const openEditorSettingsCommand: Command = {
    id: "open-editor-settings",
    label: t("command.openEditorSettings"),
    group: t("command.group.tools"),
    icon: "settings",
    run: () => openEditorSettingsPanel(toggleTool),
  };
  return [
    ...createCommands,
    ...toolCommands,
    openEditorSettingsCommand,
    ...layoutAndViewCommands(api, theme, toggleTheme, t),
    ...undoRedoCommands(undoStack, t),
  ];
}

/** MemoriaViva is listed only while memory is in force and the interface offers it (#4846). */
export function withoutMemoria(commands: readonly Command[]): readonly Command[] {
  return commands.filter((command) => command.id !== "open-memoria");
}

interface ShellCommandInputs {
  readonly api: WorkspaceApi;
  readonly toggleTool: (type: WindowType) => void;
  readonly openPalettePick: (type: WindowType) => void;
  readonly theme: "light" | "dark";
  readonly toggleTheme: () => void;
  readonly undoStack: WorkspaceUndoStackApi;
  readonly memoryAllowed: boolean;
}

/** The palette with the shell's own commands, which nothing else needs: they load with it. */
export function AppShellCommandPalette({
  api,
  toggleTool,
  openPalettePick,
  theme,
  toggleTheme,
  undoStack,
  memoryAllowed,
  ...palette
}: ShellCommandInputs &
  Omit<ComponentProps<typeof DesktopCommandPalette>, "appCommands">): ReactNode {
  const t = useTranslate();
  const commands = useMemo(() => {
    const all = buildAppShellCommands(
      api,
      toggleTool,
      openPalettePick,
      theme,
      toggleTheme,
      undoStack,
      t,
    );
    return memoryAllowed ? all : withoutMemoria(all);
  }, [api, toggleTool, openPalettePick, theme, toggleTheme, undoStack, memoryAllowed, t]);
  return <DesktopCommandPalette {...palette} appCommands={commands} />;
}
