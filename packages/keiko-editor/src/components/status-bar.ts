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
import {
  EDITOR_STATUS_TEXT,
  editorStatusSay,
  type EditorStatusSay,
  type EditorStatusText,
} from "./status-bar-text.js";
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
  /** The bar's words in the person's language; English when the host supplies none. */
  readonly text?: EditorStatusText | undefined;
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
  /** The accessible name of the whole bar. */
  readonly name: string;
  readonly fields: readonly EditorStatusField[];
  /** Polite screen-reader summary of meaningful, non-critical changes (never the cursor position). */
  readonly liveSummary: string;
  /** Assertive summary of critical state (a failed or conflicting save); empty when none. */
  readonly alertSummary: string;
}

type ProblemKind = "error" | "warning" | "info";

function problemCount(count: number, kind: ProblemKind, say: EditorStatusSay): string {
  return say(count === 1 ? `problems.${kind}` : `problems.${kind}s`, { count });
}

function cursorField(
  cursor: EditorStatusBarInput["cursor"],
  say: EditorStatusSay,
): EditorStatusField {
  if (cursor === null) {
    return {
      id: "cursor",
      label: say("cursor.unknown"),
      ariaLabel: say("cursor.unknown.aria"),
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
    label: say("cursor", { line, column }),
    ariaLabel: say("cursor.aria", { line, column }),
    tone: "default",
    live: false,
    assertive: false,
  };
}

function saveField(input: EditorStatusBarInput, say: EditorStatusSay): EditorStatusField {
  const base = { id: "save", live: true } as const;
  switch (input.saveStatus) {
    case "saving":
      return {
        ...base,
        label: say("save.saving"),
        ariaLabel: say("save.saving.aria"),
        tone: "accent",
        assertive: false,
      };
    case "error":
      // A failed or conflicting save is critical and announced assertively (role="alert").
      return {
        ...base,
        label: say("save.failed"),
        ariaLabel: say("save.failed"),
        tone: "error",
        assertive: true,
      };
    case "conflict":
      return {
        ...base,
        label: say("save.conflict"),
        ariaLabel: say("save.conflict.aria"),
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
      label: say("save.unsaved"),
      ariaLabel: say("save.unsaved.aria"),
      tone: "accent",
      assertive: false,
    };
  }
  return {
    ...base,
    label: say("save.saved"),
    ariaLabel: say("save.saved.aria"),
    tone: "default",
    assertive: false,
  };
}

function problemTone(errors: number, warnings: number): EditorStatusTone {
  if (errors > 0) return "error";
  return warnings > 0 ? "warn" : "default";
}

function diagnosticsField(
  summary: EditorDiagnosticsSummary | null,
  say: EditorStatusSay,
): EditorStatusField | null {
  if (summary === null) {
    return null;
  }
  const { errors, warnings, infos } = summary;
  if (errors === 0 && warnings === 0 && infos === 0) {
    return {
      id: "problems",
      label: say("problems.none"),
      ariaLabel: say("problems.none"),
      tone: "default",
      live: true,
      assertive: false,
    };
  }
  const tone = problemTone(errors, warnings);
  const parts: string[] = [];
  if (errors > 0) parts.push(problemCount(errors, "error", say));
  if (warnings > 0) parts.push(problemCount(warnings, "warning", say));
  // The bar names infos only when nothing weighs more; the spoken label always names all three.
  const label = parts.length > 0 ? parts.join(", ") : problemCount(infos, "info", say);
  if (infos > 0) parts.push(problemCount(infos, "info", say));
  const ariaLabel = say("problems.aria", { problems: parts.join(", ") });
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
function pausedDebugField(
  isExceptionPause: boolean | undefined,
  say: EditorStatusSay,
): EditorStatusField {
  if (isExceptionPause === true) {
    return {
      id: "debug",
      label: say("debug.exception"),
      ariaLabel: say("debug.exception.aria"),
      tone: "error",
      live: true,
      assertive: true,
    };
  }
  return {
    id: "debug",
    label: say("debug.paused"),
    ariaLabel: say("debug.paused.aria"),
    tone: "accent",
    live: true,
    assertive: true,
  };
}

export function debugField(
  debug: EditorStatusDebug | undefined,
  say: EditorStatusSay = editorStatusSay(EDITOR_STATUS_TEXT),
): EditorStatusField | null {
  if (debug === undefined) return null;
  if (debug.state === "paused") return pausedDebugField(debug.isExceptionPause, say);
  if (debug.state === "failed" || debug.state === "revoked") {
    return {
      id: "debug",
      label: say("debug.unavailable"),
      ariaLabel: say("debug.unavailable.aria"),
      tone: "error",
      live: true,
      assertive: true,
    };
  }
  if (debug.state === "stopped") {
    return {
      id: "debug",
      label: say("debug.stopped"),
      ariaLabel: say("debug.stopped.aria"),
      tone: "default",
      live: true,
      assertive: false,
    };
  }
  if (debug.state === "stopping") {
    return {
      id: "debug",
      label: say("debug.stopping"),
      ariaLabel: say("debug.stopping.aria"),
      tone: "accent",
      live: true,
      assertive: false,
    };
  }
  const label = debug.state === "running" ? say("debug.running") : say("debug.starting");
  return { id: "debug", label, ariaLabel: label, tone: "accent", live: true, assertive: false };
}

function languageServiceField(
  service: EditorStatusLanguageService | undefined,
  say: EditorStatusSay,
): EditorStatusField | null {
  if (service === undefined) return null;
  if (!service.available) {
    return {
      id: "language-service",
      label: say("service.unavailable"),
      ariaLabel:
        service.unavailableReason === undefined
          ? say("service.unavailable.aria")
          : say("service.unavailableReason.aria", { reason: service.unavailableReason }),
      tone: "warn",
      live: false,
      assertive: false,
    };
  }
  return {
    id: "language-service",
    label:
      service.providerId === null
        ? say("service.ready")
        : say("service.providerReady", { provider: service.providerId }),
    ariaLabel:
      service.providerId === null
        ? say("service.ready.aria")
        : say("service.providerReady.aria", { provider: service.providerId }),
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
function formattingField(
  formatting: EditorStatusBarInput["formatting"],
  say: EditorStatusSay,
): EditorStatusField | null {
  if (formatting === undefined) return null;
  if (!formatting.available) {
    return {
      id: "formatting",
      label: say("formatting.unavailable"),
      ariaLabel: say("formatting.unavailable.aria"),
      tone: "warn",
      live: false,
      assertive: false,
    };
  }
  return {
    id: "formatting",
    label: say("formatting.ready"),
    ariaLabel: say("formatting.ready.aria"),
    tone: "default",
    live: false,
    assertive: false,
  };
}

function selectionField(
  selectedLineCount: number | undefined,
  say: EditorStatusSay,
): EditorStatusField | null {
  if (selectedLineCount === undefined || selectedLineCount <= 1) {
    return null;
  }
  const label = say("selection", { count: selectedLineCount });
  return {
    id: "selection",
    label,
    ariaLabel: label,
    tone: "default",
    live: false,
    assertive: false,
  };
}

function largeFileField(
  mode: "normal" | "degraded" | undefined,
  say: EditorStatusSay,
): EditorStatusField | null {
  if (mode !== "degraded") {
    return null;
  }
  return {
    id: "large-file",
    label: say("largeFile"),
    ariaLabel: say("largeFile.aria"),
    tone: "warn",
    live: true,
    assertive: false,
  };
}

function languageField(languageId: EditorLanguageId, say: EditorStatusSay): EditorStatusField {
  return {
    id: "language",
    label: editorLanguageLabel(languageId),
    ariaLabel: say("language.aria", { language: editorLanguageLabel(languageId) }),
    tone: "default",
    live: false,
    assertive: false,
  };
}

function readonlyField(
  readOnly: boolean | undefined,
  say: EditorStatusSay,
): EditorStatusField | null {
  if (readOnly !== true) return null;
  return {
    id: "readonly",
    label: say("readonly"),
    ariaLabel: say("readonly.aria"),
    tone: "warn",
    live: true,
    assertive: false,
  };
}

function completionsField(enabled: boolean, say: EditorStatusSay): EditorStatusField {
  return {
    id: "completions",
    label: enabled ? say("completions.on") : say("completions.off"),
    ariaLabel: enabled ? say("completions.on.aria") : say("completions.off.aria"),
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
  const say = editorStatusSay(input.text ?? EDITOR_STATUS_TEXT);

  fields.push(languageField(input.languageId, say));
  pushOptional(fields, readonlyField(input.readOnly, say));
  fields.push(completionsField(input.completionsEnabled, say));
  pushOptional(fields, largeFileField(input.largeFileMode, say));
  pushOptional(fields, diagnosticsField(input.diagnostics, say));
  pushOptional(fields, mergeConflictsField(input.mergeConflicts));
  pushOptional(fields, languageServiceField(input.languageService, say));
  pushOptional(fields, languageIntelligenceField(input.languageIntelligence));
  pushOptional(fields, formattingField(input.formatting, say));
  pushOptional(fields, runField(input.run));
  pushOptional(fields, debugField(input.debug, say));
  fields.push(cursorField(input.cursor, say));
  pushOptional(fields, selectionField(input.selectedLineCount, say));
  fields.push(saveField(input, say));

  // Polite summary: meaningful, non-critical live fields. Assertive summary: critical fields only.
  // Splitting them keeps the cursor out of every announcement and lets a save error/conflict
  // interrupt without mutating a single region's role.
  return {
    name: say("bar"),
    fields,
    liveSummary: statusSummary(fields, false),
    alertSummary: statusSummary(fields, true),
  };
}
