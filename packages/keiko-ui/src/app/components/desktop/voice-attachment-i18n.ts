import type { Locale } from "@/lib/i18n";
import { MAX_DOCUMENT_CONTEXT_ENTRIES } from "./hooks/attachment-limits";

const MESSAGES = {
  en: {
    staged: "Keep up to {limit} files or your next spoken question will go without them.",
    omitted:
      "Your spoken question was sent without attachments because more than {limit} files were selected. Try again with up to {limit}.",
  },
  de: {
    staged:
      "Wähle höchstens {limit} Dateien aus, sonst wird deine nächste gesprochene Frage ohne Anhänge gesendet.",
    omitted:
      "Deine gesprochene Frage wurde ohne Anhänge gesendet, weil mehr als {limit} Dateien ausgewählt waren. Versuche es erneut mit höchstens {limit} Dateien.",
  },
} as const;

export function voiceAttachmentNotice(locale: Locale, phase: "staged" | "omitted"): string {
  return MESSAGES[locale][phase].replaceAll("{limit}", String(MAX_DOCUMENT_CONTEXT_ENTRIES));
}
