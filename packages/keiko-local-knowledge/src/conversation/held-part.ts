// A passage is redacted on its own and then held against its redacted surroundings. A cut can split
// a credential into halves no rule recognises; only what the surroundings hold unchanged is handed
// on, the same rule the read view follows.

// How many words from `from` the text holds as one piece.
function heldUpTo(words: readonly string[], from: number, text: string): number {
  let low = from;
  let high = words.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (text.includes(words.slice(from, middle).join(""))) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * The passage itself when the redacted surroundings hold it, otherwise the longest run of its whole
 * words that they do hold. Nothing that the surroundings mask can come back.
 */
export function heldPart(passage: string, surroundings: string): string {
  if (surroundings.includes(passage)) return passage;
  const words = passage.split(/(?<=\s)/u);
  let best = "";
  let rest = passage.length;
  for (let from = 0; from < words.length && rest > best.length; from += 1) {
    const run = words.slice(from, heldUpTo(words, from, surroundings)).join("");
    if (run.length > best.length) best = run;
    rest -= words[from]?.length ?? 0;
  }
  return best;
}
