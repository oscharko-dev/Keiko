// Owner decision 2026-12-18 (#4846): the interface does not offer the Prompt Enhancer, Quality
// Intelligence or Figma Snapshot. The features stay; every way in through the interface is closed.
// The left rail and the command palette are proven in LeftRail.test.tsx and
// AppShell.commands.test.ts; this file proves the workspace paths every other caller goes through.

import type { Dispatch, SetStateAction } from "react";
import { describe, expect, it } from "vitest";
import { makeMutations } from "../hooks/workspaceActions";
import { duplicateWorkspaceClipboardWindows } from "../hooks/workspaceClipboard";
import {
  MAX_WORKSPACE_WINDOWS,
  parsePersistedWindows,
  sanitizePersistedWorkspace,
  splitHiddenWindows,
} from "../hooks/workspace-persistence";
import { COMMAND_TOOL_TYPES } from "../workspaceCommands";
import {
  INTERFACE_HIDDEN_WINDOW_TYPES,
  isFigmaSetupOffered,
  isMemoryInterfaceOffered,
  isWindowTypeOffered,
} from "./interfaceOffer";
import type { AppWindow } from "./types";
import { WIN_TYPES, type WindowType } from "./WindowsRegistry";

const HIDDEN: readonly WindowType[] = [
  "memoria",
  "promptEnhancer",
  "quality",
  "qiRun",
  "figma",
  "figmaView",
  "figmaJson",
  "figmaImage",
];

function workspace(): {
  readonly api: ReturnType<typeof makeMutations>;
  readonly wins: () => readonly AppWindow[];
} {
  let wins: AppWindow[] | null = [];
  const setWins: Dispatch<SetStateAction<AppWindow[] | null>> = (fn) => {
    wins = typeof fn === "function" ? fn(wins) : fn;
  };
  const api = makeMutations({
    windowCapacity: () => MAX_WORKSPACE_WINDOWS,
    setWins,
    zc: { current: 0 },
    winsRef: {
      get current(): AppWindow[] {
        return wins ?? [];
      },
    },
    worldVP: () => ({ x: 0, y: 0, w: 1200, h: 900 }),
  });
  return { api, wins: () => wins ?? [] };
}

function persistedWindow(type: WindowType, id: string = type): AppWindow {
  return { id, type, x: 10, y: 10, w: 400, h: 300, z: 1, cfg: {}, max: false };
}

describe("interface offer — hidden surfaces (#4846)", () => {
  it("hides exactly the MemoriaViva, Prompt Enhancer, Quality Intelligence and Figma Snapshot window types", () => {
    expect([...INTERFACE_HIDDEN_WINDOW_TYPES].sort()).toEqual([...HIDDEN].sort());
    expect(isFigmaSetupOffered()).toBe(false);
    expect(isMemoryInterfaceOffered()).toBe(false);
    expect(isWindowTypeOffered("chat")).toBe(true);
  });

  it.each(HIDDEN)("opens no %s window through the workspace add path", (type) => {
    const { api, wins } = workspace();
    expect(api.add(type, type === "qiRun" ? { runId: "run-1" } : undefined)).toBeNull();
    expect(wins()).toHaveLength(0);
  });

  it.each(HIDDEN)("opens no %s window through the tool toggle path", (type) => {
    const { api, wins } = workspace();
    expect(api.toggleTool(type)).toBe("blocked");
    api.setToolOpen(type, true);
    expect(wins()).toHaveLength(0);
  });

  it("still opens an offered tool through the same paths (positive control)", () => {
    const { api, wins } = workspace();
    expect(api.toggleTool("governedGit")).toBe("open");
    expect(api.add("chat")).not.toBeNull();
    expect(wins().map((win) => win.type)).toEqual(["governedGit", "chat"]);
  });

  it("shows no hidden window or link of a restored or synced layout, and keeps them", () => {
    const files = persistedWindow("files");
    const restored = sanitizePersistedWorkspace(
      [files, ...HIDDEN.map((type) => persistedWindow(type))],
      [{ id: "files-quality", a: "files", b: "quality" }],
    );
    const { shown, hidden } = splitHiddenWindows(restored);
    expect(shown.wins.map((win) => win.type)).toEqual(["files"]);
    expect(shown.conns).toEqual([]);
    // The Prompt Enhancer is transient: no layout ever stored it.
    expect(hidden.wins.map((win) => win.type)).toEqual(
      HIDDEN.filter((type) => type !== "promptEnhancer"),
    );
    expect(hidden.conns.map((conn) => conn.id)).toEqual(["files-quality"]);
  });

  it("pastes no hidden window from the workspace clipboard", () => {
    const paste = (type: WindowType): readonly string[] | undefined =>
      duplicateWorkspaceClipboardWindows({
        windowCapacity: MAX_WORKSPACE_WINDOWS,
        wins: [],
        payload: JSON.stringify({
          kind: "keiko.workspace.windows",
          version: 1,
          windows: [{ type, x: 0, y: 0, w: 320, h: 360, cfg: {} }],
        }),
        viewport: { x: 0, y: 0, w: 800, h: 600 },
        zStart: 1,
        nowMs: 1_000,
        pasteOffsetPx: 32,
      })?.wins.map((win) => win.type);
    expect(paste("figmaView")).toBeUndefined();
    expect(paste("figmaJson")).toBeUndefined();
    expect(paste("files")).toEqual(["files"]);
  });

  it("lists no hidden window type as a palette tool", () => {
    for (const type of HIDDEN) expect(COMMAND_TOOL_TYPES).not.toContain(type);
    expect(COMMAND_TOOL_TYPES).toContain("governedGit");
  });
});

const RETIRED = [
  "terminal",
  "runtime",
  "review",
  "project",
  "plugins",
  "browser",
  "commands",
  "containerStatus",
  "governedMerge",
  "automations",
  "mobile",
  "notifications",
  "resources",
];

describe("retired window types (#4876, FU-1220-02.1)", () => {
  const files = persistedWindow("files");
  const stale = RETIRED.map((type) => ({ ...files, type, id: type }));

  it("has no product registration or command palette entry", () => {
    for (const type of RETIRED) {
      expect(Object.hasOwn(WIN_TYPES, type), type).toBe(false);
      expect(COMMAND_TOOL_TYPES, type).not.toContain(type);
    }
  });

  it("silently restores the valid windows from a saved layout", () => {
    expect(parsePersistedWindows(JSON.stringify([files, ...stale]))?.map((win) => win.id)).toEqual([
      "files",
    ]);
  });

  it("writes back the valid windows and their connections without retired entries", () => {
    const chat = persistedWindow("chat");
    const valid = { id: "files-chat", a: files.id, b: chat.id };
    const workspace = sanitizePersistedWorkspace(
      [files, chat, ...stale],
      [valid, ...stale.map(({ id }) => ({ id: `chat-${id}`, a: chat.id, b: id }))],
    );
    expect(workspace.wins.map((win) => win.id)).toEqual(["files", "chat"]);
    expect(workspace.conns).toEqual([valid]);
  });

  it("duplicates the valid windows from a mixed clipboard saved in a previous version", () => {
    const result = duplicateWorkspaceClipboardWindows({
      windowCapacity: MAX_WORKSPACE_WINDOWS,
      wins: [],
      payload: JSON.stringify({
        kind: "keiko.workspace.windows",
        version: 1,
        windows: [files, ...stale].map(({ type, x, y, w, h, cfg }) => ({ type, x, y, w, h, cfg })),
      }),
      viewport: { x: 0, y: 0, w: 800, h: 600 },
      zStart: 1,
      nowMs: 1_000,
      pasteOffsetPx: 32,
    });
    expect(result?.wins.map((win) => win.type)).toEqual(["files"]);
  });
});
