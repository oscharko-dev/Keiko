// Accessibility lab (#4958): the criteria table, the finding keys and their merging, and the text
// rule that keeps local paths out of every report.
import { describe, expect, it } from "vitest";
import { checkProperty, unicodeString } from "../../tests/support/property-testing.ts";
import {
  CRITERIA,
  MEASUREMENTS,
  MEASUREMENT_IDS,
  STANDARDS,
  criterionFromAxeTag,
  enClause,
} from "../testing/accessibility-lab/criteria.mjs";
import {
  compareFindings,
  conditionId,
  findingKey,
  mergeObservations,
  safeText,
  signatureText,
  tableBySurface,
} from "../testing/accessibility-lab/findings.mjs";

const element = {
  role: "button",
  tag: "button",
  classes: ["win-btn"],
  parentClasses: ["window"],
  anchor: "",
};
const condition = { theme: "dark", contrast: "baseline", lang: "en", zoom: 100 };

function observation(overrides = {}) {
  return {
    measurement: "focus-visible",
    criterion: "2.4.7",
    outcome: "finding",
    signature: element,
    label: "Close window",
    detail: "identical",
    surface: "window:settings",
    condition,
    ...overrides,
  };
}

describe("accessibility lab criteria", () => {
  it("lists the 55 WCAG 2.2 A and AA criteria and the one AAA criterion it measures", () => {
    const levels = Object.values(CRITERIA).map((entry) => entry.level);
    expect(levels.filter((level) => level === "A" || level === "AA")).toHaveLength(55);
    expect(
      Object.values(CRITERIA)
        .filter((entry) => entry.level === "AAA")
        .map((entry) => entry.id),
    ).toEqual(["2.3.3"]);
    expect(CRITERIA["4.1.1"]).toBeUndefined();
  });

  it("maps level A and AA criteria to their EN 301 549 V4.1.1 clause 9 and AAA to none", () => {
    expect(enClause("2.4.11")).toBe("9.2.4.11");
    expect(enClause("2.5.8")).toBe("9.2.5.8");
    expect(enClause("1.4.10")).toBe("9.1.4.10");
    expect(enClause("2.3.3")).toBeNull();
    expect(() => enClause("9.9.9")).toThrow(/Unknown WCAG 2.2 criterion/u);
    expect(STANDARDS.en301549.name).toContain("V4.1.1");
  });

  it("reads success criteria from axe tags and ignores everything else", () => {
    expect(criterionFromAxeTag("wcag143")).toBe("1.4.3");
    expect(criterionFromAxeTag("wcag1412")).toBe("1.4.12");
    expect(criterionFromAxeTag("wcag2aa")).toBeUndefined();
    expect(criterionFromAxeTag("wcag411")).toBeUndefined();
    expect(criterionFromAxeTag("cat.forms")).toBeUndefined();
    expect(criterionFromAxeTag("")).toBeUndefined();
  });

  it("gives every measurement a known criterion, a method and what a machine cannot judge", () => {
    for (const id of MEASUREMENT_IDS) {
      const entry = MEASUREMENTS[id];
      if (entry.criterion !== undefined) expect(CRITERIA[entry.criterion]).toBeDefined();
      expect(entry.method.length).toBeGreaterThan(20);
      expect(entry.limits.length).toBeGreaterThan(10);
    }
  });
});

describe("accessibility lab findings", () => {
  it("keys a defect by measurement, criterion, rule and signature, not by name, place or condition", () => {
    const base = findingKey(observation());
    expect(
      findingKey(
        observation({
          label: "Fenster schließen",
          surface: "window:git",
          condition: { ...condition, lang: "de" },
        }),
      ),
    ).toBe(base);
    expect(
      findingKey(observation({ signature: { ...element, classes: ["win-btn", "other"] } })),
    ).not.toBe(base);
    expect(
      findingKey(observation({ measurement: "focus-obscured", criterion: "2.4.11" })),
    ).not.toBe(base);
    expect(findingKey(observation({ rule: "label" }))).not.toBe(base);
    expect(base).toMatch(/^[0-9a-f]{16}$/u);
  });

  it("sorts classes so the order the browser lists them in does not matter", () => {
    expect(signatureText({ ...element, classes: ["b", "a"] })).toBe(
      signatureText({ ...element, classes: ["a", "b"] }),
    );
    expect(() => signatureText(null)).toThrow(/signature/u);
  });

  it("merges the same defect in many windows and conditions into one finding with its places", () => {
    const merged = mergeObservations([
      observation(),
      observation({ surface: "window:git" }),
      observation({ condition: { ...condition, theme: "light" } }),
      observation({ condition: { ...condition, theme: "light" } }),
    ]);
    expect(merged.findings).toHaveLength(1);
    expect(merged.findings[0].places).toEqual([
      { surface: "window:git", conditions: ["dark/baseline/en/100%"] },
      {
        surface: "window:settings",
        conditions: ["dark/baseline/en/100%", "light/baseline/en/100%"],
      },
    ]);
    expect(merged.findings[0].en301549).toBe("9.2.4.7");
  });

  it("lists as places of a finding only where it was a finding, never a review-only sighting", () => {
    const reviewThere = { surface: "window:editor", outcome: "review" };
    for (const order of [
      [observation(reviewThere), observation()],
      [observation(), observation(reviewThere)],
    ]) {
      const merged = mergeObservations(order);
      expect(merged.findings).toHaveLength(1);
      expect(merged.review).toHaveLength(0);
      expect(merged.findings[0].places).toEqual([
        { surface: "window:settings", conditions: ["dark/baseline/en/100%"] },
      ]);
      expect([...tableBySurface(merged.findings).keys()]).toEqual(["window:settings"]);
    }
  });

  it("keeps an uncertain observation a review item until a sure one of the same defect arrives", () => {
    const reviewOnly = mergeObservations([observation({ outcome: "review" })]);
    expect(reviewOnly.findings).toHaveLength(0);
    expect(reviewOnly.review).toHaveLength(1);
    const promoted = mergeObservations([
      observation({ outcome: "review", detail: "unsure" }),
      observation({ detail: "sure" }),
    ]);
    expect(promoted.findings).toHaveLength(1);
    expect(promoted.findings[0].detail).toBe("sure");
  });

  it("refuses observations it cannot place in the report", () => {
    expect(() => mergeObservations([observation({ measurement: "nope" })])).toThrow(
      /Unknown measurement/u,
    );
    expect(() => mergeObservations([observation({ criterion: "7.7.7" })])).toThrow(
      /Unknown criterion/u,
    );
    expect(() => mergeObservations([observation({ criterion: "2.1.1" })])).toThrow(
      /reports 2.4.7/u,
    );
    expect(() => mergeObservations([observation({ outcome: "maybe" })])).toThrow(
      /Unknown outcome/u,
    );
    expect(() => mergeObservations([observation({ surface: "" })])).toThrow(/surface/u);
    expect(mergeObservations([])).toEqual({ findings: [], review: [] });
  });

  it("orders findings by criterion number, measurement and key", () => {
    const merged = mergeObservations([
      observation({ measurement: "reflow", criterion: "1.4.10" }),
      observation({ measurement: "resize-text", criterion: "1.4.4" }),
      observation({ measurement: "axe", criterion: "1.4.3", rule: "color-contrast" }),
    ]);
    expect(merged.findings.map((entry) => entry.criterion)).toEqual(["1.4.3", "1.4.4", "1.4.10"]);
  });

  it("names conditions and counts findings by surface and criterion", () => {
    expect(conditionId({ ...condition, motion: "reduced-motion" })).toBe(
      "dark/baseline/en/100%/reduced-motion",
    );
    const merged = mergeObservations([
      observation(),
      observation({ surface: "window:git" }),
      observation({ measurement: "reflow", criterion: "1.4.10" }),
    ]);
    const table = tableBySurface(merged.findings);
    expect(table.get("window:settings")?.get("2.4.7")).toBe(1);
    expect(table.get("window:settings")?.get("1.4.10")).toBe(1);
    expect(table.get("window:git")?.get("2.4.7")).toBe(1);
  });

  it("compares two runs by finding keys only", () => {
    const one = { findings: [{ key: "a" }, { key: "b" }] };
    expect(compareFindings(one, { findings: [{ key: "b" }, { key: "a" }] })).toEqual({
      same: true,
      added: [],
      removed: [],
    });
    expect(compareFindings(one, { findings: [{ key: "a" }, { key: "c" }] })).toEqual({
      same: false,
      added: ["b"],
      removed: ["c"],
    });
    expect(compareFindings({}, {})).toEqual({ same: true, added: [], removed: [] });
  });
});

describe("accessibility lab report text", () => {
  it("cuts private paths, collapses whitespace and bounds the length", () => {
    expect(safeText("Editor — D:\\work\\lab\\project — selected", ["D:\\work\\lab"])).toBe(
      "Editor — <fixture>\\project — selected",
    );
    expect(safeText("Files C:\\Users\\someone\\x", [])).toBe("Files <path>");
    // A path may hold spaces, so it runs to the end of the text unless a quote, bracket or dash stops it.
    expect(safeText("see /home/someone/x now", [])).toBe("see <path>");
    expect(safeText("  a \n b  ")).toBe("a b");
    expect(safeText(undefined)).toBe("");
    expect(safeText("x".repeat(200))).toHaveLength(80);
    expect(safeText("x".repeat(300), [], 240)).toHaveLength(240);
    expect(safeText("x".repeat(200), [], 240)).toHaveLength(200);
  });

  it("cuts a path with spaces up to a quote, bracket or dash, and leaves URLs alone", () => {
    expect(safeText("see C:\\Users\\Jane Doe\\file.txt", [])).toBe("see <path>");
    expect(safeText('"C:/x y/z" quoted', [])).toBe('"<path>" quoted');
    expect(safeText("Editor — D:\\Soft ware\\x — selected", [])).toBe("Editor — <path> — selected");
    expect(safeText("open /home/jane doe/a.txt (copy)", [])).toBe("open <path> (copy)");
    expect(safeText("file:///home/jane/a.txt", [])).toBe("file://<path>");
    expect(safeText("http://127.0.0.1:41983/x", [])).toBe("http://127.0.0.1:41983/x");
    expect(safeText("https://example.com/home/x", [])).toBe("https://example.com/home/x");
  });

  it("never lets a drive path through, whatever surrounds it", async () => {
    await checkProperty({
      name: "accessibility-lab safeText drops drive paths",
      generate: (random) =>
        `${unicodeString(20)(random)} ${random.pick(["C", "D", "z"])}:\\${unicodeString(12)(random).replaceAll(/\s/gu, "")}x ${unicodeString(20)(random)}`,
      property: (value) => {
        expect(safeText(value)).not.toMatch(/[A-Za-z]:\\[^\s]/u);
      },
    });
  });
});
