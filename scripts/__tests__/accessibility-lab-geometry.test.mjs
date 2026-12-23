// @vitest-environment jsdom
// Accessibility lab (#4958): the in-page helpers that need no layout (signatures, roles, names, the
// 2.5.8 spacing geometry, motion properties), the assembled page script, and the pure verdicts of
// the layout, motion and negative-control measurements. jsdom has no layout, so everything that
// reads real geometry is proven by the negative control in a real browser instead.
/* global document, window, Element */
import { describe, expect, it } from "vitest";
import { layoutObservations, signatureOf } from "../testing/accessibility-lab/measure-layout.mjs";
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
    rootScrollsX: false,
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
      new Set([signatureOf(control("A"))]),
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
    const inventory = new Set([signatureOf(shown)]);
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
    expect(layoutObservations(facts({ scale: 1 }), 200, new Set())).toEqual([]);
    expect(layoutObservations(facts({ scale: 0.995 }), 400, new Set())).toEqual([]);
    const out = layoutObservations(facts({ scale: 0.3 }), 400, new Set());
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
      new Set([signatureOf(shown)]),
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

  it("reports page and surface scrolling at 400 % only, sparing two-dimensional content", () => {
    expect(
      layoutObservations(facts({ pageScrollsX: true, rootScrollsX: true }), 200, new Set()),
    ).toEqual([]);
    const flat = layoutObservations(
      facts({ pageScrollsX: true, rootScrollsX: true }),
      400,
      new Set(),
    );
    expect(flat.map((entry) => [entry.element.anchor, entry.outcome])).toEqual([
      ["page-scroll-x", "finding"],
      ["#scroll-x", "finding"],
    ]);
    const twoD = layoutObservations(facts({ rootScrollsX: true, twoD: true }), 400, new Set());
    expect(twoD.map((entry) => entry.outcome)).toEqual(["review"]);
    const pageTwoD = layoutObservations(
      facts({ pageScrollsX: true, rootScrollsX: true, twoD: true }),
      400,
      new Set(),
    );
    expect(pageTwoD.map((entry) => entry.outcome)).toEqual(["review", "review"]);
    expect(layoutObservations(facts({}), 400, new Set())).toEqual([]);
  });
});

describe("accessibility lab negative control verdict", () => {
  const finding = (entry, surface = "control-planted") => ({
    measurement: entry.measurement,
    criterion: entry.criterion ?? "1.3.1",
    rule: entry.rule,
    outcome: "finding",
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
      ],
      anchor: entry.id === "fixed-width" ? "page-scroll-x" : "#lost",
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

  it("ignores review items on both pages and fails an empty run", () => {
    const review = PLANTED.map((entry) => ({ ...finding(entry), outcome: "review" }));
    expect(evaluateControl(review).missed).toHaveLength(PLANTED.length);
    expect(evaluateControl([]).passed).toBe(false);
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
      "layout",
      "pointerOnly",
      "positiveTabindex",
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
