// @vitest-environment jsdom
// The rule of patterns.html#depth: closed is one line with one state and at most one main button,
// every level is built the same, and original text stands only at the innermost level.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../design-system");
const RAW = "pre, blockquote, .c-fold-raw";

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

function ownLevel(body: Element, selector: string): Element[] {
  return [...body.querySelectorAll(selector)].filter((hit) => hit.closest(".c-fold-body") === body);
}

function lineFaults(fold: Element, name: string): string[] {
  const faults: string[] = [];
  const line = fold.querySelector(":scope > .c-fold-line");
  const toggle = line?.querySelector(":scope > .c-fold-toggle");
  const body = fold.querySelector(":scope > .c-fold-body");
  if (!line || !toggle || !body || toggle.getAttribute("aria-controls") !== body.id) {
    return [`${name}: not built as a line with its body`];
  }
  const open = toggle.getAttribute("aria-expanded") === "true";
  if (open === body.hasAttribute("hidden")) faults.push(`${name}: arrow and body disagree`);
  if (line.querySelectorAll(".c-fold-state").length > 1) faults.push(`${name}: two states`);
  if (line.querySelectorAll(".c-btn--primary").length > 1) faults.push(`${name}: two main buttons`);
  if (line.querySelector(`${RAW}, .c-fold-say`)) faults.push(`${name}: text on the closed line`);
  return faults;
}

function bodyFaults(fold: Element, name: string): string[] {
  const body = fold.querySelector(":scope > .c-fold-body");
  if (!body) return [];
  const faults: string[] = [];
  const buttons = ownLevel(body, ".c-btn--primary").filter((b) => !b.closest(".c-fold-line"));
  if (buttons.length > 1) faults.push(`${name}: two main buttons on one level`);
  const deeper = body.querySelector(".c-fold") !== null;
  if (deeper && ownLevel(body, RAW).length > 0 && !fold.hasAttribute("data-ask")) {
    faults.push(`${name}: original text above the innermost level`);
  }
  return faults;
}

function faultsOf(page: Document): string[] {
  return [...page.querySelectorAll(".c-fold")].flatMap((fold) => {
    const name = fold.querySelector(".c-fold-name")?.textContent ?? "(unnamed)";
    return [...lineFaults(fold, name), ...bodyFaults(fold, name)];
  });
}

const pages = readdirSync(root)
  .filter((file) => file.endsWith(".html"))
  .map((file) => ({ file, html: readFileSync(join(root, file), "utf8") }))
  .filter(({ html }) => html.includes('class="c-fold"'));

describe("depth on demand", () => {
  it("covers the pages that show results and sources", () => {
    expect(pages.map(({ file }) => file).sort()).toEqual([
      "coding-workbench-frame.html",
      "connector-results.html",
      "patterns.html",
    ]);
  });

  it.each(pages)("$file keeps every line to one state and one main button", ({ html }) => {
    expect(faultsOf(parse(html))).toEqual([]);
  });

  it("shows every GitHub and Jira result as such a line, never as a card", () => {
    const html = readFileSync(join(root, "connector-results.html"), "utf8");
    expect(parse(html).querySelector(".wf-spec-card")).toBeNull();
  });

  it("keeps the first level of the Overview to such lines", () => {
    const html = readFileSync(join(root, "coding-workbench-frame.html"), "utf8");
    const list = parse(html).querySelector(".wf-side-list");
    const first = [...(list?.children ?? [])].flatMap((child) =>
      child.matches(".c-fold") ? [child] : [...child.children],
    );
    expect(first.length).toBeGreaterThan(0);
    expect(first.filter((child) => !child.matches(".c-fold"))).toEqual([]);
  });

  it.each([
    ["two states", '<span class="c-fold-state">a</span><span class="c-fold-state">b</span>', ""],
    ["two main buttons", '<b class="c-btn--primary"></b><b class="c-btn--primary"></b>', ""],
    ["text on the closed line", "<pre>log</pre>", ""],
    [
      "two main buttons on one level",
      "",
      '<b class="c-btn--primary"></b><b class="c-btn--primary"></b>',
    ],
    ["original text above the innermost level", "", '<pre>log</pre><div class="c-fold"></div>'],
  ])("fails on %s", (fault, onLine, inBody) => {
    const page = parse(`<div class="c-fold"><div class="c-fold-line">
      <button class="c-fold-toggle" aria-expanded="false" aria-controls="b"></button>${onLine}</div>
      <div class="c-fold-body" id="b" hidden>${inBody}</div></div>`);
    expect(faultsOf(page).join("\n")).toContain(fault);
  });
});
