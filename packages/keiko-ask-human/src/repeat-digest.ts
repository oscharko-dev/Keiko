// The digest that decides whether a call repeats an earlier request of the same run (ADR-0188 D5).
//
// It covers everything that changes what is being asked: the kind, the question, the reference and
// the options in their order. Normalization is NFC and whitespace only; upper and lower case are
// kept. Two calls that differ in any of these are different questions: being asked twice is better
// than getting the answer to another question.

import type { AskHumanRequestInput } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { sha256Hex } from "@oscharko-dev/keiko-security";

/** NFC, every run of whitespace as one space, trimmed. Case is kept. */
export function normalizeAskHumanText(value: string): string {
  return value.normalize("NFC").replace(/\s+/gu, " ").trim();
}

export function askHumanRepeatDigest(input: AskHumanRequestInput): string {
  return sha256Hex(
    JSON.stringify([
      "ask-human.repeat.v1",
      input.kind,
      normalizeAskHumanText(input.question),
      input.reference === undefined ? null : normalizeAskHumanText(input.reference),
      (input.options ?? []).map(normalizeAskHumanText),
    ]),
  );
}
