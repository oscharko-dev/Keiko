import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "CodingWorkbenchWindow.module.css"), "utf8");

function cssBlock(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `missing CSS rule ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf("}", start);
  expect(end, `unterminated CSS rule ${selector}`).toBeGreaterThan(start);
  return css.slice(start, end + 1);
}

describe("Coding Workbench window frame styles", () => {
  // 1.1.9 lab: the Workbench scrolls inside its own session stream, and its window body only frames
  // it. With `overflow: hidden` the body was still a scroll container, so focusing the composer
  // after an approval scrolled it 675 px past its 560 px of content: the window showed nothing, and
  // a wheel cannot scroll a hidden overflow back. `clip` makes the body no scroll container at all.
  it("clips the window body so no focus or scrollIntoView can scroll it", () => {
    const block = cssBlock(":global(.win-body):has(> .shell)");

    expect(block).toContain("overflow: clip;");
    expect(block).not.toContain("overflow: hidden");
  });
});

describe("Coding Workbench body notice flow", () => {
  // U-29: the body was a grid of two explicit rows (`auto`, `1fr`) holding up to five children (the
  // alert, the in-place activation, the tool check, the status notice and the columns). The
  // activation landed in the `1fr` row under overflow, so the session columns painted over the
  // "Activate" button at a 1024x768 window and `elementFromPoint` returned the status container. The
  // body is one flex column instead: every notice keeps its own height in document flow and only
  // the session columns (`.session`), takes the remaining space and shrinks.
  it("stacks every notice in normal flow and lets only the columns shrink", () => {
    const body = cssBlock(".body");

    expect(body).toContain("display: flex;");
    expect(body).toContain("flex-direction: column;");
    expect(body).not.toContain("grid-template-rows");
    expect(css).not.toContain(".body:has(> .alert)");
    const notices = cssBlock(".body > *");
    expect(notices).toContain("flex: 0 0 auto;");
    const columns = cssBlock(".body > .session");
    expect(columns).toContain("flex: 1 1 0;");
    expect(columns).toContain("min-height: 0;");
    expect(`${body}${notices}${columns}`).not.toMatch(/position:\s*absolute|z-index/u);
  });

  it("insets the in-place model activation like the alert above it", () => {
    const activation = cssBlock(".cmpModelActivation");

    expect(activation).toContain("margin: 0 var(--space-6) var(--space-3);");
    expect(cssBlock(".alert")).toContain("margin: var(--space-3) var(--space-6);");
  });
});

describe("Coding Workbench composer model chip styles", () => {
  // #3873 live review: a fixed 9rem chip ellipsized "gemma-4-31b-it" to "gemma-4-…". The chip grows
  // with its identifier up to a readable bound; only an identifier beyond that bound is ellipsized.
  it("sizes the coding model chip to its identifier up to a bound", () => {
    const block = cssBlock(".composerConfiguration > .modelControl");

    expect(block).toContain("flex: 0 1 auto;");
    expect(block).toMatch(/max-width: min\(\d+rem, 100%\);/u);
    expect(css).not.toMatch(/\.modelControl \{\s*flex: 0 0 9rem;/u);
  });
});

describe("Coding Workbench native approval styles", () => {
  // #3897 review: a native ask names model-selected text — a multi-line command or up to 64 long
  // paths. It keeps its line breaks and scrolls inside one bounded block, so Approve and Deny stay
  // on screen; the native list reuses that block instead of growing a second one.
  it("bounds and wraps the commit-message block the native resource list reuses", () => {
    const block = cssBlock(".cmp-approval-commit-message");

    expect(block).toContain("white-space: pre-wrap;");
    expect(block).toMatch(/max-block-size: \d+rem;/u);
    expect(block).toContain("overflow: auto;");
    expect(block).toContain("overflow-wrap: anywhere;");
    expect(css).toContain(".cmp-approval-commit-message:focus-visible");
  });

  it("separates the resource entries of one native ask", () => {
    const block = cssBlock(".cmp-approval-native-resource + .cmp-approval-native-resource");

    expect(block).toContain("border-block-start:");
  });
});

describe("Coding Workbench conversation width", () => {
  // #4586 (owner-approved design, 2026-11-30): one centred reading column for the stream, the
  // status line and the composer. A fixed 760 px column (dropped 2026-11-28) squeezed answer tables
  // and code; a column without a bound left row facts and chevrons at the far edge of a wide
  // window. The column is 64rem, shared by the stream and the dock through one custom property.
  it("bounds the session stream content to the shared reading column", () => {
    expect(cssBlock("\n.session")).toContain("--workbench-column: 64rem;");
    const block = cssBlock(".sessionStream > *");

    expect(block).toContain("width: min(100%, var(--workbench-column, 64rem));");
    expect(block).not.toMatch(/760px/u);
  });

  // The composer stands under the conversation in the same column: a 760 px composer under a wider
  // feed was misaligned.
  it("aligns the composer and its context line with the stream's column", () => {
    const dock = cssBlock(".composerDock");
    const context = cssBlock(".composerContext");

    expect(dock).toContain(
      "width: min(calc(100% - 2 * var(--space-5)), var(--workbench-column, 64rem));",
    );
    expect(context).toContain("width: 100%;");
    expect(`${dock}${context}`).not.toMatch(/760px/u);
    // The shared composer's global 760 px cap is lifted by its own compact form, as in Chat's foot.
    const sections = readFileSync(join(import.meta.dirname, "CodingWorkbenchSections.tsx"), "utf8");
    expect(sections).toContain('className="composer composer-compact"');
    const globals = readFileSync(join(import.meta.dirname, "../../../../globals.css"), "utf8");
    const compact = globals.slice(globals.indexOf(".composer-compact {"));
    expect(compact.slice(0, compact.indexOf("}"))).toMatch(/max-width: none;\s+margin: 0;/u);
  });
});
