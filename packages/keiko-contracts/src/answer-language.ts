/**
 * The one rule for the language of a Chat answer (owner decision 2026-12-17, #4789): Keiko answers in
 * the language of the question. Every prompt that writes an answer for the person takes the rule
 * from here: plain Chat, connected files, Knowledge Pods and Chat tools. The interface language
 * decides nothing about an answer.
 */
export const ANSWER_LANGUAGE_RULE =
  "Respond in the same language as the user's question, even when earlier messages, sources, tool results or context use another one; use a different language only when the user explicitly asks for it.";
