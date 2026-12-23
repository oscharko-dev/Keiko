import { describe, expect, it, vi } from "vitest";
import type { MutableRefObject, SetStateAction } from "react";
import { DEFAULT_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { AppWindow } from "../windows/types";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import { codingWorkbenchWindowId } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { makeMutations, reachedWindowTypeLimit } from "./workspaceActions";
import {
  codingWindowSlot,
  lowestFreeWorkbenchSlot,
  NEW_WORKBENCH_CFG_KEY,
  opensNewWorkbench,
} from "./codingWorkbenchSlots";
import { MAX_WORKSPACE_WINDOWS } from "./workspace-persistence";

const viewport = { x: 0, y: 0, w: 1200, h: 800 };

function win(type: AppWindow["type"], id: string, cfg: AppWindow["cfg"] = {}): AppWindow {
  return { id, type, x: 0, y: 0, w: 10, h: 10, z: 1, cfg, max: false };
}

function chats(count: number): AppWindow[] {
  return Array.from({ length: count }, (_, index) =>
    win("chat", `chat-${String(index)}`, { chatId: `c${String(index)}` }),
  );
}

function harness(
  initial: AppWindow[],
  limit?: number,
): {
  readonly wins: () => AppWindow[];
  readonly onWindowTypeLimitReached: ReturnType<typeof vi.fn>;
  readonly onWindowLimitReached: ReturnType<typeof vi.fn>;
  readonly mutations: ReturnType<typeof makeMutations>;
} {
  let wins: AppWindow[] | null = initial;
  const winsRef: MutableRefObject<AppWindow[]> = { current: initial };
  const onWindowTypeLimitReached = vi.fn();
  const onWindowLimitReached = vi.fn();
  const mutations = makeMutations({
    windowCapacity: () => MAX_WORKSPACE_WINDOWS,
    setWins: (update: SetStateAction<AppWindow[] | null>) => {
      wins = typeof update === "function" ? update(wins) : update;
      winsRef.current = wins ?? [];
    },
    zc: { current: 10 },
    worldVP: () => viewport,
    winsRef,
    onWindowLimitReached,
    onWindowTypeLimitReached,
    ...(limit === undefined ? {} : { parallelSessionLimit: (): number => limit }),
  });
  return {
    wins: (): AppWindow[] => wins ?? [],
    onWindowTypeLimitReached,
    onWindowLimitReached,
    mutations,
  };
}

describe("parallel-session limit for Chat and Coding Workbench windows", () => {
  it("marks exactly Chat and the Coding Workbench as limited among the window types", () => {
    const limited = Object.entries(WIN_TYPES)
      .filter(([, def]) => def.parallelLimited === true)
      .map(([type]) => type);
    expect(limited.sort()).toEqual(["chat", "coding"]);
  });

  it("opens new chats up to the default limit of five", () => {
    const h = harness(chats(DEFAULT_PARALLEL_SESSION_LIMIT - 1));
    expect(h.mutations.add("chat")).not.toBeNull();
    expect(h.wins().filter((w) => w.type === "chat")).toHaveLength(DEFAULT_PARALLEL_SESSION_LIMIT);
    expect(h.onWindowTypeLimitReached).not.toHaveBeenCalled();
  });

  it("refuses a sixth chat, keeps the list unchanged and reports the request once", () => {
    const initial = chats(DEFAULT_PARALLEL_SESSION_LIMIT);
    const h = harness(initial);
    const cfg = { newChatRequestId: "n1" };

    expect(h.mutations.add("chat", cfg)).toBeNull();

    expect(h.wins()).toBe(initial);
    expect(h.onWindowTypeLimitReached).toHaveBeenCalledExactlyOnceWith(
      "chat",
      DEFAULT_PARALLEL_SESSION_LIMIT,
      cfg,
    );
    expect(h.onWindowLimitReached).not.toHaveBeenCalled();
  });

  it("still focuses a chat that is already open when the limit is reached", () => {
    const h = harness(chats(DEFAULT_PARALLEL_SESSION_LIMIT));
    expect(h.mutations.add("chat", { chatId: "c2" })).toBe("chat-2");
    expect(h.onWindowTypeLimitReached).not.toHaveBeenCalled();
  });

  it("follows the configured limit instead of the default", () => {
    const h = harness(chats(2), 2);
    expect(h.mutations.add("chat")).toBeNull();
    expect(h.onWindowTypeLimitReached).toHaveBeenCalledExactlyOnceWith("chat", 2, undefined);

    const wider = harness(chats(DEFAULT_PARALLEL_SESSION_LIMIT), 7);
    expect(wider.mutations.add("chat")).not.toBeNull();
  });

  it("does not count other window types against the limit", () => {
    const h = harness([...chats(DEFAULT_PARALLEL_SESSION_LIMIT), win("files", "files-1")]);
    expect(reachedWindowTypeLimit(h.wins(), "files", DEFAULT_PARALLEL_SESSION_LIMIT)).toBeNull();
    expect(h.mutations.add("files")).not.toBeNull();
    expect(h.onWindowTypeLimitReached).not.toHaveBeenCalled();
  });

  it("reports the limit only while it is reached", () => {
    expect(reachedWindowTypeLimit(chats(4), "chat", 5)).toBeNull();
    expect(reachedWindowTypeLimit(chats(5), "chat", 5)).toBe(5);
    expect(reachedWindowTypeLimit(chats(6), "chat", 5)).toBe(5);
    expect(reachedWindowTypeLimit([], "chat", 1)).toBeNull();
  });
});

describe("parallel Coding Workbenches", () => {
  const another = { [NEW_WORKBENCH_CFG_KEY]: true };

  function workbenches(slots: readonly number[]): AppWindow[] {
    return slots.map((slot, index) => ({
      ...win("coding", codingWorkbenchWindowId(slot), slot === 0 ? {} : { workbenchSlot: slot }),
      z: index + 1,
    }));
  }

  it("opens the first Workbench as slot 0 with its historic window id", () => {
    const h = harness([]);
    expect(h.mutations.add("coding")).toBe("coding");
    expect(h.wins()[0]?.cfg["workbenchSlot"]).toBe(0);
  });

  it("focuses the Workbench in front for a plain open instead of opening another", () => {
    const h = harness(workbenches([0, 2]));
    expect(h.mutations.add("coding", { historySelection: "t1" })).toBe("coding-slot-2");
    expect(h.wins()).toHaveLength(2);
    expect(h.wins().find((w) => w.id === "coding-slot-2")?.cfg["historySelection"]).toBe("t1");
  });

  it("opens a further Workbench in the lowest free slot and drops the request marker", () => {
    const h = harness(workbenches([0, 2]));
    expect(h.mutations.add("coding", another)).toBe("coding-slot-1");
    const opened = h.wins().find((w) => w.id === "coding-slot-1");
    // Only a window created here may say that its record of where it worked is complete (#4931).
    expect(opened?.cfg).toEqual({
      workbenchSlot: 1,
      workPlacesRecorded: true,
      openWorkRoots: [],
      followedWorktreeRoots: [],
    });
    expect(lowestFreeWorkbenchSlot(h.wins(), 5)).toBe(3);
  });

  it("treats a window from before slots as slot 0", () => {
    expect(codingWindowSlot(win("coding", "coding"))).toBe(0);
    expect(codingWindowSlot(win("coding", "x", { workbenchSlot: 99 }))).toBe(0);
    expect(codingWindowSlot(win("coding", "x", { workbenchSlot: 1.5 }))).toBe(0);
    expect(codingWindowSlot(win("coding", "x", { workbenchSlot: 4 }))).toBe(4);
  });

  it("refuses a sixth Workbench and reports the Coding Workbench limit once", () => {
    const initial = workbenches([0, 1, 2, 3, 4]);
    const h = harness(initial);
    expect(h.mutations.add("coding", another)).toBeNull();
    expect(h.wins()).toBe(initial);
    expect(h.onWindowTypeLimitReached).toHaveBeenCalledExactlyOnceWith(
      "coding",
      DEFAULT_PARALLEL_SESSION_LIMIT,
      another,
    );
    expect(lowestFreeWorkbenchSlot(initial, DEFAULT_PARALLEL_SESSION_LIMIT)).toBeNull();
  });

  it("follows a configured limit of one: the only Workbench is focused, never doubled", () => {
    const h = harness(workbenches([0]), 1);
    expect(h.mutations.add("coding")).toBe("coding");
    expect(h.mutations.add("coding", another)).toBeNull();
    expect(h.onWindowTypeLimitReached).toHaveBeenCalledExactlyOnceWith("coding", 1, another);
  });

  it("asks for a further Workbench only with the explicit marker on the coding type", () => {
    expect(opensNewWorkbench("coding", another)).toBe(true);
    expect(opensNewWorkbench("coding", { newWorkbench: "yes" })).toBe(false);
    expect(opensNewWorkbench("coding", undefined)).toBe(false);
    expect(opensNewWorkbench("chat", another)).toBe(false);
  });
});
