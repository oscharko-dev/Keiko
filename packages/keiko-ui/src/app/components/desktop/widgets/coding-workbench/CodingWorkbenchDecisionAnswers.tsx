import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import { Icons } from "../../Icons";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { cx } from "./codingWorkbenchLabels";
import styles from "./CodingWorkbenchWindow.module.css";

const ReadOnMark = Icons.chevron;

/** What of a change too large to show at once is on screen now, and the way to the rest. */
interface DiffShown {
  readonly page: number;
  readonly pages: number;
  readonly files: number;
  readonly showPages: () => void;
}

const DiffShownValue = createContext<DiffShown | null>(null);
const DiffShownReport = createContext<((shown: DiffShown | null) => void) | null>(null);

/** One decision card: what its change shows is said again beside the answers. */
export function DecisionCardScope({ children }: { readonly children: ReactNode }): ReactNode {
  const [shown, setShown] = useState<DiffShown | null>(null);
  return (
    <DiffShownReport.Provider value={setShown}>
      <DiffShownValue.Provider value={shown}>{children}</DiffShownValue.Provider>
    </DiffShownReport.Provider>
  );
}

/** A view opened from a card, such as the large reading window, says nothing about the card. */
export function BesideDecisionCard({ children }: { readonly children: ReactNode }): ReactNode {
  return <DiffShownReport.Provider value={null}>{children}</DiffShownReport.Provider>;
}

/** Brings the element to the top of every box the person can scroll; frames that only clip stay. */
export function showAtTop(element: HTMLElement): void {
  for (let box = element.parentElement; box !== null; box = box.parentElement) {
    const overflow = getComputedStyle(box).overflowY;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    box.scrollTop += element.getBoundingClientRect().top - box.getBoundingClientRect().top;
  }
}

/** Tells the decision card around a paged change what is on screen; nothing outside a card. */
export function useReportDiffShown(
  page: number,
  pages: number,
  files: number,
  showPages: () => void,
): void {
  const report = useContext(DiffShownReport);
  useEffect(() => {
    report?.({ page, pages, files, showPages });
    return (): void => report?.(null);
  }, [report, page, pages, files, showPages]);
}

/** Said in words, so that nobody takes one page of a change for the whole of it. */
function PartShown({
  id,
  shown,
}: {
  readonly id: string;
  readonly shown: DiffShown | null;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (shown === null) return null;
  // One paragraph with its way onward: a button of its own would take the row a line further.
  return (
    <p className={styles.helpText} data-part-shown="">
      <span id={id}>
        {t("codingWorkbench.approval.partShown", {
          page: shown.page,
          pages: shown.pages,
          files: shown.files,
        })}
      </span>{" "}
      <button className={styles["cmp-approval-edit-open"]} type="button" onClick={shown.showPages}>
        {t("codingWorkbench.approval.otherPages")}
      </button>
    </p>
  );
}

/** Whether the mark stands where a person can see it: above the pinned row and inside every clip. */
function inView(mark: HTMLElement, row: HTMLElement): boolean {
  const box = mark.getBoundingClientRect();
  if (box.bottom > row.getBoundingClientRect().top + 1) return false;
  if (box.top < -1 || box.bottom > window.innerHeight + 1) return false;
  for (let part = mark.parentElement; part !== null; part = part.parentElement) {
    const overflow = getComputedStyle(part).overflowY;
    if (overflow === "" || overflow === "visible") continue;
    const clip = part.getBoundingClientRect();
    if (box.top < clip.top - 1 || box.bottom > clip.bottom + 1) return false;
  }
  return true;
}

/** Moves one scrolling box towards bringing the mark just above the row; false when it cannot. */
function moveTowards(box: HTMLElement, mark: HTMLElement, row: HTMLElement, step: number): boolean {
  const end = mark.getBoundingClientRect();
  const clip = box.getBoundingClientRect();
  const floor = Math.min(row.getBoundingClientRect().top, clip.bottom, window.innerHeight);
  const below = end.bottom - floor;
  const need = below > 0 ? below : Math.min(0, end.top - clip.top);
  const from = box.scrollTop;
  box.scrollTop += Math.max(-step, Math.min(step, need));
  return box.scrollTop !== from;
}

/** One page further: in the nearest box that still can move, the dock first, then what holds it. */
function advance(mark: HTMLElement, row: HTMLElement): void {
  for (let box = mark.parentElement; box !== null; box = box.parentElement) {
    // Only a box the person can scroll back is moved; a frame that merely clips is left alone.
    const overflow = getComputedStyle(box).overflowY;
    if (overflow !== "auto" && overflow !== "scroll") continue;
    // A page keeps a line of overlap; in a very low dock a step never jumps over what is visible.
    const step = Math.max(16, box.clientHeight - row.offsetHeight - 24);
    if (moveTowards(box, mark, row, step)) return;
  }
}

/**
 * "Read on" leaves the row once the end was in view. The row and with it the dock get shorter then,
 * and in a low window the pinned answers would cover the lines that were read last.
 */
function useEndStaysInView(
  held: boolean,
  mark: RefObject<HTMLDivElement | null>,
  row: RefObject<HTMLElement | null>,
): void {
  const wasHeld = useRef(held);
  useLayoutEffect(() => {
    const released = wasHeld.current && !held;
    wasHeld.current = held;
    const end = mark.current;
    const answers = row.current;
    if (!released || !end || !answers) return;
    const covered = end.getBoundingClientRect().bottom - answers.getBoundingClientRect().top;
    if (covered > 0) advance(end, answers);
  }, [held, mark, row]);
}

/**
 * Whether the end of the card's text has been in view. Text that grows afterwards, or wraps longer in
 * a narrower window, has to be seen again.
 */
function useEndSeen(
  mark: RefObject<HTMLDivElement | null>,
  row: RefObject<HTMLElement | null>,
): boolean | undefined {
  // Unknown until the first measurement: nothing is offered then, and nothing is reported.
  const [seen, setSeen] = useState<boolean>();
  const seenAt = useRef<number | null>(null);
  const check = useCallback((): void => {
    const end = mark.current;
    const answers = row.current;
    const card = end?.closest("section, form");
    if (!end || !answers || !card) return;
    const length = end.getBoundingClientRect().top - card.getBoundingClientRect().top;
    if (inView(end, answers)) seenAt.current = length;
    setSeen(seenAt.current !== null && length <= seenAt.current + 1);
  }, [mark, row]);
  // Every commit can add text above the mark. Passive, so that the dock has already moved to the
  // start of a new card: a layout effect here would measure the place the last card was read to.
  useEffect(check);
  useEffect(() => {
    const card = mark.current?.closest("section, form");
    const dock = mark.current?.closest("[data-decision]");
    const resized = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(check);
    for (const part of [card, dock]) if (part) resized?.observe(part);
    document.addEventListener("scroll", check, { capture: true, passive: true });
    window.addEventListener("resize", check);
    // A window dragged back into the viewport changes no size and scrolls nothing.
    window.addEventListener("pointerup", check);
    return (): void => {
      resized?.disconnect();
      document.removeEventListener("scroll", check, { capture: true });
      window.removeEventListener("resize", check);
      window.removeEventListener("pointerup", check);
    };
  }, [check, mark]);
  return seen;
}

/** What the allowing button takes over while the end of the card has not been in view. */
export interface AllowGate {
  readonly "aria-disabled": true | undefined;
  readonly "aria-describedby": string | undefined;
  readonly onClick: (event: MouseEvent<HTMLButtonElement>) => void;
}

export type GateAllow = (allow: () => void) => AllowGate;

/** The next page, and what a screen reader hears about why the yes waits. */
function ReadOn({
  hintId,
  onLeaveFocused,
  onReadOn,
}: {
  readonly hintId: string;
  readonly onLeaveFocused: () => void;
  readonly onReadOn: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const button = useRef<HTMLButtonElement>(null);
  // It leaves once the end was seen. Focus that stands on it then goes to the row of answers; the
  // cleanup runs while the button is still in the page, so focus elsewhere is never pulled back.
  useLayoutEffect(() => {
    const own = button.current;
    return (): void => {
      if (document.activeElement === own) onLeaveFocused();
    };
  }, [onLeaveFocused]);
  return (
    <>
      <button
        ref={button}
        className={styles.button}
        type="button"
        data-read-on=""
        onClick={onReadOn}
      >
        {t("codingWorkbench.approval.readOn")}
        <ReadOnMark size={12} aria-hidden="true" />
      </button>
      <span id={hintId} className="sr-only">
        {t("codingWorkbench.approval.readOnHint")}
      </span>
    </>
  );
}

/** The held yes of one card: measured, reported once, and focus kept when "Read on" leaves. */
function useHeldAllow(
  gated: boolean,
  mark: RefObject<HTMLDivElement | null>,
  row: RefObject<HTMLElement | null>,
): boolean {
  const seen = useEndSeen(mark, row);
  const held = gated && seen !== true;
  const hidden = gated && seen === false;
  const reported = useRef(false);
  // A card that is whole from the start reports nothing.
  useEffect(() => {
    if (!hidden || reported.current) return;
    reported.current = true;
    reportCodingWorkbenchInteraction({ interaction: "decision-awaits-read" });
  }, [hidden]);
  return held;
}

/**
 * The answers pinned under a decision card. A yes is offered only for what the person could see: while
 * text is still hidden, "Read on" stands beside the answers and allowing waits. A no never waits.
 */
export function DecisionAnswers({
  gated,
  children,
}: {
  /** Whether this card offers an allowing answer at all. */
  readonly gated: boolean;
  readonly children: (allow: GateAllow) => ReactNode;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const mark = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLFieldSetElement>(null);
  const hintId = useId();
  const partId = useId();
  const reportedPart = useContext(DiffShownValue);
  const part = reportedPart !== null && reportedPart.pages > 1 ? reportedPart : null;
  const held = useHeldAllow(gated, mark, row);
  useEndStaysInView(held, mark, row);
  // Read when called: the row is attached after the effects of its children first ran.
  const focusAnswers = useCallback((): void => {
    row.current?.focus({ preventScroll: true });
  }, []);
  const readOn = (): void => {
    if (mark.current === null || row.current === null) return;
    advance(mark.current, row.current);
    reportCodingWorkbenchInteraction({ interaction: "decision-read-on" });
  };
  const allow: GateAllow = (answer) => ({
    "aria-disabled": held ? true : undefined,
    // The yes says it too: a screen reader user may reach it without passing the note.
    "aria-describedby": cx(part !== null && partId, held && hintId) || undefined,
    onClick: (): void => {
      if (!held) answer();
    },
  });
  return (
    <>
      <div ref={mark} data-decision-end="" />
      <fieldset
        ref={row}
        className={cx(styles.controls, styles.cmpDecisionAnswers)}
        aria-label={t("codingWorkbench.approval.answers")}
        tabIndex={-1}
      >
        <PartShown id={partId} shown={part} />
        {children(allow)}
        {held ? <ReadOn hintId={hintId} onLeaveFocused={focusAnswers} onReadOn={readOn} /> : null}
      </fieldset>
    </>
  );
}
