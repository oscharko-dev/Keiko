import type { ClientWindowHelpPointOutcome } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { WindowType } from "../windows/WindowsRegistry";
import type { HelpStepTarget } from "./helpStepControls";
import { HELP_TARGET_ATTRIBUTE } from "./helpTarget";
import { helpTopicForWindow, type HelpTopic } from "./helpTopics";

// Pointing marks the real controls a guide step names (#4710). It only looks and marks: it never
// opens, clicks, focuses or raises anything, so help stays unable to act (#4656 AC6).

/** The attribute the marked control carries; the window frame and the rail style it. */
export const HELP_POINTING_ATTRIBUTE = "data-help-pointing";

const WINDOW_SELECTOR = ".window[data-window-id]";

/** What only a browser with layout can tell about an element. Tests supply their own. */
export interface PointingProbe {
  /** Whether the element takes up space on screen. */
  readonly isRendered: (element: Element) => boolean;
  /** Whether something that is not part of the element lies over its middle. */
  readonly isCovered: (element: Element) => boolean;
}

function isCoveredInBrowser(element: Element): boolean {
  const box = element.getBoundingClientRect();
  const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
  return top !== null && !element.contains(top) && !top.contains(element);
}

const BROWSER_PROBE: PointingProbe = {
  isRendered: (element) => element.getClientRects().length > 0,
  isCovered: isCoveredInBrowser,
};

export interface PointingRequest {
  /** The guide that points. */
  readonly topic: HelpTopic;
  readonly targets: readonly HelpStepTarget[];
  /** The window the guide was opened from, while it is still open. */
  readonly sourceWindowId: string | null;
}

export interface PointingResult {
  readonly outcome: ClientWindowHelpPointOutcome;
  /** The controls to mark: one per target that is on screen, covered or not. */
  readonly elements: readonly Element[];
}

// Best first: one control in view makes the step `shown`, whatever became of the others.
const OUTCOME_RANK: readonly ClientWindowHelpPointOutcome[] = [
  "shown",
  "covered",
  "not-visible",
  "no-window",
];

function better(
  a: ClientWindowHelpPointOutcome,
  b: ClientWindowHelpPointOutcome,
): ClientWindowHelpPointOutcome {
  return OUTCOME_RANK.indexOf(a) <= OUTCOME_RANK.indexOf(b) ? a : b;
}

function stackOrder(frame: HTMLElement): number {
  const order = Number(frame.style.zIndex);
  return Number.isFinite(order) ? order : 0;
}

function explainedBy(frame: HTMLElement, home: WindowType): boolean {
  const type = frame.dataset.windowType as WindowType | undefined;
  return type !== undefined && (type === home || helpTopicForWindow(type) === home);
}

/** The shown windows that the guide of `home` explains, the frontmost first. */
function shownWindows(root: ParentNode, home: WindowType): readonly HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(WINDOW_SELECTOR)]
    .filter((frame) => !frame.hidden && explainedBy(frame, home))
    .sort((a, b) => stackOrder(b) - stackOrder(a));
}

/** The elements below `root` that carry `target`. The id is compared, never put into a selector. */
function carriers(root: ParentNode, target: HelpStepTarget): readonly Element[] {
  return [...root.querySelectorAll(`[${HELP_TARGET_ATTRIBUTE}]`)].filter(
    (element) => element.getAttribute(HELP_TARGET_ATTRIBUTE) === target.target,
  );
}

/**
 * The elements carrying `target` in the windows of its home. The window the guide was opened from
 * comes first, otherwise the frontmost one. When that window does not carry the control, a window
 * of another kind that the same guide explains may: a pull request window next to the Git window.
 * A second window of the same kind never stands in, because the person asked from the first.
 */
function carriersAtHome(
  shown: readonly HTMLElement[],
  target: HelpStepTarget,
  sourceWindowId: string | null,
): readonly Element[] {
  const first = shown.find((frame) => frame.dataset.windowId === sourceWindowId) ?? shown[0];
  if (first === undefined) return [];
  const own = carriers(first, target);
  if (own.length > 0) return own;
  for (const frame of shown) {
    if (frame.dataset.windowType === first.dataset.windowType) continue;
    const related = carriers(frame, target);
    if (related.length > 0) return related;
  }
  return [];
}

/** The elements carrying `target` where it lives, or null when no window that could carry it is shown. */
function candidates(
  root: ParentNode,
  target: HelpStepTarget,
  request: PointingRequest,
): readonly Element[] | null {
  if (target.home === "shell")
    return carriers(root, target).filter((element) => element.closest(WINDOW_SELECTOR) === null);
  const shown = shownWindows(root, target.home);
  if (shown.length === 0) return null;
  // Only the guide's own window was the one the person asked from; another kind has no source.
  const sourceWindowId = target.home === request.topic ? request.sourceWindowId : null;
  return carriersAtHome(shown, target, sourceWindowId);
}

// A control repeated in every row of a list carries one target many times. Keiko points at one of
// them, the first that is in view, so a step marks one example and not the whole list.
function resolveTarget(
  root: ParentNode,
  target: HelpStepTarget,
  request: PointingRequest,
  probe: PointingProbe,
): PointingResult {
  const found = candidates(root, target, request);
  if (found === null) return { outcome: "no-window", elements: [] };
  const rendered = found.filter((element) => probe.isRendered(element));
  const inView = rendered.find((element) => !probe.isCovered(element));
  if (inView !== undefined) return { outcome: "shown", elements: [inView] };
  const first = rendered[0];
  return first === undefined
    ? { outcome: "not-visible", elements: [] }
    : { outcome: "covered", elements: [first] };
}

/** Finds the controls of one guide step below `root` and says what became of pointing at them. */
export function resolveHelpPointing(
  root: ParentNode,
  request: PointingRequest,
  probe: PointingProbe = BROWSER_PROBE,
): PointingResult {
  return request.targets
    .map((target) => resolveTarget(root, target, request, probe))
    .reduce<PointingResult>(
      (all, one) => ({
        outcome: better(all.outcome, one.outcome),
        elements: [...all.elements, ...one.elements],
      }),
      { outcome: "no-window", elements: [] },
    );
}

/** Marks exactly `elements` below `root`: a control that is no longer pointed at loses its mark. */
export function markHelpPointing(root: ParentNode, elements: readonly Element[]): void {
  const wanted = new Set(elements);
  for (const marked of root.querySelectorAll(`[${HELP_POINTING_ATTRIBUTE}]`))
    if (!wanted.has(marked)) marked.removeAttribute(HELP_POINTING_ATTRIBUTE);
  for (const element of wanted)
    if (!element.hasAttribute(HELP_POINTING_ATTRIBUTE))
      element.setAttribute(HELP_POINTING_ATTRIBUTE, "true");
}

function isScrollable(element: HTMLElement): boolean {
  if (element.scrollHeight <= element.clientHeight) return false;
  const overflow = getComputedStyle(element).overflowY;
  return overflow === "auto" || overflow === "scroll";
}

function scrollBox(element: Element): HTMLElement | null {
  const frame = element.closest(WINDOW_SELECTOR);
  for (let box = element.parentElement; box !== null && box !== frame; box = box.parentElement)
    if (isScrollable(box)) return box;
  return null;
}

/**
 * Brings a marked control into view inside its own window's scrolling area. It moves that one area
 * only: `scrollIntoView` would also shift the workspace canvas, which is not a scrolling surface.
 */
export function revealHelpTarget(element: Element): void {
  const box = scrollBox(element);
  if (box === null) return;
  const target = element.getBoundingClientRect();
  const view = box.getBoundingClientRect();
  if (view.height === 0 || (target.top >= view.top && target.bottom <= view.bottom)) return;
  // A zoomed window scales its content: translate screen pixels into the area's own.
  const scale = box.offsetHeight / view.height;
  const middle = target.top + target.height / 2 - (view.top + view.height / 2);
  box.scrollTop += middle * scale;
}
