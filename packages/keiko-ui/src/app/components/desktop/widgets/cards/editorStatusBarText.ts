/**
 * The words of the editor's status bar per language. The editor package decides which phrase a state
 * shows and falls back to its own English ones, so only their type is needed here: importing the
 * value would pull the editor runtime towards the first load (check:editor-bundle-size). The German
 * table is complete by type, so a new phrase cannot stay English.
 */
import type { EditorStatusText } from "@oscharko-dev/keiko-editor";
import type { Locale } from "@/lib/i18n";
import { DE_STATUS_TEXT } from "./editor-status-bar-i18n.de";

const STATUS_TEXT: Readonly<Record<Locale, EditorStatusText | undefined>> = {
  en: undefined,
  de: DE_STATUS_TEXT,
};

export function editorStatusText(locale: Locale): EditorStatusText | undefined {
  return STATUS_TEXT[locale];
}
