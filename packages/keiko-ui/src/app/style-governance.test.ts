import postcss from "postcss";
import ts from "typescript";
import { readStylesheet } from "../../read-stylesheet.mjs";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const appDirectory = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(appDirectory, "../../../..");
const styleExceptionsPath = resolve(repositoryRoot, "docs/design-system/styling-exceptions.json");
// This is intentionally an equality pin rather than a capacity: every compatibility migration
// must lower it in the same change, and any new exception needs an explicit governance decision.
const EXPECTED_COMPATIBILITY_EXCEPTION_SOURCES = 31;

interface StylingException {
  readonly source: string;
  readonly globalSelectors: readonly string[];
  readonly unprefixedLocalClasses: readonly string[];
}

interface StylingExceptionRegister {
  readonly schemaVersion: number;
  readonly canonicalLocalClassPrefix: string;
  readonly exceptions: readonly StylingException[];
}

function cssModulePaths(directory: string): readonly string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...cssModulePaths(path));
    } else if (entry.name.endsWith(".module.css")) {
      paths.push(path);
    }
  }
  return paths;
}

function withoutGlobalSelectors(source: string): string {
  let result = "";
  let index = 0;
  while (index < source.length) {
    const globalStart = source.indexOf(":global(", index);
    if (globalStart === -1) return result + source.slice(index);
    result += source.slice(index, globalStart);
    index = globalStart + ":global(".length;
    let depth = 1;
    while (index < source.length && depth > 0) {
      const character = source[index];
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      index += 1;
    }
  }
  return result;
}

function localClassNames(source: string): ReadonlySet<string> {
  const names = new Set<string>();
  postcss.parse(source).walkRules((rule) => {
    for (const match of withoutGlobalSelectors(rule.selector).matchAll(
      /(?<![\w-])\.([A-Za-z_][\w-]*)/gmu,
    )) {
      if (match[1] !== undefined) names.add(match[1]);
    }
  });
  return names;
}

function globalSelectors(source: string): readonly string[] {
  const selectors: string[] = [];
  let index = 0;
  while (index < source.length) {
    const globalStart = source.indexOf(":global(", index);
    if (globalStart === -1) break;

    index = globalStart + ":global(".length;
    const selectorStart = index;
    let depth = 1;
    while (index < source.length && depth > 0) {
      const character = source[index];
      if (character === "(") depth += 1;
      if (character === ")") depth -= 1;
      index += 1;
    }
    selectors.push(source.slice(selectorStart, index - 1));
  }
  return selectors.sort();
}

function exceptionRegister(): StylingExceptionRegister {
  return JSON.parse(readFileSync(styleExceptionsPath, "utf8")) as StylingExceptionRegister;
}

function exceptionDetails(source: string, prefix: string): Omit<StylingException, "source"> {
  return {
    globalSelectors: globalSelectors(source),
    unprefixedLocalClasses: [...localClassNames(source)]
      .filter((className) => !className.startsWith(prefix))
      .sort(),
  };
}

function registeredExceptions(
  register: StylingExceptionRegister,
): ReadonlyMap<string, Omit<StylingException, "source">> {
  return new Map(register.exceptions.map(({ source, ...details }) => [source, details]));
}

// The dev server refuses a module whose `composes` names a class declared further down, and it then
// never comes up; the static export accepts the same file.
function composesBeforeDeclaration(source: string): readonly string[] {
  const declared = new Set<string>();
  const early: string[] = [];
  postcss.parse(source).walkRules((rule) => {
    rule.walkDecls("composes", (declaration) => {
      if (/\s(?:from)\s/u.test(declaration.value)) return;
      early.push(...declaration.value.split(/\s+/u).filter((name) => !declared.has(name)));
    });
    for (const match of rule.selector.matchAll(/\.([A-Za-z_][\w-]*)/gu))
      declared.add(match[1] ?? "");
  });
  return early;
}

function styledSourcePaths(directory: string): readonly string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) return styledSourcePaths(path);
    return /\.(?:css|tsx?)$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? [path] : [];
  });
}

// A type-scale token holds only a size. The `font` shorthand also needs a family, so a browser drops
// `font: var(--text-…)` and the text keeps whatever size it inherits.
function isSizeTokenAlone(value: string): boolean {
  const text = value.replace(/!important\s*$/u, "").trim();
  const start = text.search(/var\(\s*--text-/u);
  if (start < 0) return false;
  let depth = 0;
  for (let index = start + 3; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    if (text[index] === ")") depth -= 1;
    if (depth === 0) {
      const rest = text.slice(index + 1).trim();
      return rest === "" || /^\/\s*(?:[^\s()]+|var\([^)]+\))$/u.test(rest);
    }
  }
  return false;
}

function stylesheetFonts(source: string): readonly string[] {
  const values: string[] = [];
  const sheet = postcss.parse(source);
  const aliases = new Set<string>();
  sheet.walkDecls(/^--/u, ({ prop, value }) => {
    if (isSizeTokenAlone(value)) aliases.add(prop);
  });
  sheet.walkDecls(/^font$/iu, ({ value }) => {
    const clean = value.replace(/\/\*[^]*?\*\//gu, "");
    values.push(
      clean.replace(/var\(\s*(--[\w-]+)\s*\)/gu, (match: string, name: string) =>
        aliases.has(name) ? "var(--text-alias)" : match,
      ),
    );
  });
  return values;
}

function joined(parts: readonly (readonly string[])[]): readonly string[] {
  return parts.reduce<readonly string[]>(
    (starts, ends) => starts.flatMap((start) => ends.map((end) => start + end)),
    [""],
  );
}

const CHOICES = new Set([
  ts.SyntaxKind.QuestionQuestionToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.AmpersandAmpersandToken,
]);

function valuesOfPair(node: ts.BinaryExpression): readonly string[] {
  const sides = [valuesOf(node.left), valuesOf(node.right)];
  if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return joined(sides);
  return CHOICES.has(node.operatorToken.kind) ? sides.flat() : ["x"];
}

// The key a lookup names in the source, or undefined when only the running program knows it.
function knownKey(
  node: ts.ElementAccessExpression | ts.PropertyAccessExpression,
): string | undefined {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  let key = node.argumentExpression;
  while (isWrapped(key)) key = key.expression;
  return ts.isStringLiteralLike(key) || ts.isNumericLiteral(key) ? key.text : undefined;
}

// Whether an entry can answer the lookup: a computed name or a spread can stand for any key.
function answers(entry: ts.ObjectLiteralElementLike, key: string | undefined): boolean {
  const name = entry.name;
  if (key === undefined || name === undefined || ts.isComputedPropertyName(name)) return true;
  return name.text === key;
}

function lookup(node: ts.Expression, key: string | undefined): readonly ts.Expression[] {
  if (ts.isArrayLiteralExpression(node)) {
    const known = key !== undefined && !node.elements.some(ts.isSpreadElement);
    const entry = known ? node.elements[Number(key)] : undefined;
    return entry === undefined ? [...node.elements] : [entry];
  }
  if (!ts.isObjectLiteralExpression(node)) return [];
  return node.properties
    .filter((entry) => answers(entry, key))
    .flatMap((entry) => (ts.isPropertyAssignment(entry) ? [entry.initializer] : []));
}

// null means shadowed, undefined means keep looking in the enclosing scope.
function constantIn(
  statements: readonly ts.Statement[],
  node: ts.Identifier,
): ts.Expression | null | undefined {
  for (const statement of statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const list = statement.declarationList;
    const entry = list.declarations.find((item) => item.name.getText() === node.text);
    if (entry !== undefined) {
      return entry.end < node.pos && (list.flags & ts.NodeFlags.Const) !== 0
        ? entry.initializer
        : null;
    }
  }
  return undefined;
}

// Follow earlier local constants only. Each lookup moves backwards, including through nested tables.
function constantValue(node: ts.Identifier): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = node.parent; scope !== undefined; scope = scope.parent) {
    if (
      ts.isFunctionLike(scope) &&
      scope.parameters.some((param) => param.name.getText() === node.text)
    )
      return undefined;
    if (!ts.isSourceFile(scope) && !ts.isBlock(scope)) continue;
    const match = constantIn(scope.statements, node);
    if (match !== undefined) return match ?? undefined;
  }
  return undefined;
}

function resolveValues(node: ts.Expression): readonly ts.Expression[] {
  if (isWrapped(node)) return resolveValues(node.expression);
  if (ts.isIdentifier(node)) {
    const binding = constantValue(node);
    return binding === undefined ? [node] : resolveValues(binding);
  }
  if (!ts.isElementAccessExpression(node) && !ts.isPropertyAccessExpression(node)) return [node];
  return resolveValues(node.expression).flatMap((table) => lookup(table, knownKey(node)));
}

function isWrapped(node: ts.Expression): node is ts.Expression & { expression: ts.Expression } {
  return (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node)
  );
}

// Every text an expression can become. What only the running program knows counts as "x".
function valuesOf(node: ts.Expression): readonly string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  const resolved = resolveValues(node);
  if (resolved.length !== 1 || resolved[0] !== node) {
    return resolved.length === 0 ? ["x"] : resolved.flatMap(valuesOf);
  }
  if (ts.isConditionalExpression(node))
    return [...valuesOf(node.whenTrue), ...valuesOf(node.whenFalse)];
  if (ts.isBinaryExpression(node)) return valuesOfPair(node);
  if (!ts.isTemplateExpression(node)) return ["x"];
  const spans = node.templateSpans.flatMap((span) => [
    valuesOf(span.expression),
    [span.literal.text],
  ]);
  return joined([[node.head.text], ...spans]);
}

function setFontArgument(node: ts.CallExpression): ts.Expression | undefined {
  if (!ts.isPropertyAccessExpression(node.expression)) return undefined;
  const [key, value] = node.arguments;
  if (node.expression.name.text !== "setProperty" || key === undefined) return undefined;
  return valuesOf(key).includes("font") ? value : undefined;
}

function fontValueOf(node: ts.Node): ts.Expression | undefined {
  if (ts.isPropertyAssignment(node))
    return /^["']?font["']?$/u.test(node.name.getText()) ? node.initializer : undefined;
  if (ts.isCallExpression(node)) return setFontArgument(node);
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken)
    return undefined;
  const target = node.left;
  const access = ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target);
  return access && knownKey(target) === "font" ? node.right : undefined;
}

function embeddedFonts(node: ts.Node): readonly string[] {
  if (!ts.isStringLiteralLike(node) && !ts.isTemplateExpression(node)) return [];
  if (!/\bfont\s*:/iu.test(node.getText())) return [];
  return valuesOf(node).flatMap((text) =>
    [...text.matchAll(/(?:^|[;{"])\s*font\s*:\s*([^;}"]+)/giu)].map((match) => match[1] ?? ""),
  );
}

function scriptFonts(path: string, source: string): readonly string[] {
  const values: string[] = [];
  const visit = (node: ts.Node): void => {
    const value = fontValueOf(node);
    if (value !== undefined) values.push(...valuesOf(value));
    values.push(...embeddedFonts(node));
    ts.forEachChild(node, visit);
  };
  // The parser tells a generic arrow from an element by the extension.
  visit(ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true));
  return values;
}

function sizeOnlyFonts(path: string, source: string): readonly string[] {
  if (!source.includes("--text-")) return [];
  const fonts = path.endsWith(".css") ? stylesheetFonts(source) : scriptFonts(path, source);
  return fonts.filter(isSizeTokenAlone);
}

describe("Type scale", () => {
  it("never hands a size token alone to the font shorthand", () => {
    const offenders = styledSourcePaths(resolve(appDirectory, "..")).flatMap((path) =>
      sizeOnlyFonts(path, readFileSync(path, "utf8")).map(
        (match) => `${relative(repositoryRoot, path).split(sep).join("/")}: ${match.trim()}`,
      ),
    );

    expect(offenders).toEqual([]);
  });

  it.each([
    ["var(--text-body-sm)", 1],
    ["var( --text-caption )", 1],
    ["var(--text-caption, 12px)", 1],
    ["var(--text-caption) !important", 1],
    ["var(--text-caption) /* small */", 1],
    ["var(--text-caption, calc(var(--a, min(1px, 2px)) * 2))", 1],
    ["var(--text-label) var(--font-mono)", 0],
    ["var(--text-body, 14px) / 1.5 var(--font-ui)", 0],
    ["600 var(--text-caption)", 1],
    ["var(--weight-semibold) var(--text-caption) / 1.5", 1],
    ["var(--text-caption) / var(--leading-tight)", 1],
    ["inherit", 0],
  ])("reads the stylesheet value %s", (value, count) => {
    const source = `.a { font :\n  ${value}; color: var(--text-body) }`;
    expect(sizeOnlyFonts("a.css", source)).toHaveLength(count);
    expect(sizeOnlyFonts("a.css", source.replace("font :", "font-size:"))).toEqual([]);
  });

  it.each([
    ['{ font: "var(--text-caption)" }', 1],
    ['{ "font": "var(--text-caption)" as const }', 1],
    ["{ font: `var(--text-caption)` }", 1],
    ['{ font: busy\n  ? "var(--text-caption)"\n  : undefined }', 1],
    ['{ font: "inherit", color: "var(--text-body)" }', 0],
    ['{ fontSize: "var(--text-caption)" }', 0],
    ['(element.style.font = "var(--text-caption)")', 1],
    ['(element.style.font = "var(--text-body) / 1.5 var(--font-ui)")', 0],
    ['{ font: "var(--text-caption) !important" }', 1],
    ["{ font: `var(--text-${size})` }", 1],
    ["{ font: `var(--text-${size}) var(--font-ui)` }", 0],
    ['{ font: `${busy ? "var(--text-caption)" : "inherit"}` }', 1],
    ['{ font: `${busy ? "var(--text-caption)" : "inherit"} !important` }', 1],
    ['{ font: `${busy ? "var(--text-caption)" : "var(--text-body)"} var(--font-ui)` }', 0],
    ['{ font: `${"var(--text-caption)"} ${"var(--font-ui)"}` }', 0],
    ['{ font: `${busy ? "var(--text-caption)" : "x"}${loud ? " !important" : ""}` }', 2],
    ['{ font: "var(--text-" + (busy ? "caption" : "body") + ")" }', 2],
    ['{ font: "var(--text-caption)" + family }', 0],
    ['{ font: given ?? ("var(--text-caption)" satisfies string) }', 1],
    ['{ font: kind === "var(--text-caption)" ? "inherit" : "unset" }', 0],
    ['{ font: kind === "var(--text-caption)" }', 0],
    ['{ font: busy && "var(--text-caption)" }', 1],
    ['{ font: given || "var(--text-caption)" }', 1],
    ['{ font: ({ sm: "var(--text-caption)", md: "inherit" } as const)[size] }', 1],
    ['{ font: { sm: "var(--text-caption)", ...rest }.sm }', 1],
    ['{ font: ["var(--text-caption)", "var(--text-body)"][index]! }', 2],
    ['{ font: { size: "var(--text-caption)", all: "inherit" }.all }', 0],
    ['{ font: ({ size: "var(--text-caption)", all: "inherit" } as const)["all"] }', 0],
    ['{ font: { size: "var(--text-caption)", "all": "inherit" }.size }', 1],
    ['{ font: { size: "var(--text-caption)", [name]: "var(--text-body)" }.size }', 2],
    ['{ font: ["var(--text-caption)", "inherit"][1] }', 0],
    ['{ font: ["var(--text-caption)", "inherit"][0] }', 1],
    ['{ font: [...rest, "var(--text-caption)"][0] }', 1],
    ['{ font: { size: "var(--text-caption)", all: "inherit" }[("all" as const)] }', 0],
    ["{ font: `var(--text-${{ ...rest }.size})` }", 1],
  ])("reads the script value %s", (value, count) => {
    expect(sizeOnlyFonts("a.tsx", `export const a = ${value};`)).toHaveLength(count);
    const generic = `const id = <T>(value: T): T => value;\nexport const a = ${value};`;
    expect(sizeOnlyFonts("a.ts", generic)).toHaveLength(count);
  });

  it.each([
    ['const size = "var(--text-caption)"; element.style.font = size;', 1],
    ['element.style.setProperty("font", "var(--text-caption)");', 1],
    ['element.style["font"] = "var(--text-caption)";', 1],
    ['const css = "font: var(--text-caption); color: blue";', 1],
    ['const size = "var(--text-caption)"; style.cssText = `font: ${size}`;', 1],
    ['const table = { row: { sm: "var(--text-caption)" } }; style.font = table.row.sm;', 1],
    ['const size = "var(--text-caption)"; style.font = size + " monospace";', 0],
    ['const size = "var(--text-caption)"; function set(size) { style.font = size; }', 0],
    ['style.setProperty("font-size", "var(--text-caption)");', 0],
  ])("detects indirect font assignments in %s", (source, count) => {
    expect(sizeOnlyFonts("a.ts", source)).toHaveLength(count);
  });

  it("follows a local size alias in the font shorthand", () => {
    const source = ".a { --alias: var(--text-caption); font: var(--alias); }";
    expect(sizeOnlyFonts("a.css", source)).toHaveLength(1);
  });

  it("follows a key inside an angle-bracket assertion, which only a .ts file can hold", () => {
    const source = `export const a = { font: { size: "var(--text-caption)", all: "inherit" }[<const>"all"] };`;
    expect(sizeOnlyFonts("a.ts", source)).toEqual([]);
    expect(sizeOnlyFonts("a.ts", source.replace('"all"]', '"size"]'))).toHaveLength(1);
  });
});

describe("CSS Module composition order", () => {
  it("composes only classes declared earlier in the same module", () => {
    const early = cssModulePaths(appDirectory).flatMap((path) =>
      composesBeforeDeclaration(readFileSync(path, "utf8")).map(
        (name) => `${relative(repositoryRoot, path).split(sep).join("/")}: ${name}`,
      ),
    );
    expect(early).toEqual([]);
  });
});

describe("Design-system styling exception register", () => {
  it("is a shrink-only, exhaustive inventory of CSS Module compatibility exceptions", () => {
    const register = exceptionRegister();
    const registered = registeredExceptions(register);
    const actual = new Map<string, Omit<StylingException, "source">>();

    for (const path of cssModulePaths(appDirectory)) {
      const details = exceptionDetails(
        readFileSync(path, "utf8"),
        register.canonicalLocalClassPrefix,
      );
      if (details.globalSelectors.length > 0 || details.unprefixedLocalClasses.length > 0) {
        // The register names repository paths with `/` on every host (#4068).
        actual.set(relative(repositoryRoot, path).split(sep).join("/"), details);
      }
    }

    expect(register.schemaVersion).toBe(2);
    expect(register.canonicalLocalClassPrefix).toBe("cmp");
    expect(new Set(register.exceptions.map((entry) => entry.source)).size).toBe(
      register.exceptions.length,
    );
    expect(register.exceptions).toHaveLength(EXPECTED_COMPATIBILITY_EXCEPTION_SOURCES);
    expect([...registered.keys()].sort()).toStrictEqual([...actual.keys()].sort());
    for (const [source, details] of actual) {
      expect(registered.get(source)).toStrictEqual(details);
    }
  });

  it("keeps the documented WorkspaceSelection and Coding Workbench exceptions bounded", () => {
    const workbench = readFileSync(
      resolve(
        appDirectory,
        "components/desktop/widgets/coding-workbench/CodingWorkbenchWindow.module.css",
      ),
      "utf8",
    );
    const selection = readFileSync(
      resolve(appDirectory, "components/desktop/WorkspaceSelection.module.css"),
      "utf8",
    );

    expect(localClassNames(selection)).toStrictEqual(
      new Set(["marquee", "workspaceWindow", "selectionRing", "cmpWorkspaceSurface"]),
    );
    expect(selection).toContain('.workspaceWindow:focus-visible:not([data-selected="true"])');
    expect(selection).toContain('.workspaceWindow.workspaceWindow[data-selected="true"]');
    expect(selection).toContain("box-shadow: 0 0 0 2px var(--accent);");
    expect(selection).not.toContain(".selectionRing::after");
    expect(workbench).toContain(":global(.window):has(.shell)");
    expect(exceptionDetails(workbench, "cmp").globalSelectors).toContain(".window");
  });

  it("detects local classes in combinator positions without treating global selectors as local", () => {
    expect(localClassNames(".cmpCard .legacyIcon > .cmpBadge { color: red; }")).toStrictEqual(
      new Set(["cmpCard", "legacyIcon", "cmpBadge"]),
    );
    expect(
      localClassNames(":global(.thirdParty .legacyIcon) .cmpCard { color: red; }"),
    ).toStrictEqual(new Set(["cmpCard"]));
  });

  it("checks selectors without treating composition filenames as local classes", () => {
    expect(
      localClassNames(
        '.cmpScope { composes: base from "./Shared.module.css"; } .legacyButton { color: red; }',
      ),
    ).toStrictEqual(new Set(["cmpScope", "legacyButton"]));
  });

  it("detects added selectors in an already registered exception source", () => {
    const baseline = exceptionDetails(".legacyCard :global(.vendor) { color: red; }", "cmp");
    const expanded = exceptionDetails(
      ".legacyCard .legacyBadge :global(.vendor .nested) { color: red; }",
      "cmp",
    );

    expect(baseline).toStrictEqual({
      globalSelectors: [".vendor"],
      unprefixedLocalClasses: ["legacyCard"],
    });
    expect(expanded).toStrictEqual({
      globalSelectors: [".vendor .nested"],
      unprefixedLocalClasses: ["legacyBadge", "legacyCard"],
    });
    expect(expanded).not.toStrictEqual(baseline);
  });

  it("does not permit new bare native-control rules in the global stylesheet", () => {
    const globalCssPath = resolve(appDirectory, "globals.css");
    // A CRLF checkout (core.autocrlf on Windows) must not change what the rule sees (#4068).
    const globalCss = readStylesheet(globalCssPath).replaceAll("\r\n", "\n");
    const bareNativeRules = Array.from(
      globalCss.matchAll(
        /^(button|input|select|textarea|fieldset|label|summary|details|progress|dialog)\s*\{/gmu,
      ),
      (match) => match[1]!,
    );

    expect(bareNativeRules).toStrictEqual(["button"]);
    expect(globalCss).toContain(':root[data-input-modality="pointer"]\n  :where(\n    button,');
  });
});
