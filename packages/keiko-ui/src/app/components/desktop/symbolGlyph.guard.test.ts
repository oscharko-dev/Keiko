import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// "Keiko Icon System.html": a picture in the interface comes from Icons.tsx, never from a character
// that looks like one. A character follows the font, so it has another weight and height on every
// system. These are the ones that existed when the rule was written; a number here only goes down.
// Allowed anywhere: the signs of a changed line (+, −) and a sign between words ("a → b", "3 × 4").
const STAND_INS: Readonly<Record<string, number>> = {
  "components/desktop/ChatWindow.tsx": 1,
  "components/desktop/ConnectedScopePill.tsx": 2,
  "components/desktop/widgets/cards/EditorGitHunkPeek.tsx": 1,
  "components/desktop/widgets/cards/EditorWidget.tsx": 1,
  "components/desktop/widgets/cards/shared/diffView.tsx": 1,
  "components/desktop/widgets/panels/PromptEnhancerPanel.tsx": 1,
  "components/desktop/widgets/quality-intelligence/DriftPanel.tsx": 2,
  "components/desktop/widgets/quality-intelligence/qiShared.tsx": 1,
};

// Classes that only name a place for a test and carry no look. No new ones.
const LOOKLESS_CLASSES: readonly string[] = [
  "components/desktop/widgets/coding-workbench/CodingWorkbenchTimeline.tsx: styles.cmpCmdFact",
  "components/desktop/widgets/coding-workbench/CodingWorkbenchTimeline.tsx: styles.cmpToolGroup",
];

const APP = join(__dirname, "..", "..");
const PICTURE = /^[\u2190-\u21ff\u2300-\u23ff\u25a0-\u27bf\u2b00-\u2bff\u22ee\u22ef×›‹»«≡Δx!]+$/u;
const CSS_PICTURE = /content:\s*"[^"\w]*[\u2190-\u21ff\u25a0-\u27bf×›‹][^"\w]*"/gu;

function filesEndingIn(suffix: string): readonly string[] {
  return readdirSync(APP, { recursive: true })
    .map((name) => String(name).split(sep).join("/"))
    .filter((name) => name.endsWith(suffix) && !name.includes(".test."));
}

/** Text beside other content belongs to a sentence; alone in its element it is a picture. */
function standsAlone(shown: ts.Node): boolean {
  const { parent } = shown;
  if (!ts.isJsxElement(parent) && !ts.isJsxFragment(parent)) return false;
  return parent.children.every((child) => child === shown || child.getText().trim() === "");
}

function isShownText(node: ts.Node): node is ts.JsxText | ts.StringLiteralLike {
  if (ts.isJsxText(node)) return standsAlone(node);
  if (!ts.isStringLiteralLike(node)) return false;
  let parent = node.parent;
  while (ts.isConditionalExpression(parent) || ts.isParenthesizedExpression(parent)) {
    parent = parent.parent;
  }
  return ts.isJsxExpression(parent) && standsAlone(parent);
}

function countStandIns(source: string): number {
  const file = ts.createSourceFile("surface.tsx", source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (isShownText(node) && PICTURE.test(node.text.trim())) count += 1;
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}

/** Opening tags of icon-sized editor buttons that carry no name, so what they show is words. */
function countWordsInIconButtons(source: string): number {
  const file = ts.createSourceFile("surface.tsx", source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isJsxOpeningElement(node) && node.tagName.getText() === "button") {
      const attributes = node.attributes.getText();
      if (/\bed-icon-action\b/u.test(attributes) && !attributes.includes("aria-label")) count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}

describe("icon-sized buttons", () => {
  // `.ed-icon-action` is a fixed 26px square: a word in it runs out of the button and is cut off.
  it("hold an icon with a name, never a word", () => {
    expect(countWordsInIconButtons('<button className="ed-icon-action">Cancel</button>')).toBe(1);
    expect(
      countWordsInIconButtons(
        '<button className="ed-icon-action" aria-label="Close"><X /></button>',
      ),
    ).toBe(0);
    const found = filesEndingIn(".tsx").filter(
      (name) => countWordsInIconButtons(readFileSync(join(APP, name), "utf8")) > 0,
    );
    expect(found).toEqual([]);
  });
});

describe("characters that stand in for an icon", () => {
  it("sees text, a literal and both branches of a choice, and leaves words and diff signs alone", () => {
    expect(countStandIns("const a = <i>●</i>;")).toBe(1);
    expect(countStandIns('const a = <i>{"✓"}</i>;')).toBe(1);
    expect(countStandIns('const a = <i>{open ? "▾" : "▸"}</i>;')).toBe(2);
    expect(countStandIns('const a = <i title="×">a → b, +3 −1</i>;')).toBe(0);
    expect(countStandIns("const a = <i>{wide} × {high}</i>;")).toBe(0);
  });

  it("does not grow in any surface", () => {
    const found = Object.fromEntries(
      filesEndingIn(".tsx")
        .map((name) => [name, countStandIns(readFileSync(join(APP, name), "utf8"))])
        .filter(([, count]) => count !== 0),
    );
    expect(found).toEqual(STAND_INS);
  });

  it("does not come from a stylesheet either", () => {
    const found = filesEndingIn(".module.css").filter(
      (name) => (readFileSync(join(APP, name), "utf8").match(CSS_PICTURE) ?? []).length > 0,
    );
    expect(found).toEqual([]);
  });
});

describe("classes of a stylesheet module", () => {
  // A class the module does not define reads as "undefined": the element silently loses its look.
  it("exist in the module the component imports", () => {
    const missing = filesEndingIn(".tsx").flatMap((name) => {
      const source = readFileSync(join(APP, name), "utf8");
      return [...source.matchAll(/^import (\w+) from "(\.[^"]+\.module\.css)";$/gmu)].flatMap(
        ([, local = "", path = ""]) => {
          const css = readFileSync(join(APP, name, "..", path), "utf8");
          const defined = new Set([...css.matchAll(/\.([A-Za-z_][\w-]*)/gu)].map((hit) => hit[1]));
          const used = [
            ...source.matchAll(new RegExp(`(?<![\\w./])${local}\\.([A-Za-z_]\\w*)`, "gu")),
          ];
          return used
            .filter(([, cls]) => !defined.has(cls ?? ""))
            .map(([, cls]) => `${name}: ${local}.${cls ?? ""}`);
        },
      );
    });
    expect(missing).toEqual(LOOKLESS_CLASSES);
  });
});
