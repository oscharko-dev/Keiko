// MemoriaViva reads no language through rules (#4205 decision 33, AGENTS.md owner decisions): what a
// person means, what is worth remembering and how two facts relate are the model's to understand;
// code validates only structure, verbatim evidence and secrets. This guard finds the matcher data a
// word rule needs — a regular expression, a list or set of words, a whitespace-split word string —
// and reports every MemoriaViva source file whose matcher data holds common words of a natural
// language. Prompts, error messages and SQL are not matcher data and are not read.
//
// The probe words are the guard's own instrument, not a rule of the product: a file whose matchers
// name two or more of them reads a language. The TypeScript parser separates literals from comments.
// Its limit: a list of content words only ("memory", "user") holds no probe word and is left to
// review, since syntax cannot tell it from a closed vocabulary such as ["new", "same", "update"].

import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { compareStrings } from "./compare-strings.mjs";

// Very common function words of German, English, French, Spanish and Italian.
const PROBE_WORDS = new Set(
  (
    "the and not you your with for this that what when where which who how why have has was were " +
    "will would should could before after now then from about all there here never again also " +
    "der die das und nicht ich du mir mich mein dein ist sind war wie wann warum wer was wo mit " +
    "für bitte auch noch schon kein keine nie jetzt dann vor nach über aber oder wenn weil dass " +
    "wieder früher vorher le la les et ne pas je tu est avec pour el los las y no yo es con para " +
    "il lo non sono"
  ).split(" "),
);
const MIN_PROBE_WORDS = 2;

/**
 * Files that may still read words, each with the reason and the step that removes it. Nothing else
 * may: a new entry needs an owner decision.
 */
export const WORD_RULE_ALLOWLIST = new Map([
  [
    "packages/keiko-memory-capture/src/secret-patterns.ts",
    "The secret floor (credential phrases such as a stated password) stays permanently.",
  ],
  [
    "packages/keiko-memory-capture/src/intent-explicit.ts",
    "Explicit remember and forget, until #4205 step 7 reads them through the model.",
  ],
  [
    "packages/keiko-security/src/rule-override-request.ts",
    "Capture checks rule overrides here until the model takes over in #4205 step 7.",
  ],
  [
    "packages/keiko-server/src/memory-target-resolver.ts",
    "What a forget names, part of explicit forget, until #4205 step 7.",
  ],
]);

const WORDS_ONLY_RE = /^[\p{L}' ()?:[\]{}|\\s+*.^$]+$/u;
const NON_LETTERS_RE = /[^\p{L}]+/u;

function concatParts(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  if (node.expression.name.text === "concat")
    return [node.expression.expression, ...node.arguments];
}

function literalText(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return literalText(node.expression);
  if (
    ts.isTaggedTemplateExpression(node) &&
    ts.isNoSubstitutionTemplateLiteral(node.template) &&
    node.tag.getText() === "String.raw"
  ) {
    return node.template.rawText;
  }
  return joinedText(node);
}

function joinedText(node) {
  const parts =
    ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      ? [node.left, node.right]
      : concatParts(node);
  const items = parts?.map(literalText);
  if (items?.every((item) => item !== undefined)) return items.join("");
  return undefined;
}

function listItems(node) {
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
    return listItems(node.expression);
  if (ts.isArrayLiteralExpression(node)) return node.elements;
  const parts = concatParts(node);
  if (!parts || literalText(parts[0]) !== undefined) return [];
  return parts.flatMap((part) => {
    const nested = listItems(part);
    return nested.length ? nested : [part];
  });
}

function mapKeys(node, entries) {
  if (!ts.isNewExpression(node) || node.expression.getText() !== "Map") return [];
  const keys = [];
  for (const pair of node.arguments?.flatMap(listItems) ?? []) {
    entries.add(ts.skipOuterExpressions(pair));
    const key = listItems(pair)[0];
    const word = key && literalText(key);
    if (word && WORDS_ONLY_RE.test(word)) keys.push(word);
  }
  return keys;
}

function splitText(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return;
  if (node.expression.name.text !== "split") return;
  const input = node.expression.expression;
  if (
    ts.isCallExpression(input) &&
    ts.isPropertyAccessExpression(input.expression) &&
    input.expression.name.text === "trim"
  )
    return literalText(input.expression.expression);
  return literalText(input);
}

function matcherData(source, file) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const pieces = [];
  // A map entry pairs a key with arbitrary data. Its value may be display text.
  const entries = new WeakSet();
  function visit(node) {
    if (ts.isRegularExpressionLiteral(node))
      pieces.push(node.text.slice(1, node.text.lastIndexOf("/")));
    const split = splitText(node);
    if (split !== undefined) pieces.push(split);
    const items = (entries.has(node) ? [] : listItems(node))
      .map(literalText)
      .filter((item) => item !== undefined);
    if (items.length >= 2 && items.every((item) => WORDS_ONLY_RE.test(item))) {
      pieces.push(items.join(" "));
    }
    pieces.push(...mapKeys(node, entries));
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return pieces;
}

/** The probe words a source's matcher data names, sorted. */
export function wordsReadBy(source, file = "guard.ts") {
  const found = new Set();
  for (const piece of matcherData(source, file)) {
    for (const word of piece.toLowerCase().split(NON_LETTERS_RE)) {
      if (PROBE_WORDS.has(word)) found.add(word);
    }
  }
  return [...found].sort(compareStrings);
}

export function readsLanguage(source) {
  return wordsReadBy(source).length >= MIN_PROBE_WORDS;
}

function sourceFiles(directory, accept) {
  return readdirSync(directory, { recursive: true })
    .map(String)
    .filter(
      (name) =>
        /\.tsx?$/u.test(name) && !name.includes(".test.") && accept(name.replaceAll("\\", "/")),
    )
    .map((name) => join(directory, name));
}

/** Memory packages and their server, contract, CLI, security and UI surfaces. */
export function memoriaVivaSourceFiles(repoRoot) {
  const packages = join(repoRoot, "packages");
  const files = [];
  for (const name of readdirSync(packages)) {
    if (name.startsWith("keiko-memory-")) {
      files.push(...sourceFiles(join(packages, name, "src"), () => true));
    }
  }
  files.push(
    join(packages, "keiko-cli", "src", "memory.ts"),
    ...sourceFiles(
      join(packages, "keiko-ui", "src"),
      (name) => name.startsWith("app/memoriaviva/") || /(?:^|\/)(?:use)?memory[^/]*$/iu.test(name),
    ),
    join(packages, "keiko-security", "src", "rule-override-request.ts"),
    ...sourceFiles(join(packages, "keiko-server", "src"), (name) => /^memory-[^/]*$/u.test(name)),
    ...sourceFiles(join(packages, "keiko-contracts", "src"), (name) => /^memory[^/]*$/u.test(name)),
  );
  return files.map((file) => relative(repoRoot, file).replaceAll("\\", "/")).sort(compareStrings);
}

/** The files outside the allowlist whose matchers read a language, each with the words found. */
export function wordRuleFindings(repoRoot) {
  return memoriaVivaSourceFiles(repoRoot)
    .filter((file) => !WORD_RULE_ALLOWLIST.has(file))
    .map((file) => ({ file, words: wordsReadBy(readFileSync(join(repoRoot, file), "utf8"), file) }))
    .filter((finding) => finding.words.length >= MIN_PROBE_WORDS);
}
