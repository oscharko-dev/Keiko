import type {
  AskHumanKind,
  AskHumanLanguage,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";

const en = {
  title: "Ask Human",
  needsYou: "The model needs information you can retrieve",
  why: "Why it is needed",
  reference: "Where to look",
  asker: "Asking client",
  answer: "Paste the information",
  material: "Add another piece of text",
  materialTitle: "Title (optional)",
  materialText: "Additional text",
  credentials: "Keep passwords, keys and tokens out of your answer.",
  send: "Send information",
  decline: "Refuse",
  stop: "Stop asking in this run",
  closed: "No open request.",
  sent: "Information sent.",
  refused: "Information refused.",
  stopped: "This run will ask for no more information.",
  invalid: "Check the information you entered and try again.",
  invalidMaterial:
    "Paste a shorter piece of plain text or simplify its optional title, then try again.",
  oversized: "Use a shorter piece of text and try again.",
  usedLink: "Open a fresh link from the Ask Human list in your terminal.",
  failed:
    "Ask Human could not complete the request. Check the local Activity Log before trying again.",
  kinds: {
    needs_internet: "Information from the internet",
    needs_source: "Information from a source",
  } satisfies Record<AskHumanKind, string>,
};

const de: typeof en = {
  title: "Ask Human",
  needsYou: "Das Modell braucht Informationen, die Sie beschaffen können",
  why: "Warum die Information nötig ist",
  reference: "Wo Sie suchen können",
  asker: "Fragender Client",
  answer: "Information einfügen",
  material: "Weiteren Text hinzufügen",
  materialTitle: "Titel (optional)",
  materialText: "Zusätzlicher Text",
  credentials: "Geben Sie keine Passwörter, Schlüssel oder Tokens ein.",
  send: "Information senden",
  decline: "Verweigern",
  stop: "In diesem Lauf nicht mehr fragen",
  closed: "Keine offene Anfrage.",
  sent: "Information gesendet.",
  refused: "Information verweigert.",
  stopped: "In diesem Lauf werden keine weiteren Informationen angefragt.",
  invalid: "Prüfen Sie Ihre Eingabe und versuchen Sie es erneut.",
  invalidMaterial:
    "Fügen Sie kürzeren Klartext ein oder vereinfachen Sie den optionalen Titel und versuchen Sie es erneut.",
  oversized: "Kürzen Sie den Text und versuchen Sie es erneut.",
  usedLink: "Öffnen Sie einen neuen Link aus der Ask-Human-Liste im Terminal.",
  failed:
    "Ask Human konnte die Anfrage nicht abschließen. Prüfen Sie vor dem nächsten Versuch das lokale Activity Log.",
  kinds: {
    needs_internet: "Information aus dem Internet",
    needs_source: "Information aus einer Quelle",
  },
};

export const copy = { en, de } satisfies Record<AskHumanLanguage, typeof en>;
