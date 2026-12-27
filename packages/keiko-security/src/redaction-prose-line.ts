// A finished line of plain prose that only looks like the start of structured data: "Hinweis: …",
// a Markdown link, a bracketed remark, a checkbox. The stream may publish it at once; holding it
// froze the answer on screen until the model had finished. The caller still requires the line to
// pass redaction unchanged. Deliberately narrow: no quotes, braces, "=", block indicators or open
// brackets, so anything that could carry or introduce a value keeps waiting for the whole text.

// Words, numbers and ordinary punctuation; an apostrophe only inside a word.
const PROSE_CHARACTERS = /^(?:[\p{L}\p{M}\p{N} _.,:;!?()/+%€„“”’–—-]|(?<=\p{L})'(?=\p{L}))+$/u;
// A capitalised prose label ("Hinweis:", "Step 2:"), never a configuration key: lowercase, dotted
// and all-capital keys keep waiting.
const PROSE_LABEL = /^\p{Lu}\p{Ll}[\p{L}\p{M}\p{N} -]{0,39}:[ \t]+(?=[\p{L}\p{N}„“(])/u;
// A word that looks generated rather than written: letters and digits mixed, or very long. A later
// line may turn out to bind it as a secret, so its line waits.
const LETTER_DIGIT_RUN = /[\p{L}\p{N}]{6,}/gu;
const VERY_LONG_WORD = /[\p{L}\p{N}_+-]{41}/u;

function opaqueWord(text: string): boolean {
  const mixed = (run: string): boolean => /\p{L}/u.test(run) && /\p{N}/u.test(run);
  return VERY_LONG_WORD.test(text) || (text.match(LETTER_DIGIT_RUN) ?? []).some(mixed);
}
const CHECKBOX = /^(?:[-+*]|\d{1,3}[.)])[ \t]+\[[ xX]\][ \t]+/u;
const LINK = /^\[[^[\]\n"'{}]{0,200}\]\([\w.~:/#?&%+-]{0,500}\)/u;
const BRACKET_REMARK = /^\[[\p{L}\p{M}\p{N} .-]{1,60}\](?=[ \t])/u;
const SENTENCE = /^\p{Lu}[\p{L}\p{M}]*[ \t].*[.!?]$/u;

function prose(text: string): boolean {
  const body = text.trim();
  return body === "" || (PROSE_CHARACTERS.test(body) && !opaqueWord(body));
}

export function completedProseLine(line: string): boolean {
  if (!line.endsWith("\n")) return false;
  const body = line.trim();
  const opening = CHECKBOX.exec(body) ?? LINK.exec(body) ?? BRACKET_REMARK.exec(body);
  if (opening !== null) return prose(body.slice(opening[0].length));
  if (PROSE_LABEL.test(body)) return prose(body);
  return SENTENCE.test(body) && prose(body);
}
