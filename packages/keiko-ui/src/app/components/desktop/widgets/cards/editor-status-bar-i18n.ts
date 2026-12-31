/**
 * The German words of the editor's status bar. The editor package decides which phrase a state shows
 * and owns the English ones; this table is complete by type, so a new phrase cannot stay English.
 */
import { EDITOR_STATUS_TEXT, type EditorStatusText } from "@oscharko-dev/keiko-editor";
import type { Locale } from "@/lib/i18n";

const DE_STATUS_TEXT = {
  bar: "Editor-Status",
  "language.aria": "Sprache: {language}",
  readonly: "Schreibgeschützt",
  "readonly.aria": "Schreibgeschütztes Dokument",
  "completions.on": "Vervollständigung an",
  "completions.on.aria": "Vervollständigung ist eingeschaltet",
  "completions.off": "Vervollständigung aus",
  "completions.off.aria": "Vervollständigung ist für diesen Dateityp nicht verfügbar",
  largeFile: "Modus für große Dateien",
  "largeFile.aria": "Modus für große Dateien: Vervollständigung und Analyse sind ausgeschaltet",
  "problems.none": "Keine Probleme",
  "problems.aria": "Probleme: {problems}",
  "problems.error": "{count} Fehler",
  "problems.errors": "{count} Fehler",
  "problems.warning": "{count} Warnung",
  "problems.warnings": "{count} Warnungen",
  "problems.info": "{count} Hinweis",
  "problems.infos": "{count} Hinweise",
  "service.ready": "Sprachdienst bereit",
  "service.ready.aria": "Sprachdienst verfügbar",
  "service.providerReady": "{provider} bereit",
  "service.providerReady.aria": "Sprachdienst verfügbar: {provider}",
  "service.unavailable": "Sprachdienst nicht verfügbar",
  "service.unavailable.aria": "Sprachdienst nicht verfügbar",
  "service.unavailableReason.aria": "Sprachdienst nicht verfügbar: {reason}",
  "formatting.ready": "Formatieren bereit",
  "formatting.ready.aria": "Das Dokument kann formatiert werden",
  "formatting.unavailable": "Formatieren nicht verfügbar",
  "formatting.unavailable.aria": "Formatieren ist für diese Sprache nicht verfügbar",
  "debug.exception": "Debugging angehalten: Ausnahme",
  "debug.exception.aria": "Debugsitzung durch eine nicht abgefangene Ausnahme angehalten",
  "debug.paused": "Debugging angehalten",
  "debug.paused.aria": "Debugsitzung angehalten",
  "debug.unavailable": "Debugging nicht verfügbar",
  "debug.unavailable.aria": "Debugsitzung nicht verfügbar",
  "debug.stopped": "Debugging beendet",
  "debug.stopped.aria": "Debugsitzung beendet",
  "debug.stopping": "Debugging wird beendet",
  "debug.stopping.aria": "Debugsitzung wird beendet",
  "debug.running": "Debugging läuft",
  "debug.starting": "Debugging startet",
  "cursor.unknown": "Zeile —, Spalte —",
  "cursor.unknown.aria": "Position der Einfügemarke unbekannt",
  cursor: "Zeile {line}, Spalte {column}",
  "cursor.aria": "Zeile {line}, Spalte {column}",
  selection: "{count} Zeilen ausgewählt",
  "save.saving": "Wird gespeichert …",
  "save.saving.aria": "Wird gespeichert",
  "save.failed": "Speichern fehlgeschlagen",
  "save.conflict": "Konflikt",
  "save.conflict.aria": "Konflikt beim Speichern: Die Datei wurde anderswo geändert",
  "save.unsaved": "Nicht gespeichert",
  "save.unsaved.aria": "Nicht gespeicherte Änderungen",
  "save.saved": "Gespeichert",
  "save.saved.aria": "Alle Änderungen gespeichert",
} satisfies EditorStatusText;

const STATUS_TEXT: Readonly<Record<Locale, EditorStatusText>> = {
  en: EDITOR_STATUS_TEXT,
  de: DE_STATUS_TEXT,
};

export function editorStatusText(locale: Locale): EditorStatusText {
  return STATUS_TEXT[locale];
}
