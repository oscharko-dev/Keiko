// Rebuild the audit in memory, without writing to the product or its historical indexes.
import process from "node:process";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import postcss from "postcss";
import ts from "typescript";

const root = import.meta.dirname;
const revision = "6d0c959fa16d2d362bb8a5b116bd472e611e072e";
const current = process.argv.includes("--working-tree");
/** @type {{ resolveHostExecutable(command: string): string }} */
const host = await import(
  new globalThis.URL("../scripts/lib/host-executable.mjs", import.meta.url).href
);
// Resolve git once to a trusted absolute path instead of searching PATH on every call.
const git = host.resolveHostExecutable("git");
/** @param {string} path */
function original(path) {
  return execFileSync(git, ["show", revision + ":" + path], {
    cwd: join(root, ".."),
    encoding: "utf8",
  });
}
// Files added to a manifest after the audit revision have no snapshot yet; --working-tree reads them.
const audited = new Set(
  execFileSync(git, ["ls-tree", "-r", "--name-only", revision, "--", "packages"], {
    encoding: "utf8",
    cwd: join(root, ".."),
    maxBuffer: 64 * 1024 * 1024,
  }).split("\n"),
);
const selectors = new Set();
const properties = new Set();
const sheets = execFileSync(git, ["ls-tree", "--name-only", revision + ":design-system"], {
  encoding: "utf8",
  cwd: join(root, ".."),
});
for (const name of sheets.split("\n").filter((file) => file.endsWith(".css"))) {
  const css = postcss.parse(original("design-system/" + name));
  css.walkDecls((decl) => {
    if (decl.prop.startsWith("--")) properties.add(decl.prop);
  });
  css.walkRules((rule) => {
    for (const selector of rule.selectors) selectors.add(selector);
  });
}

/** @param {string} value */
function compact(value) {
  return value.replaceAll(/\s+/gu, " ").trim();
}

/** @param {string} source */
function styles(source, offset = 0) {
  /** @type {string[]} */
  const lines = [];
  postcss.parse(source).walkRules((rule) => {
    const matched = rule.selectors.every((selector) => selectors.has(selector));
    /** @type {string[]} */
    const literals = [];
    rule.each((node) => {
      if (node.type !== "decl") return;
      const value = compact(node.value);
      const colour = /#[\da-f]{3,8}\b|\b(?:oklch|rgba?|hsla?|color-mix)\(/iu.test(value);
      const unit = /\d(?:px|r?em|ms|s|pt)\b/iu.test(value);
      if (colour || unit) literals.push(node.prop + "=" + value);
    });
    const kind = matched ? " shared " : " local ";
    const values = literals.length ? "  | " + literals.join(" · ") : "";
    lines.push((rule.source?.start?.line ?? 1) + offset + kind + compact(rule.selector) + values);
  });
  return lines;
}

/** @param {ts.Node} node */
function componentName(node) {
  if (ts.isFunctionDeclaration(node) && node.name && /^[A-Z]/u.test(node.name.text))
    return node.name.text;
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name) || !node.initializer) return;
  if (
    /^[A-Z][a-z]/u.test(node.name.text) &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  )
    return node.name.text;
}

/** @param {ts.JsxAttribute} node */
function inlineStyle(node) {
  const init = node.initializer;
  const value = init && ts.isJsxExpression(init) && init.expression;
  if (!value || !ts.isObjectLiteralExpression(value)) return compact(node.getText()).slice(6, 98);
  return value.properties.map((prop) => prop.name?.getText() ?? "…spread").join(" ");
}

/** @param {string} file @param {string} source */
function components(file, source) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const names = new Set();
  /** @type {string[]} */
  const lines = [];
  /** @param {ts.Node} node
   * @param {number} line */
  function generatedStyles(node, line) {
    if (ts.isTemplateExpression(node) && node.getText().includes(".keiko-debug-")) {
      const css = node.getText().slice(1, -1).replaceAll("${root}", ":scope");
      lines.push(...styles(css, line - 1));
    }
    if (
      ts.isPropertyAssignment(node) &&
      file.endsWith("/codingWorkbenchDiagram.ts") &&
      ["theme", "look", "layout"].includes(node.name.getText())
    )
      lines.push(line + " diagram " + compact(node.getText()));
    if (
      file.endsWith("/pdf-citation-preview-session.ts") &&
      ts.isVariableDeclaration(node) &&
      node.name.getText().startsWith("BACK_TO_CHAT_HIGHLIGHT")
    )
      lines.push(line + " return " + compact(node.getText()));
  }
  /** @param {ts.Node} node */
  function visit(node) {
    const line = tree.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    generatedStyles(node, line);
    const name = componentName(node);
    if (name) names.add(name);
    if (ts.isJsxAttribute(node) && node.name.getText() === "style")
      lines.push(line + " style " + inlineStyle(node));
    if (ts.isVariableDeclaration(node) && node.type?.getText().includes("CSSProperties"))
      lines.push(line + " style object " + node.name.getText());
    if (ts.isPropertyAccessExpression(node) && node.expression.getText().endsWith(".style"))
      lines.push(line + " DOM " + node.name.getText());
    ts.forEachChild(node, visit);
  }
  visit(tree);
  if (names.size) lines.unshift("components " + [...names].join(" "));
  return lines;
}

/** @param {string} file */
function entry(file) {
  const source = current ? readFileSync(join(root, "..", file), "utf8") : original(file);
  const lines = file.endsWith(".css") ? styles(source) : components(file, source);
  const local = new Set();
  for (const match of source.matchAll(/var\((--[\w-]+)/gu)) {
    if (!properties.has(match[1])) local.add(match[1]);
  }
  if (local.size) lines.push("outside base sheets " + [...local].join(" "));
  return lines.length ? file + "\n" + lines.join("\n") : "";
}

for (const name of readdirSync(join(root, "surfaces")).filter((file) => file.endsWith(".md"))) {
  const area = name.slice(0, -3);
  const manifest = readFileSync(join(root, "surfaces", name), "utf8");
  const files = Array.from(
    manifest.matchAll(/\]\(\.\.\/\.\.\/(packages\/[\w.[\]/-]+)\)/gu),
    (match) => match[1],
  );
  if (!files.length || files.some((path) => path.includes("..")))
    throw new Error("Invalid manifest " + name);
  const indexed = current ? files : files.filter((path) => audited.has(path));
  const entries = indexed.map(entry).filter(Boolean);
  const header =
    "Source index · " +
    revision.slice(0, 9) +
    " · " +
    area +
    "\nKey and migration rules in ../AUDIT.md\n\n";
  const expected = readFileSync(join(root, "inventory", area + ".txt"), "utf8");
  const matches = expected === header + entries.join("\n\n") + "\n";
  if (!matches) process.exitCode = 1;
  process.stdout.write(
    area +
      (matches ? " matches" : " changed") +
      " (" +
      indexed.length +
      " files" +
      (indexed.length < files.length
        ? ", " + (files.length - indexed.length) + " added since"
        : "") +
      ")\n",
  );
}
