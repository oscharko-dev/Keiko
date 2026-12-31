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
const LEVELS = ["error", "warning", "info", "run", "ok", "done", "quiet"];
const RANK: Record<string, number> = { error: 2, warning: 1 };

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
    (hit) => hit.matches("a") || LINK_LABEL.test(hit.textContent.replace(/\s+/g, " ").trim()),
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

function buildFaults(fold: Element, line: Element, body: Element, name: string): string[] {
  const faults: string[] = [];
  if (!line.querySelector(".c-fold-toggle > :is(.ico, .c-live, .c-fold-nosign)"))
    faults.push(`${name}: a line without a sign`);
  if (ownLevel(body, ".c-fold-say").length > 1) faults.push(`${name}: two sentences on one level`);
  if (!LEVELS.includes(fold.getAttribute("data-level") ?? ""))
    faults.push(`${name}: unknown level`);
  if (!line.querySelector(".c-fold-name") || !line.querySelector(".c-fold-arrow")) {
    faults.push(`${name}: a line without name or arrow`);
  }
  if (line.querySelector("p, button:not(.c-fold-toggle, .c-btn)")) {
    faults.push(`${name}: a foreign part on the line`);
  }
  if (
    fold.hasAttribute("data-ask") &&
    ![...body.querySelectorAll(".c-btn")].some((button) => button.closest(".c-fold") === fold)
  ) {
    faults.push(`${name}: a question without a button`);
  }
  return faults;
}

function openFaults(fold: Element, toggle: Element, body: Element, name: string): string[] {
  const open = toggle.getAttribute("aria-expanded") === "true";
  if (open === body.hasAttribute("hidden")) return [`${name}: arrow and body disagree`];
  const asks = fold.hasAttribute("data-ask");
  if (asks && !open) return [`${name}: a question stands closed`];
  if (open && !fold.closest("[data-ask]")) return [`${name}: open by itself`];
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

// Original text and links out live inside a line's body, never loose beside the lines.
function looseFaults(page: Document): string[] {
  const beside = [...page.querySelectorAll(".c-fold")]
    .filter((fold) => !fold.parentElement?.closest(".c-fold"))
    .map((fold) => fold.parentElement);
  const panels = new Set([...page.querySelectorAll(".ds-fold-panel, .wf-side-list"), ...beside]);
  return [...panels].flatMap((panel) =>
    (panel ? [...panel.querySelectorAll(RAW), ...linksOut(panel)] : [])
      .filter((hit) => !hit.closest(".c-fold-body"))
      .map(() => "original text or link beside the lines"),
  );
}

function faultsOf(page: Document): string[] {
  const ids = [...page.querySelectorAll(".c-fold-body")].map((body) => body.id);
  const doubled = ids.filter((id, at) => ids.indexOf(id) !== at).map((id) => `${id}: id twice`);
  return doubled.concat(
    looseFaults(page),
    [...page.querySelectorAll(".c-fold")].flatMap((fold) => {
      const name = fold.querySelector(".c-fold-name")?.textContent ?? "(unnamed)";
      const built = parts(fold);
      if (!built) return [`${name}: not built as a line with its body`];
      return [
        ...lineFaults(built.line, name),
        ...buildFaults(fold, built.line, built.body, name),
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
      "ask-human.html",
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
    const lists = [...parse(read("coding-workbench-frame.html")).querySelectorAll(".wf-side-list")];
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) {
      expect(list.querySelectorAll(".c-fold").length).toBeGreaterThan(0);
      expect(looseInOverview(list)).toEqual([]);
    }
  });

  it.each([
    '<p class="x">loose</p>',
    '<div data-show="red"></div>',
    '<div class="wf-item"></div>',
    '<div data-show="red"><p></p></div>',
  ])("does not take %s for a line of the Overview", (loose) => {
    const list = parse(`<div class="wf-side-list">${loose}</div>`).querySelector(".wf-side-list");
    expect(list && looseInOverview(list)).not.toEqual([]);
  });

  const fold = ({
    line = "",
    body = "",
    open = false,
    level = "quiet",
    attrs = "",
    id = "b",
    arrow = '<span class="c-fold-arrow"><i class="ico"></i></span>',
  } = {}): string => `<div class="c-fold" data-level="${level}" ${attrs}><div class="c-fold-line">
    <button class="c-fold-toggle" aria-expanded="${String(open)}" aria-controls="${id}">
    <i class="ico"></i><span class="c-fold-name">${id}</span></button>${line}${arrow}</div>
    <div class="c-fold-body" id="${id}" ${open ? "" : "hidden"}>${body}</div></div>`;
  const inner = fold({ id: "c" });
  const two = '<b class="c-btn"></b><b class="c-btn"></b>';

  it("finds nothing wrong with a line built as the rule says", () => {
    const button = '<b class="c-btn"></b>';
    const below =
      fold({ id: "c", level: "warning", line: button }) + fold({ id: "d", line: button });
    const sound = fold({ level: "error", body: below });
    expect(faultsOf(parse(sound))).toEqual([]);
  });

  it.each([
    ["two states", fold({ line: '<i class="c-fold-state"></i><i class="c-fold-state"></i>' })],
    ["two buttons on a line", fold({ line: two })],
    ["text on the closed line", fold({ line: "<pre>log</pre>" })],
    ["text on the closed line", fold({ line: "<blockquote>q</blockquote>" })],
    ["text on the closed line", fold({ line: '<i class="c-fold-raw"></i>' })],
    ["text on the closed line", fold({ line: '<i class="c-fold-say"></i>' })],
    [
      "link out on a line",
      fold({ line: '<button class="c-btn">Open the search\n in Jira</button>' }),
    ],
    ["link out on a line", fold({ line: '<button class="c-btn">Open on GitHub</button>' })],
    ["link out on a line", fold({ line: '<button class="c-btn">Check on GitHub</button>' })],
    ["link out on a line", fold({ line: '<button class="c-btn">Check in Jira</button>' })],
    ["a worse problem hides inside", fold({ body: fold({ id: "c", level: "warning" }) })],
    ["unknown level", fold({ level: "eror" })],
    ["a line without name or arrow", fold({ arrow: "" })],
    ["a line without name or arrow", fold({}).replace('class="c-fold-name"', 'class="x"')],
    ["a foreign part on the line", fold({ line: "<p>x</p>" })],
    ["a line without a sign", fold({}).replace('<i class="ico"></i>', "")],
    [
      "two sentences on one level",
      fold({ body: '<p class="c-fold-say"></p><p class="c-fold-say"></p>' }),
    ],
    ["a question without a button", fold({ attrs: "data-ask", open: true })],
    [
      "a question without a button",
      fold({
        attrs: "data-ask",
        open: true,
        body: fold({ id: "c", body: '<button class="c-btn">Confirm</button>' }),
      }),
    ],
    [
      "a question without a button",
      fold({
        attrs: "data-ask",
        open: true,
        body: fold({ id: "c", line: '<button class="c-btn">Confirm</button>' }),
      }),
    ],
    ["a foreign part on the line", fold({ line: "<button>x</button>" })],
    [
      "original text or link beside",
      `<div class="ds-fold-panel"><button>Open in Jira</button></div>`,
    ],
    ["original text or link beside", `<div class="wf-side-list"><pre></pre></div>`],
    [
      "original text or link beside",
      `<div>${fold({})}<a href="https://example.test/x">x</a></div>`,
    ],
    ["original text or link beside", `<div class="ds-fold-panel">${fold({})}<pre></pre></div>`],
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

  it("starts every quiet label and every boxed button on the text edge of its level", () => {
    const rules = readdirSync(root)
      .filter((file) => file.endsWith(".css"))
      .flatMap((file) => [
        ...read(file)
          .replaceAll(/\/\*[\s\S]*?\*\//g, "")
          .matchAll(/([^{};]+)\{([^{}]*)\}/g),
      ])
      .map(([, selector = "", body = ""]) => ({ selector: selector.trim(), body }));
    const of = (selector: string): string =>
      rules.find((rule) => rule.selector === selector)?.body ?? "";
    const boxed = ".c-fold-actions > .c-btn:not(.c-btn--ghost)";
    const onRow = rules.filter((rule) => rule.selector.includes(".c-fold-actions"));
    const inset =
      Number(/border: (\d+)px/.exec(of(".c-btn"))?.[1]) +
      Number(/padding: 0 (\d+)px/.exec(of(".c-btn--sm"))?.[1]);
    const sides = (body: string): string[] => body.match(/(margin|padding)[^;]*/g) ?? [];
    const text = /padding: \d+px (\d+px)/.exec(of(".c-fold-say"))?.[1] ?? "";
    const quiet = rules.filter(
      (rule) => rule.selector.includes(".c-btn--ghost") && rule.selector !== boxed,
    );
    expect(quiet.flatMap((rule) => sides(rule.body))).toEqual([]);
    expect(onRow.map((rule) => rule.selector)).toEqual([".c-fold-actions", boxed]);
    expect(sides(of(".c-fold-actions"))).toEqual([
      `padding: 4px ${text} 2px`,
      `margin-inline-start: -${String(inset)}px`,
    ]);
    expect(sides(of(boxed))).toEqual([`margin-inline-start: ${String(inset)}px`]);
  });

  it("fills an actions row with small buttons only, a boxed one before the quiet ones", () => {
    // The inset above is the small button's, and the pulled row relies on this order.
    const odd = [
      ".c-fold-actions > :not(.c-btn.c-btn--sm)",
      ".c-fold-actions > .c-btn--ghost ~ .c-btn:not(.c-btn--ghost)",
    ].join();
    expect(pages.flatMap(({ page }) => [...page.querySelectorAll(odd)])).toEqual([]);
  });

  it("draws every result of the result page once", () => {
    // A specimen repeated to show its depths is what a click on the line already shows.
    const drawn = [...parse(read("connector-results.html")).querySelectorAll(".c-fold")]
      .filter((fold) => fold.parentElement?.closest(".c-fold") === null)
      .map((fold) => fold.textContent.replaceAll(/\s+/g, " "));
    expect(drawn.filter((text, at) => drawn.indexOf(text) !== at)).toEqual([]);
  });

  it("numbers the result page's sections in order, the same in both languages", () => {
    const heads = [...parse(read("connector-results.html")).querySelectorAll(".sec-head .num")];
    const expected = heads.map((_, at) => String(at + 1).padStart(2, "0"));
    expect(heads.map((head) => head.textContent.trim().slice(0, 2))).toEqual(expected);
    expect(heads.map((head) => head.getAttribute("data-de")?.slice(0, 2))).toEqual(expected);
  });

  it("opens and closes its own line from the name and from the arrow, never from a button", () => {
    document.body.innerHTML = fold({
      id: "outer",
      body: fold({ line: '<b class="c-btn"></b>' }),
      open: true,
    });
    runInThisContext(read("fold.js"));
    const body = document.getElementById("b");
    const inside = (selector: string): HTMLElement | null =>
      document.querySelector<HTMLElement>(`#outer ${selector}`);
    const outer = document.querySelector('[aria-controls="outer"]');
    inside(".c-btn")?.click();
    expect(body?.hidden).toBe(true);
    inside(".c-fold-name")?.click();
    expect(body?.hidden).toBe(false);
    inside(".c-fold-arrow i")?.click();
    expect([body?.hidden, outer?.getAttribute("aria-expanded")]).toEqual([true, "true"]);
  });
});
