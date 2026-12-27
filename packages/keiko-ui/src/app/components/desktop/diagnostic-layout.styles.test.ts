import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "postcss";
import { describe, expect, it } from "vitest";

function declarations(file: string, selector: string): Record<string, string> {
  const values: Record<string, string> = {};
  parse(readFileSync(join(import.meta.dirname, file), "utf8")).walkRules((rule) => {
    // A rule inside a media query is that query's case, not the layout in general.
    if (rule.parent?.type !== "atrule" && rule.selectors.includes(selector))
      rule.walkDecls((item) => {
        values[item.prop] = item.value;
      });
  });
  return values;
}

describe("diagnostic action layout", () => {
  it("lets wrapped report controls grow beyond the global fixed button height", () => {
    const action = declarations("SupportReportButton.module.css", ".cmpControl .cmpAction");
    expect(action).toMatchObject({ height: "auto", "min-height": "28px", "white-space": "normal" });
  });
  it("lays no app-level message over work: the row takes its own room above the workspace", () => {
    expect(declarations("AppShell.module.css", ".cmpStage")).toMatchObject({
      "flex-direction": "column",
    });
    const row = declarations("AppShell.module.css", ".cmpNoticeRow");
    expect(row).toMatchObject({
      display: "flex",
      flex: "0 1 auto",
      "flex-direction": "column",
      "max-height": "40%",
      "overflow-y": "auto",
    });
    expect(row).not.toHaveProperty("position");
    expect(row).not.toHaveProperty("z-index");
    expect(declarations("AppShell.module.css", ".cmpNoticeRow:empty")).toEqual({
      display: "none",
    });
    expect(declarations("AppShell.module.css", ".cmpStage > :not(.cmpNoticeRow)")).toEqual({
      "min-height": "min(320px, calc(100% - 56px))",
    });
    expect(declarations("AppShell.module.css", ".cmpStage .cmpNoticeRow > *")).toMatchObject({
      position: "static",
      "flex-shrink": "0",
      transform: "none",
      width: "100%",
    });
    expect(
      declarations("WorkspaceClipboardStatus.module.css", ".cmp-clipboard-status"),
    ).not.toHaveProperty("bottom");
  });
  it("uses the design-system focus colour and width for technical source details", () => {
    expect(
      declarations("GroundedAnswer.module.css", ".cmpOriginalDetails > summary:focus-visible"),
    ).toMatchObject({
      outline: "var(--focus-width, 2px) solid var(--focus-ring)",
      "outline-offset": "2px",
    });
  });
  it("keeps the load failure's only sentence on a low screen", () => {
    const hidden: string[] = [];
    parse(
      readFileSync(join(import.meta.dirname, "update/UpdateStartupNotice.module.css"), "utf8"),
    ).walkRules((rule) => {
      if (rule.nodes.some((node) => node.type === "decl" && node.value === "none"))
        hidden.push(...rule.selectors.filter((selector) => selector.includes("cmpNoticeBody")));
    });
    expect(hidden).toEqual([".cmpNotice.cmpNotice[data-severity] .cmpNoticeBody > strong + span"]);
  });
  it("wraps the update banner instead of squeezing its title into a column", () => {
    const banner = declarations(
      "update/UpdateStartupNotice.module.css",
      ".cmpNotice.cmpNotice[data-severity]",
    );
    expect(banner).toMatchObject({ display: "flex", "flex-wrap": "wrap" });
    expect(banner).not.toHaveProperty("grid-template-columns");
  });
  it("puts messages side by side on a low screen, so a second one is not below the fold", () => {
    const low: Record<string, string> = {};
    parse(readFileSync(join(import.meta.dirname, "AppShell.module.css"), "utf8")).walkAtRules(
      "media",
      (media) => {
        if (media.params !== "(max-height: 560px)") return;
        media.walkDecls((item) => {
          low[`${(item.parent as { selector: string }).selector} ${item.prop}`] = item.value;
        });
      },
    );
    expect(low).toMatchObject({
      ".cmpNoticeRow flex-flow": "row wrap",
      ".cmpNoticeRow align-items": "flex-start",
      ".cmpStage .cmpNoticeRow > * flex": "1 1 24rem",
    });
  });
});
