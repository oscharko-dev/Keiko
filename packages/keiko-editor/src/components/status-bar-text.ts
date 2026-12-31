/**
 * The words of the editor status bar. The derivation in `status-bar.ts` decides which phrase a state
 * shows; the host may hand in the same phrases in the person's language. English is the default.
 */
export const EDITOR_STATUS_TEXT = {
  bar: "Editor status",
  "language.aria": "Language: {language}",
  readonly: "Read-only",
  "readonly.aria": "Read-only document",
  "completions.on": "Completions on",
  "completions.on.aria": "Governed completions enabled",
  "completions.off": "Completions off",
  "completions.off.aria": "Governed completions unavailable for this file type",
  largeFile: "Large file mode",
  "largeFile.aria": "Large file mode: completions and analysis disabled",
  "problems.none": "No problems",
  "problems.aria": "Problems: {problems}",
  "problems.error": "{count} error",
  "problems.errors": "{count} errors",
  "problems.warning": "{count} warning",
  "problems.warnings": "{count} warnings",
  "problems.info": "{count} info",
  "problems.infos": "{count} infos",
  "service.ready": "Language ready",
  "service.ready.aria": "Language provider available",
  "service.providerReady": "{provider} ready",
  "service.providerReady.aria": "Language provider available: {provider}",
  "service.unavailable": "LSP unavailable",
  "service.unavailable.aria": "Language provider unavailable",
  "service.unavailableReason.aria": "Language provider unavailable: {reason}",
  "formatting.ready": "Format ready",
  "formatting.ready.aria": "Document formatting available",
  "formatting.unavailable": "Format unavailable",
  "formatting.unavailable.aria": "Document formatting is unavailable for this language",
  "debug.exception": "Debug paused: exception",
  "debug.exception.aria": "Debug session paused by an uncaught exception",
  "debug.paused": "Debug paused",
  "debug.paused.aria": "Debug session paused",
  "debug.unavailable": "Debug unavailable",
  "debug.unavailable.aria": "Debug session unavailable",
  "debug.stopped": "Debug stopped",
  "debug.stopped.aria": "Debug session stopped",
  "debug.stopping": "Debug stopping",
  "debug.stopping.aria": "Debug session stopping",
  "debug.running": "Debug running",
  "debug.starting": "Debug starting",
  "cursor.unknown": "Ln —, Col —",
  "cursor.unknown.aria": "Cursor position unavailable",
  cursor: "Ln {line}, Col {column}",
  "cursor.aria": "Line {line}, column {column}",
  selection: "{count} lines selected",
  "save.saving": "Saving…",
  "save.saving.aria": "Saving",
  "save.failed": "Save failed",
  "save.conflict": "Conflict",
  "save.conflict.aria": "Save conflict: the file changed elsewhere",
  "save.unsaved": "Unsaved",
  "save.unsaved.aria": "Unsaved changes",
  "save.saved": "Saved",
  "save.saved.aria": "All changes saved",
} as const;

export type EditorStatusTextId = keyof typeof EDITOR_STATUS_TEXT;
export type EditorStatusText = Readonly<Record<EditorStatusTextId, string>>;

export type EditorStatusSay = (
  id: EditorStatusTextId,
  values?: Readonly<Record<string, string | number>>,
) => string;

export function editorStatusSay(text: EditorStatusText): EditorStatusSay {
  return (id, values = {}) =>
    text[id].replace(/\{(\w+)\}/gu, (match, name: string) => String(values[name] ?? match));
}
