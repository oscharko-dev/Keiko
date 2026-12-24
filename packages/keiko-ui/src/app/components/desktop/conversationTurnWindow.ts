"use client";

import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import type { ChatMessage } from "@/lib/types";

const CHAT_TURN_WINDOW_THRESHOLD = 120;
const CHAT_TURN_WINDOW_SIZE = 80;
const CHAT_TURN_WINDOW_OVERSCAN = 8;
export const CHAT_TURN_ESTIMATED_BLOCK_SIZE_PX = 132;

export interface ConversationTurn {
  readonly id: string;
  readonly user: ChatMessage | null;
  readonly responses: readonly ChatMessage[];
}

/** The rendered part of a long transcript; the turns around it are held by two spacers. */
export interface ConversationTurnWindow {
  readonly turns: readonly ConversationTurn[];
  readonly beforeCount: number;
  readonly afterCount: number;
}

/** The turns the reader has scrolled to, by identity: an earlier page shifts every index. */
export interface RevealedTurns {
  readonly firstId?: string;
  readonly lastId?: string;
}

function turnContainsMessage(turn: ConversationTurn, messageId: string): boolean {
  if (turn.user?.id === messageId) return true;
  return turn.responses.some((response) => response.id === messageId);
}

/** By message: an answer that began a page joins its question's turn once that page is loaded. */
function turnIndex(turns: readonly ConversationTurn[], messageId: string | undefined): number {
  return messageId === undefined
    ? -1
    : turns.findIndex((turn) => turnContainsMessage(turn, messageId));
}

function windowStart(turns: readonly ConversationTurn[], focusedMessageId: string | null): number {
  const newest = Math.max(0, turns.length - CHAT_TURN_WINDOW_SIZE);
  const focused = turnIndex(turns, focusedMessageId ?? undefined);
  return focused >= 0 && focused < newest
    ? Math.max(0, focused - CHAT_TURN_WINDOW_OVERSCAN)
    : newest;
}

/**
 * The newest turns, or those around the question the reader jumped to, widened by everything the
 * reader has revealed since. What the reader revealed therefore never turns into a blank spacer
 * again, also after earlier messages were loaded in front of it.
 */
export function conversationTurnWindow(
  turns: readonly ConversationTurn[],
  focusedMessageId: string | null,
  revealed: RevealedTurns = {},
): ConversationTurnWindow {
  if (turns.length <= CHAT_TURN_WINDOW_THRESHOLD) {
    return { turns, beforeCount: 0, afterCount: 0 };
  }
  const base = windowStart(turns, focusedMessageId);
  const first = turnIndex(turns, revealed.firstId);
  const last = turnIndex(turns, revealed.lastId);
  const start = first < 0 ? base : Math.min(base, first);
  const end = Math.max(Math.min(turns.length, base + CHAT_TURN_WINDOW_SIZE), last + 1);
  return {
    turns: turns.slice(start, end),
    beforeCount: start,
    afterCount: turns.length - end,
  };
}

export function conversationTurnSpacerStyle(hiddenTurns: number): CSSProperties {
  return { blockSize: `${String(hiddenTurns * CHAT_TURN_ESTIMATED_BLOCK_SIZE_PX)}px` };
}

function revealedAround(
  turns: readonly ConversationTurn[],
  window: ConversationTurnWindow,
  side: "before" | "after",
): RevealedTurns {
  const end = turns.length - window.afterCount;
  const first =
    turns[Math.max(0, window.beforeCount - (side === "before" ? CHAT_TURN_WINDOW_SIZE : 0))];
  const last =
    turns[Math.min(turns.length, end + (side === "after" ? CHAT_TURN_WINDOW_SIZE : 0)) - 1];
  return {
    ...(first === undefined ? {} : { firstId: first.id }),
    ...(last === undefined ? {} : { lastId: last.id }),
  };
}

const QUIET_AFTER_INSERT_MS = 100;

interface HeldRow {
  readonly region: HTMLElement;
  /** Absent when no question is in view: the insert is silent, and nothing has to stay in place. */
  readonly row: HTMLElement | undefined;
  readonly offset: number;
}

const offsetIn = (region: HTMLElement, row: HTMLElement): number =>
  row.getBoundingClientRect().top - region.getBoundingClientRect().top;

const READER_INPUT = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

function restoreRow({ region, row, offset }: HeldRow): void {
  if (row !== undefined) region.scrollTop += offsetIn(region, row) - offset;
}

/**
 * Restores the row once more in each following frame: rows with `content-visibility` take their real
 * height only when the browser renders them, and not every browser anchors the scroll position.
 * The reader's own input ends it at once.
 */
function followRow(kept: HeldRow): () => void {
  let frame = 0;
  const stop = (): void => {
    cancelAnimationFrame(frame);
    for (const type of READER_INPUT) kept.region.removeEventListener(type, stop);
  };
  const follow = (): void => {
    restoreRow(kept);
    frame = requestAnimationFrame(follow);
  };
  for (const type of READER_INPUT) kept.region.addEventListener(type, stop, { passive: true });
  frame = requestAnimationFrame(follow);
  return stop;
}

/**
 * Keeps what the reader looks at in place while rows are inserted around it. `hold` is called right
 * before the change; the position is restored in the commit that carries it, before it is painted.
 * The region is silent for that moment: rows that were always part of the conversation are not news
 * a screen reader has to read out.
 */
function useRowsKeptInPlace(threadRef: RefObject<HTMLElement | null>, change: unknown): () => void {
  const held = useRef<HeldRow | undefined>(undefined);
  const hold = useCallback((): void => {
    const region = threadRef.current?.closest<HTMLElement>('[role="log"]');
    // Questions only: an answer without its question moves to another turn when that one arrives.
    const rows = threadRef.current?.querySelectorAll<HTMLElement>("[data-chat-question-id]") ?? [];
    if (region === null || region === undefined) return;
    const top = region.getBoundingClientRect().top;
    const row = Array.from(rows).find((entry) => entry.getBoundingClientRect().bottom > top);
    region.setAttribute("aria-live", "off");
    held.current = { region, row, offset: row === undefined ? 0 : offsetIn(region, row) };
  }, [threadRef]);
  useLayoutEffect(() => {
    const kept = held.current;
    if (kept === undefined) return undefined;
    held.current = undefined;
    restoreRow(kept);
    const stopFollowing = followRow(kept);
    // The next insert may already be held: the region then stays silent for that one too.
    const speakAgain = (): void => {
      stopFollowing();
      if (held.current === undefined) kept.region.removeAttribute("aria-live");
    };
    const timer = setTimeout(speakAgain, QUIET_AFTER_INSERT_MS);
    return (): void => {
      clearTimeout(timer);
      speakAgain();
    };
  }, [change]);
  return hold;
}

export interface ConversationTurnWindowState {
  readonly window: ConversationTurnWindow;
  /** Renders the next hidden turns on that side; the rows in view stay where they are. */
  readonly reveal: (side: "before" | "after") => void;
  /** Call right before rows are added in front of the transcript. */
  readonly holdRows: () => void;
}

export function useConversationTurnWindow(
  turns: readonly ConversationTurn[],
  focusedMessageId: string | null,
  threadRef: RefObject<HTMLElement | null>,
): ConversationTurnWindowState {
  const [revealed, setRevealed] = useState<RevealedTurns>({});
  const window = useMemo(
    () => conversationTurnWindow(turns, focusedMessageId, revealed),
    [focusedMessageId, revealed, turns],
  );
  const keepInPlace = useRowsKeptInPlace(threadRef, window);
  const reveal = useCallback(
    (side: "before" | "after"): void => {
      keepInPlace();
      setRevealed(revealedAround(turns, window, side));
    },
    [keepInPlace, turns, window],
  );
  const holdRows = useCallback((): void => {
    keepInPlace();
    setRevealed(revealedAround(turns, { ...window, beforeCount: 0 }, "before"));
  }, [keepInPlace, turns, window]);
  return { window, reveal, holdRows };
}
