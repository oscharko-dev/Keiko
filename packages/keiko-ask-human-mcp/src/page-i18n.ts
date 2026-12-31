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
  needsYou: "Das Modell braucht Informationen, die du beschaffen kannst",
  why: "Warum die Information nötig ist",
  reference: "Wo du suchen kannst",
  asker: "Fragender Client",
  answer: "Information einfügen",
  material: "Weiteren Text hinzufügen",
  materialTitle: "Titel (optional)",
  materialText: "Zusätzlicher Text",
  credentials: "Gib keine Passwörter, Schlüssel oder Tokens ein.",
  send: "Information senden",
  decline: "Verweigern",
  stop: "In diesem Lauf nicht mehr fragen",
  closed: "Keine offene Anfrage.",
  sent: "Information gesendet.",
  refused: "Information verweigert.",
  stopped: "In diesem Lauf werden keine weiteren Informationen angefragt.",
  invalid: "Prüfe deine Eingabe und versuche es erneut.",
  invalidMaterial:
    "Füge kürzeren Klartext ein oder vereinfache den optionalen Titel und versuche es erneut.",
  oversized: "Kürze den Text und versuche es erneut.",
  usedLink: "Öffne einen neuen Link aus der Ask-Human-Liste im Terminal.",
  failed:
    "Ask Human konnte die Anfrage nicht abschließen. Prüfe vor dem nächsten Versuch das lokale Activity Log.",
  kinds: {
    needs_internet: "Information aus dem Internet",
    needs_source: "Information aus einer Quelle",
  },
};

export const copy = { en, de } satisfies Record<AskHumanLanguage, typeof en>;
