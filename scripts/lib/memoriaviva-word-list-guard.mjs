// MemoriaViva reads no language through rules (#4205 decision 33, AGENTS.md owner decisions): what a
// person means, what is worth remembering and how two facts relate are the model's to understand;
// code validates only structure, verbatim evidence and secrets. This guard finds the matcher data a
// word rule needs — a regular expression, a list or set of words, a whitespace-split word string —
// and reports every MemoriaViva source file whose matcher data holds common words of a natural
// language. Prompts, error messages and SQL are not matcher data and are not read.
//
// The probe words are the guard's own instrument, not a rule of the product: a file whose matchers
// name two or more of them reads a language. Linear in the source size; no backtracking pattern.
// Its limit: a list of content words only ("memory", "user") holds no probe word and is left to
// review, since syntax cannot tell it from a closed vocabulary such as ["new", "same", "update"].

import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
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

const REGEX_LITERAL_RE = /(?<![\w)\]"'`])\/((?:[^/\\\n]|\\.)+)\/[dgimsuyv]*/gu;
const ARRAY_START_RE = /[=(,:]\s*\[/gu;
const MAX_ARRAY_CHARS = 20_000;
const QUOTED_RE = /"([^"\\\n]*)"|String\.raw`([^`]*)`/gu;
const SPLIT_TEMPLATE_RE = /`([^`$]*)`\s*(?:\.trim\(\)\s*)?\.split\(/gu;
const SPLIT_STRING_RE = /"([^"\\\n]*)"\s*\.split\(/gu;
// Words, or a pattern of words: letters with regular-expression syntax, never a kebab-case or
// numbered identifier of a closed vocabulary.
const WORDS_ONLY_RE = /^[\p{L}' ()?:[\]{}|\\s+*.^$]+$/u;
const NON_LETTERS_RE = /[^\p{L}]+/u;
const LINE_COMMENT_RE = /^[ \t]*\/\/[^\n]*$/gmu;
const BLOCK_COMMENT_RE = /\/\*[\s\S]*?\*\//gu;

// The text of each array literal, found by depth with strings and templates skipped, so a pattern
// holding a character class ("e[nmrs]") stays inside its array.
function arrayBodies(code) {
  const bodies = [];
  for (const start of code.matchAll(ARRAY_START_RE)) {
    const open = start.index + start[0].length - 1;
    const end = closingBracket(code, open);
    if (end !== -1) bodies.push(code.slice(open + 1, end));
  }
  return bodies;
}

const QUOTES = new Set(['"', "'", "`"]);
const BRACKET_DEPTH = new Map([
  ["[", 1],
  ["]", -1],
]);

// The scan state after one character: the open quote ("" outside a string) and whether the next
// character is escaped.
function scanStep(state, character) {
  if (state.escaped) return { quote: state.quote, escaped: false };
  if (state.quote === "") return { quote: QUOTES.has(character) ? character : "", escaped: false };
  if (character === "\\") return { quote: state.quote, escaped: true };
  return { quote: character === state.quote ? "" : state.quote, escaped: false };
}

function closingBracket(code, open) {
  let depth = 0;
  let state = { quote: "", escaped: false };
  const limit = Math.min(code.length, open + MAX_ARRAY_CHARS);
  for (let index = open; index < limit; index += 1) {
    const character = code[index];
    const inCode = state.quote === "";
    state = scanStep(state, character);
    if (!inCode || state.quote !== "") continue;
    depth += BRACKET_DEPTH.get(character) ?? 0;
    if (character === "]" && depth === 0) return index;
  }
  return -1;
}

function matcherData(source) {
  const code = source.replace(BLOCK_COMMENT_RE, "").replace(LINE_COMMENT_RE, "");
  const pieces = [];
  for (const match of code.matchAll(REGEX_LITERAL_RE)) pieces.push(match[1]);
  for (const body of arrayBodies(code)) {
    const items = [...body.matchAll(QUOTED_RE)].map((item) => item[1] ?? item[2] ?? "");
    if (items.length >= 2 && items.every((item) => WORDS_ONLY_RE.test(item))) {
      pieces.push(items.join(" "));
    }
  }
  for (const match of code.matchAll(SPLIT_TEMPLATE_RE)) pieces.push(match[1]);
  for (const match of code.matchAll(SPLIT_STRING_RE)) pieces.push(match[1]);
  return pieces;
}

/** The probe words a source's matcher data names, sorted. */
export function wordsReadBy(source) {
  const found = new Set();
  for (const piece of matcherData(source)) {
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
    .filter((name) => name.endsWith(".ts") && !name.includes(".test.") && accept(name))
    .map((name) => join(directory, name));
}

/** Every MemoriaViva source file: the memory packages, the server's memory modules, the contracts. */
export function memoriaVivaSourceFiles(repoRoot) {
  const packages = join(repoRoot, "packages");
  const files = [];
  for (const name of readdirSync(packages)) {
    if (name.startsWith("keiko-memory-")) {
      files.push(...sourceFiles(join(packages, name, "src"), () => true));
    }
  }
  files.push(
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
    .map((file) => ({ file, words: wordsReadBy(readFileSync(join(repoRoot, file), "utf8")) }))
    .filter((finding) => finding.words.length >= MIN_PROBE_WORDS);
}
