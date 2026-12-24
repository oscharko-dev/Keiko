// @vitest-environment jsdom
// Accessibility lab (#4958): the in-page helpers that need no layout (signatures, roles, names, the
// 2.5.8 spacing geometry, motion properties), the assembled page script, and the pure verdicts of
// the layout, motion and negative-control measurements. jsdom has no layout, so everything that
// reads real geometry is proven by the negative control in a real browser instead.
/* global document, window, Element, Range */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inventoryOf,
  layoutObservations,
  signatureOf,
} from "../testing/accessibility-lab/measure-layout.mjs";
import {
  MOTION_THRESHOLD_MS,
  motionObservations,
} from "../testing/accessibility-lab/measure-motion.mjs";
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

  /** A box whose content is wider than it is; jsdom has no layout, so the sizes are given. */
  function sized(element, { client, scroll }) {
    Object.defineProperties(element, {
      clientWidth: { value: client, configurable: true },
      scrollWidth: { value: scroll, configurable: true },
    });
  }

  it("finds every visible box that scrolls horizontally, with the 2-D exemption per box", () => {
    const restore = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = () => ({ ...rect(0, 0, 20, 20), x: 0, y: 0 });
    // jsdom implements none of these; the scroll positions themselves are the negative control's part.
    document.elementsFromPoint = () => [];
    Element.prototype.scrollTo = () => undefined;
    Range.prototype.getClientRects = () => [rect(0, 0, 900, 20)];
    const pageScroll = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    try {
      document.body.innerHTML = `<section id="root" class="window">
        <div class="body-box" style="overflow: auto"><div>A long row</div></div>
        <div class="table-box" style="overflow: scroll"><table></table></div>
        <div role="grid"><div class="grid-box" style="overflow-x: auto"></div></div>
        <div class="cut-box" style="overflow: hidden"></div>
        <div class="menu-box" style="overflow: auto"><div style="overflow: hidden">A long row</div></div>
        <div class="fitting-box" style="overflow: auto"></div>
      </section>`;
      for (const box of document.querySelectorAll('[class$="-box"]')) {
        sized(box, { client: 300, scroll: box.className === "fitting-box" ? 300 : 900 });
      }
      new Function(PAGE_LIBRARY_SOURCE)();
      const facts = window.__a11yLab.layout(document.getElementById("root"));
      expect(
        facts.scrollersX.map((box) => [box.classes.join("."), box.twoD, box.showsContent]),
      ).toEqual([
        ["body-box", false, true],
        ["table-box", true, false],
        ["grid-box", true, false],
        // Its long text is cut by the inner box, so nothing drawn reaches past its own sides.
        ["menu-box", false, false],
      ]);
      sized(document.getElementById("root"), { client: 300, scroll: 900 });
      document.getElementById("root").style.overflowX = "auto";
      const own = window.__a11yLab.layout(document.getElementById("root")).scrollersX[0];
      expect(own.classes).toEqual(["window"]);
    } finally {
      Element.prototype.getBoundingClientRect = restore;
      delete document.elementsFromPoint;
      delete Element.prototype.scrollTo;
      delete Range.prototype.getClientRects;
      pageScroll.mockRestore();
    }
  });
});

describe("accessibility lab scrolling only where a person can", () => {
  const PLACES = {
    BODY: rect(0, 0, 800, 600),
    "auto-box": rect(0, 0, 100, 100),
    "cut-box": rect(0, 0, 100, 300),
  };
  const original = Element.prototype.getBoundingClientRect;
  let scrolled;

  beforeEach(() => {
    scrolled = [];
    // The control lies below every box and the page, so each one a person can scroll must move.
    Element.prototype.getBoundingClientRect = function place() {
      return { x: 0, y: 0, ...(PLACES[this.className || this.tagName] ?? rect(0, 2000, 20, 20)) };
    };
    Element.prototype.scrollBy = function record() {
      scrolled.push(this.className || this.tagName);
    };
    Element.prototype.scrollTo = () => undefined;
    document.elementsFromPoint = () => [];
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    document.body.innerHTML = `<div class="auto-box" style="overflow: auto">
      <div class="cut-box" style="overflow: hidden"><button>Below</button></div>
    </div>`;
    new Function(PAGE_LIBRARY_SOURCE)();
  });

  afterEach(() => {
    Element.prototype.getBoundingClientRect = original;
    delete Element.prototype.scrollBy;
    delete Element.prototype.scrollTo;
    delete document.elementsFromPoint;
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("style");
    document.body.removeAttribute("style");
  });

  it.each([
    ["visible", "visible", ["auto-box", "HTML"]],
    ["visible", "auto", ["auto-box", "HTML"]],
    ["visible", "hidden", ["auto-box"]],
    ["hidden", "visible", ["auto-box"]],
    ["hidden", "auto", ["auto-box", "BODY"]],
    ["clip", "visible", ["auto-box"]],
    ["auto", "hidden", ["auto-box", "HTML"]],
  ])("root element %s, body %s: moves %j", (html, body, expected) => {
    document.documentElement.style.overflow = html;
    document.body.style.overflow = body;
    window.__a11yLab.layout(document.body);
    expect(scrolled).toEqual(expected);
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
    pageScrollsX: false,
    scrollersX: [],
    twoD: false,
    root,
    ...overrides,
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
    expect(
      layoutObservations(facts({ laidOut: [parked], lost: [parked] }), 200, inventory),
    ).toEqual([]);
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
    expect(layoutObservations(facts({ scale: 1 }), 200, new Map())).toEqual([]);
    expect(layoutObservations(facts({ scale: 0.995 }), 400, new Map())).toEqual([]);
    const out = layoutObservations(facts({ scale: 0.3 }), 400, new Map());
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
    expect(out[0].detail).toContain("1 controls");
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

  it("keeps controls apart by signature and drops one that 100 % never reached", () => {
    const never = control("Skip", ["skip"]);
    const inventory = inventoryOf(facts({ laidOut: [control("A"), never], lost: [never] }));
    expect([...inventory.keys()]).toEqual([signatureOf(control("A")), signatureOf(never)]);
    const everything = facts({ laidOut: [control("A"), never], lost: [never], hidden: [never] });
    expect(layoutObservations(everything, 400, inventory)).toEqual([]);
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
    expect(layoutObservations(wide, 200, new Map())).toEqual([]);
    const at400 = (overrides) =>
      layoutObservations(facts(overrides), 400, new Map()).map((entry) => [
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

const ANCHORS = {
  "fixed-width": "page-scroll-x",
  "inner-scroller": "#scroll-x",
  "unfocusable-opener": "control-planted>guarded>detail",
};

describe("accessibility lab negative control verdict", () => {
  const finding = (entry, surface = entry.surface ?? "control-planted") => ({
    measurement: entry.measurement,
    criterion: entry.criterion ?? "1.3.1",
    rule: entry.rule,
    outcome: entry.outcome ?? "finding",
    surface,
    signature: {
      classes: [
        "planted-label",
        "planted-contrast",
        "planted-pointer",
        "planted-pointer-region",
        "planted-minus-one",
        "planted-order",
        "planted-ring",
        "planted-panel-ring",
        "planted-late-ring",
        "planted-obscured",
        "modal",
        "planted-target-a",
        "planted-motion",
        "planted-card",
        "planted-scroller",
      ],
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
    const dirty = evaluateControl([...all, finding(PLANTED[2], "control-clean")]);
    expect(dirty.passed).toBe(false);
    expect(dirty.falseFindings).toEqual(["keyboard-reach:2.1.1"]);
  });

  it("takes a review item only for a planted case the bench may not call a finding", () => {
    const uncertain = PLANTED.filter((entry) => entry.outcome === "review").map(
      (entry) => entry.id,
    );
    expect(uncertain).toEqual(["clickable-container", "unfocusable-opener"]);
    const review = PLANTED.map((entry) => ({ ...finding(entry), outcome: "review" }));
    expect(evaluateControl(review).missed).toHaveLength(PLANTED.length - uncertain.length);
    const sure = PLANTED.map((entry) => ({ ...finding(entry), outcome: "finding" }));
    expect(evaluateControl(sure).missed).toEqual(uncertain);
    expect(evaluateControl([]).passed).toBe(false);
  });

  it("ignores review items on the clean page", () => {
    const all = PLANTED.map((entry) => finding(entry));
    const reviewed = { ...finding(PLANTED[2], "control-clean"), outcome: "review" };
    expect(evaluateControl([...all, reviewed]).passed).toBe(true);
  });

  it("does not let the loss on one planted surface stand in for the loss on another", () => {
    const all = PLANTED.map((entry) => finding(entry));
    for (const suffix of ["cut-panel", "rows-panel"]) {
      const surface = `control-planted>${suffix}`;
      const without = all.filter((entry) => entry.surface !== surface);
      const planted = PLANTED.filter((entry) => entry.surface === surface).map((entry) => entry.id);
      expect(planted).toHaveLength(2);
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
