import { describe, expect, it } from "vitest";
import type { AppWindow } from "../windows/types";
import {
  buildWorkspaceClipboardPayload,
  duplicateWorkspaceClipboardWindows,
} from "./workspaceClipboard";
import { MAX_WORKSPACE_WINDOWS } from "./workspace-persistence";

const viewport = { x: 0, y: 0, w: 800, h: 600 };

function win(type: AppWindow["type"], cfg: AppWindow["cfg"] = {}, id = `${type}-1`): AppWindow {
  return { id, type, x: 40, y: 50, w: 200, h: 140, z: 1, cfg, max: false, zoom: 1 };
}

function workspacePayload(windows: readonly Record<string, unknown>[]): string {
  return JSON.stringify({
    kind: "keiko.workspace.windows",
    version: 1,
    windows,
  });
}

describe("workspace clipboard duplication (Issue #2059)", () => {
  it("copies eligible layout descriptors without serializing config paths or secrets", () => {
    const built = buildWorkspaceClipboardPayload(
      [
        win("files", {
          resolvedRoot: "/repo",
          apiToken: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        }),
        { ...win("chat", { title: "Hidden" }, "chat-1"), minimized: true },
      ],
      ["files-1", "chat-1"],
    );

    expect(built.payload).not.toBeNull();
    expect(built.payload).not.toContain("/repo");
    expect(built.payload).not.toContain("ghp_");
    // Issue #2150 follow-up — the builder reports what it captured and skipped
    // so the caller can announce the outcome instead of silently no-oping.
    expect(built.capturedWindowIds).toEqual(["files-1"]);
    expect(built.skippedCount).toBe(1);
    const duplicated = duplicateWorkspaceClipboardWindows({
      windowCapacity: MAX_WORKSPACE_WINDOWS,
      wins: [],
      payload: built.payload ?? "",
      viewport,
      zStart: 10,
      nowMs: 1_000,
      pasteOffsetPx: 32,
    });

    expect(duplicated?.pastedWindowIds).toHaveLength(1);
    expect(duplicated?.wins[0]).toMatchObject({
      id: expect.stringMatching(/^files-copy-/u),
      type: "files",
      x: 72,
      y: 82,
      cfg: {},
    });
    expect(duplicated?.wins[0]?.cfg["apiToken"]).toBeUndefined();
  });

  it("pastes duplicated windows with fresh ids, offset geometry, and preserved stacking order", () => {
    const source = [
      { ...win("editor", { root: "/repo", file: "README.md" }, "editor-1"), x: 280, y: 90, z: 3 },
      { ...win("files", { resolvedRoot: "/repo" }, "files-1"), x: 40, y: 50, z: 9 },
    ];
    const built = buildWorkspaceClipboardPayload(source, ["editor-1", "files-1"]);
    const duplicated = duplicateWorkspaceClipboardWindows({
      windowCapacity: MAX_WORKSPACE_WINDOWS,
      wins: source,
      payload: built.payload ?? "",
      viewport,
      zStart: 20,
      nowMs: 2_000,
      pasteOffsetPx: 32,
    });

    expect(duplicated).not.toBeNull();
    expect(duplicated?.wins).toHaveLength(4);
    expect(duplicated?.pastedWindowIds).toHaveLength(2);
    expect(duplicated?.pastedWindowIds).not.toContain("files-1");
    expect(duplicated?.wins[2]).toMatchObject({ type: "editor", x: 312, y: 122, z: 21 });
    expect(duplicated?.wins[3]).toMatchObject({ type: "files", x: 72, y: 82, z: 22 });
    expect(duplicated?.nextZ).toBe(22);
  });

  it("pastes only the windows that fit inside the workspace-wide limit", () => {
    const existing = Array.from({ length: MAX_WORKSPACE_WINDOWS - 1 }, (_, index) =>
      win("files", {}, `files-${String(index)}`),
    );
    const built = buildWorkspaceClipboardPayload(
      [win("files", {}, "copy-a"), win("editor", {}, "copy-b")],
      ["copy-a", "copy-b"],
    );
    const duplicated = duplicateWorkspaceClipboardWindows({
      windowCapacity: MAX_WORKSPACE_WINDOWS,
      wins: existing,
      payload: built.payload ?? "",
      viewport,
      zStart: MAX_WORKSPACE_WINDOWS,
      nowMs: 2_500,
      pasteOffsetPx: 32,
    });

    expect(duplicated?.wins).toHaveLength(MAX_WORKSPACE_WINDOWS);
    expect(duplicated?.pastedWindowIds).toHaveLength(1);
    expect(duplicated?.limitReached).toBe(true);
  });

  it("skips singleton and keyed windows that the workspace normally dedupes", () => {
    const built = buildWorkspaceClipboardPayload(
      [
        win("chat", { chatId: "chat-1", title: "Hidden" }, "chat-1"),
        win("qiRun", { runId: "run-1" }, "run-1"),
        win("files", { resolvedRoot: "/repo" }, "files-1"),
      ],
      ["chat-1", "run-1", "files-1"],
    );

    expect(built.capturedWindowIds).toEqual(["files-1"]);
    expect(built.skippedCount).toBe(2);
    const duplicated = duplicateWorkspaceClipboardWindows({
      windowCapacity: MAX_WORKSPACE_WINDOWS,
      wins: [],
      payload: built.payload ?? "",
      viewport,
      zStart: 10,
      nowMs: 4_000,
      pasteOffsetPx: 32,
    });

    expect(duplicated?.pastedWindowIds).toHaveLength(1);
    expect(duplicated?.wins[0]).toMatchObject({ type: "files", cfg: {} });
  });

  it("never pastes a Chat past the parallel-session limit and names the limit it hit", () => {
    const built = buildWorkspaceClipboardPayload([win("chat", {}, "chat-new")], ["chat-new"]);
    expect(built.capturedWindowIds).toEqual(["chat-new"]);
    const open = [win("chat", {}, "chat-a"), win("chat", {}, "chat-b")];
    const paste = (limit: number): ReturnType<typeof duplicateWorkspaceClipboardWindows> =>
      duplicateWorkspaceClipboardWindows({
        windowCapacity: MAX_WORKSPACE_WINDOWS,
        wins: open,
        payload: built.payload ?? "",
        viewport,
        zStart: 10,
        nowMs: 5_000,
        pasteOffsetPx: 32,
        parallelSessionLimit: limit,
      });

    const refused = paste(2);
    expect(refused?.pastedWindowIds).toEqual([]);
    expect(refused?.typeLimitReached).toBe("chat");
    expect(refused?.limitReached).toBe(true);

    const admitted = paste(3);
    expect(admitted?.pastedWindowIds).toHaveLength(1);
    expect(admitted?.typeLimitReached).toBeUndefined();
  });

  it("returns no payload for empty, stale, minimized, or maximized selections", () => {
    const wins = [
      { ...win("files", {}, "files-1"), minimized: true },
      { ...win("editor", {}, "editor-1"), max: true },
    ];

    expect(buildWorkspaceClipboardPayload(wins, [])).toEqual({
      payload: null,
      capturedWindowIds: [],
      skippedCount: 0,
      overflowCount: 0,
    });
    expect(buildWorkspaceClipboardPayload(wins, ["missing"])).toEqual({
      payload: null,
      capturedWindowIds: [],
      skippedCount: 0,
      overflowCount: 0,
    });
    // Both selected windows exist but are minimized/maximized: the skip count
    // carries the reason the clipboard stayed empty.
    expect(buildWorkspaceClipboardPayload(wins, ["files-1", "editor-1"])).toEqual({
      payload: null,
      capturedWindowIds: [],
      skippedCount: 2,
      overflowCount: 0,
    });
  });

  it("fails closed for malformed, foreign, or secret-bearing payloads", () => {
    const privilegedPayload = workspacePayload([
      {
        type: "files",
        x: 0,
        y: 0,
        w: 200,
        h: 140,
        cfg: { resolvedRoot: "/repo" },
      },
    ]);
    const prototypeTypePayload = workspacePayload([
      {
        type: "constructor",
        x: 0,
        y: 0,
        w: 200,
        h: 140,
        cfg: {},
      },
    ]);
    const singletonPayload = workspacePayload([
      {
        type: "chatHistory",
        x: 0,
        y: 0,
        w: 200,
        h: 140,
        cfg: {},
      },
    ]);

    expect(
      duplicateWorkspaceClipboardWindows({
        windowCapacity: MAX_WORKSPACE_WINDOWS,
        wins: [],
        payload: "not-json",
        viewport,
        zStart: 0,
        nowMs: 1,
        pasteOffsetPx: 32,
      }),
    ).toBeNull();
    expect(
      duplicateWorkspaceClipboardWindows({
        windowCapacity: MAX_WORKSPACE_WINDOWS,
        wins: [],
        payload: JSON.stringify({ kind: "foreign", version: 1, windows: [] }),
        viewport,
        zStart: 0,
        nowMs: 1,
        pasteOffsetPx: 32,
      }),
    ).toBeNull();
    for (const payload of [privilegedPayload, prototypeTypePayload, singletonPayload]) {
      expect(
        duplicateWorkspaceClipboardWindows({
          windowCapacity: MAX_WORKSPACE_WINDOWS,
          wins: [],
          payload,
          viewport,
          zStart: 0,
          nowMs: 1,
          pasteOffsetPx: 32,
        }),
      ).toBeNull();
    }
  });

  it("reports windows dropped by the clipboard cap as overflow, not as ineligible", () => {
    // The 32-window clipboard cap and genuine ineligibility are different
    // reasons and must not share a counter: every one of these windows IS
    // duplicable, so announcing them as "not duplicable" would be false.
    const wins = Array.from({ length: 40 }, (_unused, index) =>
      win("files", { resolvedRoot: "/repo" }, `files-${String(index)}`),
    );
    const built = buildWorkspaceClipboardPayload(
      wins,
      wins.map((w) => w.id),
    );

    expect(built.capturedWindowIds).toHaveLength(32);
    expect(built.skippedCount).toBe(0);
    expect(built.overflowCount).toBe(8);
  });

  it("allocates a suffix when a regenerated duplicate id collides", () => {
    const source = [win("files", {}, "files-1")];
    const built = buildWorkspaceClipboardPayload(source, ["files-1"]);
    const duplicated = duplicateWorkspaceClipboardWindows({
      windowCapacity: MAX_WORKSPACE_WINDOWS,
      wins: [win("files", {}, "files-copy-rs-0"), win("files", {}, "files-copy-rs-0-1")],
      payload: built.payload ?? "",
      viewport,
      zStart: 2,
      nowMs: 1_000,
      pasteOffsetPx: 32,
    });

    expect(duplicated?.pastedWindowIds).toEqual(["files-copy-rs-0-2"]);
    expect(duplicated?.wins[2]).toMatchObject({
      id: "files-copy-rs-0-2",
      x: 72,
      y: 82,
      z: 3,
    });
  });

  it("keeps pasted window title bars inside the workspace recovery bounds", () => {
    const source = [{ ...win("files", {}, "files-1"), x: 760, y: 580, w: 200, h: 140 }];
    const built = buildWorkspaceClipboardPayload(source, ["files-1"]);
    const duplicated = duplicateWorkspaceClipboardWindows({
      windowCapacity: MAX_WORKSPACE_WINDOWS,
      wins: source,
      payload: built.payload ?? "",
      viewport,
      zStart: 5,
      nowMs: 3_000,
      pasteOffsetPx: 128,
    });

    expect(duplicated?.wins[1]).toMatchObject({ x: 680, y: 562 });
  });
});
