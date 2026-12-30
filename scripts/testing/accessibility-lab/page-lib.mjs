// Accessibility lab (#4958): the helpers the measurements run inside the page. Each helper is a
// plain function of this module, so the pure ones are tested under jsdom; `PAGE_LIBRARY_SOURCE`
// joins them with their constants into one script that `installPageLibrary` evaluates through the
// DevTools protocol (no inline script tag, so Keiko's content security policy stays on). Every probe
// then calls `window.__a11yLab`. Nothing here returns content beyond accessible names, roles,
// classes and geometry.
/* global document, window, getComputedStyle, CSS, Node, Element, HTMLElement, SVGSVGElement, requestAnimationFrame, setTimeout */

const FOCUSABLE =
  'a[href], area[href], button, input:not([type="hidden"]), select, textarea, summary, iframe, audio[controls], video[controls], [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"], [tabindex]';
const INTERACTIVE_ROLES = [
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
  "combobox",
  "slider",
  "spinbutton",
  "textbox",
  "searchbox",
];
// Roles that are widgets only as Tab stops: a focusable splitter, grid cell or header.
const WIDGET_STOP_ROLES = ["separator", "gridcell", "row", "columnheader", "rowheader"];
const TARGET_SELECTOR = `${FOCUSABLE}, ${INTERACTIVE_ROLES.map((item) => `[role="${item}"]`).join(", ")}`;
// A native list box (a <select> the app drives from a search field) is a composite too.
const COMPOSITE_SELECTOR = [
  "listbox",
  "tree",
  "grid",
  "treegrid",
  "menu",
  "menubar",
  "tablist",
  "radiogroup",
  "toolbar",
]
  .map((item) => `[role="${item}"]`)
  .concat("select")
  .join(",");
const INTERACTIVE_SELECTOR = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  ...INTERACTIVE_ROLES.map((name) => `[role="${name}"]`),
].join(", ");
const MEMBER_SELECTOR = [
  "option",
  "treeitem",
  "gridcell",
  "row",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "radio",
]
  .map((item) => `[role="${item}"]`)
  .concat("option")
  .join(",");
// A state word as its own dashed part ("is-active", "selected") or as a camelCase suffix
// ("cmpSelected", "profileCurrent"): the same control in two states must keep one key.
const STATE_CLASS =
  /(?:^|[-_])(?:is-?|has-?)?(?:active|selected|focus|focused|hover|open|opened|current|checked|pressed|disabled|expanded|collapsed|visible|hidden|dragging)(?:$|[-_])|[a-z0-9](?:Is|Has)?(?:Active|Selected|Focus|Focused|Hover|Open|Opened|Current|Checked|Pressed|Disabled|Expanded|Collapsed|Visible|Hidden|Dragging)$/u;
const MODULE_CLASS = /^[A-Za-z0-9]{6}_([A-Za-z][\w-]*)$/u;
const TWO_D_SELECTOR = ".monaco-editor, table, [role=grid], [role=treegrid], canvas";
const MOTION_PROPERTY =
  /^(?:transform|translate|rotate|scale|top|left|right|bottom|inset.*|margin.*|offset.*|backgroundPosition|background-position)$/u;
const KEYFRAME_META = ["offset", "computedOffset", "easing", "composite"];
const SETTLE_LIMIT_MS = 2000;
const POINTER_NAME_MAX = 40;
const PAINTING_TAGS = [
  "img",
  "svg",
  "canvas",
  "video",
  "iframe",
  "input",
  "textarea",
  "select",
  "button",
];
const NAME_FROM_CONTENT = [
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "treeitem",
];
const TAG_ROLES = { button: "button", summary: "button", textarea: "textbox" };
const INPUT_ROLES = {
  checkbox: "checkbox",
  radio: "radio",
  range: "slider",
  number: "spinbutton",
  search: "searchbox",
  button: "button",
  submit: "button",
  reset: "button",
  image: "button",
};
const MIN_TARGET_SIZE = 24;
const NATIVE_TYPES = ["checkbox", "radio", "range", "color", "file", "date", "time"];

/** Stable class names: CSS-module hashes cut to the local name, state and generated classes left out. */
export function stableClasses(element) {
  if (element === null || element === undefined || element.classList === undefined) return [];
  const out = [];
  for (const raw of element.classList) {
    const moduled = MODULE_CLASS.exec(raw);
    const name = moduled === null ? raw : moduled[1];
    if (STATE_CLASS.test(name) || /\d{3,}/u.test(name) || name.startsWith("a11y-lab")) continue;
    out.push(name);
  }
  return [...new Set(out)].sort();
}

function inputRole(element) {
  const type = (element.getAttribute("type") ?? "text").toLowerCase();
  return INPUT_ROLES[type] ?? "textbox";
}

export function implicitRole(element) {
  const tag = element.tagName.toLowerCase();
  if (tag === "input") return inputRole(element);
  if (tag === "select") return element.multiple ? "listbox" : "combobox";
  if ((tag === "a" || tag === "area") && element.hasAttribute("href")) return "link";
  if (/^h[1-6]$/u.test(tag)) return "heading";
  return TAG_ROLES[tag] ?? tag;
}

export function role(element) {
  const explicit = (element.getAttribute("role") ?? "").trim();
  return explicit === "" ? implicitRole(element) : explicit.split(/\s+/u)[0];
}

function textOf(element) {
  return (element.textContent ?? "").replaceAll(/\s+/gu, " ").trim();
}

function labelledByText(element) {
  const ids = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/u).filter(Boolean);
  return ids
    .map((id) => document.getElementById(id))
    .filter(Boolean)
    .map(textOf)
    .join(" ")
    .trim();
}

function labelsText(element) {
  return element.labels ? [...element.labels].map(textOf).join(" ").trim() : "";
}

function fallbackName(element) {
  return (
    element.getAttribute("title") ??
    element.getAttribute("placeholder") ??
    element.getAttribute("alt") ??
    ""
  ).trim();
}

/** A close approximation of the accessible name, for display and for replaying a path. */
export function accessibleName(element) {
  if (element === document.body || element === document.documentElement) return document.title;
  const sources = [
    () => (element.getAttribute("aria-label") ?? "").trim(),
    () => labelledByText(element),
    () => labelsText(element),
    () => textOf(element),
  ];
  for (const source of sources) {
    const name = source();
    if (name !== "") return name;
  }
  return fallbackName(element);
}

/** Only an author-given name: aria-label, aria-labelledby, a label, a title, placeholder or alt. */
function authoredName(element) {
  if (element === document.body || element === document.documentElement) return document.title;
  const label = (element.getAttribute("aria-label") ?? "").trim();
  if (label !== "") return label;
  return labelledByText(element) || labelsText(element) || fallbackName(element);
}

/**
 * The name a report shows. Text content names only controls that take their name from it (a
 * button, a link, a tab): the text of a paragraph, a message or a field's value never leaves the page.
 */
function reportName(element) {
  return NAME_FROM_CONTENT.includes(role(element))
    ? accessibleName(element)
    : authoredName(element);
}

/** Language-neutral attributes that tell two elements with the same classes apart. */
export function anchor(element) {
  const parts = [];
  for (const attribute of ["data-launcher", "data-window-id", "data-testid", "name", "type"]) {
    const value = element.getAttribute(attribute);
    // React's useId output (":r1:", "«r1»", "_r_1g_") changes with the component tree: never an anchor.
    if (
      value !== null &&
      /^[\w.:-]{1,40}$/u.test(value) &&
      !/^[:_«]r[_:]?[0-9a-z]+[_:»]?$/iu.test(value)
    ) {
      // A window id is its type, then an instance id after the first "-" or ":"; any other value
      // loses a trailing generated segment (one with a digit), so two runs give the same anchor.
      const stable =
        attribute === "data-window-id"
          ? value.split(/[-:]/u)[0]
          : value.replace(/[-:](?=[\w-]*\d)[\w-]{6,}$/u, "");
      parts.push(`${attribute}=${stable}`);
    }
  }
  const id = element.getAttribute("id");
  if (id !== null && /^[A-Za-z][A-Za-z-]{1,40}$/u.test(id)) parts.push(`id=${id}`);
  return parts.join(",");
}

function nearestClassed(element) {
  let node = element.parentElement;
  while (node !== null && stableClasses(node).length === 0) node = node.parentElement;
  return node;
}

function describe(element) {
  const rect = element.getBoundingClientRect();
  return {
    role: role(element),
    tag: element.tagName.toLowerCase(),
    classes: stableClasses(element),
    parentClasses: stableClasses(nearestClassed(element)),
    anchor: anchor(element),
    label: reportName(element).slice(0, 120),
    rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
  };
}

function isInert(element) {
  return element.closest("[inert]") !== null;
}

function isDisabled(element) {
  return element.matches(":disabled") || element.closest('[aria-disabled="true"]') !== null;
}

function isVisible(element) {
  if (!element.isConnected || isInert(element)) return false;
  const options = { opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true };
  if (typeof element.checkVisibility === "function" && !element.checkVisibility(options))
    return false;
  const rect = element.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function isFocusable(element) {
  return element.matches(FOCUSABLE) && !isDisabled(element) && !isInert(element);
}

/** Rendered, so it can take focus; a transparent control (opacity 0) can. */
function isRendered(element) {
  const options = { visibilityProperty: true };
  return typeof element.checkVisibility !== "function" || element.checkVisibility(options);
}

/** An image-map link has no box of its own. Its associated image supplies the rendered box. */
function hasRenderedMapImage(area) {
  const name = area.closest("map[name]")?.getAttribute("name");
  if (!name) return false;
  const images = area.getRootNode().querySelectorAll(`img[usemap="#${CSS.escape(name)}"]`);
  return [...images].some((image) => isRendered(image) && !isInert(image));
}

/** In the Tab order: focusable, rendered and not taken out of it with a negative tabindex. */
function tabReachable(element) {
  if (!isFocusable(element)) return false;
  // Browser and DOM implementations disagree about the reflected index of implicit hosts.
  // Nested editable descendants need their own tabindex to enter the sequential order.
  if (!element.hasAttribute("tabindex")) {
    if (element.matches("audio[controls], video[controls]")) return isRendered(element);
    if (element.hasAttribute("contenteditable")) {
      const parent = element.parentElement?.closest("[contenteditable]");
      return (parent == null || parent.matches('[contenteditable="false"]')) && isRendered(element);
    }
  }
  if (element.tabIndex < 0) return false;
  return element.tagName === "AREA" ? hasRenderedMapImage(element) : isRendered(element);
}

/**
 * A control around the element that Tab reaches. Only controls count: a window or a region that takes
 * focus (tabindex 0 or -1) does not make a pointer-only element inside it operable from the keyboard.
 */
function insideControl(element) {
  const around = element.parentElement?.closest(INTERACTIVE_SELECTOR) ?? null;
  return around !== null && (tabReachable(around) || inFocusedComposite(around));
}

/**
 * A control inside the element that Tab reaches (a button in a clickable card). It may do what the
 * element does or something else, so it never exempts the element: a person judges it.
 */
function holdsControl(element) {
  return [...element.querySelectorAll(INTERACTIVE_SELECTOR)].some(tabReachable);
}

/**
 * Tab reaches the focusable container or one of its members, or a control that drives the container.
 * A container with `tabindex="-1"` and nothing else in the Tab order is no way in.
 */
function hasKeyboardEntry(container) {
  const members = () => [...container.querySelectorAll(MEMBER_SELECTOR)];
  if (isFocusable(container) && (tabReachable(container) || members().some(tabReachable)))
    return true;
  const id = container.getAttribute("id");
  if (id === null) return false;
  const escaped = CSS.escape(id);
  const drivers = `[aria-controls~="${escaped}"], [aria-owns~="${escaped}"]`;
  return [...document.querySelectorAll(drivers)].some(tabReachable);
}

/** A member of a composite widget that the keyboard can enter. */
function inFocusedComposite(element) {
  const member = element.closest(MEMBER_SELECTOR);
  const container = member === null ? null : member.closest(COMPOSITE_SELECTOR);
  return container !== null && hasKeyboardEntry(container);
}

/**
 * A label of a form control (by `for` or by wrapping it) whose control Tab reaches or that is
 * disabled: the label acts, or is inert, with it. A label around an unreachable control (a hidden
 * custom toggle with tabindex -1) stays pointer-only.
 */
function isLabelForControl(element) {
  const control = element.tagName === "LABEL" ? element.control : null;
  return (
    control !== null && control !== undefined && (isDisabled(control) || tabReachable(control))
  );
}

/** Inside a member of a composite (a tree item, say) whose members take focus in turn. */
function inRovingComposite(element) {
  const member = element.closest(MEMBER_SELECTOR);
  const container = member === null ? null : member.closest(COMPOSITE_SELECTOR);
  if (container === null) return false;
  return [...container.querySelectorAll(MEMBER_SELECTOR)].some(
    (item) => item.getAttribute("tabindex") === "0" || isFocusable(item),
  );
}

function pointerOnlyCandidate(element) {
  if (!isVisible(element) || isDisabled(element)) return false;
  if (getComputedStyle(element).cursor !== "pointer") return false;
  const parent = element.parentElement;
  if (parent !== null && getComputedStyle(parent).cursor === "pointer") return false;
  if (tabReachable(element) || insideControl(element)) return false;
  return !inFocusedComposite(element) && !isLabelForControl(element);
}

/**
 * The name a pointer-only element shows in the report. A small one acts as a control, so a short
 * text is its name as a button's would be; a large area (a drop zone, a backdrop) or a long text is
 * content, which never leaves the page: only an author-given name is used then.
 */
function pointerOnlyName(element, large) {
  const name = accessibleName(element);
  return large || name.length > POINTER_NAME_MAX ? authoredName(element) : name;
}

/** Visible elements with a pointer cursor that the keyboard cannot reach (2.1.1). */
export function pointerOnly(root) {
  const area = window.innerWidth * window.innerHeight;
  return [...root.querySelectorAll("*")].filter(pointerOnlyCandidate).map((element) => {
    const rect = element.getBoundingClientRect();
    const large = rect.width * rect.height > area * 0.25;
    return {
      ...describe(element),
      label: pointerOnlyName(element, large).slice(0, 120),
      uncertain: large,
      roving: !large && inRovingComposite(element),
      holdsControl: holdsControl(element),
      // Hidden from assistive technology on purpose: a pointer duplicate of a keyboard control (a
      // tree caret) or a drag target, which a person judges.
      ariaHidden: element.closest('[aria-hidden="true"]') !== null,
    };
  });
}

function positiveTabindex(root) {
  return [...root.querySelectorAll("[tabindex]")]
    .filter((element) => Number(element.getAttribute("tabindex")) > 0 && isVisible(element))
    .map(describe);
}

/**
 * Whether a focusable element takes pointer input as a 2.5.8 target. Never with pointer-events
 * none (a drop zone that wakes only during a drag). A Tab stop with a widget role (a splitter, a
 * grid cell) always counts; a plain element without a native or interactive role (a scroll
 * region only Tab reaches) only when its cursor says it acts; neither as a script focus target
 * (tabindex -1).
 */
export function acceptsPointer(element) {
  const style = getComputedStyle(element);
  if (style.pointerEvents === "none") return false;
  const elementRole = role(element);
  if (element.matches(INTERACTIVE_SELECTOR) || INTERACTIVE_ROLES.includes(elementRole)) return true;
  if (element.isContentEditable === true) return true;
  if (element.getAttribute("tabindex") === "-1") return false;
  return WIDGET_STOP_ROLES.includes(elementRole) || !["", "auto", "default"].includes(style.cursor);
}

function isTarget(element) {
  if (!element.matches(TARGET_SELECTOR) || !isVisible(element) || isDisabled(element)) return false;
  if (["dialog", "region", "group", "tabpanel"].includes(role(element))) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) return false;
  return acceptsPointer(element);
}

function isInlineInText(element) {
  if (getComputedStyle(element).display !== "inline") return false;
  const parent = element.parentElement;
  if (parent === null) return false;
  return [...parent.childNodes].some(
    (node) =>
      node !== element && node.nodeType === Node.TEXT_NODE && node.textContent.trim().length > 0,
  );
}

function isUnstyledNative(element) {
  if (element.tagName !== "INPUT") return false;
  const type = (element.getAttribute("type") ?? "text").toLowerCase();
  return NATIVE_TYPES.includes(type) && getComputedStyle(element).appearance !== "none";
}

/** True when a circle of `radius` around (cx, cy) overlaps the rectangle. */
export function circleHitsRect(cx, cy, radius, rect) {
  const nx = Math.max(rect.left, Math.min(cx, rect.right));
  const ny = Math.max(rect.top, Math.min(cy, rect.bottom));
  return (cx - nx) ** 2 + (cy - ny) ** 2 < radius ** 2;
}

export function isUndersized(rect) {
  return rect.width + 0.01 < MIN_TARGET_SIZE || rect.height + 0.01 < MIN_TARGET_SIZE;
}

function centre(rect) {
  return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
}

/**
 * The spacing test of 2.5.8 for one undersized target against the others: `crowded` when its 24 px
 * circle meets an unrelated target or an undersized target's circle, `nested` when that happens
 * only with a target it contains or sits in.
 */
export function spacingVerdict(entry, others) {
  const own = centre(entry.rect);
  let crowded = false;
  let nested = false;
  for (const other of others) {
    if (other === entry) continue;
    const theirs = centre(other.rect);
    const circles =
      isUndersized(other.rect) && (own.x - theirs.x) ** 2 + (own.y - theirs.y) ** 2 < 24 ** 2;
    if (!circles && !circleHitsRect(own.x, own.y, 12, other.rect)) continue;
    if (other.related) nested = true;
    else crowded = true;
  }
  return { crowded, nested };
}

function inViewport(rect) {
  return (
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < window.innerWidth &&
    rect.top < window.innerHeight
  );
}

/** Targets under 24 by 24 CSS pixels that fail the spacing test of 2.5.8. */
function targetSize(root) {
  const entries = [...root.querySelectorAll("*")]
    .filter(isTarget)
    .map((element) => ({ element, rect: element.getBoundingClientRect() }))
    .filter((entry) => inViewport(entry.rect));
  const out = [];
  for (const entry of entries) {
    if (
      !isUndersized(entry.rect) ||
      isInlineInText(entry.element) ||
      isUnstyledNative(entry.element)
    )
      continue;
    const others = entries
      .map((other) => ({
        rect: other.rect,
        related: other.element.contains(entry.element) || entry.element.contains(other.element),
        self: other === entry,
      }))
      .filter((other) => !other.self);
    const verdict = spacingVerdict(entry, others);
    if (verdict.crowded || verdict.nested)
      out.push({ ...describe(entry.element), uncertain: !verdict.crowded });
  }
  return out;
}

/** A modal dialog or an open popover: the browser draws it above the page, no ancestor clips it. */
function inTopLayer(element) {
  if (element.tagName === "DIALOG" && element.matches(":modal")) return true;
  return element.hasAttribute("popover") && element.matches(":popover-open");
}

/** Whether a box is the reference of `position: absolute` or `fixed` elements in it. */
function containsPositioned(style, position) {
  if (position === "absolute" && style.position !== "static") return true;
  const effects = [
    style.transform,
    style.translate,
    style.rotate,
    style.scale,
    style.perspective,
    style.filter,
    style.backdropFilter,
  ];
  return (
    effects.some((value) => value !== undefined && value !== "" && value !== "none") ||
    /paint|layout|strict|content/u.test(style.contain ?? "") ||
    /transform|translate|rotate|scale|perspective|filter/u.test(style.willChange ?? "")
  );
}

/** Whether an element is positioned against something outside this ancestor, so the ancestor cannot clip it. */
function leavesBox(element, style) {
  const { position } = getComputedStyle(element);
  if (position !== "absolute" && position !== "fixed") return false;
  return !containsPositioned(style, position);
}

function clipsContent(node, style) {
  // Overflow has no effect on an inline box, whose client size is 0, so it cannot cut anything off.
  // An outer <svg> computes as inline too, but clips like any replaced box.
  const inlineBox = style.display === "inline" && !(node instanceof SVGSVGElement);
  if (style.display === "contents" || inlineBox) return false;
  if (node === document.body && pageTakesBody()) return false;
  return style.overflowX !== "visible" || style.overflowY !== "visible";
}

/** Whether the page shows the body's overflow as its own: the root element leaves it visible. */
function pageTakesBody() {
  const style = getComputedStyle(document.documentElement);
  return style.overflowX === "visible" && style.overflowY === "visible";
}

/**
 * The ancestors that cut the element off: every box with a non-visible overflow around it, except one
 * that an absolutely or fixed positioned element (or one around it) leaves, and none above the top layer.
 */
function clipAncestors(element) {
  const out = [];
  let inner = element;
  let above = inTopLayer(element);
  let node = element.parentElement;
  while (node !== null && node !== document.documentElement && !above) {
    const style = getComputedStyle(node);
    if (!leavesBox(inner, style)) {
      if (clipsContent(node, style)) out.push(node);
      inner = node;
    }
    above = inTopLayer(node);
    node = node.parentElement;
  }
  return out;
}

/** The part of the element left after the viewport and every clipping ancestor. */
function visibleBox(element) {
  const box = element.getBoundingClientRect();
  let left = Math.max(box.left, 0);
  let top = Math.max(box.top, 0);
  let right = Math.min(box.right, window.innerWidth);
  let bottom = Math.min(box.bottom, window.innerHeight);
  for (const ancestor of clipAncestors(element)) {
    const clip = scrollPort(ancestor);
    const { overflowX, overflowY } = getComputedStyle(ancestor);
    // Content clips at the scroll port inside the border, and may clip in only one direction.
    if (overflowX !== "visible") {
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
    }
    if (overflowY !== "visible") {
      top = Math.max(top, clip.top);
      bottom = Math.min(bottom, clip.bottom);
    }
  }
  return { left, top, width: right - left, height: bottom - top };
}

/** The alpha of a computed colour: 0 for transparent, the value after "/" or rgba's fourth part. */
export function colourAlpha(value) {
  if (value === "transparent") return 0;
  const slash = /\/\s*([\d.]+)(%?)\s*\)$/u.exec(value);
  if (slash !== null) return Number(slash[1]) / (slash[2] === "%" ? 100 : 1);
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/u.exec(value);
  return rgba === null ? 1 : Number(rgba[1]);
}

/** Whether an element draws anything over what lies under it: a background, an image or text. */
function paints(element) {
  const style = getComputedStyle(element);
  if (Number(style.opacity) === 0 || style.visibility === "hidden") return false;
  if (PAINTING_TAGS.includes(element.tagName.toLowerCase())) return true;
  if (style.backgroundImage !== "none" || colourAlpha(style.backgroundColor) > 0) return true;
  return [...element.childNodes].some(
    (node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim() !== "",
  );
}

/**
 * Whether the element shows at a point: walking down from the topmost element there, it (or its own
 * content) comes before anything that paints. A transparent layer above it hides nothing.
 */
function topIsOwn(element, x, y) {
  for (const hit of document.elementsFromPoint(x, y)) {
    if (hit === element || element.contains(hit) || hit.contains(element)) return true;
    if (paints(hit)) return false;
  }
  return false;
}

/** Clipped to nothing with everything in it. */
function clippedAway(style) {
  const clipped = /^rect\(0(?:px)?,? 0(?:px)?,? 0(?:px)?,? 0(?:px)?\)$/u.test(style.clip);
  return clipped || /^inset\((?:50|100)%\)$/u.test(style.clipPath);
}

/** Clipped to nothing or drawn at one pixel: the visually-hidden pattern of a stand-in control. */
function visuallyHidden(element) {
  const rect = element.getBoundingClientRect();
  return clippedAway(getComputedStyle(element)) || rect.width * rect.height <= 1;
}

function isControl(element) {
  return isFocusable(element) || INTERACTIVE_ROLES.includes(role(element));
}

/**
 * How far to scroll so that a box from `start` to `end` shows between `from` and `to`, by the
 * shortest way (scrollIntoView's "nearest"); 0 when it already fits or spans both edges.
 */
export function nearestShift(start, end, from, to) {
  const before = start - from;
  const after = end - to;
  if (before < 0 && after < 0) return Math.max(before, after);
  if (before > 0 && after > 0) return Math.min(before, after);
  return 0;
}

/**
 * How far to scroll so that a box from `start` to `end` lies at a part of the way through `from` to `to`:
 * 0 at its start, 0.5 in its middle, 1 at its end.
 */
export function partShift(start, end, from, to, part) {
  return start - from - part * (to - from - (end - start));
}

function pageScroller() {
  return document.scrollingElement ?? document.documentElement;
}

/**
 * Whether a person can scroll a box in one direction ("overflowX" or "overflowY"). A script and focus
 * also scroll `overflow: hidden`, a person does not. The page scrolls unless the root element hides its
 * overflow, or the body, whose overflow the page takes over while the root element's is visible.
 */
function scrollsByHand(node, overflow) {
  const own = getComputedStyle(node)[overflow];
  if (node === pageScroller()) {
    const used = pageTakesBody() ? getComputedStyle(document.body)[overflow] : own;
    return used !== "hidden" && used !== "clip";
  }
  if (node === document.body && pageTakesBody()) return false;
  return own === "auto" || own === "scroll";
}

function axisScale(drawn, laidOut) {
  return laidOut > 0 ? drawn / laidOut : 1;
}

function svgViewBoxBounds(node, width, height) {
  const view = node.viewBox?.animVal;
  let left = 0;
  let top = 0;
  let w = width;
  let h = height;
  if (view?.width > 0 && view.height > 0) {
    const { align, meetOrSlice } = node.preserveAspectRatio.animVal;
    const fit = meetOrSlice === 2 ? Math.max : Math.min;
    const scale = fit(width / view.width, height / view.height);
    w = align === 1 ? view.width : width / scale;
    h = align === 1 ? view.height : height / scale;
    left = view.x + (view.width - w) * (((align - 2) % 3) / 2);
    top = view.y + (view.height - h) * (Math.floor((align - 2) / 3) / 2);
  }
  return { left, top, w, h };
}

// A nested SVG reports the extent of its artwork. Undo its viewBox fit before mapping
// the four viewport corners through its own screen transform (including parent transforms).
function nestedSvgPort(node) {
  if (!(node instanceof SVGSVGElement) || node.ownerSVGElement === null) return undefined;
  const matrix = node.getScreenCTM?.();
  if (!matrix) return undefined;
  const width = node.width.animVal.value;
  const height = node.height.animVal.value;
  if (width <= 0 || height <= 0) return undefined;
  const { left, top, w, h } = svgViewBoxBounds(node, width, height);
  const { a, b, c, d, e, f } = matrix;
  const xs = [];
  const ys = [];
  for (const x of [left, left + w]) {
    for (const y of [top, top + h]) {
      xs.push(a * x + c * y + e);
      ys.push(b * x + d * y + f);
    }
  }
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    top: Math.min(...ys),
    bottom: Math.max(...ys),
    scaleX: Math.hypot(a, b),
    scaleY: Math.hypot(c, d),
  };
}

/** The visible port and the scale of each axis, which can differ under a CSS transform. */
function scrollPort(node) {
  const { clientWidth, clientHeight } = node;
  if (node === pageScroller()) {
    return { left: 0, top: 0, right: clientWidth, bottom: clientHeight, scaleX: 1, scaleY: 1 };
  }
  const rect = node.getBoundingClientRect();
  const viewport = nestedSvgPort(node);
  if (viewport !== undefined) return viewport;
  if (!(node instanceof HTMLElement)) {
    const { left, top, right, bottom } = rect;
    return { left, top, right, bottom, scaleX: 1, scaleY: 1 };
  }
  const scaleX = axisScale(rect.width, node.offsetWidth);
  const scaleY = axisScale(rect.height, node.offsetHeight);
  const left = rect.left + node.clientLeft * scaleX;
  const top = rect.top + node.clientTop * scaleY;
  return {
    left,
    top,
    right: left + clientWidth * scaleX,
    bottom: top + clientHeight * scaleY,
    scaleX,
    scaleY,
  };
}

/** Brings the element into view as a person would: only boxes a person can scroll move. */
function scrollIntoReach(element, shift) {
  for (let node = element.parentElement; node !== null; node = node.parentElement) {
    const sideways = scrollsByHand(node, "overflowX");
    const upright = scrollsByHand(node, "overflowY");
    if (!sideways && !upright) continue;
    const port = scrollPort(node);
    const box = element.getBoundingClientRect();
    const left = sideways ? shift(box.left, box.right, port.left, port.right) : 0;
    const top = upright ? shift(box.top, box.bottom, port.top, port.bottom) : 0;
    if (left !== 0 || top !== 0) {
      node.scrollBy({ left: left / port.scaleX, top: top / port.scaleY, behavior: "instant" });
    }
  }
}

// A minimum-size hit area can still lose much of a longer label. Review a loss of more
// than a quarter of either dimension, separately from the pointer target size criterion.
function clippedAxis(visible, full) {
  return visible + 0.01 < Math.max(Math.min(full, MIN_TARGET_SIZE), full * 0.75);
}

/** A clear hit on a fragment still needs review when the whole control's centre is hidden. */
function shows(element) {
  const box = visibleBox(element);
  if (box.width < 1 || box.height < 1) return "lost";
  const visible = centre(box);
  if (!topIsOwn(element, visible.x, visible.y)) return "lost";
  const rect = element.getBoundingClientRect();
  const middle = centre(rect);
  const cut =
    clippedAxis(box.width, rect.width) ||
    clippedAxis(box.height, rect.height) ||
    ((middle.x !== visible.x || middle.y !== visible.y) && !topIsOwn(element, middle.x, middle.y));
  return cut ? "clipped" : "reached";
}

/**
 * Brings the element into view where it comes in, or at five places from the middle to the edges of
 * its boxes. A sliver at the first placement may show fully when a person scrolls further.
 */
function reachable(element) {
  const placed = [0.5, 0, 1, 0.25, 0.75].map(
    (part) => (start, end, from, to) => partShift(start, end, from, to, part),
  );
  let best = "lost";
  for (const shift of [nearestShift, ...placed]) {
    scrollIntoReach(element, shift);
    const state = shows(element);
    if (state === "reached") return state;
    if (state === "clipped") best = state;
  }
  return best;
}

/** Whether a box can scroll further to its left and to its right from where it is. */
function sidewaysRoom(box) {
  const at = box.scrollLeft;
  const moves = (left) => {
    box.scrollBy({ left, behavior: "instant" });
    const moved = Math.abs(box.scrollLeft - at) >= 1;
    box.scrollTo({ left: at, behavior: "instant" });
    return moved;
  };
  return { roomLeft: moves(-box.scrollWidth), roomRight: moves(box.scrollWidth) };
}

/** Whether a rectangle reaches past a side a box can scroll to, by more than a CSS pixel as drawn. */
function pastSides(rect, port) {
  if (rect.width * rect.height <= 1) return false;
  return (
    (port.roomRight && rect.right > port.right + port.scaleX) ||
    (port.roomLeft && rect.left < port.left - port.scaleX)
  );
}

function textPastSides(node, port) {
  if (node.textContent.trim() === "") return false;
  const range = document.createRange();
  range.selectNodeContents(node);
  return [...range.getClientRects()].some((rect) => pastSides(rect, port));
}

function ownTextPastSides(element, port) {
  return [...element.childNodes].some(
    (node) => node.nodeType === Node.TEXT_NODE && textPastSides(node, port),
  );
}

/** Whether an element shows nothing, whatever it contains. */
function drawsNothing(element) {
  const style = getComputedStyle(element);
  if (style.display === "none" || Number(style.opacity) === 0 || clippedAway(style)) return true;
  if (style.display === "contents" || typeof element.checkVisibility !== "function") return false;
  // Content the browser skips, as in a closed details element.
  return !element.checkVisibility();
}

/**
 * Whether an element of a scroll box is drawn in it and cut off sideways by nothing but that box: an
 * inner box that clips or scrolls keeps its content to itself, and a popup placed against something
 * outside the box does not scroll with it.
 */
function drawnIn(box, element) {
  const clip = clipAncestors(element).find(
    (node) => getComputedStyle(node).overflowX !== "visible",
  );
  if (clip !== box) return false;
  for (let node = element; node !== box; node = node.parentElement) {
    if (drawsNothing(node)) return false;
  }
  return true;
}

/** Whether an element, or its own text, reaches past the sides of a scroll port. */
function reachesPast(element, port) {
  const style = getComputedStyle(element);
  if (style.visibility !== "visible") return false;
  if (pastSides(element.getBoundingClientRect(), port)) return true;
  const cutsItself = style.overflowX !== "visible" && style.display !== "contents";
  return !cutsItself && ownTextPastSides(element, port);
}

/**
 * Whether drawn text or a drawn element of a scroll box reaches past its sides. The visually-hidden
 * pattern does not count; a box that scrolls only for something undrawn (a hidden tooltip) shows nothing
 * past its sides. A wrapper without a size, a box or visibility of its own can still hold drawn content.
 */
function showsPastSides(box, port) {
  if (ownTextPastSides(box, port)) return true;
  return [...box.querySelectorAll("*")].some(
    (element) => reachesPast(element, port) && drawnIn(box, element),
  );
}

/** Whether a scroll box shows its content past its sides; a text field's own text is no child node. */
function showsContent(box) {
  if (box.tagName === "TEXTAREA") return true;
  return showsPastSides(box, { ...scrollPort(box), ...sidewaysRoom(box) });
}

/** Inside a region folded to nothing (a collapsed section), which shows none of it. */
function foldedAway(element) {
  return clipAncestors(element).some((node) => {
    const { width, height } = node.getBoundingClientRect();
    const { overflowX, overflowY } = getComputedStyle(node);
    return (overflowX !== "visible" && width < 1) || (overflowY !== "visible" && height < 1);
  });
}

/** Every visible box of the surface, the surface itself included, that scrolls horizontally. */
function scrollersX(root) {
  return [root, ...root.querySelectorAll("*")]
    .filter(
      (element) =>
        element.scrollWidth > element.clientWidth + 1 &&
        scrollsByHand(element, "overflowX") &&
        isVisible(element) &&
        !foldedAway(element),
    )
    .map((element) => ({
      ...describe(element),
      twoD:
        element.closest(TWO_D_SELECTOR) !== null || element.querySelector(TWO_D_SELECTOR) !== null,
      showsContent: showsContent(element),
    }));
}

function scrollFacts(root) {
  const page = pageScroller();
  return {
    pageScrollsX: page.scrollWidth > page.clientWidth + 1 && scrollsByHand(page, "overflowX"),
    scrollersX: scrollersX(root),
    twoD: root.querySelector(TWO_D_SELECTOR) !== null,
  };
}

/** How large the surface is drawn relative to its layout size: below 1 when an ancestor scales it. */
function drawnScale(root) {
  return axisScale(root.getBoundingClientRect().width, root.offsetWidth);
}

/** Every scrolled or scrollable box and the page, so a measurement can put them back. */
function scrollPositions() {
  const boxes = [...document.querySelectorAll("*")].filter(
    (element) =>
      element.scrollHeight > element.clientHeight || element.scrollWidth > element.clientWidth,
  );
  const saved = boxes.map((element) => [element, element.scrollLeft, element.scrollTop]);
  const page = [window.scrollX, window.scrollY];
  return () => {
    // A box that began to overflow in between was at its start.
    const known = new Set(boxes);
    for (const element of document.querySelectorAll("*")) {
      if (!known.has(element) && (element.scrollLeft !== 0 || element.scrollTop !== 0))
        element.scrollTo({ left: 0, top: 0, behavior: "instant" });
    }
    for (const [element, left, top] of saved) element.scrollTo({ left, top, behavior: "instant" });
    window.scrollTo({ left: page[0], top: page[1], behavior: "instant" });
  };
}

/**
 * Remembers every scroll position until `restoreScroll`. Focus scrolls boxes a person cannot scroll
 * back (overflow: hidden), so a Tab walk would leave controls out of reach for what is measured next.
 */
function keepScroll() {
  window.__a11yLabRestoreScroll = scrollPositions();
}

function restoreScroll() {
  window.__a11yLabRestoreScroll?.();
  delete window.__a11yLabRestoreScroll;
}

/** Laid-out, hidden and lost controls; every scroll position is restored afterwards. */
function layout(root) {
  const restore = scrollPositions();
  try {
    return layoutFacts(root);
  } finally {
    restore();
  }
}

function layoutFacts(root) {
  const laidOut = [];
  const hidden = [];
  const lost = [];
  const clipped = [];
  // Before the controls are scrolled into view: the report frames each box where it is drawn.
  const drawn = { root: describe(root), ...scrollFacts(root) };
  for (const element of root.querySelectorAll(TARGET_SELECTOR)) {
    if (!isControl(element) && !isVisible(element)) continue;
    if (!isVisible(element)) {
      hidden.push(describe(element));
      continue;
    }
    const described = describe(element);
    laidOut.push(described);
    const state = reachable(element);
    if (state === "lost") lost.push(described);
    if (state === "clipped") clipped.push(described);
  }
  return {
    laidOut,
    hidden,
    lost,
    clipped,
    ...drawn,
    scale: drawnScale(root),
  };
}

function sampleObscured(element) {
  if (!isVisible(element) || visuallyHidden(element)) return "hidden";
  const box = visibleBox(element);
  if (box.width < 1 || box.height < 1) return "offscreen";
  const left = box.left;
  const top = box.top;
  const right = box.left + box.width;
  const bottom = box.top + box.height;
  const xs = [left + 1, (left + right) / 2, right - 1];
  const ys = [top + 1, (top + bottom) / 2, bottom - 1];
  return xs.some((x) => ys.some((y) => topIsOwn(element, x, y))) ? "visible" : "covered";
}

function markStop(element) {
  let stop = element.getAttribute("data-a11y-lab-stop");
  if (stop === null) {
    window.__a11yLabStops = (window.__a11yLabStops ?? 0) + 1;
    stop = String(window.__a11yLabStops);
    element.setAttribute("data-a11y-lab-stop", stop);
  }
  return stop;
}

/** Native radio groups have one Tab entry. With no selection, any eligible member represents it. */
function radioTabStops(element, root) {
  if (!element.matches('input[type="radio"]') || element.name === "") return [element];
  const group = [...element.getRootNode().querySelectorAll('input[type="radio"]')].filter(
    (radio) => radio.name === element.name && radio.form === element.form,
  );
  const checked = group.find((radio) => radio.checked);
  if (checked && tabReachable(checked)) return checked === element ? [element] : [];
  const available = group.filter((radio) => root.contains(radio) && tabReachable(radio));
  return available[0] === element ? available : [];
}

/** The rendered, enabled controls eligible for sequential focus in the measured surface. */
function tabInventory(root) {
  // The surface may have closed since the Tab walk: that is not the same as having no stops.
  if (root === null) return null;
  const groups = [];
  for (const element of root.querySelectorAll(FOCUSABLE)) {
    if (!tabReachable(element)) continue;
    const stops = radioTabStops(element, root);
    if (stops.length > 0) groups.push({ stops: stops.map(markStop), element: describe(element) });
  }
  return groups;
}

function isModal(root) {
  return root.matches(":modal") || root.getAttribute("aria-modal") === "true";
}

/** The focused element: where it is relative to the surface, and whether anything hides it. */
function focusInfo(rootSelector) {
  const root = document.querySelector(rootSelector);
  const rootOpen = root !== null && isVisible(root);
  const rootModal = root !== null && isModal(root);
  const active = document.activeElement;
  if (active === null || active === document.body || active === document.documentElement) {
    return {
      onBody: true,
      inRoot: false,
      rootOpen,
      rootModal,
      documentHasFocus: document.hasFocus(),
    };
  }
  const rect = active.getBoundingClientRect();
  return {
    onBody: false,
    stop: markStop(active),
    inRoot: root !== null && (root === active || root.contains(active)),
    rootOpen,
    rootModal,
    obscured: sampleObscured(active),
    clip: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    element: describe(active),
  };
}

/** Takes focus away; answers whether it stayed away (a focus handler may put it straight back). */
function blurActive() {
  const active = document.activeElement;
  if (active !== null && active !== document.body && typeof active.blur === "function")
    active.blur();
  return document.activeElement !== active;
}

function focusStop(stop) {
  const element = document.querySelector(`[data-a11y-lab-stop="${CSS.escape(stop)}"]`);
  if (element === null) return false;
  element.focus({ preventScroll: true });
  return document.activeElement === element;
}

/**
 * Waits for running finite animations, at most SETTLE_LIMIT_MS: a paused animation never finishes.
 * Returns false when the bound cut the wait short.
 */
async function settle() {
  const finite = document
    .getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity);
  const done = Promise.allSettled(finite.map((animation) => animation.finished)).then(() => true);
  const bound = new Promise((resolve) => setTimeout(() => resolve(false), SETTLE_LIMIT_MS));
  const settled = await Promise.race([done, bound]);
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  return settled;
}

/** The motion properties an animation changes: its transition property and its keyframe keys. */
export function motionProperties(animation) {
  const keys = new Set();
  if (typeof animation.transitionProperty === "string") keys.add(animation.transitionProperty);
  for (const frame of animation.effect.getKeyframes()) {
    for (const key of Object.keys(frame)) if (!KEYFRAME_META.includes(key)) keys.add(key);
  }
  return [...keys].filter((key) => MOTION_PROPERTY.test(key)).sort();
}

function motionRecord(animation) {
  const target = animation.effect?.target;
  if (!(target instanceof Element)) return undefined;
  const properties = motionProperties(animation);
  if (properties.length === 0) return undefined;
  const timing = animation.effect.getComputedTiming();
  return {
    element: describe(target),
    properties,
    duration: Number(timing.duration) || 0,
    infinite: timing.iterations === Infinity,
  };
}

/** Records every motion animation that runs from now until `window.__a11yLabMotionStop` is set. */
function watchMotion() {
  const seen = new WeakSet();
  const records = [];
  window.__a11yLabMotion = records;
  window.__a11yLabMotionStop = false;
  const tick = () => {
    for (const animation of document.getAnimations()) {
      if (seen.has(animation) || animation.playState !== "running") continue;
      seen.add(animation);
      const record = motionRecord(animation);
      if (record !== undefined) records.push(record);
    }
    if (window.__a11yLabMotionStop !== true) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

const EXPORTED = {
  describe,
  isVisible,
  isFocusable,
  pointerOnly,
  positiveTabindex,
  targetSize,
  layout,
  focusInfo,
  tabInventory,
  blurActive,
  focusStop,
  settle,
  watchMotion,
  keepScroll,
  restoreScroll,
};

const HELPERS = [
  pointerOnlyName,
  isRendered,
  hasRenderedMapImage,
  tabReachable,
  scrollPositions,
  layoutFacts,
  stableClasses,
  inputRole,
  implicitRole,
  role,
  textOf,
  labelledByText,
  labelsText,
  fallbackName,
  accessibleName,
  authoredName,
  reportName,
  anchor,
  nearestClassed,
  isInert,
  isDisabled,
  insideControl,
  holdsControl,
  inRovingComposite,
  hasKeyboardEntry,
  inFocusedComposite,
  isLabelForControl,
  pointerOnlyCandidate,
  acceptsPointer,
  isTarget,
  isInlineInText,
  isUnstyledNative,
  circleHitsRect,
  isUndersized,
  centre,
  spacingVerdict,
  inViewport,
  inTopLayer,
  containsPositioned,
  pageTakesBody,
  leavesBox,
  clipsContent,
  clipAncestors,
  visibleBox,
  colourAlpha,
  paints,
  topIsOwn,
  clippedAway,
  visuallyHidden,
  isControl,
  nearestShift,
  partShift,
  pageScroller,
  scrollsByHand,
  axisScale,
  svgViewBoxBounds,
  nestedSvgPort,
  scrollPort,
  scrollIntoReach,
  clippedAxis,
  shows,
  reachable,
  sidewaysRoom,
  pastSides,
  textPastSides,
  ownTextPastSides,
  drawsNothing,
  drawnIn,
  reachesPast,
  showsPastSides,
  showsContent,
  foldedAway,
  scrollersX,
  scrollFacts,
  drawnScale,
  sampleObscured,
  markStop,
  radioTabStops,
  isModal,
  motionProperties,
  motionRecord,
];

function constantsPrelude() {
  const regex = (value) =>
    `new RegExp(${JSON.stringify(value.source)}, ${JSON.stringify(value.flags)})`;
  return [
    `const FOCUSABLE = ${JSON.stringify(FOCUSABLE)};`,
    `const INTERACTIVE_ROLES = ${JSON.stringify(INTERACTIVE_ROLES)};`,
    `const TARGET_SELECTOR = ${JSON.stringify(TARGET_SELECTOR)};`,
    `const WIDGET_STOP_ROLES = ${JSON.stringify(WIDGET_STOP_ROLES)};`,
    `const COMPOSITE_SELECTOR = ${JSON.stringify(COMPOSITE_SELECTOR)};`,
    `const MEMBER_SELECTOR = ${JSON.stringify(MEMBER_SELECTOR)};`,
    `const STATE_CLASS = ${regex(STATE_CLASS)};`,
    `const MODULE_CLASS = ${regex(MODULE_CLASS)};`,
    `const TWO_D_SELECTOR = ${JSON.stringify(TWO_D_SELECTOR)};`,
    `const MOTION_PROPERTY = ${regex(MOTION_PROPERTY)};`,
    `const KEYFRAME_META = ${JSON.stringify(KEYFRAME_META)};`,
    `const INPUT_ROLES = ${JSON.stringify(INPUT_ROLES)};`,
    `const TAG_ROLES = ${JSON.stringify(TAG_ROLES)};`,
    `const INTERACTIVE_SELECTOR = ${JSON.stringify(INTERACTIVE_SELECTOR)};`,
    `const NAME_FROM_CONTENT = ${JSON.stringify(NAME_FROM_CONTENT)};`,
    `const SETTLE_LIMIT_MS = ${String(SETTLE_LIMIT_MS)};`,
    `const POINTER_NAME_MAX = ${String(POINTER_NAME_MAX)};`,
    `const PAINTING_TAGS = ${JSON.stringify(PAINTING_TAGS)};`,
    `const NATIVE_TYPES = ${JSON.stringify(NATIVE_TYPES)};`,
    `const MIN_TARGET_SIZE = ${MIN_TARGET_SIZE};`,
  ].join("\n");
}

export const PAGE_LIBRARY_SOURCE = [
  "(() => {",
  constantsPrelude(),
  ...[...HELPERS, ...Object.values(EXPORTED)].map((fn) => fn.toString()),
  `window.__a11yLab = Object.freeze({ ${Object.keys(EXPORTED).join(", ")} });`,
  "})();",
].join("\n");

/** Installs the library into the current document unless it is already there. */
export async function installPageLibrary(page) {
  const present = await page.evaluate(() => "__a11yLab" in window);
  if (!present) await page.evaluate(PAGE_LIBRARY_SOURCE);
}
