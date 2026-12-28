"use client";

// Issue #2213 (Epic #2092, ADR-0126) — a module-level, workspace-scoped aggregation of editor
// problems for the Problems panel. It is a bounded UNION of two differently-scoped sources:
//   1. open-file language diagnostics (per pane, keyed by path; live per keystroke-debounce), and
//   2. the latest verification run's failures (potentially referencing files that are not open).
// The panel reads one snapshot; EditorRuntimeWidget feeds pane diagnostics, and the verification run
// store feeds the latest report. Everything here is content-visible-to-the-user editor content (a
// diagnostic/failure message), NOT audit evidence — the ordinary no-secrets/no-cross-workspace rule
// applies, not redaction-before-display (ADR-0126 consequence).

import type {
  EditorProblem,
  EditorProblemSeverity,
  VerificationDependencyRefusalReason,
  VerificationKind,
  VerificationReport,
  VerificationResult,
} from "@oscharko-dev/keiko-contracts";
import { EDITOR_PROBLEM_MESSAGE_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/editor-problems";
import type { EditorDiagnostic } from "@oscharko-dev/keiko-editor";

const FAILED_STATUSES: ReadonlySet<VerificationResult["status"]> = new Set([
  "failed",
  "timed-out",
  "resource-exceeded",
]);

// The contract's maximum is expressed in JavaScript string characters (UTF-16 code units). Slice at
// that boundary, then step back over a high surrogate so hostile/oversized producer text can never
// leave an invalid half-code-point in the UI. Every producer routes through this one normalizer.
function truncateProblemMessage(message: string): string {
  if (message.length <= EDITOR_PROBLEM_MESSAGE_MAX_CHARS) return message;
  let end = EDITOR_PROBLEM_MESSAGE_MAX_CHARS;
  const lastCodeUnit = message.slice(end - 1, end).codePointAt(0) ?? 0;
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end -= 1;
  return message.slice(0, end);
}

// Language-diagnostic `hint` normalizes to `info`, keeping the panel severity set three-valued.
function normalizeSeverity(severity: EditorDiagnostic["severity"]): EditorProblemSeverity {
  return severity === "error" || severity === "warning" ? severity : "info";
}

function compareProblemKey(left: string, right: string): number {
  const localeOrder = left.localeCompare(right, "en", { numeric: false, sensitivity: "variant" });
  if (localeOrder !== 0 || left === right) return localeOrder;
  return left < right ? -1 : 1;
}

// EditorRange positions are zero-based (LSP 3.17); EditorProblem line/column are 1-based when present.
export function diagnosticToProblem(
  path: string,
  diagnostic: EditorDiagnostic,
  index: number,
  producerId = "pane",
): EditorProblem {
  const line = diagnostic.range.start.line + 1;
  const column = diagnostic.range.start.column + 1;
  return {
    id: `d:${producerId}:${path}:${String(line)}:${String(column)}:${String(index)}`,
    severity: normalizeSeverity(diagnostic.severity),
    source: "language-diagnostic",
    file: path,
    line,
    column,
    message: truncateProblemMessage(diagnostic.message),
    kind: "language-diagnostic",
  };
}

// A failed result with structured locations becomes one problem per location; a failed result with NO
// locations (unmappable/best-effort empty) becomes ONE bounded summary row without a jump target.
export function verificationResultToProblems(result: VerificationResult): readonly EditorProblem[] {
  if (!FAILED_STATUSES.has(result.status)) return [];
  const kind: VerificationKind = result.kind;
  const locations = result.locations ?? [];
  if (locations.length === 0) {
    return [
      {
        id: `v:${kind}:summary`,
        severity: "error",
        source: "verification",
        file: `(${kind})`,
        message: truncateProblemMessage(
          result.outputSummary.length > 0 ? result.outputSummary : `${kind} failed`,
        ),
        kind,
      },
    ];
  }
  return locations.map((location, index) => ({
    id: `v:${kind}:${location.file}:${String(location.line ?? 0)}:${String(index)}`,
    severity: "error" as const,
    source: "verification" as const,
    file: location.file,
    ...(location.line === undefined ? {} : { line: location.line }),
    ...(location.column === undefined ? {} : { column: location.column }),
    message: truncateProblemMessage(location.message),
    kind,
  }));
}

export const DEPENDENCY_PROBLEM_ID = "v:dependencies";

const DEPENDENCY_PROBLEM_STATES: ReadonlySet<string> = new Set(["failed", "refused", "timed-out"]);

// Why the project's packages were not installed (#4885): the checks then never ran, and without this
// row the panel is empty and the person sees no reason. A warning, not an error: no check failed.
export function dependencyProblems(report: VerificationReport): readonly EditorProblem[] {
  const { dependencies } = report;
  const kind = report.results[0]?.kind;
  if (dependencies?.detail === undefined || kind === undefined) return [];
  if (!DEPENDENCY_PROBLEM_STATES.has(dependencies.state)) return [];
  return [
    {
      id: DEPENDENCY_PROBLEM_ID,
      severity: "warning",
      source: "verification",
      file: "(npm install)",
      message: truncateProblemMessage(dependencies.detail),
      kind,
    },
  ];
}

function buildAllProblems(
  diagnosticsByProducer: ReadonlyMap<string, ReadonlyMap<string, readonly EditorDiagnostic[]>>,
  report: VerificationReport | null,
): readonly EditorProblem[] {
  const deduped = new Map<string, EditorProblem>();
  for (const producerId of [...diagnosticsByProducer.keys()].sort(compareProblemKey)) {
    const byPath = diagnosticsByProducer.get(producerId);
    if (byPath === undefined) continue;
    for (const path of [...byPath.keys()].sort(compareProblemKey)) {
      const diagnostics = byPath.get(path) ?? [];
      diagnostics.forEach((diagnostic, index) => {
        const problem = diagnosticToProblem(path, diagnostic, index, producerId);
        deduped.set(problemDedupeKey(problem), problem);
      });
    }
  }
  if (report !== null) {
    const fromResults = report.results.flatMap(verificationResultToProblems);
    for (const problem of [...dependencyProblems(report), ...fromResults]) {
      deduped.set(problemDedupeKey(problem), problem);
    }
  }
  return [...deduped.values()];
}

function problemDedupeKey(problem: EditorProblem): string {
  return JSON.stringify([
    problem.severity,
    problem.source,
    problem.file,
    problem.line ?? null,
    problem.column ?? null,
    problem.message,
    problem.kind,
  ]);
}

// ─── Module-level store, scoped per project root (Epic #2092 fix-up) ─────────────────────────────
// The desktop shell supports multiple simultaneously mounted editor windows bound to different
// project roots (see WindowsRegistry/resolveBoundRoot). A single process-wide store would let a
// project A diagnostic silently overwrite a same-relative-path project B diagnostic, and would make
// one project's problems appear in another project's panel. Each root gets its own aggregation.
interface ProjectProblemsState {
  diagnosticsByProducer: Map<string, Map<string, readonly EditorDiagnostic[]>>;
  latestReport: VerificationReport | null;
  problems: readonly EditorProblem[];
  verificationSourceHealth: EditorProblemsSourceHealth;
  snapshot: EditorProblemsStoreSnapshot;
  readonly listeners: Set<() => void>;
}

export type EditorProblemsSourceHealth = "healthy" | "reconnecting" | "failed";

export interface EditorProblemsStoreSnapshot {
  readonly problems: readonly EditorProblem[];
  readonly verificationSourceHealth: EditorProblemsSourceHealth;
  readonly dependencyRefusalReason?: VerificationDependencyRefusalReason;
}

const projectStates = new Map<string, ProjectProblemsState>();
const EMPTY_PROBLEMS: readonly EditorProblem[] = Object.freeze([]);
const EMPTY_SNAPSHOT: EditorProblemsStoreSnapshot = Object.freeze({
  problems: EMPTY_PROBLEMS,
  verificationSourceHealth: "healthy",
});

function projectState(root: string): ProjectProblemsState {
  let entry = projectStates.get(root);
  if (entry === undefined) {
    entry = {
      diagnosticsByProducer: new Map(),
      latestReport: null,
      problems: EMPTY_PROBLEMS,
      verificationSourceHealth: "healthy",
      snapshot: EMPTY_SNAPSHOT,
      listeners: new Set(),
    };
    projectStates.set(root, entry);
  }
  return entry;
}

function notify(entry: ProjectProblemsState): void {
  const listeners = new Set(entry.listeners);
  for (const listener of listeners) listener();
}

function pruneIfEmpty(root: string, entry: ProjectProblemsState): void {
  if (
    entry.listeners.size === 0 &&
    entry.diagnosticsByProducer.size === 0 &&
    entry.latestReport === null &&
    entry.verificationSourceHealth === "healthy"
  ) {
    projectStates.delete(root);
  }
}

function updateSnapshot(entry: ProjectProblemsState): void {
  const dependencyRefusalReason = entry.latestReport?.dependencies?.refusalReason;
  entry.snapshot = {
    problems: entry.problems,
    verificationSourceHealth: entry.verificationSourceHealth,
    ...(dependencyRefusalReason === undefined ? {} : { dependencyRefusalReason }),
  };
}

function rebuild(root: string, entry: ProjectProblemsState): void {
  entry.problems = buildAllProblems(entry.diagnosticsByProducer, entry.latestReport);
  updateSnapshot(entry);
  notify(entry);
  pruneIfEmpty(root, entry);
}

export function setPaneDiagnostics(
  root: string,
  producerId: string,
  path: string,
  diagnostics: readonly EditorDiagnostic[],
): void {
  const entry = projectState(root);
  const next = new Map(entry.diagnosticsByProducer);
  const byPath = new Map(next.get(producerId) ?? []);
  if (diagnostics.length === 0) byPath.delete(path);
  else byPath.set(path, diagnostics);
  if (byPath.size === 0) next.delete(producerId);
  else next.set(producerId, byPath);
  entry.diagnosticsByProducer = next;
  rebuild(root, entry);
}

export function removePaneDiagnostics(root: string, producerId: string, path: string): void {
  const entry = projectStates.get(root);
  const current = entry?.diagnosticsByProducer.get(producerId);
  if (entry === undefined || !current?.has(path)) return;
  const next = new Map(entry.diagnosticsByProducer);
  const byPath = new Map(current);
  byPath.delete(path);
  if (byPath.size === 0) next.delete(producerId);
  else next.set(producerId, byPath);
  entry.diagnosticsByProducer = next;
  rebuild(root, entry);
}

export function setVerificationReport(root: string, report: VerificationReport | null): void {
  const entry = projectState(root);
  entry.latestReport = report;
  rebuild(root, entry);
}

export function setVerificationSourceHealth(
  root: string,
  health: EditorProblemsSourceHealth,
): void {
  const existing = projectStates.get(root);
  if (existing === undefined && health === "healthy") return;
  const entry = existing ?? projectState(root);
  if (entry.verificationSourceHealth === health) {
    pruneIfEmpty(root, entry);
    return;
  }
  entry.verificationSourceHealth = health;
  updateSnapshot(entry);
  notify(entry);
  pruneIfEmpty(root, entry);
}

export function subscribeEditorProblems(root: string, listener: () => void): () => void {
  const entry = projectState(root);
  entry.listeners.add(listener);
  return (): void => {
    entry.listeners.delete(listener);
    pruneIfEmpty(root, entry);
  };
}

export function getEditorProblems(root: string): readonly EditorProblem[] {
  return projectStates.get(root)?.problems ?? EMPTY_PROBLEMS;
}

export function getEditorProblemsSourceHealth(root: string): EditorProblemsSourceHealth {
  return projectStates.get(root)?.verificationSourceHealth ?? "healthy";
}

export function getEditorProblemsStoreSnapshot(root: string): EditorProblemsStoreSnapshot {
  return projectStates.get(root)?.snapshot ?? EMPTY_SNAPSHOT;
}

export function resetEditorProblemsStoreForTests(): void {
  projectStates.clear();
}

// Re-exported for the panel + tests so the canonical bounded/sorted snapshot is built in one place.
export { buildEditorProblemsSnapshot } from "@oscharko-dev/keiko-contracts/runtime/editor-problems";
