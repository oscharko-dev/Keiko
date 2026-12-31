// @vitest-environment jsdom
// Accessibility lab (#4958): the in-page helpers (signatures, roles, names, the 2.5.8 spacing geometry,
// motion properties), the layout facts on test pages that give their own geometry, the assembled page
// script, and the pure verdicts of the layout, motion and negative-control measurements. jsdom has no
// layout: that the same rules hold for what a browser draws is the negative control's part.
/* global document, window, Element, Range, getComputedStyle */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inventoryOf, layoutObservations } from "../testing/accessibility-lab/measure-layout.mjs";
import {
  MOTION_THRESHOLD_MS,
  motionObservations,
} from "../testing/accessibility-lab/measure-motion.mjs";
import { measurementContext } from "../testing/accessibility-lab/bench-run.mjs";
import { measureAxe } from "../testing/accessibility-lab/measure-axe.mjs";
import { measureWalk } from "../testing/accessibility-lab/measure-keyboard.mjs";
import { PLANTED, evaluateControl } from "../testing/accessibility-lab/negative-control.mjs";
import {
  PAGE_LIBRARY_SOURCE,
  acceptsPointer,
  accessibleName,
  anchor,
  colourAlpha,
  circleHitsRect,
  implicitRole,
  isUndersized,
  motionProperties,
  nearestShift,
  partShift,
  pointerOnly,
  role,
  spacingVerdict,
  stableClasses,
} from "../testing/accessibility-lab/page-lib.mjs";

function html(markup) {
  document.body.innerHTML = markup;
  return document.body.firstElementChild;
}

function rect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

describe("accessibility lab element signatures", () => {
  it("keeps the local name of CSS-module classes and drops state and generated classes", () => {
    const element = html(
      '<div class="DhEEva_cmpOutline rail-btn is-active selected css-123456 a11y-lab-mark plain"></div>',
    );
    expect(stableClasses(element)).toEqual(["cmpOutline", "plain", "rail-btn"]);
    const camel = html(
      '<div class="DhEEva_cmpTab cmpSelected profileCurrent cmpActive tabIsOpen top-bar"></div>',
    );
    expect(stableClasses(camel)).toEqual(["cmpTab", "top-bar"]);
    expect(stableClasses(null)).toEqual([]);
  });

  it("derives implicit roles like the accessibility tree", () => {
    expect(implicitRole(html("<button></button>"))).toBe("button");
    expect(implicitRole(html('<a href="#x">x</a>'))).toBe("link");
    expect(implicitRole(html("<a>x</a>"))).toBe("a");
    expect(implicitRole(html('<input type="checkbox">'))).toBe("checkbox");
    expect(implicitRole(html('<input type="email">'))).toBe("textbox");
    expect(implicitRole(html("<select multiple></select>"))).toBe("listbox");
    expect(implicitRole(html("<select></select>"))).toBe("combobox");
    expect(implicitRole(html("<h3>x</h3>"))).toBe("heading");
    expect(role(html('<div role=" tab extra"></div>'))).toBe("tab");
    expect(role(html('<div role=""></div>'))).toBe("div");
  });

  it("approximates the accessible name in the order the specification gives", () => {
    expect(accessibleName(html('<button aria-label=" Close ">x</button>'))).toBe("Close");
    document.body.innerHTML =
      '<span id="l1">Lab</span><span id="l2">chat</span><div aria-labelledby="l1 l2 missing"></div>';
    expect(accessibleName(document.querySelector("div"))).toBe("Lab chat");
    document.body.innerHTML = '<label for="i">Name</label><input id="i">';
    expect(accessibleName(document.querySelector("input"))).toBe("Name");
    expect(accessibleName(html("<button>  Open \n Files </button>"))).toBe("Open Files");
    expect(accessibleName(html('<input placeholder="Search">'))).toBe("Search");
    expect(accessibleName(html("<div></div>"))).toBe("");
    document.title = "Keiko";
    document.body.innerHTML = "<script>var t = 1;</script><p>text</p>";
    expect(accessibleName(document.body)).toBe("Keiko");
  });

  it("exempts labels of controls and driven list boxes, and reviews controls hidden from assistive technology", () => {
    const restore = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 20,
      bottom: 20,
      width: 20,
      height: 20,
    });
    try {
      document.body.innerHTML = `<div id="root">
        <label style="cursor: pointer"><input type="checkbox" disabled /> Select all</label>
        <input type="search" aria-controls="cmds" />
        <select id="cmds" size="2" tabindex="-1"><option style="cursor: pointer">One</option></select>
        <span aria-hidden="true"><button tabindex="-1" style="cursor: pointer" aria-label="Expand folder"></button></span>
        <label style="cursor: pointer"><input type="checkbox" tabindex="-1" /> Notify me</label>
      </div>`;
      const found = pointerOnly(document.getElementById("root"));
      expect(found.map((element) => [element.label, element.ariaHidden])).toEqual([
        ["Expand folder", true],
        ["Notify me", false],
      ]);
    } finally {
      Element.prototype.getBoundingClientRect = restore;
    }
  });

  it("exempts members of a composite only when the keyboard can enter it", () => {
    const restore = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 20,
      bottom: 20,
      width: 20,
      height: 20,
    });
    try {
      const member = (label) =>
        `<div role="option" tabindex="-1" aria-label="${label}" style="cursor: pointer"></div>`;
      document.body.innerHTML = `<div id="root">
        <div role="listbox" tabindex="-1">${member("Unreachable container")}</div>
        <button disabled aria-controls="a">Open</button>
        <div role="listbox" id="a" tabindex="-1">${member("Disabled controller")}</div>
        <button tabindex="-1" aria-owns="b">Open</button>
        <div role="listbox" id="b">${member("Unreachable controller")}</div>
        <input type="search" aria-controls="c" />
        <div role="listbox" id="c" tabindex="-1">${member("Driven by a search field")}</div>
        <div role="listbox" tabindex="0">${member("Focusable container")}</div>
        <div role="listbox" tabindex="-1"><div role="option" tabindex="0"></div>${member("Roving member")}</div>
      </div>`;
      const found = pointerOnly(document.getElementById("root"));
      expect(found.map((element) => element.label)).toEqual([
        "Unreachable container",
        "Disabled controller",
        "Unreachable controller",
      ]);
    } finally {
      Element.prototype.getBoundingClientRect = restore;
    }
  });

  it("leaves disabled controls out of pointer-only and marks members of a roving composite", () => {
    const restore = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 20,
      bottom: 20,
      width: 20,
      height: 20,
    });
    try {
      document.body.innerHTML = `<div id="root">
        <button disabled style="cursor: pointer">Send</button>
        <div role="tree">
          <div role="treeitem" tabindex="0">src</div>
          <div role="treeitem"><span style="cursor: pointer">Expand</span></div>
        </div>
        <span style="cursor: pointer">Loose</span>
        <span style="cursor: pointer">A long message text that is content and never a control name at all</span>
        <div class="window" tabindex="0"><span style="cursor: pointer">In a window</span></div>
        <div role="button" tabindex="-1" style="cursor: pointer">Out of order</div>
        <button style="cursor: pointer"><span style="cursor: pointer">Inside a button</span></button>
      </div>`;
      const found = pointerOnly(document.getElementById("root"));
      expect(found.map((element) => [element.label, element.roving])).toEqual([
        ["Expand", true],
        ["Loose", false],
        ["", false],
        ["In a window", false],
        ["Out of order", false],
      ]);
    } finally {
      Element.prototype.getBoundingClientRect = restore;
    }
  });

  it("reports a clickable container whatever is inside it, as a review item when Tab reaches a control in it", () => {
    const restore = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = () => ({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 20,
      bottom: 20,
      width: 20,
      height: 20,
    });
    try {
      document.body.innerHTML = `<div id="root">
        <div aria-label="Card" style="cursor: pointer">Open <button>Pin</button></div>
        <div aria-label="Dead card" style="cursor: pointer">Open <button tabindex="-1">Pin</button></div>
        <div aria-label="Card around a region" style="cursor: pointer"><section tabindex="0">Text</section></div>
        <div role="button" tabindex="0" aria-label="Operable card" style="cursor: pointer">Open <button>Pin</button></div>
      </div>`;
      const found = pointerOnly(document.getElementById("root"));
      expect(found.map((element) => [element.label, element.holdsControl])).toEqual([
        ["Card", true],
        ["Dead card", false],
        ["Card around a region", false],
      ]);
    } finally {
      Element.prototype.getBoundingClientRect = restore;
    }
  });

  it("anchors on language-neutral attributes and drops instance ids", () => {
    expect(anchor(html('<button data-launcher="chat" type="button"></button>'))).toBe(
      "data-launcher=chat,type=button",
    );
    expect(anchor(html('<div data-window-id="chat-6f1c2d3e9a"></div>'))).toBe(
      "data-window-id=chat",
    );
    expect(anchor(html('<div data-window-id="chat-my0aktbp"></div>'))).toBe("data-window-id=chat");
    expect(anchor(html('<div data-testid="row-my0aktbp"></div>'))).toBe("data-testid=row");
    expect(anchor(html('<input name="_r_1g_" type="text">'))).toBe("type=text");
    expect(anchor(html('<input name=":r3:" type="text">'))).toBe("type=text");
    expect(anchor(html('<input name="query" type="text">'))).toBe("name=query,type=text");
    expect(anchor(html('<div data-testid="chat-composer"></div>'))).toBe(
      "data-testid=chat-composer",
    );
    expect(anchor(html('<div id="r12" data-testid="has space"></div>'))).toBe("");
    expect(anchor(html('<div id="main-nav"></div>'))).toBe("id=main-nav");
  });
});

describe("accessibility lab target-size geometry (2.5.8)", () => {
  it("counts only elements that take pointer input as targets", () => {
    document.body.innerHTML = `
      <button id="plain">Go</button>
      <button id="drop" tabindex="-1" style="pointer-events: none" aria-label="Drop tab left"></button>
      <section id="scroll" tabindex="0" aria-label="Commit draft"></section>
      <hr id="splitter" tabindex="0" style="cursor: col-resize" aria-label="Resize tree" />
      <div id="script" tabindex="-1" style="cursor: pointer"></div>
      <div id="custom" role="button" tabindex="0"></div>
      <div id="tokens" role="button foo" tabindex="-1"></div>
      <div id="cell" role="gridcell" tabindex="0"></div>
      <div id="roving" role="gridcell" tabindex="-1"></div>`;
    const verdict = (id) => acceptsPointer(document.getElementById(id));
    const ids = [
      "plain",
      "drop",
      "scroll",
      "splitter",
      "script",
      "custom",
      "tokens",
      "cell",
      "roving",
    ];
    expect(ids.map(verdict)).toEqual([true, false, false, true, false, true, true, true, false]);
  });

  it("measures the circle against the nearest point of a rectangle", () => {
    expect(circleHitsRect(10, 10, 12, rect(21, 0, 10, 10))).toBe(true);
    expect(circleHitsRect(10, 10, 12, rect(22, 0, 10, 10))).toBe(false);
    expect(circleHitsRect(10, 10, 12, rect(0, 0, 30, 30))).toBe(true);
  });

  it("calls a target undersized below 24 CSS pixels in either direction, with sub-pixel tolerance", () => {
    expect(isUndersized(rect(0, 0, 24, 24))).toBe(false);
    expect(isUndersized(rect(0, 0, 23.995, 24))).toBe(false);
    expect(isUndersized(rect(0, 0, 23.9, 40))).toBe(true);
    expect(isUndersized(rect(0, 0, 40, 16))).toBe(true);
  });

  it("finds a crowded target, spares a spaced one, and calls a nested one only nested", () => {
    const tiny = { rect: rect(0, 0, 16, 16) };
    expect(spacingVerdict(tiny, [{ rect: rect(18, 0, 16, 16), related: false }])).toEqual({
      crowded: true,
      nested: false,
    });
    expect(spacingVerdict(tiny, [{ rect: rect(40, 0, 16, 16), related: false }])).toEqual({
      crowded: false,
      nested: false,
    });
    expect(spacingVerdict(tiny, [{ rect: rect(0, 0, 200, 40), related: true }])).toEqual({
      crowded: false,
      nested: true,
    });
    expect(spacingVerdict(tiny, [tiny])).toEqual({ crowded: false, nested: false });
    expect(spacingVerdict(tiny, [])).toEqual({ crowded: false, nested: false });
  });

  it("meets the circles of two undersized targets whose rectangles stay clear", () => {
    const a = { rect: rect(0, 0, 4, 4) };
    // Centres 22 px apart: the rectangle is outside a's 12 px circle, but the circles overlap.
    expect(spacingVerdict(a, [{ rect: rect(22, 0, 4, 4), related: false }])).toEqual({
      crowded: true,
      nested: false,
    });
    expect(spacingVerdict(a, [{ rect: rect(25, 0, 4, 4), related: false }])).toEqual({
      crowded: false,
      nested: false,
    });
  });
});

describe("accessibility lab scrolling by hand", () => {
  it("moves a box by the shortest way into its scroll port, and not when it spans both edges", () => {
    expect(nearestShift(10, 20, 0, 100)).toBe(0);
    expect(nearestShift(-30, -10, 0, 100)).toBe(-30);
    expect(nearestShift(-5, 20, 0, 100)).toBe(-5);
    expect(nearestShift(150, 170, 0, 100)).toBe(70);
    expect(nearestShift(90, 110, 0, 100)).toBe(10);
    // Larger than the port: its nearer edge, or nothing when it already covers the port.
    expect(nearestShift(-300, -100, 0, 100)).toBe(-200);
    expect(nearestShift(150, 350, 0, 100)).toBe(150);
    expect(nearestShift(-50, 150, 0, 100)).toBe(0);
  });

  it("moves a box to a part of the way through its scroll port", () => {
    const shifts = (start, end) =>
      [0, 0.25, 0.5, 1].map((part) => partShift(start, end, 10, 110, part));
    expect(shifts(150, 170)).toEqual([140, 120, 100, 60]);
    expect(shifts(50, 70)).toEqual([40, 20, 0, -40]);
    // Larger than the port: its start, its middle or its end shows.
    expect(shifts(10, 210)).toEqual([0, 25, 50, 100]);
  });
});

/** The numbers from a `data-*` attribute of a test element. */
const numbers = (element, name) => element.getAttribute(name)?.split(",").map(Number);

function ancestors(element) {
  const parent = element.parentElement;
  return parent === null ? [] : [parent, ...ancestors(parent)];
}

/**
 * jsdom has no layout, so the test pages give it: `data-rect` (left, top, width, height), `data-client`
 * and `data-scroll` (inner and content width and height), `data-border`, `data-skipped` (as in closed
 * details) and `data-above` ("modal" or "popover": open above the page). Scrolling at once moves the
 * scroll position within its range; every point of the page shows the `data-cover` elements and below
 * them the `data-top` ones. Smooth scrolling has not moved anything when the next line runs.
 */
function installLayout() {
  const proto = Element.prototype;
  const given = (name, at) => ({
    configurable: true,
    get() {
      return numbers(this, name)?.[at] ?? 0;
    },
  });
  const sizes = {
    clientWidth: given("data-client", 0),
    clientHeight: given("data-client", 1),
    scrollWidth: given("data-scroll", 0),
    scrollHeight: given("data-scroll", 1),
    clientLeft: given("data-border", 0),
    clientTop: given("data-border", 0),
  };
  // jsdom defines the laid-out size itself, on HTMLElement, as 0.
  const offsets = {
    offsetWidth: given("data-offset", 0),
    offsetHeight: given("data-offset", 1),
  };
  const html = window.HTMLElement.prototype;
  const keptOffsets = Object.keys(offsets).map((name) => [
    name,
    Object.getOwnPropertyDescriptor(html, name),
  ]);
  const kept = ["getBoundingClientRect", "matches", ...Object.keys(sizes)].map((name) => [
    name,
    Object.getOwnPropertyDescriptor(proto, name),
  ]);
  const moves = [];
  const returns = [];
  const native = proto.matches;
  Object.defineProperties(proto, sizes);
  Object.defineProperties(html, offsets);
  proto.matches = function matches(selector) {
    const layer = { ":modal": "modal", ":popover-open": "popover" }[selector];
    return layer === undefined
      ? native.call(this, selector)
      : this.getAttribute("data-above") === layer;
  };
  const within = (value, content, inner) =>
    Math.min(Math.max(0, value), Math.max(0, content - inner));
  const move = (box, left, top, behavior) => {
    if (behavior !== "instant") return;
    box.scrollLeft = within(left, box.scrollWidth, box.clientWidth);
    box.scrollTop = within(top, box.scrollHeight, box.clientHeight);
  };
  proto.getBoundingClientRect = function place() {
    const [left, top, width, height] = numbers(this, "data-rect") ?? [0, 0, 20, 20];
    return { ...rect(left, top, width, height), x: left, y: top };
  };
  proto.scrollBy = function scrollBy({ left = 0, top = 0, behavior }) {
    moves.push({ box: this.className || this.tagName, left, top, behavior });
    move(this, this.scrollLeft + left, this.scrollTop + top, behavior);
  };
  proto.scrollTo = function scrollTo({ left = this.scrollLeft, top = this.scrollTop, behavior }) {
    returns.push({ box: this.className || this.tagName, left, top });
    move(this, left, top, behavior);
  };
  proto.checkVisibility = function checkVisibility(options = {}) {
    const own = getComputedStyle(this);
    if (own.display === "contents") return false;
    if (options.visibilityProperty && own.visibility !== "visible") return false;
    return [this, ...ancestors(this)].every((node) => {
      const style = getComputedStyle(node);
      if (style.display === "none" || node.hasAttribute("data-skipped")) return false;
      return !(options.opacityProperty && style.opacity === "0");
    });
  };
  Range.prototype.getClientRects = function getClientRects() {
    const [left, width] = numbers(this.startContainer.parentElement, "data-text") ?? [0, 900];
    return [rect(left, 0, width, 20)];
  };
  document.elementsFromPoint = () => [
    ...document.querySelectorAll("[data-cover]"),
    ...document.querySelectorAll("[data-top]"),
  ];
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  return {
    moves,
    returns,
    remove() {
      // First, so a spy on one of these stubs does not put the stub back.
      vi.restoreAllMocks();
      for (const [name, descriptor] of kept) Object.defineProperty(proto, name, descriptor);
      for (const [name, descriptor] of keptOffsets) {
        if (descriptor === undefined) Reflect.deleteProperty(html, name);
        else Object.defineProperty(html, name, descriptor);
      }
      delete proto.scrollBy;
      delete proto.scrollTo;
      delete proto.checkVisibility;
      delete Range.prototype.getClientRects;
      delete document.elementsFromPoint;
      for (const element of [document.documentElement, document.body]) {
        for (const name of ["style", "data-rect", "data-client", "data-scroll"]) {
          element.removeAttribute(name);
        }
      }
    },
  };
}

describe("accessibility lab layout facts", () => {
  let layout;

  beforeEach(() => {
    layout = installLayout();
    new Function(PAGE_LIBRARY_SOURCE)();
  });

  afterEach(() => layout.remove());

  /** The layout facts of the surface with this content. */
  function factsOf(markup, rootStyle = "") {
    document.body.innerHTML = `<section id="root" class="window" style="${rootStyle}">${markup}</section>`;
    return window.__a11yLab.layout(document.getElementById("root"));
  }

  const scrollers = (markup, rootStyle) =>
    factsOf(markup, rootStyle).scrollersX.map((box) => [
      box.classes.join("."),
      box.twoD,
      box.showsContent,
    ]);

  it.each([
    [25, 0],
    [111, 1],
  ])("clips a nested SVG by its transformed viewport at x=%i", (x, expected) => {
    document.body.innerHTML = `<section id="root">
      <svg data-rect="0,0,300,300" data-client="300,300">
        <svg style="overflow: hidden" data-rect="0,0,240,240" data-client="0,0">
          <foreignObject><button data-rect="${x},20,20,20" data-top>Nested</button></foreignObject>
        </svg>
      </svg></section>`;
    const nested = document.querySelector("svg svg");
    Object.defineProperties(nested, {
      width: { value: { animVal: { value: 50 } } },
      height: { value: { animVal: { value: 50 } } },
      getScreenCTM: { value: () => ({ a: 2, b: 0, c: 0, d: 2, e: 10, f: 10 }) },
    });
    const measured = window.__a11yLab.layout(document.getElementById("root"));
    expect(measured.lost).toHaveLength(expected);
  });

  it("finds every visible box that scrolls horizontally, with the 2-D exemption per box", () => {
    const wide = 'data-client="300" data-scroll="900"';
    const boxes = `
      <div class="body-box" style="overflow: auto" ${wide}><div>A long row</div></div>
      <div class="table-box" style="overflow: scroll" ${wide}><table></table></div>
      <div role="grid"><div class="grid-box" style="overflow-x: auto" ${wide}></div></div>
      <div class="cut-box" style="overflow: hidden" ${wide}></div>
      <div style="overflow: hidden" data-rect="0,0,300,0"><p><i class="folded-box" style="overflow: auto" ${wide}>A long row</i></p></div>
      <div style="overflow: hidden" data-rect="0,0,0,300"><i class="narrowed-box" style="overflow: auto" ${wide}>A long row</i></div>
      <div style="overflow-x: clip" data-rect="0,0,300,0"><i class="overhanging-box" style="overflow: auto" ${wide}>A long row</i></div>
      <div style="overflow-y: clip" data-rect="0,0,0,300"><i class="sideways-box" style="overflow: auto" ${wide}>A long row</i></div>
      <div class="closed-box" style="overflow: auto; opacity: 0" ${wide}>A long row</div>
      <div class="fitting-box" style="overflow: auto" data-client="300" data-scroll="301"></div>
      <div class="wider-box" style="overflow: auto" data-client="300" data-scroll="302"></div>`;
    expect(scrollers(boxes)).toEqual([
      ["body-box", false, true],
      ["table-box", true, false],
      ["grid-box", true, false],
      ["overhanging-box", false, true],
      ["sideways-box", false, true],
      ["wider-box", false, false],
    ]);
    document.body.innerHTML = `<section id="root" class="window" style="overflow-x: auto" ${wide}></section>`;
    const own = window.__a11yLab.layout(document.getElementById("root")).scrollersX;
    expect(own.map((box) => box.classes)).toEqual([["window"]]);
  });

  /** Whether a 300 pixel wide box with this content and this scroll position shows more past its sides. */
  function showsMore(content, { style = "", at = 0 } = {}) {
    document.body.innerHTML = `<section id="root"><div class="box" style="overflow: auto; ${style}"
      data-rect="0,0,300,50" data-client="300" data-scroll="900">${content}</div></section>`;
    document.querySelector(".box").scrollLeft = at;
    const { scrollersX } = window.__a11yLab.layout(document.getElementById("root"));
    expect(scrollersX).toHaveLength(1);
    return scrollersX[0].showsContent;
  }

  it.each([
    ["text", "A long row", true],
    ["blank text", "  ", false],
    ["text that ends at the edge", '<p data-text="0,301">Row</p>', false],
    ["an element", '<p data-rect="0,0,900,20"></p>', true],
    ["an element of one pixel", '<p data-rect="800,0,1,1"></p>', false],
    ["an element beside its start", '<p data-rect="-90,0,120,20"></p>', false],
    ["a transparent tooltip", '<p style="opacity: 0">A long row</p>', false],
    ["a hidden tooltip", '<p style="visibility: hidden">A long row</p>', false],
    ["a tooltip that is not laid out", '<p style="display: none">A long row</p>', false],
    ["text for screen readers", '<p style="clip-path: inset(50%)">A long row</p>', false],
    ["content the browser skips", "<p data-skipped><b>A long row</b></p>", false],
    ["an inner box that cuts it", '<p style="overflow: hidden">A long row</p>', false],
    ["content of an inner box", '<p style="overflow: hidden"><b>A long row</b></p>', false],
    [
      "content of an inner box that cuts up and down",
      '<p style="overflow-y: clip"><b>A long row</b></p>',
      true,
    ],
    [
      "text of an inner box that cuts up and down",
      '<p style="overflow-y: clip">A long row</p>',
      true,
    ],
    ["content of a transparent wrapper", '<p style="opacity: 0"><b>A long row</b></p>', false],
    ["text of a wrapper without a box", '<p style="display: contents">A long row</p>', true],
    [
      "text of a wrapper without a box that would cut it",
      '<p style="display: contents; overflow: hidden">A long row</p>',
      true,
    ],
    ["a wrapper without a box", '<p style="display: contents"><b>A long row</b></p>', true],
    ["a wrapper without a size", '<p data-rect="0,0,0,0"><b>A long row</b></p>', true],
    [
      "a visible part of a hidden wrapper",
      '<p style="visibility: hidden"><b style="visibility: visible">A long row</b></p>',
      true,
    ],
    ["a badge placed outside", '<b style="position: absolute">A long badge</b>', false],
  ])(
    "a box that scrolls horizontally for %s shows it past its sides: %s",
    (_name, content, shown) => {
      expect(showsMore(content)).toBe(shown);
    },
  );

  it("follows a placed element to the box it scrolls with", () => {
    const placed = (position) => `<b style="position: ${position}">A long badge</b>`;
    const style = "position: relative";
    expect(showsMore(placed("absolute"), { style })).toBe(true);
    expect(showsMore(placed("fixed"), { style })).toBe(false);
    // It leaves the inner box that cuts, not the outer one.
    const inner = `<p style="overflow: hidden">${placed("absolute")}</p>`;
    expect(showsMore(inner, { style })).toBe(true);
  });

  it("counts what lies on a side the box can still scroll to", () => {
    const row = (left, width) => `<p data-text="${left},${width}">Row</p>`;
    // Scrolled to its end: content before its start counts, what sticks out behind the end does not.
    expect(showsMore(row(-600, 900), { at: 600 })).toBe(true);
    expect(showsMore(row(-1, 301), { at: 600 })).toBe(false);
    expect(showsMore(row(0, 900), { at: 600 })).toBe(false);
    // Trying both sides puts the box back to where it was.
    expect(layout.returns.map(({ left }) => left)).toEqual(Array(layout.returns.length).fill(600));
    expect(document.querySelector(".box").scrollLeft).toBe(600);
  });

  it("counts the text of a scrolling text field, which is no child node", () => {
    const field =
      '<textarea class="field" style="overflow: auto" data-client="9" data-scroll="99">';
    expect(scrollers(`${field}</textarea>`)).toEqual([["field", false, true]]);
  });

  it("calls the page scrolling only where a person can scroll it", () => {
    document.documentElement.setAttribute("data-client", "320");
    document.documentElement.setAttribute("data-scroll", "900");
    expect(factsOf("").pageScrollsX).toBe(true);
    document.body.style.overflow = "auto hidden";
    expect(factsOf("").pageScrollsX).toBe(true);
    document.body.style.overflow = "hidden auto";
    expect(factsOf("").pageScrollsX).toBe(false);
    document.body.style.overflow = "";
    document.documentElement.setAttribute("data-scroll", "321");
    expect(factsOf("").pageScrollsX).toBe(false);
  });

  const PAGE = ["HTML", 500, 2000];
  const BOX = ["box", 400, 1900];
  it.each([
    ["visible", "visible", "overflow: auto", [BOX, PAGE]],
    ["visible", "auto", "overflow: auto", [BOX, PAGE]],
    ["visible", "hidden", "overflow: auto", [BOX]],
    ["hidden", "visible", "overflow: auto", [BOX]],
    ["hidden", "auto", "overflow: auto", [BOX, ["BODY", 500, 2000]]],
    ["clip", "visible", "overflow: auto", [BOX]],
    ["auto", "hidden", "overflow: auto", [BOX, PAGE]],
    ["hidden", "hidden", "overflow-x: hidden; overflow-y: auto", [["box", 0, 1900]]],
    ["hidden", "hidden", "overflow-x: auto; overflow-y: hidden", [["box", 400, 0]]],
    ["hidden", "hidden", "overflow: hidden", []],
  ])("root element %s, body %s, box with %s: moves %j", (html, body, own, expected) => {
    document.documentElement.style.overflow = html;
    document.body.style.overflow = body;
    // The control lies right of and below every box and the page, so each one a person can scroll moves:
    // once per place the bench tries, because the control never comes into view.
    // The port of a box starts at its rectangle and has no height, as jsdom reports none.
    const control = '<button data-rect="500,2000,1,1">Far</button>';
    document.body.innerHTML = `<div class="box" style="${own}" data-rect="100,100,0,0">${control}</div>`;
    document.body.setAttribute("data-rect", "0,0,0,0");
    layout.moves.length = 0;
    window.__a11yLab.layout(document.body);
    const reach = layout.moves.map(({ box, left, top }) => [box, left, top]);
    // Then to the middle, the start, the end and between them: the port is one pixel smaller here.
    const later = [0.5, 0, 1, 0.25, 0.75].flatMap((by) =>
      expected.map(([box, ...shifts]) => [
        box,
        ...shifts.map((shift) => (shift === 0 ? 0 : shift + by)),
      ]),
    );
    expect(reach).toEqual([...expected, ...later]);
    expect(layout.moves.every((move) => move.behavior === "instant")).toBe(true);
  });

  it("measures the way from inside the border of a box", () => {
    document.documentElement.style.overflow = "hidden";
    factsOf(`<div class="box" style="overflow: auto" data-rect="100,100,0,0" data-border="5">
      <button data-rect="500,2000,1,1">Far</button></div>`);
    expect(layout.moves[0]).toMatchObject({ box: "box", left: 395, top: 1895 });
  });

  const CLIP = 'data-rect="0,0,100,100"';
  const FAR = 'data-rect="500,10,20,20" data-top';
  // jsdom's own style sheet places dialogs and popovers and hides a popover it does not know as open.
  const PLAIN = "display: block; position: static; overflow: visible";
  const inBox = (box, control) =>
    `<div style="overflow: hidden; ${box}" ${CLIP}><button style="${control}" ${FAR}>Far</button></div>`;
  it.each([
    ["a control in its box", inBox("", ""), 1],
    ["an absolute control in a box that does not contain it", inBox("", "position: absolute"), 0],
    [
      "an absolute control in a positioned box",
      inBox("position: relative", "position: absolute"),
      1,
    ],
    ["a fixed control in a positioned box", inBox("position: relative", "position: fixed"), 0],
    ...[
      "transform: translateX(0)",
      "translate: 1px",
      "rotate: 1deg",
      "scale: 1",
      "perspective: 1px",
      "filter: blur(0)",
      "backdrop-filter: blur(0)",
      "contain: paint",
      "contain: strict",
      "contain: layout",
      "contain: content",
      "will-change: transform",
      "will-change: filter",
    ].map((effect) => [
      `a fixed control in a box with ${effect}`,
      inBox(effect, "position: fixed"),
      1,
    ]),
    [
      "a fixed control in a box that contains sizes only",
      inBox("contain: size", "position: fixed"),
      0,
    ],
    [
      "a control in a wrapper that leaves the box",
      `<div style="overflow: hidden" ${CLIP}><p style="position: absolute"><button ${FAR}>Far</button></p></div>`,
      0,
    ],
    [
      "a control in an open popover",
      `<div style="overflow: hidden" ${CLIP}><p popover data-above="popover" style="${PLAIN}"><button ${FAR}>Far</button></p></div>`,
      0,
    ],
    [
      "a control in a popover opened from a dialog element",
      `<div style="overflow: hidden" ${CLIP}><dialog popover data-above="popover" style="${PLAIN}"><button ${FAR}>Far</button></dialog></div>`,
      0,
    ],
    [
      "a control that is itself an open popover",
      `<div style="overflow: hidden" ${CLIP}><button popover data-above="popover" style="${PLAIN}" ${FAR}>Far</button></div>`,
      0,
    ],
    [
      "a control in a closed popover",
      `<div style="overflow: hidden" ${CLIP}><p popover style="${PLAIN}"><button ${FAR}>Far</button></p></div>`,
      1,
    ],
    [
      "a fixed control in a modal dialog in a transformed box",
      `<div style="overflow: hidden; transform: scale(1)" ${CLIP}><dialog open data-above="modal" style="${PLAIN}"><button style="position: fixed" ${FAR}>Far</button></dialog></div>`,
      0,
    ],
    [
      "a control in a dialog that is not modal",
      `<div style="overflow: hidden" ${CLIP}><dialog open style="${PLAIN}"><button ${FAR}>Far</button></dialog></div>`,
      1,
    ],
    [
      "a control in a wrapper without a box",
      `<div style="display: contents; overflow: hidden" data-rect="0,0,0,0"><button ${FAR}>Far</button></div>`,
      0,
    ],
    [
      "a control below a box that cuts sideways only",
      '<div style="overflow-x: clip" data-rect="0,0,900,5" data-client="900,5"><button data-rect="50,40,20,20" data-top>Below</button></div>',
      0,
    ],
    [
      "a control beside a box that cuts up and down only",
      '<div style="overflow-y: clip" data-rect="0,0,5,900" data-client="5,900"><button data-rect="40,50,20,20" data-top>Beside</button></div>',
      0,
    ],
    [
      "a control left of its box",
      '<div style="overflow: hidden" data-rect="200,200,99,99"><button data-rect="50,210,20,20" data-top>Left</button></div>',
      1,
    ],
    [
      "a control above its box",
      '<div style="overflow: hidden" data-rect="200,200,99,99"><button data-rect="210,50,20,20" data-top>Above</button></div>',
      1,
    ],
    [
      "a control right of the window",
      '<button data-rect="1100,10,20,20" data-top>Right</button>',
      1,
    ],
    ["a control below the window", '<button data-rect="10,900,20,20" data-top>Below</button>', 1],
    [
      "a control under a painted cover",
      '<button data-top>Covered</button><p data-cover style="background: red"></p>',
      1,
    ],
    ["a control under a clear cover", "<button data-top>Covered</button><p data-cover></p>", 0],
    [
      "a control below a box that cuts both ways",
      '<div style="overflow: clip" data-rect="0,0,900,5"><button data-rect="50,40,20,20" data-top>Below</button></div>',
      1,
    ],
    [
      "a control in an inline box, which overflow does not apply to",
      `<span style="display: inline; overflow: hidden" data-rect="0,0,100,20" data-client="0,0"><button data-rect="10,0,20,20" data-top>Inline</button></span>`,
      0,
    ],
    [
      "a control cut off by an outer svg, which clips although it computes as inline",
      `<svg style="display: inline; overflow: hidden" data-rect="0,0,100,20" data-client="100,20"><foreignObject><button data-rect="10,40,20,20" data-top>Drawn</button></foreignObject></svg>`,
      1,
    ],
    [
      "a control inside a nested svg, which has no client size",
      `<svg data-rect="0,0,200,200" data-client="200,200"><svg style="overflow: hidden" data-rect="0,0,100,100" data-client="0,0"><foreignObject><button data-rect="10,10,20,20" data-top>Nested</button></foreignObject></svg></svg>`,
      0,
    ],
    [
      "a control outside a scaled svg, whose client size is unscaled",
      `<svg style="overflow: hidden" data-rect="0,0,50,50" data-client="100,100"><foreignObject><button data-rect="60,10,20,20" data-top>Scaled</button></foreignObject></svg>`,
      1,
    ],
    [
      "a control in the border of its box",
      `<div style="overflow: hidden" data-rect="0,0,100,100" data-client="60,60" data-border="20"><button data-rect="0,30,20,20" data-top>Border</button></div>`,
      1,
    ],
    // Drawn half as wide and as tall as laid out: the port ends at 100 pixels.
    [
      "a control past the port of a box scaled in width only",
      `<div style="overflow: hidden" data-rect="0,0,100,200" data-client="200,200" data-offset="200,200"><button data-rect="110,10,20,20" data-top>Wide</button></div>`,
      1,
    ],
    [
      "a control past the port of a box scaled in height only",
      `<div style="overflow: hidden" data-rect="0,0,200,100" data-client="200,200" data-offset="200,200"><button data-rect="10,110,20,20" data-top>Tall</button></div>`,
      1,
    ],
    [
      "a control inside the port of a box scaled in height only",
      `<div style="overflow: hidden" data-rect="0,0,200,100" data-client="200,200" data-offset="200,200"><button data-rect="150,10,20,20" data-top>Kept</button></div>`,
      0,
    ],
  ])("cuts off %s: %s lost", (_name, markup, lost) => {
    const found = factsOf(markup);
    expect(found.laidOut).toHaveLength(1);
    expect(found.lost).toHaveLength(lost);
  });

  it.each([
    ["23 of 40 pixels of its width", 23, 40, 40, 1],
    ["24 of 40 pixels of its width", 24, 40, 40, 1],
    ["25 of 40 pixels of its width", 25, 40, 40, 1],
    ["24 of 30 pixels of its width", 24, 30, 30, 0],
    ["23 of 30 pixels of its width", 23, 30, 30, 1],
    ["23 of 40 pixels of its height", 40, 23, 40, 1],
    ["all of a control of 16 pixels", 16, 16, 16, 0],
    ["15 of 16 pixels of a small control", 15, 16, 16, 1],
  ])("judges a control that shows %s", (_name, width, height, size, clipped) => {
    const found = factsOf(`<div style="overflow: hidden" data-rect="0,0,${width},${height}"
      data-client="${width},${height}"><button data-rect="0,0,${size},${size}" data-top>Cut</button></div>`);
    expect([found.lost.length, found.clipped.length]).toEqual([0, clipped]);
  });

  it.each([
    ["a label cut off despite a usable target", 100, 40, 60, 40, 1],
    ["a row cut across its height", 100, 80, 100, 48, 1],
    ["a control with only its edge clipped", 100, 40, 98, 40, 0],
    ["a control with exactly three quarters visible", 100, 40, 75, 40, 0],
  ])("checks %s at the size of the whole button", (_name, width, height, w, h, clipped) => {
    const found = factsOf(`<div style="overflow: hidden" data-rect="0,0,${w},${h}"
      data-client="${w},${h}"><button data-rect="0,0,${width},${height}" data-top>Label</button></div>`);
    expect([found.lost.length, found.clipped.length]).toEqual([0, clipped]);
  });

  it("reviews a covered label centre even when the remaining strip has a clear middle", () => {
    document.elementsFromPoint = (x) => {
      const button = document.querySelector("button");
      return x >= 48 ? [document.querySelector("aside"), button] : [button];
    };
    const found = factsOf(`<div style="overflow: hidden" data-rect="0,0,80,40"
      data-client="80,40"><button data-rect="0,0,100,40">Label</button></div>
      <aside style="background: red"></aside>`);
    expect([found.lost.length, found.clipped.length]).toEqual([0, 1]);
  });

  it("does not call a control clipped that shows fully at a later placement", () => {
    // The first placement leaves a sliver; only a later one shows it all.
    document.documentElement.style.overflow = "hidden";
    document.body.innerHTML = `<section id="root"><div class="box" style="overflow: auto"
      data-rect="0,0,100,100" data-client="100,100" data-scroll="100,900">
      <button data-top>Moving</button></div></section>`;
    const [box, button] = ["div", "button"].map((tag) => document.querySelector(tag));
    const still = Element.prototype.getBoundingClientRect;
    vi.spyOn(button, "getBoundingClientRect").mockImplementation(() => {
      // It shows 10 of its 40 pixels at first and also after the shortest scroll to it (30), as behind
      // a header that follows; any further scroll moves it up.
      const top = box.scrollTop === 30 ? 90 : 90 - box.scrollTop;
      button.setAttribute("data-rect", `10,${top},20,40`);
      return still.call(button);
    });
    const found = window.__a11yLab.layout(document.getElementById("root"));
    expect(layout.moves.length).toBeGreaterThan(0);
    expect([found.lost.length, found.clipped.length]).toEqual([0, 0]);
  });

  /** The labels in the Tab inventory of a surface, one list of stops per entry. */
  function inventoryLabels(markup) {
    document.body.innerHTML = `<section id="root">${markup}</section>`;
    return window.__a11yLab
      .tabInventory(document.getElementById("root"))
      .map((group) => [group.element.label, group.stops.length]);
  }

  const radio = (label, attributes = "", name = "n") =>
    `<input type="radio" name="${name}" aria-label="${label}" ${attributes}>`;

  it.each([
    [
      "editing hosts and controlled media without explicit tab indices",
      '<div contenteditable="plaintext-only" aria-label="Write"><span contenteditable="true">Text</span></div>' +
        '<audio controls aria-label="Audio"></audio><video controls aria-label="Movie"></video>' +
        '<div contenteditable="true" tabindex="-1">Skip</div><audio controls tabindex="-1"></audio>',
      [
        ["Write", 1],
        ["Audio", 1],
        ["Movie", 1],
      ],
    ],
    ["an unchecked group by one entry for both members", radio("A") + radio("B"), [["A", 2]]],
    ["a checked group by its checked member", radio("A") + radio("B", "checked"), [["B", 1]]],
    [
      "a group whose checked member takes no focus by another one",
      radio("A") + radio("B", "checked disabled"),
      [["A", 1]],
    ],
    [
      "radios of one name in two forms as two groups",
      `<form>${radio("A")}</form><form>${radio("B")}</form>`,
      [
        ["A", 1],
        ["B", 1],
      ],
    ],
    [
      "radios without a name one by one",
      radio("A", "", "") + radio("B", "", ""),
      [
        ["A", 1],
        ["B", 1],
      ],
    ],
    [
      "only controls that Tab reaches",
      '<button>A</button><button tabindex="-1">B</button><button disabled>C</button>',
      [["A", 1]],
    ],
  ])("lists %s", (_name, markup, expected) => {
    expect(inventoryLabels(markup)).toEqual(expected);
  });

  it("lists nothing in a group whose checked radio lies outside the surface", () => {
    document.body.innerHTML = `${radio("Outside", "checked")}<section id="root">${radio("A")}</section>`;
    expect(window.__a11yLab.tabInventory(document.getElementById("root"))).toEqual([]);
  });

  it("tells a surface that closed after the walk from one without stops", () => {
    expect(window.__a11yLab.tabInventory(null)).toBeNull();
  });

  it("lets the page, not the body, cut off what a short body hides", () => {
    const lostWith = (html) => {
      document.documentElement.style.overflow = html;
      document.body.style.overflow = "hidden";
      document.body.setAttribute("data-rect", "0,0,100,5");
      return factsOf(`<button ${FAR}>Far</button>`).lost.length;
    };
    expect(lostWith("visible")).toBe(0);
    expect(lostWith("clip")).toBe(1);
  });

  it.each([
    ["no bar", [0, 0], 0],
    ["a bar at its end", [40, 100], 0],
    ["a bar at its start", [0, 60], 0],
    ["a bar in its middle", [30, 100], 0],
    [
      "bars that leave a gap above its middle",
      [
        [0, 20],
        [45, 100],
      ],
      0,
    ],
    [
      "bars that leave a gap below its middle",
      [
        [0, 55],
        [80, 100],
      ],
      0,
    ],
    ["a cover all over it", [0, 100], 1],
  ])("scrolls a control clear of %s", (_name, bars, lost) => {
    // The control moves with its box; the bar stays and covers its part of the box.
    document.documentElement.style.overflow = "hidden";
    document.body.innerHTML = `<section id="root"><div class="box" style="overflow: auto"
      data-rect="0,0,100,100" data-client="100,100" data-scroll="100,900">
      <button>Moving</button></div><p style="background: red"></p></section>`;
    const [box, button, bar] = ["div", "button", "p"].map((tag) => document.querySelector(tag));
    const still = Element.prototype.getBoundingClientRect;
    vi.spyOn(button, "getBoundingClientRect").mockImplementation(() => {
      button.setAttribute("data-rect", `10,${400 - box.scrollTop},20,20`);
      return still.call(button);
    });
    const covered = (y) =>
      [bars].flat(typeof bars[0] === "number" ? 0 : 1).some(([from, to]) => y >= from && y < to);
    document.elementsFromPoint = (_x, y) => (covered(y) ? [bar, button] : [button]);
    const found = window.__a11yLab.layout(document.getElementById("root"));
    expect([found.laidOut.length, found.lost.length]).toEqual([1, lost]);
  });

  it("describes the surface and its boxes where they are, before its controls are scrolled into view", () => {
    document.body.innerHTML = `<section id="root" data-rect="0,10,300,200">
      <div class="box" style="overflow: auto" data-rect="0,20,300,50" data-client="300" data-scroll="900"></div>
      <button data-rect="0,2000,20,20">Far</button></section>`;
    const root = document.getElementById("root");
    const box = document.querySelector(".box");
    const scrollBy = Element.prototype.scrollBy;
    vi.spyOn(Element.prototype, "scrollBy").mockImplementation(function scroll(options) {
      scrollBy.call(this, options);
      if (this !== document.documentElement) return;
      root.setAttribute("data-rect", "0,-1800,300,200");
      box.setAttribute("data-rect", "0,-1790,300,50");
    });
    const found = window.__a11yLab.layout(root);
    expect([found.root.rect.y, found.scrollersX[0].rect.y]).toEqual([10, 20]);
    expect(root.getAttribute("data-rect")).toBe("0,-1800,300,200");
  });

  it("puts every scroll position back after reaching for the controls", () => {
    document.body.innerHTML = `<section id="root"><div class="box" style="overflow: auto"
      data-rect="0,0,100,100" data-client="100,100" data-scroll="900,900">
      <button data-rect="500,600,20,20">Far</button></div></section>`;
    const box = document.querySelector(".box");
    [box.scrollLeft, box.scrollTop] = [300, 200];
    window.__a11yLab.layout(document.getElementById("root"));
    expect(layout.moves.some((move) => move.top > 0)).toBe(true);
    expect([box.scrollLeft, box.scrollTop]).toEqual([300, 200]);
    expect(window.scrollTo).toHaveBeenLastCalledWith({ left: 0, top: 0, behavior: "instant" });
  });

  it("puts the kept scroll positions back once, also of a box that began to overflow in between", () => {
    document.body.innerHTML = `<div class="wide" data-client="100,100" data-scroll="900,100"></div>
      <div class="tall" data-client="100,100" data-scroll="100,900"></div>
      <div class="widened" data-client="100,100" data-scroll="100,100"></div>
      <div class="grown" data-client="100,100" data-scroll="100,100"></div>`;
    const [wide, tall, widened, grown] = document.body.children;
    const positions = () => [wide.scrollLeft, tall.scrollTop, widened.scrollLeft, grown.scrollTop];
    [wide.scrollLeft, tall.scrollTop] = [40, 50];
    window.__a11yLab.keepScroll();
    widened.setAttribute("data-scroll", "900,100");
    grown.setAttribute("data-scroll", "100,900");
    [wide.scrollLeft, tall.scrollTop, widened.scrollLeft, grown.scrollTop] = [300, 310, 200, 210];
    window.__a11yLab.restoreScroll();
    expect(positions()).toEqual([40, 50, 0, 0]);
    // Restored once: a second call leaves later scrolling alone.
    wide.scrollLeft = 300;
    window.__a11yLab.restoreScroll();
    expect(positions()).toEqual([300, 50, 0, 0]);
  });

  it("does not take a control that is not rendered for one that Tab reaches", () => {
    document.body.innerHTML = `<div id="root">
      <div aria-label="Drop zone" style="cursor: pointer">Drop <input type="file" style="display: none" /></div>
      <div aria-label="Card" style="cursor: pointer">Open <button style="visibility: hidden">Pin</button></div>
      <div aria-label="Import" style="cursor: pointer">Open <input type="file" style="opacity: 0" /></div>
      <label style="cursor: pointer"><input type="checkbox" style="display: none" /> Notify me</label>
      <label style="cursor: pointer"><input type="checkbox" style="opacity: 0" /> Remind me</label>
    </div>`;
    const found = window.__a11yLab.pointerOnly(document.getElementById("root"));
    expect(found.map((element) => [element.label, element.holdsControl])).toEqual([
      ["Drop zone", false],
      ["Card", false],
      ["Import", true],
      ["Notify me", false],
    ]);
  });
});

describe("accessibility lab motion", () => {
  const animation = (frames, transitionProperty) => ({
    transitionProperty,
    effect: { getKeyframes: () => frames },
  });

  it("reads motion properties from keyframes and transitions, not opacity or colour", () => {
    expect(
      motionProperties(
        animation([
          { offset: 0, transform: "x", opacity: "0" },
          { offset: 1, transform: "y" },
        ]),
      ),
    ).toEqual(["transform"]);
    expect(motionProperties(animation([{ offset: 0, opacity: "0" }], "opacity"))).toEqual([]);
    expect(motionProperties(animation([], "left"))).toEqual(["left"]);
    expect(motionProperties(animation([{ marginTop: "1px", backgroundColor: "red" }]))).toEqual([
      "marginTop",
    ]);
  });

  it("reports finite motion above the threshold and reviews endless motion", () => {
    const element = {
      role: "div",
      tag: "div",
      classes: ["x"],
      parentClasses: [],
      anchor: "",
      label: "",
    };
    const out = motionObservations([
      { element, properties: ["transform"], duration: MOTION_THRESHOLD_MS + 1, infinite: false },
      { element, properties: ["transform"], duration: MOTION_THRESHOLD_MS, infinite: false },
      { element, properties: ["transform"], duration: 1000, infinite: true },
    ]);
    expect(out.map((entry) => entry.outcome)).toEqual(["finding", "review"]);
    expect(motionObservations([])).toEqual([]);
  });
});

describe("accessibility lab layout verdicts", () => {
  const root = {
    role: "region",
    tag: "section",
    classes: ["window"],
    parentClasses: [],
    anchor: "",
    label: "Git",
  };
  const control = (label, classes = ["b"]) => ({
    role: "button",
    tag: "button",
    classes,
    parentClasses: ["window"],
    anchor: "",
    label,
  });
  const facts = (overrides) => ({
    laidOut: [],
    hidden: [],
    lost: [],
    clipped: [],
    pageScrollsX: false,
    scrollersX: [],
    twoD: false,
    root,
    ...overrides,
  });

  it("reviews a clipped control and still reports complete loss after clipping at 100 percent", () => {
    const partly = control("Partly visible");
    const unavailable = control("Out of view");
    const before = inventoryOf(facts({ laidOut: [partly, unavailable], clipped: [unavailable] }));
    const current = facts({
      laidOut: [partly, unavailable],
      clipped: [partly],
      lost: [unavailable],
    });
    expect(layoutObservations(current, 200, before)).toEqual([
      expect.objectContaining({
        outcome: "finding",
        detail: expect.stringContaining("Out of view"),
      }),
      expect.objectContaining({ outcome: "review", rule: "clipped-control", element: partly }),
    ]);
  });

  it("reviews a control that was clipped at 100 percent and is gone at a zoom level", () => {
    const partly = control("Partly visible");
    const before = inventoryOf(facts({ laidOut: [partly], clipped: [partly] }));
    expect(layoutObservations(facts({}), 200, before).map((entry) => entry.element.anchor)).toEqual(
      ["#gone"],
    );
  });

  it("turns many lost controls of one surface into one observation with examples", () => {
    const out = layoutObservations(
      facts({
        laidOut: [control("A"), control("B")],
        lost: [control("A"), control("B"), control("C"), control("D")],
      }),
      400,
      inventoryOf(facts({ laidOut: ["A", "B", "C", "D"].map((label) => control(label)) })),
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      measurement: "reflow",
      criterion: "1.4.10",
      outcome: "finding",
    });
    expect(out[0].element.anchor).toBe("#lost");
    expect(out[0].detail).toContain('"A", "B", "C"');
    expect(out[0].detail).not.toContain('"D"');
  });

  it("counts a lost control only when it was reachable at 100 %", () => {
    const parked = control("Skip to content", ["skip"]);
    const shown = control("Send", ["send"]);
    const inventory = inventoryOf(facts({ laidOut: [parked, shown], lost: [parked] }));
    // "Send" is gone from the page here: a review item, never a lost control.
    expect(
      layoutObservations(facts({ laidOut: [parked], lost: [parked] }), 200, inventory).map(
        (entry) => [entry.element.anchor, entry.outcome],
      ),
    ).toEqual([["#gone", "review"]]);
    const out = layoutObservations(
      facts({ laidOut: [parked, shown], lost: [parked, shown] }),
      200,
      inventory,
    );
    expect(out).toHaveLength(1);
    expect(out[0].detail).toBe(
      '1 of 2 controls cannot be brought into view at 200 % (for example "Send").',
    );
  });

  it("reviews a reached control that a zoom level takes out of the page", () => {
    const stays = control("Stays", ["stays"]);
    const removed = control("Removed", ["removed"]);
    const hidden = control("Hidden", ["hidden"]);
    const lostBefore = control("Parked", ["parked"]);
    const inventory = inventoryOf(
      facts({ laidOut: [stays, removed, hidden, lostBefore], lost: [lostBefore] }),
    );
    const out = layoutObservations(facts({ laidOut: [stays], hidden: [hidden] }), 200, inventory);
    expect(out.map((entry) => [entry.element.anchor, entry.outcome, entry.detail])).toEqual([
      [
        "#hidden",
        "review",
        '1 control shown at 100 % is hidden at 200 % (for example "Hidden"); is there an equivalent?',
      ],
      [
        "#gone",
        "review",
        '1 control reached at 100 % is no longer in the surface at 200 % (for example "Removed"); is there an equivalent?',
      ],
    ]);
  });

  it("reads the alpha of computed colours, so a transparent layer counts as painting nothing", () => {
    expect(colourAlpha("transparent")).toBe(0);
    expect(colourAlpha("rgba(0, 0, 0, 0)")).toBe(0);
    expect(colourAlpha("rgba(1, 2, 3, 0.5)")).toBe(0.5);
    expect(colourAlpha("rgb(1, 2, 3)")).toBe(1);
    expect(colourAlpha("oklch(0.5 0.1 200 / 0.25)")).toBe(0.25);
    expect(colourAlpha("color(srgb 1 0 0 / 40%)")).toBe(0.4);
    expect(colourAlpha("oklch(0.5 0.1 200)")).toBe(1);
  });

  it("reviews a surface the workspace draws smaller at a zoom level", () => {
    expect(layoutObservations(facts({ scale: 1 }), 200, [])).toEqual([]);
    expect(layoutObservations(facts({ scale: 0.995 }), 400, [])).toEqual([]);
    const out = layoutObservations(facts({ scale: 0.3 }), 400, []);
    expect(out).toEqual([
      expect.objectContaining({ measurement: "reflow", criterion: "1.4.10", outcome: "review" }),
    ]);
    expect(out[0].element.anchor).toBe("#scale");
    expect(out[0].detail).toBe(
      "At 400 % the surface is drawn at 30 % of its size, so its text shows 1.2 times as large as at 100 %.",
    );
  });

  it("reviews controls hidden at a zoom level only when 100 % showed them", () => {
    const shown = control("Shown", ["shown"]);
    const never = control("Never", ["never"]);
    const out = layoutObservations(
      facts({ hidden: [shown, never] }),
      200,
      inventoryOf(facts({ laidOut: [shown], hidden: [never] })),
    );
    expect(out).toEqual([
      expect.objectContaining({
        measurement: "resize-text",
        criterion: "1.4.4",
        outcome: "review",
      }),
    ]);
    expect(out[0].detail).toBe(
      '1 control shown at 100 % is hidden at 200 % (for example "Shown"); is there an equivalent?',
    );
  });

  it("keeps looking at look-alike controls after one of them was already lost at 100 %", () => {
    const row = (label) => control(label, ["row-action"]);
    const same = [row("Delete"), row("Delete"), row("Delete")];
    const inventory = inventoryOf(facts({ laidOut: same, lost: [row("Delete")] }));
    const lostAt = (lost, zoom = 200) =>
      layoutObservations(facts({ laidOut: same, lost }), zoom, inventory);
    expect(lostAt([row("Delete")])).toEqual([]);
    expect(lostAt(same, 400)).toEqual([
      expect.objectContaining({
        measurement: "reflow",
        outcome: "finding",
        detail: '2 of 3 controls cannot be brought into view at 400 % (for example "Delete").',
      }),
    ]);
    // The same for controls a zoom level hides.
    const hidden = layoutObservations(
      facts({ laidOut: [], lost: [], hidden: same }),
      200,
      inventory,
    );
    expect(hidden.map((entry) => entry.detail)).toEqual([
      '2 controls shown at 100 % are hidden at 200 % (for example "Delete"); is there an equivalent?',
    ]);
  });

  it("names the newly lost control, not the look-alike that was lost at 100 %", () => {
    const row = (label) => control(label, ["row-action"]);
    const all = [row("Open A"), row("Open B"), row("Open C")];
    const inventory = inventoryOf(facts({ laidOut: all, lost: [row("Open C")] }));
    const detailsAt = (laidOut, lost) =>
      layoutObservations(facts({ laidOut, lost }), 200, inventory).map((entry) => entry.detail);
    expect(detailsAt(all, [row("Open A"), row("Open C")])).toEqual([
      '1 of 3 controls cannot be brought into view at 200 % (for example "Open A").',
    ]);
    // C left the page: the loss of A is still new.
    expect(detailsAt([row("Open A"), row("Open B")], [row("Open A")])).toEqual([
      '1 of 2 controls cannot be brought into view at 200 % (for example "Open A").',
    ]);
    // C under a changed name is the control that was already lost.
    expect(detailsAt(all, [row("Open C (2 min ago)")])).toEqual([]);
  });

  it("keeps controls apart by signature and drops those that 100 % never reached", () => {
    const never = control("Skip", ["skip"]);
    const inventory = inventoryOf(facts({ laidOut: [control("A"), never], lost: [never] }));
    const everything = facts({
      laidOut: [control("A"), never, never],
      lost: [never, never],
      hidden: [never, never],
    });
    expect(layoutObservations(everything, 400, inventory)).toEqual([]);
    // A control that appears where another one left is not that other one.
    const more = control("More", ["more"]);
    const swapped = facts({ laidOut: [never, more], lost: [never, more] });
    // The one that left is reviewed as gone.
    expect(
      layoutObservations(swapped, 400, inventory).map((entry) => entry.element.anchor),
    ).toEqual(["#gone"]);
  });

  it("tells controls of one name but different signatures apart", () => {
    const both = [control("Delete", ["row"]), control("Delete", ["bar"])];
    const inventory = inventoryOf(facts({ laidOut: both, lost: [both[1]] }));
    const out = layoutObservations(facts({ laidOut: both, lost: both }), 200, inventory);
    expect(out.map((entry) => entry.detail)).toEqual([
      '1 of 2 controls cannot be brought into view at 200 % (for example "Delete").',
    ]);
  });

  it("names the control that was lost, not one of another name that was hidden before", () => {
    const row = (label) => control(label, ["row-action"]);
    const inventory = inventoryOf(facts({ laidOut: [row("Y")], hidden: [row("X")] }));
    const now = facts({ laidOut: [row("W"), row("X")], lost: [row("W"), row("X")] });
    expect(layoutObservations(now, 200, inventory).map((entry) => entry.detail)).toEqual([
      '1 of 2 controls cannot be brought into view at 200 % (for example "W").',
    ]);
  });

  it("does not check a control that exists only at a zoom level", () => {
    const shown = control("Send", ["send"]);
    const inventory = inventoryOf(facts({ laidOut: [shown] }));
    const other = control("More", ["more"]);
    const twin = control("Send later", ["send"]);
    for (const added of [other, twin]) {
      const lost = facts({ laidOut: [shown, added], lost: [added] });
      expect(layoutObservations(lost, 400, inventory)).toEqual([]);
      const hidden = facts({ laidOut: [shown], hidden: [added] });
      expect(layoutObservations(hidden, 400, inventory)).toEqual([]);
    }
  });

  describe("with look-alikes both lost and hidden", () => {
    const row = (label) => control(label, ["row-action"]);
    const rows = (reached, lost, hidden) =>
      facts({
        laidOut: [...reached, ...lost].map(row),
        lost: lost.map(row),
        hidden: hidden.map(row),
      });
    const compare = (before, after) =>
      layoutObservations(rows(...after), 200, inventoryOf(rows(...before))).map((entry) => [
        entry.element.anchor,
        entry.detail.replace(/ cannot.*| shown.*| reached.*/u, ""),
      ]);
    const D = "Delete";

    it.each([
      ["still hidden", [["A"], [], ["B"]], [["A"], [], ["B"]], []],
      [
        "hidden ones excuse no lost one",
        [[D], [], [D, D]],
        [[], [D], [D, D]],
        [["#lost", "1 of 1 controls"]],
      ],
      [
        "a lost one excuses no hidden one",
        [[D, D], [D], []],
        [[D], [D], [D]],
        [["#hidden", "1 control"]],
      ],
      [
        "a hidden one excuses no renamed one",
        [["A 1 min"], [], ["B"]],
        [[], ["A 2 min"], ["B"]],
        [["#lost", "1 of 1 controls"]],
      ],
      ["hidden at 100 % and lost now", [[D], [], [D]], [[D], [D], []], []],
      ["the only one left is lost", [[D], [], [D]], [[], [D], []], [["#lost", "1 of 1 controls"]]],
      [
        "all renamed, one of them lost now",
        [["A 1 min"], [], ["B 1 min"]],
        [[], ["A 2 min"], ["B 2 min"]],
        [["#lost", "1 of 1 controls"]],
      ],
      [
        "a renamed one that could be the hidden one",
        [["A"], [], ["B"]],
        [[], ["C"], []],
        [["#gone", "1 control"]],
      ],
      [
        "both reached ones gone",
        [["A", "B"], ["C"], ["E"]],
        [[], ["A", "C"], ["B", "E"]],
        [
          ["#lost", "1 of 2 controls"],
          ["#hidden", "1 control"],
        ],
      ],
    ])("%s", (_name, before, after, expected) => {
      expect(compare(before, after)).toEqual(expected);
    });
  });

  it("reports page and inner scrolling at 400 % only, sparing two-dimensional content per box", () => {
    const box = (name, twoD, showsContent = true) => ({
      ...control("", [name]),
      role: "div",
      tag: "div",
      twoD,
      showsContent,
    });
    const wide = facts({ pageScrollsX: true, scrollersX: [box("log", false), box("grid", true)] });
    expect(layoutObservations(wide, 200, [])).toEqual([]);
    const at400 = (overrides) =>
      layoutObservations(facts(overrides), 400, []).map((entry) => [
        entry.element.classes.join("."),
        entry.element.anchor,
        entry.outcome,
      ]);
    expect(at400(wide)).toEqual([
      ["", "page-scroll-x", "finding"],
      ["log", "#scroll-x", "finding"],
      ["grid", "#scroll-x", "review"],
    ]);
    // Two-dimensional content elsewhere in the surface exempts the page, never another box.
    expect(at400({ ...wide, twoD: true })).toEqual([
      ["", "page-scroll-x", "review"],
      ["log", "#scroll-x", "finding"],
      ["grid", "#scroll-x", "review"],
    ]);
    // A box that scrolls for nothing a person sees is a question, not a finding.
    expect(at400({ scrollersX: [box("menu", false, false)] })).toEqual([
      ["menu", "#scroll-x", "review"],
    ]);
    expect(at400({})).toEqual([]);
  });
});

const CLASSES = {
  "axe-incomplete": "planted-axe-incomplete",
  "modal-unvisited-action": "planted-skipped-action",
  "modal-unvisited-transparent-input": "planted-faded-input",
  "modal-unvisited-image-map": "planted-map-action",
  "modal-body-boundary": "native-control-modal",
  "partly-clipped-at-200": "planted-sliver",
  "partly-clipped-at-400": "planted-sliver",
  "partly-clipped-at-padding-edge-at-200": "planted-bordered-sliver",
  "partly-clipped-at-padding-edge-at-400": "planted-bordered-sliver",
  "missing-label": "planted-label",
  "low-contrast": "planted-contrast",
  "pointer-only": "planted-pointer",
  "pointer-only-in-region": "planted-pointer-region",
  "pointer-only-out-of-tab-order": "planted-minus-one",
  "clickable-container": "planted-card",
  "container-of-unrendered-control": "planted-drop",
  "positive-tabindex": "planted-order",
  "invisible-focus": "planted-ring",
  "autofocus-skips-start": "planted-late-ring",
  "unwalked-surface": "planted-panel-ring",
  "focus-obscured": "planted-obscured",
  "focus-not-returned": "modal",
  "inner-scroller": "planted-scroller",
  "wrapped-scroller": "planted-wrapped-scroller",
  "crowded-target": "planted-target-a",
  motion: "planted-motion",
};

const ANCHORS = {
  "fixed-width": "page-scroll-x",
  "inner-scroller": "#scroll-x",
  "wrapped-scroller": "#scroll-x",
  "unfocusable-opener": "control-planted>guarded>detail#unfocused",
  "opener-loses-focus": "control-planted>trapped>detail#unfocused",
};

describe("accessibility lab negative control verdict", () => {
  const pointerOnlyCase = PLANTED.find((entry) => entry.id === "pointer-only");
  const finding = (entry, surface = entry.surface ?? "control-planted") => ({
    measurement: entry.measurement,
    criterion: entry.criterion ?? "1.3.1",
    rule: entry.rule,
    outcome: entry.outcome ?? "finding",
    surface,
    signature: {
      classes: [CLASSES[entry.id] ?? "planted"],
      anchor: ANCHORS[entry.id] ?? "#lost",
    },
  });

  it("passes when every planted defect is found and the clean page is clean", () => {
    const verdict = evaluateControl(PLANTED.map((entry) => finding(entry)));
    expect(verdict).toMatchObject({ passed: true, missed: [], falseFindings: [] });
    expect(verdict.cases).toHaveLength(PLANTED.length);
  });

  it("fails on a missed defect, on a wrong criterion and on any finding of the clean page", () => {
    const all = PLANTED.map((entry) => finding(entry));
    expect(evaluateControl(all.slice(1)).missed).toEqual([PLANTED[0].id]);
    const wrongCriterion = all.map((entry) =>
      entry.measurement === "focus-visible" ? { ...entry, criterion: "2.4.11" } : entry,
    );
    expect(evaluateControl(wrongCriterion).missed).toEqual([
      "invisible-focus",
      "autofocus-skips-start",
      "unwalked-surface",
    ]);
    const dirty = evaluateControl([...all, finding(pointerOnlyCase, "control-clean")]);
    expect(dirty.passed).toBe(false);
    expect(dirty.falseFindings).toEqual(["keyboard-reach:2.1.1"]);
  });

  it("takes a review item only for a planted case the bench may not call a finding", () => {
    const uncertain = PLANTED.filter((entry) => entry.outcome === "review").map(
      (entry) => entry.id,
    );
    expect(uncertain).toEqual([
      "axe-incomplete",
      "axe-bypass-blocks",
      "clickable-container",
      "modal-unvisited-action",
      "modal-unvisited-transparent-input",
      "modal-unvisited-image-map",
      "modal-body-boundary",
      "unfocusable-opener",
      "opener-loses-focus",
      "partly-clipped-at-200",
      "partly-clipped-at-400",
      "partly-clipped-at-padding-edge-at-200",
      "partly-clipped-at-padding-edge-at-400",
    ]);
    const review = PLANTED.map((entry) => ({ ...finding(entry), outcome: "review" }));
    expect(evaluateControl(review).missed).toHaveLength(PLANTED.length - uncertain.length);
    const sure = PLANTED.map((entry) => ({ ...finding(entry), outcome: "finding" }));
    expect(evaluateControl(sure).missed).toEqual(uncertain);
    expect(evaluateControl([]).passed).toBe(false);
  });

  it("accepts only deliberate review controls on the clean page", () => {
    const all = PLANTED.map((entry) => finding(entry));
    const reviewed = { ...finding(pointerOnlyCase, "control-clean"), outcome: "review" };
    expect(evaluateControl([...all, reviewed])).toMatchObject({
      passed: false,
      unexpectedReviews: ["keyboard-reach:2.1.1"],
    });
    const intentional = {
      ...reviewed,
      signature: { classes: [], anchor: "data-testid=pointer-duplicate,type=button" },
    };
    expect(evaluateControl([...all, intentional]).passed).toBe(true);
  });

  const clean = (measurement, signature, rule, surface = "control-clean") => ({
    measurement,
    criterion: "1.4.10",
    rule,
    outcome: "review",
    surface,
    signature: { classes: [], parentClasses: [], anchor: "", ...signature },
  });
  const contrast = { classes: ["commands"] };
  const file = { anchor: "type=file", parentClasses: ["stand-in"] };
  const tray = { classes: ["tray"], anchor: "#scroll-x" };

  it.each([
    ["axe on the commands", clean("axe", contrast, "color-contrast"), true],
    ["axe over the glass", clean("axe", { parentClasses: ["glass-wrap"] }, "color-contrast"), true],
    ["axe by another rule", clean("axe", contrast, "label"), false],
    ["axe on another element", clean("axe", { classes: ["other"] }, "color-contrast"), false],
    ["the covered file input", clean("focus-obscured", file), true],
    ["another covered input", clean("focus-obscured", { ...file, anchor: "type=text" }), false],
    ["a covered file input elsewhere", clean("focus-obscured", { anchor: "type=file" }), false],
    ["a covered input by a rule", clean("focus-obscured", file, "other"), false],
    ["the tray scroller", clean("reflow", tray), true],
    ["another scroller", clean("reflow", { ...tray, classes: ["log"] }), false],
    ["the tray for another reason", clean("reflow", { ...tray, anchor: "#lost" }), false],
    ["the tray by a rule", clean("reflow", tray, "other"), false],
    [
      "an allowed control on another clean surface",
      clean("axe", contrast, "color-contrast", "control-clean>dialog"),
      false,
    ],
  ])("judges a review on the clean page: %s, allowed: %s", (_name, observation, allowed) => {
    const { unexpectedReviews } = evaluateControl([observation]);
    expect(unexpectedReviews).toHaveLength(allowed ? 0 : 1);
  });

  it("finds each planted case only by its own observation", () => {
    for (const left of PLANTED) {
      const others = PLANTED.filter((entry) => entry !== left).map((entry) => finding(entry));
      expect(evaluateControl(others).missed).toEqual([left.id]);
    }
  });

  it("does not let a trap elsewhere stand in for the planted one", () => {
    const moved = PLANTED.map((entry) =>
      finding(entry, entry.id === "keyboard-trap" ? "control-planted>panel" : entry.surface),
    );
    expect(evaluateControl(moved).missed).toEqual(["keyboard-trap"]);
  });

  it("does not let the loss on one planted surface stand in for the loss on another", () => {
    for (const suffix of ["", ">cut-panel", ">rows-panel"]) {
      const surface = `control-planted${suffix}`;
      const without = PLANTED.filter((entry) => entry.surface !== surface).map((entry) =>
        finding(entry),
      );
      const planted = PLANTED.filter((entry) => entry.surface === surface).map((entry) => entry.id);
      expect(planted.length).toBeGreaterThanOrEqual(2);
      expect(evaluateControl(without).missed).toEqual(planted);
    }
  });
});

describe("accessibility lab page script", () => {
  it("assembles into one script that installs every probe", () => {
    globalThis.CSS ??= { escape: (value) => value };
    // The same evaluation the DevTools protocol performs in the page.
    new Function(PAGE_LIBRARY_SOURCE)();
    expect(Object.keys(window.__a11yLab).sort()).toEqual([
      "blurActive",
      "describe",
      "focusInfo",
      "focusStop",
      "isFocusable",
      "isVisible",
      "keepScroll",
      "layout",
      "pointerOnly",
      "positiveTabindex",
      "restoreScroll",
      "settle",
      "tabInventory",
      "targetSize",
      "watchMotion",
    ]);
    document.body.innerHTML = '<button class="x">Go</button>';
    expect(window.__a11yLab.describe(document.querySelector("button"))).toMatchObject({
      role: "button",
      classes: ["x"],
      label: "Go",
    });
  });
});

describe("accessibility lab report places", () => {
  it.each([
    ["document", { key: "s", documentPlace: "control-x>document" }, "control-x>document"],
    ["document", { key: "s" }, "Document"],
    [undefined, { key: "s", documentPlace: "control-x>document" }, "s"],
    ["surface", { key: "s" }, "s"],
  ])("records an observation of place %s under %j as %s", (place, surface, expected) => {
    const recorder = { record: vi.fn() };
    measurementContext("page", surface, "condition", recorder).record("observation", place);
    expect(recorder.record.mock.calls).toEqual([["page", expected, "condition", "observation"]]);
  });
});

/** A page whose scripts run in this document, so the measurements' own page functions are tested. */
const pageHere = () => ({
  evaluate: async (inPage, argument) =>
    typeof inPage === "function" ? inPage(argument) : undefined,
  mouse: { move: async () => undefined },
  keyboard: { press: async () => undefined },
});

describe("accessibility lab axe results", () => {
  afterEach(() => {
    delete window.axe;
    delete window.__a11yLab;
    document.body.innerHTML = "";
  });

  /** What measureAxe records for one scan of a surface with one control and one toast beside it. */
  async function recorded({ violations = [], incomplete = [], contrast = "baseline" }) {
    document.body.innerHTML = `<div data-a11y-lab-root="current"><button id="in">In</button></div>
      <p id="toast">Toast</p>`;
    const ids = [...violations, ...incomplete].map((rule) => rule.id);
    window.axe = {
      run: async () => ({ violations, incomplete }),
      getRules: () => ids.map((ruleId) => ({ ruleId, tags: ["wcag2a", "wcag412"] })),
    };
    window.__a11yLab = {
      describe: (element) => ({ role: "", tag: element.id, anchor: `id=${element.id}` }),
    };
    const record = vi.fn();
    await measureAxe({ page: pageHere(), condition: { contrast }, record });
    return record.mock.calls;
  }

  const rule = (id, ...selectors) => ({
    id,
    impact: "serious",
    help: "Help",
    nodes: selectors.map((selector) => ({ target: [selector] })),
  });

  it("records nothing for an element outside the measured surface", async () => {
    const calls = await recorded({ violations: [rule("label", "#toast", "#in")] });
    expect(calls.map(([observation, place]) => [observation.element.anchor, place])).toEqual([
      ["id=in", "surface"],
    ]);
  });

  it("keeps a node that is gone, keyed by rule and target", async () => {
    const [[observation]] = await recorded({ violations: [rule("label", "#gone")] });
    expect(observation.element.anchor).toBe('axe-target=label:["#gone"]');
  });

  it("keeps an incomplete sighting apart from a violation of the same node, as a review", async () => {
    const calls = await recorded({
      violations: [rule("label", "#in")],
      incomplete: [rule("label", "#in")],
    });
    expect(calls.map(([{ outcome, element }]) => [outcome, element.anchor])).toEqual([
      ["finding", "id=in"],
      ["review", "id=in#axe-incomplete"],
    ]);
  });

  it("reviews a contrast result under forced colours, and no other one", async () => {
    const violations = [rule("color-contrast", "#in"), rule("label", "#in")];
    const outcomes = async (contrast) =>
      (await recorded({ violations, contrast })).map(([observation]) => observation.outcome);
    expect(await outcomes("forced-colors")).toEqual(["review", "finding"]);
    expect(await outcomes("baseline")).toEqual(["finding", "finding"]);
  });

  it("fails on a rule without a success criterion", async () => {
    document.body.innerHTML = "";
    window.axe = {
      run: async () => ({ violations: [rule("own-rule", "#in")], incomplete: [] }),
      getRules: () => [{ ruleId: "own-rule", tags: ["best-practice"] }],
    };
    await expect(measureAxe({ page: pageHere(), record: vi.fn() })).rejects.toThrow(
      "axe rule without a criterion tag: own-rule",
    );
  });
});

describe("accessibility lab Tab walk verdicts", () => {
  afterEach(() => delete window.__a11yLab);

  const stop = (id) => ({
    stop: id,
    onBody: false,
    inRoot: true,
    rootOpen: true,
    rootModal: true,
    obscured: "visible",
    element: { label: id },
  });
  const group = (...ids) => ({ stops: ids, element: { label: ids.join("+") } });
  const outside = { ...stop("x"), inRoot: false };

  /** What a walk records when Tab visits `presses` and the two inventories read these groups. */
  async function walked(presses, before, after = before) {
    const inventories = [before, after];
    const queue = [...presses];
    let fresh = 0;
    window.__a11yLab = {
      keepScroll: () => undefined,
      restoreScroll: () => undefined,
      describe: () => ({ label: "surface" }),
      // Past the scripted presses every Tab reaches another new stop, up to the walk's limit.
      focusInfo: () => queue.shift() ?? stop(`more-${String((fresh += 1))}`),
      tabInventory: () => inventories.shift(),
    };
    const record = vi.fn();
    await measureWalk({ page: pageHere(), record }, { visible: false, reverse: false });
    return record.mock.calls.map(([observation]) => observation);
  }

  const unvisited = (observations) =>
    observations
      .filter((observation) => observation.rule === "tab-stop-unvisited")
      .map((observation) => observation.element.label);

  it.each([
    ["cycled", [stop("a"), stop("a")]],
    ["left", [stop("a"), { ...outside, rootModal: false }]],
  ])("reviews the stops a walk that %s never visited", async (_end, presses) => {
    const inventory = [group("a"), group("b"), group("c")];
    expect(unvisited(await walked(presses, inventory))).toEqual(["b", "c"]);
  });

  it("reviews only stops that were eligible before and still are, by group", async () => {
    const before = [group("a", "a2"), group("gone")];
    const after = [group("a", "a2"), group("new")];
    expect(unvisited(await walked([stop("a2"), stop("a2")], before, after))).toEqual([]);
  });

  it.each([
    ["closed", [stop("a"), { ...stop("a"), rootOpen: false }]],
    ["limit", []],
  ])("reviews no stop after a walk that ended at %s", async (_end, presses) => {
    expect(unvisited(await walked(presses, [group("a"), group("b")]))).toEqual([]);
  });

  it("reviews the surface itself when it closed before the stops could be compared", async () => {
    const observations = await walked([stop("a"), stop("a")], [group("a"), group("b")], null);
    expect(observations).toContainEqual(
      expect.objectContaining({ outcome: "review", rule: "tab-stop-unvisited" }),
    );
    expect(unvisited(observations)).toEqual([""]);
  });

  it.each([
    ["every stop was visited", [stop("a"), stop("a")], [group("a")]],
    ["one member reached each group", [stop("a2"), stop("a2")], [group("a", "a2")]],
  ])("reviews nothing for a closed surface when %s", async (_name, presses, before) => {
    expect(unvisited(await walked(presses, before, null))).toEqual([]);
  });

  it("finds Tab leaving an open modal for a page element", async () => {
    const [observation] = await walked([stop("a"), outside], []);
    expect(observation).toMatchObject({
      measurement: "focus-order",
      outcome: "finding",
      element: { label: "x" },
    });
    expect(observation.rule).toBeUndefined();
  });

  it.each([
    [true, "Tab left the modal open without a focused page control. "],
    [false, "page control and the document has lost focus. "],
  ])("reviews Tab reaching the body, document focused: %s", async (documentHasFocus, text) => {
    const body = { onBody: true, inRoot: false, rootOpen: true, rootModal: true, documentHasFocus };
    const [observation] = await walked([stop("a"), body], []);
    expect(observation).toMatchObject({
      rule: "modal-body-focus",
      outcome: "review",
      element: { label: "surface" },
      detail: expect.stringContaining(text),
    });
  });
});
