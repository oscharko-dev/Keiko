// Accessibility lab (#4958): the success criteria the bench reports against and what each of its
// measurements can and cannot decide. Checked against the published texts:
// - WCAG 2.2, W3C Recommendation of 5 October 2023, updated 12 December 2024.
// - ETSI EN 301 549 V4.1.1 (2026-09), published on 2 September 2026. Its clause 9 requires the
//   WCAG 2.2 success criteria of level A and AA for web content, one clause per criterion with the
//   same number behind "9." (9.2.4.11 Focus Not Obscured, 9.2.5.8 Target Size and so on). Level AAA
//   criteria have no clause. Until the European Commission cites V4.1.1 in the Official Journal,
//   V3.2.1 (WCAG 2.1) remains the version that gives a presumption of conformity; the report says so.

export const STANDARDS = Object.freeze({
  wcag: Object.freeze({
    name: "WCAG 2.2",
    edition: "W3C Recommendation, 5 October 2023, updated 12 December 2024",
    url: "https://www.w3.org/TR/WCAG22/",
  }),
  en301549: Object.freeze({
    name: "ETSI EN 301 549 V4.1.1 (2026-09)",
    edition: "published by ETSI on 2 September 2026; clause 9 mirrors WCAG 2.2 level A and AA",
    url: "https://www.etsi.org/deliver/etsi_en/301500_301599/301549/04.01.01_60/en_301549v040101p.pdf",
    note: "Until V4.1.1 is cited in the Official Journal of the EU, V3.2.1 (WCAG 2.1) remains the cited version. Clause 11 (software) carries the same requirements with 11. in front.",
  }),
});

/** Every WCAG 2.2 success criterion of level A and AA, and the one AAA criterion the bench measures. */
// One line per criterion: number, level, title.
const CRITERIA_TEXT = `
1.1.1 A Non-text Content
1.2.1 A Audio-only and Video-only (Prerecorded)
1.2.2 A Captions (Prerecorded)
1.2.3 A Audio Description or Media Alternative (Prerecorded)
1.2.4 AA Captions (Live)
1.2.5 AA Audio Description (Prerecorded)
1.3.1 A Info and Relationships
1.3.2 A Meaningful Sequence
1.3.3 A Sensory Characteristics
1.3.4 AA Orientation
1.3.5 AA Identify Input Purpose
1.4.1 A Use of Color
1.4.2 A Audio Control
1.4.3 AA Contrast (Minimum)
1.4.4 AA Resize Text
1.4.5 AA Images of Text
1.4.10 AA Reflow
1.4.11 AA Non-text Contrast
1.4.12 AA Text Spacing
1.4.13 AA Content on Hover or Focus
2.1.1 A Keyboard
2.1.2 A No Keyboard Trap
2.1.4 A Character Key Shortcuts
2.2.1 A Timing Adjustable
2.2.2 A Pause, Stop, Hide
2.3.1 A Three Flashes or Below Threshold
2.3.3 AAA Animation from Interactions
2.4.1 A Bypass Blocks
2.4.2 A Page Titled
2.4.3 A Focus Order
2.4.4 A Link Purpose (In Context)
2.4.5 AA Multiple Ways
2.4.6 AA Headings and Labels
2.4.7 AA Focus Visible
2.4.11 AA Focus Not Obscured (Minimum)
2.5.1 A Pointer Gestures
2.5.2 A Pointer Cancellation
2.5.3 A Label in Name
2.5.4 A Motion Actuation
2.5.7 AA Dragging Movements
2.5.8 AA Target Size (Minimum)
3.1.1 A Language of Page
3.1.2 AA Language of Parts
3.2.1 A On Focus
3.2.2 A On Input
3.2.3 AA Consistent Navigation
3.2.4 AA Consistent Identification
3.2.6 A Consistent Help
3.3.1 A Error Identification
3.3.2 A Labels or Instructions
3.3.3 AA Error Suggestion
3.3.4 AA Error Prevention (Legal, Financial, Data)
3.3.7 A Redundant Entry
3.3.8 AA Accessible Authentication (Minimum)
4.1.2 A Name, Role, Value
4.1.3 AA Status Messages
`;

function parseCriterion(line) {
  const [id, level, ...title] = line.split(" ");
  return [id, Object.freeze({ id, title: title.join(" "), level })];
}

export const CRITERIA = Object.freeze(
  Object.fromEntries(CRITERIA_TEXT.trim().split("\n").map(parseCriterion)),
);

/**
 * The EN 301 549 V4.1.1 clause of a WCAG 2.2 criterion: clause 9 carries every level A and AA
 * criterion under its own number; a level AAA criterion has none.
 * @param {string} criterion
 * @returns {string | null}
 */
export function enClause(criterion) {
  const entry = CRITERIA[criterion];
  if (entry === undefined) throw new Error(`Unknown WCAG 2.2 criterion: ${criterion}`);
  return entry.level === "AAA" ? null : `9.${criterion}`;
}

/** The axe tag of a success criterion (`wcag1412`) back to its number (`1.4.12`), if it is one. */
export function criterionFromAxeTag(tag) {
  const match = /^wcag(\d)(\d)(\d{1,2})$/u.exec(tag);
  if (match === null) return undefined;
  const criterion = `${match[1]}.${match[2]}.${match[3]}`;
  return CRITERIA[criterion] === undefined ? undefined : criterion;
}

/**
 * The bench's measurements. `criterion` is fixed for every measurement but axe, whose criterion
 * comes from the rule. `limits` is what a machine cannot judge and what a person must still review.
 */
export const MEASUREMENTS = Object.freeze({
  axe: {
    title: "axe-core rules",
    criterion: undefined,
    method:
      "axe-core with the WCAG 2.0, 2.1 and 2.2 A and AA tags over the document; document rules share one location, element results outside the measured surface are not recorded unless the node can no longer be found, and each violation names its impact.",
    limits:
      "Incomplete axe results need human review. Most of non-text contrast (1.4.11), meaningful names and labels, and criteria without axe rules still need human assessment.",
  },
  "keyboard-reach": {
    title: "Keyboard reachability",
    criterion: "2.1.1",
    method:
      "A visible element with a pointer cursor that is neither in the Tab order nor inside a control that is, nor a member of a composite widget the keyboard can enter; a container around a control Tab reaches is listed for review. A completed walk also lists eligible Tab stops it missed.",
    limits:
      "Whether every function has a keyboard path elsewhere; a pointer cursor on an element without a click handler. The Tab inventory groups native radios and follows authored roving tabindex.",
  },
  "keyboard-trap": {
    title: "Keyboard trap",
    criterion: "2.1.2",
    method:
      "Tab walk from the surface: focus cycles inside a non-modal surface and neither Tab, Shift+Tab nor Escape moves it out.",
    limits:
      "A modal surface Escape does not close is listed for review: a reachable close control is allowed.",
  },
  "focus-order": {
    title: "Focus order",
    criterion: "2.4.3",
    method:
      "A positive tabindex inside the surface, or Tab moving focus out of an open modal dialog while it stays open.",
    limits:
      "Whether the order is sensible against the visual layout; an open modal that leaves the body active or a Shift+Tab sequence that does not retrace Tab needs review.",
  },
  "focus-visible": {
    title: "Focus not visible",
    criterion: "2.4.7",
    method:
      "Pixel comparison of each focus stop's padded box, focused against not focused, animations finished, caret hidden, mouse parked; also under forced colours.",
    limits: "Whether a visible indicator is clear enough.",
  },
  "focus-obscured": {
    title: "Focus entirely hidden",
    criterion: "2.4.11",
    method:
      "At each focus stop, every sample point of the focused element inside the viewport is covered by other content.",
    limits:
      "Windows a person moved over each other; a focused element outside the viewport is listed for review.",
  },
  "focus-return": {
    title: "Focus lost after a dialog",
    criterion: "2.4.3",
    method:
      "A dialog opened with the keyboard and closed with Escape leaves focus on the page body or a removed element.",
    limits:
      "Whether focus landed on the most useful control when it is not the opener; a dialog Escape does not close is listed for review.",
  },
  "resize-text": {
    title: "Control lost at 200 %",
    criterion: "1.4.4",
    method:
      "At 200 % (640 by 512 CSS pixels): a control laid out in the surface that a person cannot scroll into view (a box with overflow hidden does not scroll for them) or that is covered after scrolling.",
    limits:
      "Label readability needs review when the centre is covered or scrolling still leaves too little of a control visible.",
  },
  reflow: {
    title: "Reflow at 400 %",
    criterion: "1.4.10",
    method:
      "At 400 % (320 by 256 CSS pixels): horizontal scrolling of the page or of a visible box in the surface, where a person can scroll it, and controls that a person cannot scroll into view or that are covered.",
    limits:
      "Whether content needs a two-dimensional layout (editor, table, grid, canvas: listed for review); what widens a box that shows nothing past its sides (listed for review); whether a clipped control is usable or a hidden control has an equivalent.",
  },
  "target-size": {
    title: "Target smaller than 24 by 24",
    criterion: "2.5.8",
    method:
      "A target under 24 by 24 CSS pixels whose 24 pixel circle intersects another target or another undersized target's circle; inline targets and unstyled native controls excepted.",
    limits:
      "The equivalent and essential exceptions; a target nested inside another target is listed for review; only targets inside the viewport at 1280 by 1024 are measured, so the scrolled-off part of a long list is not.",
  },
  "reduced-motion": {
    title: "Motion despite reduced motion",
    criterion: "2.3.3",
    method:
      "Under prefers-reduced-motion: reduce, a finite animation or transition of position or transform longer than 50 ms started by opening the surface.",
    limits:
      "Whether a motion is essential; endless animations such as progress indicators are listed for review.",
  },
});

/** The measurement ids in report order. */
export const MEASUREMENT_IDS = Object.freeze(Object.keys(MEASUREMENTS));
