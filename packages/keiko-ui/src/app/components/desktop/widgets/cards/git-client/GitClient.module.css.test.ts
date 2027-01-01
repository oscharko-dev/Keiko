import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, type AtRule, type Container, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

// jsdom has no layout, so the rules the browser lays the Git window out with are the evidence
// (#4967). The breakpoint comes from design-system/git-window.html; the two columns and the rows
// they become are the shell in git-client-styles.ts.

const here = import.meta.dirname;
const sheet = parse(readFileSync(join(here, "GitClient.module.css"), "utf8"));
const reference = readFileSync(
  join(here, "../../../../../../../../../design-system/git-window.html"),
  "utf8",
);

function container(params: string): AtRule {
  let found: AtRule | undefined;
  sheet.walkAtRules("container", (rule) => {
    if (rule.params === params) found = rule;
  });
  if (found === undefined) throw new Error(`No @container ${params}`);
  return found;
}

/** The declarations of every direct rule of `scope` that names exactly `selector`. */
function declarations(selector: string, scope: Container = sheet): Record<string, string> {
  const result: Record<string, string> = {};
  scope.each((node) => {
    if (node.type !== "rule" || !(node as Rule).selectors.includes(selector)) return;
    (node as Rule).walkDecls((declaration) => {
      result[declaration.prop] = declaration.value;
    });
  });
  return result;
}

describe("Git window layout (#4967)", () => {
  it("keeps a failed read outside the centered empty view", () => {
    const source = readFileSync(join(here, "ChangesPane.tsx"), "utf8");
    expect(source).toMatch(
      /<div className=\{styles\.cmpState\}>\s*<GitReadNotice\s+read="gitStatus"/u,
    );
    expect(declarations(".cmpState")).not.toHaveProperty("text-align", "center");
    expect(declarations(".cmpEmpty")).toHaveProperty("text-align", "center");
  });

  it("answers to the size of the window, not of the browser", () => {
    expect(declarations(".cmpWindow")).toStrictEqual({ container: "git-window / size" });
    const viewportQueries: string[] = [];
    sheet.walkAtRules("media", (rule) => {
      if (/width|height/u.test(rule.params)) viewportQueries.push(rule.params);
    });
    expect(viewportQueries).toStrictEqual([]);
  });

  it("changes the toolbar's rows at the width where the columns stack", () => {
    expect(reference).toContain("@container (max-width: 56rem)");
    expect(() => container("git-window (max-width: 56rem)")).not.toThrow();
    expect(readFileSync(join(here, "useNarrowWindow.ts"), "utf8")).toContain(
      `GIT_NARROW_WIDTH_REM = 56;`,
    );
  });

  it("wraps an unbroken branch name within the shared Commit button", () => {
    expect(declarations(".cmpComposer button")).toMatchObject({
      "min-height": "var(--control-height)",
      "white-space": "normal",
      "overflow-wrap": "anywhere",
      "min-width": "0",
    });
  });

  it("keeps two files in sight and lets the composer give way first (FU-1222-02.25)", () => {
    expect(declarations(".cmpChangedFiles")).toStrictEqual({
      "min-height": "96px",
      contain: "size",
    });
    expect(declarations(".cmpChanges")).not.toHaveProperty("min-height");
    expect(declarations(".cmpChangesPanel")).toStrictEqual({ "overflow-y": "auto" });
    expect(declarations(".cmpComposer")).toMatchObject({
      flex: "0 1 auto",
      "min-height": "96px",
      "overflow-y": "auto",
      "grid-auto-rows": "max-content",
    });
  });
});

describe("Git window toolbar (U-35, GEN-UI-LAYOUT-003)", () => {
  it("takes more rows in a narrow window and never scrolls sideways", () => {
    const narrow = container("git-window (max-width: 56rem)");
    expect(declarations(".cmpToolbar", narrow)).toMatchObject({
      display: "grid",
      "grid-template-columns": "minmax(0, 1fr) minmax(0, 1fr)",
    });
    expect(declarations(".cmpToolbarEmpty", narrow)).toMatchObject({ "flex-wrap": "wrap" });
    const narrower = container("git-window (max-width: 44rem)");
    for (const selector of [".cmpCellBranch", ".cmpCellSync"]) {
      expect(declarations(selector, narrower)).toStrictEqual({ "grid-column": "1 / -1" });
    }
    expect(declarations(".cmpToolbar")).not.toHaveProperty("overflow-x");
  });

  it("bounds every cell by the toolbar, lets its text shrink and never clips the branch menu", () => {
    const cell = declarations(".cmpCell");
    expect(cell).toMatchObject({
      "box-sizing": "border-box",
      "min-width": "0",
      "max-width": "100%",
    });
    expect(cell).not.toHaveProperty("overflow");
    expect(declarations(".cmpEllipsis")).toMatchObject({
      "min-width": "0",
      overflow: "hidden",
      "text-overflow": "ellipsis",
    });
  });

  it("gives a failed read in its own notice row the pane padding", () => {
    expect(declarations(".cmpNotice")).toMatchObject({ padding: "var(--space-4) var(--space-6)" });
  });

  it("wraps the sync status inside its own cell and shows it in full", () => {
    expect(declarations(".cmpSync")).toMatchObject({ "flex-wrap": "wrap", "max-width": "100%" });
    expect(declarations(".cmpSyncStatus")).toMatchObject({
      "max-width": "100%",
      "overflow-wrap": "anywhere",
    });
  });

  it("lets the two comparison buttons wrap, label and row, instead of leaving the dialog", () => {
    expect(declarations(".cmpModes")).toMatchObject({ "flex-wrap": "wrap" });
    expect(declarations(".cmpModes button")).toMatchObject({
      height: "auto",
      "white-space": "normal",
    });
  });

  it("marks both branch controls with the accent icon", () => {
    expect(declarations(".cmpBranchTrigger svg")).toMatchObject({ color: "var(--text-accent)" });
    expect(declarations(".cmpBranchNew svg")).toMatchObject({ color: "var(--text-accent)" });
  });

  it("opens the branch menu no wider than the window", () => {
    expect(declarations(".cmpBranchMenu")["max-width"]).toBe("calc(100cqi - 2 * var(--space-6))");
  });
});

describe("Git window lists and states", () => {
  it("shortens a long file name instead of pushing the status out of the row", () => {
    expect(declarations(".cmpFileButton")).toMatchObject({ flex: "1", "min-width": "0" });
    for (const selector of [".cmpFileName", ".cmpFileFolder"]) {
      expect(declarations(selector)).toMatchObject({
        "max-width": "100%",
        overflow: "hidden",
        "text-overflow": "ellipsis",
      });
    }
    expect(declarations(".cmpStatus")).toMatchObject({ flex: "none" });
  });

  it("rings a focused stage toggle in the focus token (GEN-UI-FOCUS-007)", () => {
    expect(declarations('.cmpStageBox[data-focus-visible="true"]').outline).toContain(
      "var(--focus-ring)",
    );
  });

  it.each([
    ["success", "var(--feedback-success)"],
    ["warning", "var(--feedback-warning)"],
    ["danger", "var(--feedback-danger)"],
  ])("rings a %s outcome in its feedback token and leaves any other plain", (tone, token) => {
    expect(declarations(`.cmpCard[data-outcome="${tone}"]`)["border-color"]).toBe(
      `color-mix(in oklch, ${token} 42%, var(--border-default))`,
    );
    expect(declarations(".cmpCard").border).toBe("1px solid var(--border-default)");
  });

  it("knows no other outcome ring, so neutral, accent and info stay plain", () => {
    const tones = [...sheet.toString().matchAll(/\[data-outcome="([^"]+)"\]/gu)].map(
      (match) => match[1],
    );
    expect(tones).toStrictEqual(["success", "warning", "danger"]);
  });
});

describe("Git window styling register", () => {
  it("keeps the window's own surfaces free of inline presentation", () => {
    // Dialogs share the last inline objects; the window sets its shell, whose panes follow the
    // window's width and the dragged column.
    const dialogs = /Dialog\.tsx$|^InitializeRepositoryAction\.tsx$/u;
    const inline = readdirSync(here)
      .filter((file) => file.endsWith(".tsx") && !file.includes(".test.") && !dialogs.test(file))
      // The directory's own order differs between operating systems.
      .toSorted((left, right) => Number(left > right) - Number(left < right))
      .flatMap((file) =>
        (readFileSync(join(here, file), "utf8").match(/\bstyle=\{[^}]*\}/gu) ?? []).map(
          (match) => `${file}: ${match}`,
        ),
      );
    expect(inline).toStrictEqual([
      "GitClientWindow.tsx: style={PANE_STYLE}",
      "GitClientWindow.tsx: style={WORKSPACE_STYLE}",
      "GitClientWindow.tsx: style={panes.body}",
      "GitClientWindow.tsx: style={panes.sidebar}",
      "GitClientWindow.tsx: style={panes.resizer}",
      "GitClientWindow.tsx: style={panes.right}",
      'GitClientWindow.tsx: style={{ minWidth: 0, minHeight: 0, display: "contents" }',
      "git-client-ui.tsx: style={busy ? BUSY_RETRY_STYLE : undefined}",
    ]);
  });
});

// A light blue dot sat on the divider: the browser's own thumb of the range input that resizes the
// columns. And nothing answered the pointer, so a person could not tell what can be clicked.
describe("Git window interaction states", () => {
  const CLICKABLE = [
    ".cmpOption",
    ".cmpTab",
    ".cmpFile",
    ".cmpCommitRow",
    ".cmpScopeButton",
    ".cmpRepository",
    ".cmpResizer",
    '.cmpCellRepository [role="combobox"]',
  ] as const;

  /** Every rule whose selector starts with `selector` followed by the pseudo-class. */
  function changesOn(selector: string, state: string): string[] {
    const changed: string[] = [];
    sheet.walkRules((rule) => {
      if (rule.selectors.some((entry) => entry.startsWith(selector + state))) {
        rule.walkDecls((declaration) => void changed.push(declaration.prop));
      }
    });
    return changed;
  }

  it.each(CLICKABLE)("%s answers the pointer resting on it and the press", (selector) => {
    expect(changesOn(selector, ":hover")).toContain("background");
    expect(changesOn(selector, ":active")).toContain("background");
  });

  it("moves those states at the design system's pace, and only where motion is welcome", () => {
    const eased: string[] = [];
    sheet.walkDecls("transition", (declaration) => {
      const rule = declaration.parent as Rule;
      const media = rule.parent as AtRule;
      expect(media.params).toBe("(prefers-reduced-motion: no-preference)");
      expect(declaration.value).toContain("var(--dur-fast)");
      eased.push(...rule.selectors);
    });
    expect(eased).toEqual(expect.arrayContaining([...CLICKABLE, ".cmpStageBox"]));
  });

  // A fixed share broke "Alle zurücknehmen" over two lines beside a shorter neighbour.
  it("gives each of the two staging buttons the room its words need", () => {
    expect(declarations(".cmpBulk")).toMatchObject({ "flex-wrap": "wrap" });
    expect(declarations(".cmpBulk > button")).toMatchObject({ flex: "1 1 auto" });
  });

  it("draws no browser thumb on the column divider", () => {
    for (const thumb of ["::-webkit-slider-thumb", "::-moz-range-thumb"]) {
      expect(declarations(`.cmpResizer${thumb}`)).toMatchObject({
        width: "0",
        height: "0",
        border: "0",
        background: "transparent",
      });
    }
    expect(declarations(".cmpResizer::-webkit-slider-thumb")).toHaveProperty("appearance", "none");
    const window = readFileSync(join(here, "GitClientWindow.tsx"), "utf8");
    expect(window).toContain("className={styles.cmpResizer}");
  });

  it("shows a repository's remove control on hover, on focus and where nothing can hover", () => {
    const shown = { opacity: "1" };
    expect(declarations(".cmpRepositoryItem > .cmpRepositoryRemove")).toMatchObject({
      opacity: "0",
      position: "absolute",
    });
    for (const state of [":hover", ":focus-within"]) {
      expect(declarations(`.cmpRepositoryItem${state} > .cmpRepositoryRemove`)).toEqual(shown);
    }
    const touch: Record<string, string>[] = [];
    sheet.walkAtRules("media", (rule) => {
      if (rule.params === "(hover: none)") {
        touch.push(declarations(".cmpRepositoryItem > .cmpRepositoryRemove", rule));
      }
    });
    expect(touch).toStrictEqual([shown]);
  });

  // FU-1220-11.14: the result line starts with the action's name, which reads as a raw code
  // while it is lower case.
  it("starts the result line of a Git action with a capital", () => {
    expect(declarations(".cmpOutcomeHeadline::first-letter")).toStrictEqual({
      "text-transform": "uppercase",
    });
  });
});
