import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "CodingWorkbenchWindow.module.css"), "utf8");

function cssBlock(selector: string, sheet = css): string {
  const start = sheet.indexOf(`${selector} {`);
  expect(start, `missing CSS rule ${selector}`).toBeGreaterThanOrEqual(0);
  const end = sheet.indexOf("}", start);
  expect(end, `unterminated CSS rule ${selector}`).toBeGreaterThan(start);
  return sheet.slice(start, end + 1);
}

describe("Coding Workbench window frame styles", () => {
  it("wraps actions before squeezing a long task name into isolated letters", () => {
    const history = readFileSync(join(import.meta.dirname, "CodingHistory.module.css"), "utf8");
    expect(cssBlock(".cmpSessionBar", history)).toContain("flex-wrap: wrap;");
    const name = cssBlock(".cmpSessionIdentity", history);
    expect(name).toContain("min-width: min(14ch, 100%);");
    expect(name).toContain("overflow-wrap: anywhere;");
    expect(name).toContain("line-clamp: 2;");
  });

  it("keeps the restoration alert at text height in the column layout of a history preview", () => {
    const status = readFileSync(
      join(import.meta.dirname, "CodingWorkbenchRunStatus.module.css"),
      "utf8",
    );
    expect(status).not.toMatch(/^\.cmpRunStatusNote\s*\{[^}]*flex\s*:/mu);
    expect(status).toMatch(/\.cmpRunStatus > \.cmpRunStatusNote\s*\{[^}]*flex:\s*1 1 100%/u);
  });

  it("never shows a step Keiko refused in the colour of a failure", () => {
    expect(css).not.toMatch(
      /\[data-(?:failure-)?origin="keiko-refused"\][^{]*\{[^}]*--feedback-danger/u,
    );
    for (const selector of [
      '.toolCard[data-failure-origin="keiko-refused"] .toolIcon',
      '.cmpToolFailureOrigin[data-origin="keiko-refused"]',
      '.cmpCmdCard[data-failure-origin="keiko-refused"]',
    ]) {
      expect(cssBlock(selector)).toContain("var(--feedback-info)");
    }
  });

  // design-system/coding-workbench-frame.html: a command that ended with an error is no failed
  // check. Its "exit 1" stays neutral; a timeout or a tool error stays red.
  it("keeps a command's non-zero exit neutral", () => {
    expect(css).not.toMatch(
      /\.cmpCmdCard\[data-(?:failure-origin="command-failed"|tool-state="exited")\][^{]*\{[^}]*--feedback-danger/u,
    );
    expect(css).not.toContain('.toolCard[data-tool-state="exited"] .toolIcon');
    expect(css).not.toContain(".toolCard[data-failure-origin] .toolIcon");
    for (const origin of ["invalid-arguments", "timed-out", "tool-error"]) {
      const selector = `.toolCard[data-failure-origin="${origin}"] .toolIcon`;
      expect(css).toContain(selector);
      expect(css.slice(css.indexOf(selector)).split("}")[0]).toContain("--feedback-danger");
    }
    expect(cssBlock('.cmpCmdExit[data-exit="non-zero"]')).not.toContain("--feedback-danger");
    for (const failed of [
      'data-tool-state="failed"',
      'data-failure-origin="timed-out"',
      'data-failure-origin="tool-error"',
    ]) {
      expect(css).toMatch(
        new RegExp(`\\.cmpCmdCard\\[${failed}\\][^{}]*\\{[^}]*--feedback-danger`, "u"),
      );
    }
  });

  it("reveals the full path in place of its tail when a tool summary gains keyboard focus", () => {
    const focus = ".cmpActivitySummary:focus-visible";
    expect(cssBlock(`.cmpFullPath,\n${focus} .cmpPathTail`)).toContain("display: none;");
    expect(cssBlock(`${focus} .cmpFullPath`)).toContain("display: inline;");
    expect(cssBlock(`${focus} .toolName`)).toContain("overflow-wrap: anywhere;");
  });

  it("gives changed-line counts a full row only in narrow summaries", () => {
    const narrow = css.slice(css.indexOf("@container (max-width: 520px)"));
    expect(cssBlock(".cmpActivitySummary:has(> .cmpChangeStat)", narrow)).toContain(
      "flex-wrap: wrap",
    );
    const counts = cssBlock(".cmpActivitySummary > .cmpChangeStat", narrow);
    expect(counts).toContain("flex-basis: 100%");
    expect(counts).toContain("order: 1");
    expect(cssBlock(".cmpChangeStat")).toContain("flex: none");
  });

  it("warns on a refused step the person can free by moving a leftover file", () => {
    for (const selector of [
      '.toolCard[data-failure-origin="keiko-refused"][data-held-up] .toolIcon',
      '.cmpToolFailureOrigin[data-origin="keiko-refused"][data-held-up]',
    ]) {
      expect(cssBlock(selector)).toContain("var(--feedback-warning)");
    }
  });

  // 1.1.9 lab: the Workbench scrolls inside its own session stream, and its window body only frames
  // it. With `overflow: hidden` the body was still a scroll container, so focusing the composer
  // after an approval scrolled it 675 px past its 560 px of content: the window showed nothing, and
  // a wheel cannot scroll a hidden overflow back. `clip` makes the body no scroll container at all.
  it("clips the window body so no focus or scrollIntoView can scroll it", () => {
    const block = cssBlock(":global(.win-body):has(> .shell)");

    expect(block).toContain("overflow: clip;");
    expect(block).not.toContain("overflow: hidden");
  });

  // The window clips what reaches past it, so a panel sized by the screen lost its labels in a narrow
  // window and its end in a low one. The browser proof is coding-workbench-2253.spec.ts (nightly).
  it("sizes the information panel by its own window and header row, never by the screen", () => {
    const block = cssBlock("\n.cmpInfoPopover");

    expect(block).toMatch(/^ {2}width: [^;]*100%/mu);
    expect(block).toMatch(/^ {2}max-height: [^;]*100cqb - 100%/mu);
    expect(block).toContain("overflow: auto;");
    expect(cssBlock("\n.cmpInfoBar")).toContain("position: relative;");
    for (const [rule] of css.matchAll(/[^{}]*\.cmpInfoPopover\s*\{[^}]*\}/gu)) {
      expect(rule).not.toMatch(/\d(?:d|s|l)?v(?:[wh]|min|max|i|b)\b/u);
    }
    expect(cssBlock(".shell")).toContain("container-type: size;");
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

  // #4947: a tall head notice scrolls in itself instead of pushing the input out of a short window.
  it("lets the head notices shrink and scroll before the conversation loses its rest", () => {
    const notices = cssBlock("\n.cmpHeadNotices");

    expect(notices).toContain("flex: 0 1 auto;");
    expect(notices).toContain("min-height: 0;");
    expect(notices).toContain("overflow-y: auto;");
    expect(cssBlock(".cmpHeadNotices:empty")).toContain("display: none;");
    expect(cssBlock("\n.cmpHeadNotices:not(:empty) ~ .sessionStream")).toContain(
      "min-height: var(--workbench-stream-floor, 3rem);",
    );
  });

  // The notice's button stays within reach, but a waiting decision comes first.
  it("keeps the room of a button for the head notices while no decision waits", () => {
    const calm =
      '\n.session:has(.cmpDockNotices[data-decision="false"]) .cmpHeadNotices:not(:empty)';

    expect(cssBlock(calm)).toContain(
      "min-height: min(100%, calc(var(--control-height) + var(--space-1)));",
    );
    expect(cssBlock(`${calm} ~ .sessionStream`).replace(/\s+/gu, " ")).toContain(
      "min-height: min( var(--workbench-stream-floor, 3rem), calc(100% - var(--control-height) - var(--space-1)) );",
    );
  });

  // The transcript holds the request too, so its line makes room, but never under the keyboard focus.
  it("hides the request line beside a head notice in a short window unless the focus is in it", () => {
    const line = cssBlock(".cmpHeadNotices:not(:empty) ~ details:not(:focus-within)");

    expect(line).toContain("display: none;");
    const query = css.lastIndexOf("@container", css.indexOf(line));
    expect(css.slice(query)).toMatch(/^@container \(max-height: 30rem\) \{/u);
  });

  it("insets the in-place model activation like the alert above it", () => {
    const activation = cssBlock(".cmpModelActivation");

    expect(activation).toContain("margin: 0 var(--space-6) var(--space-3);");
    expect(cssBlock(".alert")).toContain("margin: var(--space-3) var(--space-6);");
  });
});

describe("Composer model chip styles", () => {
  // #3873 live review: a fixed 9rem chip ellipsized "gemma-4-31b-it" to "gemma-4-…". The chip grows
  // with its identifier up to a readable bound; only an identifier beyond that bound is ellipsized.
  // Chat and the Coding Workbench share this one chip rule (composerParts.module.css).
  it("sizes the shared model chip to its identifier up to a bound", () => {
    const shared = readFileSync(
      join(import.meta.dirname, "../../composer/composerParts.module.css"),
      "utf8",
    );
    const start = shared.indexOf(".cmpModelChip.cmpModelChip {");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = shared.slice(start, shared.indexOf("}", start) + 1);

    // Its name gives way first, down to a few readable letters; then the row takes the icon alone.
    expect(block).toContain("flex: 0 100 auto;");
    expect(block).toContain("min-width: 110px;");
    expect(block).toMatch(/max-width: min\(\d+rem, 100%\);/u);
    // The fixed 9rem chip of #3873 must not return in either stylesheet.
    expect(shared).not.toMatch(/flex: 0 0 9rem;/u);
    expect(css).not.toMatch(/flex: 0 0 9rem;/u);
    // One row in both composers: controls give way (composerBarPlan.ts), the row never wraps.
    const row = readFileSync(
      join(import.meta.dirname, "../../composer/ComposerBar.module.css"),
      "utf8",
    );
    expect(cssBlock(".cmpBar.cmpBar", row)).toContain("flex-wrap: nowrap;");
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
  // window. The stream and dock share one 70rem column so the controls can fit in one row.
  it("bounds the session stream content to the shared reading column", () => {
    expect(cssBlock("\n.session")).toContain("--workbench-column: 70rem;");
    const block = cssBlock(".sessionStream > *");

    expect(block).toContain("width: min(100%, var(--workbench-column, 70rem));");
    expect(block).not.toMatch(/760px/u);
  });

  it("keeps the entire message and diff in the decision dock scroll area", () => {
    const dock = '.cmpDockNotices[data-decision="true"]';
    const shared = [
      ".rv-body",
      ".rv-code",
      ".sm-pre",
      '.sm-pre[data-long="true"]',
      ".sm-table-wrapper",
    ];
    const start = css.indexOf(`${dock}\n  :is(\n    :global(.rv-body)`);
    expect(start).toBeGreaterThanOrEqual(0);
    const content = css.slice(start, css.indexOf("}", start));
    for (const selector of shared) expect(content).toContain(`:global(${selector})`);
    expect(content).toContain("overflow: visible;");
    expect(content).toContain("max-height: none;");
    expect(content).toContain("max-block-size: none;");
    expect(cssBlock(`${dock} :global(.sm-pre) code`)).toContain("min-width: 0;");
    expect(cssBlock(`${dock} :global(.sm-code-line)`)).toContain("minmax(0, 1fr)");
    expect(cssBlock(`${dock} :global(.rv-src)`)).toContain("overflow-wrap: anywhere;");
    expect(cssBlock(":global(.sm-table-wrapper) th)")).toContain("white-space: pre-wrap;");
  });

  // The composer stands under the conversation in the same column: a 760 px composer under a wider
  // feed was misaligned.
  it("aligns the composer and its context line with the stream's column", () => {
    const dock = cssBlock(".composerDock");
    const context = cssBlock(".composerContext");

    expect(dock).toContain(
      "width: min(calc(100% - 2 * var(--space-5)), var(--workbench-column, 70rem));",
    );
    expect(context).toContain("width: 100%;");
    expect(`${dock}${context}`).not.toMatch(/760px/u);
    // The shared composer's global 760 px cap is lifted by its own compact form, as in Chat's foot.
    const sections = readFileSync(join(import.meta.dirname, "CodingWorkbenchSections.tsx"), "utf8");
    expect(sections).toContain('className="composer composer-compact"');
    const globals = readFileSync(join(import.meta.dirname, "../../../../globals.css"), "utf8");
    // One composer for Chat and the Workbench (owner, 2026-11-30): the Workbench's form lifts the cap
    // with exactly the declarations Chat's foot uses, so the two never differ in width or margin.
    const declarations = (selector: string): string => {
      const start = globals.indexOf(`${selector} {`);
      expect(start, `missing global rule ${selector}`).toBeGreaterThanOrEqual(0);
      return globals.slice(globals.indexOf("{", start) + 1, globals.indexOf("}", start)).trim();
    };
    expect(declarations(".composer-compact")).toBe(declarations(".chatw-foot .composer"));
    expect(declarations(".composer-compact")).toMatch(/max-width: none;\s+margin: 0;/u);
  });
});

// Owner, 2026-11-30: the Workbench's icons come from the design system (Icons.tsx), never a mark
// drawn in CSS or a typed glyph. Every disclosure turns the one shared chevron.
describe("Coding Workbench disclosure marks", () => {
  it("draws no disclosure chevron or glyph of its own", () => {
    expect(css).not.toMatch(/content:\s*"[⌄⌃▸▾›]"/u);
    expect(css).not.toMatch(/Summary::after\s*\{[^}]*rotate\(45deg\)/u);
    expect(css).not.toMatch(/\.toolIcon::before/u);
    expect(cssBlock("summary:has(> .cmpDisclosureChevron)")).toContain("list-style: none;");
  });

  it("renders the design system's chevron in the shared disclosure mark", () => {
    const source = readFileSync(
      join(import.meta.dirname, "CodingWorkbenchDisclosureChevron.tsx"),
      "utf8",
    );
    expect(source).toContain("= Icons.chevron;");
    expect(source).toContain("<Chevron size={14} />");
  });

  it("shows which question is still unanswered with the warning edge of an invalid field", () => {
    const edge = cssBlock('.questionFieldset[aria-invalid="true"]');
    expect(edge).toContain("outline: 1px solid");
    expect(edge).toContain("var(--feedback-warning)");
  });
});
