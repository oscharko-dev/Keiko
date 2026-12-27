// Why a Knowledge Pod with nothing but unreadable files cannot answer (#4757): the message names
// each file and the reason, in the language of the question.

import type { KnowledgeCapsule } from "@oscharko-dev/keiko-contracts";
import { shouldUseGermanForSystemAnswer } from "@oscharko-dev/keiko-contracts/runtime/no-evidence-answer";
import {
  QualityIntelligenceHandoff,
  type KnowledgeStore,
} from "@oscharko-dev/keiko-local-knowledge";

type UnreadableReason = QualityIntelligenceHandoff.UnreadableDocumentReason;

const INTRODUCTION = {
  de: "Dieser Knowledge Pod kann noch nicht antworten, weil Dateien nicht gelesen werden konnten.",
  en: "This Knowledge Pod cannot answer yet, because files could not be read.",
} as const;

const EXPLANATIONS: Readonly<Record<"de" | "en", Readonly<Record<UnreadableReason, string>>>> = {
  de: {
    "encrypted-document": "Die Datei ist geschützt oder in einem alten Office-Format gespeichert.",
    "malformed-document": "Die Datei ist beschädigt.",
    "no-text-layer": "Die Datei enthält nur Bilder oder gescannte Seiten, keinen lesbaren Text.",
    "size-exceeded": "Die Datei ist zu groß.",
  },
  en: {
    "encrypted-document": "The file is protected or in an old Office format.",
    "malformed-document": "The file is damaged.",
    "no-text-layer": "The file holds only images or scanned pages, no readable text.",
    "size-exceeded": "The file is too large.",
  },
};

/** The message for Pods in the error state; undefined when no file is the cause. */
export function unreadableDocumentsMessage(
  store: KnowledgeStore,
  capsules: readonly KnowledgeCapsule[],
  question: string,
): string | undefined {
  const failed = capsules.filter((capsule) => capsule.lifecycleState === "error");
  const documents = QualityIntelligenceHandoff.listUnreadableScopeDocuments(
    store,
    failed.map((capsule) => capsule.id),
  );
  if (documents.length === 0) return undefined;
  const language = shouldUseGermanForSystemAnswer(question) ? "de" : "en";
  const lines = documents.map(
    ({ displayName, reason }) => `- ${displayName}: ${EXPLANATIONS[language][reason]}`,
  );
  return [INTRODUCTION[language], "", ...lines].join("\n");
}
