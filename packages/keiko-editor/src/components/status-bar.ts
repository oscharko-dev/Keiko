/**
 * Pure derivation of the editor status-bar view model (Issue #1205).
 *
 * The status bar communicates editor state "without clutter" (Acceptance Criterion 3) and gives
 * screen-reader users meaningful, debounced status (Acceptance Criterion 5). All wording, ordering,
 * tone, and — crucially — which fields are *announced* live versus read only on demand is decided
 * here, so the contract is node-testable and the component stays a thin render.
 *
 * The cursor field is deliberately **not** announced: it changes on every keystroke and an `aria-live`
 * region over it would flood assistive tech. Only meaningful state — dirty/save outcome, diagnostics,
 * and run state — feeds {@link EditorStatusBarViewModel.liveSummary}, the single polite live region.
 */
import type { EditorBuiltinFormattingSource } from "@oscharko-dev/keiko-contracts";

import type { EditorLanguageId } from "../languages.js";
import type { EditorSaveStatus } from "./types.js";

/** Human-readable language label for the status bar, keyed by every governed {@link EditorLanguageId}. */
const LANGUAGE_LABELS: Readonly<Record<EditorLanguageId, string>> = {
  typescript: "TypeScript",
  javascript: "JavaScript",
  json: "JSON",
  css: "CSS",
  scss: "SCSS",
  less: "Less",
  html: "HTML",
  markdown: "Markdown",
  yaml: "YAML",
  python: "Python",
  java: "Java",
  kotlin: "Kotlin",
  scala: "Scala",
  groovy: "Groovy",
  go: "Go",
  rust: "Rust",
  csharp: "C#",
  fsharp: "F#",
  vb: "Visual Basic",
  cpp: "C++",
  swift: "Swift",
  ruby: "Ruby",
  php: "PHP",
  terraform: "Terraform",
  sql: "SQL",
  protobuf: "Protocol Buffers",
  openapi: "OpenAPI",
  graphql: "GraphQL",
  shell: "Shell",
  plaintext: "Plain Text",
};

/** Resolve a governed language id to its display label. The map is exhaustive over the closed union. */
export function editorLanguageLabel(languageId: EditorLanguageId): string {
  return LANGUAGE_LABELS[languageId];
}

/** Diagnostic counts surfaced by the diagnostics bridge after each analysis (content-free). */
export interface EditorDiagnosticsSummary {
  readonly errors: number;
  readonly warnings: number;
  readonly infos: number;
}

/** Visual emphasis for a status field; maps to a CSS tone class in the component. */
export type EditorStatusTone = "default" | "accent" | "warn" | "error";

/** A short, content-free description of the governed run/verification flow (#1202), host-derived. */
export interface EditorStatusRun {
  readonly label: string;
  readonly busy: boolean;
  /** Set for an outcome that is a failure or waits on the person. */
  readonly tone?: "warn" | "error" | undefined;
  /** An outcome that stays and was announced already: shown, and left out of the live summary. */
  readonly announced?: boolean | undefined;
}

/** Content-free debug lifecycle projection; values, frames, output, and targets never enter the bar. */
export interface EditorStatusDebug {
  readonly state:
    "reserved" | "starting" | "running" | "paused" | "stopping" | "stopped" | "failed" | "revoked";
  /**
   * True when a `paused` state was reached because of an uncaught/thrown exception rather than an
   * ordinary breakpoint, step, or explicit pause request. This is a categorical flag, not the
   * exception's message or value, so it keeps the projection content-free while letting the single
   * shared live region distinguish the one highest-signal debugging moment from a routine pause —
   * the same distinction DebugPanel already renders visually (its "Exception: ..." paragraph) but,
   * by design, never announces itself (see DebugPanel.tsx's no-duplicate-live-region rationale).
   */
  readonly isExceptionPause?: boolean | undefined;
}

export interface EditorStatusLanguageService {
  readonly providerId: string | null;
  readonly available: boolean;
  readonly unavailableReason?: string | undefined;
}

/**
 * Live per-operation language-intelligence health, distinct from {@link EditorStatusLanguageService}:
 * that field answers "is a provider configured and reachable at all", this one answers "did the last
 * hover/completion/diagnostics call actually answer". Without it a language-provider crash, a timeout
 * and a genuinely empty result all render as "nothing found" (see `language-intelligence.ts`).
 *
 * `status` is derived by the editor from reported bridge outcomes; `label`/`ariaLabel` are supplied by
 * the host so the wording stays localized (the same split as {@link EditorStatusBarInput.mergeConflicts}).
 */
export interface EditorStatusLanguageIntelligence {
  readonly status: "failed" | "capped";
  readonly label: string;
  readonly ariaLabel: string;
}

/** Host-supplied inputs for {@link deriveEditorStatusBar}. Cursor is the 0-based editor contract. */
export interface EditorStatusBarInput {
  readonly languageId: EditorLanguageId;
  readonly cursor: { readonly line: number; readonly column: number } | null;
  /** Number of lines spanned by the current selection; omitted/≤1 hides the selection field. */
  readonly selectedLineCount?: number | undefined;
  readonly saveStatus: EditorSaveStatus;
  readonly dirty: boolean;
  readonly completionsEnabled: boolean;
  readonly largeFileMode?: "normal" | "degraded" | undefined;
  readonly diagnostics: EditorDiagnosticsSummary | null;
  readonly mergeConflicts?:
    | {
        readonly count: number;
        readonly truncated: boolean;
        readonly label: string;
        readonly ariaLabel: string;
      }
    | undefined;
  readonly languageService?: EditorStatusLanguageService | undefined;
  /** Live language-intelligence health; omitted when nothing has failed or been capped. */
  readonly languageIntelligence?: EditorStatusLanguageIntelligence | undefined;
  /**
   * Browser document-formatting reachability for the current language (ADR-0068 D4). Fed the SAME
   * registry-derived value that gates the Format command and its aria, so status and command can
   * never disagree. Omitted when the host does not wire formatting state.
   */
  readonly formatting?:
    { readonly available: boolean; readonly source: EditorBuiltinFormattingSource } | undefined;
  readonly run?: EditorStatusRun | undefined;
  readonly debug?: EditorStatusDebug | undefined;
  readonly readOnly?: boolean | undefined;
}

/**
 * One rendered status-bar cell.
 *
 * `live` fields contribute to an announced summary (the cursor never does). `assertive` fields are
 * the critical ones (a failed/conflicting save) that interrupt with `role="alert"`; non-assertive
 * live fields are announced politely. This mirrors the editor footer's proven status↔alert split
 * without mutating a single region's role.
 */
export interface EditorStatusField {
  readonly id: string;
  readonly label: string;
  readonly ariaLabel: string;
  readonly tone: EditorStatusTone;
  readonly live: boolean;
  readonly assertive: boolean;
}

export interface EditorStatusBarViewModel {
  readonly fields: readonly EditorStatusField[];
  /** Polite screen-reader summary of meaningful, non-critical changes (never the cursor position). */
  readonly liveSummary: string;
  /** Assertive summary of critical state (a failed or conflicting save); empty when none. */
  readonly alertSummary: string;
}

function pluralize(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

function cursorField(cursor: EditorStatusBarInput["cursor"]): EditorStatusField {
  if (cursor === null) {
    return {
      id: "cursor",
      label: "Ln —, Col —",
      ariaLabel: "Cursor position unavailable",
      tone: "default",
      live: false,
      assertive: false,
    };
  }
  // The contract is 0-based; humans (and VS Code) count lines and columns from 1.
  const line = cursor.line + 1;
  const column = cursor.column + 1;
  return {
    id: "cursor",
    label: `Ln ${String(line)}, Col ${String(column)}`,
    ariaLabel: `Line ${String(line)}, column ${String(column)}`,
    tone: "default",
    live: false,
    assertive: false,
  };
}

function saveField(input: EditorStatusBarInput): EditorStatusField {
  const base = { id: "save", live: true } as const;
  switch (input.saveStatus) {
    case "saving":
      return { ...base, label: "Saving…", ariaLabel: "Saving", tone: "accent", assertive: false };
    case "error":
      // A failed or conflicting save is critical and announced assertively (role="alert").
      return {
        ...base,
        label: "Save failed",
        ariaLabel: "Save failed",
        tone: "error",
        assertive: true,
      };
    case "conflict":
      return {
        ...base,
        label: "Conflict",
        ariaLabel: "Save conflict: the file changed elsewhere",
        tone: "warn",
        assertive: true,
      };
    case "idle":
    case "saved":
      break;
  }
  if (input.dirty) {
    return {
      ...base,
      label: "Unsaved",
      ariaLabel: "Unsaved changes",
      tone: "accent",
      assertive: false,
    };
  }
  return {
    ...base,
    label: "Saved",
    ariaLabel: "All changes saved",
    tone: "default",
    assertive: false,
  };
}

/** The compact, sighted-user label for the diagnostics field. Infos-only (errors===0 &&
 * warnings===0, infos>0) has no glyph convention in this file, so it falls back to the same
 * textual form `ariaLabel` already uses (KEIKO-0260) — otherwise the compact label would read the
 * misleading "0 ⚠ 0" for a diagnostics set that is not actually empty. */
function diagnosticsLabel(errors: number, warnings: number, infos: number): string {
  return errors === 0 && warnings === 0
    ? pluralize(infos, "info")
    : `${String(errors)} ⚠ ${String(warnings)}`;
}

function diagnosticsField(summary: EditorDiagnosticsSummary | null): EditorStatusField | null {
  if (summary === null) {
    return null;
  }
  const { errors, warnings, infos } = summary;
  if (errors === 0 && warnings === 0 && infos === 0) {
    return {
      id: "problems",
      label: "No problems",
      ariaLabel: "No problems",
      tone: "default",
      live: true,
      assertive: false,
    };
  }
  let tone: EditorStatusTone;
  if (errors > 0) {
    tone = "error";
  } else if (warnings > 0) {
    tone = "warn";
  } else {
    tone = "default";
  }
  const parts: string[] = [];
  if (errors > 0) parts.push(pluralize(errors, "error"));
  if (warnings > 0) parts.push(pluralize(warnings, "warning"));
  if (infos > 0) parts.push(pluralize(infos, "info"));
  const ariaLabel = `Problems: ${parts.join(", ")}`;
  const label = diagnosticsLabel(errors, warnings, infos);
  // Diagnostics are informational and announced politely; they never interrupt with an alert.
  return { id: "problems", label, ariaLabel, tone, live: true, assertive: false };
}

function mergeConflictsField(
  state: EditorStatusBarInput["mergeConflicts"],
): EditorStatusField | null {
  if (state === undefined || state.count === 0) return null;
  return {
    id: "merge-conflicts",
    label: state.label,
    ariaLabel: state.ariaLabel,
    tone: "warn",
    live: true,
    assertive: false,
  };
}

function runField(run: EditorStatusRun | undefined): EditorStatusField | null {
  if (run === undefined) {
    return null;
  }
  return {
    id: "run",
    label: run.label,
    ariaLabel: run.label,
    tone: run.tone ?? (run.busy ? "accent" : "default"),
    live: run.announced !== true,
    assertive: false,
  };
}

// A paused session is announced distinctly when the pause was caused by an uncaught exception —
// otherwise a screen-reader user hears the identical "Debug session paused" for that highest-signal
// moment and for a routine breakpoint hit (Epic #2096 a11y-sweep finding 3).
function pausedDebugField(isExceptionPause: boolean | undefined): EditorStatusField {
  if (isExceptionPause === true) {
    return {
      id: "debug",
      label: "Debug paused: exception",
      ariaLabel: "Debug session paused by an uncaught exception",
      tone: "error",
      live: true,
      assertive: true,
    };
  }
  return {
    id: "debug",
    label: "Debug paused",
    ariaLabel: "Debug session paused",
    tone: "accent",
    live: true,
    assertive: true,
  };
}

export function debugField(debug: EditorStatusDebug | undefined): EditorStatusField | null {
  if (debug === undefined) return null;
  if (debug.state === "paused") return pausedDebugField(debug.isExceptionPause);
  if (debug.state === "failed" || debug.state === "revoked") {
    return {
      id: "debug",
      label: "Debug unavailable",
      ariaLabel: "Debug session unavailable",
      tone: "error",
      live: true,
      assertive: true,
    };
  }
  if (debug.state === "stopped") {
    return {
      id: "debug",
      label: "Debug stopped",
      ariaLabel: "Debug session stopped",
      tone: "default",
      live: true,
      assertive: false,
    };
  }
  if (debug.state === "stopping") {
    return {
      id: "debug",
      label: "Debug stopping",
      ariaLabel: "Debug session stopping",
      tone: "accent",
      live: true,
      assertive: false,
    };
  }
  const label = debug.state === "running" ? "Debug running" : "Debug starting";
  return { id: "debug", label, ariaLabel: label, tone: "accent", live: true, assertive: false };
}

function languageServiceField(
  service: EditorStatusLanguageService | undefined,
): EditorStatusField | null {
  if (service === undefined) return null;
  if (!service.available) {
    return {
      id: "language-service",
      label: "LSP unavailable",
      ariaLabel:
        service.unavailableReason === undefined
          ? "Language provider unavailable"
          : `Language provider unavailable: ${service.unavailableReason}`,
      tone: "warn",
      live: false,
      assertive: false,
    };
  }
  return {
    id: "language-service",
    label: service.providerId === null ? "Language ready" : `${service.providerId} ready`,
    ariaLabel:
      service.providerId === null
        ? "Language provider available"
        : `Language provider available: ${service.providerId}`,
    tone: "default",
    live: false,
    assertive: false,
  };
}

// A failing or capped language-intelligence operation is announced POLITELY and live: the user needs
// to learn that "no results" meant "the provider did not answer", but a hover failure must not
// interrupt typing the way a failed save does, and Monaco retries these surfaces constantly.
function languageIntelligenceField(
  state: EditorStatusLanguageIntelligence | undefined,
): EditorStatusField | null {
  if (state === undefined) return null;
  return {
    id: "language-intelligence",
    label: state.label,
    ariaLabel: state.ariaLabel,
    tone: state.status === "failed" ? "error" : "warn",
    live: true,
    assertive: false,
  };
}

// Content-free per-operation formatting field (ADR-0068 D4). It mirrors the language-service field's
// shape: non-live and non-assertive, so it is shown but never announced (a Format-availability change
// is not a live event the user needs interrupted for). Omitted when the host wires no formatting
// state. The `source` is part of the input contract for symmetry with the gate; the wording is
// content-free and the same for either reachable source.
function formattingField(formatting: EditorStatusBarInput["formatting"]): EditorStatusField | null {
  if (formatting === undefined) return null;
  if (!formatting.available) {
    return {
      id: "formatting",
      label: "Format unavailable",
      ariaLabel: "Document formatting is unavailable for this language",
      tone: "warn",
      live: false,
      assertive: false,
    };
  }
  return {
    id: "formatting",
    label: "Format ready",
    ariaLabel: "Document formatting available",
    tone: "default",
    live: false,
    assertive: false,
  };
}

function selectionField(selectedLineCount: number | undefined): EditorStatusField | null {
  if (selectedLineCount === undefined || selectedLineCount <= 1) {
    return null;
  }
  const label = `${String(selectedLineCount)} lines selected`;
  return {
    id: "selection",
    label,
    ariaLabel: label,
    tone: "default",
    live: false,
    assertive: false,
  };
}

function largeFileField(mode: "normal" | "degraded" | undefined): EditorStatusField | null {
  if (mode !== "degraded") {
    return null;
  }
  return {
    id: "large-file",
    label: "Large file mode",
    ariaLabel: "Large file mode: completions and analysis disabled",
    tone: "warn",
    live: true,
    assertive: false,
  };
}

function languageField(languageId: EditorLanguageId): EditorStatusField {
  return {
    id: "language",
    label: editorLanguageLabel(languageId),
    ariaLabel: `Language: ${editorLanguageLabel(languageId)}`,
    tone: "default",
    live: false,
    assertive: false,
  };
}

function readonlyField(readOnly: boolean | undefined): EditorStatusField | null {
  if (readOnly !== true) return null;
  return {
    id: "readonly",
    label: "Read-only",
    ariaLabel: "Read-only document",
    tone: "warn",
    live: true,
    assertive: false,
  };
}

function completionsField(enabled: boolean): EditorStatusField {
  return {
    id: "completions",
    label: enabled ? "Completions on" : "Completions off",
    ariaLabel: enabled
      ? "Governed completions enabled"
      : "Governed completions unavailable for this file type",
    tone: "default",
    live: false,
    assertive: false,
  };
}

function pushOptional(fields: EditorStatusField[], field: EditorStatusField | null): void {
  if (field !== null) fields.push(field);
}

function statusSummary(fields: readonly EditorStatusField[], assertive: boolean): string {
  return fields
    .filter((field) => field.live && field.assertive === assertive)
    .map((field) => field.ariaLabel)
    .join(". ");
}

/**
 * Derive the status-bar view model from host state. Field order mirrors a serious editor: the
 * document identity (language, read-only) leads, then live editing signals (problems, run, save),
 * with cursor/selection as on-demand position fields. Only `live` fields feed {@link
 * EditorStatusBarViewModel.liveSummary}.
 */
export function deriveEditorStatusBar(input: EditorStatusBarInput): EditorStatusBarViewModel {
  const fields: EditorStatusField[] = [];

  fields.push(languageField(input.languageId));
  pushOptional(fields, readonlyField(input.readOnly));
  fields.push(completionsField(input.completionsEnabled));
  pushOptional(fields, largeFileField(input.largeFileMode));
  pushOptional(fields, diagnosticsField(input.diagnostics));
  pushOptional(fields, mergeConflictsField(input.mergeConflicts));
  pushOptional(fields, languageServiceField(input.languageService));
  pushOptional(fields, languageIntelligenceField(input.languageIntelligence));
  pushOptional(fields, formattingField(input.formatting));
  pushOptional(fields, runField(input.run));
  pushOptional(fields, debugField(input.debug));
  fields.push(cursorField(input.cursor));
  pushOptional(fields, selectionField(input.selectedLineCount));
  fields.push(saveField(input));

  // Polite summary: meaningful, non-critical live fields. Assertive summary: critical fields only.
  // Splitting them keeps the cursor out of every announcement and lets a save error/conflict
  // interrupt without mutating a single region's role.
  return {
    fields,
    liveSummary: statusSummary(fields, false),
    alertSummary: statusSummary(fields, true),
  };
}
