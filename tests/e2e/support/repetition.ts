import type { TestInfo } from "@playwright/test";

// Memory outlives a test: a repeated run on the same server (the stability lane's --repeat-each)
// finds what its earlier repetitions stored, an existing fact is not captured again, and a forgotten
// one stays forgotten. A test that captures a fact therefore states its own per repetition, so every
// assertion still sees only what this run produced. The tag has a fixed length of lowercase letters,
// so it reads as part of a word and no repetition's tag is part of another's.
export function repetitionTag(info: Pick<TestInfo, "repeatEachIndex" | "retry">): string {
  const letter = (value: number): string => String.fromCodePoint(97 + (value % 26));
  const repeat = info.repeatEachIndex;
  return `${letter(Math.floor(repeat / 26))}${letter(repeat)}${letter(info.retry)}`;
}
