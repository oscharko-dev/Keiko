import { describe, expect, it } from "vitest";
import {
  connectionBadgeAriaLabel,
  resolveConnections,
  resolveConnectionsCached,
  shouldRenderConnectionBadge,
  type ResolvedConn,
} from "./ConnectionsLayer";
import type { AppWindow, Connection } from "./types";
import { groundingIntensity } from "./chatWindowActivity";
import { connPath } from "./connectionUtils";

function appWindow(patch: Partial<AppWindow> & Pick<AppWindow, "id" | "type">): AppWindow {
  return {
    x: 0,
    y: 0,
    w: 320,
    h: 260,
    z: 1,
    cfg: {},
    max: false,
    ...patch,
  };
}

function resolvedConn(patch: Partial<ResolvedConn> = {}): ResolvedConn {
  return {
    c: { id: "conn-1", a: "files-1", b: "chat-1" },
    d: "M0,0 C0,0 0,0 0,0",
    mid: { x: 250, y: 120 },
    label: "uses docs/",
    dataChannel: true,
    chatWindowId: "chat-1",
    ...patch,
  };
}

describe("shouldRenderConnectionBadge", () => {
  it("hides the relationship hint when it would overlap either connected window", () => {
    const files = appWindow({ id: "files-1", type: "files", x: 0, y: 0, w: 220, h: 240 });
    const chat = appWindow({ id: "chat-1", type: "chat", x: 280, y: 0, w: 220, h: 240 });

    expect(shouldRenderConnectionBadge(resolvedConn(), [files, chat])).toBe(false);
  });

  it("keeps the relationship hint visible when the connected windows leave enough gap", () => {
    const files = appWindow({ id: "files-1", type: "files", x: 0, y: 0, w: 180, h: 240 });
    const chat = appWindow({ id: "chat-1", type: "chat", x: 430, y: 0, w: 180, h: 240 });

    expect(
      shouldRenderConnectionBadge(resolvedConn({ mid: { x: 305, y: 120 } }), [files, chat]),
    ).toBe(true);
  });
});

describe("resolveConnectionsCached (GEN-PERF-WORKSPACE-006)", () => {
  const conn = (id: string, a: string, b: string): Connection => ({ id, a, b });

  it("preserves ResolvedConn identity for edges whose endpoints did not change", () => {
    const cache: Parameters<typeof resolveConnectionsCached>[0] = new Map();
    const files = appWindow({ id: "files-1", type: "files" });
    const chat = appWindow({ id: "chat-1", type: "chat", x: 500 });
    const agents = appWindow({ id: "agents-1", type: "agents", y: 500 });
    const conns = [conn("c-1", "files-1", "chat-1"), conn("c-2", "agents-1", "chat-1")];

    const first = resolveConnectionsCached(cache, [files, chat, agents], conns);
    // A drag frame: only files-1 gets a new object (same values elsewhere).
    const movedFiles = { ...files, x: 40, y: 12 };
    const second = resolveConnectionsCached(cache, [movedFiles, chat, agents], conns);

    expect(second[0]).not.toBe(first[0]); // touched edge re-resolved
    expect(second[1]).toBe(first[1]); // untouched edge keeps identity
    expect(second[0]?.d).not.toBe(first[0]?.d);
  });

  it("re-resolves when the Connection object itself changes", () => {
    const cache: Parameters<typeof resolveConnectionsCached>[0] = new Map();
    const files = appWindow({ id: "files-1", type: "files" });
    const chat = appWindow({ id: "chat-1", type: "chat", x: 500 });
    const c1 = conn("c-1", "files-1", "chat-1");

    const first = resolveConnectionsCached(cache, [files, chat], [c1]);
    const second = resolveConnectionsCached(cache, [files, chat], [{ ...c1 }]);
    expect(second[0]).not.toBe(first[0]);
  });

  it("matches the uncached resolve and sweeps removed connections", () => {
    const cache: Parameters<typeof resolveConnectionsCached>[0] = new Map();
    const files = appWindow({ id: "files-1", type: "files" });
    const chat = appWindow({ id: "chat-1", type: "chat", x: 500 });
    const agents = appWindow({ id: "agents-1", type: "agents", y: 500 });
    const wins = [files, chat, agents];
    const conns = [
      conn("c-1", "files-1", "chat-1"),
      conn("c-2", "agents-1", "chat-1"),
      conn("c-orphan", "gone-1", "chat-1"),
    ];

    expect(resolveConnectionsCached(cache, wins, conns)).toEqual(resolveConnections(wins, conns));
    expect(cache.size).toBe(2); // orphan never cached

    const pruned = [conn("c-2", "agents-1", "chat-1")];
    resolveConnectionsCached(cache, wins, pruned);
    expect(cache.size).toBe(1); // c-1 swept once its connection is gone
  });
});

describe("connectionBadgeAriaLabel", () => {
  it("names the in-progress data exchange when the connection is active and unarmed", () => {
    expect(
      connectionBadgeAriaLabel(resolvedConn({ label: "uses docs/" }), true, false, "heavy"),
    ).toBe("uses docs/ — heavy data exchange in progress. Activate to remove connection.");
  });

  it("prefers the armed confirmation label over the active label when both are true", () => {
    expect(
      connectionBadgeAriaLabel(resolvedConn({ label: "uses docs/" }), true, true, "heavy"),
    ).toBe("Confirm removal of connection: uses docs/. Activate again to remove.");
  });

  it("prefers the armed confirmation label even when the connection is inactive", () => {
    expect(
      connectionBadgeAriaLabel(resolvedConn({ label: "uses docs/" }), false, true, "light"),
    ).toBe("Confirm removal of connection: uses docs/. Activate again to remove.");
  });

  it("names the plain removal action when the connection is inactive and unarmed", () => {
    expect(
      connectionBadgeAriaLabel(resolvedConn({ label: "uses docs/" }), false, false, "light"),
    ).toBe("Remove connection: uses docs/");
  });
});

describe("groundingIntensity", () => {
  it("classifies folder traffic by both file count and excerpt bytes", () => {
    expect(
      groundingIntensity({
        groundingKind: "connected-context",
        contextPack: { usage: { filesRead: 1, excerptBytes: 512 } },
      }),
    ).toBe("light");
    expect(
      groundingIntensity({
        groundingKind: "connected-context",
        contextPack: { usage: { filesRead: 4, excerptBytes: 512 } },
      }),
    ).toBe("heavy");
    expect(
      groundingIntensity({
        groundingKind: "connected-context",
        contextPack: { usage: { filesRead: 1, excerptBytes: 8_192 } },
      }),
    ).toBe("heavy");
  });

  it("classifies hybrid and local-knowledge traffic by reference count", () => {
    expect(
      groundingIntensity({
        groundingKind: "hybrid",
        contextPack: {
          folder: { usage: { filesRead: 1, excerptBytes: 512 } },
          knowledge: { referencesUsed: 4 },
        },
      }),
    ).toBe("heavy");
    expect(
      groundingIntensity({
        groundingKind: "local-knowledge",
        contextPack: { referencesUsed: 1 },
      }),
    ).toBe("light");
    expect(
      groundingIntensity({
        groundingKind: "local-knowledge",
        contextPack: { referencesUsed: 4 },
      }),
    ).toBe("heavy");
  });
});

describe("canonical scope cache invalidation", () => {
  it("updates the badge from the registered canonical scope without window identity changes", () => {
    const cache: Parameters<typeof resolveConnectionsCached>[0] = new Map();
    const wins = [
      appWindow({ id: "files-1", type: "files", cfg: { root: "/repo" } }),
      appWindow({ id: "chat-1", type: "chat" }),
    ];
    const conns = [{ id: "c", a: "files-1", b: "chat-1", boundRoot: "/repo" }];
    const folder = {
      kind: "directory" as const,
      root: "/repo",
      relativePaths: ["src"],
      connectedAtMs: 1,
    };
    const file = { ...folder, kind: "files" as const, relativePaths: ["src/validation.ts"] };
    const first = resolveConnectionsCached(cache, wins, conns, {
      runtimes: new Map([
        ["chat-1", { conversationId: "chat-a", projectPath: "/repo", connectedScopes: [folder] }],
      ]),
    });
    const second = resolveConnectionsCached(cache, wins, conns, {
      runtimes: new Map([
        ["chat-1", { conversationId: "chat-a", projectPath: "/repo", connectedScopes: [file] }],
      ]),
    });
    expect(first[0]?.label).toBe("uses src/");
    expect(second[0]?.label).toBe("uses validation.ts");
    expect(second[0]).not.toBe(first[0]);
  });
});

// The line carries data from the source to Keiko, so its path starts at the source however the
// person drew the connection and wherever the two windows stand.
describe("data-channel path direction", () => {
  const conn = (id: string, a: string, b: string): Connection => ({ id, a, b });
  const places = [
    ["source left of the chat", { x: 0, y: 0 }, { x: 900, y: 40 }],
    ["source right of the chat", { x: 900, y: 40 }, { x: 0, y: 0 }],
    ["source above the chat", { x: 40, y: 0 }, { x: 0, y: 900 }],
    ["source below the chat", { x: 0, y: 900 }, { x: 40, y: 0 }],
  ] as const;

  it.each(places)(
    "starts at the %s for both ways of drawing, chat and Workbench",
    (_name, from, to) => {
      for (const [sourceType, sinkType] of [
        ["connector", "chat"],
        ["files", "chat"],
        ["connector", "coding"],
      ] as const) {
        const source = appWindow({ id: "source-1", type: sourceType, ...from });
        const chat = appWindow({ id: "chat-1", type: sinkType, ...to });
        const wins = [source, chat];
        const [drawnFromSource] = resolveConnections(wins, [conn("c-1", source.id, chat.id)]);
        const [drawnFromChat] = resolveConnections(wins, [conn("c-1", chat.id, source.id)]);
        const expected = connPath(source, chat).d;
        expect(drawnFromSource?.d).toBe(expected);
        expect(drawnFromChat?.d).toBe(expected);
      }
    },
  );
});
