// How long a Knowledge Pod passage is handed to a model. Every reader gets the
// whole stored passage. Only a prompt that does not fit the model shortens passages, all to the
// same length, so short ones stay whole. No passage is cut below what a reader was given before
// passages became whole; only after that does a prompt drop its lowest-ranked passages.

import {
  plainCitationMarkers,
  type PlainCitationMarkers,
} from "@oscharko-dev/keiko-contracts/runtime/citation-markers";
import {
  composeOwnAssessment,
  splitOwnAssessment,
} from "@oscharko-dev/keiko-contracts/runtime/grounded-assessment";
import {
  isNoEvidenceAnswerText,
  shouldUseGermanForSystemAnswer,
} from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";
import { capExcerpt, type CappedExcerpt } from "@oscharko-dev/keiko-local-knowledge";

// The evidence already fits its byte budget. An ellipsis takes three UTF-8 bytes,
// so replacing only two ASCII characters can otherwise grow a fitted prompt.
export function capPromptPassage(raw: string, limit: number): CappedExcerpt {
  const cut = capExcerpt(raw, limit);
  if (!cut.shortened || Buffer.byteLength(cut.text) <= Buffer.byteLength(raw)) return cut;
  return capExcerpt(raw, limit - 1);
}

/** The shortest a grounded answer's passage is cut before the answer keeps fewer passages. */
export const ANSWER_PASSAGE_CHARS_MIN = 900;

/**
 * The longest passage length in [floor, ceiling] that `fits`; `floor` when not even that does.
 * `fits` must hold for every length below one it holds for.
 */
export function longestPassageChars(
  fits: (passageChars: number) => boolean,
  floor: number,
  ceiling: number,
): number {
  if (fits(ceiling)) return ceiling;
  let low = Math.min(floor, ceiling);
  let high = ceiling - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * A model that writes a source's name into its marker (`[1, Lastenheft]`) cited that source: the
 * marker is made plain before the repair, the reconciliation and the stored answer read it.
 */
export function plainSourceMarkers(
  content: string,
  sent: readonly { readonly marker: number; readonly label: string }[],
): PlainCitationMarkers {
  const names = new Map(
    sent.map(({ marker, label }) => [marker, [label, passagePromptLabel(label, true)]]),
  );
  return plainCitationMarkers(content, (index) => names.get(index) ?? []);
}

/** An evidence label outside the untrusted excerpt. */
export function passagePromptLabel(label: string, shortened: boolean): string {
  return shortened ? `${label} (shortened excerpt)` : label;
}

export function shortenedAnswerIsGerman(question: string, refusal: string): boolean {
  return shouldUseGermanForSystemAnswer(question) || shouldUseGermanForSystemAnswer(refusal);
}

/** Told to a model whose prompt carries shortened passages. Kept short: it takes
 * room from the passages of a small window. */
export const SHORTENED_PASSAGES_PROMPT_RULE =
  "Excerpts marked as shortened are cut short. Read the source before claiming it lacks the answer.";

/** What a person reads instead of "no evidence" when the model saw shortened passages only. It
 * stays short enough, and free of a contrast, to be read as a refusal in later turns. It names no
 * cause: a small window, a configured passage length and a full tool result all shorten. */
export function shortenedPassagesAnswer(german: boolean): string {
  return german
    ? "In den gekürzten Textstellen habe ich keine Belege gefunden. Die vollständigen Dokumente können die Antwort enthalten. Schau dort nach, wenn du mehr erfahren möchtest."
    : "I found no evidence in the shortened passages. The full documents may hold the answer. Check them for more detail.";
}

/**
 * An answer whose source-backed part is a plain refusal, with that part saying the passages were
 * shortened and the model's own assessment kept. Undefined for any other answer.
 */
export function qualifiedShortenedRefusal(content: string, german: boolean): string | undefined {
  const { grounded, assessment } = splitOwnAssessment(content);
  if (!isNoEvidenceAnswerText(grounded)) return undefined;
  return composeOwnAssessment(shortenedPassagesAnswer(german), assessment);
}
