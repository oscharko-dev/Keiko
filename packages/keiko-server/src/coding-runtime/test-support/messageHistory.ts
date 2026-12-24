// An ordinary local message history for Coding recall tests (#4841): what a person who works in
// English and German writes over a few weeks of development chats. Recall weighs a word by how
// many of these messages state it, so the history is generic on purpose and never shaped after one
// test's question.
import type { MemoryWordBackground } from "@oscharko-dev/keiko-memory-retrieval";

export const ORDINARY_MESSAGE_HISTORY: readonly string[] = [
  "Can you look at the failing test in the login form and tell me what is wrong? It started after the last merge.",
  "The build is red again. I think the new lint rule is the cause, but I am not sure.",
  "Please write a short summary of this pull request for the team and keep it under ten lines.",
  "What is the difference between a map and a set here, and which one should I use?",
  "Thanks, that fixed it. Next step is the release notes, then we tag the version.",
  "Can you explain how the cache works in this service and when it is cleared?",
  "I need a function that parses the date from the header and returns null if it is missing.",
  "Why does the server return a 500 when the body is empty? It should be a 400.",
  "Let us rename the variable so the intent is clear, and update the callers too.",
  "Is there a way to run only the tests for this package? The full suite takes too long.",
  "The new endpoint should return the list sorted by name, and it should support paging.",
  "Could you review my changes and point out anything risky before I open the PR?",
  "This query is slow on large tables. How can we speed it up without a new index?",
  "Add a test for the case where the input is missing, and one where it is too long.",
  "I want to move this helper into the shared module so both apps can use it.",
  "What does this error message mean, and where does it come from?",
  "The dialog closes too early when I press the button. It looks like a focus problem.",
  "Please update the documentation for the new option and add an example.",
  "How should we handle the timeout in the retry loop? Right now it waits forever.",
  "Write a migration that adds the column with a default value and backfills old rows.",
  "The chart does not show the last day of the month. Probably an off-by-one somewhere.",
  "Can we split this file into two smaller ones? It is hard to read and review.",
  "I am not sure this is the right approach. What do you think, and what would you change?",
  "Show me how to mock the clock in this test so it does not depend on the real time.",
  "The deployment failed in staging last night and nobody noticed until this morning.",
  "Make the error message friendlier for the user and tell them what to do next.",
  "Where is the configuration for the proxy defined, and who reads it at startup?",
  "This component renders twice on every click. Can you find out why?",
  "Let us keep the old behaviour behind a flag for now and remove it next month.",
  "Summarize the meeting notes and list the open questions with an owner for each.",
  "How do I read the logs for this request? I only have the correlation id.",
  "The import order is wrong in a few files, please fix it and run the formatter.",
  "We should add a check so the value is never negative, and log when it happens.",
  "Please translate this paragraph into English for the README and keep the tone simple.",
  "The search returns too many results. Can we rank them better and show fewer?",
  "Which version of the library does the backend use? The frontend uses a newer one.",
  "The script uses the wrong path on Windows, can you make it work on both systems?",
  "I like this solution, but the function is too long now. Can you split it up?",
  "Add a loading state to the table and disable the buttons while it loads.",
  "Check whether the job still runs after the upgrade and compare the timings.",
  "What happens when two users save the same record at the same time?",
  "The tooltip covers the input field on small screens. Move it above the field.",
  "Please clean up the unused imports and the dead code in this folder.",
  "Kannst du dir den fehlgeschlagenen Test ansehen und sagen, was falsch ist? Er ist seit gestern rot.",
  "Der Build ist wieder rot. Ich glaube, es liegt an der neuen Regel, aber sicher bin ich nicht.",
  "Bitte schreib eine kurze Zusammenfassung für das Team und halte sie knapp.",
  "Was ist der Unterschied zwischen den beiden Varianten, und welche sollen wir nehmen?",
  "Danke, das hat funktioniert. Jetzt kommen die Release Notes und dann das Tag.",
  "Wie funktioniert der Cache in diesem Dienst, und wann wird er geleert?",
  "Ich brauche eine Funktion, die das Datum aus dem Kopf liest und bei Fehlen null zurückgibt.",
  "Warum liefert der Server einen Fehler, wenn die Anfrage leer ist? Das sollte ein 400 sein.",
  "Lass uns die Variable umbenennen, damit die Absicht klar ist, und die Aufrufer anpassen.",
  "Gibt es eine Möglichkeit, nur die Tests für dieses Paket laufen zu lassen? Die ganze Suite dauert zu lange.",
  "Die Liste soll nach dem Namen sortiert sein und seitenweise geladen werden.",
  "Kannst du meine Änderungen prüfen und sagen, was riskant ist, bevor ich den PR öffne?",
  "Die Abfrage ist bei großen Tabellen langsam. Wie geht das schneller, ohne neuen Index?",
  "Füge einen Test für den Fall hinzu, dass die Eingabe fehlt, und einen für zu lange Eingaben.",
  "Ich möchte die Hilfsfunktion in das gemeinsame Modul verschieben, damit beide Apps sie nutzen.",
  "Was bedeutet diese Fehlermeldung, und woher kommt sie?",
  "Der Dialog schließt sich zu früh, wenn ich auf die Schaltfläche drücke. Sieht nach einem Fokusproblem aus.",
  "Bitte aktualisiere die Dokumentation für die neue Option und ergänze ein Beispiel.",
  "Wie sollen wir mit dem Timeout in der Schleife umgehen? Im Moment wartet sie ewig.",
  "Das Diagramm zeigt den letzten Tag des Monats nicht an. Vermutlich ein Fehler um eins.",
  "Können wir die Datei in zwei kleinere aufteilen? Sie ist schwer zu lesen.",
  "Ich bin nicht sicher, ob das der richtige Weg ist. Was meinst du, und was würdest du ändern?",
  "Die Auslieferung ist gestern Abend in der Testumgebung fehlgeschlagen, und keiner hat es gemerkt.",
  "Mach die Fehlermeldung für die Nutzer freundlicher und sag ihnen, was sie tun können.",
  "Wo ist die Konfiguration für den Proxy definiert, und wer liest sie beim Start?",
  "Die Komponente wird bei jedem Klick zweimal gerendert. Findest du heraus, warum?",
  "Fass die Notizen aus dem Termin zusammen und liste die offenen Fragen mit Verantwortlichen auf.",
  "Wie lese ich die Logs für diese Anfrage? Ich habe nur die Korrelations-ID.",
  "Wir sollten prüfen, dass der Wert nie negativ ist, und es protokollieren, wenn es passiert.",
  "Die Suche liefert zu viele Treffer. Können wir sie besser sortieren und weniger zeigen?",
  "Welche Version der Bibliothek nutzt das Backend? Das Frontend nutzt eine neuere.",
  "Das Skript nimmt unter Windows den falschen Pfad. Kannst du es auf beiden Systemen lauffähig machen?",
  "Prüfe, ob der Job nach dem Upgrade noch läuft, und vergleiche die Laufzeiten.",
  "Was passiert, wenn zwei Nutzer denselben Datensatz gleichzeitig speichern?",
  "Bitte räum die ungenutzten Importe und den toten Code in diesem Ordner auf.",
];

/**
 * The counts Coding recall reads from a message history, as the store's word index gives them: words
 * case folded with accents kept. Only counts, never a message.
 */
export function messageWordBackground(
  messages: readonly string[] = ORDINARY_MESSAGE_HISTORY,
): MemoryWordBackground {
  const documents = messages.map(
    (message) =>
      new Set(
        message
          .normalize("NFC")
          .toLocaleLowerCase("und")
          .split(/[^\p{L}\p{N}\p{M}]+/u),
      ),
  );
  return {
    documentCount: documents.length,
    documentsStating: (word: string): number =>
      documents.filter((document) => document.has(word)).length,
  };
}

/** The background read by a recall that sees no message history yet. */
export function emptyWordBackground(): MemoryWordBackground {
  return messageWordBackground([]);
}
