// KEIKO-0477 regression pin: design-system/lift-icons.jsx (JSX/spec mirror) and
// design-system/lift-glyphs.js (vanilla-JS renderer used by every design-system page) must
// stay geometry-identical for every shared icon key. Before this gate, either file could be
// hand-edited without the other's copy updating, silently desyncing the icon rendered on
// the JSX-driven Icon System page from every other design-system doc page.
//
// The gate is scripts/check-lift-icon-parity.mjs. This pin covers the two invariants that
// the gate is worthless without:
//   1. The gate PASSES against the current on-disk sources (there is no divergence today).
//   2. The gate BITES: a mutated fixture where one icon's path-data byte differs must
//      produce a divergence report. Without this, the gate could silently degrade into a
//      no-op that always passes.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkParity } from "../check-lift-icon-parity.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");
const originalJsxPath = resolve(repoRoot, "design-system", "lift-icons.jsx");
const originalJsPath = resolve(repoRoot, "design-system", "lift-glyphs.js");

let scratchDir;

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), "keiko-0477-parity-"));
});
afterEach(() => {
  rmSync(scratchDir, { recursive: true, force: true });
});

function fixtureCopy() {
  const jsxCopy = join(scratchDir, "lift-icons.jsx");
  const jsCopy = join(scratchDir, "lift-glyphs.js");
  writeFileSync(jsxCopy, readFileSync(originalJsxPath, "utf8"));
  writeFileSync(jsCopy, readFileSync(originalJsPath, "utf8"));
  return { jsxCopy, jsCopy };
}

describe("scripts/check-lift-icon-parity.mjs — lift-icons.jsx ↔ lift-glyphs.js parity", () => {
  it("passes against the current on-disk design-system sources", () => {
    // Uses the default paths — the real production files must be parity-clean right now.
    expect(checkParity()).toEqual([]);
  });

  it("bites when a single path-data literal is hand-edited in lift-glyphs.js", () => {
    // Mutate one glyph's `d` string on the JS side to a different value. The corresponding
    // JSX entry still names the untouched value, so the gate must report a divergence for
    // this key (and only this key). If the mutation slips through, the gate is a no-op.
    const { jsxCopy, jsCopy } = fixtureCopy();
    const original = readFileSync(jsCopy, "utf8");
    // Target "plus" — a small, single-path glyph on the JS side.
    const mutated = original.replace(
      'plus: P("M12 5 V19 M5 12 H19")',
      'plus: P("M12 5 V19 M6 13 H18")',
    );
    expect(mutated, "sanity: the target string must exist in lift-glyphs.js").not.toBe(original);
    writeFileSync(jsCopy, mutated);

    const divergences = checkParity({ jsxPath: jsxCopy, jsPath: jsCopy });
    expect(divergences.length).toBeGreaterThan(0);
    expect(divergences.some((d) => d.startsWith("plus:"))).toBe(true);
  });

  it("bites when a gearPath option is changed in lift-glyphs.js", () => {
    // Both sides pass gearPath one options object; the JS side must be read field by field.
    const { jsxCopy, jsCopy } = fixtureCopy();
    const original = readFileSync(jsCopy, "utf8");
    const mutated = original.replace("gapHalf: 6.7", "gapHalf: 6.9");
    expect(mutated, "sanity: the gearPath option must exist in lift-glyphs.js").not.toBe(original);
    writeFileSync(jsCopy, mutated);

    const divergences = checkParity({ jsxPath: jsxCopy, jsPath: jsCopy });
    expect(divergences.some((d) => d.startsWith("settings:"))).toBe(true);
  });

  it.each([
    [
      "a positional call",
      /gearPath\(\{\s*cx:[^}]*\}\)/u,
      "gearPath(12, 12, 8.7, 6.4, 8, 8, 7, 6.7)",
    ],
    ["a spread", "gapHalf: 6.7", "gapHalf: 6.7, ...wide"],
    ["a quoted key", "gapHalf: 6.7", 'gapHalf: 6.7, "gapHalf": 40'],
    ["a repeated field", "gapHalf: 6.7", "gapHalf: 6.7, gapHalf: 40"],
    ["an extra field", "gapHalf: 6.7", "gapHalf: 6.7, bogus: 1"],
    ["a missing field", "gapHalf: 6.7,", ""],
  ])("refuses %s for gearPath instead of judging it", (_shape, search, replacement) => {
    const { jsxCopy, jsCopy } = fixtureCopy();
    const original = readFileSync(jsCopy, "utf8");
    const mutated = original.replace(search, replacement);
    expect(mutated, "sanity: the gearPath call must exist in lift-glyphs.js").not.toBe(original);
    writeFileSync(jsCopy, mutated);

    expect(() => checkParity({ jsxPath: jsxCopy, jsPath: jsCopy })).toThrow(/gearPath/u);
  });

  it("reads a gearPath option behind a comment and a value with a colon", () => {
    const { jsxCopy, jsCopy } = fixtureCopy();
    for (const path of [jsxCopy, jsCopy]) {
      const original = readFileSync(path, "utf8");
      const mutated = original.replace(
        /teeth: 8,(\s*)half:/u,
        "teeth: true ? 8 : 6, /* kept */$1half:",
      );
      expect(mutated, "sanity: the gearPath options must exist in both files").not.toBe(original);
      writeFileSync(path, mutated.replace("gapHalf: 6.7,", "gapHalf: 6.7, // gap"));
    }

    expect(checkParity({ jsxPath: jsxCopy, jsPath: jsCopy })).toEqual([]);
  });

  it.each([
    ["line comments that open and close a block", "gapHalf: 6.7, // /*\n gapHalf: 40, // */"],
    ["a comment ended by a line separator", "gapHalf: 6.7, // c\u2028 gapHalf: 40,"],
    ["a comment ended by a carriage return", "gapHalf: 6.7, // c\r gapHalf: 40,"],
  ])("sees a gearPath option that %s would hide from a text search", (_shape, replacement) => {
    const { jsxCopy, jsCopy } = fixtureCopy();
    const original = readFileSync(jsxCopy, "utf8");
    const mutated = original.replace("gapHalf: 6.7,", replacement);
    expect(mutated, "sanity: the gearPath option must exist in lift-icons.jsx").not.toBe(original);
    writeFileSync(jsxCopy, mutated);

    expect(() => checkParity({ jsxPath: jsxCopy, jsPath: jsCopy })).toThrow(/gearPath/u);
  });

  it("bites when a helper call argument is changed on the JSX side", () => {
    // Change one integer inside a helper call — same helper, different geometry. This is
    // the second class of edit the gate must catch (the first is a literal path-data byte).
    const { jsxCopy, jsCopy } = fixtureCopy();
    const original = readFileSync(jsxCopy, "utf8");
    // Target the "search" icon's `ring(10.5, 10.5, 6)` — well-known and unique.
    const mutated = original.replace("ring(10.5, 10.5, 6)", "ring(10.5, 10.5, 7)");
    expect(mutated, "sanity: the target ring call must exist in lift-icons.jsx").not.toBe(original);
    writeFileSync(jsxCopy, mutated);

    const divergences = checkParity({ jsxPath: jsxCopy, jsPath: jsCopy });
    expect(divergences.length).toBeGreaterThan(0);
    expect(divergences.some((d) => d.startsWith("search:"))).toBe(true);
  });

  it.each([
    [
      "text after a P(...) call in lift-glyphs.js",
      "js",
      'plus: P("M12 5 V19 M5 12 H19")',
      'plus: P("M12 5 V19 M5 12 H19") || P("M0 0")',
    ],
    [
      "a second call after P(...) in lift-glyphs.js",
      "js",
      'plus: P("M12 5 V19 M5 12 H19")',
      'plus: P("M12 5 V19 M5 12 H19").replace("12", "13")',
    ],
    [
      "an unknown element in a raw string",
      "js",
      '<circle cx="6" cy="17.4" r="2.3"/>',
      '<circle cx="6" cy="17.4" r="2.3"/><line x1="0"/>',
    ],
    [
      "a spread after d= in lift-icons.jsx",
      "jsx",
      'd="M12 5 V19 M5 12 H19"',
      'd="M12 5 V19 M5 12 H19" {...wide}',
    ],
    [
      "an extra attribute on a <path>",
      "jsx",
      'd="M12 5 V19 M5 12 H19"',
      'd="M12 5 V19 M5 12 H19" transform="scale(2)"',
    ],
    [
      "a computed attribute on a <circle>",
      "jsx",
      'r="5" fill="currentColor"',
      'r="5" transform={shift} fill="currentColor"',
    ],
    [
      "an unquoted attribute on a <circle>",
      "js",
      '<circle cx="6" cy="17.4" r="2.3"/>',
      '<circle cx="6" cy="17.4" r="2.3" transform=scale(2)/>',
    ],
    [
      "a bare attribute on a <circle>",
      "js",
      '<circle cx="6" cy="17.4" r="2.3"/>',
      '<circle cx="6" cy="17.4" r="2.3" hidden/>',
    ],
    [
      "a repeated attribute on a <circle>",
      "js",
      '<circle cx="6" cy="17.4" r="2.3"/>',
      '<circle cx="6" cy="17.4" r="9" r="2.3"/>',
    ],
  ])("refuses %s instead of ignoring it", (_shape, side, search, replacement) => {
    const { jsxCopy, jsCopy } = fixtureCopy();
    const target = side === "js" ? jsCopy : jsxCopy;
    const original = readFileSync(target, "utf8");
    const mutated = original.replace(search, replacement);
    expect(mutated, "sanity: the mutated text must exist").not.toBe(original);
    writeFileSync(target, mutated);

    expect(() => checkParity({ jsxPath: jsxCopy, jsPath: jsCopy })).toThrow(
      /unrecognised|unreadable/u,
    );
  });
});
