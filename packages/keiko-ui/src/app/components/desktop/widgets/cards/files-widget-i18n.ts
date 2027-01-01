import { useCallback } from "react";

import { formatI18nMessage, useLocale, type Locale, type MessageValues } from "@/lib/i18n";

const EN_FILES_WIDGET_MESSAGES = {
  "git.change.modified": "Git modified: {path}",
  "git.change.added": "Git added: {path}",
  "git.change.deleted": "Git deleted: {path}",
  "git.change.renamed": "Git renamed: {path}",
  "git.change.copied": "Git copied: {path}",
  "git.change.untracked": "Git untracked: {path}",
  "git.change.conflicted": "Git conflict: {path}",
  "git.change.unknown": "Git changed: {path}",
  "git.folder.changed": "Folder contains {count} Git changes",
  "git.folder.conflicted": "Folder contains {count} Git changes, including conflicts",
  "git.folder.deleted": "Folder contains {count} Git changes, including deleted files",
  "git.ignored": "Ignored by Git",
  "git.status.timedOut": "Git took too long, so Keiko stopped.",
  "git.status.failed": "Git could not read the status.",
  "git.diff.failed": "Git could not read the changes.",
  "git.diff.timedOut": "Git took too long, so Keiko stopped.",
  "git.diff.unavailable": "The Git diff could not be loaded.",
  "tree.hidden": "Hidden",
  "tree.absolutePathRequired": "Use an absolute folder path.",
  "tree.folderMissing": "The folder does not exist.",
  "tree.folderDenied": "This folder cannot be opened.",
  "tree.connectionFailed": "Folder could not be opened. Try again.",
  "tree.unavailable": "Unavailable",
  "tree.projectRoot": "Project: {name}",
  "git.decorationsIncomplete":
    "Git decorations incomplete: showing only the first {count} changes.",
} as const;

export type FilesWidgetMessageKey = keyof typeof EN_FILES_WIDGET_MESSAGES;

const DE_FILES_WIDGET_MESSAGES = {
  "git.change.modified": "Von Git geändert: {path}",
  "git.change.added": "Zu Git hinzugefügt: {path}",
  "git.change.deleted": "In Git gelöscht: {path}",
  "git.change.renamed": "In Git umbenannt: {path}",
  "git.change.copied": "In Git kopiert: {path}",
  "git.change.untracked": "Nicht von Git verfolgt: {path}",
  "git.change.conflicted": "Git-Konflikt: {path}",
  "git.change.unknown": "In Git geändert: {path}",
  "git.folder.changed": "Ordner enthält {count} Git-Änderungen",
  "git.folder.conflicted": "Ordner enthält {count} Git-Änderungen, einschließlich Konflikten",
  "git.folder.deleted": "Ordner enthält {count} Git-Änderungen, einschließlich gelöschter Dateien",
  "git.ignored": "Von Git ignoriert",
  "git.status.timedOut":
    "Keiko hat die Abfrage abgebrochen, weil das Lesen des Git-Status zu lange gedauert hat.",
  "git.status.failed": "Git konnte den Status nicht lesen.",
  "git.diff.failed": "Git konnte die Änderungen nicht lesen.",
  "git.diff.timedOut":
    "Keiko hat die Abfrage abgebrochen, weil das Lesen des Git-Diffs zu lange gedauert hat.",
  "git.diff.unavailable": "Der Git-Diff konnte nicht geladen werden.",
  "tree.hidden": "Versteckt",
  "tree.absolutePathRequired": "Absoluten Ordnerpfad eingeben.",
  "tree.folderMissing": "Der Ordner existiert nicht.",
  "tree.folderDenied": "Dieser Ordner kann nicht geöffnet werden.",
  "tree.connectionFailed": "Ordner konnte nicht geöffnet werden. Erneut versuchen.",
  "tree.unavailable": "Nicht verfügbar",
  "tree.projectRoot": "Projekt: {name}",
  "git.decorationsIncomplete":
    "Git-Dekorationen unvollständig: Nur die ersten {count} Änderungen werden angezeigt.",
} satisfies Record<FilesWidgetMessageKey, string>;

const FILES_WIDGET_MESSAGES = {
  en: EN_FILES_WIDGET_MESSAGES,
  de: DE_FILES_WIDGET_MESSAGES,
} satisfies Record<Locale, Record<FilesWidgetMessageKey, string>>;

export type FilesWidgetTranslate = (key: FilesWidgetMessageKey, values?: MessageValues) => string;

export function translateFilesWidget(
  locale: Locale,
  key: FilesWidgetMessageKey,
  values?: MessageValues,
): string {
  return formatI18nMessage(FILES_WIDGET_MESSAGES[locale][key], values);
}

export function useFilesWidgetTranslate(): FilesWidgetTranslate {
  const locale = useLocale();
  return useCallback(
    (key: FilesWidgetMessageKey, values?: MessageValues): string =>
      translateFilesWidget(locale, key, values),
    [locale],
  );
}
