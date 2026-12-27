"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefCallback,
  type RefObject,
} from "react";
import { newClientCorrelationId } from "./bff-correlation";
import { reportClientDiagnostic } from "./client-diagnostics";

/**
 * Stick-to-bottom behaviour for a live log region: while the reader is at (or near) the bottom,
 * every growth of the content scrolls the region to its end; once the reader scrolls up into the
 * history, growth never yanks them back until they return near the bottom themselves or the caller
 * resumes following explicitly (own send, new run).
 *
 * One implementation for every live stream surface — the desktop chat log and the Coding Workbench
 * session stream share it — so the two cannot drift apart (AGENTS.md §5). The scroll is applied
 * synchronously in the commit effect: growth is already coalesced upstream (the safe-activity
 * stream batches snapshots, the chat flushes stream chunks per frame), and a deferred animation
 * frame never fires while the document is hidden, which left a finished run's result scrolled out
 * of view in a background window.
 */
export interface FollowNewest {
  /** True while the region follows growth; callers may pause it (e.g. a deliberate jump). */
  readonly stickRef: { current: boolean };
  /** Scroll handler for the region: re-derives "near the bottom" from the live geometry. */
  readonly onScroll: () => void;
  /** Binds the scroll region and its native Home/End navigation, preserving its log semantics. */
  readonly regionRef: RefCallback<HTMLElement>;
  /** Follow again and scroll to the end now, regardless of the current position. */
  readonly resume: () => void;
  /** True while the reader scrolled up and growth no longer follows: a way back can be offered. */
  readonly paused: boolean;
}

const NEAR_BOTTOM_PX = 64;

// A row that waits on the reader (a decision) asks the region it sits in to show it from its start,
// and to follow again once the reader decided. The region owns its scroll, so the row asks through
// these events rather than scrolling itself: a row that scrolled itself into view was scrolled away
// again by the next growth below it (the turn's progress line), and the reader met the decision's
// buttons without its title or the facts above them.
const REVEAL_ROW_EVENT = "keiko:follow-reveal-row";
const FOLLOW_AFTER_ROW_EVENT = "keiko:follow-after-row";

/**
 * Shows `row` from its start in the live region around it and stops following there, so growth
 * below the row does not scroll it away. False when no live region holds the row: the caller then
 * reveals it on its own.
 */
export function revealRowInLiveRegion(row: HTMLElement): boolean {
  return !row.dispatchEvent(new Event(REVEAL_ROW_EVENT, { bubbles: true, cancelable: true }));
}

/** The reader acted on the row `revealRowInLiveRegion` showed: the region follows growth again. */
export function followAfterRowInLiveRegion(row: HTMLElement): void {
  row.dispatchEvent(new Event(FOLLOW_AFTER_ROW_EVENT, { bubbles: true }));
}

function reportTranscriptNavigation(): void {
  const correlationId = newClientCorrelationId();
  reportClientDiagnostic("Transcript navigation started.", {
    correlationId,
    stageReport: { stage: "transcript navigation", phase: "started", ordinal: 1 },
  });
  reportClientDiagnostic("Transcript navigation settled.", {
    correlationId,
    stageReport: { stage: "transcript navigation", phase: "settled", ordinal: 1, durationMs: 0 },
  });
}

function hasNavigationModifier(event: KeyboardEvent): boolean {
  return event.shiftKey || event.altKey || event.ctrlKey || event.metaKey;
}

// The browser's scroll anchoring keeps the visible rows in place when content above them changes
// height, by moving the scroll position. Under a following reader that move is a scroll that is not
// theirs: a row that opens itself would read as the reader leaving the end and stop following. So
// anchoring is off while the region follows and back on while the reader reads the history. The
// hook owns this property of the region; no stylesheet sets it.
function anchorScroll(element: HTMLElement, following: boolean): void {
  element.style.setProperty("overflow-anchor", following ? "none" : "auto");
}

function setFollowing(
  element: HTMLElement | null,
  stickRef: FollowNewest["stickRef"],
  setPaused: (paused: boolean) => void,
  following: boolean,
): void {
  stickRef.current = following;
  setPaused(!following);
  if (element !== null) anchorScroll(element, following);
}

// Where a deliberate jump put the region: at the start of its content (Home) or at a revealed row.
// That place can be near the end too, when little content is left below it, so its own scroll event
// must not read as the reader's return to the end. Following stays off until the region moves on
// towards the end from here. A revealed row's place is measured at the row, not by the scroll
// position alone: the browser's scroll anchoring changes that position to keep the row in its place.
interface HeldPlace {
  readonly row: HTMLElement | undefined;
  top: number;
  /** Distance from the region's top edge to the row, or to the start of the content. */
  offset: number;
}

function rowOffset(element: HTMLElement, row: HTMLElement): number {
  return row.getBoundingClientRect().top - element.getBoundingClientRect().top;
}

function heldOffset(element: HTMLElement, row: HTMLElement | undefined): number {
  return row === undefined ? -element.scrollTop : rowOffset(element, row);
}

function holdPlace(element: HTMLElement, binding: RegionBinding, row?: HTMLElement): void {
  setFollowing(element, binding.stickRef, binding.setPaused, false);
  if (row === undefined) element.scrollTo({ top: 0, behavior: "instant" });
  else element.scrollTop += rowOffset(element, row);
  binding.heldRef.current = { row, top: element.scrollTop, offset: heldOffset(element, row) };
}

// Whether the region still stands at its held place. A move down that leaves the row's place is the
// reader's and ends the hold; any other move takes the place along, so that the way back down from
// there ends it too. A row that is gone or hidden holds nothing.
function standsAtHeldPlace(element: HTMLElement, heldRef: RegionBinding["heldRef"]): boolean {
  const held = heldRef.current;
  if (held === undefined) return false;
  const { row } = held;
  const offset = heldOffset(element, row);
  const movedDown = element.scrollTop > held.top;
  const gone = row?.getClientRects().length === 0;
  if (gone || (movedDown && Math.abs(offset - held.offset) > 1)) {
    heldRef.current = undefined;
    return false;
  }
  held.top = element.scrollTop;
  if (!movedDown) held.offset = offset;
  return true;
}

// Home pauses following at the start; End resumes it exactly as the way back to the newest step
// does, so the reader's own key press does not keep suppressing the follow it just asked for.
function navigateTranscript(
  event: KeyboardEvent,
  element: HTMLElement,
  binding: RegionBinding,
): void {
  if (event.target !== element || event.defaultPrevented) return;
  if (event.isComposing || hasNavigationModifier(event)) return;
  if (event.key !== "Home" && event.key !== "End") return;
  event.preventDefault();
  if (event.key === "End") binding.resume();
  else {
    holdPlace(element, binding);
  }
  reportTranscriptNavigation();
}

// Content that changes after the region's own scroll to the end and outside a growth key (an answer
// that finished loading) fires no scroll event once anchoring is off. A following region goes to its
// end again after each such change. One observer watches the region's DOM, never each row's height,
// so a long list costs nothing per row.
function followContentChanges(element: HTMLElement, onChange: () => void): () => void {
  if (typeof MutationObserver === "undefined") return () => undefined;
  const observer = new MutationObserver(() => {
    onChange();
  });
  observer.observe(element, { childList: true, characterData: true, subtree: true });
  return (): void => {
    observer.disconnect();
  };
}

// The region's own box changing size (a window resized, a composer that grew) moves its end without
// any content change or scroll event. A following region stays at its end; one box, never a row.
function followRegionResize(element: HTMLElement, onResize: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => undefined;
  const observer = new ResizeObserver(() => {
    onResize();
  });
  observer.observe(element);
  return (): void => {
    observer.disconnect();
  };
}

// The reader's own input in the region. A change that follows it (a row the reader opened, rows a
// windowed list mounts for the reader's scroll) is theirs, so it does not bring the region to its
// end; the next growth of the content resumes that.
const READER_INPUT_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

interface RegionBinding {
  readonly scrollRef: RefObject<HTMLElement | null>;
  readonly stickRef: FollowNewest["stickRef"];
  readonly readerActedRef: { current: boolean };
  readonly heldRef: { current: HeldPlace | undefined };
  readonly setPaused: (paused: boolean) => void;
  readonly onContentChange: () => void;
  readonly resume: () => void;
}

function bindRowRequests(element: HTMLElement, binding: RegionBinding): () => void {
  const onRevealRow = (event: Event): void => {
    const row = event.target;
    if (!(row instanceof HTMLElement) || row === element) return;
    event.preventDefault();
    holdPlace(element, binding, row);
  };
  const onFollowAfterRow = (): void => {
    binding.resume();
  };
  element.addEventListener(REVEAL_ROW_EVENT, onRevealRow);
  element.addEventListener(FOLLOW_AFTER_ROW_EVENT, onFollowAfterRow);
  return (): void => {
    element.removeEventListener(FOLLOW_AFTER_ROW_EVENT, onFollowAfterRow);
    element.removeEventListener(REVEAL_ROW_EVENT, onRevealRow);
  };
}

function bindRegion(element: HTMLElement, binding: RegionBinding): () => void {
  const { stickRef, readerActedRef, heldRef, onContentChange } = binding;
  anchorScroll(element, stickRef.current);
  const onKeyDown = (event: KeyboardEvent): void => {
    navigateTranscript(event, element, binding);
  };
  const onReaderInput = (): void => {
    readerActedRef.current = true;
  };
  const stopRowRequests = bindRowRequests(element, binding);
  element.addEventListener("keydown", onKeyDown);
  for (const type of READER_INPUT_EVENTS) {
    element.addEventListener(type, onReaderInput, { capture: true, passive: true });
  }
  const stopFollowingChanges = followContentChanges(element, () => {
    if (!readerActedRef.current) onContentChange();
  });
  const stopFollowingResize = followRegionResize(element, onContentChange);
  return (): void => {
    stopFollowingResize();
    stopFollowingChanges();
    for (const type of READER_INPUT_EVENTS) {
      element.removeEventListener(type, onReaderInput, { capture: true });
    }
    element.removeEventListener("keydown", onKeyDown);
    stopRowRequests();
    heldRef.current = undefined;
  };
}

function useRegionBinding(binding: RegionBinding): RefCallback<HTMLElement> {
  const { scrollRef, stickRef, readerActedRef, heldRef, setPaused, onContentChange, resume } =
    binding;
  return useCallback(
    (element: HTMLElement | null): (() => void) | undefined => {
      scrollRef.current = element;
      if (element === null) return undefined;
      const unbind = bindRegion(element, {
        scrollRef,
        stickRef,
        readerActedRef,
        heldRef,
        setPaused,
        onContentChange,
        resume,
      });
      return (): void => {
        unbind();
        if (scrollRef.current === element) scrollRef.current = null;
      };
    },
    [scrollRef, stickRef, readerActedRef, heldRef, setPaused, onContentChange, resume],
  );
}

// Where the region's own last scroll to the end left it: its position and the content height then.
interface EndMark {
  readonly top: number;
  readonly height: number;
}

// A scroll event the content caused, not the reader: the region is still where its own scroll to
// the end put it, and only the content grew since (an answer that finished loading before the event
// was read). A reader's scroll moves the position; a reader's small move over unchanged content is
// never mistaken for growth.
function grewSinceEnd(element: HTMLElement, end: EndMark | undefined): boolean {
  return (
    end !== undefined &&
    element.scrollHeight > end.height &&
    Math.abs(element.scrollTop - end.top) < 1
  );
}

function isAtEnd(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight <= NEAR_BOTTOM_PX;
}

export function useFollowNewest(
  scrollRef: RefObject<HTMLElement | null>,
  growthKey: string | number,
): FollowNewest {
  const stickRef = useRef(true);
  const endRef = useRef<EndMark | undefined>(undefined);
  const readerActedRef = useRef(false);
  const heldRef = useRef<HeldPlace | undefined>(undefined);
  // A state copy of the ref, set only when it changes, so a scroll re-renders nothing on its own.
  const [paused, setPaused] = useState(false);

  const scrollToEnd = useCallback((): void => {
    const element = scrollRef.current;
    if (element === null || !stickRef.current) return;
    element.scrollTop = element.scrollHeight;
    endRef.current = { top: element.scrollTop, height: element.scrollHeight };
  }, [scrollRef]);

  const resume = useCallback((): void => {
    readerActedRef.current = false;
    heldRef.current = undefined;
    setFollowing(scrollRef.current, stickRef, setPaused, true);
    scrollToEnd();
  }, [scrollRef, scrollToEnd]);

  const regionRef = useRegionBinding({
    scrollRef,
    stickRef,
    readerActedRef,
    heldRef,
    setPaused,
    onContentChange: scrollToEnd,
    resume,
  });

  const onScroll = useCallback((): void => {
    const element = scrollRef.current;
    if (element === null || standsAtHeldPlace(element, heldRef)) return;
    const atEnd = isAtEnd(element);
    if (!atEnd && stickRef.current && grewSinceEnd(element, endRef.current)) {
      scrollToEnd();
      return;
    }
    endRef.current = undefined;
    setFollowing(element, stickRef, setPaused, atEnd);
  }, [scrollRef, scrollToEnd]);

  useEffect(() => {
    readerActedRef.current = false;
    scrollToEnd();
  }, [growthKey, scrollToEnd]);

  return useMemo(
    () => ({ stickRef, onScroll, regionRef, resume, paused }),
    [onScroll, regionRef, resume, paused],
  );
}
