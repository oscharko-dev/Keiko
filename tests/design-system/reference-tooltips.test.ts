import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { withoutHtmlComments } from "./html-comments.js";

const root = resolve(import.meta.dirname, "../../design-system");
const titleAttribute = /<([a-z][\w-]*)\b[^<>]*?\stitle\s*=/giu;
const titleConstruction = /\b(?:[\w]+\.title\s*=|(?:setAttribute|attr)\(\s*["'`]title["'`]\s*,)/gu;

const copyErrorTitle =
  '<button class="c-msg-copy" title="Copy" aria-label="Copy error text" data-copy-label="act.copyError">';

const lockedTitleSites = new Map<string, readonly string[]>([
  [
    "coding-workbench-frame.html",
    [
      '<span class="wf-jump wf-hidden" data-only="never" title="Shown only while the reader is scrolled up">',
    ],
  ],
  [
    "knowledge-pods.html",
    [
      "Credit guidelines",
      "SEPA payments handbook",
      "Product sheets 2026",
      "Contract templates",
      "Service desk",
      "Platform docs",
      "Lending complete",
    ].map(
      (name) =>
        `<button class="c-iconbtn c-iconbtn--destructive" aria-label="Delete ${name}" title="Delete">`,
    ),
  ],
  ["messages.html", [copyErrorTitle]],
  [
    "specimen.js",
    [
      'button: <button type="button" class="wf-btn ${tone}"${attr("title", esc(help))}${attr("aria-expanded", expanded)}>',
      'path: <span aria-current="page" title="${esc(name)}">',
      'path: <button type="button" title="${esc(name)}">',
      'explain: <button type="button" class="wf-btn ghost wf-explain" title="${esc(["Explain this", "Erklär mir das"])}">',
    ],
  ],
  [
    "workbench-run.js",
    [
      'SHOW_WHOLE: <button type="button" class="wr-whole" aria-expanded="false" title="${WHOLE}">',
      'quiet: <button type="button" class="wf-btn ghost ${name}" title="${esc(label)}">',
      'strip: <button type="button" class="wr-plan" title="${esc(["Go to this place", "Zu dieser Stelle"])}">',
      'agentRow: <span class="tx" title="${esc(task)}\\n${esc(now)}">',
      'headAct: <button type="button" class="wf-btn ghost ${name}" title="${esc(label)}"${attr("aria-expanded", shown)}>',
    ],
  ],
]);

function templateOwner(script: ts.SourceFile, offset: number): string {
  let owner = "";
  function visit(node: ts.Node): void {
    if (offset < node.getStart(script) || offset >= node.getEnd()) return;
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name) {
      owner = node.name.getText(script);
    }
    node.forEachChild(visit);
  }
  visit(script);
  return owner;
}

function titleSite(source: string, match: RegExpMatchArray, script?: ts.SourceFile): string {
  const offset = match.index ?? 0;
  const start = source.lastIndexOf("<", offset);
  const end = source.indexOf(">", offset + match[0].length);
  const inTag = start >= 0 && end >= 0 && source.lastIndexOf(">", offset) < start;
  const text = inTag
    ? source
        .slice(start, end + 1)
        .replace(/\s+/gu, " ")
        .replace(/\s>$/u, ">")
    : match[0];
  const owner = script ? templateOwner(script, offset) : "";
  return owner ? `${owner}: ${text}` : text;
}

function nativeTitleSites(name: string, source: string): string[] {
  const clean = withoutHtmlComments(source);
  const authored = [...clean.matchAll(titleAttribute)].filter(
    (match) => match[1]?.toLowerCase() !== "iframe",
  );
  const constructed = [...clean.matchAll(titleConstruction)].filter(
    (match) => !match[0].startsWith("document.title"),
  );
  const matches = [...authored, ...constructed];
  const script =
    matches.length && name.endsWith(".js")
      ? ts.createSourceFile(name, clean, ts.ScriptTarget.Latest, true)
      : undefined;
  return matches.map((match) => titleSite(clean, match, script));
}

function changedTitleSites(
  name: string,
  source: string,
): { missing: string[]; unexpected: string[] } {
  const missing = [...(lockedTitleSites.get(name) ?? [])];
  const unexpected = nativeTitleSites(name, source).filter((site) => {
    const index = missing.indexOf(site);
    if (index < 0) return true;
    missing.splice(index, 1);
    return false;
  });
  return { missing, unexpected };
}

describe("reference tooltip surfaces", () => {
  it("finds native help authored in HTML or created from script", () => {
    expect(
      nativeTitleSites(
        "example.html",
        '<button title="Close">Close</button><iframe title="Document"></iframe>',
      ),
    ).toEqual(['<button title="Close">']);
    expect(
      nativeTitleSites(
        "example.js",
        "button.title = 'Close'; document.title = 'Reference'; other.setAttribute('title', 'Copy');",
      ),
    ).toEqual(["button.title =", "setAttribute('title',"]);
    expect(
      nativeTitleSites(
        "example.html",
        '<button data-reference-tip="" aria-label="Close">…</button>',
      ),
    ).toEqual([]);
  });

  it("rejects replacing a locked title with a title at a different element even at the same count", () => {
    const name = "messages.html";
    const before = readFileSync(resolve(root, name), "utf8");
    const after = before
      .replace('title="Copy"', "")
      .replace('data-copy="act.report"', 'data-copy="act.report" title="Create report"');
    expect(nativeTitleSites(name, after)).toHaveLength(nativeTitleSites(name, before).length);
    expect(changedTitleSites(name, after)).toEqual({
      missing: [copyErrorTitle],
      unexpected: ['<button class="c-btn c-btn--sm" data-copy="act.report" title="Create report">'],
    });
  });

  it("accepts reflowing a named site and rejects native titles in files without exceptions", () => {
    const moved = `\n\n${copyErrorTitle.replace(" title=", "\n  title=")}Copy</button>`;
    expect(changedTitleSites("messages.html", moved)).toEqual({ missing: [], unexpected: [] });
    expect(changedTitleSites("guide.html", '<button title="Close">Close</button>')).toEqual({
      missing: [],
      unexpected: ['<button title="Close">'],
    });
  });

  it("uses Keiko tooltips outside the named locked findings", () => {
    const failures = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => /\.(?:html|js)$/u.test(name) && !name.endsWith(".test.js"))
      .flatMap((name) => {
        const { missing, unexpected } = changedTitleSites(
          name,
          readFileSync(resolve(root, name), "utf8"),
        );
        return [
          ...missing.map((site) => `${name} no longer contains ${site}`),
          ...unexpected.map((site) => `${name} adds an unexpected native title at ${site}`),
        ];
      });
    expect(failures).toEqual([]);
  });
});
