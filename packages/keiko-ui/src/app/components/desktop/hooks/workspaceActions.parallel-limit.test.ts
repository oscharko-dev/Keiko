import { describe, expect, it, vi } from "vitest";
import type { MutableRefObject, SetStateAction } from "react";
import { DEFAULT_PARALLEL_SESSION_LIMIT } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { AppWindow } from "../windows/types";
import { WIN_TYPES } from "../windows/WindowsRegistry";
import { makeMutations, reachedWindowTypeLimit } from "./workspaceActions";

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
  it("marks exactly Chat as limited among the window types", () => {
    const limited = Object.entries(WIN_TYPES)
      .filter(([, def]) => def.parallelLimited === true)
      .map(([type]) => type);
    expect(limited).toEqual(["chat"]);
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
