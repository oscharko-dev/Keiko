"use client";

// Issue #2212 (Epic #2092, ADR-0126) — the editor's run-affordance state machine. Starts and cancels
// verification runs through Issue #2211's GOVERNED route (`/api/editor/verification/*`) and reflects
// their content-free lifecycle over a SINGLE, SHARED, ref-counted same-origin SSE stream (mirroring
// the shared EventSource pattern the epic's Architecture Invariants require). It never executes
// anything itself; every run goes through the sandboxed spawn boundary on the server.
//
// The shared stream is opened LAZILY — only while any project has a run active — and closed once no
// project does, so an idle editor holds no verification connection. Run STATE is scoped per project
// root (Epic #2092 fix-up): the desktop shell supports multiple simultaneously mounted editor windows
// bound to different project roots (see WindowsRegistry/resolveBoundRoot), so a run started in one
// project's window must not appear in another project's status bar. The one physical EventSource
// connection stays shared and ref-counted across all projects (per the epic's shared-EventSource
// invariant); only the STATE it feeds is partitioned.

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type {
  EditorVerificationCatalog,
  EditorVerificationEvent,
  VerificationKind,
  VerificationReport,
} from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_VERIFICATION_EVENT_KINDS,
  isEditorVerificationEvent,
  isEditorVerificationRun,
} from "@oscharko-dev/keiko-contracts/runtime/editor-verification";
import {
  admitDirectBrowserStream,
  type DirectStreamAdmission,
} from "../../../../../lib/browser-stream-capacity";
import { reportClientDiagnostic } from "../../../../../lib/client-diagnostics";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "../../../../../lib/optional-widget-i18n";
import type { OptionalWidgetMessageKey } from "../../../../../lib/i18n-messages.optional.en";
import { createSameOriginApiEventSource } from "../../../../../lib/safe-event-source";
import { verificationVerdictLabel } from "../../../../../lib/verification-verdict";
import {
  fetchVerificationCatalog,
  mutateWorkspaceTrust,
  WORKSPACE_TRUST_CHANGED_EVENT,
  workspaceTrustEventProjectId,
} from "../../../../../lib/workspace-trust-api";
import { resolveVerificationTarget } from "./editorCommands";
import {
  getEditorProblemsSourceHealth,
  setVerificationReport,
  setVerificationSourceHealth,
  type EditorProblemsSourceHealth,
} from "./editorProblemsStore";

const RUNS_URL = "/api/editor/verification/runs";
const EVENTS_URL = "/api/editor/verification/events";
const MUTATION_HEADERS = {
  "content-type": "application/json",
  "X-Keiko-CSRF": "1",
} as const;

// The level of an outcome that stays (design-system/messages.html): a failed check is an error, a
// check that could not start, was not complete or waits on the person is a warning. A confirmation has no level and goes by itself.
type OutcomeTone = "warn" | "error";

interface EditorVerificationStatusRun {
  readonly label: string;
  readonly busy: boolean;
  readonly tone?: OutcomeTone | undefined;
  readonly announced?: boolean | undefined;
}

export interface EditorVerificationRunControls {
  readonly verificationRunning: boolean;
  readonly verifiableTarget: string | null;
  readonly statusBarRun: EditorVerificationStatusRun | null;
  readonly catalog: EditorVerificationCatalog | null;
  // True once the catalog request for the CURRENT root has completed — successfully or not (#2696).
  // A rejected request is a settled outcome, so an observer never waits on an unresolvable root.
  readonly catalogSettled: boolean;
  // `forFile` targets that file's tests instead of the active pane's file (Issue #2212 fix-up).
  readonly runFileTests: (forFile?: string) => void;
  readonly runWorkspaceVerification: (kind: VerificationKind) => void;
  readonly cancelVerification: () => void;
  /** Closes an outcome that stays in the status bar. */
  readonly dismissStatus: () => void;
  readonly trustWorkspaceScripts: () => Promise<boolean>;
  readonly revokeWorkspaceScriptTrust: () => Promise<boolean>;
}

export interface UseEditorVerificationRunOptions {
  readonly root: string;
  readonly activeFile: string | null;
}

interface SharedRunState {
  readonly running: boolean;
  /** Read at render time, so that a status that stays follows a change of language. */
  readonly text: StatusText;
  readonly tone?: OutcomeTone | undefined;
  /** An outcome that stays left the live summary after it was announced. */
  readonly announced?: boolean | undefined;
  /** What ends or re-words a blocked status: the catalog's reason, or a trust change going through. */
  readonly unblockedBy?:
    { readonly kind: VerificationKind; readonly reason: BlockedReason } | "trust" | undefined;
  /** The check outcome a blocked status covers; it is back once that status is gone. */
  readonly over?: SharedRunState | undefined;
  /** A start that failed: it says that no check ran, and no later status brings it back. */
  readonly notRun?: true;
}

// Issue #2212 fix-up (Epic #2092): how long a confirmation (passed, cancelled) owns a project's
// status slot before it goes back to IDLE, so that it does not stand there for the rest of the session.
// An outcome with a level stays; `showOutcome` says what ends it.
const VERIFICATION_STATUS_DISMISS_DELAY_MS = 4_000;
const EVENT_SOURCE_READY_TIMEOUT_MS = 10_000;
const EVENT_SOURCE_RECONNECT_INITIAL_DELAY_MS = 1_000;
const EVENT_SOURCE_RECONNECT_MAX_DELAY_MS = 4_000;
const EVENT_SOURCE_MAX_RECONNECT_ATTEMPTS = 3;
const TERMINAL_EVENT_RECONCILIATION_TIMEOUT_MS = 10_000;
const IDLE: SharedRunState = { running: false, text: () => "" };

// The words of a status, translated when it is rendered and not when it happens.
type StatusText = (t: OptionalWidgetTranslate) => string;

function verdictText(t: OptionalWidgetTranslate, verdict: string): string {
  return t("verificationVerdict.status", { verdict });
}

const STEP_KEYS: ReadonlyMap<string, OptionalWidgetMessageKey> = new Map([
  ["test", "editorVerification.kind.test"],
  ["targeted-test", "editorVerification.kind.targetedTest"],
  ["typecheck", "editorVerification.kind.typecheck"],
  ["lint", "editorVerification.kind.lint"],
  ["build", "editorVerification.kind.build"],
]);

// A step a newer server names is shown as it is rather than hidden.
function stepName(t: OptionalWidgetTranslate, kind: string): string {
  const key = STEP_KEYS.get(kind);
  return key === undefined ? kind : t(key);
}

function cancelledStatus(): SharedRunState {
  return {
    running: false,
    text: (t) => verdictText(t, t("verificationVerdict.cancelled")),
  };
}

function reportTone(report: VerificationReport): OutcomeTone | undefined {
  switch (report.overallStatus) {
    case "passed":
    case "cancelled":
      return undefined;
    // A check that was refused or did not run is no failure (verificationOverallStatus).
    case "denied":
    case "skipped":
      return "warn";
    default:
      return "error";
  }
}

interface ProjectRunState {
  state: SharedRunState;
  activeRunId: string | null;
  pendingState: SharedRunState | null;
  flushScheduled: boolean;
  dismissTimer: ReturnType<typeof setTimeout> | null;
  needsTerminalReconciliation: boolean;
  terminalReconciliationTimer: ReturnType<typeof setTimeout> | null;
  startToken: number | null;
  startSequence: number;
  // The check outcome a start replaced with "starting…": it returns when no check comes to run.
  covered: SharedRunState | undefined;
  cancelRequested: boolean;
  cancelInFlightRunId: string | null;
  // True from the moment the start POST is sent until it settles: a cancel after that point must go
  // through the run id the server returns, because the run may already exist.
  startPostInFlight: boolean;
  readonly listeners: Set<() => void>;
}

// ─── Module-level shared store (per project root) + lazily-opened shared EventSource ─────────────
const projectStates = new Map<string, ProjectRunState>();
// Populated from a run-started event's projectId (the only event carrying it) so later step/terminal
// events — which only carry runId — still route to the correct project's state.
const projectIdByRunId = new Map<string, string>();
// The verification stream has no replay/snapshot protocol. A root that had an admitted or active run
// when a live stream dropped cannot call its cached report fresh merely because HTTP reconnected; a
// terminal event must re-establish report completeness for that root.
const rootsAwaitingFreshTerminal = new Set<string>();
let sharedSource: EventSource | null = null;
let sharedSourceOpen = false;
let sharedSourceReadyPromise: Promise<boolean> | null = null;
let resolveSharedSourceReady: ((ready: boolean) => void) | null = null;
let sharedSourceReadyTimer: ReturnType<typeof setTimeout> | null = null;
let sharedSourceReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let sharedSourceReconnectAttempts = 0;
let totalListenerCount = 0;

function projectState(root: string): ProjectRunState {
  let entry = projectStates.get(root);
  if (entry === undefined) {
    entry = {
      state: IDLE,
      activeRunId: null,
      pendingState: null,
      flushScheduled: false,
      dismissTimer: null,
      needsTerminalReconciliation: false,
      terminalReconciliationTimer: null,
      startToken: null,
      startSequence: 0,
      covered: undefined,
      cancelRequested: false,
      cancelInFlightRunId: null,
      startPostInFlight: false,
      listeners: new Set(),
    };
    projectStates.set(root, entry);
  }
  return entry;
}

// Drops an idle, unsubscribed project entry so a long session that opens/closes many project
// windows does not accumulate unbounded empty map entries.
function pruneIfIdle(root: string): void {
  const entry = projectStates.get(root);
  if (
    entry?.listeners.size === 0 &&
    entry.activeRunId === null &&
    entry.startToken === null &&
    entry.dismissTimer === null &&
    entry.terminalReconciliationTimer === null &&
    (entry.pendingState ?? entry.state).tone === undefined
  ) {
    projectStates.delete(root);
  }
}

function clearDismissTimer(entry: ProjectRunState): void {
  if (entry.dismissTimer !== null) {
    clearTimeout(entry.dismissTimer);
    entry.dismissTimer = null;
  }
}

function clearTerminalReconciliationTimer(entry: ProjectRunState): void {
  if (entry.terminalReconciliationTimer === null) return;
  clearTimeout(entry.terminalReconciliationTimer);
  entry.terminalReconciliationTimer = null;
}

function scheduleDismiss(root: string, entry: ProjectRunState): void {
  clearDismissTimer(entry);
  entry.dismissTimer = setTimeout(() => {
    entry.dismissTimer = null;
    emit(root, entry, IDLE);
    pruneIfIdle(root);
  }, VERIFICATION_STATUS_DISMISS_DELAY_MS);
}

// The one way an outcome enters the status bar. A confirmation goes by itself; an outcome with a
// level stays until it is closed, the next check runs or its reason is gone. It only leaves the live
// summary, so that later saves do not announce it again.
function showOutcome(root: string, entry: ProjectRunState, next: SharedRunState): void {
  emit(root, entry, next);
  if (next.tone === undefined) scheduleDismiss(root, entry);
  else scheduleQuiet(root, entry, next);
}

function scheduleQuiet(root: string, entry: ProjectRunState, shown: SharedRunState): void {
  clearDismissTimer(entry);
  entry.dismissTimer = setTimeout(() => {
    entry.dismissTimer = null;
    if ((entry.pendingState ?? entry.state) === shown) {
      emit(root, entry, { ...shown, announced: true });
    }
    pruneIfIdle(root);
  }, VERIFICATION_STATUS_DISMISS_DELAY_MS);
}

/** Takes an outcome that stays out of the status bar, when `ends` says it is over. */
function endOutcome(root: string, ends: (state: SharedRunState) => boolean): void {
  const entry = projectStates.get(root);
  if (entry === undefined) return;
  const current = entry.pendingState ?? entry.state;
  if (current.tone === undefined || !ends(current)) return;
  clearDismissTimer(entry);
  const restored = current.over;
  if (restored === undefined) emit(root, entry, IDLE);
  else emit(root, entry, restored.running ? restored : { ...restored, announced: true });
}

function subscribe(root: string, listener: () => void): () => void {
  const entry = projectState(root);
  entry.listeners.add(listener);
  totalListenerCount += 1;
  return (): void => {
    entry.listeners.delete(listener);
    totalListenerCount -= 1;
    pruneIfIdle(root);
    if (totalListenerCount === 0) closeSharedSource();
  };
}

function getSnapshot(root: string): SharedRunState {
  return projectStates.get(root)?.state ?? IDLE;
}

// Coalesce updates: many events in one microtask produce ONE store flush per project (one render per
// subscriber), matching the pre-existing single-project coalescing behavior.
function emit(root: string, entry: ProjectRunState, next: SharedRunState): void {
  entry.pendingState = next;
  if (entry.flushScheduled) return;
  entry.flushScheduled = true;
  queueMicrotask(() => {
    entry.flushScheduled = false;
    if (entry.pendingState === null) return;
    entry.state = entry.pendingState;
    entry.pendingState = null;
    const listeners = new Set(entry.listeners);
    for (const listener of listeners) listener();
  });
}

// The editor receives the orchestrator's bounded report at completion. Map only its
// known denial prefixes to local copy. Details can include workspace or script text.
const BLOCKED_CHECK_REASONS: ReadonlyArray<readonly [string, OptionalWidgetMessageKey]> = [
  ["isolation unavailable: ", "editorVerification.blocked.isolation"],
  ["scripts changed after approval: ", "editorVerification.blocked.changed"],
  ["scripts could not be bound to the approved bytes: ", "editorVerification.blocked.binding"],
  ["memory ceiling requires complete process-tree monitoring", "editorVerification.blocked.memory"],
  [
    "Windows Workbench execution is unavailable or no longer authorized.",
    "editorVerification.blocked.windows",
  ],
  ["verification plan rejected: ", "editorVerification.blocked.plan"],
];

function blockedCheckReason(report: VerificationReport): OptionalWidgetMessageKey {
  const detail = report.results.find((result) => result.status === "denied")?.detail?.trim();
  if (!detail) return "editorVerification.blocked.missing";
  return (
    BLOCKED_CHECK_REASONS.find(([prefix]) => detail.startsWith(prefix))?.[1] ??
    "editorVerification.blocked.unknown"
  );
}

function verdictLabel(t: OptionalWidgetTranslate, report: VerificationReport): string {
  if (report.overallStatus === "denied") return verdictText(t, t(blockedCheckReason(report)));
  return verdictText(t, verificationVerdictLabel(t, report.overallStatus, report.counts.skipped));
}

function labelFor(event: EditorVerificationEvent): SharedRunState & { readonly terminal: boolean } {
  switch (event.kind) {
    case "run-started":
      return {
        running: true,
        text: (t) => t("editorVerification.starting"),
        terminal: false,
      };
    case "step-started":
      return {
        running: true,
        text: (t) => t("editorVerification.step", { step: stepName(t, event.stepKind) }),
        terminal: false,
      };
    case "step-completed":
      return {
        running: true,
        text: (t) =>
          t("editorVerification.stepDone", {
            step: stepName(t, event.stepKind),
            status:
              event.status === "denied"
                ? t("editorVerification.blocked.waiting")
                : verificationVerdictLabel(t, event.status, 0),
          }),
        terminal: false,
      };
    case "run-completed":
      return {
        running: false,
        text: (t) => verdictLabel(t, event.report),
        tone: reportTone(event.report),
        terminal: true,
      };
    case "run-cancelled":
      return { ...cancelledStatus(), terminal: true };
    case "run-failed":
      return {
        running: false,
        text: (t) => verdictText(t, t("verificationVerdict.failed")),
        tone: "error",
        terminal: true,
      };
  }
}

function adoptStartedRun(event: Extract<EditorVerificationEvent, { kind: "run-started" }>): string {
  const root = event.projectId;
  projectIdByRunId.set(event.runId, root);
  const entry = projectState(root);
  // A fresh run supersedes any pending dismiss from a PREVIOUS run's terminal label.
  clearDismissTimer(entry);
  if (entry.activeRunId !== null && entry.activeRunId !== event.runId) {
    clearTerminalReconciliationTimer(entry);
    entry.needsTerminalReconciliation = false;
    projectIdByRunId.delete(entry.activeRunId);
  }
  entry.activeRunId = event.runId;
  entry.startToken = null;
  if (entry.cancelRequested) void requestCancel(root, event.runId);
  return root;
}

function rootForTrackedRun(
  event: Exclude<EditorVerificationEvent, { kind: "run-started" }>,
): string | null {
  const root = projectIdByRunId.get(event.runId);
  if (root === undefined) return null;
  const entry = projectStates.get(root);
  return entry?.activeRunId === event.runId ? root : null;
}

function rootForEvent(event: EditorVerificationEvent): string | null {
  return event.kind === "run-started" ? adoptStartedRun(event) : rootForTrackedRun(event);
}

function settleTerminalRun(root: string, entry: ProjectRunState, runId: string): void {
  clearTerminalReconciliationTimer(entry);
  entry.needsTerminalReconciliation = false;
  entry.activeRunId = null;
  entry.startToken = null;
  entry.cancelRequested = false;
  if (entry.cancelInFlightRunId !== runId) entry.cancelInFlightRunId = null;
  projectIdByRunId.delete(runId);
  if (!hasActiveRun()) closeSharedSource();
}

function onEvent(event: EditorVerificationEvent): void {
  const root = rootForEvent(event);
  if (root === null) return;
  const entry = projectState(root);
  // Feed the latest completed report to the Problems panel (Issue #2213) — the run store is the one
  // authoritative source of the report, so the problems store never opens a second stream.
  if (event.kind === "run-completed") setVerificationReport(root, event.report);
  const view = labelFor(event);
  const next = { running: view.running, text: view.text, tone: view.tone };
  if (view.terminal) {
    rootsAwaitingFreshTerminal.delete(root);
    setVerificationSourceHealth(root, "healthy");
    settleTerminalRun(root, entry, event.runId);
    showOutcome(root, entry, next);
  } else {
    scheduleTerminalReconciliation(root, entry);
    emit(root, entry, next);
  }
}

function onMessage(message: MessageEvent<string>): void {
  try {
    const parsed: unknown = JSON.parse(message.data);
    if (isEditorVerificationEvent(parsed)) onEvent(parsed);
  } catch {
    // A malformed frame is ignored; the shared stream stays open for the next event.
  }
}

function settleSharedSourceReady(ready: boolean): void {
  if (sharedSourceReadyTimer !== null) clearTimeout(sharedSourceReadyTimer);
  sharedSourceReadyTimer = null;
  const resolve = resolveSharedSourceReady;
  resolveSharedSourceReady = null;
  sharedSourceReadyPromise = null;
  resolve?.(ready);
}

function sourceDependentRoots(): readonly string[] {
  return [...projectStates.entries()]
    .filter(([, entry]) => entry.activeRunId !== null || entry.startToken !== null)
    .map(([root]) => root);
}

function setDependentSourceHealth(health: EditorProblemsSourceHealth): void {
  for (const root of sourceDependentRoots()) setVerificationSourceHealth(root, health);
}

function reconcileActiveRunAfterSourceFailure(root: string, entry: ProjectRunState): void {
  const runId = entry.activeRunId;
  if (runId === null) return;
  clearTerminalReconciliationTimer(entry);
  entry.needsTerminalReconciliation = false;
  projectIdByRunId.delete(runId);
  rootsAwaitingFreshTerminal.add(root);
  entry.activeRunId = null;
  entry.startToken = null;
  entry.cancelRequested = false;
  entry.cancelInFlightRunId = null;
  const text: StatusText = (t) => t("editorVerification.statusUnknown");
  showOutcome(root, entry, { running: false, text, tone: "warn" });
  if (!hasActiveRun()) closeSharedSource();
}

function scheduleTerminalReconciliation(root: string, entry: ProjectRunState): void {
  const runId = entry.activeRunId;
  if (runId === null || !entry.needsTerminalReconciliation) return;
  // This is an inactivity deadline, not a fixed post-reconnect lifetime. Every legitimate
  // nonterminal frame proves the recovered stream is still making progress and re-arms the bound.
  clearTerminalReconciliationTimer(entry);
  entry.terminalReconciliationTimer = setTimeout(() => {
    entry.terminalReconciliationTimer = null;
    if (entry.activeRunId !== runId || !entry.needsTerminalReconciliation) return;
    setVerificationSourceHealth(root, "failed");
    reconcileActiveRunAfterSourceFailure(root, entry);
  }, TERMINAL_EVENT_RECONCILIATION_TIMEOUT_MS);
}

function terminallyReconcileSourceFailure(): void {
  for (const root of sourceDependentRoots()) {
    const entry = projectStates.get(root);
    setVerificationSourceHealth(root, "failed");
    if (entry !== undefined) reconcileActiveRunAfterSourceFailure(root, entry);
  }
  closeSharedSource();
}

function rememberUncertainRoots(): void {
  for (const root of sourceDependentRoots()) {
    rootsAwaitingFreshTerminal.add(root);
    const entry = projectStates.get(root);
    if (entry !== undefined) entry.needsTerminalReconciliation = true;
  }
}

function settleConnectedSourceHealth(): void {
  for (const root of sourceDependentRoots()) {
    const entry = projectStates.get(root);
    const awaitingTerminal = rootsAwaitingFreshTerminal.has(root);
    setVerificationSourceHealth(root, awaitingTerminal ? "failed" : "healthy");
    if (awaitingTerminal && entry !== undefined) scheduleTerminalReconciliation(root, entry);
  }
}

function clearSharedSourceReconnectTimer(): void {
  if (sharedSourceReconnectTimer === null) return;
  clearTimeout(sharedSourceReconnectTimer);
  sharedSourceReconnectTimer = null;
}

function waitForSharedSource(): Promise<boolean> {
  if (sharedSourceOpen) return Promise.resolve(true);
  if (sharedSourceReadyPromise !== null) return sharedSourceReadyPromise;
  sharedSourceReadyPromise = new Promise<boolean>((resolve) => {
    resolveSharedSourceReady = resolve;
  });
  return sharedSourceReadyPromise;
}

// The handshake deadline starts when a slot admitted the connection, never while the stream still
// queues for one: a waiting stream is shown as waiting, not torn down as failed to start.
function armSharedSourceReadyTimer(): void {
  if (sharedSourceReadyTimer !== null) clearTimeout(sharedSourceReadyTimer);
  sharedSourceReadyTimer = setTimeout(() => {
    if (sharedSourceOpen) return;
    // Neither an initial handshake nor a replacement connection may remain "reconnecting"
    // forever. Preserve cached Problems rows, surface failed health, and stop this bounded cycle.
    terminallyReconcileSourceFailure();
  }, EVENT_SOURCE_READY_TIMEOUT_MS);
}

// The status each waiting root had before the wait, so a wait that ends, with or without an
// admission, puts back exactly what it replaced, and the waiting status that replaced it.
const waitingRoots = new Map<string, { previous: SharedRunState; shown: SharedRunState }>();
// A wait episode is on: a root that starts a run during it joins it.
let waitEpisodeActive = false;

// Only roots that depend on the stream (a run starting, or one whose stream must reconnect) show
// the wait; a subscribed root with nothing to run never does.
function joinWait(root: string): void {
  const entry = projectStates.get(root);
  if (entry === undefined || waitingRoots.has(root)) return;
  const waiting: StatusText = (t) => t("editorVerification.waiting");
  const shown = {
    running: true,
    text: waiting,
  };
  waitingRoots.set(root, { previous: entry.pendingState ?? entry.state, shown });
  emit(root, entry, shown);
}

function showWaiting(): void {
  waitEpisodeActive = true;
  for (const root of sourceDependentRoots()) joinWait(root);
}

// A status another event already replaced is left alone: only the wait's own status is undone.
function endWaiting(): void {
  for (const [root, { previous, shown }] of waitingRoots) {
    const entry = projectStates.get(root);
    const current = entry?.pendingState ?? entry?.state;
    if (entry === undefined) continue;
    if (current === shown) emit(root, entry, previous);
    else if (current?.over === shown) emit(root, entry, { ...current, over: previous });
  }
  waitingRoots.clear();
  waitEpisodeActive = false;
}

function reconnectDelay(): number {
  return Math.min(
    EVENT_SOURCE_RECONNECT_MAX_DELAY_MS,
    EVENT_SOURCE_RECONNECT_INITIAL_DELAY_MS * 2 ** sharedSourceReconnectAttempts,
  );
}

function scheduleSharedSourceReconnect(): void {
  if (!hasActiveRun() || sharedSourceReconnectTimer !== null) return;
  if (sharedSourceReconnectAttempts >= EVENT_SOURCE_MAX_RECONNECT_ATTEMPTS) {
    terminallyReconcileSourceFailure();
    return;
  }
  const delay = reconnectDelay();
  sharedSourceReconnectAttempts += 1;
  sharedSourceReconnectTimer = setTimeout(() => {
    sharedSourceReconnectTimer = null;
    createSharedSource();
  }, delay);
}

// Releases the connection the shared verification stream holds outside the shared stream pool.
let sharedSourceAdmission: DirectStreamAdmission | null = null;

function releaseSharedSourceBudget(): void {
  const admission = sharedSourceAdmission;
  sharedSourceAdmission = null;
  admission?.release();
}

function handleSharedSourceLoss(source: EventSource): void {
  if (sharedSource !== source) return;
  if (sharedSourceOpen) rememberUncertainRoots();
  sharedSource = null;
  sharedSourceOpen = false;
  source.close();
  releaseSharedSourceBudget();
  setDependentSourceHealth("reconnecting");
  scheduleSharedSourceReconnect();
}

function createSharedSource(): void {
  if (sharedSource !== null || sharedSourceAdmission?.active === true || !hasActiveRun()) return;
  // The stream opens only once an origin-wide connection slot admits it (see the capacity module).
  // An essential stream that never yields: it exists only while a run is active, and a closed
  // stream would lose the run's terminal event, which the server cannot replay.
  sharedSourceAdmission = admitDirectBrowserStream(connectSharedSource, {
    nonReplayable: true,
    onWaiting: (waiting) => {
      if (waiting) showWaiting();
      else endWaiting();
    },
  });
  void waitForSharedSource();
}

function connectSharedSource(): void {
  if (sharedSource !== null || !hasActiveRun()) {
    queueMicrotask(releaseSharedSourceBudget);
    return;
  }
  let source: EventSource | null;
  try {
    source = createSameOriginApiEventSource(EVENTS_URL);
  } catch {
    reportClientDiagnostic("[keiko] editor verification stream could not be created", {
      errorKind: "unavailable",
    });
    source = null;
  }
  if (source === null) {
    queueMicrotask(releaseSharedSourceBudget);
    setDependentSourceHealth("reconnecting");
    scheduleSharedSourceReconnect();
    return;
  }
  sharedSource = source;
  sharedSourceOpen = false;
  source.addEventListener("open", () => {
    if (sharedSource !== source) return;
    sharedSourceOpen = true;
    sharedSourceReconnectAttempts = 0;
    settleConnectedSourceHealth();
    settleSharedSourceReady(true);
  });
  source.addEventListener("error", () => handleSharedSourceLoss(source));
  for (const kind of EDITOR_VERIFICATION_EVENT_KINDS) {
    source.addEventListener(`verification:${kind}`, onMessage as EventListener);
  }
  // Reconnects are opened by a timer rather than a caller awaiting openSharedSource(), so the
  // recovery cycle keeps a bounded handshake timeout even when a run is already active.
  void waitForSharedSource();
  armSharedSourceReadyTimer();
}

function openSharedSource(): Promise<boolean> {
  if (sharedSource === null && sharedSourceReconnectTimer === null) createSharedSource();
  return waitForSharedSource();
}

function closeSharedSource(): void {
  const source = sharedSource;
  sharedSource = null;
  sharedSourceOpen = false;
  clearSharedSourceReconnectTimer();
  sharedSourceReconnectAttempts = 0;
  source?.close();
  releaseSharedSourceBudget();
  settleSharedSourceReady(false);
}

function hasActiveRun(): boolean {
  return [...projectStates.values()].some(
    (entry) => entry.activeRunId !== null || entry.startToken !== null,
  );
}

// The outcome a new blocked status must not lose: one that stays and follows no reason of its own.
function coveredOutcome(state: SharedRunState): SharedRunState | undefined {
  if (state.unblockedBy !== undefined || state.notRun === true) return state.over;
  return state.tone === undefined ? undefined : state;
}

// A check that did not get to run waits on the person: a warning, never a failure.
function showBlockedStatus(
  root: string,
  text: StatusText,
  unblockedBy?: SharedRunState["unblockedBy"],
): void {
  const entry = projectState(root);
  const current = entry.pendingState ?? entry.state;
  const running = current.running;
  const over = running ? (current.over ?? current) : coveredOutcome(current);
  showOutcome(root, entry, { running, text, tone: "warn", unblockedBy, over });
}

function failStart(root: string, entry: ProjectRunState, token: number): void {
  if (entry.startToken !== token) return;
  clearTerminalReconciliationTimer(entry);
  entry.needsTerminalReconciliation = false;
  entry.startToken = null;
  entry.activeRunId = null;
  entry.cancelRequested = false;
  if (!hasActiveRun()) closeSharedSource();
  const text: StatusText = (t) => t("editorVerification.startFailed");
  const failed: SharedRunState = { running: false, text, tone: "warn", notRun: true };
  showOutcome(root, entry, { ...failed, over: entry.covered });
}

async function postRun(
  root: string,
  kinds: readonly VerificationKind[],
  token: number,
  targetPath?: string,
): Promise<void> {
  const entry = projectState(root);
  entry.startPostInFlight = true;
  try {
    const response = await fetch(RUNS_URL, {
      method: "POST",
      headers: MUTATION_HEADERS,
      body: JSON.stringify({
        projectId: root,
        kinds,
        ...(targetPath === undefined ? {} : { targetPath }),
      }),
    });
    if (!response.ok) throw new Error("verification start rejected");
    const payload: unknown = await response.json();
    if (!isEditorVerificationRun(payload) || payload.projectId !== root) {
      throw new Error("malformed verification run");
    }
    if (entry.startToken !== token) return;
    entry.startToken = null;
    entry.activeRunId = payload.runId;
    projectIdByRunId.set(payload.runId, root);
    scheduleTerminalReconciliation(root, entry);
    if (entry.cancelRequested) void requestCancel(root, payload.runId);
  } catch {
    failStart(root, entry, token);
  } finally {
    entry.startPostInFlight = false;
  }
}

async function startAfterStreamReady(
  root: string,
  kinds: readonly VerificationKind[],
  entry: ProjectRunState,
  token: number,
  targetPath?: string,
): Promise<void> {
  const ready = await openSharedSource();
  // A start cancelled while it waited for a stream slot never reaches the server.
  if (entry.startToken !== token) return;
  if (!ready) {
    setVerificationSourceHealth(root, "failed");
    failStart(root, entry, token);
    return;
  }
  setVerificationSourceHealth(root, rootsAwaitingFreshTerminal.has(root) ? "failed" : "healthy");
  await postRun(root, kinds, token, targetPath);
}

function startRun(root: string, kinds: readonly VerificationKind[], targetPath?: string): void {
  if (root.length === 0) return;
  if (rootsAwaitingFreshTerminal.has(root) && getEditorProblemsSourceHealth(root) === "healthy") {
    rootsAwaitingFreshTerminal.delete(root);
  }
  const entry = projectState(root);
  if (entry.startToken !== null || entry.activeRunId !== null || entry.state.running) return;
  clearDismissTimer(entry);
  entry.covered = coveredOutcome(entry.pendingState ?? entry.state);
  entry.startSequence += 1;
  entry.startToken = entry.startSequence;
  entry.cancelRequested = false;
  if (sharedSourceReconnectAttempts > 0) setVerificationSourceHealth(root, "reconnecting");
  emit(root, entry, { running: true, text: (t) => t("editorVerification.starting") });
  if (waitEpisodeActive) joinWait(root);
  void startAfterStreamReady(root, kinds, entry, entry.startToken, targetPath);
}

function isDeleteAcknowledgement(value: unknown): value is { readonly ok: true } {
  return typeof value === "object" && value !== null && "ok" in value && value.ok === true;
}

function acknowledgeCancel(root: string, entry: ProjectRunState, runId: string): void {
  if (entry.activeRunId !== null && entry.activeRunId !== runId) return;
  if (entry.startToken !== null) return;
  if (entry.activeRunId === runId) {
    entry.activeRunId = null;
    projectIdByRunId.delete(runId);
    if (!hasActiveRun()) closeSharedSource();
  }
  entry.cancelRequested = false;
  clearTerminalReconciliationTimer(entry);
  entry.needsTerminalReconciliation = false;
  rootsAwaitingFreshTerminal.delete(root);
  setVerificationSourceHealth(root, "healthy");
  if (entry.cancelInFlightRunId === runId) entry.cancelInFlightRunId = null;
  showOutcome(root, entry, cancelledStatus());
}

async function requestCancel(root: string, runId: string): Promise<void> {
  const entry = projectStates.get(root);
  if (entry === undefined || entry.cancelInFlightRunId === runId) return;
  const sequence = entry.startSequence;
  entry.cancelInFlightRunId = runId;
  try {
    const response = await fetch(`${RUNS_URL}/${encodeURIComponent(runId)}`, {
      method: "DELETE",
      headers: MUTATION_HEADERS,
    });
    if (!response.ok) throw new Error("verification cancel rejected");
    const payload: unknown = await response.json();
    if (!isDeleteAcknowledgement(payload)) throw new Error("malformed cancel response");
    if (entry.startSequence === sequence) acknowledgeCancel(root, entry, runId);
  } catch {
    if (entry.activeRunId === runId) {
      const text: StatusText = (t) => t("editorVerification.cancelFailed");
      emit(root, entry, { running: true, text });
    }
  } finally {
    if (entry.cancelInFlightRunId === runId) entry.cancelInFlightRunId = null;
  }
}

// A start still waiting for its stream slot has sent nothing: drop it locally, give the shared
// admission back when no other root depends on it, and settle as cancelled. No check ran, so the
// outcome of an earlier check that was still open comes back instead.
function cancelPendingStart(root: string, entry: ProjectRunState): void {
  entry.startToken = null;
  entry.cancelRequested = false;
  if (!hasActiveRun()) closeSharedSource();
  if (entry.covered === undefined) showOutcome(root, entry, cancelledStatus());
  else emit(root, entry, { ...entry.covered, announced: true });
}

function cancelRun(root: string): void {
  const entry = projectStates.get(root);
  if (entry === undefined) return;
  if (entry.startToken !== null && entry.activeRunId === null && !entry.startPostInFlight) {
    cancelPendingStart(root, entry);
    return;
  }
  entry.cancelRequested = true;
  if (entry.activeRunId !== null) {
    clearDismissTimer(entry);
    emit(root, entry, { running: true, text: (t) => t("editorVerification.cancelling") });
    void requestCancel(root, entry.activeRunId);
  }
}

// Exposed for hermetic tests to reset the module singleton between cases.
export function resetEditorVerificationRunStateForTests(): void {
  closeSharedSource();
  for (const entry of projectStates.values()) {
    clearDismissTimer(entry);
    clearTerminalReconciliationTimer(entry);
  }
  projectStates.clear();
  projectIdByRunId.clear();
  rootsAwaitingFreshTerminal.clear();
  waitingRoots.clear();
  waitEpisodeActive = false;
  totalListenerCount = 0;
}

function catalogAllows(catalog: EditorVerificationCatalog | null, kind: VerificationKind): boolean {
  const entry = catalog?.kinds.find((candidate) => candidate.kind === kind);
  return entry?.available === true && entry.trustState === "trusted";
}

type BlockedReason = "trust" | "unavailable";

// Why the catalog does not allow a check, or nothing when it does.
function blockedReason(
  catalog: EditorVerificationCatalog | null,
  kind: VerificationKind,
): BlockedReason | undefined {
  if (catalogAllows(catalog, kind)) return undefined;
  const entry = catalog?.kinds.find((candidate) => candidate.kind === kind);
  return entry?.trustState === "approval-required" ? "trust" : "unavailable";
}

function showUnavailable(root: string, kind: VerificationKind, reason: BlockedReason): void {
  const text: StatusText = (t) =>
    reason === "trust"
      ? t("editorVerification.trustRequired")
      : t("editorVerification.unavailable", { kind: stepName(t, kind) });
  showBlockedStatus(root, text, { kind, reason });
}

// A blocked status says what the catalog says now, and goes once the check is allowed.
function followCatalog(root: string, catalog: EditorVerificationCatalog): void {
  const entry = projectStates.get(root);
  const blocked = (entry?.pendingState ?? entry?.state)?.unblockedBy;
  if (blocked === undefined || blocked === "trust") return;
  const reason = blockedReason(catalog, blocked.kind);
  if (reason === blocked.reason) return;
  if (reason === undefined) endOutcome(root, () => true);
  else showUnavailable(root, blocked.kind, reason);
}

// A trust change that went through, from any surface and also while no editor is open, ends the one
// that had failed.
function endFailedTrust(event: Event): void {
  const root = workspaceTrustEventProjectId(event);
  if (root !== null) endOutcome(root, ({ unblockedBy }) => unblockedBy === "trust");
}

if (typeof window !== "undefined") {
  window.addEventListener(WORKSPACE_TRUST_CHANGED_EVENT, endFailedTrust);
}

async function updateWorkspaceTrust(
  root: string,
  action: "grant" | "revoke",
  resetCatalog: () => void,
): Promise<boolean> {
  try {
    await mutateWorkspaceTrust(root, action);
    // The mutation response confirms only the trust decision. Keep every execution affordance
    // closed until the change event below has refreshed the complete server-owned catalog.
    resetCatalog();
    return true;
  } catch {
    showBlockedStatus(root, (t) => t("editorVerification.trustFailed"), "trust");
    return false;
  }
}

// The words are translated on every render, so that a status that stays follows a change of language
// and the arrival of that language's messages.
function useStatusBarRun(state: SharedRunState): EditorVerificationStatusRun | null {
  const t = useOptionalWidgetTranslate();
  const label = state.text(t);
  if (label.length === 0) return null;
  return { label, busy: state.running, tone: state.tone, announced: state.announced };
}

export function useEditorVerificationRun(
  options: UseEditorVerificationRunOptions,
): EditorVerificationRunControls {
  const { root, activeFile } = options;
  const rootSubscribe = useCallback((listener: () => void) => subscribe(root, listener), [root]);
  const rootGetSnapshot = useCallback(() => getSnapshot(root), [root]);
  const state = useSyncExternalStore(rootSubscribe, rootGetSnapshot, rootGetSnapshot);
  const verifiableTarget = useMemo(() => resolveVerificationTarget(activeFile), [activeFile]);
  const [catalog, setCatalog] = useState<EditorVerificationCatalog | null>(null);
  const [lastCatalogRoot, setLastCatalogRoot] = useState(root);
  const [catalogSettled, setCatalogSettled] = useState(false);
  if (lastCatalogRoot !== root) {
    // React's documented "adjust state when a prop changes" idiom, deliberately during render.
    // The catalog AND its settled flag are invalidated here rather than in the effect below,
    // because an effect-based reset lands one commit late. That commit would pair the newly bound
    // root with the PREVIOUS root's catalog, and `catalog.workspaceTrust` drives both the initial
    // trust prompt and the `data-trust-settled` readiness signal — so a root switch could raise a
    // prompt for the new root off the old root's trust state (#2696). Adjusting during render
    // re-renders before commit, so no committed render can observe that pairing, and a re-bound
    // root (A -> unbound -> A) cannot inherit the previous binding's "settled" either. It
    // introduces no true -> false -> true flicker for a polling observer.
    setLastCatalogRoot(root);
    setCatalogSettled(false);
    setCatalog(null);
  }

  useEffect(() => {
    if (root.length === 0) return undefined;
    const controller = new AbortController();
    void fetchVerificationCatalog(root, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setCatalog(next);
        setCatalogSettled(true);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setCatalog(null);
        // A rejected catalog (unregistered project, malformed payload) is a settled outcome:
        // no trust prompt will ever be raised for this root, so observers must not keep waiting.
        setCatalogSettled(true);
      });
    return () => controller.abort();
  }, [root]);

  useEffect(() => {
    if (root.length === 0) return undefined;
    // Same staleness guard as the neighboring effect (698): a root switch
    // during an in-flight trust refetch must not let the OLD root's catalog
    // overwrite the NEW root's already-fetched one — the parent widget can
    // self-dispatch this event via trust/revoke immediately before switching.
    const controller = new AbortController();
    const onTrustChanged = (event: Event): void => {
      if (workspaceTrustEventProjectId(event) !== root) return;
      void fetchVerificationCatalog(root, controller.signal)
        .then((next) => {
          if (!controller.signal.aborted) setCatalog(next);
        })
        .catch(() => {
          if (!controller.signal.aborted) setCatalog(null);
        });
    };
    window.addEventListener(WORKSPACE_TRUST_CHANGED_EVENT, onTrustChanged);
    return () => {
      controller.abort();
      window.removeEventListener(WORKSPACE_TRUST_CHANGED_EVENT, onTrustChanged);
    };
  }, [root]);

  const runKind = useCallback(
    (kind: VerificationKind, targetPath?: string): void => {
      const reason = blockedReason(catalog, kind);
      if (reason === undefined) startRun(root, [kind], targetPath);
      else showUnavailable(root, kind, reason);
    },
    [catalog, root],
  );

  const runWorkspaceVerification = useCallback(
    (kind: VerificationKind): void => {
      runKind(kind);
    },
    [runKind],
  );

  // Issue #2212 fix-up: an optional `forFile` targets a SPECIFIC file (e.g. the file a diff-review
  // surface is actually reviewing) instead of the pane's active file, so a multi-surface reviewer
  // (agent changeset/patch review, rename review) never silently verifies the wrong file. Omitting it
  // preserves the original "verify the active pane's file" behavior for the palette/status-bar case.
  const runFileTests = useCallback(
    (forFile?: string): void => {
      const target = forFile === undefined ? verifiableTarget : resolveVerificationTarget(forFile);
      if (target !== null) runKind("targeted-test", target);
    },
    [runKind, verifiableTarget],
  );

  const cancelVerification = useCallback((): void => {
    cancelRun(root);
  }, [root]);

  const dismissStatus = useCallback((): void => {
    endOutcome(root, () => true);
  }, [root]);

  const trustWorkspaceScripts = useCallback(async (): Promise<boolean> => {
    return root.length > 0 ? updateWorkspaceTrust(root, "grant", () => setCatalog(null)) : false;
  }, [root]);

  const revokeWorkspaceScriptTrust = useCallback(async (): Promise<boolean> => {
    return root.length > 0 ? updateWorkspaceTrust(root, "revoke", () => setCatalog(null)) : false;
  }, [root]);

  // A blocked status follows each catalog answer.
  useEffect(() => {
    if (catalog !== null) followCatalog(root, catalog);
  }, [root, catalog]);

  const statusBarRun = useStatusBarRun(state);

  return {
    verificationRunning: state.running,
    verifiableTarget,
    statusBarRun,
    catalog,
    catalogSettled,
    runFileTests,
    runWorkspaceVerification,
    cancelVerification,
    dismissStatus,
    trustWorkspaceScripts,
    revokeWorkspaceScriptTrust,
  };
}
