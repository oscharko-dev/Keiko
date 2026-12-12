import type { HelpFigureLocale } from "../../../packages/keiko-ui/src/app/components/desktop/help/helpFigures.js";

/**
 * Everything a person would have typed or received, per guide language. It is invented for the
 * screenshots: no real names, paths, endpoints or credentials (#4652).
 */
export interface FixtureContent {
  readonly question: string;
  readonly answer: string;
  readonly chatTitles: readonly [string, string, string, string];
  readonly codingTitles: readonly [string, string, string];
  /** What MemoriaViva lists first: the facts Keiko takes into a chat. The first one is pinned. */
  readonly profile: readonly [string, string];
  readonly memories: readonly [string, string, string];
  readonly requirements: string;
  readonly rawPrompt: string;
  readonly commitSummary: string;
  readonly podName: string;
  readonly podDescription: string;
}

export const FIXTURE_CONTENT: Readonly<Record<HelpFigureLocale, FixtureContent>> = {
  en: {
    question: "Which file calculates the shipping costs?",
    answer:
      "The shipping costs are calculated in `src/shipping.ts`.\n\n" +
      "- Orders of 50 euros or more ship for free.\n" +
      "- All other orders cost 4.90 euros.\n\n" +
      "The cart calls this function before it shows the total.",
    chatTitles: [
      "Shipping costs in the demo shop",
      "Summary of the release notes",
      "Ideas for the checkout page",
      "Questions about the cart tests",
    ],
    codingTitles: [
      "Add free shipping from 50 euros",
      "Cover the cart total with tests",
      "Rename the checkout module",
    ],
    profile: ["Prefers short answers with an example.", "Works on the demo shop."],
    memories: [
      "Write commit messages in English and keep them short.",
      "The demo shop ships orders of 50 euros or more for free.",
      "Run the unit tests before every commit.",
    ],
    requirements:
      "A customer can add an article to the cart.\n" +
      "The cart shows the total including shipping costs.\n" +
      "Orders of 50 euros or more ship for free.",
    rawPrompt: "Write a short note that explains our new shipping costs to customers.",
    commitSummary: "Ship orders of 50 euros or more for free",
    podName: "Shop handbook",
    podDescription: "Rules and processes of the demo shop",
  },
  de: {
    question: "In welcher Datei werden die Versandkosten berechnet?",
    answer:
      "Die Versandkosten werden in `src/shipping.ts` berechnet.\n\n" +
      "- Bestellungen ab 50 Euro sind versandkostenfrei.\n" +
      "- Alle anderen Bestellungen kosten 4,90 Euro.\n\n" +
      "Der Warenkorb ruft diese Funktion auf, bevor er die Summe anzeigt.",
    chatTitles: [
      "Versandkosten im Demo-Shop",
      "Zusammenfassung der Versionshinweise",
      "Ideen für die Bestellseite",
      "Fragen zu den Warenkorb-Tests",
    ],
    codingTitles: [
      "Versandkostenfrei ab 50 Euro",
      "Warenkorb-Summe mit Tests absichern",
      "Bestellmodul umbenennen",
    ],
    profile: ["Bevorzugt kurze Antworten mit einem Beispiel.", "Arbeitet am Demo-Shop."],
    memories: [
      "Commit-Nachrichten auf Englisch und kurz schreiben.",
      "Der Demo-Shop liefert ab 50 Euro versandkostenfrei.",
      "Vor jedem Commit die Unit-Tests ausführen.",
    ],
    requirements:
      "Ein Kunde kann einen Artikel in den Warenkorb legen.\n" +
      "Der Warenkorb zeigt die Summe einschließlich Versandkosten.\n" +
      "Bestellungen ab 50 Euro sind versandkostenfrei.",
    rawPrompt: "Schreibe einen kurzen Hinweis, der Kunden die neuen Versandkosten erklärt.",
    commitSummary: "Ab 50 Euro versandkostenfrei liefern",
    podName: "Shop-Handbuch",
    podDescription: "Regeln und Abläufe des Demo-Shops",
  },
};
