// @vitest-environment jsdom
// The rule of patterns.html#depth: closed is one line with one state and at most one button, every
// level is built the same, the worst problem rises to the line, and original text and links out stand
// only at the innermost level.
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runInThisContext } from "node:vm";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../design-system");
const RAW = "pre, blockquote, .c-fold-raw";
const LINK_LABEL =
  /^(Open on GitHub|Open in Jira|Open the search in Jira|Check on GitHub|Check in Jira|Resolve on GitHub)$/;
const RANK: Record<string, number> = { error: 2, warning: 1 };
// The one place that shows a line opened step by step, to compare the levels.
const LEVEL_DEMO = "#cr-levels";

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

function read(file: string): string {
  return readFileSync(join(root, file), "utf8");
}

function ownLevel(body: Element, selector: string): Element[] {
  return [...body.querySelectorAll(selector)].filter((hit) => hit.closest(".c-fold-body") === body);
}

function rank(fold: Element): number {
  return RANK[fold.getAttribute("data-level") ?? ""] ?? 0;
}

function parts(fold: Element): { line: Element; toggle: Element; body: Element } | undefined {
  const line = fold.querySelector(":scope > .c-fold-line");
  const toggle = line?.querySelector(":scope > .c-fold-toggle");
  const body = fold.querySelector(":scope > .c-fold-body");
  if (!body || toggle?.getAttribute("aria-controls") !== body.id || !line) return undefined;
  return { line, toggle, body };
}

function linksOut(root: Element): Element[] {
  return [...root.querySelectorAll("a[href^='http'], button")].filter(
    (hit) => hit.matches("a") || LINK_LABEL.test(hit.textContent.trim()),
  );
}

function lineFaults(line: Element, name: string): string[] {
  const faults: string[] = [];
  if (line.querySelectorAll(".c-fold-state").length > 1) faults.push(`${name}: two states`);
  if (line.querySelectorAll(".c-btn").length > 1) faults.push(`${name}: two buttons on a line`);
  if (line.querySelector(`${RAW}, .c-fold-say`)) faults.push(`${name}: text on the closed line`);
  if (linksOut(line).length > 0) faults.push(`${name}: link out on a line`);
  if (line.querySelector(".c-btn--primary")) faults.push(`${name}: filled button on a line`);
  return faults;
}

function openFaults(fold: Element, toggle: Element, body: Element, name: string): string[] {
  const open = toggle.getAttribute("aria-expanded") === "true";
  if (open === body.hasAttribute("hidden")) return [`${name}: arrow and body disagree`];
  const asks = fold.hasAttribute("data-ask");
  if (asks && !open) return [`${name}: a question stands closed`];
  if (open && !fold.closest(`[data-ask], ${LEVEL_DEMO}`)) return [`${name}: open by itself`];
  return [];
}

function bodyFaults(fold: Element, body: Element, name: string): string[] {
  const faults: string[] = [];
  const main = ownLevel(body, ".c-btn:not(.c-btn--ghost)").filter(
    (b) => !b.closest(".c-fold-line"),
  );
  if (main.length > 1) faults.push(`${name}: two main buttons on one level`);
  const deeper = body.querySelector(".c-fold") !== null;
  if (deeper && ownLevel(body, RAW).length > 0 && !fold.hasAttribute("data-ask")) {
    faults.push(`${name}: original text above the innermost level`);
  }
  if (deeper && linksOut(body).some((link) => link.closest(".c-fold-body") === body)) {
    faults.push(`${name}: link out above the innermost level`);
  }
  if ([...body.querySelectorAll(".c-fold")].some((inner) => rank(inner) > rank(fold))) {
    faults.push(`${name}: a worse problem hides inside`);
  }
  return faults;
}

function faultsOf(page: Document): string[] {
  const ids = [...page.querySelectorAll(".c-fold-body")].map((body) => body.id);
  const doubled = ids.filter((id, at) => ids.indexOf(id) !== at).map((id) => `${id}: id twice`);
  return doubled.concat(
    [...page.querySelectorAll(".c-fold")].flatMap((fold) => {
      const name = fold.querySelector(".c-fold-name")?.textContent ?? "(unnamed)";
      const built = parts(fold);
      if (!built) return [`${name}: not built as a line with its body`];
      return [
        ...lineFaults(built.line, name),
        ...openFaults(fold, built.toggle, built.body, name),
        ...bodyFaults(fold, built.body, name),
      ];
    }),
  );
}

const pages = readdirSync(root)
  .filter((file) => file.endsWith(".html"))
  .map((file) => ({ file, page: parse(read(file)) }))
  .filter(({ page }) => page.querySelector(".c-fold") !== null);

// What the Overview shows first: folds only, alone or grouped by the state that shows them.
function looseInOverview(list: Element): Element[] {
  return [...list.children].flatMap((child) => {
    if (child.matches(".c-fold")) return [];
    if (!child.matches("[data-show]") || child.children.length === 0) return [child];
    return [...child.children].filter((inner) => !inner.matches(".c-fold"));
  });
}

describe("depth on demand", () => {
  it("covers the pages that show results and sources", () => {
    expect(pages.map(({ file }) => file).sort()).toEqual([
      "coding-workbench-frame.html",
      "connector-results.html",
      "patterns.html",
    ]);
  });

  it.each(pages)("$file keeps the rule on every level", ({ page }) => {
    expect(faultsOf(page)).toEqual([]);
  });

  it.each(pages)("$file loads the script that opens the lines", ({ page }) => {
    expect(page.querySelector('script[src="fold.js"]')).not.toBeNull();
  });

  it("shows every GitHub and Jira result as such a line, never as a card", () => {
    const page = parse(read("connector-results.html"));
    expect(page.querySelector(".wf-spec-card")).toBeNull();
    const panels = [...page.querySelectorAll(".ds-fold-panel")];
    expect(panels.length).toBeGreaterThan(10);
    expect(panels.filter((panel) => !panel.querySelector(":scope > .c-fold"))).toEqual([]);
  });

  it("keeps the first level of the Overview to such lines", () => {
    const list = parse(read("coding-workbench-frame.html")).querySelector(".wf-side-list");
    expect(list?.querySelectorAll(".c-fold").length).toBeGreaterThan(0);
    expect(list && looseInOverview(list)).toEqual([]);
  });

  it.each(['<p class="x">loose</p>', '<div data-show="red"></div>', '<div class="wf-item"></div>'])(
    "does not take %s for a line of the Overview",
    (loose) => {
      const list = parse(`<div class="wf-side-list">${loose}</div>`).querySelector(".wf-side-list");
      expect(list && looseInOverview(list)).not.toEqual([]);
    },
  );

  const fold = ({
    line = "",
    body = "",
    open = false,
    level = "quiet",
    attrs = "",
    id = "b",
  } = {}): string => `<div class="c-fold" data-level="${level}" ${attrs}><div class="c-fold-line">
    <button class="c-fold-toggle" aria-expanded="${String(open)}" aria-controls="${id}"></button>
    ${line}</div><div class="c-fold-body" id="${id}" ${open ? "" : "hidden"}>${body}</div></div>`;
  const inner = fold({ id: "c" });
  const two = '<b class="c-btn"></b><b class="c-btn"></b>';

  it.each([
    ["two states", fold({ line: '<i class="c-fold-state"></i><i class="c-fold-state"></i>' })],
    ["two buttons on a line", fold({ line: two })],
    ["text on the closed line", fold({ line: "<pre>log</pre>" })],
    ["link out on a line", fold({ line: "<button>Open in Jira</button>" })],
    ["link out on a line", fold({ line: "<button>Resolve on GitHub</button>" })],
    ["filled button on a line", fold({ line: '<b class="c-btn--primary"></b>' })],
    ["two main buttons on one level", fold({ body: two })],
    ["original text above the innermost level", fold({ body: `<pre>log</pre>${inner}` })],
    [
      "link out above the innermost level",
      fold({ body: `<button>Open on GitHub</button>${inner}` }),
    ],
    ["link out above", fold({ body: `<a href="https://example.test/x">x</a>${inner}` })],
    ["a worse problem hides inside", fold({ body: fold({ id: "c", level: "error" }) })],
    ["open by itself", fold({ open: true })],
    ["a question stands closed", fold({ attrs: "data-ask" })],
    ["arrow and body disagree", fold({}).replace(" hidden>", ">")],
    ["not built as a line with its body", fold({}).replace('aria-controls="b"', "")],
    ["id twice", fold({}) + fold({})],
  ])("fails on %s", (fault, html) => {
    expect(faultsOf(parse(html)).join("\n")).toContain(fault);
  });

  it("opens and closes a line from its name and from its arrow", () => {
    document.body.innerHTML = fold({ line: '<span class="c-fold-arrow"><i></i></span>' });
    runInThisContext(read("fold.js"));
    const toggle = document.querySelector<HTMLButtonElement>(".c-fold-toggle");
    const body = document.getElementById("b");
    toggle?.click();
    expect([toggle?.getAttribute("aria-expanded"), body?.hidden]).toEqual(["true", false]);
    document.querySelector<HTMLElement>(".c-fold-arrow i")?.click();
    expect([toggle?.getAttribute("aria-expanded"), body?.hidden]).toEqual(["false", true]);
  });
});
