/**
 * The German words of the editor's status bar. The editor package decides which phrase a state shows
 * and owns the English ones; this table is complete by type, so a new phrase cannot stay English.
 */
import { EDITOR_STATUS_TEXT, type EditorStatusText } from "@oscharko-dev/keiko-editor";
import type { Locale } from "@/lib/i18n";
import { DE_STATUS_TEXT } from "./editor-status-bar-i18n.de";

const STATUS_TEXT: Readonly<Record<Locale, EditorStatusText>> = {
  en: EDITOR_STATUS_TEXT,
  de: DE_STATUS_TEXT,
};

export function editorStatusText(locale: Locale): EditorStatusText {
  return STATUS_TEXT[locale];
}
