import { describe, expect, it } from "vitest";
import type { AppWindow, Connection } from "../windows/types";
import { MAX_WORKSPACE_WINDOWS, sanitizePersistedWorkspace } from "./workspace-persistence";
import {
  NO_PARKED_WORKSPACE,
  distinctParkedWorkspace,
  mergeParkedWorkspace,
  parkOverLimit,
  pruneParkedConnections,
  reopenParked,
  splitParkedWorkspace,
  withoutParkedConnections,
  workspaceTeardownIndex,
  workspaceWindowCapacity,
} from "./workspaceParking";

function win(id: string, z: number, type: AppWindow["type"] = "chat", cfg = {}): AppWindow {
  return { id, type, x: 0, y: 0, w: 500, h: 360, z, cfg, max: false };
}

const conn = (id: string, a: string, b: string): Connection => ({ id, a, b });

describe("parked Chats", () => {
  it("round-trips through the persisted layout with their connections", () => {
    const parked = { wins: [win("chat-1", 1)], conns: [conn("c1", "files-1", "chat-1")] };
    const merged = mergeParkedWorkspace([win("chat-2", 2), win("files-1", 3, "files")], [], parked);
    const persisted = sanitizePersistedWorkspace(merged.wins, merged.conns);
    expect(persisted.wins.find((w) => w.id === "chat-1")?.parked).toBe(true);
    const split = splitParkedWorkspace(persisted);
    expect(split.open.wins.map((w) => w.id)).toEqual(["chat-2", "files-1"]);
    expect(split.open.conns).toEqual([]);
    expect(split.parked.wins).toEqual([win("chat-1", 1)]);
    expect(split.parked.conns.map((c) => c.id)).toEqual(["c1"]);
  });

  it("keeps the open window when a parked one has the same Chat", () => {
    const open = win("chat-open", 1, "chat", { chatId: "same" });
    const parked = { ...win("chat-parked", 9, "chat", { chatId: "same" }), parked: true };
    const persisted = sanitizePersistedWorkspace([parked, open], []);
    expect(persisted.wins.map((w) => w.id)).toEqual(["chat-open"]);
  });

  it("returns the same arrays when nothing is parked", () => {
    const wins = [win("chat-1", 1)];
    const conns: Connection[] = [];
    const merged = mergeParkedWorkspace(wins, conns, NO_PARKED_WORKSPACE);
    expect(merged.wins).toBe(wins);
    expect(merged.conns).toBe(conns);
  });

  it("parks the oldest Chats over the limit, never a Workbench, with their connections", () => {
    const wins = [win("chat-1", 1), win("chat-2", 2), win("coding-1", 3, "coding")];
    const change = parkOverLimit(wins, [conn("c1", "chat-1", "chat-2")], NO_PARKED_WORKSPACE, 1);
    expect([...(change?.parkedIds ?? [])]).toEqual(["chat-1"]);
    expect(change?.parked.conns.map((c) => c.id)).toEqual(["c1"]);
    expect(change?.typeLimitReached).toBe("chat");
    expect(parkOverLimit(wins, [], NO_PARKED_WORKSPACE, 2)).toBeNull();
  });

  it("reopens the most recent parked Chats up to the limit and keeps the rest", () => {
    const parked = {
      wins: [win("chat-1", 1), win("chat-2", 5)],
      conns: [conn("c1", "chat-1", "files-1"), conn("c2", "chat-2", "files-1")],
    };
    const change = reopenParked([win("files-1", 3, "files")], parked, 1);
    expect(change?.reopened.wins.map((w) => w.id)).toEqual(["chat-2"]);
    expect(change?.reopened.conns.map((c) => c.id)).toEqual(["c2"]);
    expect(change?.parked.wins.map((w) => w.id)).toEqual(["chat-1"]);
    expect(change?.parked.conns.map((c) => c.id)).toEqual(["c1"]);
    expect(reopenParked([win("chat-9", 9)], parked, 1)).toBeNull();
  });

  it("drops a parked Chat whose Chat is open again", () => {
    const parked = { wins: [win("chat-1", 1, "chat", { chatId: "same" })], conns: [] };
    const change = reopenParked([win("chat-2", 2, "chat", { chatId: "same" })], parked, 1);
    expect(change?.reopened.wins).toEqual([]);
    expect(change?.parked.wins).toEqual([]);
  });

  it("gives every parked Chat a place of the layout's window cap", () => {
    expect(workspaceWindowCapacity(NO_PARKED_WORKSPACE)).toBe(MAX_WORKSPACE_WINDOWS);
    const parked = { wins: [win("chat-1", 1), win("chat-2", 2)], conns: [] };
    expect(workspaceWindowCapacity(parked)).toBe(MAX_WORKSPACE_WINDOWS - 2);
  });

  it("indexes parked Chats and their connections for teardown, once per connection", () => {
    const files = win("files-1", 3, "files");
    const open = new Map([[files.id, files]]);
    const openConns = new Map([["files-1", [conn("c0", "files-1", "chat-9")]]]);
    const parked = { wins: [win("chat-1", 1)], conns: [conn("c1", "files-1", "chat-1")] };
    const index = workspaceTeardownIndex(open, openConns, parked);
    expect([...index.winsById.keys()].sort()).toEqual(["chat-1", "files-1"]);
    expect(index.connsByEndpoint.get("files-1")?.map((c) => c.id)).toEqual(["c0", "c1"]);
    expect(index.connsByEndpoint.get("chat-1")?.map((c) => c.id)).toEqual(["c1"]);
    expect(openConns.get("files-1")).toHaveLength(1);
    expect(workspaceTeardownIndex(open, openConns, NO_PARKED_WORKSPACE).winsById).toBe(open);
  });

  it("drops a parked edge whose open peer left the canvas, so a same-id window never inherits it", () => {
    const parked = { wins: [win("chat-1", 1)], conns: [conn("c1", "files-1", "chat-1")] };
    const stillOpen = [win("chat-2", 2), win("files-1", 3, "files")];
    expect(pruneParkedConnections(parked, stillOpen)).toBe(parked);
    const pruned = pruneParkedConnections(parked, [win("chat-2", 2)]);
    expect(pruned).toEqual({ wins: parked.wins, conns: [] });
    // A later Files window that takes the same id gets no edge when the Chat reopens.
    const change = reopenParked([win("files-1", 4, "files")], pruned, 1);
    expect(change?.reopened).toEqual({ wins: [win("chat-1", 1)], conns: [] });
  });

  it("drops only acknowledged connections from the parked list", () => {
    const parked = {
      wins: [win("chat-1", 1)],
      conns: [conn("c1", "files-1", "chat-1"), conn("c2", "files-2", "chat-1")],
    };
    expect(withoutParkedConnections(parked, new Set(["c9"]))).toBe(parked);
    expect(withoutParkedConnections(parked, new Set(["c1"])).conns.map((c) => c.id)).toEqual([
      "c2",
    ]);
  });

  // A new window's id comes from the open canvas alone, so it can take a parked Chat's id. Every
  // place where open and parked meet (persistence, reopening, teardown, pruning) must keep both.
  describe("a parked Chat whose id an open window of another Chat took", () => {
    const open = [win("chat-x", 5, "chat", { chatId: "new" }), win("files-1", 6, "files")];
    const parked = {
      wins: [win("chat-x", 1, "chat", { chatId: "old" })],
      conns: [conn("files-1~chat-x", "files-1", "chat-x")],
    };

    it("moves to a free id with its connections", () => {
      const distinct = distinctParkedWorkspace(open, parked);
      expect(distinct.wins).toEqual([win("chat-x-p1", 1, "chat", { chatId: "old" })]);
      expect(distinct.conns).toEqual([conn("files-1~chat-x-p1", "files-1", "chat-x-p1")]);
      expect(distinctParkedWorkspace([], parked)).toBe(parked);
    });

    it("survives the persisted layout next to the open window", () => {
      const merged = mergeParkedWorkspace(open, [], parked);
      const persisted = sanitizePersistedWorkspace(merged.wins, merged.conns);
      expect(persisted.wins.map((w) => [w.id, w.cfg["chatId"], w.parked === true])).toEqual([
        ["chat-x", "new", false],
        ["files-1", undefined, false],
        ["chat-x-p1", "old", true],
      ]);
      expect(persisted.conns.map((c) => c.id)).toEqual(["files-1~chat-x-p1"]);
    });

    it("is reopened, not dropped as open again", () => {
      const change = reopenParked(open, parked, 5);
      expect(change?.reopened.wins.map((w) => w.id)).toEqual(["chat-x-p1"]);
      expect(change?.reopened.conns.map((c) => c.id)).toEqual(["files-1~chat-x-p1"]);
      expect(change?.parked).toEqual(NO_PARKED_WORKSPACE);
    });

    it("keeps its new id while the limit holds it parked", () => {
      const change = reopenParked([...open, win("chat-y", 7)], parked, 2);
      expect(change?.reopened).toEqual(NO_PARKED_WORKSPACE);
      expect(change?.parked.wins.map((w) => w.id)).toEqual(["chat-x-p1"]);
    });

    it("is torn down under its own id, never as the open window", () => {
      const index = workspaceTeardownIndex(new Map(open.map((w) => [w.id, w])), new Map(), parked);
      expect(index.winsById.get("chat-x")?.cfg["chatId"]).toBe("new");
      expect(index.winsById.get("chat-x-p1")?.cfg["chatId"]).toBe("old");
      expect(index.connsByEndpoint.get("chat-x")).toBeUndefined();
      expect(index.connsByEndpoint.get("files-1")?.map((c) => c.b)).toEqual(["chat-x-p1"]);
    });

    it("keeps its edge when pruning, under the new id", () => {
      expect(pruneParkedConnections(parked, open).conns.map((c) => c.id)).toEqual([
        "files-1~chat-x-p1",
      ]);
    });
  });
});
