import type {
  AskHumanKind,
  AskHumanLanguage,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";

const en = {
  heading: "Ask Human. Keep passwords, keys and tokens out of your answer.",
  kind: "Request type",
  question: "Question",
  why: "Why it is needed",
  reference: "Where to look",
  answer: "Information to send",
  kinds: {
    needs_internet: "Information from the internet",
    needs_source: "Information from a source",
  } satisfies Record<AskHumanKind, string>,
};

const de: typeof en = {
  heading: "Ask Human. Geben Sie keine Passwörter, Schlüssel oder Tokens ein.",
  kind: "Art der Anfrage",
  question: "Frage",
  why: "Warum die Information nötig ist",
  reference: "Wo Sie suchen können",
  answer: "Information zum Senden",
  kinds: {
    needs_internet: "Information aus dem Internet",
    needs_source: "Information aus einer Quelle",
  },
};

export const formCopy = { en, de } satisfies Record<AskHumanLanguage, typeof en>;
