"use client";

// A Code task run mutates files through the same governed editor-agent bridge a human's Editor
// window uses (ADR-0060/ADR-0061): the browser, not the server, owns applying a mutation, and a
// live bridge session bound to the run's workspace root must exist before `keiko_changeset_edit`
// can ever succeed. Before this hook, only the Editor window registered such a session, so a Code
// task started from the Coding Workbench alone could approve a file-edit permission forever
// without ever landing a change. This hook registers a headless bridge session for the active run's
// workspace root, so edits work without the operator separately opening the Editor.
//
// `applyChangeset` is deliberately the only action type this hook handles: it is the one write
// action type exempt from the "must match the active open buffer" precondition (contracts:
// `EDITOR_AGENT_ACTIVE_BUFFER_ACTION_TYPES`), so it needs no open file/pane to execute. Every other
// action type the generic dispatcher supports is either not applicable headless (format/save/
// applyTextEdits/applyPatch/setSelection/splitPane/moveTab) or already fails closed with a
// structured "Provider unavailable" descriptor when its controller is left undefined.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES,
  workbenchEditSessionId,
  EDITOR_AGENT_SCHEMA_VERSION,
} from "@oscharko-dev/keiko-contracts/editor-agent";
import {
  postEditorAgentResult,
  postEditorAgentResultRequest,
  useEditorAgentBridge,
  type EditorAgentActionControllers,
} from "@/app/components/desktop/widgets/cards/editorAgentBridge";
import {
  parseUnifiedDiff,
  type DiffParseResult,
} from "@/app/components/desktop/widgets/cards/shared/diffParser";
import { ApiError, postEditorAgentSessionSnapshot } from "./api";
import { useWorkbenchSlot } from "./workbench-slot";
import { reportClientDiagnostic, type ClientDiagnosticMeta } from "./client-diagnostics";
import { reportCodingWorkbenchInteraction } from "./coding-workbench-interaction";
import { clientErrorEvidence } from "./client-error-evidence";
import { bffRequestErrorKind } from "./http";
import { useRunLockedRoot } from "./useCodingWorkbenchChanges";
import type {
  EditorAgentAction,
  EditorAgentActionResult,
  EditorAgentActionResultRequest,
  EditorAgentSessionSnapshot,
  EditorAgentSnapshotResponse,
} from "./types";

/**
 * F-09a: the machine facts of the failure that stopped a changeset decision from reaching the run.
 * Before this existed, `attemptDecision` ended in a bare `catch { return false }` that discarded the
 * error outright, so the surfaced alert could only say "something failed" — the operator had no code
 * to act on and no correlation id to report, on the one action that blocks the run's file write.
 */
export interface CodingWorkbenchDecisionFailure {
  readonly code: string;
  readonly correlationId?: string;
}

export interface CodingWorkbenchChangesetReview {
  readonly actionId: string;
  readonly diff: DiffParseResult;
  /** True while a prior decision on this same review is still being confirmed with the server. */
  readonly deciding: boolean;
  /**
   * True after a decision could not be confirmed even after the retry and forced-reconnect
   * escalation. The review stays visible with this flag set — never cleared silently — so the
   * operator sees a clear signal to retry instead of the review vanishing as if it had gone
   * through while the underlying tool call is actually still unresolved.
   */
  readonly deliveryFailed: boolean;
  /** The last delivery failure's code and correlation id. Non-null exactly when `deliveryFailed`. */
  readonly deliveryFailure: CodingWorkbenchDecisionFailure | null;
}

// The bridge's live SSE connection can be mid-reconnect (e.g. a snapshot refresh rotated its
// capability) at the exact moment a human clicks Approve/Deny; the server then answers a
// transient `BRIDGE_LEASE_INACTIVE` 409 rather than accepting the result. A short bounded retry
// absorbs that window instead of leaving the run's tool call to time out over a race the operator
// had no part in and cannot see.
const DECISION_RETRY_DELAYS_MS = [150, 400, 900] as const;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// The review's only "failed" decision is the human's Reject, and it says so: the server reads a
// failed result as the human's decision only with `reviewDecision` (PR #3625 review).
function decisionRequest(
  action: EditorAgentAction,
  status: "succeeded" | "failed",
  message: string | undefined,
): EditorAgentActionResultRequest {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    kind: "result",
    ...(status === "failed" ? { reviewDecision: "rejected" } : {}),
    result: {
      schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
      actionId: action.actionId,
      sessionId: action.sessionId,
      ...(action.rootBinding === undefined
        ? {}
        : {
            rootAttribution: {
              rootRef: action.rootBinding.rootRef,
              rootIdentityDigest: action.rootBinding.rootIdentityDigest,
            },
          }),
      status,
      ...(message === undefined ? {} : { message }),
    },
  };
}

type ReviewNotice = "expired" | "unconfirmed";

/** A closed review cannot be retried, even when its final result was lost. */
type DecisionOutcome =
  | { readonly settled: true; readonly notice?: ReviewNotice | undefined }
  | { readonly settled: false; readonly failure: CodingWorkbenchDecisionFailure };

/** A fetch that never reached the BFF: distinct from a BFF that answered and refused. */
const DECISION_UNREACHABLE_CODE = "EDITOR_CHANGESET_DECISION_UNREACHABLE";
/** Anything else, e.g. the bridge decision capability missing for this session. */
const DECISION_FAILED_CODE = "EDITOR_CHANGESET_DECISION_FAILED";

function decisionFailure(error: unknown): CodingWorkbenchDecisionFailure {
  if (error instanceof ApiError) {
    return error.correlationId === undefined
      ? { code: error.code }
      : { code: error.code, correlationId: error.correlationId };
  }
  return { code: error instanceof TypeError ? DECISION_UNREACHABLE_CODE : DECISION_FAILED_CODE };
}

function reviewExpired(result: EditorAgentActionResult): boolean {
  return (
    result.status === "failed" &&
    (result.failure?.code === "CANCELLED" || result.failure?.code === "TIMED_OUT")
  );
}

async function attemptDecision(
  action: EditorAgentAction,
  status: "succeeded" | "failed",
  message: string | undefined,
): Promise<DecisionOutcome> {
  try {
    const response = await postEditorAgentResultRequest(
      action,
      decisionRequest(action, status, message),
    );
    return { settled: true, notice: reviewExpired(response.result) ? "expired" : undefined };
  } catch (error) {
    // A disconnected lease may reconnect. A review the server already retired cannot.
    if (
      error instanceof ApiError &&
      error.status === 409 &&
      error.code === "ACTION_RESULT_NOT_PENDING"
    ) {
      return { settled: true, notice: "unconfirmed" };
    }
    return { settled: false, failure: decisionFailure(error) };
  }
}

async function submitDecisionWithRetry(
  action: EditorAgentAction,
  status: "succeeded" | "failed",
  message: string | undefined,
  isCurrent: () => boolean,
  attempt = 0,
): Promise<DecisionOutcome> {
  const outcome = await attemptDecision(action, status, message);
  const delay = DECISION_RETRY_DELAYS_MS[attempt];
  if (outcome.settled || delay === undefined) return outcome;
  if (!isCurrent()) return outcome;
  await wait(delay);
  return isCurrent()
    ? submitDecisionWithRetry(action, status, message, isCurrent, attempt + 1)
    : outcome;
}

async function deliverReviewDecision(
  action: EditorAgentAction,
  status: "succeeded" | "failed",
  message: string | undefined,
  isCurrent: () => boolean,
  reconnect: () => Promise<void>,
): Promise<DecisionOutcome> {
  const submit = (): Promise<DecisionOutcome> =>
    submitDecisionWithRetry(action, status, message, isCurrent);
  const outcome = await submit();
  if (outcome.settled || !isCurrent()) return outcome;
  await reconnect();
  return isCurrent() ? submit() : outcome;
}

// Reconnect delays: long enough for the disabled-effect's cleanup (unsubscribe, close the SSE
// stream) and the re-enabled effect's setup (fresh snapshot registration, new SSE stream) to each
// commit as their own render — two synchronous `setState` calls in one tick would just batch into
// one render and skip the teardown entirely.
const FORCE_RECONNECT_SETTLE_MS = 120;
// Lab 2026-09-26: a second tab on the same run cannot take the run's bridge lease while the first
// tab's stream holds it, so every registration of the second tab is refused — and the fixed retry
// re-registered about four times a second, for as long as the run stayed active. Each consecutive
// failure now doubles the wait before the next attempt, up to this ceiling, so a refused tab keeps
// trying (it takes over once the other tab lets go) without hammering the server.
const MAX_REGISTRATION_RETRY_DELAY_MS = 30_000;

// A refused lease (a second tab on the run: 403) and a lost connection are told apart by the closed
// kind and class; the refused request's own id joins the server's line with its status and code,
// and the run is the parent (PR #3625 review).
function registrationFailureMeta(error: unknown, runId: string | undefined): ClientDiagnosticMeta {
  return {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
    ...(error instanceof ApiError && error.correlationId !== undefined
      ? { correlationId: error.correlationId }
      : {}),
    ...(runId === undefined ? {} : { parentCorrelationId: runId }),
  };
}

// #4117: the server refuses a root its boundary does not admit (a project folder replaced at the
// same path keeps its recorded identity) and a lease another tab holds. Both are closed outcomes, not
// browser failures: they travel as an info interaction under the refused request's correlation.
// Only a held lease can clear by itself, so only it is retried; a root refusal holds until the run
// or its root changes, instead of re-registering for as long as the run stays active.
const ROOT_BOUNDARY_REFUSAL_CODES: ReadonlySet<string> = new Set([
  "EDITOR_AGENT_ROOT_BINDING_INVALID",
  "EDITOR_AGENT_ROOT_BINDING_REQUIRED",
  "EDITOR_AGENT_DECOMPOSE_PER_ROOT",
]);

function registrationRefusal(error: unknown): "root-boundary" | "lease" | undefined {
  if (!(error instanceof ApiError) || error.status !== 403) return undefined;
  if (ROOT_BOUNDARY_REFUSAL_CODES.has(error.code)) return "root-boundary";
  return error.code === "BRIDGE_CAPABILITY_INVALID" ? "lease" : undefined;
}

function reportRegistrationFailure(error: unknown, runId: string | undefined): void {
  const refusal = registrationRefusal(error);
  if (refusal === undefined) {
    reportClientDiagnostic(
      "[keiko] coding workbench bridge registration failed; retrying with backoff",
      registrationFailureMeta(error, runId),
    );
    return;
  }
  reportCodingWorkbenchInteraction(
    { interaction: "bridge-registration-refused", refusal },
    error instanceof ApiError ? error.correlationId : undefined,
    runId,
  );
}

function registrationRetryDelayMs(consecutiveFailures: number): number {
  const exponent = Math.max(0, consecutiveFailures - 1);
  return Math.min(FORCE_RECONNECT_SETTLE_MS * 2 ** exponent, MAX_REGISTRATION_RETRY_DELAY_MS);
}

export interface UseCodingWorkbenchEditorBridgeInput {
  /** The task workspace's currently active absolute root, or null when none is bound. This is the
   * shell's LIVE root, not necessarily the run's own — the hook locks onto the run's root itself
   * (workbench audit, 2026-09-03) via `useRunLockedRoot`. */
  readonly root: string | null;
  readonly runId: string | undefined;
  /** True only while a run is live enough to receive tool-call actions. */
  readonly active: boolean;
  /**
   * The run's own verified root (`useCodingWorkbenchRunWorkspace`): the session registers for it
   * alone, never for the live root, and none while it is unresolved (#3381, #4698 review).
   */
  readonly runRoot: string | null;
}

export interface UseCodingWorkbenchEditorBridgeResult {
  readonly pendingReview: CodingWorkbenchChangesetReview | null;
  readonly reviewExpired: boolean;
  readonly reviewUnconfirmed: boolean;
  readonly approve: () => void;
  readonly deny: () => void;
  /** Repeats the last approve/deny decision after a `deliveryFailed` review. */
  readonly retry: () => void;
  /**
   * True while the run is active but the headless bridge session could not be registered (its
   * last `registerSnapshot` attempt failed): every `keiko_changeset_edit` will be refused with
   * NO_ACTIVE_SESSION until a later attempt succeeds. The caller surfaces this as one inline,
   * body-free notice — never as a silent, indistinguishable-from-idle gap.
   */
  readonly bridgeUnavailable: boolean;
}

function reviewNotices(
  closed: { readonly sessionId: string; readonly notice: ReviewNotice } | undefined,
  sessionId: string,
): Pick<UseCodingWorkbenchEditorBridgeResult, "reviewExpired" | "reviewUnconfirmed"> {
  const notice = closed?.sessionId === sessionId ? closed.notice : undefined;
  return { reviewExpired: notice === "expired", reviewUnconfirmed: notice === "unconfirmed" };
}

function headlessSnapshot(sessionId: string, root: string): EditorAgentSessionSnapshot {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    sessionId,
    windowId: "coding-workbench",
    workspaceRoot: root,
    activePaneId: null,
    panes: [],
    dirtyFiles: [],
    activeFile: null,
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    textMode: "none",
    updatedAt: Date.now(),
  };
}

// No open buffer exists headless, so every buffer-shaped controller is inert: the dispatcher only
// reaches them for action types `applyChangeset` is exempt from (see the file-level comment).
const INERT_BRIDGE_CONTROLLERS: Omit<EditorAgentActionControllers, "applyChangeset"> = {
  paneId: undefined,
  activePaneId: undefined,
  activeFile: undefined,
  verifyActiveTarget: () => true,
  verifyWritePrecondition: () => true,
  onSelectOpenFile: undefined,
  formattingEnabled: false,
  formatRequest: { increment: () => undefined },
  persist: () => Promise.resolve(false),
  currentText: () => "",
  applyTextEdits: () => undefined,
  applyPatch: () => undefined,
  onSplitPane: undefined,
  onMoveTab: undefined,
  onRequestSelectionReveal: undefined,
};

function noopConflictHandler(): void {
  // Headless bridge: a conflict on a `applyChangeset` action already reaches the run through its
  // posted result (surfaced there as a failed tool call); nothing else in this hook observes it.
}

interface PendingChangeset {
  readonly retryDecision?: { readonly status: "succeeded" | "failed"; readonly message?: string };
  readonly action: EditorAgentAction;
  readonly diff: DiffParseResult;
  readonly deciding: boolean;
  readonly deliveryFailed: boolean;
  readonly deliveryFailure: CodingWorkbenchDecisionFailure | null;
}

export function useCodingWorkbenchEditorBridge(
  input: UseCodingWorkbenchEditorBridgeInput,
): UseCodingWorkbenchEditorBridgeResult {
  const { runId, active } = input;
  // Workbench audit, 2026-09-03: lock to the run's own workspace root for its entire lifetime rather
  // than following whatever workspace the shell's active binding drifts to later — an unrelated
  // workspace switch mid-run must never re-register this session against another root.
  //
  // #3381 review: the lock arms from the SUBMISSION-time root, and the session it registers stays
  // bound to that root even once the shell's pointer names something else. Both halves are the
  // same invariant — this session serves the run, whose authority the server bound to one root —
  // and dropping either one breaks every governed edit the run still has to make: arming from the
  // live root at response time binds another workspace entirely, and going inert on a pointer move
  // leaves the run's `applyChangeset` calls with no session to reach. The presentation surfaces
  // (`CodingWorkbenchChanges`, the composer chips) keep the opposite rule via `useRunBoundRoot`:
  // they report the divergence instead of showing one workspace's state under another's name.
  const root = useRunLockedRoot({ runId: input.runId, root: input.root, runRoot: input.runRoot });
  const [pending, setPending] = useState<PendingChangeset | null>(null);
  const pendingRef = useRef<PendingChangeset | null>(null);
  const [closedReview, setClosedReview] = useState<{
    readonly sessionId: string;
    readonly notice: ReviewNotice;
  }>();
  // The final status can overtake a decision reply. Hide the controls immediately, then let
  // that reply distinguish a completed decision from a withdrawn review.
  const closingDecision = useRef<EditorAgentAction | null>(null);
  // A review, its result and the next review may all arrive before React commits.
  // Clicks and bridge callbacks must see the same latest action in that interval.
  const updatePending = useCallback((next: PendingChangeset | null): void => {
    pendingRef.current = next;
    setPending(next);
  }, []);
  // Forces a full unsubscribe/resubscribe of the underlying bridge (see `forceReconnect` below)
  // when the live SSE stream has silently gone stale — the shared registry has no signal of its
  // own for "connected but no longer actually live", so a full remount is the only lever available
  // from this hook's side of that boundary.
  const [suspended, setSuspended] = useState(false);

  const sessionId = runId === undefined ? "" : workbenchEditSessionId(runId);
  // Decoupled from `suspended` on purpose: `forceReconnect` below toggles `suspended` to force a
  // full unsubscribe/resubscribe, and the reconnect-on-newly-observed-run effect must not treat
  // that internal toggle as a fresh "run observed" transition (it would otherwise retrigger
  // itself on every reconnect cycle it just started).
  const shouldBeEnabled = active && root !== null && sessionId !== "";
  const enabled = shouldBeEnabled && !suspended;
  // True once a `registerSnapshot` call for the CURRENT session has been attempted and failed
  // (network/BFF rejection) without a later attempt succeeding — the operator-visible signal that
  // edits cannot land even though the run is active (epic #3384 cascade, end-to-end run
  // 2026-09-05).
  const [registrationFailed, setRegistrationFailed] = useState(false);
  // Increments on EVERY failed registration attempt, including a second failure in a row where
  // `registrationFailed` itself would otherwise stay `true` and never re-trigger the retry effect
  // below (React skips a state update that sets a boolean to the value it already holds). The
  // retry effect keys off this counter instead, so a persistently failing backend keeps getting
  // retried rather than being retried exactly once.
  const [registrationFailureEpoch, setRegistrationFailureEpoch] = useState(0);
  // Failures in a row since the last successful registration, for the retry backoff below.
  const consecutiveFailuresRef = useRef(0);

  const handleApplyChangeset = useCallback(
    (action: EditorAgentAction): void => {
      if (!active || action.sessionId !== sessionId) return;
      if (action.requiresReview === false) {
        postEditorAgentResult(action, "succeeded");
        return;
      }
      // The operator decides about the whole changeset, so the review parses all of it (up to the
      // changeset cap), not the 512 KB display cut of the other diff surfaces.
      const diff = parseUnifiedDiff(action.changeset?.patch ?? "", {
        maxBytes: EDITOR_AGENT_CHANGESET_MAX_PATCH_BYTES,
      });
      reportCodingWorkbenchInteraction({
        interaction: "changeset-review-prepared",
        fileCount: diff.files.length,
      });
      setClosedReview(undefined);
      closingDecision.current = null;
      updatePending({
        action,
        diff,
        deciding: false,
        deliveryFailed: false,
        deliveryFailure: null,
      });
    },
    [active, sessionId, updatePending],
  );

  const controllers = useMemo<EditorAgentActionControllers>(
    () => ({ ...INERT_BRIDGE_CONTROLLERS, applyChangeset: handleApplyChangeset }),
    [handleApplyChangeset],
  );

  // A new session starts with no known registration failure — the prior session's outcome must
  // never bleed into a run this hook has not even tried to register a bridge for yet.
  useEffect(() => {
    setRegistrationFailed(false);
    consecutiveFailuresRef.current = 0;
  }, [sessionId]);

  // The server records the settlement on the run timeline. Only a structured withdrawal
  // expires the card. In particular a human rejection also reports a failed action.
  const clearSettledReview = useCallback(
    (result: EditorAgentActionResult): void => {
      const action = pendingRef.current?.action;
      if (action?.actionId !== result.actionId || action.sessionId !== result.sessionId) return;
      if (reviewExpired(result))
        setClosedReview({ sessionId: action.sessionId, notice: "expired" });
      updatePending(null);
    },
    [updatePending],
  );
  useEffect(() => {
    const current = pendingRef.current;
    if (current === null) return;
    if (current.action.sessionId === sessionId) {
      if (active) return;
      if (current.deciding) closingDecision.current = current.action;
      else setClosedReview({ sessionId, notice: "expired" });
    }
    updatePending(null);
  }, [active, sessionId, updatePending]);

  const workbenchSlot = useWorkbenchSlot();
  const registerSnapshot = useCallback(
    async (capability: string | undefined): Promise<EditorAgentSnapshotResponse | void> => {
      if (root === null || sessionId === "") return undefined;
      try {
        const response = await postEditorAgentSessionSnapshot(
          headlessSnapshot(sessionId, root),
          capability,
          workbenchSlot,
        );
        setRegistrationFailed(false);
        consecutiveFailuresRef.current = 0;
        return response;
      } catch (error) {
        consecutiveFailuresRef.current += 1;
        if (consecutiveFailuresRef.current === 1) reportRegistrationFailure(error, runId);
        setRegistrationFailed(true);
        if (registrationRefusal(error) !== "root-boundary")
          setRegistrationFailureEpoch((value) => value + 1);
        // The underlying bridge's own registration effect (editorAgentBridge.ts) already treats a
        // rejected `registerSnapshot` as availability-only and continues without a lease; this
        // hook re-throws only so THAT existing handling is unchanged, after recording the
        // operator-visible signal above.
        throw error;
      }
    },
    [root, runId, sessionId, workbenchSlot],
  );

  useEditorAgentBridge({
    agentSessionId: sessionId,
    controllers,
    enabled,
    registerSnapshot,
    onConflict: noopConflictHandler,
    onTerminalResult: clearSettledReview,
  });

  const forceReconnect = useCallback(async (): Promise<void> => {
    setSuspended(true);
    await wait(FORCE_RECONNECT_SETTLE_MS);
    setSuspended(false);
    await wait(FORCE_RECONNECT_SETTLE_MS);
  }, []);

  // Epic #3384 cascade, end-to-end run 2026-09-05: a run this window observes as active but whose
  // headless bridge session could not be registered used to stay that way silently forever — the
  // ordinary prop-driven (re)subscribe in `useEditorAgentBridge` only re-fires on an `enabled` or
  // `agentSessionId` CHANGE, and neither changes merely because a registration attempt failed while
  // the run stays active. `registerSnapshot` above bumps `registrationFailureEpoch` on every such
  // failure; this effect is what actually DOES something about it: force one clean
  // unsubscribe/resubscribe cycle (the same lever `decide()` below already uses after a failed
  // decision), which schedules a fresh, debounced registration attempt. Keyed on the epoch — never
  // on the `registrationFailed` boolean alone, which would stay `true` across a second consecutive
  // failure and never re-trigger this effect — and guarded so `forceReconnect`'s OWN
  // suspend/resume cycle (which also flips `enabled`) never schedules a second retry for the SAME
  // failure. Net effect: for as long as the run stays active and registration keeps failing, the
  // bridge keeps retrying roughly every reconnect-cycle-plus-debounce interval instead of every
  // `keiko_changeset_edit` being refused NO_ACTIVE_SESSION until the operator reloads the page.
  const retriedEpochRef = useRef(0);
  useEffect(() => {
    if (!enabled || registrationFailureEpoch === 0) return undefined;
    if (retriedEpochRef.current === registrationFailureEpoch) return undefined;
    retriedEpochRef.current = registrationFailureEpoch;
    const timer = setTimeout(
      () => void forceReconnect(),
      registrationRetryDelayMs(consecutiveFailuresRef.current),
    );
    return (): void => clearTimeout(timer);
  }, [enabled, registrationFailureEpoch, forceReconnect]);

  const decide = useCallback(
    (status: "succeeded" | "failed", message?: string): void => {
      const current = pendingRef.current;
      // A click belongs to the card that rendered this handler. A newer event
      // can already be in the ref while the previous card is still visible.
      if (current === null || current !== pending || current.deciding) return;
      updatePending({ ...current, deciding: true, deliveryFailed: false, deliveryFailure: null });
      void (async () => {
        const isCurrent = (): boolean => pendingRef.current?.action === current.action;
        const outcome = await deliverReviewDecision(
          current.action,
          status,
          message,
          isCurrent,
          forceReconnect,
        );
        const closing = closingDecision.current === current.action;
        if (!closing && !isCurrent()) return;
        const notice = outcome.settled ? outcome.notice : "expired";
        if ((closing || outcome.settled) && notice !== undefined)
          setClosedReview({ sessionId: current.action.sessionId, notice });
        if (closing) {
          closingDecision.current = null;
          return;
        }
        updatePending(
          outcome.settled
            ? null
            : {
                ...current,
                deciding: false,
                deliveryFailed: true,
                retryDecision: { status, ...(message === undefined ? {} : { message }) },
                deliveryFailure: outcome.failure,
              },
        );
      })();
    },
    [forceReconnect, updatePending, pending],
  );
  const approve = useCallback((): void => decide("succeeded"), [decide]);
  const deny = useCallback((): void => decide("failed", "Rejected by the operator."), [decide]);
  const retry = useCallback((): void => {
    const last = pending?.retryDecision;
    if (last && pending.deliveryFailed) decide(last.status, last.message);
  }, [decide, pending]);

  return {
    ...reviewNotices(closedReview, sessionId),
    pendingReview:
      !active || pending?.action.sessionId !== sessionId
        ? null
        : {
            actionId: pending.action.actionId,
            diff: pending.diff,
            deciding: pending.deciding,
            deliveryFailed: pending.deliveryFailed,
            deliveryFailure: pending.deliveryFailure,
          },
    approve,
    deny,
    retry,
    bridgeUnavailable: enabled && registrationFailed,
  };
}
