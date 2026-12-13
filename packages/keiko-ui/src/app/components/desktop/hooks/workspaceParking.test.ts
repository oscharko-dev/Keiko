import { describe, expect, it } from "vitest";
import type { AppWindow, Connection } from "../windows/types";
import { sanitizePersistedWorkspace } from "./workspace-persistence";
import {
  NO_PARKED_WORKSPACE,
  mergeParkedWorkspace,
  parkOverLimit,
  reopenParked,
  splitParkedWorkspace,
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
});
