import type { Locale } from "@/lib/i18n";
import { MAX_DOCUMENT_CONTEXT_ENTRIES } from "./hooks/attachment-limits";

const VOICE_ATTACHMENT_EN_MESSAGES = {
  reading: "Each file goes with your next spoken turn once Keiko has read it.",
  staged: "Keep up to {limit} files or your next spoken question will go without them.",
  omitted:
    "Your spoken question was sent without attachments because more than {limit} files were selected. Try again with up to {limit}.",
} as const;

const VOICE_ATTACHMENT_DE_MESSAGES = {
  reading:
    "Jede Datei geht mit deinem nächsten gesprochenen Beitrag mit, sobald Keiko sie gelesen hat.",
  staged:
    "Wähle höchstens {limit} Dateien aus, sonst wird deine nächste gesprochene Frage ohne Anhänge gesendet.",
  omitted:
    "Deine gesprochene Frage wurde ohne Anhänge gesendet, weil mehr als {limit} Dateien ausgewählt waren. Versuche es erneut mit höchstens {limit} Dateien.",
} as const;

const MESSAGES = {
  en: VOICE_ATTACHMENT_EN_MESSAGES,
  de: VOICE_ATTACHMENT_DE_MESSAGES,
} as const;

export function voiceAttachmentNotice(
  locale: Locale,
  phase: "reading" | "staged" | "omitted",
): string {
  return MESSAGES[locale][phase].replaceAll("{limit}", String(MAX_DOCUMENT_CONTEXT_ENTRIES));
}
