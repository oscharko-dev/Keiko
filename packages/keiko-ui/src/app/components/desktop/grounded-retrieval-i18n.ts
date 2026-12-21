import type { Locale } from "@/lib/i18n";

const GROUNDED_RETRIEVAL_EN_MESSAGES = {
  one: "{names} needs to be processed again with the current search model before it can answer.",
  many: "{names} need to be processed again with the current search model before they can answer.",
  oneOmitted: "One more Knowledge Pod needs to be processed again.",
  manyOmitted: "{count} more Knowledge Pods need to be processed again.",
  openPods: "Open Knowledge Pods",
} as const;

const GROUNDED_RETRIEVAL_DE_MESSAGES = {
  one: "{names} muss mit dem aktuellen Suchmodell neu eingelesen werden, bevor der Pod antworten kann.",
  many: "{names} müssen mit dem aktuellen Suchmodell neu eingelesen werden, bevor die Pods antworten können.",
  oneOmitted: "Ein weiterer Knowledge Pod muss neu eingelesen werden.",
  manyOmitted: "{count} weitere Knowledge Pods müssen neu eingelesen werden.",
  openPods: "Knowledge Pods öffnen",
} as const;

const REINDEX_MESSAGES = {
  en: GROUNDED_RETRIEVAL_EN_MESSAGES,
  de: GROUNDED_RETRIEVAL_DE_MESSAGES,
} as const;

export function groundedReindexNotice(locale: Locale, names: readonly string[]): string {
  const format = new Intl.ListFormat(locale);
  const template =
    names.length === 1 ? REINDEX_MESSAGES[locale].one : REINDEX_MESSAGES[locale].many;
  return template.replace("{names}", () => format.format(names));
}

export function groundedReindexAction(locale: Locale): string {
  return REINDEX_MESSAGES[locale].openPods;
}

export function groundedReindexOverflow(locale: Locale, omittedCount: number): string {
  const messages = REINDEX_MESSAGES[locale];
  if (omittedCount === 1) return messages.oneOmitted;
  return messages.manyOmitted.replace(
    "{count}",
    new Intl.NumberFormat(locale).format(omittedCount),
  );
}
