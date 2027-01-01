// @vitest-environment jsdom

import "../../vitest.setup.js";
import { createRequire } from "node:module";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  BRACKET_TOKEN_COLOR_IDS,
  CHROME_TOKEN_COLOR_IDS,
  EDITOR_THEME_DEAD_COLOR_IDS,
  EDITOR_THEME_NAME,
  EDITOR_THEME_TOKEN_NAMES,
  EDITOR_THEME_VARIANTS,
  EDITOR_TOKEN_RULES,
  MONACO_BASE_THEME,
  SYNTAX_TOKEN_SCOPES,
  buildKeikoEditorMonacoTheme,
  registerKeikoEditorTheme,
  type EditorThemeVariant,
  type ResolvedEditorThemeTokens,
} from "./theme.js";
import { MONACO_LANGUAGE_IDS, MONACO_PLAINTEXT_LANGUAGE_ID } from "./language-inference.js";
import { stripBlockComments } from "./test-support.js";

const require = createRequire(import.meta.url);

const MONACO_COLOR_REGISTRY_SOURCES = [
  "esm/vs/platform/theme/common/colors",
  "esm/vs/editor/common/core/editorColorRegistry.js",
  "esm/vs/editor/contrib/suggest/browser/suggestWidget.js",
] as const;

/** Build a fixture where every token has a unique, deterministic hex so mapping is verifiable. */
function fakeResolvedTokens(): Record<string, string> {
  const tokens: Record<string, string> = {};
  EDITOR_THEME_TOKEN_NAMES.forEach((name, index) => {
    tokens[name] = `#${(index + 1).toString(16).padStart(6, "0")}`;
  });
  return tokens;
}

describe("theme token contract", () => {
  it("derives EDITOR_THEME_TOKEN_NAMES from the syntax + chrome maps with no duplicates", () => {
    const expected = [...Object.keys(SYNTAX_TOKEN_SCOPES), ...Object.keys(CHROME_TOKEN_COLOR_IDS)];
    expect([...EDITOR_THEME_TOKEN_NAMES]).toEqual(expected);
    expect(new Set(EDITOR_THEME_TOKEN_NAMES).size).toBe(EDITOR_THEME_TOKEN_NAMES.length);
  });

  it("names twelve syntax tokens and maps each to at least one scope", () => {
    expect(Object.keys(SYNTAX_TOKEN_SCOPES)).toHaveLength(12);
    for (const scopes of Object.values(SYNTAX_TOKEN_SCOPES)) {
      expect(scopes.length).toBeGreaterThan(0);
    }
  });

  it("maps editor-theme.html §06 design tokens to the documented Monaco targets", () => {
    // tokenColors (TextMate scopes) per the §06 'How engineering wires it' table.
    expect(SYNTAX_TOKEN_SCOPES["--ed-syn-keyword"]).toEqual(
      expect.arrayContaining(["keyword", "storage.type", "keyword.control"]),
    );
    expect(SYNTAX_TOKEN_SCOPES["--ed-syn-string"]).toEqual(
      expect.arrayContaining(["string", "string.template"]),
    );
    expect(SYNTAX_TOKEN_SCOPES["--ed-syn-comment"]).toEqual(
      expect.arrayContaining(["comment", "punctuation.definition.comment"]),
    );
    expect(SYNTAX_TOKEN_SCOPES["--ed-syn-type"]).toEqual(
      expect.arrayContaining(["entity.name.type", "support.class"]),
    );
    expect(SYNTAX_TOKEN_SCOPES["--ed-syn-function"]).toEqual(
      expect.arrayContaining(["entity.name.function", "support.function"]),
    );
    expect(SYNTAX_TOKEN_SCOPES["--ed-syn-property"]).toEqual(
      expect.arrayContaining(["variable.other.property", "meta.object-literal.key"]),
    );
    // colors dictionary per the §06 table (a token may drive several Monaco colour ids).
    expect(CHROME_TOKEN_COLOR_IDS["--ed-bg"]).toEqual(["editor.background"]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-fg"]).toEqual(["editor.foreground"]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-line-active"]).toEqual(["editor.lineHighlightBackground"]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-selection"]).toEqual(["editor.selectionBackground"]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-diff-ins-line"]).toEqual([
      "diffEditor.insertedLineBackground",
    ]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-diff-rem-line"]).toEqual([
      "diffEditor.removedLineBackground",
    ]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-diff-ins-text"]).toEqual([
      "diffEditor.insertedTextBackground",
    ]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-diff-rem-text"]).toEqual([
      "diffEditor.removedTextBackground",
    ]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-error"]).toEqual([
      "editorError.foreground",
      "editorOverviewRuler.errorForeground",
    ]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-warn"]).toEqual([
      "editorWarning.foreground",
      "editorOverviewRuler.warningForeground",
    ]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-info"]).toEqual([
      "editorInfo.foreground",
      "editorOverviewRuler.infoForeground",
    ]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-agent-ghost"]).toEqual(["editorGhostText.foreground"]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-inlay-fg"]).toEqual(["editorInlayHint.foreground"]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-inlay-bg"]).toEqual(["editorInlayHint.background"]);
    expect(CHROME_TOKEN_COLOR_IDS["--ed-ghost"]).toBeUndefined();
    // Finalized #1212 token (#1232): the focus ring maps to several registered Monaco ids.
    expect(CHROME_TOKEN_COLOR_IDS["--ed-focus"]).toEqual([
      "focusBorder",
      "editorWidget.border",
      "editor.findMatchBorder",
    ]);
  });

  it("does not map the diff-gutter tokens to Monaco theme colours (handled by decorations in #1195)", () => {
    // Their natural targets are VS Code SCM colours monaco-editor 0.56.0 standalone never registers,
    // so a theme mapping would be an inert no-op. They stay surfaced in globals.css for the diff editor.
    expect(CHROME_TOKEN_COLOR_IDS["--ed-diff-ins-gutter"]).toBeUndefined();
    expect(CHROME_TOKEN_COLOR_IDS["--ed-diff-rem-gutter"]).toBeUndefined();
    expect(CHROME_TOKEN_COLOR_IDS["--ed-diff-chg-gutter"]).toBeUndefined();
  });

  it("maps only Monaco 0.56 registered colour ids", () => {
    const monacoRoot = resolve(dirname(require.resolve("monaco-editor")), "..", "..");
    const registered = new Set<string>();
    const scan = (dir: string): void => {
      const stat = statSync(dir);
      if (stat.isFile()) {
        if (!dir.endsWith(".js")) {
          return;
        }
        const source = readFileSync(dir, "utf8");
        for (const match of source.matchAll(/registerColor\(\s*["']([^"']+)["']/g)) {
          const id = match[1];
          if (id !== undefined) {
            registered.add(id);
          }
        }
        return;
      }
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          scan(path);
          continue;
        }
        if (!entry.name.endsWith(".js")) {
          continue;
        }
        const source = readFileSync(path, "utf8");
        for (const match of source.matchAll(/registerColor\(\s*["']([^"']+)["']/g)) {
          const id = match[1];
          if (id !== undefined) {
            registered.add(id);
          }
        }
      }
    };
    for (const source of MONACO_COLOR_REGISTRY_SOURCES) {
      scan(resolve(monacoRoot, source));
    }

    for (const colorId of Object.values(CHROME_TOKEN_COLOR_IDS).flat()) {
      expect(registered.has(colorId), `${colorId} must be registered by monaco-editor`).toBe(true);
    }
  });

  it("never emits a colour id that monaco-editor 0.55.1 standalone does not register", () => {
    const tokens = fakeResolvedTokens();
    for (const variant of EDITOR_THEME_VARIANTS) {
      const theme = buildKeikoEditorMonacoTheme(variant, tokens);
      for (const deadId of EDITOR_THEME_DEAD_COLOR_IDS) {
        expect(theme.colors[deadId], `${deadId} must not be in the built theme`).toBeUndefined();
      }
    }
  });
});

describe("buildKeikoEditorMonacoTheme", () => {
  it("names the correct Monaco base theme per variant without inheriting its colours", () => {
    const tokens = fakeResolvedTokens();
    expect(buildKeikoEditorMonacoTheme("dark", tokens).base).toBe("vs-dark");
    expect(buildKeikoEditorMonacoTheme("light", tokens).base).toBe("vs");
    expect(buildKeikoEditorMonacoTheme("high-contrast", tokens).base).toBe("hc-black");
    for (const variant of EDITOR_THEME_VARIANTS) {
      expect(buildKeikoEditorMonacoTheme(variant, tokens).inherit).toBe(false);
      expect(MONACO_BASE_THEME[variant]).toBe(buildKeikoEditorMonacoTheme(variant, tokens).base);
    }
  });

  it("maps each syntax token onto rules whose foreground is the resolved hex without '#'", () => {
    const tokens = fakeResolvedTokens();
    const theme = buildKeikoEditorMonacoTheme("dark", tokens);
    for (const [tokenName, scopes] of Object.entries(SYNTAX_TOKEN_SCOPES)) {
      const expectedForeground = (tokens[tokenName] ?? "").slice(1);
      for (const scope of scopes) {
        const rule = theme.rules.find((r) => r.token === scope);
        expect(rule, `rule for scope ${scope}`).toBeDefined();
        expect(rule?.foreground).toBe(expectedForeground);
      }
    }
  });

  it("renders comment scopes italic, matching the #1212 source", () => {
    const theme = buildKeikoEditorMonacoTheme("dark", fakeResolvedTokens());
    const commentRule = theme.rules.find((r) => r.token === "comment");
    expect(commentRule?.fontStyle).toBe("italic");
    const keywordRule = theme.rules.find((r) => r.token === "keyword");
    expect(keywordRule?.fontStyle).toBeUndefined();
  });

  it("maps each chrome token onto its colour id with the resolved hex including '#'", () => {
    const tokens = fakeResolvedTokens();
    const theme = buildKeikoEditorMonacoTheme("light", tokens);
    for (const [tokenName, colorIds] of Object.entries(CHROME_TOKEN_COLOR_IDS)) {
      for (const colorId of colorIds) {
        expect(theme.colors[colorId]).toBe(tokens[tokenName]);
      }
    }
  });

  it("colours nested and unmatched brackets from the design system", () => {
    const tokens = fakeResolvedTokens();
    const { colors } = buildKeikoEditorMonacoTheme("light", tokens);
    // Monaco paints depths four to six only when a theme names them; its own three must be replaced.
    for (const depth of [1, 2, 3]) {
      expect(BRACKET_TOKEN_COLOR_IDS).toHaveProperty([
        `editorBracketHighlight.foreground${String(depth)}`,
      ]);
    }
    for (const [colorId, tokenName] of Object.entries(BRACKET_TOKEN_COLOR_IDS)) {
      expect(colors[colorId]).toBe(tokens[tokenName]);
    }
  });

  it("normalises hex with or without a leading '#' (rules drop it, colors keep it)", () => {
    const tokens = fakeResolvedTokens();
    // Provide a no-'#' value for a syntax + a chrome token; builder must normalise both directions.
    tokens["--ed-syn-keyword"] = "abcdef";
    tokens["--ed-bg"] = "123456";
    const theme = buildKeikoEditorMonacoTheme("dark", tokens);
    expect(theme.rules.find((r) => r.token === "keyword")?.foreground).toBe("abcdef");
    expect(theme.colors["editor.background"]).toBe("#123456");
  });

  it("uses only caller-supplied colours — never an embedded literal", () => {
    const tokens = fakeResolvedTokens();
    const allowed = new Set<string>();
    for (const value of Object.values(tokens)) {
      allowed.add(value);
      allowed.add(value.slice(1));
    }
    const theme = buildKeikoEditorMonacoTheme("dark", tokens);
    for (const rule of theme.rules) {
      expect(allowed.has(rule.foreground ?? "")).toBe(true);
    }
    for (const value of Object.values(theme.colors)) {
      expect(allowed.has(value)).toBe(true);
    }
  });

  it("throws an actionable error naming a missing token", () => {
    const tokens = fakeResolvedTokens();
    delete tokens["--ed-syn-keyword"];
    expect(() => buildKeikoEditorMonacoTheme("dark", tokens)).toThrow(/--ed-syn-keyword/);
  });

  it("throws when a token resolves to an empty string", () => {
    const tokens = fakeResolvedTokens();
    tokens["--ed-bg"] = "   ";
    expect(() => buildKeikoEditorMonacoTheme("dark", tokens)).toThrow(/--ed-bg/);
  });
});

describe("registerKeikoEditorTheme", () => {
  it("defines and applies the variant theme on the injected registrar and returns its name", () => {
    const defined: { name: string; base: string }[] = [];
    const applied: string[] = [];
    const registrar = {
      defineTheme(name: string, data: { base: string }): void {
        defined.push({ name, base: data.base });
      },
      setTheme(name: string): void {
        applied.push(name);
      },
    };
    const tokens: ResolvedEditorThemeTokens = fakeResolvedTokens();
    const variants: readonly EditorThemeVariant[] = EDITOR_THEME_VARIANTS;
    for (const variant of variants) {
      const returned = registerKeikoEditorTheme(registrar, variant, tokens);
      expect(returned).toBe(EDITOR_THEME_NAME[variant]);
    }
    expect(defined.map((d) => d.name)).toEqual([
      "keiko-editor-dark",
      "keiko-editor-light",
      "keiko-editor-high-contrast",
      "keiko-editor-high-contrast-dark",
      "keiko-editor-high-contrast-light",
    ]);
    expect(defined.map((d) => d.base)).toEqual([
      "vs-dark",
      "vs",
      "hc-black",
      "hc-black",
      "hc-light",
    ]);
    expect(applied).toEqual([
      "keiko-editor-dark",
      "keiko-editor-light",
      "keiko-editor-high-contrast",
      "keiko-editor-high-contrast-dark",
      "keiko-editor-high-contrast-light",
    ]);
  });
});

describe("theme code carries no colour literals (Issue #1193 AC)", () => {
  it("theme.ts maps tokens only — no hex/oklch/rgb/color-mix literal", () => {
    const code = stripBlockComments(
      readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "theme.ts"), "utf8"),
    );
    expect(code).not.toMatch(/#[0-9a-fA-F]{3}\b/);
    expect(code).not.toMatch(/#[0-9a-fA-F]{6}\b/);
    expect(code).not.toMatch(/#[0-9a-fA-F]{8}\b/);
    expect(code).not.toMatch(/\boklch\s*\(/);
    expect(code).not.toMatch(/\bcolor-mix\s*\(/);
    expect(code).not.toMatch(/\brgba?\s*\(/);
  });
});

// The theme inherits nothing from Monaco, so no foreign colour can appear. What can still happen is that
// a grammar emits a name no rule covers: that token would silently lose its colour.
describe("grammar tokens of the offered languages", () => {
  interface MonarchLanguage {
    readonly tokenPostfix?: string;
    readonly defaultToken?: string;
    readonly brackets?: readonly unknown[];
    readonly tokenizer: Readonly<Record<string, readonly unknown[]>>;
  }

  /** Whitespace and ordinary text are meant to keep the plain text colour. */
  const PLAIN_TOKENS = new Set(["", "white", "source"]);

  function actionTokens(action: unknown): readonly string[] {
    if (typeof action === "string") return [action];
    if (Array.isArray(action)) return action.flatMap(actionTokens);
    if (typeof action !== "object" || action === null) return [];
    const { token, cases } = action as { readonly token?: unknown; readonly cases?: object };
    return [...actionTokens(token), ...Object.values(cases ?? {}).flatMap(actionTokens)];
  }

  function ruleTokens(rule: unknown): readonly string[] {
    if (Array.isArray(rule)) return actionTokens(rule[1]);
    return actionTokens((rule as { readonly action?: unknown }).action);
  }

  function bracketToken(bracket: unknown): string {
    return String(Array.isArray(bracket) ? bracket[2] : (bracket as { token: unknown }).token);
  }

  /** Every token name a Monarch grammar can emit, as Monaco hands it to the theme. */
  function monarchTokens(language: MonarchLanguage): readonly string[] {
    const names = [
      language.defaultToken ?? "",
      ...(language.brackets ?? []).map(bracketToken),
      ...Object.values(language.tokenizer).flat().flatMap(ruleTokens),
    ];
    const emitted = names.filter((name) => !name.startsWith("@") && !PLAIN_TOKENS.has(name));
    return [...new Set(emitted)].map((name) => `${name}${language.tokenPostfix ?? ""}`);
  }

  async function tokensOf(languageId: string): Promise<readonly string[]> {
    if (languageId === "json") {
      const grammar = (await import(
        require.resolve("monaco-editor/languages/features/json/tokenization.js")
      )) as Record<string, unknown>;
      const names = Object.entries(grammar).filter(([name]) => name.startsWith("TOKEN_"));
      return names.map(([, token]) => String(token));
    }
    const grammar = (await import(
      require.resolve(`monaco-editor/languages/definitions/${languageId}/${languageId}.js`)
    )) as { readonly language: MonarchLanguage };
    return monarchTokens(grammar.language);
  }

  const scopes = new Set([
    ...Object.values(SYNTAX_TOKEN_SCOPES).flat(),
    ...EDITOR_TOKEN_RULES.map((rule) => rule.scope),
  ]);

  /** Monaco picks the longest dot-separated prefix any rule names. */
  function isCovered(token: string): boolean {
    const parts = token.split(".");
    while (parts.length > 0 && !scopes.has(parts.join("."))) parts.pop();
    return parts.length > 0;
  }

  const languages = MONACO_LANGUAGE_IDS.filter((id) => id !== MONACO_PLAINTEXT_LANGUAGE_ID);

  it.each(languages)("all take a design-system colour in %s", async (languageId) => {
    const tokens = await tokensOf(languageId);

    expect(tokens.length).toBeGreaterThan(5);
    expect(tokens.filter((token) => !isCovered(token))).toEqual([]);
  });
});

describe("Markdown source look (editor-markdown.html)", () => {
  it("sets bold in the text colour and emphasis in italic", () => {
    const tokens = fakeResolvedTokens();
    const { rules } = buildKeikoEditorMonacoTheme("dark", tokens);

    expect(rules).toContainEqual({
      token: "strong",
      foreground: tokens["--ed-fg"]?.slice(1),
      fontStyle: "bold",
    });
    expect(rules).toContainEqual({
      token: "emphasis",
      foreground: tokens["--ed-syn-type"]?.slice(1),
      fontStyle: "italic",
    });
  });
});

// Windows contrast themes: the editor draws with forced recolouring off, so whatever it draws has to
// be declared as a system colour (design-system/keiko-editor-tokens.css).
describe("editor tokens under forced colours", () => {
  const css = readFileSync(
    join(
      dirname(fileURLToPath(import.meta.url)),
      "../../../../design-system/keiko-editor-tokens.css",
    ),
    "utf8",
  );
  const block = css.slice(css.indexOf("@media (forced-colors: active)"));
  const forced = new Map(
    Array.from(block.matchAll(/(--ed-[\w-]+):\s*([^;]+);/gu), (match) => [match[1], match[2]]),
  );

  it.each(EDITOR_THEME_TOKEN_NAMES)("gives %s a system colour", (token) => {
    const value = forced.get(token);
    // A reference counts only when this same block gives its target a system colour.
    const target = /^var\((--ed-[\w-]+)\)$/u.exec(value ?? "")?.[1];
    expect(target === undefined ? value : forced.get(target)).toMatch(
      /^(?:Canvas|CanvasText|Highlight|HighlightText|GrayText|transparent)$/u,
    );
  });

  it("paints marked text and the chosen suggestion as the theme's own selection", () => {
    for (const token of ["--ed-selection", "--ed-selection-blur", "--ed-suggest-sel"])
      expect(forced.get(token)).toBe("Highlight");
    for (const token of ["--ed-selection-fg", "--ed-suggest-sel-fg", "--ed-suggest-sel-match"])
      expect(forced.get(token)).toBe("HighlightText");
    expect(CHROME_TOKEN_COLOR_IDS["--ed-selection-fg"]).toEqual(["editor.selectionForeground"]);
  });

  it("stands on the light high-contrast base for a light contrast theme", () => {
    expect(MONACO_BASE_THEME["high-contrast-light"]).toBe("hc-light");
  });
});
