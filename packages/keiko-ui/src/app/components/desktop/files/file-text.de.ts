import type { FileTextKey } from "./file-text.en";

export const FILE_TEXT_DE: Readonly<Record<FileTextKey, string>> = {
  "list.attached": "Angefügte Dateien",
  "list.sent": "Mit dieser Nachricht gesendet",
  "card.remove": "{name} entfernen",
  "card.reading": "Wird gelesen …",
  "card.shortened": "Nur der Anfang",
  "card.shortenedHint":
    "Diese Datei ist zu lang, um sie ganz zu senden. Das Modell liest nur ihren Anfang.",
  "send.waits": "Deine Dateien werden noch gelesen. Sende gleich noch einmal.",
  "grounded.refused":
    "Chats mit Wissensquellen nehmen keine Anhänge an. Entferne den Anhang oder wechsle in einen Chat ohne Wissensquellen.",
  "grounded.dropped":
    "Deine Nachricht wurde gesendet, aber ohne die Anhänge: Chats mit Wissensquellen nehmen keine an.",
  "refused.one": "{name} wurde nicht angehängt.",
  "refused.also": "Ebenfalls nicht angehängt: {names}.",
  "refused.alsoMore": "Ebenfalls nicht angehängt: {names} und {count} weitere.",
  "picture.unnamed": "Bild",
  "picture.open": "{name} groß anzeigen",
  "picture.gone": "Vorschau nicht mehr verfügbar",
  "picture.unread": "Bild konnte nicht geladen werden",
  "picture.retry": "Erneut versuchen",
  "picture.loading": "Bild wird geladen …",
  "view.original": "Originalgröße",
  "view.fit": "Einpassen",
  "view.download": "Herunterladen",
  "view.previous": "Vorheriges Bild",
  "view.next": "Nächstes Bild",
  "view.place": "{index} von {count}",
  "view.close": "Schließen",
};
