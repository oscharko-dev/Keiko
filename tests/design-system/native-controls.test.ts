import { ok } from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { withoutHtmlComments } from "./html-comments.js";

const root = resolve(import.meta.dirname, "../../design-system");
const markupSelect = /<\s*select(?=[\s/>])/iu;
const createdSelect = /\bcreateElement(?:NS)?\s*\(\s*(?:[^,)]+,\s*)?["'`]select["'`]/iu;

function hasNativeSelect(source: string): boolean {
  const uncommented = withoutHtmlComments(source);
  return markupSelect.test(uncommented) || createdSelect.test(uncommented);
}

describe("reference control source", () => {
  it("does not join the text around a removed comment into a new comment", () => {
    expect(withoutHtmlComments("<!<!---->-- kept -->")).not.toContain("<!--");
    expect(withoutHtmlComments("a<!-- one\ntwo -->b")).toBe("a b");
  });

  it("recognises native markup, template literals and DOM construction", () => {
    expect(hasNativeSelect('<template><SELECT id="view"></SELECT></template>')).toBe(true);
    expect(hasNativeSelect("const markup = `<select><option>List</option></select>`;")).toBe(true);
    expect(hasNativeSelect('document.createElement("select")')).toBe(true);
    expect(hasNativeSelect('document.createElementNS(namespace, "select")')).toBe(true);
    expect(hasNativeSelect('<keiko-select aria-label="View"></keiko-select>')).toBe(false);
  });

  it("uses the shared select in every reference page and script", () => {
    const offenders = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.(?:html|js)$/u.test(name) && !name.endsWith(".test.js"))
      .filter((name) => hasNativeSelect(readFileSync(resolve(root, name), "utf8")));
    expect(offenders).toEqual([]);
  });
  it("uses a real selector or passive value in model assignment specimens", () => {
    const models = readFileSync(resolve(root, "settings-models.html"), "utf8");
    expect(models).not.toMatch(/class="sm-pick\b/u);
  });

  it("labels each Git draft or merge choice through its own trigger", () => {
    const page = readFileSync(resolve(root, "git-window.html"), "utf8");
    const ids = [...page.matchAll(/\sid="([^"]+)"/gu)].map((match) => match[1]);
    const selects = [...page.matchAll(/<keiko-select\s+id="([^"]+)"/gu)];
    const labels = [...page.matchAll(/<label\s+for="([^"]+)"/gu)].map((match) => match[1]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(selects).toHaveLength(4);
    for (const [, id] of selects) {
      ok(id, "Each Git select declares an ID");
      expect(labels).toContain(`${id}-trigger`);
    }
  });
});

const nativeParts =
  /<(input|progress|summary|meter|datalist)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu;
const productDrawnSummary = /^\s*<span[^>]*data-licon="chevronR?"/u;
const markFollows = {
  checkbox: /^\s*<span[^>]*class="bx\b/u,
  radio: /^\s*<span[^>]*class="rb\b/u,
};
const lockedCheckboxes = [
  'aria-label="Epic: Export in one file"',
  'aria-label="Story: Export all rows"',
  'aria-label="Story: Show the progress of an export"',
];

function lockedFinding(name: string, tag: string, after: string): boolean {
  // Locked connector-results Jira proposal rows must adopt c-check.
  if (name === "connector-results.html")
    return lockedCheckboxes.some((label) => tag.includes(label));
  // Locked Workbench Frame push approval Details still draws the browser marker.
  return (
    name === "coding-workbench-frame.html" && /^\s*<span data-de="Details">Details/u.test(after)
  );
}

function hasControlSurface(kind: string, tag: string, after: string, name: string): boolean {
  switch (kind) {
    case "summary":
      return /class="[^"]*\bc-disclosure\b/u.test(tag) || productDrawnSummary.test(after);
    case "progress":
      return /class="[^"]*\bc-reference-progress\b/u.test(tag);
    case "meter":
    case "datalist":
      return false;
    case "input":
      return hasInputSurface(tag, after, name);
    default:
      return true;
  }
}

function hasInputSurface(tag: string, after: string, name: string): boolean {
  const type = /\btype\s*=\s*["']?([\w-]+)/iu.exec(tag)?.[1]?.toLowerCase();
  if (type === "checkbox" || type === "radio") return markFollows[type].test(after);
  if (["number", "date", "range", "file"].includes(type ?? "")) {
    return hasReferenceInputSurface(tag, name, type);
  }
  return (
    !/\blist\s*=/iu.test(tag) &&
    !["time", "datetime-local", "week", "month", "color"].includes(type ?? "")
  );
}

function hasReferenceInputSurface(tag: string, name: string, type: string | undefined): boolean {
  if (name !== "inputs.html") return false;
  if (type === "file") return /\bid="sample-file"/u.test(tag) && /\bhidden(?=[\s/>])/u.test(tag);
  return /\b(?:id="(?:step|calendar|sl1|sl2)"|class="seg")/u.test(tag);
}

function unpaintedMarkup(source: string, name: string): string[] {
  const content = withoutHtmlComments(source);
  const constructed =
    /\bcreateElement(?:NS)?\s*\(\s*(?:[^,)]+,\s*)?["'`](meter|datalist|progress|summary)["'`]/giu;
  const typeChange =
    /(?:\.type\s*=\s*|\.setAttribute\(\s*["'`]type["'`]\s*,\s*)["'`](color|time|datetime-local|week|month|checkbox|radio|range|number|date|file)["'`]/giu;
  const generated = [...content.matchAll(constructed), ...content.matchAll(typeChange)].map(
    (match) => name + ": browser-painted " + String(match[1]),
  );
  return generated.concat(
    [...content.matchAll(nativeParts)].flatMap((match) => {
      const [tag, kind] = match;
      if (kind === undefined) throw new Error("Missing control tag name");
      const index = match.index;
      const after = content.slice(index + tag.length, index + tag.length + 350);
      return hasControlSurface(kind.toLowerCase(), tag, after, name) ||
        lockedFinding(name, tag, after)
        ? []
        : [name + ": " + tag.replace(/\s+/gu, " ")];
    }),
  );
}

describe("browser-drawn reference controls", () => {
  it("recognises unpainted controls in authored and generated markup", () => {
    expect(
      unpaintedMarkup(
        '<summary>Read more</summary><progress max="12" value="8"></progress><input type="checkbox">' +
          '<input type="color">' +
          'const markup = `<input list="names"><datalist id="names"></datalist>`;',
        "new-page.html",
      ),
    ).toHaveLength(6);
    expect(
      unpaintedMarkup(
        '<summary class="c-disclosure">Read more</summary><label class="c-check"><input type="checkbox">' +
          '<span class="bx"></span></label>',
        "new-page.html",
      ),
    ).toEqual([]);
  });

  it("recognises browser-painted controls constructed through the DOM API", () => {
    expect(
      unpaintedMarkup(
        "const knob = document.createElement('input'); knob.type = 'color'; " +
          "const meter = document.createElement('meter'); " +
          "const progress = document.createElement('progress'); " +
          "const mark = document.createElement('input'); mark.setAttribute('type', 'checkbox');",
        "new-page.js",
      ),
    ).toHaveLength(4);
  });

  it("uses shared control surfaces across HTML, templates and script markup", () => {
    const offenders = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.(?:html|js)$/u.test(name) && !name.endsWith(".test.js"))
      .flatMap((name) => unpaintedMarkup(readFileSync(resolve(root, name), "utf8"), name));
    expect(offenders).toEqual([]);
  });
});
